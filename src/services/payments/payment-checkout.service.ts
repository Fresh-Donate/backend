import { createHash } from 'node:crypto';
import { Op } from 'sequelize';
import { PaymentError, ValidationError } from '@/core';
import { PaymentItem } from '@/models/payment-item.model';
import { PaymentOption } from '@/models/payment-option.model';
import { PaymentProvider } from '@/models/payment-provider.model';
import { Payment } from '@/models/payment.model';
import { SettingsService } from '@/services/settings.service';
import { ShopSettingsService } from '@/services/shop-settings.service';
import type { CartItemInput, CreateCartDto, CreatePaymentDto, PaymentDto, SettingsDto } from '@/types';
import { convert, toBaseCurrency } from '@/utils/currency';
import { mergedMeta } from '@/utils/payment-meta';
import { CartPricingService } from './cart-pricing.service';
import { PaymentLifecycleService } from './payment-lifecycle.service';
import { PaymentQueryService } from './payment-query.service';
import { paymentCheckoutProviders } from './providers';
import type { PaymentCheckoutProvider } from './providers/payment-provider';

const CHECKOUT_REUSE_MS = 2 * 60 * 1000;

// Stable key for a basket: nickname + sorted (productId, count) pairs. Single
// purchases are just a one-line basket, so they share the same scheme.
function getCartCacheKey(nickname: string, items: { productId: string; count: number }[]): string {
  const normalized = [...items]
    .map((i) => `${i.productId}_${i.count}`)
    .sort()
    .join('|');
  const hash = createHash('sha1').update(normalized).digest('hex');
  return `${nickname}:${hash}`;
}

const MAX_CART_ITEMS = 20;

export class PaymentCheckoutService {
  constructor(
    private readonly pricing = new CartPricingService(),
    private readonly payments = new PaymentQueryService(),
    private readonly lifecycle = new PaymentLifecycleService(),
    private readonly settingsService = new SettingsService(),
    private readonly shopSettingsService = new ShopSettingsService(),
    private readonly providers: ReadonlyMap<string, PaymentCheckoutProvider> = paymentCheckoutProviders,
  ) {}

  // Single-product checkout. Kept as a thin wrapper over the shared order
  // builder so the legacy `POST /payments` route and the new cart route never
  // drift apart on pricing, commission or delivery.
  async create(data: CreatePaymentDto): Promise<PaymentDto> {
    return this.createOrder(
      [{ productId: data.productId, count: data.count }],
      data,
      { isCart: false },
    );
  }

  // Multi-product checkout - one external charge for the whole basket. Only
  // reachable when the admin enabled the cart in shop settings.
  async createCart(data: CreateCartDto): Promise<PaymentDto> {
    const shop = await this.shopSettingsService.get();
    if (!shop.cartEnabled) {
      throw new ValidationError('Корзина отключена в настройках магазина.');
    }
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new ValidationError('Корзина пуста.');
    }
    if (data.items.length > MAX_CART_ITEMS) {
      throw new ValidationError(`В корзине не больше ${MAX_CART_ITEMS} товаров.`);
    }
    return this.createOrder(data.items, data, { isCart: true });
  }

  private async createOrder(
    inputs: CartItemInput[],
    buyer: { nickname: string; email: string; paymentOptionId: string; customerIp?: string },
    opts: { isCart: boolean },
  ): Promise<PaymentDto> {
    const settings = await this.settingsService.get();
    const enforceServerBinding = opts.isCart && settings.delivery_method === 'plugin' && settings.multi_server_enabled;
    const { items: resolved, currency: productCurrency, total: productPrice } = await this.pricing.resolve(
      buyer.nickname, inputs, opts.isCart, enforceServerBinding,
    );

    const cacheKey = getCartCacheKey(
      buyer.nickname,
      resolved.map((r) => ({ productId: r.product.id, count: r.count })),
    );
    const reusable = await Payment.findOne({
      attributes: ['id'],
      where: {
        customerNickname: buyer.nickname,
        customerEmail: buyer.email,
        paymentOptionId: buyer.paymentOptionId,
        status: 'pending',
        externalPaymentUrl: { [Op.ne]: null },
        createdAt: { [Op.gte]: new Date(Date.now() - CHECKOUT_REUSE_MS) },
        meta: { cacheKey },
      },
      order: [['created_at', 'DESC']],
    });
    if (reusable) {
      const existing = await this.payments.findById(reusable.id, { expire: false });
      if (existing) return existing;
    }

    const option = await PaymentOption.findByPk(buyer.paymentOptionId);
    if (!option) {
      throw new ValidationError('Payment option not found');
    }

    const provider = await PaymentProvider.findOne({ where: { providerId: option.providerId } });
    if (!settings.demo_payments) {
      if (!provider) {
        throw new ValidationError(`Payment provider "${option.providerId}" not found`);
      }
      if (!provider.enabled) {
        throw new PaymentError(
          `Payment provider "${provider.name}" is not enabled. Enable it in admin panel.`,
          'PROVIDER_DISABLED',
        );
      }
    }

    const charge = calculateCharge(productPrice, productCurrency, provider, settings);

    const [first] = resolved;
    if (!Payment.sequelize) throw new Error('Payment model has no database connection');
    const payment = await Payment.sequelize.transaction(async (transaction) => {
      const created = await Payment.create({
        customerNickname: buyer.nickname,
        customerEmail: buyer.email,
        // Denormalized "first item" keeps the legacy single-product columns
        // populated; readers that don't know about carts still see a sane row.
        productId: first.product.id,
        productName: first.product.name,
        productPrice,
        productCurrency,
        quantity: first.product.quantity,
        ...charge,
        paymentOptionId: buyer.paymentOptionId,
        status: 'pending',
        userSelectedCount: first.count,
        itemsCount: resolved.length,
        meta: { cacheKey },
      }, { transaction });

      await PaymentItem.bulkCreate(
        resolved.map((r) => ({
          paymentId: created.id,
          productId: r.product.id,
          productName: r.product.name,
          productPrice: r.unitPrice,
          productCurrency,
          quantity: r.product.quantity,
          userSelectedCount: r.count,
          lineTotal: r.lineTotal,
          discountPercent: r.discountPercent,
          upgradeDiscount: r.upgradeDiscount,
        })),
        { transaction },
      );

      return created;
    });

    if (settings.demo_payments) {
      await this.lifecycle.markPaid(payment.id, { paidAt: new Date() }, { demo: true }, { waitForDelivery: true });
    } else if (provider?.enabled) {
      const orderLabel = opts.isCart
        ? `Заказ #${payment.id.slice(0, 8)} (${ruItemsCount(resolved.length)})`
        : first.product.name;
      await this.startExternalPayment(payment, provider, orderLabel, buyer.customerIp);
    }

    const result = await this.payments.findById(payment.id, { expire: false });
    if (!result) throw new Error('Payment vanished after creation');
    return result;
  }

  private async startExternalPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string, customerIp?: string,
  ): Promise<void> {
    try {
      const adapter = this.providers.get(provider.providerId);
      if (!adapter) {
        throw new PaymentError(`Unsupported payment provider "${provider.providerId}"`, 'PROVIDER_UNSUPPORTED');
      }
      const { meta, ...external } = await adapter.createPayment(payment, provider, orderLabel, customerIp);
      await payment.update({
        ...external,
        providerId: provider.providerId,
        ...(meta ? { meta: mergedMeta(meta) } : {}),
      });
    } catch (err) {
      const providerError = err instanceof Error ? err.message : String(err);
      console.warn(`Checkout: ${provider.providerId} could not create payment ${payment.id}: ${providerError}`);
      await this.lifecycle.recordCheckoutFailure(payment.id, provider.providerId, providerError).catch(() => undefined);
      throw err;
    }
  }
}

function calculateCharge(
  productPrice: number, productCurrency: string, provider: PaymentProvider | null, settings: SettingsDto,
) {
  let paymentCurrency = productCurrency;
  let commissionPercent = 0;
  let commissionAmount = 0;
  let totalAmount = productPrice;
  let providerAmount = productPrice;

  if (provider) {
    if (provider.supportedCurrencies.length > 0) {
      paymentCurrency = provider.supportedCurrencies.includes(productCurrency)
        ? productCurrency
        : provider.supportedCurrencies[0];
    }

    const chargedPrice = paymentCurrency === productCurrency
      ? productPrice
      : Math.round(
        convert(productPrice, productCurrency, paymentCurrency, settings.currency_rates, settings.base_currency) * 100,
      ) / 100;

    const minAmount = Number(provider.minAmount) || 0;
    if (minAmount > 0) {
      const chargedInBase = toBaseCurrency(
        chargedPrice,
        paymentCurrency,
        settings.currency_rates,
        settings.base_currency,
      );
      if (chargedInBase + 1e-9 < minAmount) {
        throw new ValidationError(
          `Минимальная сумма для оплаты через ${provider.name} - ${minAmount} ${settings.base_currency}.`,
        );
      }
    }

    commissionPercent = Number(provider.commissionPercent) || 0;
    commissionAmount = Math.round(chargedPrice * commissionPercent) / 100;

    const rule = provider.commissionRule;
    if (rule.mode === 'buyer') {
      totalAmount = chargedPrice + commissionAmount;
      providerAmount = chargedPrice;
    } else if (rule.mode === 'split') {
      const buyerShare = Math.round(commissionAmount * 50) / 100;
      totalAmount = chargedPrice + buyerShare;
      providerAmount = chargedPrice - (commissionAmount - buyerShare);
    } else {
      totalAmount = chargedPrice;
      providerAmount = chargedPrice - commissionAmount;
    }
  }

  return { currency: paymentCurrency, totalAmount, commissionPercent, commissionAmount, providerAmount };
}

// Russian plural for "N товаров" used in the external-payment description.
function ruItemsCount(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} товар`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} товара`;
  return `${n} товаров`;
}
