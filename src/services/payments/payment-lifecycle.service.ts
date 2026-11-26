import { Op, type Attributes, type WhereOptions } from 'sequelize';
import { NotFoundError, ValidationError } from '@/core';
import { Payment } from '@/models/payment.model';
import { DeliveryService } from '@/services/delivery.service';
import { EmailService } from '@/services/email.service';
import type { PaymentDto } from '@/types';
import { mergedMeta } from '@/utils/payment-meta';
import { toPaymentDto } from './payment-dto';

export type Settlement = Pick<Payment, 'paidAt'> & Partial<Pick<Payment,
  'totalAmount' | 'currency' | 'externalPaymentId' | 'providerAmount' | 'commissionAmount' | 'commissionPercent'
>>;

type MetaPatch = Record<string, unknown>;

const PAYABLE: WhereOptions<Attributes<Payment>> = {
  [Op.or]: [
    { status: { [Op.in]: ['pending', 'expired'] } },
    { status: 'failed', paidAt: null },
  ],
};

export class PaymentLifecycleService {
  constructor(
    private readonly delivery = new DeliveryService(),
    private readonly email = new EmailService(),
  ) {}

  isPayable(payment: Payment): boolean {
    return payment.status === 'pending' || payment.status === 'expired'
      || (payment.status === 'failed' && !payment.paidAt);
  }

  async confirmPayment(paymentId: string): Promise<PaymentDto> {
    const payment = await Payment.findByPk(paymentId);
    if (!payment) throw new NotFoundError('Payment not found');

    if (!(await this.markPaid(payment.id, { paidAt: new Date() }, {}, { waitForDelivery: true }))) {
      throw new ValidationError('Payment is not pending');
    }

    await payment.reload();
    return toPaymentDto(payment);
  }

  async markPaid(
    paymentId: string,
    settlement: Settlement,
    meta?: MetaPatch,
    { waitForDelivery = false } = {},
  ): Promise<boolean> {
    const changed = await this.transition(paymentId, PAYABLE, { ...settlement, status: 'paid' }, meta);
    if (changed) await this.onPaymentPaid(paymentId, waitForDelivery);
    return changed;
  }

  changePendingStatus(paymentId: string, status: 'failed' | 'expired', meta?: MetaPatch): Promise<boolean> {
    return this.transition(paymentId, { status: 'pending' }, { status }, meta);
  }

  recordCheckoutFailure(paymentId: string, providerId: string, providerError: string): Promise<boolean> {
    return this.transition(paymentId, { status: 'pending' }, { status: 'failed', providerId }, {
      cancelReason: 'provider_error',
      providerError,
    });
  }

  recordRefund(paymentId: string): Promise<boolean> {
    return this.transition(paymentId, { status: { [Op.ne]: 'refunded' } }, { status: 'refunded' });
  }

  async refundSettledPayment(paymentId: string, meta: MetaPatch): Promise<boolean> {
    const changed = await this.transition(
      paymentId, { status: { [Op.in]: ['paid', 'delivered'] } }, { status: 'refunded' }, meta,
    );
    if (changed) await this.delivery.cancelPending(paymentId);
    return changed;
  }

  private async transition(
    paymentId: string,
    from: WhereOptions<Attributes<Payment>>,
    values: Partial<Settlement> & Pick<Payment, 'status'> & Partial<Pick<Payment, 'providerId'>>,
    meta?: MetaPatch,
  ): Promise<boolean> {
    const [count] = await Payment.update(
      { ...values, ...(meta ? { meta: mergedMeta(meta) } : {}) },
      { where: { [Op.and]: [{ id: paymentId }, from] } },
    );
    return count > 0;
  }

  private async onPaymentPaid(paymentId: string, waitForDelivery: boolean): Promise<void> {
    void this.email.sendPurchaseConfirmation(paymentId).catch(() => {});
    try {
      await this.delivery.enqueue(paymentId);
      const delivery = this.delivery.deliverNow(paymentId);
      if (waitForDelivery) {
        await delivery;
      } else {
        delivery.catch((err) => console.error(`Delivery: payment ${paymentId} failed: ${err instanceof Error ? err.message : err}`));
      }
    } catch (err) {
      console.error(`Delivery: could not queue payment ${paymentId}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
