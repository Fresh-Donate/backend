import { col, fn, literal, Op, QueryTypes } from 'sequelize';
import { Payment, type PaymentStatus } from '@/models/payment.model';
import { CustomerService } from '@/services/customer.service';
import { SettingsService } from '@/services/settings.service';
import { buildAmountInTargetSql, isSupportedCurrency } from '@/utils/currency';
import { buildFunnel, RETURN_WINDOW_MS, type FunnelOrder } from '@/utils/funnel';
import type { ActivityBucket, PaymentDto, StatsFunnel, StatsSummary } from '@/types';
import { toPaymentDto } from './payment-dto';

export class PaymentStatsService {
  constructor(
    private readonly customerService = new CustomerService(),
    private readonly settingsService = new SettingsService(),
  ) {}

  async getStats(): Promise<{
    revenueByCurrency: { currency: string; total: number; commission: number; provider: number }[];
    totalPayments: number;
    totalCustomers: number;
    recentPayments: PaymentDto[];
  }> {
    const paidWhere = { status: { [Op.in]: ['paid', 'delivered'] } };

    const [revenueRaw, totalPayments, totalCustomers, recentRows] = await Promise.all([
      Payment.findAll({
        attributes: [
          'currency',
          [fn('COALESCE', fn('SUM', col('total_amount')), 0), 'total'],
          [fn('COALESCE', fn('SUM', col('commission_amount')), 0), 'commission'],
          [fn('COALESCE', fn('SUM', col('provider_amount')), 0), 'provider'],
        ],
        where: paidWhere,
        group: ['currency'],
        raw: true,
      }),
      Payment.count({ where: paidWhere }),
      this.customerService.getCount(),
      Payment.findAll({
        order: [['created_at', 'DESC']],
        limit: 10,
      }),
    ]);

    const revenueByCurrency = revenueRaw as unknown as {
      currency: string; total: string; commission: string; provider: string;
    }[];

    return {
      revenueByCurrency: revenueByCurrency.map((r) => ({
        currency: r.currency,
        total: Number(r.total) || 0,
        commission: Number(r.commission) || 0,
        provider: Number(r.provider) || 0,
      })),
      totalPayments,
      totalCustomers,
      recentPayments: recentRows.map((p) => toPaymentDto(p)),
    };
  }

  async getRevenueChart(options: {
    from: string;
    to: string;
    period: 'hourly' | 'daily' | 'weekly' | 'monthly';
    currency?: string;
    tz?: string;
  }): Promise<{ date: string; amount: number; count: number }[]> {
    const { from, to, period, currency, tz } = options;

    const settings = await this.settingsService.get();
    const requested = currency?.toUpperCase();
    const target =
      requested && isSupportedCurrency(requested) ? requested : settings.base_currency;

    const safeTz = resolveTimeZone(tz);

    // Truncate into the admin's local calendar, not the DB server's. Wrap the
    // bucket in to_char so the value comes back as plain text in date-time form
    // (no trailing Z), which the browser's Date parser interprets as local
    // time — letting the frontend's local-tz interval enumerator line up the
    // buckets without an extra TZ shift.
    const truncBucket = period === 'monthly'
      ? `date_trunc('month', paid_at AT TIME ZONE '${safeTz}')`
      : period === 'weekly'
        ? `date_trunc('week', paid_at AT TIME ZONE '${safeTz}')`
        : period === 'hourly'
          ? `date_trunc('hour', paid_at AT TIME ZONE '${safeTz}')`
          : `date_trunc('day', paid_at AT TIME ZONE '${safeTz}')`;
    const truncFn = `to_char(${truncBucket}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

    const amountInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'total_amount',
      'currency',
    );

    const results = await Payment.findAll({
      attributes: [
        [literal(truncFn), 'date'],
        [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
        [fn('COUNT', col('id')), 'count'],
      ],
      where: {
        status: { [Op.in]: ['paid', 'delivered'] },
        paidAt: {
          [Op.gte]: new Date(from),
          [Op.lte]: new Date(to),
        },
      },
      group: [literal(truncFn)] as any,
      order: [[literal(truncFn), 'ASC']] as any,
      raw: true,
    }) as unknown as { date: string; amount: string; count: string }[];

    return results.map((r) => ({
      date: r.date,
      amount: Number(r.amount) || 0,
      count: Number(r.count) || 0,
    }));
  }

  async getSummary(options: {
    from: string;
    to: string;
    currency?: string;
    tz?: string;
  }): Promise<StatsSummary> {
    const database = Payment.sequelize;
    if (!database) throw new Error('Payment model has no database connection');
    const { from, to, currency, tz } = options;

    const settings = await this.settingsService.get();
    const requested = currency?.toUpperCase();
    const target =
      requested && isSupportedCurrency(requested) ? requested : settings.base_currency;

    const safeTz = resolveTimeZone(tz);

    const fromDate = new Date(from);
    const toDate = new Date(to);
    const lengthMs = Math.max(0, toDate.getTime() - fromDate.getTime());
    // Previous window ends just before current starts (1ms gap to avoid
    // double-counting an edge payment) and has the same length.
    const prevTo = new Date(fromDate.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - lengthMs);

    const amountInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'total_amount',
      'currency',
    );
    const commissionInTarget = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'commission_amount',
      'currency',
    );
    // Same conversion but table-qualified, for the payment_items ⋈ payments
    // join that powers the per-product breakdown.
    const amountInTargetQualified = buildAmountInTargetSql(
      settings.currency_rates,
      settings.base_currency,
      target,
      'p.total_amount',
      'p.currency',
    );

    // Format the day directly to a string in PostgreSQL so the result is not
    // re-interpreted as Node-local `timestamp without time zone` by the pg
    // driver (which would shift the bucket when Node's TZ differs).
    const dailyTrunc = `to_char(date_trunc('day', paid_at AT TIME ZONE '${safeTz}'), 'YYYY-MM-DD')`;
    const paidStatuses = { [Op.in]: ['paid', 'delivered'] as PaymentStatus[] };
    const currentWhere = {
      status: paidStatuses,
      paidAt: { [Op.gte]: fromDate, [Op.lte]: toDate },
    };
    const prevWhere = {
      status: paidStatuses,
      paidAt: { [Op.gte]: prevFrom, [Op.lte]: prevTo },
    };

    type DailyRow = { date: string; amount: string; commission: string; count: string; customers: string };
    type AggRow = { amount: string; commission: string; count: string; customers: string } | null;
    type ProviderRow = { providerId: string | null; amount: string; count: string };
    type ProductRow = { productId: string; productName: string; amount: string; count: string };

    const hourExpr = `EXTRACT(HOUR FROM paid_at AT TIME ZONE '${safeTz}')::int`;
    const weekdayExpr = `EXTRACT(ISODOW FROM paid_at AT TIME ZONE '${safeTz}')::int`;
    const activityQuery = (expr: string) => Payment.findAll({
      attributes: [
        [literal(expr), 'bucket'],
        [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
        [fn('COUNT', col('id')), 'count'],
      ],
      where: currentWhere,
      group: [literal(expr)] as any,
      raw: true,
    });

    const [dailyRows, currentAgg, prevAgg, providerRows, productRows, hourRows, weekdayRows] = (await Promise.all([
      Payment.findAll({
        attributes: [
          [literal(dailyTrunc), 'date'],
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: currentWhere,
        group: [literal(dailyTrunc)] as any,
        order: [[literal(dailyTrunc), 'ASC']] as any,
        raw: true,
      }),
      Payment.findOne({
        attributes: [
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: currentWhere,
        raw: true,
      }),
      Payment.findOne({
        attributes: [
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COALESCE', fn('SUM', literal(commissionInTarget)), 0), 'commission'],
          [fn('COUNT', col('id')), 'count'],
          [literal('COUNT(DISTINCT customer_nickname)'), 'customers'],
        ],
        where: prevWhere,
        raw: true,
      }),
      Payment.findAll({
        attributes: [
          'providerId',
          [fn('COALESCE', fn('SUM', literal(amountInTarget)), 0), 'amount'],
          [fn('COUNT', col('id')), 'count'],
        ],
        where: currentWhere,
        group: ['providerId'],
        raw: true,
      }),
      // Per-product revenue is computed from payment_items so cart orders are
      // attributed correctly: each order's charged amount (in the target
      // currency) is split across its items in proportion to their line_total.
      // Legacy single-item payments have ratio 1, i.e. identical to before.
      database.query(
        `SELECT pi.product_id AS "productId",
                pi.product_name AS "productName",
                COALESCE(SUM((${amountInTargetQualified}) * (pi.line_total / NULLIF(p.product_price, 0))), 0) AS amount,
                COUNT(DISTINCT p.id) AS count
           FROM payment_items pi
           JOIN payments p ON p.id = pi.payment_id
          WHERE p.status IN ('paid', 'delivered')
            AND p.paid_at >= :from
            AND p.paid_at <= :to
          GROUP BY pi.product_id, pi.product_name
          ORDER BY amount DESC
          LIMIT 10`,
        { replacements: { from: fromDate, to: toDate }, type: QueryTypes.SELECT },
      ),
      activityQuery(hourExpr),
      activityQuery(weekdayExpr),
    ])) as unknown as [DailyRow[], AggRow, AggRow, ProviderRow[], ProductRow[], ActivityRow[], ActivityRow[]];

    const amountByDay = new Map<string, number>();
    const commissionByDay = new Map<string, number>();
    const countByDay = new Map<string, number>();
    const customersByDay = new Map<string, number>();
    for (const row of dailyRows) {
      const dayKey = truncatedRowToDayKey(row.date);
      amountByDay.set(dayKey, Number(row.amount) || 0);
      commissionByDay.set(dayKey, Number(row.commission) || 0);
      countByDay.set(dayKey, Number(row.count) || 0);
      customersByDay.set(dayKey, Number(row.customers) || 0);
    }

    const days = eachDayInTz(fromDate, toDate, safeTz);
    const round2 = (n: number): number => Math.round(n * 100) / 100;

    const revenueSparkline = days.map((d) => round2(amountByDay.get(d) || 0));
    const commissionSparkline = days.map((d) => round2(commissionByDay.get(d) || 0));
    const countSparkline = days.map((d) => countByDay.get(d) || 0);
    const customersSparkline = days.map((d) => customersByDay.get(d) || 0);
    const avgSparkline = days.map((d) => {
      const amt = amountByDay.get(d) || 0;
      const cnt = countByDay.get(d) || 0;
      return cnt > 0 ? round2(amt / cnt) : 0;
    });

    const curRevenue = Number(currentAgg?.amount) || 0;
    const curCommission = Number(currentAgg?.commission) || 0;
    const curCount = Number(currentAgg?.count) || 0;
    const curCustomers = Number(currentAgg?.customers) || 0;
    const curAvg = curCount > 0 ? curRevenue / curCount : 0;

    const prevRevenue = Number(prevAgg?.amount) || 0;
    const prevCommission = Number(prevAgg?.commission) || 0;
    const prevCount = Number(prevAgg?.count) || 0;
    const prevCustomers = Number(prevAgg?.customers) || 0;
    const prevAvg = prevCount > 0 ? prevRevenue / prevCount : 0;

    return {
      currency: target,
      revenue: {
        current: round2(curRevenue),
        previous: round2(prevRevenue),
        sparkline: revenueSparkline,
      },
      commission: {
        current: round2(curCommission),
        previous: round2(prevCommission),
        sparkline: commissionSparkline,
      },
      customers: {
        current: curCustomers,
        previous: prevCustomers,
        sparkline: customersSparkline,
      },
      avgOrder: {
        current: round2(curAvg),
        previous: round2(prevAvg),
        sparkline: avgSparkline,
      },
      payments: {
        current: curCount,
        previous: prevCount,
        sparkline: countSparkline,
      },
      paymentProviders: providerRows.map((p) => ({
        providerId: p.providerId,
        count: Number(p.count) || 0,
        amount: round2(Number(p.amount) || 0),
      })),
      topProducts: productRows.map((p) => ({
        productId: p.productId,
        productName: p.productName,
        count: Number(p.count) || 0,
        amount: round2(Number(p.amount) || 0),
      })),
      byHour: toActivityBuckets(hourRows, 24, 0),
      byWeekday: toActivityBuckets(weekdayRows, 7, 1),
    };
  }

  async getFunnel(options: { from: string; to: string }): Promise<StatsFunnel> {
    const from = new Date(options.from);
    const to = new Date(options.to);

    type OrderRow = Pick<Payment, 'customerNickname' | 'providerId' | 'status' | 'createdAt' | 'paidAt' | 'deliveredAt'>;
    type ReasonRow = { reason: string; count: string };

    const [orderRows, reasonRows] = (await Promise.all([
      Payment.findAll({
        attributes: ['customerNickname', 'providerId', 'status', 'createdAt', 'paidAt', 'deliveredAt'],
        where: { createdAt: { [Op.gte]: from, [Op.lte]: new Date(to.getTime() + RETURN_WINDOW_MS) } },
        raw: true,
      }),
      Payment.findAll({
        attributes: [
          [literal(`COALESCE(meta->>'cancelReason', 'unknown')`), 'reason'],
          [fn('COUNT', col('id')), 'count'],
        ],
        where: { createdAt: { [Op.gte]: from, [Op.lte]: to }, status: 'failed', paidAt: null },
        group: [literal(`COALESCE(meta->>'cancelReason', 'unknown')`)] as any,
        order: [[literal('"count"'), 'DESC']] as any,
        limit: 6,
        raw: true,
      }),
    ])) as unknown as [OrderRow[], ReasonRow[]];

    const orders: FunnelOrder[] = orderRows.map((o) => ({
      nickname: o.customerNickname,
      providerId: o.providerId,
      status: o.status,
      createdAt: new Date(o.createdAt),
      paidAt: o.paidAt ? new Date(o.paidAt) : null,
      deliveredAt: o.deliveredAt ? new Date(o.deliveredAt) : null,
    }));

    return {
      ...buildFunnel(orders, to),
      declineReasons: reasonRows.map((r) => ({ reason: r.reason, count: Number(r.count) || 0 })),
    };
  }
}

type ActivityRow = { bucket: number | string; amount: string; count: string };

function toActivityBuckets(rows: ActivityRow[], size: number, offset: number): ActivityBucket[] {
  const buckets: ActivityBucket[] = Array.from({ length: size }, () => ({ count: 0, amount: 0 }));
  for (const row of rows) {
    const index = Number(row.bucket) - offset;
    if (index < 0 || index >= size) continue;
    buckets[index] = {
      count: Number(row.count) || 0,
      amount: Math.round((Number(row.amount) || 0) * 100) / 100,
    };
  }
  return buckets;
}

function resolveTimeZone(tz?: string): string {
  if (!tz) return 'UTC';
  try {
    // Throws RangeError for invalid IANA names — safe against SQL injection
    // because we only embed strings that pass this validation.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function formatDayInTz(d: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${day}`;
}

function eachDayInTz(from: Date, to: Date, tz: string): string[] {
  const startStr = formatDayInTz(from, tz);
  const endStr = formatDayInTz(to, tz);
  const days: string[] = [];
  const cur = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${endStr}T00:00:00Z`);
  while (cur <= end) {
    days.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

function truncatedRowToDayKey(value: string | Date): string {
  return String(value).slice(0, 10);
}
