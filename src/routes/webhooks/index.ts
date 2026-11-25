import { type FastifyPluginAsync } from 'fastify';
import { PaymentService } from '@/services/payment.service';
import { HeleketGateway } from '@/gateways/heleket.gateway';
import { WataGateway } from '@/gateways/wata.gateway';
import { TebexGateway } from '@/gateways/tebex.gateway';
import { CryptoBotGateway } from '@/gateways/cryptobot.gateway';
import { RobokassaGateway } from '@/gateways/robokassa.gateway';
import { RollyPayGateway } from '@/gateways/rollypay.gateway';
import { TBankGateway } from '@/gateways/tbank.gateway';
import { PaymentProvider } from '@/models/payment-provider.model';
import { PaymentError } from '@/core/errors';
import type {
  CryptoBotWebhookUpdate,
  RobokassaHashAlgorithm,
  RobokassaWebhookPayload,
  RollyPayWebhookPayload,
} from '@/types';

const RETRY_LATER = 'Webhook processing failed, retry later';

const webhookRoutes: FastifyPluginAsync = async (fastify): Promise<void> => {
  const paymentService = new PaymentService();

  // Replace the JSON parser inside this scope so we can keep the raw bytes
  // on `request.rawBody`. Wata signs the raw body; re-serialising would
  // produce a different signature. Encapsulated, so other plugins are
  // untouched.
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      const buf = body as Buffer;
      (req as any).rawBody = buf;
      if (buf.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(buf.toString('utf8')));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // Robokassa ResultURL posts data as application/x-www-form-urlencoded.
  // Fastify doesn't ship a default parser for it - we add a minimal one here
  // that decodes into a flat string map.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      const text = (body as string) || '';
      try {
        const params = new URLSearchParams(text);
        const result: Record<string, string> = {};
        for (const [key, value] of params) result[key] = value;
        done(null, result);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  fastify.post<{
    Body: {
      type: string;
      event: string;
      object: Record<string, any>;
    };
  }>('/yookassa', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
    schema: {
      body: {
        type: 'object' as const,
        required: ['type', 'event', 'object'],
        properties: {
          type: { type: 'string' as const },
          event: { type: 'string' as const },
          object: { type: 'object' as const },
        },
      },
    },
  }, async (request, reply) => {
    const { event, object } = request.body;

    request.log.info(`YooKassa webhook: ${event} for payment ${object?.id}`);

    try {
      await paymentService.handleYooKassaWebhook(String(object?.id ?? ''));
    } catch (error: any) {
      request.log.error(`YooKassa webhook processing error: ${error.message}`);
      if (error instanceof PaymentError) {
        return reply.code(503).send({ error: 'Payment status unavailable, retry later' });
      }
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ status: 'ok' });
  });

  fastify.post<{ Body: Record<string, unknown> }>('/tbank', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const payload = request.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return reply.code(400).send({ error: 'Bad request' });
    }

    const provider = await PaymentProvider.findOne({ where: { providerId: 'tbank' } });
    const { terminalKey, password } = provider?.credentials ?? {};
    if (!terminalKey || !password) {
      return reply.code(503).send({ error: 'Not configured' });
    }
    if (!TBankGateway.verifyWebhookSignature(payload, terminalKey, password)) {
      return reply.code(403).send({ error: 'Invalid signature' });
    }

    const { OrderId, PaymentId, Status, Amount, Success } = payload;
    if (typeof OrderId === 'string' && (typeof PaymentId === 'string' || Number.isSafeInteger(PaymentId))
      && typeof Status === 'string' && (typeof Amount === 'number' || typeof Amount === 'string')
      && typeof Success === 'boolean') {
      try {
        await paymentService.handleTBankWebhook({ OrderId, PaymentId: String(PaymentId), Status, Amount, Success });
      } catch (error) {
        request.log.error({ err: error }, 'Т-Банк: ошибка обработки уведомления');
        return reply.code(500).send({ error: RETRY_LATER });
      }
    }

    return reply.code(200).type('text/plain').send('OK');
  });

  fastify.post<{
    Body: Record<string, any>;
  }>('/heleket', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const provider = await PaymentProvider.findOne({ where: { providerId: 'heleket' } });
    if (!provider) {
      request.log.error('Heleket webhook: provider not found in database');
      return reply.code(200).send({ status: 'ok' });
    }

    const { apiKey, merchantId } = provider.credentials;

    if (!apiKey) {
      request.log.warn('Heleket webhook rejected: apiKey not configured, cannot verify signature');
      return reply.code(403).send({ error: 'Not configured' });
    }
    const gateway = new HeleketGateway(merchantId, apiKey);
    if (!gateway.verifyWebhookSignature(request.body)) {
      request.log.warn('Heleket webhook rejected: invalid signature');
      return reply.code(403).send({ error: 'Invalid signature' });
    }

    const payload = request.body;
    request.log.info(`Heleket webhook: status=${payload.status} uuid=${payload.uuid} order=${payload.order_id}`);

    try {
      await paymentService.handleHeleketWebhook(payload);
    } catch (error: any) {
      request.log.error(`Heleket webhook processing error: ${error.message}`);
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ status: 'ok' });
  });

  // CryptoBot (Crypto Pay) signs the raw body with HMAC-SHA256 using
  // SHA256(apiToken) as the key. Signature is in `crypto-pay-api-signature`.
  // No fixed IP list - signature is the only authenticity check.
  fastify.post<{ Body: Record<string, any> }>('/cryptobot', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const provider = await PaymentProvider.findOne({ where: { providerId: 'cryptobot' } });
    if (!provider) {
      request.log.error('CryptoBot webhook: provider not found in database');
      return reply.code(200).send({ status: 'ok' });
    }

    const { apiToken } = provider.credentials;
    const rawBody: Buffer | undefined = (request as any).rawBody;
    const signature = request.headers['crypto-pay-api-signature'] as string | undefined;

    const skipSig = process.env.CRYPTOBOT_SKIP_SIGNATURE_CHECK === 'true';

    if (!skipSig) {
      if (!apiToken) {
        request.log.warn('CryptoBot webhook rejected: apiToken not configured, cannot verify signature');
        return reply.code(403).send({ error: 'Not configured' });
      }
      if (!rawBody) {
        request.log.warn('CryptoBot webhook rejected: raw body unavailable');
        return reply.code(400).send({ error: 'Bad request' });
      }
      const gateway = new CryptoBotGateway(apiToken, provider.testMode);
      if (!gateway.verifyWebhookSignature(rawBody, signature)) {
        request.log.warn('CryptoBot webhook rejected: invalid signature');
        return reply.code(403).send({ error: 'Invalid signature' });
      }
    }

    const update = request.body as CryptoBotWebhookUpdate;
    request.log.info(
      `CryptoBot webhook: type=${update?.update_type} invoice=${update?.payload?.invoice_id} status=${update?.payload?.status}`,
    );

    try {
      await paymentService.handleCryptoBotWebhook(update);
    } catch (error: any) {
      request.log.error(`CryptoBot webhook processing error: ${error.message}`);
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ status: 'ok' });
  });

  // Wata signs the raw request body with RSA-SHA512 (X-Signature header,
  // base64). Public key is fetched from the same env (prod or sandbox) the
  // payment link was created in, picked via provider.testMode.
  fastify.post<{ Body: Record<string, any> }>('/wata', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const provider = await PaymentProvider.findOne({ where: { providerId: 'wata' } });
    if (!provider) {
      request.log.error('Wata webhook: provider not found in database');
      return reply.code(200).send({ status: 'ok' });
    }

    const { apiKey } = provider.credentials;
    const rawBody: Buffer | undefined = (request as any).rawBody;
    const signature = request.headers['x-signature'] as string | undefined;

    const skipSig = process.env.WATA_SKIP_SIGNATURE_CHECK === 'true';

    if (!skipSig) {
      if (!apiKey) {
        request.log.warn('Wata webhook rejected: apiKey not configured, cannot verify signature');
        return reply.code(403).send({ error: 'Not configured' });
      }
      if (!rawBody) {
        request.log.warn('Wata webhook rejected: raw body unavailable');
        return reply.code(400).send({ error: 'Bad request' });
      }
      const gateway = new WataGateway(apiKey, provider.testMode);
      const ok = await gateway.verifyWebhookSignature(rawBody, signature);
      if (!ok) {
        request.log.warn('Wata webhook rejected: invalid signature');
        return reply.code(403).send({ error: 'Invalid signature' });
      }
    }

    const payload = request.body || {};
    request.log.info(
      `Wata webhook: status=${payload.transactionStatus || payload.status} tx=${payload.transactionId} order=${payload.orderId}`,
    );

    try {
      await paymentService.handleWataWebhook(payload);
    } catch (error: any) {
      request.log.error(`Wata webhook processing error: ${error.message}`);
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ status: 'ok' });
  });

  // Tebex: HMAC-SHA256 over hex(SHA256(rawBody)) keyed by webhookSecret,
  // delivered in X-Signature. When admin first registers the endpoint in
  // the Tebex panel, Tebex sends a `validation.webhook` event and expects
  // us to echo back its `id` in the JSON response body - otherwise the
  // endpoint stays in "Cannot be validated" state. Real payment events
  // accept any 2xx ack.
  fastify.post<{ Body: Record<string, any> }>('/tebex', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const provider = await PaymentProvider.findOne({ where: { providerId: 'tebex' } });
    if (!provider) {
      request.log.error('Tebex webhook: provider not found in database');
      return reply.code(200).send({ status: 'ok' });
    }

    const webhookSecret = provider.credentials.webhookSecret;
    const rawBody: Buffer | undefined = (request as any).rawBody;
    const signature = request.headers['x-signature'] as string | undefined;

    const skipSig = process.env.TEBEX_SKIP_SIGNATURE_CHECK === 'true';

    if (!skipSig) {
      if (!webhookSecret) {
        request.log.warn('Tebex webhook rejected: webhookSecret not configured');
        return reply.code(403).send({ error: 'Not configured' });
      }
      if (!rawBody) {
        request.log.warn('Tebex webhook rejected: raw body unavailable');
        return reply.code(400).send({ error: 'Bad request' });
      }
      const ok = TebexGateway.verifyWebhookSignature(rawBody, signature, webhookSecret);
      if (!ok) {
        request.log.warn('Tebex webhook rejected: invalid signature');
        return reply.code(403).send({ error: 'Invalid signature' });
      }
    }

    const payload = (request.body || {}) as any;
    request.log.info(
      `Tebex webhook: type=${payload.type} id=${payload.id} tx=${payload.subject?.transaction_id}`,
    );

    // Validation handshake - must echo back the envelope id, nothing else.
    if (payload.type === 'validation.webhook') {
      return reply.code(200).send({ id: payload.id });
    }

    try {
      await paymentService.handleTebexWebhook(payload);
    } catch (error: any) {
      request.log.error(`Tebex webhook processing error: ${error.message}`);
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ id: payload.id });
  });

  fastify.post<{ Body: RollyPayWebhookPayload }>('/rollypay', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const provider = await PaymentProvider.findOne({ where: { providerId: 'rollypay' } });
    if (!provider) {
      request.log.error('RollyPay webhook: provider not found in database');
      return reply.code(200).send({ status: 'ok' });
    }

    const { signingSecret } = provider.credentials;
    const rawBody: Buffer | undefined = (request as any).rawBody;
    const signature = request.headers['x-signature'] as string | undefined;
    const timestamp = request.headers['x-timestamp'] as string | undefined;

    const skipSig = process.env.ROLLYPAY_SKIP_SIGNATURE_CHECK === 'true';

    if (!skipSig) {
      if (!signingSecret) {
        request.log.warn('RollyPay webhook rejected: signingSecret not configured');
        return reply.code(403).send({ error: 'Not configured' });
      }
      if (!rawBody) {
        request.log.warn('RollyPay webhook rejected: raw body unavailable');
        return reply.code(400).send({ error: 'Bad request' });
      }
      if (!RollyPayGateway.verifyWebhookSignature(rawBody, timestamp, signature, signingSecret)) {
        request.log.warn('RollyPay webhook rejected: invalid signature');
        return reply.code(403).send({ error: 'Invalid signature' });
      }
    }

    const payload = request.body || {};
    request.log.info(
      `RollyPay webhook: event=${payload.event_type} status=${payload.status} payment=${payload.payment_id} order=${payload.order_id}`,
    );

    try {
      await paymentService.handleRollyPayWebhook(payload);
    } catch (error: any) {
      request.log.error(`RollyPay webhook processing error: ${error.message}`);
      return reply.code(500).send({ error: RETRY_LATER });
    }

    return reply.code(200).send({ status: 'ok' });
  });

  // Robokassa ResultURL: form-urlencoded body, signed with password2. Must
  // respond with plain text `OK<InvId>` so Robokassa marks the notification
  // delivered and stops retrying. Anything else (including 200 with a
  // different body) keeps the queue rolling.
  fastify.post<{ Body: RobokassaWebhookPayload }>('/robokassa', {
    config: { rateLimit: { max: 200, timeWindow: 60000 } },
  }, async (request, reply) => {
    const payload = (request.body || {}) as RobokassaWebhookPayload;

    const provider = await PaymentProvider.findOne({ where: { providerId: 'robokassa' } });
    if (!provider) {
      request.log.error('Robokassa webhook: provider not found in database');
      return reply.code(200).type('text/plain').send('OK0');
    }

    const { merchantLogin, password1, password2 } = provider.credentials;

    const skipSig = process.env.ROBOKASSA_SKIP_SIGNATURE_CHECK === 'true';

    if (!skipSig) {
      if (!merchantLogin || !password1 || !password2) {
        request.log.warn('Robokassa webhook rejected: credentials not configured');
        return reply.code(403).send({ error: 'Not configured' });
      }
      const hashAlgorithm = ((provider.providerConfig?.hashAlgorithm as RobokassaHashAlgorithm) || 'sha256');
      const gateway = new RobokassaGateway(
        merchantLogin,
        password1,
        password2,
        provider.testMode,
        hashAlgorithm,
      );
      if (!gateway.verifyWebhookSignature(payload)) {
        request.log.warn('Robokassa webhook rejected: invalid signature');
        return reply.code(403).send({ error: 'Invalid signature' });
      }
    }

    request.log.info(
      `Robokassa webhook: InvId=${payload.InvId} OutSum=${payload.OutSum} Shp_paymentId=${payload.Shp_paymentId}`,
    );

    try {
      await paymentService.handleRobokassaWebhook(payload);
    } catch (error: any) {
      request.log.error(`Robokassa webhook processing error: ${error.message}`);
      return reply.code(500).type('text/plain').send('ERROR');
    }

    return reply.code(200).type('text/plain').send(`OK${payload.InvId ?? ''}`);
  });
};

export default webhookRoutes;
