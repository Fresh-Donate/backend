import axios, { type AxiosInstance } from 'axios';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Agent } from 'node:https';
import { getCACertificates, rootCertificates } from 'node:tls';
import { PaymentError } from '@/core/errors';
import type { TBankReceipt } from '@/types/tbank';
import { TBANK_ROOT_CA } from './tbank-ca';

const tbankAgent = new Agent({ ca: [...(getCACertificates?.('default') ?? rootCertificates), TBANK_ROOT_CA] });

interface CreateTBankPaymentParams {
  amount: number;
  orderId: string;
  description: string;
  notificationUrl: string;
  successUrl: string;
  failUrl: string;
  receipt?: TBankReceipt;
}

export interface TBankWebhookPayload {
  OrderId: string;
  PaymentId: string | number;
  Amount: number | string;
  Status: string;
  Success: boolean;
}

function sign(fields: Record<string, unknown>, password: string): Buffer {
  const signedFields: Record<string, unknown> = { ...fields, Password: password };
  const values = Object.keys(signedFields).sort()
    .filter((key) => key !== 'Token')
    .map((key) => signedFields[key])
    .filter((value) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    .map(String);
  return createHash('sha256').update(values.join(''), 'utf8').digest();
}

export class TBankGateway {
  private readonly client: AxiosInstance;

  constructor(private readonly terminalKey: string, private readonly password: string, apiToken?: string) {
    this.client = axios.create({
      baseURL: 'https://securepay.tinkoff.ru/v2',
      headers: apiToken ? { Authorization: `Bearer ${apiToken}` } : undefined,
      httpsAgent: tbankAgent,
      timeout: 15000,
      maxRedirects: 0,
    });
  }

  async createPayment(params: CreateTBankPaymentParams): Promise<{ id: string; url: string }> {
    const body = {
      TerminalKey: this.terminalKey,
      Amount: params.amount,
      OrderId: params.orderId,
      Description: Array.from(params.description).slice(0, 140).join(''),
      PayType: 'O',
      NotificationURL: params.notificationUrl,
      SuccessURL: params.successUrl,
      FailURL: params.failUrl,
      DATA: { OperationInitiatorType: '0' },
      ...(params.receipt ? { Receipt: params.receipt } : {}),
    };

    try {
      const { data } = await this.client.post('/Init', {
        ...body,
        Token: sign(body, this.password).toString('hex'),
      });
      if (data?.Success !== true) {
        const code = String(data?.ErrorCode ?? '');
        if (code === '309') {
          throw new Error('терминал требует чек (309). Проверьте настройки фискализации в панели.');
        }
        throw new Error(/^\d+$/.test(code) ? `bank error ${code}` : 'payment rejected by the bank');
      }

      const id = String(data.PaymentId ?? '');
      const url = typeof data.PaymentURL === 'string' ? new URL(data.PaymentURL) : null;
      if (!/^\d+$/.test(id) || url?.protocol !== 'https:') {
        throw new Error('invalid payment ID or checkout URL');
      }
      return { id, url: url.href };
    } catch (error) {
      let reason = error instanceof Error ? error.message : 'unknown error';
      if (axios.isAxiosError(error)) {
        const code = error.code;
        const diagnostic = code && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? ` (${code})` : '';
        reason = error.response ? `HTTP ${error.response.status}` : `API банка недоступен${diagnostic}`;
      }
      throw new PaymentError(`Т-Банк: ${reason}`, 'TBANK_CREATE_ERROR');
    }
  }

  static verifyWebhookSignature(body: Record<string, unknown>, terminalKey: string, password: string): boolean {
    const { Token } = body;
    if (body.TerminalKey !== terminalKey || typeof Token !== 'string' || !/^[0-9a-f]{64}$/i.test(Token)) {
      return false;
    }
    return timingSafeEqual(sign(body, password), Buffer.from(Token, 'hex'));
  }
}
