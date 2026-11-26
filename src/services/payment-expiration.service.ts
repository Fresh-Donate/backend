import { Op } from 'sequelize';
import { Payment } from '@/models/payment.model';

// 30 min covers slow real-world checkouts (user opens provider page, then
// goes to grab their card) without letting abandoned carts pile up. Late
// `paid` webhooks past TTL are still honoured by PaymentLifecycleService.
export const PAYMENT_TTL_MS = 30 * 60 * 1000;

export class PaymentExpirationService {
  async expireStalePayments(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - PAYMENT_TTL_MS);
    const [affected] = await Payment.update(
      { status: 'expired' },
      {
        where: {
          status: 'pending',
          createdAt: { [Op.lt]: cutoff },
        },
      },
    );
    return affected;
  }

  // Lazy-check on read paths so user-visible status flips immediately
  // without waiting for the next sweeper pass.
  async expireIfStale(payment: Payment, now = new Date()): Promise<void> {
    if (!this.isStale(payment, now)) return;
    await Payment.update({ status: 'expired' }, { where: { id: payment.id, status: 'pending' } });
    await payment.reload();
  }

  private isStale(payment: Payment, now: Date): boolean {
    return payment.status === 'pending' && now.getTime() - payment.createdAt.getTime() >= PAYMENT_TTL_MS;
  }
}
