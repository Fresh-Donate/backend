import { type FastifyPluginAsync } from 'fastify';
import { CartPricingService } from '@/services/payments/cart-pricing.service';
import { PaymentCheckoutService } from '@/services/payments/payment-checkout.service';
import { PaymentLifecycleService } from '@/services/payments/payment-lifecycle.service';
import { PaymentQueryService } from '@/services/payments/payment-query.service';
import { DeliveryService } from '@/services/delivery.service';
import { EmailService } from '@/services/email.service';
import { ValidationError } from '@/core';
import type { PaymentStatus } from '@/models/payment.model';
import type { PaymentDto } from '@/types';

const CHECKOUT_RATE_LIMIT = { max: 20, timeWindow: 60000 };

const checkoutResponseSchema = {
  201: {
    type: 'object' as const,
    properties: {
      id: { type: 'string' as const },
      status: { type: 'string' as const },
      externalPaymentUrl: { type: ['string', 'null'] as const },
      itemsCount: { type: 'integer' as const },
    },
  },
};

function toCheckoutResponse(payment: PaymentDto) {
  return {
    id: payment.id,
    status: payment.status,
    externalPaymentUrl: payment.externalPaymentUrl,
    itemsCount: payment.itemsCount,
  };
}

const paymentRoutes: FastifyPluginAsync = async (fastify): Promise<void> => {
  const pricing = new CartPricingService();
  const payments = new PaymentQueryService();
  const lifecycle = new PaymentLifecycleService();
  const checkout = new PaymentCheckoutService(pricing, payments, lifecycle);
  const deliveryService = new DeliveryService();
  const emailService = new EmailService();

  fastify.post<{
    Body: {
      productId: string;
      nickname: string;
      email: string;
      paymentOptionId: string;
      count?: number;
    };
  }>('/', {
    config: { rateLimit: CHECKOUT_RATE_LIMIT },
    schema: {
      body: {
        type: 'object' as const,
        required: ['productId', 'nickname', 'email', 'paymentOptionId'],
        properties: {
          productId: { type: 'string' as const },
          // Minecraft Java Edition username rules
          nickname: {
            type: 'string' as const,
            minLength: 3,
            maxLength: 16,
            pattern: '^[a-zA-Z0-9_]+$',
          },
          email: { type: 'string' as const, format: 'email', maxLength: 256 },
          count: { type: 'number' as const, minimum: 1, maximum: 100000 },
          paymentOptionId: { type: 'string' as const },
        },
      },
      response: checkoutResponseSchema,
    },
  }, async (request, reply) => {
    const payment = await checkout.create({ ...request.body, customerIp: request.ip });
    return reply.code(201).send(toCheckoutResponse(payment));
  });

  fastify.post<{
    Body: {
      items: { productId: string; count?: number }[];
      nickname: string;
      email: string;
      paymentOptionId: string;
    };
  }>('/cart', {
    config: { rateLimit: CHECKOUT_RATE_LIMIT },
    schema: {
      body: {
        type: 'object' as const,
        required: ['items', 'nickname', 'email', 'paymentOptionId'],
        properties: {
          items: {
            type: 'array' as const,
            minItems: 1,
            maxItems: 20,
            items: {
              type: 'object' as const,
              required: ['productId'],
              properties: {
                productId: { type: 'string' as const },
                count: { type: 'number' as const, minimum: 1, maximum: 100000 },
              },
            },
          },
          nickname: {
            type: 'string' as const,
            minLength: 3,
            maxLength: 16,
            pattern: '^[a-zA-Z0-9_]+$',
          },
          email: { type: 'string' as const, format: 'email', maxLength: 256 },
          paymentOptionId: { type: 'string' as const },
        },
      },
      response: checkoutResponseSchema,
    },
  }, async (request, reply) => {
    const payment = await checkout.createCart({ ...request.body, customerIp: request.ip });
    return reply.code(201).send(toCheckoutResponse(payment));
  });

  fastify.post<{
    Body: { items: { productId: string; count?: number }[]; nickname?: string };
  }>('/cart/preview', {
    schema: {
      body: {
        type: 'object' as const,
        required: ['items'],
        properties: {
          items: {
            type: 'array' as const,
            maxItems: 20,
            items: {
              type: 'object' as const,
              required: ['productId'],
              properties: {
                productId: { type: 'string' as const },
                count: { type: 'number' as const, minimum: 1, maximum: 100000 },
              },
            },
          },
          nickname: { type: 'string' as const, maxLength: 16 },
        },
      },
    },
  }, async (request) => {
    return pricing.previewCart(request.body.nickname || '', request.body.items || []);
  });

  fastify.post<{
    Body: { productId: string; nickname?: string };
  }>('/preview', {
    schema: {
      body: {
        type: 'object' as const,
        required: ['productId'],
        properties: {
          productId: { type: 'string' as const },
          nickname: { type: 'string' as const, maxLength: 16 },
        },
      },
    },
  }, async (request) => {
    return pricing.previewPrice(request.body.nickname || '', request.body.productId);
  });

  fastify.get<{ Params: { id: string } }>('/:id/status', async (request, reply) => {
    const payment = await payments.findById(request.params.id);
    if (!payment) return reply.code(404).send({ error: 'Payment not found' });
    return {
      id: payment.id,
      status: payment.status,
      productName: payment.productName,
      totalAmount: payment.totalAmount,
      currency: payment.currency,
      itemsCount: payment.itemsCount,
      items: (payment.items || []).map((i) => ({
        productName: i.productName,
        userSelectedCount: i.userSelectedCount,
        lineTotal: i.lineTotal,
      })),
    };
  });

  fastify.get<{
    Querystring: {
      status?: PaymentStatus;
      search?: string;
      limit?: string;
      offset?: string;
    };
  }>('/', {
    onRequest: [fastify.authenticate],
  }, async (request) => {
    const { status, search, limit, offset } = request.query;
    return payments.findAll({
      status,
      search,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  });

  fastify.get<{ Params: { id: string } }>('/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const payment = await payments.findById(request.params.id);
    if (!payment) return reply.code(404).send({ error: 'Payment not found' });
    return payment;
  });

  fastify.post<{ Params: { id: string } }>('/:id/confirm', {
    onRequest: [fastify.authenticate],
  }, async (request) => {
    return lifecycle.confirmPayment(request.params.id);
  });

  fastify.post<{ Params: { id: string } }>('/:id/force-delivery', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const existing = await payments.findById(request.params.id);
    if (!existing) return reply.code(404).send({ error: 'Payment not found' });
    await deliveryService.force(existing.id);
    return payments.findById(existing.id);
  });

  fastify.post<{ Params: { id: string } }>('/:id/resend-receipt', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    try {
      const result = await emailService.resendPurchaseConfirmation(request.params.id);
      if (!result.sent) {
        return reply.code(400).send({ error: result.reason || 'send_failed' });
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof ValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: message });
    }
  });
};

export default paymentRoutes;
