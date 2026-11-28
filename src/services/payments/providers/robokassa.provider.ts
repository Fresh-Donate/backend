import { PaymentError } from '@/core';
import { RobokassaGateway } from '@/gateways/robokassa.gateway';
import { PaymentItem } from '@/models/payment-item.model';
import { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';
import type {
  RobokassaHashAlgorithm,
  RobokassaPaymentMethod,
  RobokassaPaymentObject,
  RobokassaReceipt,
  RobokassaReceiptItem,
  RobokassaSno,
  RobokassaTax,
  RobokassaWebhookPayload,
} from '@/types';
import { isUuid } from '@/utils/uuid';
import type { PaymentLifecycleService, Settlement } from '../payment-lifecycle.service';
import type { ExternalPayment, PaymentProviderAdapter } from './payment-provider';

export class RobokassaPaymentProvider implements PaymentProviderAdapter<RobokassaWebhookPayload, boolean> {
  constructor(private readonly lifecycle: PaymentLifecycleService) {}

  async createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string,
  ): Promise<ExternalPayment> {
    const { merchantLogin, password1, password2 } = provider.credentials;
    if (!merchantLogin || !password1 || !password2) {
      throw new PaymentError(
        'Robokassa credentials not configured. Set merchantLogin, password1 and password2 in payment provider settings.',
        'ROBOKASSA_NOT_CONFIGURED',
      );
    }

    const hashAlgorithm = ((provider.providerConfig?.hashAlgorithm as RobokassaHashAlgorithm) || 'sha256');
    const gateway = new RobokassaGateway(
      merchantLogin,
      password1,
      password2,
      provider.testMode,
      hashAlgorithm,
    );

    const invId = RobokassaGateway.makeInvId(payment.id);

    const robokassaFc = readRobokassaFiscalization(provider.providerConfig);
    let robokassaReceipt: RobokassaReceipt | undefined;
    if (robokassaFc) {
      const paymentItems = await PaymentItem.findAll({ where: { paymentId: payment.id } });
      robokassaReceipt = buildRobokassaReceipt(
        paymentItems,
        Number(payment.totalAmount),
        robokassaFc,
      );
    }

    const link = gateway.createPaymentLink({
      amount: Number(payment.totalAmount),
      invId,
      description: `${orderLabel} - FreshDonate`,
      email: payment.customerEmail || undefined,
      userParams: { paymentId: payment.id },
      ...(robokassaReceipt ? { receipt: robokassaReceipt } : {}),
    });

    return {
      externalPaymentId: String(link.invId),
      externalPaymentUrl: link.url,
      meta: {
        robokassa: {
          invId: link.invId,
          testMode: provider.testMode,
          hashAlgorithm,
        },
      },
    };
  }

  // Robokassa ResultURL: form-urlencoded body. We resolve the payment by
  // Shp_paymentId (our UUID) first, then fall back to InvId stored in
  // externalPaymentId from earlier checkouts.
  async handleWebhook(payload: RobokassaWebhookPayload): Promise<boolean> {
    if (!payload.OutSum || !payload.InvId) return false;

    let payment: Payment | null = null;

    const shpPaymentId = payload.Shp_paymentId;
    if (isUuid(shpPaymentId)) {
      payment = await Payment.findByPk(shpPaymentId);
    }

    if (!payment) {
      payment = await Payment.findOne({
        where: {
          providerId: 'robokassa',
          externalPaymentId: payload.InvId,
        },
      });
    }

    if (!payment) {
      console.warn(
        `Robokassa webhook: payment not found (InvId=${payload.InvId} shpPaymentId=${shpPaymentId})`,
      );
      return false;
    }

    const paidAmount = Number(payload.OutSum);
    const fee = payload.Fee !== undefined ? Number(payload.Fee) : undefined;

    const updateData: Settlement = {
      paidAt: new Date(),
      totalAmount: Number.isFinite(paidAmount) ? paidAmount : Number(payment.totalAmount),
    };

    if (fee !== undefined && Number.isFinite(fee)) {
      updateData.commissionAmount = fee;
      updateData.providerAmount = Math.round((paidAmount - fee) * 100) / 100;
      updateData.commissionPercent = paidAmount > 0
        ? Math.round((fee / paidAmount) * 10000) / 100
        : 0;
    }

    const changed = await this.lifecycle.markPaid(payment.id, updateData, {
      robokassa: {
        ...(payment.meta?.robokassa || {}),
        invId: payload.InvId,
        paymentMethod: payload.PaymentMethod,
        incCurrLabel: payload.IncCurrLabel,
        email: payload.EMail,
      },
    });
    if (!changed) return true;

    console.log(`Robokassa: payment ${payment.id} succeeded (InvId: ${payload.InvId})`);
    return true;
  }
}

// 54-ФЗ fiscalization config stored under provider.providerConfig.fiscalization.
// Shape is opt-in: when `enabled` is false/missing the gateways receive no
// receipt and the wire format stays identical to the pre-fiscalization code.
interface RobokassaFiscalizationConfig {
  enabled?: boolean;
  sno?: RobokassaSno;
  tax?: RobokassaTax;
  paymentMethod?: RobokassaPaymentMethod;
  paymentObject?: RobokassaPaymentObject;
}

function readRobokassaFiscalization(
  providerConfig: Record<string, any> | undefined,
): RobokassaFiscalizationConfig | undefined {
  const raw = providerConfig?.fiscalization;
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return undefined;
  return raw as RobokassaFiscalizationConfig;
}

// Splits the basket into receipt lines and reconciles the sum to the actual
// charged total (totalAmount). Per-line `sum` is unitPrice * userSelectedCount;
// any rounding residue is pushed onto the last line so the receipt sums match
// what the buyer is actually paying, which is what the tax authority checks.
function buildRobokassaReceipt(
  items: PaymentItem[],
  totalAmount: number,
  fc: RobokassaFiscalizationConfig,
): RobokassaReceipt | undefined {
  if (!items.length) return undefined;
  const tax: RobokassaTax = fc.tax ?? 'none';
  const paymentMethod: RobokassaPaymentMethod = fc.paymentMethod ?? 'full_payment';
  const paymentObject: RobokassaPaymentObject = fc.paymentObject ?? 'service';

  const lines: RobokassaReceiptItem[] = items.map((i) => ({
    name: i.productName || 'Товар',
    quantity: i.userSelectedCount || 1,
    sum: Math.round(Number(i.lineTotal) * 100) / 100,
    payment_method: paymentMethod,
    payment_object: paymentObject,
    tax,
  }));

  const linesSum = lines.reduce((s, l) => s + l.sum, 0);
  const diff = Math.round((totalAmount - linesSum) * 100) / 100;
  const last = lines.at(-1);
  if (last && Math.abs(diff) >= 0.01) {
    last.sum = Math.round((last.sum + diff) * 100) / 100;
  }

  return {
    ...(fc.sno ? { sno: fc.sno } : {}),
    items: lines,
  };
}
