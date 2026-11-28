import type { Payment } from '@/models/payment.model';
import type { PaymentProvider } from '@/models/payment-provider.model';

export interface ExternalPayment {
  externalPaymentId: string;
  externalPaymentUrl: string | null;
  meta?: Record<string, unknown>;
}

export interface PaymentCheckoutProvider {
  createPayment(
    payment: Payment, provider: PaymentProvider, orderLabel: string, customerIp?: string,
  ): Promise<ExternalPayment>;
}

export interface PaymentProviderAdapter<Payload, Result = void> extends PaymentCheckoutProvider {
  handleWebhook(payload: Payload): Promise<Result>;
}
