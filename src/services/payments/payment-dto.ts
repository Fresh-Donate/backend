import type { Payment } from '@/models/payment.model';
import type { PaymentItem } from '@/models/payment-item.model';
import type { PaymentDto, PaymentItemDto } from '@/types';

function toItemDto(i: PaymentItem): PaymentItemDto {
  return {
    id: i.id,
    productId: i.productId,
    productName: i.productName,
    productPrice: Number(i.productPrice),
    productCurrency: i.productCurrency,
    quantity: i.quantity,
    userSelectedCount: i.userSelectedCount,
    lineTotal: Number(i.lineTotal),
    discountPercent: Number(i.discountPercent),
    upgradeDiscount: Number(i.upgradeDiscount),
  };
}

export function toPaymentDtoWithItems(payment: Payment): PaymentDto {
  const items = payment.items?.slice().sort((a, b) => {
    const ta = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
    const tb = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
    return ta - tb;
  });
  return toPaymentDto(payment, items);
}

export function toPaymentDto(p: Payment, items = p.items): PaymentDto {
  return {
    id: p.id,
    customerNickname: p.customerNickname,
    customerEmail: p.customerEmail,
    productId: p.productId,
    productName: p.productName,
    productPrice: Number(p.productPrice),
    productCurrency: p.productCurrency || p.currency,
    currency: p.currency,
    quantity: p.quantity,
    totalAmount: Number(p.totalAmount),
    commissionPercent: Number(p.commissionPercent),
    commissionAmount: Number(p.commissionAmount),
    providerAmount: Number(p.providerAmount),
    status: p.status,
    paymentOptionId: p.paymentOptionId,
    providerId: p.providerId,
    externalPaymentId: p.externalPaymentId,
    externalPaymentUrl: p.externalPaymentUrl,
    paidAt: p.paidAt?.toISOString() || null,
    deliveredAt: p.deliveredAt?.toISOString() || null,
    meta: p.meta,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    userSelectedCount: p.userSelectedCount,
    itemsCount: p.itemsCount,
    items: items?.map(toItemDto),
  };
}
