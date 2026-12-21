import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';

export const MAX_PAGES = 20;

export interface ExecuteOptions {
  signal?: AbortSignal;
  /** Follow `next_cursor` up to this many pages and concatenate `items`. */
  maxPages?: number;
}

/** Calls one catalog operation with already-validated arguments. */
export async function executeOperation(
  client: PennylaneClient,
  op: CatalogEntry,
  args: Record<string, unknown>,
  opts: ExecuteOptions = {},
): Promise<unknown> {
  const pathParams: Record<string, unknown> = {};
  for (const name of op.pathParams) pathParams[name] = args[name];
  const query: Record<string, unknown> = {};
  for (const name of op.queryParams) query[name] = args[name];
  const companyId = op.companyHeader && typeof args.company_id === 'string' ? args.company_id : undefined;

  const call = async (cursor?: unknown): Promise<unknown> => {
    const res = await client.request({
      method: op.method,
      path: op.path,
      pathParams,
      query: cursor === undefined ? query : { ...query, cursor },
      body: op.hasBody ? args.body : undefined,
      companyId,
      signal: opts.signal,
    });
    return res.data;
  };

  const maxPages = Math.min(Math.max(opts.maxPages ?? 1, 1), MAX_PAGES);
  const first = await call();
  if (!op.paginated || maxPages === 1) return first;

  const page = first as { items?: unknown[]; has_more?: boolean; next_cursor?: string | null };
  if (!Array.isArray(page?.items)) return first;
  const items = [...page.items];
  let { has_more: hasMore, next_cursor: next } = page;
  let pages = 1;
  while (hasMore && next && pages < maxPages) {
    const p = (await call(next)) as typeof page;
    items.push(...(p.items ?? []));
    hasMore = p.has_more;
    next = p.next_cursor;
    pages++;
  }
  return { ...page, items, has_more: hasMore, next_cursor: next, pages_fetched: pages };
}
