import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult } from '../format.js';
import { MAX_PAGES } from './execute.js';
import { cents, companyIdInput, fetchOpenInvoices, fmt, isOpen, type OpenItem, structured } from './shared.js';

const BUCKETS = ['not_due', 'overdue_1_30', 'overdue_31_60', 'overdue_61_90', 'overdue_over_90', 'no_deadline'] as const;
type Bucket = (typeof BUCKETS)[number];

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
  company_id: companyIdInput,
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
          const res = await fetchOpenInvoices(client, op, {
            signal: ctx.mcpReq.signal,
            maxPages: max_pages,
            companyId: company_id,
            dateFrom: date_from,
            includeImported: include_imported,
          });
          const asOf = as_of ? new Date(`${as_of}T00:00:00Z`) : new Date();
          const result = computeAging(res.items, r.side, asOf, res.complete, top);
          return structured({ ...result, invoices_scanned: res.scanned });
        } catch (err) {
          return errorResult(err);
        }
      },
    );
    count++;
  }
  return count;
}
