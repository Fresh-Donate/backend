import { Op, type Attributes, type WhereOptions } from 'sequelize';
import { Payment, type PaymentStatus } from '@/models/payment.model';
import { PaymentItem } from '@/models/payment-item.model';
import { PaymentExpirationService } from '@/services/payment-expiration.service';
import type { PaymentDto } from '@/types';
import { isUuid } from '@/utils/uuid';
import { toPaymentDto, toPaymentDtoWithItems } from './payment-dto';

export class PaymentQueryService {
  constructor(private readonly expiration = new PaymentExpirationService()) {}

  async findAll(options?: {
    status?: PaymentStatus;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: PaymentDto[]; total: number }> {
    const search = options?.search;
    const where: WhereOptions<Attributes<Payment>> = {
      ...(options?.status ? { status: options.status } : {}),
      ...(search ? {
        [Op.or]: [
          { productName: { [Op.iLike]: `%${search}%` } },
          { customerNickname: { [Op.iLike]: `%${search}%` } },
          { customerEmail: { [Op.iLike]: `%${search}%` } },
        ],
      } : {}),
    };

    const { rows, count } = await Payment.findAndCountAll({
      where,
      order: [['created_at', 'DESC']],
      limit: options?.limit || 50,
      offset: options?.offset || 0,
    });

    return { items: rows.map((p) => toPaymentDto(p)), total: count };
  }

  async findById(id: string, { expire = true } = {}): Promise<PaymentDto | null> {
    if (!isUuid(id)) return null;
    const payment = await Payment.findByPk(id, {
      include: [{ model: PaymentItem, required: false }],
    });
    if (!payment) return null;

    // Lazy-expire on read so /payments/:id/status flips immediately without
    // waiting for the sweeper.
    if (expire) await this.expiration.expireIfStale(payment);
    return toPaymentDtoWithItems(payment);
  }

  async findByNickname(nickname: string): Promise<PaymentDto[]> {
    const payments = await Payment.findAll({
      where: { customerNickname: nickname },
      order: [['created_at', 'DESC']],
    });
    return payments.map((p) => toPaymentDto(p));
  }
}
