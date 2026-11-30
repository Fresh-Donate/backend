import { config } from '@/config';
import { PaymentError, ValidationError } from '@/core';
import { TBankGateway, type TBankWebhookPayload } from '@/gateways/tbank.gateway';
import { PaymentItem } from '@/models/payment-item.model';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';
import { buildTBankReceipt, readTBankFiscalization } from './tbank-receipt';

export class TBankPaymentProvider implements PaymentProviderAdapter<TBankWebhookPayload> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { terminalKey, password, apiToken } = provider.credentials;
    if (!terminalKey || !password) {
      throw new PaymentError('Укажите ключ и пароль терминала Т-Банка в панели.', 'TBANK_NOT_CONFIGURED');
    }

    const amount = Math.round(Number(payment.totalAmount) * 100);
    if (payment.currency !== 'RUB' || !Number.isSafeInteger(amount) || amount <= 0) {
      throw new ValidationError('Т-Банк принимает платежи с положительной суммой в рублях.');
    }

    const returnUrl = new URL(config.payment.returnUrl);
    returnUrl.searchParams.set('paymentId', payment.id);
    const successUrl = returnUrl.href;
    returnUrl.searchParams.set('failed', '1');

    const fiscalization = readTBankFiscalization(provider.providerConfig);
    const receipt = fiscalization
      ? buildTBankReceipt(await PaymentItem.findAll({
        where: { paymentId: payment.id }, order: [['created_at', 'ASC'], ['id', 'ASC']],
      }), amount, payment.customerEmail, fiscalization)
      : undefined;

    const gateway = new TBankGateway(terminalKey, password, apiToken);
    const bankPayment = await gateway.createPayment({
      amount,
      orderId: payment.id,
      description: `${orderLabel} - FreshDonate`,
      notificationUrl: `${config.payment.webhookBaseUrl.replace(/\/+$/, '')}/webhooks/tbank`,
      successUrl,
      failUrl: returnUrl.href,
      receipt,
    });

    return {
      externalPaymentId: bankPayment.id,
      externalPaymentUrl: bankPayment.url,
    };
  }

  async handleWebhook(payload: TBankWebhookPayload): Promise<void> {
    if (!isUuid(payload.OrderId)) return;

    const payment = await Payment.findOne({
      where: { id: payload.OrderId, providerId: 'tbank', externalPaymentId: String(payload.PaymentId) },
    });
    if (!payment) return;

    const status = payload.Status;
    if (status === 'CONFIRMED' && payload.Success) {
      const amount = Number(payload.Amount);
      if (payment.currency !== 'RUB' || !Number.isSafeInteger(amount) || amount <= 0
        || amount !== Math.round(Number(payment.totalAmount) * 100)) {
        console.warn(`Т-Банк: сумма или валюта платежа ${payment.id} не совпадает с заказом`);
        return;
      }

      await this.lifecycle.markPaid(payment.id, { paidAt: new Date() });
    } else if (status === 'REFUNDED' && payload.Success) {
      await this.lifecycle.recordRefund(payment.id);
    } else if (['CANCELED', 'DEADLINE_EXPIRED', 'REJECTED', 'REVERSED'].includes(status)) {
      await this.lifecycle.changePendingStatus(
        payment.id,
        status === 'DEADLINE_EXPIRED' ? 'expired' : 'failed',
        { cancelReason: status },
      );
    }
  }
}
