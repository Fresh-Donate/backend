import type { Order } from 'sequelize';
import { PaymentOption } from '@/models/payment-option.model';
import { NotFoundError } from '@/core';
import type {
  PaymentOptionDto,
  PublicPaymentOptionDto,
  CreatePaymentOptionDto,
  UpdatePaymentOptionDto,
} from '@/types';
import type { CatalogMove } from '@/types/catalog-order';
import { moveCatalogItem, withCatalogOrderLock } from './catalog-order.service';

const paymentOptionOrder: Order = [
  ['sortOrder', 'ASC'],
  ['createdAt', 'ASC'],
  ['id', 'ASC'],
];

function toDto(o: PaymentOption): PaymentOptionDto {
  return {
    id: o.id,
    name: o.name,
    icon: o.icon,
    providerId: o.providerId,
    redirectUrl: o.redirectUrl,
    sortOrder: o.sortOrder,
    enabled: o.enabled,
  };
}

function toPublicDto(o: PaymentOption): PublicPaymentOptionDto {
  return {
    id: o.id,
    name: o.name,
    icon: o.icon,
    redirectUrl: o.redirectUrl,
  };
}

export class PaymentOptionService {
  async findAll(): Promise<PaymentOptionDto[]> {
    const options = await PaymentOption.findAll({ order: paymentOptionOrder });
    return options.map(toDto);
  }

  async findEnabled(): Promise<PublicPaymentOptionDto[]> {
    const options = await PaymentOption.findAll({
      where: { enabled: true },
      order: paymentOptionOrder,
    });
    return options.map(toPublicDto);
  }

  async reorder(move: CatalogMove): Promise<string[]> {
    return moveCatalogItem(PaymentOption, move, paymentOptionOrder);
  }

  async findById(id: string): Promise<PaymentOptionDto> {
    const option = await PaymentOption.findByPk(id);
    if (!option) throw new NotFoundError('Payment option not found');
    return toDto(option);
  }

  async create(data: CreatePaymentOptionDto): Promise<PaymentOptionDto> {
    if (data.sortOrder !== undefined) return toDto(await PaymentOption.create(data));

    return withCatalogOrderLock(PaymentOption.tableName, async (transaction) => {
      const maxOrder = await PaymentOption.max<number, PaymentOption>('sortOrder', { transaction });
      const option = await PaymentOption.create({ ...data, sortOrder: (maxOrder || 0) + 1 }, { transaction });
      return toDto(option);
    });
  }

  async update(id: string, data: UpdatePaymentOptionDto): Promise<PaymentOptionDto> {
    const option = await PaymentOption.findByPk(id);
    if (!option) throw new NotFoundError('Payment option not found');
    await option.update(data);
    return toDto(option);
  }

  async delete(id: string): Promise<void> {
    const option = await PaymentOption.findByPk(id);
    if (!option) throw new NotFoundError('Payment option not found');
    await option.destroy();
  }
}
