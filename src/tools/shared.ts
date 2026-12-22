import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { executeOperation, MAX_PAGES } from './execute.js';

/** A customer or supplier invoice, as far as the reports need it. */
export interface OpenItem {
  status?: string;
  archived_at?: string | null;
  id: number;
  invoice_number?: string | null;
  label?: string | null;
  date?: string | null;
  deadline?: string | null;
  currency?: string;
  paid?: boolean;
  draft?: boolean;
  remaining_amount_with_tax?: string | null;
  customer?: { id: number } | null;
  supplier?: { id: number } | null;
}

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

export function isOpen(inv: OpenItem): boolean {
  if (inv.paid || inv.draft || inv.archived_at) return false;
  if (inv.status && (NOT_RECEIVABLE.has(inv.status) || inv.status.startsWith('estimate'))) return false;
  return true;
}

/** Amounts are decimal strings; sum in cents to avoid float drift. */
export function cents(v: string | number | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function fmt(c: number): string {
  return (c / 100).toFixed(2);
}

const DAY = 86_400_000;

export function parseDate(d: string): Date {
  return new Date(`${d}T00:00:00Z`);
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY);
}

export function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY);
}

/** Same calendar day one year earlier; 29 February becomes 28 February. */
export function previousYear(d: string): string {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

/** Today in UTC, at midnight. */
export function today(): Date {
  return parseDate(isoDate(new Date()));
}

export const companyIdInput = z.string().regex(/^[0-9]+$/).optional().describe('X-Company-Id for firm tokens.');

export const maxPagesInput = (def: number) =>
  z.number().int().min(1).max(MAX_PAGES).default(def).describe('Pages of 100 items to scan per list.');

export interface Fetched<T> {
  items: T[];
  /** False when the scan stopped at max_pages with more items left. */
  complete: boolean;
}

/** Walks a paginated list operation and returns every item it reached. */
export async function fetchAll<T>(
  client: PennylaneClient,
  op: CatalogEntry,
  args: Record<string, unknown>,
  opts: { signal?: AbortSignal; maxPages: number },
): Promise<Fetched<T>> {
  const page = (await executeOperation(client, op, args, opts)) as { items?: T[]; has_more?: boolean };
  return { items: page.items ?? [], complete: !page.has_more };
}

/**
 * Open invoices, oldest first: if the scan stops at max_pages, what is missed
 * is recent, not the long overdue.
 */
export async function fetchOpenInvoices(
  client: PennylaneClient,
  op: CatalogEntry,
  opts: { signal?: AbortSignal; maxPages: number; companyId?: string; dateFrom?: string; includeImported?: boolean },
): Promise<Fetched<OpenItem> & { scanned: number }> {
  const args: Record<string, unknown> = { limit: 100, sort: 'id', company_id: opts.companyId };
  // Pennylane leaves out invoices created from imported entries unless asked, which would understate balances.
  if (op.queryParams.includes('include_invoices_created_from_ledger_entries')) {
    args.include_invoices_created_from_ledger_entries = opts.includeImported ?? true;
  }
  if (opts.dateFrom) args.filter = JSON.stringify([{ field: 'date', operator: 'gteq', value: opts.dateFrom }]);
  const res = await fetchAll<OpenItem>(client, op, args, opts);
  return {
    items: res.items.filter((i) => isOpen(i) && cents(i.remaining_amount_with_tax) !== 0),
    complete: res.complete,
    scanned: res.items.length,
  };
}

/** Text content plus structured content, for tools with an outputSchema. */
export function structured<T extends Record<string, unknown>>(result: T) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
}
