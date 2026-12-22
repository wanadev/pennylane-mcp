import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult } from '../format.js';
import {
  addDays,
  cents,
  companyIdInput,
  daysBetween,
  fetchAll,
  fetchOpenInvoices,
  fmt,
  isoDate,
  maxPagesInput,
  type OpenItem,
  parseDate,
  structured,
  today,
} from './shared.js';

interface BankAccount {
  id: number;
  name?: string;
  currency?: string;
  balance?: string | null;
}

const weekShape = z.object({
  week_start: z.string(),
  week_end: z.string(),
  inflows: z.string(),
  outflows: z.string(),
  net: z.string(),
  closing_balance: z.string(),
});

const forecastOutput = z.object({
  as_of: z.string(),
  overdue_handling: z.enum(['exclude', 'first_week']),
  complete: z.boolean().describe('False when a list was cut at max_pages: the forecast misses some invoices.'),
  bank_accounts: z.array(z.object({ id: z.number().int(), name: z.string().nullable(), currency: z.string(), balance: z.string() })),
  by_currency: z.record(
    z.string(),
    z.object({
      opening_balance: z.string(),
      overdue_receivables: z.string(),
      overdue_payables: z.string(),
      no_deadline_receivables: z.string(),
      no_deadline_payables: z.string(),
      beyond_horizon_receivables: z.string(),
      beyond_horizon_payables: z.string(),
      lowest_balance: z.string(),
      lowest_balance_week: z.string().nullable(),
      weeks: z.array(weekShape),
    }),
  ),
});
type ForecastOutput = z.infer<typeof forecastOutput>;

interface Lane {
  opening: number;
  overdueIn: number;
  overdueOut: number;
  noDeadlineIn: number;
  noDeadlineOut: number;
  beyondIn: number;
  beyondOut: number;
  inflows: number[];
  outflows: number[];
}

/**
 * Projects bank balances week by week, assuming every open invoice is settled
 * on its deadline. Week 1 starts on `asOf`.
 */
export function computeForecast(
  accounts: BankAccount[],
  receivables: OpenItem[],
  payables: OpenItem[],
  asOf: Date,
  weeks: number,
  overdue: 'exclude' | 'first_week',
  complete: boolean,
): ForecastOutput {
  const lanes = new Map<string, Lane>();
  const lane = (currency: string): Lane => {
    let l = lanes.get(currency);
    if (!l) {
      l = {
        opening: 0,
        overdueIn: 0,
        overdueOut: 0,
        noDeadlineIn: 0,
        noDeadlineOut: 0,
        beyondIn: 0,
        beyondOut: 0,
        inflows: Array<number>(weeks).fill(0),
        outflows: Array<number>(weeks).fill(0),
      };
      lanes.set(currency, l);
    }
    return l;
  };

  for (const a of accounts) lane(a.currency ?? 'EUR').opening += cents(a.balance);

  const place = (inv: OpenItem, side: 'in' | 'out'): void => {
    const amount = cents(inv.remaining_amount_with_tax);
    // Credit notes and overpayments carry a negative remainder: they still move cash, the other way.
    const l = lane(inv.currency ?? 'EUR');
    const flows = side === 'in' ? l.inflows : l.outflows;
    if (!inv.deadline) {
      if (side === 'in') l.noDeadlineIn += amount;
      else l.noDeadlineOut += amount;
      return;
    }
    const offset = daysBetween(asOf, parseDate(inv.deadline));
    if (offset < 0) {
      if (side === 'in') l.overdueIn += amount;
      else l.overdueOut += amount;
      if (overdue === 'first_week' && weeks > 0) flows[0] = (flows[0] ?? 0) + amount;
      return;
    }
    const week = Math.floor(offset / 7);
    if (week >= weeks) {
      if (side === 'in') l.beyondIn += amount;
      else l.beyondOut += amount;
      return;
    }
    flows[week] = (flows[week] ?? 0) + amount;
  };
  for (const inv of receivables) place(inv, 'in');
  for (const inv of payables) place(inv, 'out');

  const byCurrency: ForecastOutput['by_currency'] = {};
  for (const [currency, l] of [...lanes].sort(([a], [b]) => a.localeCompare(b))) {
    let balance = l.opening;
    let lowest = balance;
    let lowestWeek: string | null = null;
    const rows = l.inflows.map((inflow, i) => {
      const outflow = l.outflows[i]!;
      balance += inflow - outflow;
      const start = addDays(asOf, i * 7);
      if (balance < lowest) {
        lowest = balance;
        lowestWeek = isoDate(start);
      }
      return {
        week_start: isoDate(start),
        week_end: isoDate(addDays(start, 6)),
        inflows: fmt(inflow),
        outflows: fmt(outflow),
        net: fmt(inflow - outflow),
        closing_balance: fmt(balance),
      };
    });
    byCurrency[currency] = {
      opening_balance: fmt(l.opening),
      overdue_receivables: fmt(l.overdueIn),
      overdue_payables: fmt(l.overdueOut),
      no_deadline_receivables: fmt(l.noDeadlineIn),
      no_deadline_payables: fmt(l.noDeadlineOut),
      beyond_horizon_receivables: fmt(l.beyondIn),
      beyond_horizon_payables: fmt(l.beyondOut),
      lowest_balance: fmt(lowest),
      lowest_balance_week: lowestWeek,
      weeks: rows,
    };
  }

  return {
    as_of: isoDate(asOf),
    overdue_handling: overdue,
    complete,
    bank_accounts: accounts.map((a) => ({ id: a.id, name: a.name ?? null, currency: a.currency ?? 'EUR', balance: fmt(cents(a.balance)) })),
    by_currency: byCurrency,
  };
}

const forecastInput = z.object({
  weeks: z.number().int().min(1).max(52).default(13).describe('Weeks to project (default 13, one quarter).'),
  overdue: z
    .enum(['exclude', 'first_week'])
    .default('exclude')
    .describe('exclude: overdue invoices are reported apart and left out of the projection. first_week: assume they are settled in week 1.'),
  as_of: z.iso.date().optional().describe('Start of week 1 (default: today). Bank balances are always the current ones.'),
  max_pages: maxPagesInput(10),
  company_id: companyIdInput,
});

export function registerForecastTool(server: McpServer, client: PennylaneClient, ops: ReadonlyMap<string, CatalogEntry>): number {
  const banks = ops.get('pennylane_get_bank_accounts');
  const customer = ops.get('pennylane_get_customer_invoices');
  const supplier = ops.get('pennylane_get_supplier_invoices');
  if (!banks || !customer || !supplier) return 0;

  server.registerTool(
    'pennylane_cash_forecast',
    {
      title: 'Cash forecast',
      description:
        'Week-by-week cash projection per currency: current bank balances plus open customer invoices (inflows) and open ' +
        'supplier invoices (outflows) on their deadlines. Reports overdue, undated and beyond-horizon amounts apart, and the ' +
        'lowest projected balance. Assumes invoices are paid on their deadline; recurring costs without an invoice (payroll, ' +
        'taxes, loans) are not included. Read-only.',
      inputSchema: forecastInput,
      outputSchema: forecastOutput,
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ weeks, overdue, as_of, max_pages, company_id }, ctx) => {
      try {
        const signal = ctx.mcpReq.signal;
        const accounts = await fetchAll<BankAccount>(client, banks, { limit: 100, company_id }, { signal, maxPages: max_pages });
        const opts = { signal, maxPages: max_pages, companyId: company_id };
        const receivables = await fetchOpenInvoices(client, customer, opts);
        const payables = await fetchOpenInvoices(client, supplier, opts);
        const asOf = as_of ? parseDate(as_of) : today();
        const complete = accounts.complete && receivables.complete && payables.complete;
        return structured(computeForecast(accounts.items, receivables.items, payables.items, asOf, weeks, overdue, complete));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
  return 1;
}
