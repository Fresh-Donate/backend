import { test } from 'node:test';
import * as assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { build } from '../helper';
import { PaymentOptionService } from '@/services/payment-option.service';

test('PUT /payment-options/order — validates the move and returns the ordered ids', async (t) => {
  const id = randomUUID();
  const targetId = randomUUID();
  const reorder = t.mock.method(PaymentOptionService.prototype, 'reorder', async () => [targetId, id]);
  const app = await build(t);
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { login: 'admin', password: 'admin' } });
  const headers = { authorization: `Bearer ${login.json().token}` };
  const url = '/payment-options/order';

  const invalid = await app.inject({ method: 'PUT', url, headers, payload: { id, targetId, placement: 'first' } });
  assert.strictEqual(invalid.statusCode, 400);
  assert.strictEqual(reorder.mock.callCount(), 0);

  const payload = { id, targetId, placement: 'after' };
  const res = await app.inject({ method: 'PUT', url, headers, payload });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(reorder.mock.calls[0]!.arguments[0], payload);
  assert.deepStrictEqual(res.json(), [targetId, id]);
});
