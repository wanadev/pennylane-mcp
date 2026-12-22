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

export interface Transaction {
  id: number;
  label?: string | null;
  date?: string | null;
  amount?: string | null;
  currency?: string | null;
  currency_amount?: string | null;
  attachment_required?: boolean | null;
  archived_at?: string | null;
  customer?: { id: number } | null;
  supplier?: { id: number } | null;
}

type Side = 'customer' | 'supplier';

export interface Candidate {
  side: Side;
  invoice: OpenItem;
  score: number;
  reasons: string[];
}

function normalise(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function compact(s: string): string {
  return s.replace(/[^a-z0-9]/g, '');
}

function words(s: string): Set<string> {
  return new Set(s.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !/^\d+$/.test(w)));
}

/**
 * Scores how likely a bank transaction settles an invoice, out of 100.
 * Amount, invoice number in the label and a known counterparty weigh most;
 * label words and dates only break ties.
 */
export function scoreMatch(tx: Transaction, inv: OpenItem, side: Side, tolerancePct: number): Candidate | null {
  const reasons: string[] = [];
  let score = 0;

  // Compare in the transaction's own currency when it is the invoice's, in euros otherwise.
  const sameCurrency = !inv.currency || !tx.currency || tx.currency === inv.currency;
  const paid = Math.abs(cents(sameCurrency ? (tx.currency_amount ?? tx.amount) : tx.amount));
  const due = Math.abs(cents(inv.remaining_amount_with_tax));
  if (due > 0 && paid === due) {
    score += 50;
    reasons.push('exact amount');
  } else if (due > 0 && Math.abs(paid - due) <= Math.round((due * tolerancePct) / 100)) {
    score += 30;
    reasons.push(`amount within ${tolerancePct}%`);
  } else if (due > 0 && paid < due && paid > 0) {
    // Possible partial payment: only worth showing with other evidence.
    score += 5;
    reasons.push('partial amount');
  }

  const label = normalise(tx.label);
  const number = compact(normalise(inv.invoice_number));
  if (number.length >= 3 && compact(label).includes(number)) {
    score += 30;
    reasons.push('invoice number in label');
  }

  const counterparty = side === 'customer' ? inv.customer?.id : inv.supplier?.id;
  const txCounterparty = side === 'customer' ? tx.customer?.id : tx.supplier?.id;
  if (counterparty !== undefined && counterparty === txCounterparty) {
    score += 25;
    reasons.push(`same ${side}`);
  }

  const invWords = words(normalise(inv.label));
  const shared = [...words(label)].filter((w) => invWords.has(w));
  if (shared.length) {
    score += Math.min(10, shared.length * 5);
    reasons.push(`label words: ${shared.slice(0, 3).join(', ')}`);
  }

  if (tx.date && inv.date) {
    const txDate = parseDate(tx.date);
    if (daysBetween(parseDate(inv.date), txDate) < -7) {
      // Paid well before the invoice was issued: unlikely, but deposits exist.
      score -= 15;
      reasons.push('transaction before invoice date');
    } else if (inv.deadline && Math.abs(daysBetween(parseDate(inv.deadline), txDate)) <= 15) {
      score += 5;
      reasons.push('near deadline');
    }
  }

  return score > 0 ? { side, invoice: inv, score: Math.min(score, 100), reasons } : null;
}

const suggestionShape = z.object({
  transaction: z.object({
    id: z.number().int(),
    date: z.string().nullable(),
    amount: z.string(),
    currency: z.string().nullable(),
    label: z.string().nullable(),
  }),
  candidates: z.array(
    z.object({
      invoice_type: z.enum(['customer_invoice', 'supplier_invoice']),
      invoice_id: z.number().int(),
      invoice_number: z.string().nullable(),
      remaining: z.string(),
      currency: z.string().nullable(),
      date: z.string().nullable(),
      deadline: z.string().nullable(),
      score: z.number().int(),
      confidence: z.enum(['high', 'medium', 'low']),
      reasons: z.array(z.string()),
      apply: z
        .object({ operation: z.string(), arguments: z.record(z.string(), z.unknown()) })
        .describe('Arguments for pennylane_call_operation (or the tool of that name in full mode) to record the match. Needs writes enabled.'),
    }),
  ),
});

const matchOutput = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  transactions_scanned: z.number().int(),
  transactions_to_match: z.number().int(),
  open_customer_invoices: z.number().int(),
  open_supplier_invoices: z.number().int(),
  complete: z.boolean().describe('False when a list was cut at max_pages.'),
  writes_enabled: z.boolean(),
  suggestions: z.array(suggestionShape),
  unmatched_transaction_ids: z.array(z.number().int()).describe('Transactions to match with no candidate above min_score.'),
});
type MatchOutput = z.infer<typeof matchOutput>;

function confidence(score: number): 'high' | 'medium' | 'low' {
  return score >= 75 ? 'high' : score >= 55 ? 'medium' : 'low';
}

export const MATCH_OPERATIONS: Record<Side, { name: string; idParam: string }> = {
  customer: { name: 'pennylane_post_customer_invoice_matched_transactions', idParam: 'customer_invoice_id' },
  supplier: { name: 'pennylane_post_supplier_invoice_matched_transactions', idParam: 'supplier_invoice_id' },
};

export function suggestMatches(
  transactions: Transaction[],
  receivables: OpenItem[],
  payables: OpenItem[],
  opts: { tolerancePct: number; minScore: number; perTransaction: number; onlyUnjustified: boolean },
): Pick<MatchOutput, 'suggestions' | 'unmatched_transaction_ids' | 'transactions_to_match'> {
  const suggestions: MatchOutput['suggestions'] = [];
  const unmatched: number[] = [];
  let toMatch = 0;

  for (const tx of transactions) {
    if (tx.archived_at) continue;
    if (opts.onlyUnjustified && tx.attachment_required === false) continue;
    const amount = cents(tx.amount);
    if (amount === 0) continue;
    toMatch++;
    // Money in settles customer invoices, money out settles supplier invoices.
    const side: Side = amount > 0 ? 'customer' : 'supplier';
    const pool = side === 'customer' ? receivables : payables;
    const candidates = pool
      .filter((inv) => cents(inv.remaining_amount_with_tax) > 0)
      .map((inv) => scoreMatch(tx, inv, side, opts.tolerancePct))
      .filter((c): c is Candidate => c !== null && c.score >= opts.minScore)
      .sort((a, b) => b.score - a.score || (a.invoice.deadline ?? '').localeCompare(b.invoice.deadline ?? ''))
      .slice(0, opts.perTransaction);

    if (!candidates.length) {
      unmatched.push(tx.id);
      continue;
    }
    suggestions.push({
      transaction: {
        id: tx.id,
        date: tx.date ?? null,
        amount: fmt(cents(tx.currency_amount ?? tx.amount)),
        currency: tx.currency ?? null,
        label: tx.label ?? null,
      },
      candidates: candidates.map((c) => {
        const op = MATCH_OPERATIONS[c.side];
        return {
          invoice_type: c.side === 'customer' ? ('customer_invoice' as const) : ('supplier_invoice' as const),
          invoice_id: c.invoice.id,
          invoice_number: c.invoice.invoice_number ?? null,
          remaining: fmt(cents(c.invoice.remaining_amount_with_tax)),
          currency: c.invoice.currency ?? null,
          date: c.invoice.date ?? null,
          deadline: c.invoice.deadline ?? null,
          score: c.score,
          confidence: confidence(c.score),
          reasons: c.reasons,
          apply: { operation: op.name, arguments: { [op.idParam]: c.invoice.id, body: { transaction_id: tx.id } } },
        };
      }),
    });
  }
  suggestions.sort((a, b) => (b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0));
  return { suggestions, unmatched_transaction_ids: unmatched, transactions_to_match: toMatch };
}

const matchInput = z.object({
  date_from: z.iso.date().optional().describe('First transaction date to look at (default: 60 days ago).'),
  date_to: z.iso.date().optional().describe('Last transaction date (default: today).'),
  bank_account_id: z.number().int().optional().describe('Restrict to one bank account.'),
  invoices_since: z
    .iso.date()
    .optional()
    .describe('Only consider invoices issued on or after this date (default: one year before date_from).'),
  amount_tolerance_pct: z.number().min(0).max(20).default(0).describe('Accept amounts this far from the remaining due (bank fees, rounding).'),
  min_score: z.number().int().min(1).max(100).default(40).describe('Hide candidates below this score (0-100).'),
  candidates_per_transaction: z.number().int().min(1).max(5).default(3),
  only_unjustified: z
    .boolean()
    .default(true)
    .describe('Skip transactions Pennylane does not flag as needing a receipt or invoice (attachment_required false).'),
  max_pages: maxPagesInput(5),
  company_id: companyIdInput,
});

export function registerReconcileTool(
  server: McpServer,
  client: PennylaneClient,
  ops: ReadonlyMap<string, CatalogEntry>,
  readOnly: boolean,
): number {
  const txOp = ops.get('pennylane_get_transactions');
  const customer = ops.get('pennylane_get_customer_invoices');
  const supplier = ops.get('pennylane_get_supplier_invoices');
  if (!txOp || !customer || !supplier) return 0;

  server.registerTool(
    'pennylane_suggest_matches',
    {
      title: 'Suggest bank reconciliation matches',
      description:
        'Proposes which open invoice each bank transaction settles: incoming money against customer invoices, outgoing ' +
        'against supplier invoices. Scores amount, invoice number in the bank label, counterparty, label words and dates, ' +
        'and returns the operation and arguments that would record each match. Read-only: it never matches anything itself. ' +
        'Show the suggestions to the user and record a match only after they confirm it.',
      inputSchema: matchInput,
      outputSchema: matchOutput,
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async (args, ctx) => {
      try {
        const signal = ctx.mcpReq.signal;
        const to = args.date_to ?? isoDate(today());
        const from = args.date_from ?? isoDate(addDays(parseDate(to), -60));
        if (to < from) throw new Error('date_to is before date_from.');
        const filter: Record<string, unknown>[] = [
          { field: 'date', operator: 'gteq', value: from },
          { field: 'date', operator: 'lteq', value: to },
        ];
        if (args.bank_account_id !== undefined) filter.push({ field: 'bank_account_id', operator: 'eq', value: args.bank_account_id });
        const txs = await fetchAll<Transaction>(
          client,
          txOp,
          { limit: 100, filter: JSON.stringify(filter), company_id: args.company_id },
          { signal, maxPages: args.max_pages },
        );
        const invOpts = {
          signal,
          maxPages: args.max_pages,
          companyId: args.company_id,
          dateFrom: args.invoices_since ?? isoDate(addDays(parseDate(from), -365)),
        };
        const receivables = await fetchOpenInvoices(client, customer, invOpts);
        const payables = await fetchOpenInvoices(client, supplier, invOpts);
        const found = suggestMatches(txs.items, receivables.items, payables.items, {
          tolerancePct: args.amount_tolerance_pct,
          minScore: args.min_score,
          perTransaction: args.candidates_per_transaction,
          onlyUnjustified: args.only_unjustified,
        });
        return structured({
          period: { from, to },
          transactions_scanned: txs.items.length,
          open_customer_invoices: receivables.items.length,
          open_supplier_invoices: payables.items.length,
          complete: txs.complete && receivables.complete && payables.complete,
          writes_enabled: !readOnly && ops.has(MATCH_OPERATIONS.customer.name),
          ...found,
        } satisfies MatchOutput);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
  return 1;
}
