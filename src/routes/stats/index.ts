import { type FastifyPluginAsync } from 'fastify';
import { PaymentStatsService } from '@/services/payments/payment-stats.service';

const statsRoutes: FastifyPluginAsync = async (fastify): Promise<void> => {
  const paymentService = new PaymentStatsService();

  fastify.get('/', {
    onRequest: [fastify.authenticate],
  }, async () => {
    return paymentService.getStats();
  });

  fastify.get<{
    Querystring: { from: string; to: string; period?: string; currency?: string; tz?: string };
  }>('/chart', {
    onRequest: [fastify.authenticate],
  }, async (request) => {
    const { from, to, period, currency, tz } = request.query;
    return paymentService.getRevenueChart({
      from,
      to,
      period: (period as 'hourly' | 'daily' | 'weekly' | 'monthly') || 'daily',
      currency,
      tz,
    });
  });

  fastify.get<{
    Querystring: { from: string; to: string; currency?: string; tz?: string };
  }>('/summary', {
    onRequest: [fastify.authenticate],
  }, async (request) => {
    const { from, to, currency, tz } = request.query;
    return paymentService.getSummary({ from, to, currency, tz });
  });

  fastify.get<{
    Querystring: { from: string; to: string };
  }>('/funnel', {
    onRequest: [fastify.authenticate],
  }, async (request) => {
    const { from, to } = request.query;
    return paymentService.getFunnel({ from, to });
  });
};

export default statsRoutes;
