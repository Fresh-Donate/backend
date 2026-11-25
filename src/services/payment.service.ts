import { createHash } from 'node:crypto';
import { Payment, type PaymentStatus } from '@/models/payment.model';
import { PaymentItem } from '@/models/payment-item.model';
import { Product } from '@/models/product.model';
import { Promotion } from '@/models/promotion.model';
import { Group } from '@/models/group.model';
import { Server } from '@/models/server.model';
import { PaymentOption } from '@/models/payment-option.model';
import { PaymentProvider } from '@/models/payment-provider.model';
import { ShopSettingsService } from './shop-settings.service';
import { CustomerService } from './customer.service';
import { SettingsService } from './settings.service';
import { DeliveryService } from './delivery.service';
import { EmailService } from './email.service';
import { PaymentExpirationService } from './payment-expiration.service';
import { UpgradePricingService } from './upgrade-pricing.service';
import {
  activePromotionsAt,
  applyDiscount,
  totalDiscountPercent,
} from './promotion.service';
import { NotFoundError, ValidationError, PaymentError } from '@/core';
import { Op, fn, col, literal, QueryTypes, type WhereOptions } from 'sequelize';
import { mergedMeta } from '@/utils/payment-meta';
import { buildFunnel, RETURN_WINDOW_MS, type FunnelOrder } from '@/utils/funnel';
import { isUuid } from '@/utils/uuid';
import { YooKassaGateway } from '@/gateways/yookassa.gateway';
import { HeleketGateway } from '@/gateways/heleket.gateway';
import { WataGateway } from '@/gateways/wata.gateway';
import { TebexGateway } from '@/gateways/tebex.gateway';
import { CryptoBotGateway } from '@/gateways/cryptobot.gateway';
import { RobokassaGateway } from '@/gateways/robokassa.gateway';
import { RollyPayGateway } from '@/gateways/rollypay.gateway';
import { TBankGateway, type TBankWebhookPayload } from '@/gateways/tbank.gateway';
import { config } from '@/config';
import { buildAmountInTargetSql, convert, toBaseCurrency, isSupportedCurrency } from '@/utils/currency';
import type {
  PaymentDto,
  PaymentItemDto,
  CreatePaymentDto,
  CreateCartDto,
  CartItemInput,
  CartPreviewDto,
  CartPreviewItem,
  UpgradeEvaluation,
  WataWebhookPayload,
  RobokassaWebhookPayload,
  RobokassaHashAlgorithm,
  RobokassaReceipt,
  RobokassaReceiptItem,
  RobokassaSno,
  RobokassaTax,
  RobokassaPaymentMethod,
  RobokassaPaymentObject,
  TebexWebhookEnvelope,
  CryptoBotWebhookUpdate,
  CryptoBotFiat,
  RollyPayCurrency,
  RollyPayWebhookPayload,
  StatsSummary,
  StatsFunnel,
  ActivityBucket,
  YooKassaReceipt,
  YooKassaVatCode,
  YooKassaPaymentMode,
  YooKassaPaymentSubject,
} from '@/types';

function toItemDto(i: PaymentItem): PaymentItemDto {
  return {
    id: i.id,
    productId: i.productId,
    productName: i.productName,
    productPrice: Number(i.productPrice),
    productCurrency: i.productCurrency,
    quantity: i.quantity,
    userSelectedCount: i.userSelectedCount,
    lineTotal: Number(i.lineTotal),
    discountPercent: Number(i.discountPercent),
    upgradeDiscount: Number(i.upgradeDiscount),
  };
}

function sortPaymentItems(p: Payment): void {
  const items = p.items as PaymentItem[] | undefined;
  if (!items || items.length < 2) return;
  items.sort((a, b) => {
    const ta = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
    const tb = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
    return ta - tb;
  });
}

function toDto(p: Payment, items?: PaymentItem[]): PaymentDto {
  const itemRows = items ?? (p.items as PaymentItem[] | undefined);
  return {
    id: p.id,
    customerNickname: p.customerNickname,
    customerEmail: p.customerEmail,
    productId: p.productId,
    productName: p.productName,
    productPrice: Number(p.productPrice),
    productCurrency: p.productCurrency || p.currency,
    currency: p.currency,
    quantity: p.quantity,
    totalAmount: Number(p.totalAmount),
    commissionPercent: Number(p.commissionPercent),
    commissionAmount: Number(p.commissionAmount),
    providerAmount: Number(p.providerAmount),
    status: p.status,
    paymentOptionId: p.paymentOptionId,
    providerId: p.providerId,
    externalPaymentId: p.externalPaymentId,
    externalPaymentUrl: p.externalPaymentUrl,
    paidAt: p.paidAt?.toISOString() || null,
    deliveredAt: p.deliveredAt?.toISOString() || null,
    meta: p.meta,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    userSelectedCount: p.userSelectedCount,
    itemsCount: p.itemsCount,
    items: itemRows ? itemRows.map(toItemDto) : undefined,
  };
}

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

const PAYABLE: WhereOptions = {
  [Op.or]: [
    { status: { [Op.in]: ['pending', 'expired'] } },
    { status: 'failed', paidAt: null },
  ],
};

function isPayable(p: Payment): boolean {
  return p.status === 'pending' || p.status === 'expired' || (p.status === 'failed' && !p.paidAt);
}

interface ResolvedItem {
  product: Product;
  count: number;
  unitPrice: number; // final per-unit price (promo + upgrade), product currency
  discountPercent: number; // stacked promo percent
  upgradeDiscount: number; // per-unit upgrade discount applied
  lineTotal: number; // unitPrice * count, product currency
}

// 54-ФЗ fiscalization config stored under provider.providerConfig.fiscalization.
// Shape is opt-in: when `enabled` is false/missing the gateways receive no
// receipt and the wire format stays identical to the pre-fiscalization code.
interface RobokassaFiscalizationConfig {
  enabled?: boolean;
  sno?: RobokassaSno;
  tax?: RobokassaTax;
  paymentMethod?: RobokassaPaymentMethod;
  paymentObject?: RobokassaPaymentObject;
}

interface YooKassaFiscalizationConfig {
  enabled?: boolean;
  vatCode?: YooKassaVatCode;
  paymentMode?: YooKassaPaymentMode;
  paymentSubject?: YooKassaPaymentSubject;
}

function readRobokassaFiscalization(
  providerConfig: Record<string, any> | undefined,
): RobokassaFiscalizationConfig | undefined {
  const raw = providerConfig?.fiscalization;
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return undefined;
  return raw as RobokassaFiscalizationConfig;
}

function readYooKassaFiscalization(
  providerConfig: Record<string, any> | undefined,
): YooKassaFiscalizationConfig | undefined {
  const raw = providerConfig?.fiscalization;
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return undefined;
  return raw as YooKassaFiscalizationConfig;
}

// Splits the basket into receipt lines and reconciles the sum to the actual
// charged total (totalAmount). Per-line `sum` is unitPrice * userSelectedCount;
// any rounding residue is pushed onto the last line so the receipt sums match
// what the buyer is actually paying, which is what the tax authority checks.
function buildRobokassaReceipt(
  items: PaymentItem[],
  totalAmount: number,
  fc: RobokassaFiscalizationConfig,
): RobokassaReceipt | undefined {
  if (!items.length) return undefined;
  const tax: RobokassaTax = fc.tax ?? 'none';
  const paymentMethod: RobokassaPaymentMethod = fc.paymentMethod ?? 'full_payment';
  const paymentObject: RobokassaPaymentObject = fc.paymentObject ?? 'service';

  const lines: RobokassaReceiptItem[] = items.map((i) => ({
    name: i.productName || 'Товар',
    quantity: i.userSelectedCount || 1,
    sum: Math.round(Number(i.lineTotal) * 100) / 100,
    payment_method: paymentMethod,
    payment_object: paymentObject,
    tax,
  }));

  const linesSum = lines.reduce((s, l) => s + l.sum, 0);
  const diff = Math.round((totalAmount - linesSum) * 100) / 100;
  if (Math.abs(diff) >= 0.01 && lines.length > 0) {
    const last = lines[lines.length - 1]!;
    last.sum = Math.round((last.sum + diff) * 100) / 100;
  }

  return {
    ...(fc.sno ? { sno: fc.sno } : {}),
    items: lines,
  };
}

function buildYooKassaReceipt(
  items: PaymentItem[],
  totalAmount: number,
  currency: string,
  email: string | null | undefined,
  fc: YooKassaFiscalizationConfig,
): YooKassaReceipt | undefined {
  if (!items.length) return undefined;
  // YooKassa rejects receipts without at least one customer contact.
  if (!email) return undefined;

  const vat: YooKassaVatCode = fc.vatCode ?? 1;
  const mode: YooKassaPaymentMode = fc.paymentMode ?? 'full_payment';
  const subject: YooKassaPaymentSubject = fc.paymentSubject ?? 'service';

  const lines = items.map((i) => {
    const perLine = Math.round(Number(i.lineTotal) * 100) / 100;
    return {
      description: (i.productName || 'Товар').slice(0, 128),
      quantity: String(i.userSelectedCount || 1),
      amount: { value: perLine.toFixed(2), currency },
      vat_code: vat,
      payment_mode: mode,
      payment_subject: subject,
    };
  });

  const linesSum = lines.reduce((s, l) => s + Number(l.amount.value), 0);
  const diff = Math.round((totalAmount - linesSum) * 100) / 100;
  if (Math.abs(diff) >= 0.01) {
    const last = lines[lines.length - 1]!;
    const fixed = Math.round((Number(last.amount.value) + diff) * 100) / 100;
    last.amount = { value: fixed.toFixed(2), currency };
  }

  return {
    customer: { email },
    items: lines,
  };
}

// Russian plural for "N товаров" used in the external-payment description.
function ruItemsCount(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} товар`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} товара`;
  return `${n} товаров`;
}

export class PaymentService {
  private customerService = new CustomerService();
  private settingsService = new SettingsService();
  private deliveryService = new DeliveryService();
  private emailService = new EmailService();
  private expirationService = new PaymentExpirationService();
  private upgradePricingService = new UpgradePricingService();
  private shopSettingsService = new ShopSettingsService();

  // Single fan-out point for "payment just transitioned to paid": fire the
  // receipt email (best-effort, never blocks) and then kick off delivery.
  // Webhooks and demo-mode all go through here so behaviour stays uniform.
  private async onPaymentPaid(paymentId: string, waitForDelivery: boolean): Promise<void> {
    void this.emailService.sendPurchaseConfirmation(paymentId).catch(() => {});
    try {
      await this.deliveryService.enqueue(paymentId);
      const delivery = this.deliveryService.deliverNow(paymentId);
      if (waitForDelivery) {
        await delivery;
      } else {
        delivery.catch((err) => console.error(`Delivery: payment ${paymentId} failed: ${err instanceof Error ? err.message : err}`));
      }
    } catch (err) {
      console.error(`Delivery: could not queue payment ${paymentId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async transition(
    paymentId: string,
    from: WhereOptions,
    values: Record<string, unknown>,
    metaPatch?: Record<string, unknown>,
  ): Promise<boolean> {
    const [count] = await Payment.update(
      { ...values, ...(metaPatch ? { meta: mergedMeta(metaPatch) } : {}) },
      { where: { [Op.and]: [{ id: paymentId }, from] } },
    );
    return count > 0;
  }

  private async markPaid(
    payment: Payment,
    values: Record<string, unknown>,
    metaPatch?: Record<string, unknown>,
    opts: { waitForDelivery?: boolean } = {},
  ): Promise<boolean> {
    const changed = await this.transition(payment.id, PAYABLE, { ...values, status: 'paid' }, metaPatch);
    if (changed) {
      await this.onPaymentPaid(payment.id, opts.waitForDelivery === true);
    }
    return changed;
  }

  async previewPrice(nickname: string, productId: string): Promise<UpgradeEvaluation> {
    return this.upgradePricingService.evaluate(nickname, productId);
  }

  // Whole-basket pricing for the checkout screen: per-line promo + upgrade
  // evaluation, currency-mixing detection and same-upgrade-group conflict
  // detection. Mirrors what createOrder will charge, so the UI can disable the
  // pay button before the user is ever charged.
  async previewCart(nickname: string, inputs: CartItemInput[]): Promise<CartPreviewDto> {
    const countByProduct = new Map<string, number>();
    const order: string[] = [];
    for (const input of inputs) {
      if (!input?.productId) continue;
      if (!countByProduct.has(input.productId)) order.push(input.productId);
      const prev = countByProduct.get(input.productId) || 0;
      countByProduct.set(input.productId, prev + Math.max(1, Math.floor(Number(input.count) || 1)));
    }

    const products = order.length > 0
      ? await Product.findAll({
        where: { id: { [Op.in]: order } },
        include: [
          { model: Promotion, through: { attributes: [] }, required: false },
          { model: Group, through: { attributes: [] }, required: false },
        ],
      })
      : [];
    const productById = new Map(products.map((p) => [p.id, p]));

    const items: CartPreviewItem[] = [];
    const upgradeGroupOwners = new Map<string, number>(); // groupId -> item index
    let currency: string | null = null;
    let currencyMismatch = false;

    for (const productId of order) {
      const product = productById.get(productId);
      if (!product) continue; // dropped silently; create() will hard-fail

      if (currency === null) currency = product.currency;
      else if (product.currency !== currency) currencyMismatch = true;

      const requestedCount = countByProduct.get(productId) || 1;
      const isPrivilege = product.type === 'privilege';
      const count = isPrivilege ? 1 : product.allowCustomCount ? Math.max(1, requestedCount) : 1;

      const stackedPercent = totalDiscountPercent(activePromotionsAt(product.promotions));
      const unitOriginalPrice = Number(product.price);
      const discountedUnit = applyDiscount(unitOriginalPrice, stackedPercent);

      const upgradeEval = await this.upgradePricingService.evaluate(nickname, product.id);
      const upgradeDiscount = upgradeEval.upgradeDiscount > 0 ? upgradeEval.upgradeDiscount : 0;
      const unitPrice = upgradeEval.blocked
        ? discountedUnit
        : upgradeDiscount > 0
          ? Math.max(0, Math.round((discountedUnit - upgradeDiscount) * 100) / 100)
          : discountedUnit;
      const lineTotal = Math.round(unitPrice * count * 100) / 100;

      const index = items.length;
      let groupConflict = false;
      for (const group of product.groups || []) {
        if (!group.upgradeMode) continue;
        if (upgradeGroupOwners.has(group.id)) {
          groupConflict = true;
          const ownerIdx = upgradeGroupOwners.get(group.id)!;
          if (items[ownerIdx]) items[ownerIdx]!.groupConflict = true;
        } else {
          upgradeGroupOwners.set(group.id, index);
        }
      }

      items.push({
        productId: product.id,
        productName: product.name,
        count,
        unitPrice,
        unitOriginalPrice,
        lineTotal,
        discountPercent: stackedPercent,
        upgradeDiscount,
        blocked: upgradeEval.blocked,
        blockedReference: upgradeEval.reference
          ? { productName: upgradeEval.reference.productName, referencePrice: upgradeEval.reference.referencePrice }
          : undefined,
        groupConflict,
      });
    }

    const total = Math.round(items.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100;
    const blockedCount = items.filter((i) => i.blocked || i.groupConflict).length;

    return {
      currency: currency || 'RUB',
      items,
      total,
      blockedCount,
      currencyMismatch,
    };
  }

  // Single-product checkout. Kept as a thin wrapper over the shared order
  // builder so the legacy `POST /payments` route and the new cart route never
  // drift apart on pricing, commission or delivery.
  async create(data: CreatePaymentDto): Promise<PaymentDto> {
    return this.createOrder(
      [{ productId: data.productId, count: data.count }],
      {
        nickname: data.nickname,
        email: data.email,
        paymentOptionId: data.paymentOptionId,
        customerIp: data.customerIp,
      },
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
    return this.createOrder(
      data.items,
      {
        nickname: data.nickname,
        email: data.email,
        paymentOptionId: data.paymentOptionId,
        customerIp: data.customerIp,
      },
      { isCart: true },
    );
  }

  private async createOrder(
    inputs: CartItemInput[],
    buyer: { nickname: string; email: string; paymentOptionId: string; customerIp?: string },
    opts: { isCart: boolean },
  ): Promise<PaymentDto> {
    // Merge duplicate lines defensively (UI keys by productId, but a crafted
    // request could repeat one) and resolve to a stable ordered list.
    const countByProduct = new Map<string, number>();
    const order: string[] = [];
    for (const input of inputs) {
      if (!input?.productId) continue;
      if (!countByProduct.has(input.productId)) order.push(input.productId);
      const prev = countByProduct.get(input.productId) || 0;
      countByProduct.set(input.productId, prev + Math.max(1, Math.floor(Number(input.count) || 1)));
    }
    if (order.length === 0) {
      throw new ValidationError('Корзина пуста.');
    }

    const products = await Product.findAll({
      where: { id: { [Op.in]: order } },
      include: [
        { model: Promotion, through: { attributes: [] }, required: false },
        { model: Group, through: { attributes: [] }, required: false },
        { model: Server, through: { attributes: [] }, required: false },
      ],
    });
    const productById = new Map(products.map((p) => [p.id, p]));

    const settings = await this.settingsService.get();
    const enforceServerBinding = opts.isCart
      && settings.delivery_method === 'plugin'
      && settings.multi_server_enabled;

    // Per-item resolution: count rules, currency unification, upgrade pricing.
    const resolved: ResolvedItem[] = [];
    const blocked: { productName: string; referenceName?: string }[] = [];
    const upgradeGroupOwners = new Map<string, string>(); // groupId -> productName
    let orderCurrency: string | null = null;

    for (const productId of order) {
      const product = productById.get(productId);
      if (!product) {
        throw opts.isCart
          ? new ValidationError('Один из товаров в корзине больше недоступен. Обновите корзину.')
          : new NotFoundError('Product not found');
      }

      const requestedCount = countByProduct.get(productId) || 1;
      const isPrivilege = product.type === 'privilege';
      const count = isPrivilege
        ? 1
        : product.allowCustomCount
          ? Math.max(1, Math.floor(requestedCount))
          : 1;

      if (!product.allowCustomCount && !isPrivilege && count !== 1) {
        throw new ValidationError('This product does not support custom count');
      }

      // Single currency per order - the basket UI prevents mixing, but the
      // server is the authority.
      if (orderCurrency === null) {
        orderCurrency = product.currency;
      } else if (product.currency !== orderCurrency) {
        throw new ValidationError('Все товары в корзине должны быть в одной валюте.');
      }

      if (enforceServerBinding && (product.servers || []).length === 0) {
        throw new ValidationError(
          `Товар "${product.name}" не привязан ни к одному серверу - его нельзя купить.`,
        );
      }

      // Upgrade groups can't be auto-resolved within a single basket, so two
      // items from the same upgrade group are rejected up front.
      for (const group of product.groups || []) {
        if (!group.upgradeMode) continue;
        const owner = upgradeGroupOwners.get(group.id);
        if (owner) {
          throw new ValidationError(
            `Нельзя купить «${owner}» и «${product.name}» вместе - это товары одной апгрейд-группы.`,
          );
        }
        upgradeGroupOwners.set(group.id, product.name);
      }

      // Pricing order: promo → upgrade "доплата" → multiply by count. Same
      // evaluator as /preview, so what the modal showed is what we charge.
      const upgradeEval = await this.upgradePricingService.evaluate(buyer.nickname, product.id);
      if (upgradeEval.blocked) {
        blocked.push({ productName: product.name, referenceName: upgradeEval.reference?.productName });
        continue;
      }

      const stackedPercent = totalDiscountPercent(activePromotionsAt(product.promotions));
      const discountedUnit = applyDiscount(Number(product.price), stackedPercent);
      const upgradeDiscount = upgradeEval.upgradeDiscount > 0 ? upgradeEval.upgradeDiscount : 0;
      const finalUnit = upgradeDiscount > 0
        ? Math.max(0, Math.round((discountedUnit - upgradeDiscount) * 100) / 100)
        : discountedUnit;
      const lineTotal = Math.round(finalUnit * count * 100) / 100;

      resolved.push({
        product,
        count,
        unitPrice: finalUnit,
        discountPercent: stackedPercent,
        upgradeDiscount,
        lineTotal,
      });
    }

    if (blocked.length > 0) {
      const first = blocked[0];
      if (!opts.isCart) {
        throw new ValidationError(
          first.referenceName
            ? `Этот товар нельзя купить - на нике "${buyer.nickname}" уже есть "${first.referenceName}" из этой группы.`
            : 'Этот товар уже куплен на указанном нике.',
        );
      }
      const names = blocked.map((b) => `«${b.productName}»`).join(', ');
      throw new ValidationError(
        `Эти товары нельзя купить на нике "${buyer.nickname}" - уберите их из корзины: ${names}.`,
      );
    }

    const productCurrency = orderCurrency || 'RUB';
    const productPrice = Math.round(
      resolved.reduce((sum, r) => sum + r.lineTotal, 0) * 100,
    ) / 100;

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
      const existing = await this.findDtoById(reusable.id);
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

    const first = resolved[0]!;
    const sequelize = Payment.sequelize!;
    const payment = await sequelize.transaction(async (t) => {
      const created = await Payment.create({
        customerNickname: buyer.nickname,
        customerEmail: buyer.email,
        // Denormalized "first item" keeps the legacy single-product columns
        // populated; readers that don't know about carts still see a sane row.
        productId: first.product.id,
        productName: first.product.name,
        productPrice,
        productCurrency,
        currency: paymentCurrency,
        quantity: first.product.quantity,
        totalAmount,
        commissionPercent,
        commissionAmount,
        providerAmount,
        paymentOptionId: buyer.paymentOptionId,
        status: 'pending',
        userSelectedCount: first.count,
        itemsCount: resolved.length,
        meta: { cacheKey },
      }, { transaction: t });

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
        { transaction: t },
      );

      return created;
    });

    if (settings.demo_payments) {
      await this.markPaid(payment, { paidAt: new Date() }, { demo: true }, { waitForDelivery: true });

      const result = await this.findDtoById(payment.id);
      if (!result) throw new Error('Payment vanished after creation');
      return result;
    }

    if (provider && provider.enabled) {
      const orderLabel = opts.isCart
        ? `Заказ #${payment.id.slice(0, 8)} (${ruItemsCount(resolved.length)})`
        : first.product.name;
      try {
        await this.createExternalPayment(payment, provider, orderLabel, buyer.customerIp);
      } catch (err) {
        const providerError = err instanceof Error ? err.message : String(err);
        console.warn(`Checkout: ${provider.providerId} could not create payment ${payment.id}: ${providerError}`);
        await this.transition(
          payment.id,
          { status: 'pending' },
          { status: 'failed', providerId: provider.providerId },
          { cancelReason: 'provider_error', providerError },
        ).catch(() => undefined);
        throw err;
      }
    }

    const result = await this.findDtoById(payment.id);
    if (!result) throw new Error('Payment vanished after creation');
    return result;
  }

  private async findDtoById(id: string): Promise<PaymentDto | null> {
    const payment = await Payment.findByPk(id, {
      include: [{ model: PaymentItem, required: false }],
    });
    if (!payment) return null;
    sortPaymentItems(payment);
    return toDto(payment);
  }

  private async createExternalPayment(
    payment: Payment,
    provider: InstanceType<typeof PaymentProvider>,
    productName: string,
    customerIp: string | undefined,
  ): Promise<void> {
    if (provider.providerId === 'yookassa') {
      const { shopId, secretKey } = provider.credentials;
      if (!shopId || !secretKey) {
        throw new PaymentError(
          'YooKassa credentials not configured. Set shopId and secretKey in payment provider settings.',
          'YOOKASSA_NOT_CONFIGURED',
        );
      }

      const gateway = new YooKassaGateway(shopId, secretKey);
      const returnUrl = config.payment.returnUrl;

      const yooFc = readYooKassaFiscalization(provider.providerConfig);
      let yooReceipt: YooKassaReceipt | undefined;
      if (yooFc) {
        const paymentItems = await PaymentItem.findAll({ where: { paymentId: payment.id } });
        yooReceipt = buildYooKassaReceipt(
          paymentItems,
          Number(payment.totalAmount),
          payment.currency,
          payment.customerEmail,
          yooFc,
        );
      }

      const yooPayment = await gateway.createPayment({
        amount: Number(payment.totalAmount),
        currency: payment.currency,
        description: `${productName} - FreshDonate`,
        returnUrl: `${returnUrl}?paymentId=${payment.id}`,
        metadata: {
          payment_id: payment.id,
          customer_nickname: payment.customerNickname,
          product_id: payment.productId,
        },
        ...(yooReceipt ? { receipt: yooReceipt } : {}),
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: yooPayment.id,
        externalPaymentUrl: yooPayment.confirmation?.confirmation_url || null,
      });
    } else if (provider.providerId === 'tbank') {
      const { terminalKey, password, apiToken } = provider.credentials;
      if (!terminalKey || !password) {
        throw new PaymentError('Укажите ключ и пароль терминала Т-Банка в панели.', 'TBANK_NOT_CONFIGURED');
      }

      const amount = Math.round(Number(payment.totalAmount) * 100);
      if (payment.currency !== 'RUB' || !Number.isSafeInteger(amount) || amount <= 0) {
        throw new ValidationError('Т-Банк принимает платежи с положительной суммой в рублях.');
      }

      const returnUrl = new URL(config.payment.returnUrl);
      returnUrl.searchParams.set('paymentId', payment.id);
      const successUrl = returnUrl.href;
      returnUrl.searchParams.set('failed', '1');

      const gateway = new TBankGateway(terminalKey, password, apiToken);
      const bankPayment = await gateway.createPayment({
        amount,
        orderId: payment.id,
        description: `${productName} - FreshDonate`,
        notificationUrl: `${config.payment.webhookBaseUrl.replace(/\/+$/, '')}/webhooks/tbank`,
        successUrl,
        failUrl: returnUrl.href,
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: bankPayment.id,
        externalPaymentUrl: bankPayment.url,
      });
    } else if (provider.providerId === 'heleket') {
      const { apiKey, merchantId } = provider.credentials;
      if (!apiKey || !merchantId) {
        throw new PaymentError(
          'Heleket credentials not configured. Set apiKey and merchantId in payment provider settings.',
          'HELEKET_NOT_CONFIGURED',
        );
      }

      const gateway = new HeleketGateway(merchantId, apiKey);
      const returnUrl = config.payment.returnUrl;
      const webhookUrl = `${config.payment.webhookBaseUrl}/webhooks/heleket`;

      const heleketPayment = await gateway.createPayment({
        amount: Number(payment.totalAmount),
        currency: payment.currency,
        orderId: payment.id,
        urlReturn: `${returnUrl}?paymentId=${payment.id}`,
        urlSuccess: `${returnUrl}?paymentId=${payment.id}`,
        urlCallback: webhookUrl,
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: heleketPayment.uuid,
        externalPaymentUrl: heleketPayment.url,
      });
    } else if (provider.providerId === 'wata') {
      const { apiKey } = provider.credentials;
      if (!apiKey) {
        throw new PaymentError(
          'Wata credentials not configured. Set apiKey in payment provider settings.',
          'WATA_NOT_CONFIGURED',
        );
      }

      const currency = payment.currency as 'RUB' | 'USD' | 'EUR';
      const gateway = new WataGateway(apiKey, provider.testMode);
      const returnUrl = config.payment.returnUrl;

      const wataLink = await gateway.createPaymentLink({
        amount: Number(payment.totalAmount),
        currency,
        orderId: payment.id,
        description: `${productName} - FreshDonate`,
        successRedirectUrl: `${returnUrl}?paymentId=${payment.id}`,
        failRedirectUrl: `${returnUrl}?paymentId=${payment.id}&failed=1`,
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: wataLink.id,
        externalPaymentUrl: wataLink.url,
        meta: {
          ...payment.meta,
          wata: { testMode: provider.testMode },
        },
      });
    } else if (provider.providerId === 'cryptobot') {
      const { apiToken } = provider.credentials;
      if (!apiToken) {
        throw new PaymentError(
          'CryptoBot credentials not configured. Set apiToken in payment provider settings.',
          'CRYPTOBOT_NOT_CONFIGURED',
        );
      }

      const gateway = new CryptoBotGateway(apiToken, provider.testMode);
      const returnUrl = config.payment.returnUrl;

      const invoice = await gateway.createInvoice({
        currencyType: 'fiat',
        fiat: payment.currency as CryptoBotFiat,
        amount: Number(payment.totalAmount),
        description: `${productName} - FreshDonate`,
        payload: payment.id,
        paidBtnName: 'callback',
        paidBtnUrl: `${returnUrl}?paymentId=${payment.id}`,
        expiresIn: 3600,
      });

      const payUrl = CryptoBotGateway.pickPayUrl(invoice);
      if (!payUrl) {
        throw new PaymentError(
          'CryptoBot did not return a pay URL',
          'CRYPTOBOT_CREATE_ERROR',
        );
      }

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: String(invoice.invoice_id),
        externalPaymentUrl: payUrl,
        meta: {
          ...payment.meta,
          cryptobot: { testMode: provider.testMode, hash: invoice.hash },
        },
      });
    } else if (provider.providerId === 'robokassa') {
      const { merchantLogin, password1, password2 } = provider.credentials;
      if (!merchantLogin || !password1 || !password2) {
        throw new PaymentError(
          'Robokassa credentials not configured. Set merchantLogin, password1 and password2 in payment provider settings.',
          'ROBOKASSA_NOT_CONFIGURED',
        );
      }

      const hashAlgorithm = ((provider.providerConfig?.hashAlgorithm as RobokassaHashAlgorithm) || 'sha256');
      const gateway = new RobokassaGateway(
        merchantLogin,
        password1,
        password2,
        provider.testMode,
        hashAlgorithm,
      );

      const invId = RobokassaGateway.makeInvId(payment.id);

      const robokassaFc = readRobokassaFiscalization(provider.providerConfig);
      let robokassaReceipt: RobokassaReceipt | undefined;
      if (robokassaFc) {
        const paymentItems = await PaymentItem.findAll({ where: { paymentId: payment.id } });
        robokassaReceipt = buildRobokassaReceipt(
          paymentItems,
          Number(payment.totalAmount),
          robokassaFc,
        );
      }

      const link = gateway.createPaymentLink({
        amount: Number(payment.totalAmount),
        invId,
        description: `${productName} - FreshDonate`,
        email: payment.customerEmail || undefined,
        userParams: { paymentId: payment.id },
        ...(robokassaReceipt ? { receipt: robokassaReceipt } : {}),
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: String(link.invId),
        externalPaymentUrl: link.url,
        meta: {
          ...payment.meta,
          robokassa: {
            invId: link.invId,
            testMode: provider.testMode,
            hashAlgorithm,
          },
        },
      });
    } else if (provider.providerId === 'tebex') {
      const { webstoreToken, privateKey } = provider.credentials;
      if (!webstoreToken || !privateKey) {
        throw new PaymentError(
          'Tebex credentials not configured. Set webstoreToken and privateKey in payment provider settings.',
          'TEBEX_NOT_CONFIGURED',
        );
      }

      const coinPackages = (provider.providerConfig?.coinPackages || {}) as Record<string, string>;

      const gateway = new TebexGateway(webstoreToken, privateKey);
      const returnUrl = config.payment.returnUrl;

      const checkout = await gateway.createCheckout({
        amount: Number(payment.totalAmount),
        paymentId: payment.id,
        completeUrl: `${returnUrl}?paymentId=${payment.id}`,
        cancelUrl: `${returnUrl}?paymentId=${payment.id}&cancelled=1`,
        coinPackages: coinPackages as any,
        username: payment.customerNickname,
        ipAddress: customerIp || '',
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: checkout.ident,
        externalPaymentUrl: checkout.checkoutUrl,
      });
    } else if (provider.providerId === 'rollypay') {
      const { apiKey, signingSecret } = provider.credentials;
      if (!apiKey || !signingSecret) {
        throw new PaymentError(
          'RollyPay credentials not configured. Set apiKey and signingSecret in payment provider settings.',
          'ROLLYPAY_NOT_CONFIGURED',
        );
      }

      const gateway = new RollyPayGateway(apiKey);
      const returnUrl = config.payment.returnUrl;

      const rollyPayment = await gateway.createPayment({
        amount: Number(payment.totalAmount),
        currency: payment.currency as RollyPayCurrency,
        orderId: payment.id,
        description: `${productName} - FreshDonate`,
        successRedirectUrl: `${returnUrl}?paymentId=${payment.id}`,
        failRedirectUrl: `${returnUrl}?paymentId=${payment.id}&failed=1`,
        test: provider.testMode,
      });

      await payment.update({
        providerId: provider.providerId,
        externalPaymentId: rollyPayment.payment_id,
        externalPaymentUrl: rollyPayment.pay_url,
        meta: {
          ...payment.meta,
          rollypay: { testMode: provider.testMode },
        },
      });
    }
  }

  async handleTBankWebhook(payload: TBankWebhookPayload): Promise<void> {
    if (!isUuid(payload.OrderId)) return;

    const payment = await Payment.findOne({
      where: { id: payload.OrderId, providerId: 'tbank', externalPaymentId: String(payload.PaymentId) },
    });
    if (!payment) return;

    const status = payload.Status;
    if (status === 'CONFIRMED' && payload.Success) {
      const amount = Number(payload.Amount);
      if (payment.currency !== 'RUB' || !Number.isSafeInteger(amount) || amount <= 0
        || amount !== Math.round(Number(payment.totalAmount) * 100)) {
        console.warn(`Т-Банк: сумма или валюта платежа ${payment.id} не совпадает с заказом`);
        return;
      }

      await this.markPaid(payment, { paidAt: new Date() });
    } else if (status === 'REFUNDED' && payload.Success) {
      await this.transition(payment.id, { status: { [Op.ne]: 'refunded' } }, { status: 'refunded' });
    } else if (['CANCELED', 'DEADLINE_EXPIRED', 'REJECTED', 'REVERSED'].includes(status)) {
      await this.transition(
        payment.id,
        { status: 'pending' },
        { status: status === 'DEADLINE_EXPIRED' ? 'expired' : 'failed' },
        { cancelReason: status },
      );
    }
  }

  // notifications are unsigned, so the status comes from the API, not from the body
  async handleYooKassaWebhook(externalId: string): Promise<void> {
    if (!externalId) return;

    const payment = await Payment.findOne({
      where: { externalPaymentId: externalId },
    });
    if (!payment) {
      console.warn(`YooKassa webhook: payment not found for external ID ${externalId}`);
      return;
    }
    if (!isPayable(payment)) return;

    const provider = await PaymentProvider.findOne({ where: { providerId: 'yookassa' } });
    const { shopId, secretKey } = provider?.credentials ?? {};
    if (!shopId || !secretKey) {
      console.warn(`YooKassa webhook: credentials not configured, payment ${payment.id} left as ${payment.status}`);
      return;
    }

    const gateway = new YooKassaGateway(shopId, secretKey);
    const object = await gateway.getPayment(externalId);

    if (object.status === 'succeeded') {
      const paidAmount = object.amount ? Number(object.amount.value) : Number(payment.totalAmount);
      const incomeAmount = object.income_amount ? Number(object.income_amount.value) : undefined;

      const updateData: Record<string, any> = {
        paidAt: new Date(object.captured_at || new Date()),
        totalAmount: paidAmount,
        currency: object.amount?.currency || payment.currency,
      };

      if (incomeAmount !== undefined) {
        const realCommission = Math.round((paidAmount - incomeAmount) * 100) / 100;
        const realPercent = paidAmount > 0
          ? Math.round((realCommission / paidAmount) * 10000) / 100
          : 0;
        updateData.providerAmount = incomeAmount;
        updateData.commissionAmount = realCommission;
        updateData.commissionPercent = realPercent;
      }

      if (!(await this.markPaid(payment, updateData))) return;

      console.log(`YooKassa: payment ${payment.id} succeeded (external: ${externalId})`);
    } else if (object.status === 'canceled' && payment.status === 'pending') {
      const changed = await this.transition(payment.id, { status: 'pending' }, { status: 'failed' }, {
        cancelReason: object.cancellation_details?.reason || 'unknown',
        cancelParty: object.cancellation_details?.party || 'unknown',
      });
      if (!changed) return;

      console.log(`YooKassa: payment ${payment.id} canceled (external: ${externalId})`);
    } else if (object.status === 'waiting_for_capture') {
      // Auto-capture: confirm immediately so the buyer's card is actually charged.
      await gateway.capturePayment(externalId, Number(payment.totalAmount), payment.currency);
    }
  }

  async handleHeleketWebhook(payload: Record<string, any>): Promise<void> {
    // Heleket uses order_id = our payment.id; fall back to externalPaymentId.
    const paymentId = payload.order_id || payload.uuid;
    if (!paymentId) return;

    let payment = isUuid(paymentId) ? await Payment.findByPk(paymentId) : null;
    if (!payment && payload.uuid) {
      payment = await Payment.findOne({
        where: { externalPaymentId: String(payload.uuid) },
      });
    }
    if (!payment) {
      console.warn(`Heleket webhook: payment not found for order_id=${payload.order_id} uuid=${payload.uuid}`);
      return;
    }

    const status = payload.status;
    const isFinal = payload.is_final;

    if (status === 'paid' || status === 'paid_over') {
      const paidAmount = payload.payment_amount ? Number(payload.payment_amount) : Number(payment.totalAmount);
      const merchantAmount = payload.merchant_amount ? Number(payload.merchant_amount) : undefined;
      const commission = payload.commission ? Number(payload.commission) : undefined;

      const updateData: Record<string, any> = {
        paidAt: new Date(),
        currency: payload.payer_currency || payment.currency,
      };

      if (merchantAmount !== undefined && commission !== undefined) {
        updateData.providerAmount = merchantAmount;
        updateData.commissionAmount = commission;
        updateData.commissionPercent = paidAmount > 0
          ? Math.round((commission / paidAmount) * 10000) / 100
          : 0;
      }

      const changed = await this.markPaid(payment, updateData, {
        heleket: {
          txid: payload.txid,
          network: payload.network,
          payerCurrency: payload.payer_currency,
          from: payload.from,
          paymentAmountUsd: payload.payment_amount_usd,
        },
      });
      if (!changed) return;

      console.log(`Heleket: payment ${payment.id} succeeded (uuid: ${payload.uuid}, txid: ${payload.txid})`);

    } else if (['cancel', 'fail', 'system_fail'].includes(status) && isFinal && payment.status === 'pending') {
      const changed = await this.transition(payment.id, { status: 'pending' }, { status: 'failed' }, {
        cancelReason: status,
        heleket: {
          uuid: payload.uuid,
          network: payload.network,
        },
      });
      if (!changed) return;

      console.log(`Heleket: payment ${payment.id} failed with status ${status} (uuid: ${payload.uuid})`);
    }
  }

  async handleCryptoBotWebhook(update: CryptoBotWebhookUpdate): Promise<void> {
    if (update.update_type !== 'invoice_paid') return;

    const invoice = update.payload;
    if (!invoice) return;

    let payment: Payment | null = null;
    if (isUuid(invoice.payload)) {
      payment = await Payment.findByPk(invoice.payload);
    }
    if (!payment) {
      payment = await Payment.findOne({
        where: { externalPaymentId: String(invoice.invoice_id) },
      });
    }
    if (!payment) {
      console.warn(
        `CryptoBot webhook: payment not found (invoice_id=${invoice.invoice_id} payload=${invoice.payload})`,
      );
      return;
    }

    if (invoice.status !== 'paid') return;

    // CryptoBot quotes fees in the paid asset. We keep our pre-charge fiat
    // total and percent and only stash the fee+asset+paid amount for analytics.
    const updateData: Record<string, any> = {
      paidAt: invoice.paid_at ? new Date(invoice.paid_at) : new Date(),
      externalPaymentId: String(invoice.invoice_id),
    };

    const changed = await this.markPaid(payment, updateData, {
      cryptobot: {
        ...(payment.meta.cryptobot || {}),
        invoiceId: invoice.invoice_id,
        hash: invoice.hash,
        paidAsset: invoice.paid_asset,
        paidAmount: invoice.paid_amount,
        paidFiatRate: invoice.paid_fiat_rate,
        feeAsset: invoice.fee_asset,
        feeAmount: invoice.fee_amount,
        paidAnonymously: invoice.paid_anonymously,
        comment: invoice.comment,
      },
    });
    if (!changed) return;

    console.log(
      `CryptoBot: payment ${payment.id} succeeded (invoice: ${invoice.invoice_id}, asset: ${invoice.paid_asset})`,
    );
  }

  async handleWataWebhook(payload: WataWebhookPayload): Promise<void> {
    // Wata pre-payment notifications may arrive without a transactionStatus -
    // safe to ignore until the post-payment one lands.
    const status = payload.transactionStatus || payload.status;
    if (!status) {
      return;
    }

    let payment: Payment | null = null;

    if (isUuid(payload.orderId)) {
      payment = await Payment.findByPk(payload.orderId);
    }

    if (!payment) {
      const externalIds = [payload.transactionId, payload.paymentLinkId].filter(Boolean) as string[];
      if (externalIds.length > 0) {
        payment = await Payment.findOne({
          where: { externalPaymentId: { [Op.in]: externalIds } },
        });
      }
    }

    if (!payment) {
      console.warn(
        `Wata webhook: payment not found (orderId=${payload.orderId} tx=${payload.transactionId} link=${payload.paymentLinkId})`,
      );
      return;
    }

    if (status === 'Paid') {
      const paidAmount = payload.amount !== undefined ? Number(payload.amount) : Number(payment.totalAmount);

      // Wata webhooks don't carry commission - keep our pre-charge estimate.
      const changed = await this.markPaid(payment, {
        paidAt: payload.paymentTime ? new Date(payload.paymentTime) : new Date(),
        totalAmount: paidAmount,
        currency: payload.currency || payment.currency,
        externalPaymentId: payload.transactionId || payment.externalPaymentId,
      }, {
        wata: {
          ...(payment.meta.wata || {}),
          transactionId: payload.transactionId,
          paymentLinkId: payload.paymentLinkId,
        },
      });
      if (!changed) return;

      console.log(`Wata: payment ${payment.id} succeeded (tx: ${payload.transactionId})`);
    } else if (status === 'Declined' && payment.status === 'pending') {
      const changed = await this.transition(payment.id, { status: 'pending' }, { status: 'failed' }, {
        cancelReason: payload.errorCode || 'declined',
        wata: {
          ...(payment.meta.wata || {}),
          transactionId: payload.transactionId,
          errorCode: payload.errorCode,
          errorDescription: payload.errorDescription,
        },
      });
      if (!changed) return;

      console.log(`Wata: payment ${payment.id} declined (${payload.errorCode || 'unknown'})`);
    }
  }

  // Robokassa ResultURL: form-urlencoded body. We resolve the payment by
  // Shp_paymentId (our UUID) first, then fall back to InvId stored in
  // externalPaymentId. Returns true on success - caller responds with
  // `OK<InvId>` so Robokassa stops retrying.
  async handleRobokassaWebhook(payload: RobokassaWebhookPayload): Promise<boolean> {
    if (!payload.OutSum || !payload.InvId) return false;

    let payment: Payment | null = null;

    const shpPaymentId = payload.Shp_paymentId;
    if (isUuid(shpPaymentId)) {
      payment = await Payment.findByPk(shpPaymentId);
    }

    if (!payment) {
      payment = await Payment.findOne({
        where: {
          providerId: 'robokassa',
          externalPaymentId: payload.InvId,
        },
      });
    }

    if (!payment) {
      console.warn(
        `Robokassa webhook: payment not found (InvId=${payload.InvId} shpPaymentId=${shpPaymentId})`,
      );
      return false;
    }

    const paidAmount = Number(payload.OutSum);
    const fee = payload.Fee !== undefined ? Number(payload.Fee) : undefined;

    const updateData: Record<string, any> = {
      paidAt: new Date(),
      totalAmount: Number.isFinite(paidAmount) ? paidAmount : Number(payment.totalAmount),
    };

    if (fee !== undefined && Number.isFinite(fee)) {
      updateData.commissionAmount = fee;
      updateData.providerAmount = Math.round((paidAmount - fee) * 100) / 100;
      updateData.commissionPercent = paidAmount > 0
        ? Math.round((fee / paidAmount) * 10000) / 100
        : 0;
    }

    const changed = await this.markPaid(payment, updateData, {
      robokassa: {
        ...(payment.meta.robokassa || {}),
        invId: payload.InvId,
        paymentMethod: payload.PaymentMethod,
        incCurrLabel: payload.IncCurrLabel,
        email: payload.EMail,
      },
    });
    if (!changed) return true;

    console.log(`Robokassa: payment ${payment.id} succeeded (InvId: ${payload.InvId})`);
    return true;
  }

  // Tebex webhooks are wrapped as { id, type, date, subject }. We key off
  // the `type` (payment.completed / declined / refunded) and look up the
  // Payment by the `payment_id` we stashed in basket.custom at checkout
  // creation. Falls back to matching by external transaction_id.
  async handleTebexWebhook(envelope: TebexWebhookEnvelope): Promise<void> {
    const { type, subject } = envelope;

    // Tebex sends `validation.webhook` once when a new endpoint is added in
    // their panel - no subject, nothing to process, just ack it.
    if (type === 'validation.webhook' || !subject) {
      return;
    }

    const customPaymentId = (subject.custom as Record<string, any> | undefined)?.payment_id
      || subject.products?.[0]?.custom?.payment_id as string | undefined;

    let payment: Payment | null = null;
    if (isUuid(customPaymentId)) {
      payment = await Payment.findByPk(customPaymentId);
    }
    if (!payment && subject.transaction_id) {
      payment = await Payment.findOne({
        where: { externalPaymentId: subject.transaction_id },
      });
    }
    if (!payment) {
      console.warn(
        `Tebex webhook: payment not found (type=${type} tx=${subject.transaction_id} custom=${customPaymentId})`,
      );
      return;
    }

    if (type === 'payment.completed') {
      const paidAmount = subject.price_paid?.amount ?? subject.price?.amount ?? Number(payment.totalAmount);
      const gatewayFee = subject.fees?.gateway?.amount;

      const updateData: Record<string, any> = {
        paidAt: new Date(),
        totalAmount: paidAmount,
        currency: subject.price_paid?.currency || subject.price?.currency || payment.currency,
        externalPaymentId: subject.transaction_id || payment.externalPaymentId,
      };

      if (gatewayFee !== undefined) {
        updateData.commissionAmount = gatewayFee;
        updateData.providerAmount = Math.round((paidAmount - gatewayFee) * 100) / 100;
        updateData.commissionPercent = paidAmount > 0
          ? Math.round((gatewayFee / paidAmount) * 10000) / 100
          : 0;
      }

      const changed = await this.markPaid(payment, updateData, {
        tebex: {
          transactionId: subject.transaction_id,
          paymentMethod: subject.payment_method?.name,
          customerEmail: subject.customer?.email,
        },
      });
      if (!changed) return;

      console.log(`Tebex: payment ${payment.id} completed (tx: ${subject.transaction_id})`);
    } else if (type === 'payment.declined' && payment.status === 'pending') {
      const changed = await this.transition(payment.id, { status: 'pending' }, { status: 'failed' }, {
        cancelReason: subject.decline_reason?.code || 'declined',
        tebex: {
          transactionId: subject.transaction_id,
          declineMessage: subject.decline_reason?.message,
        },
      });
      if (!changed) return;

      console.log(`Tebex: payment ${payment.id} declined (${subject.decline_reason?.code || 'unknown'})`);
    } else if (type === 'payment.refunded' && (payment.status === 'paid' || payment.status === 'delivered')) {
      const changed = await this.transition(payment.id, { status: { [Op.in]: ['paid', 'delivered'] } }, { status: 'refunded' }, {
        tebex: {
          ...((payment.meta as Record<string, any>).tebex || {}),
          refundedAt: new Date().toISOString(),
          transactionId: subject.transaction_id,
        },
      });
      if (!changed) return;
      await this.deliveryService.cancelPending(payment.id);

      console.log(`Tebex: payment ${payment.id} refunded (tx: ${subject.transaction_id})`);
    }
  }

  async handleRollyPayWebhook(payload: RollyPayWebhookPayload): Promise<void> {
    const { status } = payload;
    if (!status) return;

    let payment: Payment | null = null;
    if (isUuid(payload.order_id)) {
      payment = await Payment.findByPk(payload.order_id);
    }
    if (!payment && payload.payment_id) {
      payment = await Payment.findOne({
        where: { providerId: 'rollypay', externalPaymentId: payload.payment_id },
      });
    }
    if (!payment) {
      console.warn(
        `RollyPay webhook: payment not found (order_id=${payload.order_id} payment_id=${payload.payment_id})`,
      );
      return;
    }

    if (payload.test && !payment.meta.rollypay?.testMode) {
      console.warn(`RollyPay webhook: test event ignored for live payment ${payment.id}`);
      return;
    }

    const rollypayMeta = {
      ...(payment.meta.rollypay || {}),
      paymentId: payload.payment_id,
      status,
    };

    if (status === 'paid') {
      const changed = await this.markPaid(payment, { paidAt: new Date() }, { rollypay: rollypayMeta });
      if (!changed) return;

      console.log(`RollyPay: payment ${payment.id} succeeded (${payload.payment_id})`);
    } else if ((status === 'canceled' || status === 'expired') && payment.status === 'pending') {
      const changed = await this.transition(
        payment.id,
        { status: 'pending' },
        { status: status === 'expired' ? 'expired' : 'failed' },
        { cancelReason: status, rollypay: rollypayMeta },
      );
      if (!changed) return;

      console.log(`RollyPay: payment ${payment.id} ${status} (${payload.payment_id})`);
    } else if ((status === 'refunded' || status === 'chargeback') && (payment.status === 'paid' || payment.status === 'delivered')) {
      const changed = await this.transition(
        payment.id,
        { status: { [Op.in]: ['paid', 'delivered'] } },
        { status: 'refunded' },
        { rollypay: { ...rollypayMeta, refundedAt: new Date().toISOString() } },
      );
      if (!changed) return;
      await this.deliveryService.cancelPending(payment.id);

      console.log(`RollyPay: payment ${payment.id} ${status} (${payload.payment_id})`);
    }
  }

  async confirmPayment(paymentId: string): Promise<PaymentDto> {
    const payment = await Payment.findByPk(paymentId);
    if (!payment) throw new NotFoundError('Payment not found');
    // Allow rescuing an auto-expired payment too - useful when webhook
    // arrived late or buyer paid offline.
    if (!(await this.markPaid(payment, { paidAt: new Date() }, {}, { waitForDelivery: true }))) {
      throw new ValidationError('Payment is not pending');
    }

    await payment.reload();

    return toDto(payment);
  }

  async findAll(options?: {
    status?: PaymentStatus;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: PaymentDto[]; total: number }> {
    const where: any = {};
    if (options?.status) {
      where.status = options.status;
    }
    if (options?.search) {
      where[Op.or] = [
        { productName: { [Op.iLike]: `%${options.search}%` } },
        { customerNickname: { [Op.iLike]: `%${options.search}%` } },
        { customerEmail: { [Op.iLike]: `%${options.search}%` } },
      ];
    }

    const { rows, count } = await Payment.findAndCountAll({
      where,
      order: [['created_at', 'DESC']],
      limit: options?.limit || 50,
      offset: options?.offset || 0,
    });

    return { items: rows.map((p) => toDto(p)), total: count };
  }

  async findById(id: string): Promise<PaymentDto | null> {
    if (!isUuid(id)) return null;
    const payment = await Payment.findByPk(id, {
      include: [{ model: PaymentItem, required: false }],
    });
    if (!payment) return null;

    // Lazy-expire on read so /payments/:id/status flips immediately without
    // waiting for the sweeper.
    if (this.expirationService.isStale(payment)) {
      await this.transition(payment.id, { status: 'pending' }, { status: 'expired' });
      await payment.reload();
    }

    sortPaymentItems(payment);
    return toDto(payment);
  }

  async findByNickname(nickname: string): Promise<PaymentDto[]> {
    const payments = await Payment.findAll({
      where: { customerNickname: nickname },
      order: [['created_at', 'DESC']],
    });
    return payments.map((p) => toDto(p));
  }

  async getStats(): Promise<{
    revenueByCurrency: { currency: string; total: number; commission: number; provider: number }[];
    totalPayments: number;
    totalCustomers: number;
    recentPayments: PaymentDto[];
  }> {
    const paidWhere = { status: { [Op.in]: ['paid', 'delivered'] } };

    const [revenueRaw, totalPayments, totalCustomers, recentRows] = await Promise.all([
      Payment.findAll({
        attributes: [
          'currency',
          [fn('COALESCE', fn('SUM', col('total_amount')), 0), 'total'],
          [fn('COALESCE', fn('SUM', col('commission_amount')), 0), 'commission'],
          [fn('COALESCE', fn('SUM', col('provider_amount')), 0), 'provider'],
        ],
        where: paidWhere,
        group: ['currency'],
        raw: true,
      }),
      Payment.count({ where: paidWhere }),
      this.customerService.getCount(),
      Payment.findAll({
        order: [['created_at', 'DESC']],
        limit: 10,
      }),
    ]);

    const revenueByCurrency = revenueRaw as unknown as {
      currency: string; total: string; commission: string; provider: string;
    }[];

    return {
      revenueByCurrency: revenueByCurrency.map((r) => ({
        currency: r.currency,
        total: Number(r.total) || 0,
        commission: Number(r.commission) || 0,
        provider: Number(r.provider) || 0,
      })),
      totalPayments,
      totalCustomers,
      recentPayments: recentRows.map((p) => toDto(p)),
    };
  }

  async getRevenueChart(options: {
    from: string;
    to: string;
    period: 'hourly' | 'daily' | 'weekly' | 'monthly';
    currency?: string;
    tz?: string;
  }): Promise<{ date: string; amount: number; count: number }[]> {
    const { from, to, period, currency, tz } = options;

    const settings = await this.settingsService.get();
    const requested = currency?.toUpperCase();
    const target =
      requested && isSupportedCurrency(requested) ? requested : settings.base_currency;

    const safeTz = resolveTimeZone(tz);

    // Truncate into the admin's local calendar, not the DB server's. Wrap the
    // bucket in to_char so the value comes back as plain text in date-time form
    // (no trailing Z), which the browser's Date parser interprets as local
    // time — letting the frontend's local-tz interval enumerator line up the
    // buckets without an extra TZ shift.
    const truncBucket = period === 'monthly'
      ? `date_trunc('month', paid_at AT TIME ZONE '${safeTz}')`
      : period === 'weekly'
        ? `date_trunc('week', paid_at AT TIME ZONE '${safeTz}')`
        : period === 'hourly'
          ? `date_trunc('hour', paid_at AT TIME ZONE '${safeTz}')`
          : `date_trunc('day', paid_at AT TIME ZONE '${safeTz}')`;
    const truncFn = `to_char(${truncBucket}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

    const amountInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'total_amount',
      'currency',
    );

    const results = await Payment.findAll({
      attributes: [
        [literal(truncFn), 'date'],
        [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
        [fn('COUNT', col('id')), 'count'],
      ],
      where: {
        status: { [Op.in]: ['paid', 'delivered'] },
        paidAt: {
          [Op.gte]: new Date(from),
          [Op.lte]: new Date(to),
        },
      },
      group: [literal(truncFn)] as any,
      order: [[literal(truncFn), 'ASC']] as any,
      raw: true,
    }) as unknown as { date: string; amount: string; count: string }[];

    return results.map((r) => ({
      date: r.date,
      amount: Number(r.amount) || 0,
      count: Number(r.count) || 0,
    }));
  }

  async getSummary(options: {
    from: string;
    to: string;
    currency?: string;
    tz?: string;
  }): Promise<StatsSummary> {
    const { from, to, currency, tz } = options;

    const settings = await this.settingsService.get();
    const requested = currency?.toUpperCase();
    const target =
      requested && isSupportedCurrency(requested) ? requested : settings.base_currency;

    const safeTz = resolveTimeZone(tz);

    const fromDate = new Date(from);
    const toDate = new Date(to);
    const lengthMs = Math.max(0, toDate.getTime() - fromDate.getTime());
    // Previous window ends just before current starts (1ms gap to avoid
    // double-counting an edge payment) and has the same length.
    const prevTo = new Date(fromDate.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - lengthMs);

    const amountInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'total_amount',
      'currency',
    );
    const commissionInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'commission_amount',
      'currency',
    );
    // Same conversion but table-qualified, for the payment_items ⋈ payments
    // join that powers the per-product breakdown.
    const amountInTargetQualified = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'p.total_amount',
      'p.currency',
    );

    // Format the day directly to a string in PostgreSQL so the result is not
    // re-interpreted as Node-local `timestamp without time zone` by the pg
    // driver (which would shift the bucket when Node's TZ differs).
    const dailyTrunc = `to_char(date_trunc('day', paid_at AT TIME ZONE '${safeTz}'), 'YYYY-MM-DD')`;
    const paidStatuses = { [Op.in]: ['paid', 'delivered'] as PaymentStatus[] };
    const currentWhere = {
      status: paidStatuses,
      paidAt: { [Op.gte]: fromDate, [Op.lte]: toDate },
    };
    const prevWhere = {
      status: paidStatuses,
      paidAt: { [Op.gte]: prevFrom, [Op.lte]: prevTo },
    };

    type DailyRow = { date: string; amount: string; commission: string; count: string; customers: string };
    type AggRow = { amount: string; commission: string; count: string; customers: string } | null;
    type ProviderRow = { providerId: string | null; amount: string; count: string };
    type ProductRow = { productId: string; productName: string; amount: string; count: string };

    const hourExpr = `EXTRACT(HOUR FROM paid_at AT TIME ZONE '${safeTz}')::int`;
    const weekdayExpr = `EXTRACT(ISODOW FROM paid_at AT TIME ZONE '${safeTz}')::int`;
    const activityQuery = (expr: string) => Payment.findAll({
      attributes: [
        [literal(expr), 'bucket'],
        [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
        [fn('COUNT', col('id')), 'count'],
      ],
      where: currentWhere,
      group: [literal(expr)] as any,
      raw: true,
    });

    const [dailyRows, currentAgg, prevAgg, providerRows, productRows, hourRows, weekdayRows] = (await Promise.all([
      Payment.findAll({
        attributes: [
          [literal(dailyTrunc), 'date'],
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: currentWhere,
        group: [literal(dailyTrunc)] as any,
        order: [[literal(dailyTrunc), 'ASC']] as any,
        raw: true,
      }),
      Payment.findOne({
        attributes: [
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: currentWhere,
        raw: true,
      }),
      Payment.findOne({
        attributes: [
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: prevWhere,
        raw: true,
      }),
      Payment.findAll({
        attributes: [
          'providerId',
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COUNT', col('id')), 'count'],
        ],
        where: currentWhere,
        group: ['providerId'],
        raw: true,
      }),
      // Per-product revenue is computed from payment_items so cart orders are
      // attributed correctly: each order's charged amount (in the target
      // currency) is split across its items in proportion to their line_total.
      // Legacy single-item payments have ratio 1, i.e. identical to before.
      Payment.sequelize!.query(
        `SELECT pi.product_id AS "productId",
                pi.product_name AS "productName",
                COALESCE(SUM((${amountInTargetQualified}) * (pi.line_total / NULLIF(p.product_price, 0))), 0) AS amount,
                COUNT(DISTINCT p.id) AS count
           FROM payment_items pi
           JOIN payments p ON p.id = pi.payment_id
          WHERE p.status IN ('paid', 'delivered')
            AND p.paid_at >= :from
            AND p.paid_at <= :to
          GROUP BY pi.product_id, pi.product_name
          ORDER BY amount DESC
          LIMIT 10`,
        { replacements: { from: fromDate, to: toDate }, type: QueryTypes.SELECT },
      ),
      activityQuery(hourExpr),
      activityQuery(weekdayExpr),
    ])) as unknown as [DailyRow[], AggRow, AggRow, ProviderRow[], ProductRow[], ActivityRow[], ActivityRow[]];

    const amountByDay = new Map<string, number>();
    const commissionByDay = new Map<string, number>();
    const countByDay = new Map<string, number>();
    const customersByDay = new Map<string, number>();
    for (const row of dailyRows) {
      const dayKey = truncatedRowToDayKey(row.date);
      amountByDay.set(dayKey, Number(row.amount) || 0);
      commissionByDay.set(dayKey, Number(row.commission) || 0);
      countByDay.set(dayKey, Number(row.count) || 0);
      customersByDay.set(dayKey, Number(row.customers) || 0);
    }

    const days = eachDayInTz(fromDate, toDate, safeTz);
    const round2 = (n: number): number => Math.round(n * 100) / 100;

    const revenueSparkline = days.map((d) => round2(amountByDay.get(d) || 0));
    const commissionSparkline = days.map((d) => round2(commissionByDay.get(d) || 0));
    const countSparkline = days.map((d) => countByDay.get(d) || 0);
    const customersSparkline = days.map((d) => customersByDay.get(d) || 0);
    const avgSparkline = days.map((d) => {
      const amt = amountByDay.get(d) || 0;
      const cnt = countByDay.get(d) || 0;
      return cnt > 0 ? round2(amt / cnt) : 0;
    });

    const curRevenue = Number(currentAgg?.amount) || 0;
    const curCommission = Number(currentAgg?.commission) || 0;
    const curCount = Number(currentAgg?.count) || 0;
    const curCustomers = Number(currentAgg?.customers) || 0;
    const curAvg = curCount > 0 ? curRevenue / curCount : 0;

    const prevRevenue = Number(prevAgg?.amount) || 0;
    const prevCommission = Number(prevAgg?.commission) || 0;
    const prevCount = Number(prevAgg?.count) || 0;
    const prevCustomers = Number(prevAgg?.customers) || 0;
    const prevAvg = prevCount > 0 ? prevRevenue / prevCount : 0;

    return {
      currency: target,
      revenue: {
        current: round2(curRevenue),
        previous: round2(prevRevenue),
        sparkline: revenueSparkline,
      },
      commission: {
        current: round2(curCommission),
        previous: round2(prevCommission),
        sparkline: commissionSparkline,
      },
      customers: {
        current: curCustomers,
        previous: prevCustomers,
        sparkline: customersSparkline,
      },
      avgOrder: {
        current: round2(curAvg),
        previous: round2(prevAvg),
        sparkline: avgSparkline,
      },
      payments: {
        current: curCount,
        previous: prevCount,
        sparkline: countSparkline,
      },
      paymentProviders: providerRows.map((p) => ({
        providerId: p.providerId,
        count: Number(p.count) || 0,
        amount: round2(Number(p.amount) || 0),
      })),
      topProducts: productRows.map((p) => ({
        productId: p.productId,
        productName: p.productName,
        count: Number(p.count) || 0,
        amount: round2(Number(p.amount) || 0),
      })),
      byHour: toActivityBuckets(hourRows, 24, 0),
      byWeekday: toActivityBuckets(weekdayRows, 7, 1),
    };
  }

  async getFunnel(options: { from: string; to: string }): Promise<StatsFunnel> {
    const from = new Date(options.from);
    const to = new Date(options.to);

    type OrderRow = Pick<Payment, 'customerNickname' | 'providerId' | 'status' | 'createdAt' | 'paidAt' | 'deliveredAt'>;
    type ReasonRow = { reason: string; count: string };

    const [orderRows, reasonRows] = (await Promise.all([
      Payment.findAll({
        attributes: ['customerNickname', 'providerId', 'status', 'createdAt', 'paidAt', 'deliveredAt'],
        where: { createdAt: { [Op.gte]: from, [Op.lte]: new Date(to.getTime() + RETURN_WINDOW_MS) } },
        raw: true,
      }),
      Payment.findAll({
        attributes: [
          [literal(`COALESCE(meta->>'cancelReason', 'unknown')`), 'reason'],
          [fn('COUNT', col('id')), 'count'],
        ],
        where: { createdAt: { [Op.gte]: from, [Op.lte]: to }, status: 'failed', paidAt: null },
        group: [literal(`COALESCE(meta->>'cancelReason', 'unknown')`)] as any,
        order: [[literal('"count"'), 'DESC']] as any,
        limit: 6,
        raw: true,
      }),
    ])) as unknown as [OrderRow[], ReasonRow[]];

    const orders: FunnelOrder[] = orderRows.map((o) => ({
      nickname: o.customerNickname,
      providerId: o.providerId,
      status: o.status,
      createdAt: new Date(o.createdAt),
      paidAt: o.paidAt ? new Date(o.paidAt) : null,
      deliveredAt: o.deliveredAt ? new Date(o.deliveredAt) : null,
    }));

    return {
      ...buildFunnel(orders, to),
      declineReasons: reasonRows.map((r) => ({ reason: r.reason, count: Number(r.count) || 0 })),
    };
  }
}

type ActivityRow = { bucket: number | string; amount: string; count: string };

function toActivityBuckets(rows: ActivityRow[], size: number, offset: number): ActivityBucket[] {
  const buckets: ActivityBucket[] = Array.from({ length: size }, () => ({ count: 0, amount: 0 }));
  for (const row of rows) {
    const index = Number(row.bucket) - offset;
    if (index < 0 || index >= size) continue;
    buckets[index] = {
      count: Number(row.count) || 0,
      amount: Math.round((Number(row.amount) || 0) * 100) / 100,
    };
  }
  return buckets;
}

function resolveTimeZone(tz?: string): string {
  if (!tz) return 'UTC';
  try {
    // Throws RangeError for invalid IANA names — safe against SQL injection
    // because we only embed strings that pass this validation.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function formatDayInTz(d: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${day}`;
}

function eachDayInTz(from: Date, to: Date, tz: string): string[] {
  const startStr = formatDayInTz(from, tz);
  const endStr = formatDayInTz(to, tz);
  const days: string[] = [];
  const cur = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${endStr}T00:00:00Z`);
  while (cur <= end) {
    days.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

function truncatedRowToDayKey(value: string | Date): string {
  return String(value).slice(0, 10);
}
