import { config } from '@/config';
import { PaymentError } from '@/core';
import { TebexGateway } from '@/gateways/tebex.gateway';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import type { TebexWebhookEnvelope } from '@/types';
import type { CoinPackagesMap } from '@/utils/coin-decomposition';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService, Settlement } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class TebexPaymentProvider implements PaymentProviderAdapter<TebexWebhookEnvelope> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, _orderLabel: string, customerIp?: string,
  ): Promise<ExternalPayment> {
    const { webstoreToken, privateKey } = provider.credentials;
    if (!webstoreToken || !privateKey) {
      throw new PaymentError(
        'Tebex credentials not configured. Set webstoreToken and privateKey in payment provider settings.',
        'TEBEX_NOT_CONFIGURED',
      );
    }

    const coinPackages = (provider.providerConfig?.coinPackages || {}) as CoinPackagesMap;

    const gateway = new TebexGateway(webstoreToken, privateKey);
    const returnUrl = config.payment.returnUrl;

    const checkout = await gateway.createCheckout({
      amount: Number(payment.totalAmount),
      paymentId: payment.id,
      completeUrl: `${returnUrl}?paymentId=${payment.id}`,
      cancelUrl: `${returnUrl}?paymentId=${payment.id}&cancelled=1`,
      coinPackages,
      username: payment.customerNickname,
      ipAddress: customerIp || '',
    });

    return {
      externalPaymentId: checkout.ident,
      externalPaymentUrl: checkout.checkoutUrl,
    };
  }

  // Tebex webhooks are wrapped as { id, type, date, subject }. We key off
  // the `type` (payment.completed / declined / refunded) and look up the
  // Payment by the `payment_id` we stashed in basket.custom at checkout
  // creation. Falls back to matching by external transaction_id.
  async handleWebhook(envelope: TebexWebhookEnvelope): Promise<void> {
    const { type, subject } = envelope;

    // Tebex sends `validation.webhook` once when a new endpoint is added in
    // their panel - no subject, nothing to process, just ack it.
    if (type === 'validation.webhook' || !subject) {
      return;
    }

    const customPaymentId = subject.custom?.payment_id || subject.products?.[0]?.custom?.payment_id;

    let payment: Payment | null = null;
    if (isUuid(customPaymentId)) {
      payment = await Payment.findByPk(customPaymentId);
    }
    if (!payment && subject.transaction_id) {
      payment = await Payment.findOne({
        where: { externalPaymentId: subject.transaction_id },
      });
    }
    if (!payment) {
      console.warn(
        `Tebex webhook: payment not found (type=${type} tx=${subject.transaction_id} custom=${customPaymentId})`,
      );
      return;
    }

    if (type === 'payment.completed') {
      const paidAmount = subject.price_paid?.amount ?? subject.price?.amount ?? Number(payment.totalAmount);
      const gatewayFee = subject.fees?.gateway?.amount;

      const updateData: Settlement = {
        paidAt: new Date(),
        totalAmount: paidAmount,
        currency: subject.price_paid?.currency || subject.price?.currency || payment.currency,
        externalPaymentId: subject.transaction_id || payment.externalPaymentId,
      };

      if (gatewayFee !== undefined) {
        updateData.commissionAmount = gatewayFee;
        updateData.providerAmount = Math.round((paidAmount - gatewayFee) * 100) / 100;
        updateData.commissionPercent = paidAmount > 0
          ? Math.round((gatewayFee / paidAmount) * 10000) / 100
          : 0;
      }

      const changed = await this.lifecycle.markPaid(payment.id, updateData, {
        tebex: {
          transactionId: subject.transaction_id,
          paymentMethod: subject.payment_method?.name,
          customerEmail: subject.customer?.email,
        },
      });
      if (!changed) return;

      console.log(`Tebex: payment ${payment.id} completed (tx: ${subject.transaction_id})`);
    } else if (type === 'payment.declined' && payment.status === 'pending') {
      const changed = await this.lifecycle.changePendingStatus(payment.id, 'failed', {
        cancelReason: subject.decline_reason?.code || 'declined',
        tebex: {
          transactionId: subject.transaction_id,
          declineMessage: subject.decline_reason?.message,
        },
      });
      if (!changed) return;

      console.log(`Tebex: payment ${payment.id} declined (${subject.decline_reason?.code || 'unknown'})`);
    } else if (type === 'payment.refunded' && (payment.status === 'paid' || payment.status === 'delivered')) {
      const changed = await this.lifecycle.refundSettledPayment(payment.id, {
        tebex: {
          ...(payment.meta?.tebex || {}),
          refundedAt: new Date().toISOString(),
          transactionId: subject.transaction_id,
        },
      });
      if (!changed) return;

      console.log(`Tebex: payment ${payment.id} refunded (tx: ${subject.transaction_id})`);
    }
  }
}
