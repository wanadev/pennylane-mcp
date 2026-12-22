import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult } from '../format.js';
import { cents, companyIdInput, fetchAll, fmt, previousYear, structured } from './shared.js';

export interface TrialBalanceLine {
  number: string;
  label?: string;
  debits?: string | null;
  credits?: string | null;
}

/** Account prefixes of the French chart of accounts (PCG) behind each line. */
const OPERATING_INCOME = ['70', '71', '72', '73', '74', '75', '781', '791'];
const OPERATING_EXPENSES = ['60', '61', '62', '63', '64', '65', '681'];
const FINANCIAL_INCOME = ['76', '786', '796'];
const FINANCIAL_EXPENSES = ['66', '686'];
const EXCEPTIONAL_INCOME = ['77', '787', '797'];
const EXCEPTIONAL_EXPENSES = ['67', '687'];
const INCOME_TAX = ['69'];

const GROUP_LABELS: Record<string, string> = {
  '60': 'Purchases',
  '61': 'External services',
  '62': 'Other external services',
  '63': 'Taxes and duties',
  '64': 'Payroll',
  '65': 'Other operating expenses',
  '66': 'Financial expenses',
  '67': 'Exceptional expenses',
  '68': 'Depreciation and provisions',
  '69': 'Income tax and profit sharing',
  '70': 'Sales',
  '71': 'Change in inventory of products',
  '72': 'Own work capitalised',
  '73': 'Net income from long-term operations',
  '74': 'Operating grants',
  '75': 'Other operating income',
  '76': 'Financial income',
  '77': 'Exceptional income',
  '78': 'Reversals of depreciation and provisions',
  '79': 'Expense transfers',
};

interface Totals {
  revenue: number;
  operating_income: number;
  operating_expenses: number;
  operating_result: number;
  financial_result: number;
  exceptional_result: number;
  income_tax: number;
  net_result: number;
  total_income: number;
  total_expenses: number;
  payroll: number;
  external_charges: number;
  vat_collected: number;
  vat_deductible: number;
  groups: Map<string, number>;
  accounts: number;
}

function matches(account: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => account.startsWith(p));
}

/**
 * Income statement and VAT figures from a period trial balance. Income is
 * credit minus debit, expenses debit minus credit, in cents.
 */
export function summarise(lines: TrialBalanceLine[]): Totals {
  let opInc = 0;
  let opExp = 0;
  let finInc = 0;
  let finExp = 0;
  let excInc = 0;
  let excExp = 0;
  let tax = 0;
  let revenue = 0;
  let income = 0;
  let expenses = 0;
  let payroll = 0;
  let external = 0;
  let vatCollected = 0;
  let vatDeductible = 0;
  const groups = new Map<string, number>();
  let accounts = 0;

  for (const line of lines) {
    const n = String(line.number ?? '').replace(/\s+/g, '');
    const debit = cents(line.debits);
    const credit = cents(line.credits);
    // VAT: gross movements of the period. Settlement entries move 4456/4457 the other way, so net balances would cancel out.
    if (n.startsWith('4457')) vatCollected += credit;
    if (n.startsWith('4456')) vatDeductible += debit;
    if (!n.startsWith('6') && !n.startsWith('7')) continue;
    accounts++;
    const isIncome = n.startsWith('7');
    const amount = isIncome ? credit - debit : debit - credit;
    const group = n.slice(0, 2);
    groups.set(group, (groups.get(group) ?? 0) + amount);
    if (isIncome) income += amount;
    else expenses += amount;
    if (n.startsWith('70')) revenue += amount;
    if (n.startsWith('64')) payroll += amount;
    if (n.startsWith('61') || n.startsWith('62')) external += amount;
    if (matches(n, OPERATING_INCOME)) opInc += amount;
    else if (matches(n, OPERATING_EXPENSES)) opExp += amount;
    else if (matches(n, FINANCIAL_INCOME)) finInc += amount;
    else if (matches(n, FINANCIAL_EXPENSES)) finExp += amount;
    else if (matches(n, EXCEPTIONAL_INCOME)) excInc += amount;
    else if (matches(n, EXCEPTIONAL_EXPENSES)) excExp += amount;
    else if (matches(n, INCOME_TAX)) tax += amount;
  }

  const operating = opInc - opExp;
  const financial = finInc - finExp;
  const exceptional = excInc - excExp;
  return {
    revenue,
    operating_income: opInc,
    operating_expenses: opExp,
    operating_result: operating,
    financial_result: financial,
    exceptional_result: exceptional,
    income_tax: tax,
    net_result: income - expenses,
    total_income: income,
    total_expenses: expenses,
    payroll,
    external_charges: external,
    vat_collected: vatCollected,
    vat_deductible: vatDeductible,
    groups,
    accounts,
  };
}

const FIGURES = [
  'revenue',
  'operating_income',
  'operating_expenses',
  'operating_result',
  'financial_result',
  'exceptional_result',
  'income_tax',
  'net_result',
  'total_income',
  'total_expenses',
  'payroll',
  'external_charges',
  'vat_collected',
  'vat_deductible',
] as const;
type Figure = (typeof FIGURES)[number];

const figuresShape = z.object(Object.fromEntries(FIGURES.map((f) => [f, z.string()])) as Record<Figure, z.ZodString>);

const summaryOutput = z.object({
  period: z.object({ start: z.string(), end: z.string() }),
  previous_period: z.object({ start: z.string(), end: z.string() }).nullable(),
  complete: z.boolean().describe('False when the trial balance had more lines than were fetched.'),
  accounts_used: z.number().int().describe('Class 6 and 7 accounts found. 0 usually means the period has no entries yet.'),
  figures: figuresShape,
  previous: figuresShape.nullable(),
  change_pct: z.record(z.string(), z.number().nullable()).nullable().describe('Change versus the previous period, in percent; null when the previous value is 0.'),
  vat_net: z.string().describe('vat_collected − vat_deductible: positive means VAT due for the period, before credits carried over.'),
  by_group: z.array(
    z.object({ group: z.string(), label: z.string(), amount: z.string(), previous: z.string().nullable() }),
  ),
});
type SummaryOutput = z.infer<typeof summaryOutput>;

function figures(t: Totals): Record<Figure, string> {
  return Object.fromEntries(FIGURES.map((f) => [f, fmt(t[f])])) as Record<Figure, string>;
}

export function buildSummary(
  period: { start: string; end: string },
  current: Totals,
  previousPeriod: { start: string; end: string } | null,
  previous: Totals | null,
  complete: boolean,
): SummaryOutput {
  const groups = [...new Set([...current.groups.keys(), ...(previous?.groups.keys() ?? [])])].sort();
  return {
    period,
    previous_period: previousPeriod,
    complete,
    accounts_used: current.accounts,
    figures: figures(current),
    previous: previous ? figures(previous) : null,
    change_pct: previous
      ? Object.fromEntries(
          FIGURES.map((f) => {
            const before = previous[f];
            return [f, before === 0 ? null : Math.round(((current[f] - before) / Math.abs(before)) * 1000) / 10];
          }),
        )
      : null,
    vat_net: fmt(current.vat_collected - current.vat_deductible),
    by_group: groups.map((g) => ({
      group: g,
      label: GROUP_LABELS[g] ?? `Accounts ${g}`,
      amount: fmt(current.groups.get(g) ?? 0),
      previous: previous ? fmt(previous.groups.get(g) ?? 0) : null,
    })),
  };
}

const summaryInput = z.object({
  period_start: z.iso.date().describe('First day of the period (YYYY-MM-DD), inside one fiscal year.'),
  period_end: z.iso.date().describe('Last day of the period (YYYY-MM-DD).'),
  compare_previous_year: z.boolean().default(true).describe('Also compute the same period one year earlier.'),
  company_id: companyIdInput,
});

/** Lines per page and pages per trial balance: 20k accounts is far beyond a normal chart. */
const TB_LIMIT = 1000;
const TB_PAGES = 20;

export function registerFinancialSummaryTool(
  server: McpServer,
  client: PennylaneClient,
  ops: ReadonlyMap<string, CatalogEntry>,
): number {
  const op = ops.get('pennylane_get_trial_balance');
  if (!op) return 0;

  server.registerTool(
    'pennylane_financial_summary',
    {
      title: 'Financial summary',
      description:
        'Income statement summary for a period from the trial balance (French chart of accounts): revenue, operating, ' +
        'financial and exceptional results, income tax, net result, payroll, external charges, VAT collected and deductible, ' +
        'amounts per account group (60-79), and the change versus the same period one year earlier. Figures follow the ' +
        "entries booked in Pennylane: they are only as complete as the bookkeeping. Read-only.",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ period_start, period_end, compare_previous_year, company_id }, ctx) => {
      try {
        if (period_end < period_start) throw new Error('period_end is before period_start.');
        const load = (start: string, end: string) =>
          fetchAll<TrialBalanceLine>(
            client,
            op,
            { period_start: start, period_end: end, is_auxiliary: false, limit: TB_LIMIT, company_id },
            { signal: ctx.mcpReq.signal, maxPages: TB_PAGES },
          );
        const period = { start: period_start, end: period_end };
        const current = await load(period_start, period_end);
        let previousPeriod: { start: string; end: string } | null = null;
        let previous: Awaited<ReturnType<typeof load>> | null = null;
        if (compare_previous_year) {
          previousPeriod = { start: previousYear(period_start), end: previousYear(period_end) };
          previous = await load(previousPeriod.start, previousPeriod.end);
        }
        const result = buildSummary(
          period,
          summarise(current.items),
          previousPeriod,
          previous ? summarise(previous.items) : null,
          current.complete && (previous?.complete ?? true),
        );
        return structured(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
  return 1;
}
