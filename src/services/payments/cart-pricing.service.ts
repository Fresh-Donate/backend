import { Op } from 'sequelize';
import { NotFoundError, ValidationError } from '@/core';
import { Group } from '@/models/group.model';
import { Product } from '@/models/product.model';
import { Promotion } from '@/models/promotion.model';
import { Server } from '@/models/server.model';
import { activePromotionsAt, applyDiscount, totalDiscountPercent } from '@/services/promotion.service';
import { UpgradePricingService } from '@/services/upgrade-pricing.service';
import type { CartItemInput, CartPreviewDto, CartPreviewItem, UpgradeEvaluation } from '@/types';

interface PricedCartItem {
  product: Product;
  count: number;
  unitPrice: number;
  unitOriginalPrice: number;
  discountPercent: number;
  upgradeDiscount: number;
  lineTotal: number;
  upgrade: UpgradeEvaluation;
}

export class CartPricingService {
  constructor(private readonly upgrades = new UpgradePricingService()) {}

  async previewPrice(nickname: string, productId: string): Promise<UpgradeEvaluation> {
    return this.upgrades.evaluate(nickname, productId);
  }

  // Whole-basket pricing for the checkout screen: per-line promo + upgrade
  // evaluation, currency-mixing detection and same-upgrade-group conflict
  // detection. Mirrors what createOrder will charge, so the UI can disable the
  // pay button before the user is ever charged.
  async previewCart(nickname: string, inputs: CartItemInput[]): Promise<CartPreviewDto> {
    const products = await this.loadProducts(inputs);
    const items: CartPreviewItem[] = [];
    const upgradeGroupOwners = new Map<string, number>(); // groupId -> item index
    let currency: string | null = null;
    let currencyMismatch = false;

    for (const { product, requestedCount } of products) {
      if (!product) continue; // dropped silently; create() will hard-fail

      if (currency === null) currency = product.currency;
      else if (product.currency !== currency) currencyMismatch = true;

      const { count, unitPrice, unitOriginalPrice, lineTotal, discountPercent, upgradeDiscount, upgrade } =
        await this.priceItem(nickname, product, requestedCount);

      const index = items.length;
      let groupConflict = false;
      for (const group of product.groups || []) {
        if (!group.upgradeMode) continue;
        const ownerIdx = upgradeGroupOwners.get(group.id);
        if (ownerIdx !== undefined) {
          groupConflict = true;
          items[ownerIdx].groupConflict = true;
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
        discountPercent,
        upgradeDiscount,
        blocked: upgrade.blocked,
        blockedReference: upgrade.reference
          ? { productName: upgrade.reference.productName, referencePrice: upgrade.reference.referencePrice }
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

  async resolve(nickname: string, inputs: CartItemInput[], isCart: boolean, enforceServerBinding: boolean) {
    const products = await this.loadProducts(inputs, enforceServerBinding);
    if (products.length === 0) throw new ValidationError('Корзина пуста.');

    // Per-item resolution: count rules, currency unification, upgrade pricing.
    const resolved: PricedCartItem[] = [];
    const blocked: { productName: string; referenceName?: string }[] = [];
    const upgradeGroupOwners = new Map<string, string>(); // groupId -> productName
    let orderCurrency: string | null = null;

    for (const { product, requestedCount } of products) {
      if (!product) {
        throw isCart
          ? new ValidationError('Один из товаров в корзине больше недоступен. Обновите корзину.')
          : new NotFoundError('Product not found');
      }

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

      const item = await this.priceItem(nickname, product, requestedCount);
      if (item.upgrade.blocked) {
        blocked.push({ productName: product.name, referenceName: item.upgrade.reference?.productName });
        continue;
      }

      resolved.push(item);
    }

    if (blocked.length > 0) {
      const first = blocked[0];
      if (!isCart) {
        throw new ValidationError(
          first.referenceName
            ? `Этот товар нельзя купить - на нике "${nickname}" уже есть "${first.referenceName}" из этой группы.`
            : 'Этот товар уже куплен на указанном нике.',
        );
      }
      const names = blocked.map((b) => `«${b.productName}»`).join(', ');
      throw new ValidationError(
        `Эти товары нельзя купить на нике "${nickname}" - уберите их из корзины: ${names}.`,
      );
    }

    const currency = orderCurrency || 'RUB';
    const total = Math.round(
      resolved.reduce((sum, r) => sum + r.lineTotal, 0) * 100,
    ) / 100;

    return { items: resolved, currency, total };
  }

  private async loadProducts(inputs: CartItemInput[], includeServers = false) {
    const counts = new Map<string, number>();
    for (const input of inputs) {
      if (!input?.productId) continue;
      const count = Math.max(1, Math.floor(Number(input.count) || 1));
      counts.set(input.productId, (counts.get(input.productId) ?? 0) + count);
    }
    if (counts.size === 0) return [];

    const products = await Product.findAll({
      where: { id: { [Op.in]: [...counts.keys()] } },
      include: [
        { model: Promotion, through: { attributes: [] }, required: false },
        { model: Group, through: { attributes: [] }, required: false },
        ...(includeServers ? [{ model: Server, through: { attributes: [] }, required: false }] : []),
      ],
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    return [...counts].map(([id, requestedCount]) => ({ product: productById.get(id), requestedCount }));
  }

  private async priceItem(nickname: string, product: Product, requestedCount: number): Promise<PricedCartItem> {
    const count = product.type === 'privilege' || !product.allowCustomCount ? 1 : requestedCount;
    const unitOriginalPrice = Number(product.price);
    const discountPercent = totalDiscountPercent(activePromotionsAt(product.promotions));
    const discountedUnit = applyDiscount(unitOriginalPrice, discountPercent);
    const upgrade = await this.upgrades.evaluateProduct(nickname, product, discountedUnit);
    const unitPrice = upgrade.finalUnitPrice;

    return {
      product,
      count,
      unitOriginalPrice,
      unitPrice,
      discountPercent,
      upgradeDiscount: upgrade.upgradeDiscount,
      lineTotal: Math.round(unitPrice * count * 100) / 100,
      upgrade,
    };
  }
}
