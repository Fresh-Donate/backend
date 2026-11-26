import { config } from '@/config';
import { PaymentError } from '@/core';
import { YooKassaGateway } from '@/gateways/yookassa.gateway';
import { PaymentItem } from '@/models/payment-item.model';
import { Payment } from '@/models/payment.model';
import { PaymentProvider } from '@/models/payment-provider.model';
import type { YooKassaReceipt, YooKassaVatCode, YooKassaPaymentMode, YooKassaPaymentSubject } from '@/types';
import type { PaymentLifecycleService, Settlement } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class YooKassaPaymentProvider implements PaymentProviderAdapter<string> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { shopId, secretKey } = provider.credentials;
    if (!shopId || !secretKey) {
      throw new PaymentError(
        'YooKassa credentials not configured. Set shopId and secretKey in payment provider settings.',
        'YOOKASSA_NOT_CONFIGURED',
      );
    }

    const gateway = new YooKassaGateway(shopId, secretKey);
    const returnUrl = config.payment.returnUrl;

    const yooFc = readYooKassaFiscalization(provider.providerConfig);
    let yooReceipt: YooKassaReceipt | undefined;
    if (yooFc) {
      const paymentItems = await PaymentItem.findAll({ where: { paymentId: payment.id } });
      yooReceipt = buildYooKassaReceipt(
        paymentItems,
        Number(payment.totalAmount),
        payment.currency,
        payment.customerEmail,
        yooFc,
      );
    }

    const yooPayment = await gateway.createPayment({
      amount: Number(payment.totalAmount),
      currency: payment.currency,
      description: `${orderLabel} - FreshDonate`,
      returnUrl: `${returnUrl}?paymentId=${payment.id}`,
      metadata: {
        payment_id: payment.id,
        customer_nickname: payment.customerNickname,
        product_id: payment.productId,
      },
      ...(yooReceipt ? { receipt: yooReceipt } : {}),
    });

    return {
      externalPaymentId: yooPayment.id,
      externalPaymentUrl: yooPayment.confirmation?.confirmation_url || null,
    };
  }

  // notifications are unsigned, so the status comes from the API, not from the body
  async handleWebhook(externalId: string): Promise<void> {
    if (!externalId) return;

    const payment = await Payment.findOne({
      where: { externalPaymentId: externalId },
    });
    if (!payment) {
      console.warn(`YooKassa webhook: payment not found for external ID ${externalId}`);
      return;
    }
    if (!this.lifecycle.isPayable(payment)) return;

    const provider = await PaymentProvider.findOne({ where: { providerId: 'yookassa' } });
    const { shopId, secretKey } = provider?.credentials ?? {};
    if (!shopId || !secretKey) {
      console.warn(`YooKassa webhook: credentials not configured, payment ${payment.id} left as ${payment.status}`);
      return;
    }

    const gateway = new YooKassaGateway(shopId, secretKey);
    const object = await gateway.getPayment(externalId);

    if (object.status === 'succeeded') {
      const paidAmount = object.amount ? Number(object.amount.value) : Number(payment.totalAmount);
      const incomeAmount = object.income_amount ? Number(object.income_amount.value) : undefined;

      const updateData: Settlement = {
        paidAt: new Date(object.captured_at || new Date()),
        totalAmount: paidAmount,
        currency: object.amount?.currency || payment.currency,
      };

      if (incomeAmount !== undefined) {
        const realCommission = Math.round((paidAmount - incomeAmount) * 100) / 100;
        const realPercent = paidAmount > 0
          ? Math.round((realCommission / paidAmount) * 10000) / 100
          : 0;
        updateData.providerAmount = incomeAmount;
        updateData.commissionAmount = realCommission;
        updateData.commissionPercent = realPercent;
      }

      if (!(await this.lifecycle.markPaid(payment.id, updateData))) return;

      console.log(`YooKassa: payment ${payment.id} succeeded (external: ${externalId})`);
    } else if (object.status === 'canceled' && payment.status === 'pending') {
      const changed = await this.lifecycle.changePendingStatus(payment.id, 'failed', {
        cancelReason: object.cancellation_details?.reason || 'unknown',
        cancelParty: object.cancellation_details?.party || 'unknown',
      });
      if (!changed) return;

      console.log(`YooKassa: payment ${payment.id} canceled (external: ${externalId})`);
    } else if (object.status === 'waiting_for_capture') {
      // Auto-capture: confirm immediately so the buyer's card is actually charged.
      await gateway.capturePayment(externalId, Number(payment.totalAmount), payment.currency);
    }
  }
}

interface YooKassaFiscalizationConfig {
  enabled?: boolean;
  vatCode?: YooKassaVatCode;
  paymentMode?: YooKassaPaymentMode;
  paymentSubject?: YooKassaPaymentSubject;
}

function readYooKassaFiscalization(
  providerConfig: Record<string, any> | undefined,
): YooKassaFiscalizationConfig | undefined {
  const raw = providerConfig?.fiscalization;
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return undefined;
  return raw as YooKassaFiscalizationConfig;
}

function buildYooKassaReceipt(
  items: PaymentItem[],
  totalAmount: number,
  currency: string,
  email: string | null | undefined,
  fc: YooKassaFiscalizationConfig,
): YooKassaReceipt | undefined {
  if (!items.length) return undefined;
  // YooKassa rejects receipts without at least one customer contact.
  if (!email) return undefined;

  const vat: YooKassaVatCode = fc.vatCode ?? 1;
  const mode: YooKassaPaymentMode = fc.paymentMode ?? 'full_payment';
  const subject: YooKassaPaymentSubject = fc.paymentSubject ?? 'service';

  const lines = items.map((i) => {
    const perLine = Math.round(Number(i.lineTotal) * 100) / 100;
    return {
      description: (i.productName || 'Товар').slice(0, 128),
      quantity: String(i.userSelectedCount || 1),
      amount: { value: perLine.toFixed(2), currency },
      vat_code: vat,
      payment_mode: mode,
      payment_subject: subject,
    };
  });

  const linesSum = lines.reduce((s, l) => s + Number(l.amount.value), 0);
  const diff = Math.round((totalAmount - linesSum) * 100) / 100;
  const last = lines.at(-1);
  if (last && Math.abs(diff) >= 0.01) {
    const fixed = Math.round((Number(last.amount.value) + diff) * 100) / 100;
    last.amount = { value: fixed.toFixed(2), currency };
  }

  return {
    customer: { email },
    items: lines,
  };
}
