import { Op } from 'sequelize';
import { config } from '@/config';
import { PaymentError } from '@/core';
import { WataGateway } from '@/gateways/wata.gateway';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import type { WataWebhookPayload } from '@/types';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class WataPaymentProvider implements PaymentProviderAdapter<WataWebhookPayload> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { apiKey } = provider.credentials;
    if (!apiKey) {
      throw new PaymentError(
        'Wata credentials not configured. Set apiKey in payment provider settings.',
        'WATA_NOT_CONFIGURED',
      );
    }

    const currency = payment.currency as 'RUB' | 'USD' | 'EUR';
    const gateway = new WataGateway(apiKey, provider.testMode);
    const returnUrl = config.payment.returnUrl;

    const wataLink = await gateway.createPaymentLink({
      amount: Number(payment.totalAmount),
      currency,
      orderId: payment.id,
      description: `${orderLabel} - FreshDonate`,
      successRedirectUrl: `${returnUrl}?paymentId=${payment.id}`,
      failRedirectUrl: `${returnUrl}?paymentId=${payment.id}&failed=1`,
    });

    return {
      externalPaymentId: wataLink.id,
      externalPaymentUrl: wataLink.url,
      meta: {
        wata: { testMode: provider.testMode },
      },
    };
  }

  async handleWebhook(payload: WataWebhookPayload): Promise<void> {
    // Wata pre-payment notifications may arrive without a transactionStatus -
    // safe to ignore until the post-payment one lands.
    const status = payload.transactionStatus || payload.status;
    if (!status) {
      return;
    }

    let payment: Payment | null = null;

    if (isUuid(payload.orderId)) {
      payment = await Payment.findByPk(payload.orderId);
    }

    if (!payment) {
      const externalIds = [payload.transactionId, payload.paymentLinkId].filter(Boolean) as string[];
      if (externalIds.length > 0) {
        payment = await Payment.findOne({
          where: { externalPaymentId: { [Op.in]: externalIds } },
        });
      }
    }

    if (!payment) {
      console.warn(
        `Wata webhook: payment not found (orderId=${payload.orderId} tx=${payload.transactionId} link=${payload.paymentLinkId})`,
      );
      return;
    }

    if (status === 'Paid') {
      const paidAmount = payload.amount !== undefined ? Number(payload.amount) : Number(payment.totalAmount);

      // Wata webhooks don't carry commission - keep our pre-charge estimate.
      const changed = await this.lifecycle.markPaid(payment.id, {
        paidAt: payload.paymentTime ? new Date(payload.paymentTime) : new Date(),
        totalAmount: paidAmount,
        currency: payload.currency || payment.currency,
        externalPaymentId: payload.transactionId || payment.externalPaymentId,
      }, {
        wata: {
          ...(payment.meta?.wata || {}),
          transactionId: payload.transactionId,
          paymentLinkId: payload.paymentLinkId,
        },
      });
      if (!changed) return;

      console.log(`Wata: payment ${payment.id} succeeded (tx: ${payload.transactionId})`);
    } else if (status === 'Declined' && payment.status === 'pending') {
      const changed = await this.lifecycle.changePendingStatus(payment.id, 'failed', {
        cancelReason: payload.errorCode || 'declined',
        wata: {
          ...(payment.meta?.wata || {}),
          transactionId: payload.transactionId,
          errorCode: payload.errorCode,
          errorDescription: payload.errorDescription,
        },
      });
      if (!changed) return;

      console.log(`Wata: payment ${payment.id} declined (${payload.errorCode || 'unknown'})`);
    }
  }
}
