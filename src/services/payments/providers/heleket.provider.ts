import { config } from '@/config';
import { PaymentError } from '@/core';
import { HeleketGateway } from '@/gateways/heleket.gateway';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService, Settlement } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class HeleketPaymentProvider implements PaymentProviderAdapter<Record<string, any>> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider,
  ): Promise<ExternalPayment> {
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

    return {
      externalPaymentId: heleketPayment.uuid,
      externalPaymentUrl: heleketPayment.url,
    };
  }

  async handleWebhook(payload: Record<string, any>): Promise<void> {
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

      const updateData: Settlement = {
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

      const changed = await this.lifecycle.markPaid(payment.id, updateData, {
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
      const changed = await this.lifecycle.changePendingStatus(payment.id, 'failed', {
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
}
