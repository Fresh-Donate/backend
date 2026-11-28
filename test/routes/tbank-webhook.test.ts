import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import fastify from 'fastify';
import type { FindOptions } from 'sequelize';
import { Payment } from '@/models/payment.model';
import { PaymentProvider } from '@/models/payment-provider.model';
import webhookRoutes from '@/routes/webhooks';
import { DeliveryService } from '@/services/delivery.service';
import { EmailService } from '@/services/email.service';

const url = '/webhooks/tbank';
const orderId = '136d9958-93c7-4d23-b205-848ac30b646e';
const credentials = { terminalKey: 'terminal', password: 'password' };

async function build(t: TestContext) {
  const app = fastify();
  t.after(() => app.close());
  await app.register(webhookRoutes, { prefix: '/webhooks' });
  return app;
}

function notification(status = 'CONFIRMED', amount = 1200) {
  const values = [amount, '0', orderId, credentials.password, '12345', status, true, credentials.terminalKey];
  return {
    TerminalKey: credentials.terminalKey,
    OrderId: orderId,
    PaymentId: 12345,
    Amount: amount,
    Status: status,
    Success: true,
    ErrorCode: '0',
    Data: { ignored: 'Nested data is excluded from the signature' },
    Token: createHash('sha256').update(values.join('')).digest('hex'),
  };
}

function stubPayment(t: TestContext) {
  let status = 'pending';
  t.mock.method(PaymentProvider, 'findOne', async () => ({ credentials }));
  const find = t.mock.method(Payment, 'findOne', async (_options: FindOptions) => ({
    id: orderId, currency: 'RUB', totalAmount: 12,
  }));
  const update = t.mock.method(Payment, 'update', async (data: { status: string }) => {
    if (status !== 'pending') return [0];
    status = data.status;
    return [1];
  });
  const delivery = t.mock.method(DeliveryService.prototype, 'enqueue', async () => {});
  t.mock.method(DeliveryService.prototype, 'deliverNow', async () => {});
  t.mock.method(EmailService.prototype, 'sendPurchaseConfirmation', async () => ({ sent: false }));
  return { find, update, delivery };
}

test('TBank webhook signs the bank status, binds the order and delivers only once', async (t) => {
  const { find, update, delivery } = stubPayment(t);
  const app = await build(t);

  for (const payload of [notification('AUTHORIZED'), notification(), notification()]) {
    const response = await app.inject({ method: 'POST', url, payload });
    assert.strictEqual(response.statusCode, 200);
    assert.match(response.headers['content-type']!, /^text\/plain/);
    assert.strictEqual(response.body, 'OK');
  }

  assert.deepStrictEqual(find.mock.calls[0]?.arguments[0], {
    where: { id: orderId, providerId: 'tbank', externalPaymentId: '12345' },
  });
  assert.strictEqual(update.mock.callCount(), 2);
  assert.strictEqual(update.mock.calls[0]?.arguments[0].status, 'paid');
  assert.strictEqual(delivery.mock.callCount(), 1);
});

test('TBank webhook rejects an invalid signature and ignores an amount mismatch', async (t) => {
  const { find, update, delivery } = stubPayment(t);
  const app = await build(t);
  const rejected = await app.inject({ method: 'POST', url, payload: { ...notification(), Amount: 200 } });
  assert.strictEqual(rejected.statusCode, 403);
  assert.strictEqual(find.mock.callCount(), 0);

  const mismatch = await app.inject({ method: 'POST', url, payload: notification('CONFIRMED', 200) });
  assert.strictEqual(mismatch.statusCode, 200);
  assert.strictEqual(update.mock.callCount(), 0);
  assert.strictEqual(delivery.mock.callCount(), 0);
});

test('TBank webhook returns an error when the payment update must be retried', async (t) => {
  t.mock.method(PaymentProvider, 'findOne', async () => ({ credentials }));
  t.mock.method(Payment, 'findOne', async () => { throw new Error('Database unavailable'); });
  const app = await build(t);
  const response = await app.inject({ method: 'POST', url, payload: notification() });

  assert.strictEqual(response.statusCode, 500);
});
