import { test, before, after } from 'node:test';
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import nock from 'nock';
import { TBankGateway } from '@/gateways/tbank.gateway';

before(() => nock.disableNetConnect());
after(() => nock.enableNetConnect());

const params = {
  amount: 312,
  orderId: 'order-1',
  description: 'Покупка',
  notificationUrl: 'https://api.example.com/webhooks/tbank',
  successUrl: 'https://shop.example.com/success',
  failUrl: 'https://shop.example.com/fail',
};

test('TBank Init signs the root fields, charges kopecks and returns the bank form', async () => {
  const expectedToken = createHash('sha256').update([
    '312', params.description, params.failUrl, params.notificationUrl, params.orderId,
    'password', 'O', params.successUrl, 'terminal',
  ].join('')).digest('hex');

  const api = nock('https://securepay.tinkoff.ru')
    .matchHeader('Authorization', 'Bearer api-token')
    .post('/v2/Init', {
      TerminalKey: 'terminal',
      Amount: 312,
      OrderId: params.orderId,
      Description: params.description,
      PayType: 'O',
      NotificationURL: params.notificationUrl,
      SuccessURL: params.successUrl,
      FailURL: params.failUrl,
      DATA: { OperationInitiatorType: '0' },
      Token: expectedToken,
    })
    .reply(200, { Success: true, PaymentId: 12345, PaymentURL: 'https://pay.example.com/12345' });

  const gateway = new TBankGateway('terminal', 'password', 'api-token');
  assert.deepStrictEqual(await gateway.createPayment(params), { id: '12345', url: 'https://pay.example.com/12345' });
  assert.ok(api.isDone());
});

test('TBank Init treats a bank error over HTTP 200 as a failed checkout', async () => {
  const api = nock('https://securepay.tinkoff.ru')
    .post('/v2/Init')
    .reply(200, { Success: false, ErrorCode: '309' });

  const gateway = new TBankGateway('terminal', 'password');
  await assert.rejects(gateway.createPayment(params), { code: 'TBANK_CREATE_ERROR', message: /309/ });
  assert.ok(api.isDone());
});

test('TBank Init reports the transport code without dumping the Axios error', async () => {
  const api = nock('https://securepay.tinkoff.ru')
    .post('/v2/Init')
    .replyWithError({ code: 'SELF_SIGNED_CERT_IN_CHAIN', message: 'internal transport details' });

  const gateway = new TBankGateway('terminal', 'password');
  await assert.rejects(gateway.createPayment(params), {
    code: 'TBANK_CREATE_ERROR',
    message: 'Т-Банк: API банка недоступен (SELF_SIGNED_CERT_IN_CHAIN)',
  });
  assert.ok(api.isDone());
});
