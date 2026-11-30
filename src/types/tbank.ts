export const TBANK_TAXATIONS = ['osn', 'usn_income', 'usn_income_outcome', 'esn', 'patent'] as const;
export const TBANK_TAXES = ['none', 'vat0', 'vat5', 'vat7', 'vat10', 'vat22', 'vat105', 'vat107', 'vat110', 'vat122'] as const;
export const TBANK_FFD_VERSIONS = ['1.05', '1.2'] as const;
export const TBANK_PAYMENT_OBJECTS = ['service', 'commodity', 'job', 'intellectual_activity', 'another'] as const;

export interface TBankFiscalizationConfig {
  sno: typeof TBANK_TAXATIONS[number];
  tax: typeof TBANK_TAXES[number];
  ffdVersion: typeof TBANK_FFD_VERSIONS[number];
  paymentObject: typeof TBANK_PAYMENT_OBJECTS[number];
}

export interface TBankReceiptItem {
  Name: string;
  Price: number;
  Quantity: number;
  Amount: number;
  Tax: TBankFiscalizationConfig['tax'];
  PaymentMethod: 'full_payment';
  PaymentObject: TBankFiscalizationConfig['paymentObject'];
  MeasurementUnit?: 'шт';
}

export interface TBankReceipt {
  Email: string;
  Taxation: TBankFiscalizationConfig['sno'];
  FfdVersion?: '1.2';
  Items: TBankReceiptItem[];
}
