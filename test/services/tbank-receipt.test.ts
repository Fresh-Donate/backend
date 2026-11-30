import { test, before, after } from 'node:test';
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import nock from 'nock';
import type { Payment } from '@/models/payment.model';
import { PaymentItem } from '@/models/payment-item.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import { PaymentLifecycleService } from '@/services/payments/payment-lifecycle.service';
import { TBankPaymentProvider } from '@/services/payments/providers/tbank.provider';
import { buildTBankReceipt, readTBankFiscalization } from '@/services/payments/providers/tbank-receipt';
import type { TBankFiscalizationConfig } from '@/types/tbank';

before(() => nock.disableNetConnect());
after(() => nock.enableNetConnect());

const settings = { sno: 'patent', tax: 'none', ffdVersion: '1.2', paymentObject: 'service' } as const;

test('TBank checkout sends an FFD 1.2 receipt for the full charge and preserves item quantities', async (t) => {
  const items = [
    { productName: 'Монеты', lineTotal: 6, userSelectedCount: 3 },
    { productName: 'Ранг', lineTotal: 4, userSelectedCount: 1 },
  ];
  const findItems = t.mock.method(PaymentItem, 'findAll', async () => items);
  const payment = { id: 'payment-id', currency: 'RUB', totalAmount: 21.01, customerEmail: 'buyer@example.com' } as Payment;
  const provider = {
    credentials: { terminalKey: 'terminal', password: 'password' },
    providerConfig: { fiscalization: { ...settings, enabled: true } },
  } as unknown as PaymentProvider;

  const api = nock('https://securepay.tinkoff.ru')
    .post('/v2/Init', (body) => {
      assert.strictEqual(body.Amount, 2101);
      const signedValues = [
        body.Amount, body.Description, body.FailURL, body.NotificationURL, body.OrderId,
        'password', body.PayType, body.SuccessURL, body.TerminalKey,
      ];
      assert.strictEqual(body.Token, createHash('sha256').update(signedValues.join('')).digest('hex'));
      assert.deepStrictEqual(body.Receipt, {
        Email: 'buyer@example.com', Taxation: 'patent', FfdVersion: '1.2',
        Items: [
          { Name: 'Монеты', Price: 420, Quantity: 2, Amount: 840, Tax: 'none', PaymentMethod: 'full_payment', PaymentObject: 'service', MeasurementUnit: 'шт' },
          { Name: 'Монеты', Price: 421, Quantity: 1, Amount: 421, Tax: 'none', PaymentMethod: 'full_payment', PaymentObject: 'service', MeasurementUnit: 'шт' },
          { Name: 'Ранг', Price: 840, Quantity: 1, Amount: 840, Tax: 'none', PaymentMethod: 'full_payment', PaymentObject: 'service', MeasurementUnit: 'шт' },
        ],
      });
      return true;
    })
    .reply(200, { Success: true, PaymentId: 12345, PaymentURL: 'https://pay.example.com/12345' });

  const result = await new TBankPaymentProvider(new PaymentLifecycleService()).createPayment(payment, provider, 'Заказ');
  assert.strictEqual(result.externalPaymentId, '12345');
  assert.strictEqual(findItems.mock.callCount(), 1);
  assert.ok(api.isDone());
});

test('TBank FFD 1.05 omits 1.2 fields and splits quantities within the bank limit', () => {
  const config: TBankFiscalizationConfig = { ...settings, ffdVersion: '1.05' };
  const items = [{ productName: 'Монеты', lineTotal: 1000, userSelectedCount: 100_000 }] as PaymentItem[];
  const receipt = buildTBankReceipt(items, 100_000, 'buyer@example.com', config);

  assert.strictEqual(receipt.FfdVersion, undefined);
  assert.deepStrictEqual(receipt.Items.map(({ MeasurementUnit, Quantity, Amount }) => [MeasurementUnit, Quantity, Amount]), [
    [undefined, 99_999, 99_999], [undefined, 1, 1],
  ]);
});

test('TBank fiscalization requires explicit settings when enabled', () => {
  assert.strictEqual(readTBankFiscalization({}), undefined);
  assert.strictEqual(readTBankFiscalization({ fiscalization: { enabled: false } }), undefined);
  assert.throws(() => readTBankFiscalization({ fiscalization: { enabled: true, tax: 'none' } }), /ФФД/);
});
