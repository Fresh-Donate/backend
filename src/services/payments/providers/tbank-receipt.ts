import { ValidationError } from '@/core/errors';
import type { PaymentItem } from '@/models/payment-item.model';
import {
  TBANK_FFD_VERSIONS,
  TBANK_PAYMENT_OBJECTS,
  TBANK_TAXATIONS,
  TBANK_TAXES,
  type TBankFiscalizationConfig,
  type TBankReceipt,
  type TBankReceiptItem,
} from '@/types/tbank';

function includes<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && options.some((option) => option === value);
}

export function readTBankFiscalization(config?: Record<string, unknown>): TBankFiscalizationConfig | undefined {
  const raw = config?.fiscalization;
  if (!raw || typeof raw !== 'object' || !('enabled' in raw) || raw.enabled !== true) return undefined;

  const { sno, tax, ffdVersion, paymentObject } = raw as Record<string, unknown>;
  if (!includes(TBANK_TAXATIONS, sno) || !includes(TBANK_TAXES, tax)
    || !includes(TBANK_FFD_VERSIONS, ffdVersion) || !includes(TBANK_PAYMENT_OBJECTS, paymentObject)) {
    throw new ValidationError('Для чеков Т-Банка укажите ФФД, систему налогообложения, НДС и предмет расчёта.');
  }
  return { sno, tax, ffdVersion, paymentObject };
}

export function buildTBankReceipt(
  items: PaymentItem[], amount: number, customerEmail: string, settings: TBankFiscalizationConfig,
): TBankReceipt {
  const email = customerEmail?.trim();
  if (!email || email.length > 64) {
    throw new ValidationError('Для чека Т-Банка укажите email покупателя длиной до 64 символов.');
  }

  // Stored line totals are in the cart currency. Use them as weights so the
  // receipt also accounts for currency conversion and the buyer's commission.
  const weights = items.map((item) => BigInt(Math.round(Number(item.lineTotal) * 100)));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n);
  if (totalWeight <= 0n) {
    throw new ValidationError('Для чека Т-Банка нужны оплачиваемые позиции заказа.');
  }

  const isFfd12 = settings.ffdVersion === '1.2';
  const lines: TBankReceiptItem[] = [];
  let cumulativeWeight = 0n;
  let allocated = 0;

  for (const [index, item] of items.entries()) {
    cumulativeWeight += weights[index];
    const target = Number((BigInt(amount) * cumulativeWeight + totalWeight / 2n) / totalWeight);
    const lineAmount = target - allocated;
    allocated = target;

    const count = item.userSelectedCount || 1;
    const price = Math.floor(lineAmount / count);
    const remainder = lineAmount % count;
    // Divide a rounding remainder between units. Each line must satisfy
    // Price * Quantity = Amount, and the bank limits Quantity to five digits.
    for (const [unitPrice, units] of [[price, count - remainder], [price + 1, remainder]]) {
      for (let remaining = units; remaining > 0;) {
        const quantity = Math.min(remaining, 99_999);
        lines.push({
          Name: (item.productName || 'Товар').slice(0, 128),
          Price: unitPrice,
          Quantity: quantity,
          Amount: unitPrice * quantity,
          Tax: settings.tax,
          PaymentMethod: 'full_payment',
          PaymentObject: settings.paymentObject,
          ...(isFfd12 ? { MeasurementUnit: 'шт' } : {}),
        });
        remaining -= quantity;
      }
    }
  }

  if (lines.length > 100) throw new ValidationError('В чеке Т-Банка допускается до 100 позиций.');

  return {
    Email: email,
    Taxation: settings.sno,
    ...(isFfd12 ? { FfdVersion: '1.2' } : {}),
    Items: lines,
  };
}
