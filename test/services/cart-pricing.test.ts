import { deepStrictEqual, strictEqual } from 'node:assert';
import { test } from 'node:test';
import '@/config/database';
import { Product } from '@/models/product.model';
import { Promotion } from '@/models/promotion.model';
import { CartPricingService } from '@/services/payments/cart-pricing.service';

test('cart preview and checkout share promotion pricing and product count rules', async (t) => {
  const item = Product.build({
    id: 'b809780e-ab06-4b28-a849-ccb67c0663b0',
    name: 'Items', price: 10, currency: 'RUB', quantity: 2, type: 'item', allowCustomCount: true,
  });
  item.promotions = [Promotion.build({
    name: 'Sale', discountPercent: 20,
    startsAt: new Date('2000-01-01'), endsAt: new Date('2100-01-01'),
  })];
  const privilege = Product.build({
    id: '2e7800f5-64d0-4553-8635-abd9cef21cc9',
    name: 'Rank', price: 30, currency: 'RUB', quantity: 1, type: 'privilege', allowCustomCount: true,
  });
  t.mock.method(Product, 'findAll', async () => [privilege, item]);
  const loadById = t.mock.method(Product, 'findByPk', async () => { throw new Error('Product already loaded'); });

  const inputs = [
    { productId: item.id, count: 2 },
    { productId: privilege.id, count: 4 },
    { productId: item.id },
  ];
  const pricing = new CartPricingService();
  const preview = await pricing.previewCart('Steve', inputs);
  const checkout = await pricing.resolve('Steve', inputs, true, false);

  strictEqual(preview.total, 54);
  strictEqual(checkout.total, preview.total);
  deepStrictEqual(preview.items.map(({ productId, count, lineTotal }) => ({ productId, count, lineTotal })), [
    { productId: item.id, count: 3, lineTotal: 24 },
    { productId: privilege.id, count: 1, lineTotal: 30 },
  ]);
  deepStrictEqual(checkout.items.map(({ product, count, lineTotal }) => ({ productId: product.id, count, lineTotal })),
    preview.items.map(({ productId, count, lineTotal }) => ({ productId, count, lineTotal })));
  strictEqual(loadById.mock.callCount(), 0);
});
