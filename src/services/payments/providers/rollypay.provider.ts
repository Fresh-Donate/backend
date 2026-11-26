import { config } from '@/config';
import { PaymentError } from '@/core';
import { RollyPayGateway } from '@/gateways/rollypay.gateway';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import type { RollyPayCurrency, RollyPayWebhookPayload } from '@/types';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class RollyPayPaymentProvider implements PaymentProviderAdapter<RollyPayWebhookPayload> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { apiKey, signingSecret } = provider.credentials;
    if (!apiKey || !signingSecret) {
      throw new PaymentError(
        'RollyPay credentials not configured. Set apiKey and signingSecret in payment provider settings.',
        'ROLLYPAY_NOT_CONFIGURED',
      );
    }

    const gateway = new RollyPayGateway(apiKey);
    const returnUrl = config.payment.returnUrl;

    const rollyPayment = await gateway.createPayment({
      amount: Number(payment.totalAmount),
      currency: payment.currency as RollyPayCurrency,
      orderId: payment.id,
      description: `${orderLabel} - FreshDonate`,
      successRedirectUrl: `${returnUrl}?paymentId=${payment.id}`,
      failRedirectUrl: `${returnUrl}?paymentId=${payment.id}&failed=1`,
      test: provider.testMode,
    });

    return {
      externalPaymentId: rollyPayment.payment_id,
      externalPaymentUrl: rollyPayment.pay_url,
      meta: {
        rollypay: { testMode: provider.testMode },
      },
    };
  }

  async handleWebhook(payload: RollyPayWebhookPayload): Promise<void> {
    const { status } = payload;
    if (!status) return;

    let payment: Payment | null = null;
    if (isUuid(payload.order_id)) {
      payment = await Payment.findByPk(payload.order_id);
    }
    if (!payment && payload.payment_id) {
      payment = await Payment.findOne({
        where: { providerId: 'rollypay', externalPaymentId: payload.payment_id },
      });
    }
    if (!payment) {
      console.warn(
        `RollyPay webhook: payment not found (order_id=${payload.order_id} payment_id=${payload.payment_id})`,
      );
      return;
    }

    if (payload.test && !payment.meta?.rollypay?.testMode) {
      console.warn(`RollyPay webhook: test event ignored for live payment ${payment.id}`);
      return;
    }

    const rollypayMeta = {
      ...(payment.meta?.rollypay || {}),
      paymentId: payload.payment_id,
      status,
    };

    if (status === 'paid') {
      const changed = await this.lifecycle.markPaid(payment.id, { paidAt: new Date() }, { rollypay: rollypayMeta });
      if (!changed) return;

      console.log(`RollyPay: payment ${payment.id} succeeded (${payload.payment_id})`);
    } else if ((status === 'canceled' || status === 'expired') && payment.status === 'pending') {
      const changed = await this.lifecycle.changePendingStatus(
        payment.id,
        status === 'expired' ? 'expired' : 'failed',
        { cancelReason: status, rollypay: rollypayMeta },
      );
      if (!changed) return;

      console.log(`RollyPay: payment ${payment.id} ${status} (${payload.payment_id})`);
    } else if ((status === 'refunded' || status === 'chargeback') && (payment.status === 'paid' || payment.status === 'delivered')) {
      const changed = await this.lifecycle.refundSettledPayment(
        payment.id,
        { rollypay: { ...rollypayMeta, refundedAt: new Date().toISOString() } },
      );
      if (!changed) return;

      console.log(`RollyPay: payment ${payment.id} ${status} (${payload.payment_id})`);
    }
  }
}
