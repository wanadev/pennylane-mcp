import { OPERATIONS } from './generated/catalog.js';

export type JsonSchema = Record<string, unknown>;

/** One Pennylane API operation, as generated from the OpenAPI spec. */
export interface CatalogEntry {
  /** Tool name, e.g. `pennylane_get_customer_invoices`. */
  name: string;
  operationId: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path template under /api/external/v2, e.g. `/customers/{id}`. */
  path: string;
  /** Snake-cased OpenAPI tag, e.g. `customer_invoices`. */
  toolset: string;
  title: string;
  description: string;
  pathParams: string[];
  queryParams: string[];
  hasBody: boolean;
  /** Whether the operation accepts the X-Company-Id header (firm tokens). */
  companyHeader: boolean;
  /** GET with cursor-based pagination. */
  paginated: boolean;
  /** JSON Schema (draft 2020-12) of the tool arguments. */
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

/**
 * Toolsets left out unless named explicitly. Webhook subscriptions can push
 * company data to any URL, which makes them an exfiltration channel for a
 * prompt-injected model.
 */
export const OPT_IN_TOOLSETS: ReadonlySet<string> = new Set(['webhooks']);

export function allToolsets(ops: readonly CatalogEntry[] = OPERATIONS): string[] {
  return [...new Set(ops.map((o) => o.toolset))].sort();
}

export interface CatalogFilter {
  /** Toolset names, or undefined for the default set (all but opt-in ones). */
  toolsets?: readonly string[];
  readOnly: boolean;
}

/** Operations exposed by this server instance, after toolset and read-only filtering. */
export function selectOperations(filter: CatalogFilter, ops: readonly CatalogEntry[] = OPERATIONS): CatalogEntry[] {
  const known = new Set(allToolsets(ops));
  let wanted: Set<string>;
  if (!filter.toolsets || filter.toolsets.length === 0) {
    wanted = new Set([...known].filter((t) => !OPT_IN_TOOLSETS.has(t)));
  } else if (filter.toolsets.includes('all')) {
    wanted = known;
  } else {
    const unknown = filter.toolsets.filter((t) => !known.has(t));
    if (unknown.length) {
      throw new Error(`Unknown toolset(s): ${unknown.join(', ')}. Available: ${[...known].join(', ')}`);
    }
    wanted = new Set(filter.toolsets);
  }
  return ops.filter((o) => wanted.has(o.toolset) && (!filter.readOnly || o.annotations.readOnlyHint));
}

export { OPERATIONS };
