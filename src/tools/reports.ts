import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult } from '../format.js';
import { executeOperation, MAX_PAGES } from './execute.js';

const BUCKETS = ['not_due', 'overdue_1_30', 'overdue_31_60', 'overdue_61_90', 'overdue_over_90', 'no_deadline'] as const;
type Bucket = (typeof BUCKETS)[number];

/** Customer invoice statuses that are not money owed (or not yet issued). */
const NOT_RECEIVABLE = new Set([
  'archived',
  'cancelled',
  'draft',
  'proforma',
  'shipping_order',
  'purchasing_order',
  'paid',
]);

function isOpen(inv: OpenItem): boolean {
  if (inv.paid || inv.draft || inv.archived_at) return false;
  if (inv.status && (NOT_RECEIVABLE.has(inv.status) || inv.status.startsWith('estimate'))) return false;
  return true;
}

interface OpenItem {
  status?: string;
  archived_at?: string | null;
  id: number;
  invoice_number?: string | null;
  date?: string | null;
  deadline?: string | null;
  currency?: string;
  paid?: boolean;
  draft?: boolean;
  remaining_amount_with_tax?: string | null;
  customer?: { id: number } | null;
  supplier?: { id: number } | null;
}

/** Amounts are decimal strings; sum in cents to avoid float drift. */
function cents(v: string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function bucketFor(deadline: string | null | undefined, asOf: Date): Bucket {
  if (!deadline) return 'no_deadline';
  const days = Math.floor((asOf.getTime() - Date.parse(`${deadline}T00:00:00Z`)) / 86_400_000);
  if (days <= 0) return 'not_due';
  if (days <= 30) return 'overdue_1_30';
  if (days <= 60) return 'overdue_31_60';
  if (days <= 90) return 'overdue_61_90';
  return 'overdue_over_90';
}

const bucketShape = Object.fromEntries(BUCKETS.map((b) => [b, z.string()])) as Record<Bucket, z.ZodString>;
const agingOutput = z.object({
  as_of: z.string(),
  invoices_scanned: z.number().int(),
  open_invoices: z.number().int(),
  complete: z.boolean().describe('False when more invoices exist than max_pages allowed to scan (oldest are scanned first): raise max_pages or set date_from.'),
  totals_by_currency: z.record(z.string(), z.object({ total: z.string(), ...bucketShape })),
  by_counterparty: z.array(
    z.object({
      counterparty_id: z.number().int(),
      currency: z.string(),
      total: z.string(),
      oldest_deadline: z.string().nullable(),
      ...bucketShape,
    }),
  ),
});
type AgingOutput = z.infer<typeof agingOutput>;

function emptyBuckets(): Record<Bucket, number> {
  return Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
}

function fmt(c: number): string {
  return (c / 100).toFixed(2);
}

export function computeAging(items: OpenItem[], side: 'customer' | 'supplier', asOf: Date, complete: boolean, top: number): AgingOutput {
  const totals = new Map<string, Record<Bucket, number>>();
  const parties = new Map<string, { id: number; currency: string; buckets: Record<Bucket, number>; oldest: string | null }>();
  let open = 0;

  for (const inv of items) {
    if (!isOpen(inv)) continue;
    const amount = cents(inv.remaining_amount_with_tax);
    if (amount === 0) continue;
    open++;
    const currency = inv.currency ?? 'EUR';
    const bucket = bucketFor(inv.deadline, asOf);
    const t = totals.get(currency) ?? emptyBuckets();
    t[bucket] += amount;
    totals.set(currency, t);

    const partyId = (side === 'customer' ? inv.customer?.id : inv.supplier?.id) ?? 0;
    const key = `${partyId}:${currency}`;
    const p = parties.get(key) ?? { id: partyId, currency, buckets: emptyBuckets(), oldest: null };
    p.buckets[bucket] += amount;
    if (inv.deadline && (!p.oldest || inv.deadline < p.oldest)) p.oldest = inv.deadline;
    parties.set(key, p);
  }

  const sum = (b: Record<Bucket, number>): number => BUCKETS.reduce((s, k) => s + b[k], 0);
  const fmtBuckets = (b: Record<Bucket, number>) => Object.fromEntries(BUCKETS.map((k) => [k, fmt(b[k])])) as Record<Bucket, string>;

  return {
    as_of: asOf.toISOString().slice(0, 10),
    invoices_scanned: items.length,
    open_invoices: open,
    complete,
    totals_by_currency: Object.fromEntries([...totals].map(([cur, b]) => [cur, { total: fmt(sum(b)), ...fmtBuckets(b) }])),
    by_counterparty: [...parties.values()]
      .sort((a, b) => sum(b.buckets) - sum(a.buckets))
      .slice(0, top)
      .map((p) => ({ counterparty_id: p.id, currency: p.currency, total: fmt(sum(p.buckets)), oldest_deadline: p.oldest, ...fmtBuckets(p.buckets) })),
  };
}

const agingInput = z.object({
  date_from: z.iso.date().optional().describe('Only scan invoices issued on or after this date (YYYY-MM-DD). Speeds up large ledgers.'),
  as_of: z.iso.date().optional().describe('Reference date for ageing (default: today).'),
  max_pages: z.number().int().min(1).max(MAX_PAGES).default(10).describe('Pages of 100 invoices to scan.'),
  top: z.number().int().min(1).max(200).default(25).describe('Counterparties to list, largest balance first.'),
  company_id: z.string().regex(/^[0-9]+$/).optional().describe('X-Company-Id for firm tokens.'),
  include_imported: z
    .boolean()
    .default(true)
    .describe('Include invoices created from imported accounting entries (FEC, imports, migrations). Customer side only.'),
});

/** Hand-written, read-only reports built on top of the raw operations. */
export function registerReportTools(server: McpServer, client: PennylaneClient, ops: readonly CatalogEntry[]): number {
  const byName = new Map(ops.map((o) => [o.name, o]));
  let count = 0;

  const reports = [
    { side: 'customer' as const, op: 'pennylane_get_customer_invoices', tool: 'pennylane_aged_receivables', label: 'receivables (customer invoices)' },
    { side: 'supplier' as const, op: 'pennylane_get_supplier_invoices', tool: 'pennylane_aged_payables', label: 'payables (supplier invoices)' },
  ];

  for (const r of reports) {
    const op = byName.get(r.op);
    if (!op) continue;
    server.registerTool(
      r.tool,
      {
        title: `Aged ${r.label.split(' ')[0]}`,
        description:
          `Aged balance of open ${r.label}: unpaid remaining amounts grouped by days past deadline ` +
          '(not due, 1-30, 31-60, 61-90, >90) per currency and per counterparty id. Read-only.',
        inputSchema: agingInput,
        outputSchema: agingOutput,
        annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
      },
      async ({ date_from, as_of, max_pages, top, company_id, include_imported }, ctx) => {
        try {
          // Oldest first: if the scan stops at max_pages, what is missed is recent (not yet due), not the long overdue.
          const args: Record<string, unknown> = { limit: 100, sort: 'id', company_id };
          // Pennylane leaves out invoices created from imported entries unless asked, which would understate balances.
          if (op.queryParams.includes('include_invoices_created_from_ledger_entries')) {
            args.include_invoices_created_from_ledger_entries = include_imported;
          }
          if (date_from) args.filter = JSON.stringify([{ field: 'date', operator: 'gteq', value: date_from }]);
          const page = (await executeOperation(client, op, args, { signal: ctx.mcpReq.signal, maxPages: max_pages })) as {
            items: OpenItem[];
            has_more?: boolean;
          };
          const asOf = as_of ? new Date(`${as_of}T00:00:00Z`) : new Date();
          const result = computeAging(page.items ?? [], r.side, asOf, !page.has_more, top);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
    count++;
  }
  return count;
}
