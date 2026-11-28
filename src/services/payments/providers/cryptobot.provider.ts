import { config } from '@/config';
import { PaymentError } from '@/core';
import { CryptoBotGateway } from '@/gateways/cryptobot.gateway';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import type { CryptoBotWebhookUpdate, CryptoBotFiat } from '@/types';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService, Settlement } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class CryptoBotPaymentProvider implements PaymentProviderAdapter<CryptoBotWebhookUpdate> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { apiToken } = provider.credentials;
    if (!apiToken) {
      throw new PaymentError(
        'CryptoBot credentials not configured. Set apiToken in payment provider settings.',
        'CRYPTOBOT_NOT_CONFIGURED',
      );
    }

    const gateway = new CryptoBotGateway(apiToken, provider.testMode);
    const returnUrl = config.payment.returnUrl;

    const invoice = await gateway.createInvoice({
      currencyType: 'fiat',
      fiat: payment.currency as CryptoBotFiat,
      amount: Number(payment.totalAmount),
      description: `${orderLabel} - FreshDonate`,
      payload: payment.id,
      paidBtnName: 'callback',
      paidBtnUrl: `${returnUrl}?paymentId=${payment.id}`,
      expiresIn: 3600,
    });

    const payUrl = CryptoBotGateway.pickPayUrl(invoice);
    if (!payUrl) {
      throw new PaymentError(
        'CryptoBot did not return a pay URL',
        'CRYPTOBOT_CREATE_ERROR',
      );
    }

    return {
      externalPaymentId: String(invoice.invoice_id),
      externalPaymentUrl: payUrl,
      meta: {
        cryptobot: { testMode: provider.testMode, hash: invoice.hash },
      },
    };
  }

  async handleWebhook(update: CryptoBotWebhookUpdate): Promise<void> {
    if (update.update_type !== 'invoice_paid') return;

    const invoice = update.payload;
    if (!invoice) return;

    let payment: Payment | null = null;
    if (isUuid(invoice.payload)) {
      payment = await Payment.findByPk(invoice.payload);
    }
    if (!payment) {
      payment = await Payment.findOne({
        where: { externalPaymentId: String(invoice.invoice_id) },
      });
    }
    if (!payment) {
      console.warn(
        `CryptoBot webhook: payment not found (invoice_id=${invoice.invoice_id} payload=${invoice.payload})`,
      );
      return;
    }

    if (invoice.status !== 'paid') return;

    // CryptoBot quotes fees in the paid asset. We keep our pre-charge fiat
    // total and percent and only stash the fee+asset+paid amount for analytics.
    const updateData: Settlement = {
      paidAt: invoice.paid_at ? new Date(invoice.paid_at) : new Date(),
      externalPaymentId: String(invoice.invoice_id),
    };

    const changed = await this.lifecycle.markPaid(payment.id, updateData, {
      cryptobot: {
        ...(payment.meta?.cryptobot || {}),
        invoiceId: invoice.invoice_id,
        hash: invoice.hash,
        paidAsset: invoice.paid_asset,
        paidAmount: invoice.paid_amount,
        paidFiatRate: invoice.paid_fiat_rate,
        feeAsset: invoice.fee_asset,
        feeAmount: invoice.fee_amount,
        paidAnonymously: invoice.paid_anonymously,
        comment: invoice.comment,
      },
    });
    if (!changed) return;

    console.log(
      `CryptoBot: payment ${payment.id} succeeded (invoice: ${invoice.invoice_id}, asset: ${invoice.paid_asset})`,
    );
  }
}
