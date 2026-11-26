import { PaymentLifecycleService } from '../payment-lifecycle.service';
import { YooKassaPaymentProvider } from './yookassa.provider';
import { TBankPaymentProvider } from './tbank.provider';
import { HeleketPaymentProvider } from './heleket.provider';
import { CryptoBotPaymentProvider } from './cryptobot.provider';
import { WataPaymentProvider } from './wata.provider';
import { RobokassaPaymentProvider } from './robokassa.provider';
import { TebexPaymentProvider } from './tebex.provider';
import { RollyPayPaymentProvider } from './rollypay.provider';
import type { PaymentCheckoutProvider } from './payment-provider';

const lifecycle = new PaymentLifecycleService();

export const paymentProviders = {
  yookassa: new YooKassaPaymentProvider(lifecycle),
  tbank: new TBankPaymentProvider(lifecycle),
  heleket: new HeleketPaymentProvider(lifecycle),
  cryptobot: new CryptoBotPaymentProvider(lifecycle),
  wata: new WataPaymentProvider(lifecycle),
  robokassa: new RobokassaPaymentProvider(lifecycle),
  tebex: new TebexPaymentProvider(lifecycle),
  rollypay: new RollyPayPaymentProvider(lifecycle),
};

export const paymentCheckoutProviders: ReadonlyMap<string, PaymentCheckoutProvider> =
  new Map<string, PaymentCheckoutProvider>(Object.entries(paymentProviders));
