import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult, okResult } from '../format.js';
import { executeOperation, MAX_PAGES } from './execute.js';

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

/** Simple weighted keyword search; the catalog is small enough not to need an index. */
export function searchOperations(ops: readonly CatalogEntry[], query: string, toolset?: string, limit = 15): CatalogEntry[] {
  const terms = tokenize(query);
  const scored = ops
    .filter((o) => !toolset || o.toolset === toolset)
    .map((o) => {
      const name = tokenize(`${o.name} ${o.path}`);
      const title = tokenize(`${o.title} ${o.toolset}`);
      const desc = tokenize(o.description);
      let score = 0;
      for (const t of terms) {
        const stem = t.replace(/s$/, '');
        const hit = (words: string[]): boolean => words.some((w) => w === t || w.replace(/s$/, '') === stem);
        if (hit(name)) score += 5;
        if (hit(title)) score += 3;
        if (hit(desc)) score += 1;
      }
      if (terms.length === 0) score = 1;
      return { o, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.o.name.localeCompare(b.o.name));
  return scored.slice(0, limit).map((x) => x.o);
}

/** Compiled argument validators, shared across server instances (HTTP builds one per request). */
const validators = new Map<string, ReturnType<typeof fromJsonSchema<Record<string, unknown>>>>();
function validatorFor(op: CatalogEntry): ReturnType<typeof fromJsonSchema<Record<string, unknown>>> {
  let v = validators.get(op.name);
  if (!v) {
    v = fromJsonSchema<Record<string, unknown>>(op.inputSchema);
    validators.set(op.name, v);
  }
  return v;
}

/**
 * Dynamic mode: three meta-tools instead of ~180, so the tool list costs a
 * couple of thousand tokens. The model searches, reads the schema it needs,
 * then calls. Only operations allowed by this instance's config are reachable.
 */
export function registerDynamicTools(
  server: McpServer,
  client: PennylaneClient,
  ops: readonly CatalogEntry[],
  opts: { readOnly: boolean; maxResultChars: number },
): number {
  const byName = new Map(ops.map((o) => [o.name, o]));
  const toolsets = [...new Set(ops.map((o) => o.toolset))].sort();

  server.registerTool(
    'pennylane_search_operations',
    {
      title: 'Search Pennylane operations',
      description:
        'Find Pennylane API operations by keywords (e.g. "unpaid customer invoices", "trial balance", "supplier"). ' +
        'Returns operation names to pass to pennylane_describe_operation and pennylane_call_operation. ' +
        `Toolsets: ${toolsets.join(', ')}.`,
      inputSchema: z.object({
        query: z.string().max(200).describe('Keywords, in English or French.'),
        toolset: z.enum(toolsets as [string, ...string[]]).optional().describe('Restrict to one toolset.'),
        limit: z.number().int().min(1).max(50).default(15),
      }),
      outputSchema: z.object({
        operations: z.array(
          z.object({ name: z.string(), endpoint: z.string(), title: z.string(), toolset: z.string(), read_only: z.boolean() }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, toolset, limit }) => {
      const operations = searchOperations(ops, query, toolset, limit).map((o) => ({
        name: o.name,
        endpoint: `${o.method} ${o.path}`,
        title: o.title,
        toolset: o.toolset,
        read_only: o.annotations.readOnlyHint,
      }));
      const structured = { operations };
      return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
    },
  );

  server.registerTool(
    'pennylane_describe_operation',
    {
      title: 'Describe a Pennylane operation',
      description:
        'Get the full description and JSON Schema of the arguments of one or more operations found with pennylane_search_operations. ' +
        'Read this before calling an operation: it documents filters, sort fields and required body fields.',
      inputSchema: z.object({ names: z.array(z.string()).min(1).max(5).describe('Operation names.') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ names }) => {
      const unknown = names.filter((n) => !byName.has(n));
      if (unknown.length) {
        return errorResult(new Error(`Unknown or disabled operation(s): ${unknown.join(', ')}. Use pennylane_search_operations.`));
      }
      const described = names.map((n) => {
        const o = byName.get(n)!;
        return {
          name: o.name,
          endpoint: `${o.method} ${o.path}`,
          title: o.title,
          description: o.description,
          annotations: o.annotations,
          paginated: o.paginated,
          arguments: o.inputSchema,
        };
      });
      return okResult(described, opts.maxResultChars);
    },
  );

  server.registerTool(
    'pennylane_call_operation',
    {
      title: 'Call a Pennylane operation',
      description:
        'Call a Pennylane API operation by name with arguments matching its schema (see pennylane_describe_operation). ' +
        'Path and query parameters are top-level keys; the JSON body goes under "body". ' +
        'For paginated list operations, set max_pages to follow next_cursor automatically.' +
        (opts.readOnly ? ' This server is read-only: only read operations are available.' : ''),
      inputSchema: z.object({
        name: z.string().describe('Operation name, e.g. pennylane_get_customer_invoices.'),
        arguments: z.record(z.string(), z.unknown()).default({}).describe('Operation arguments.'),
        max_pages: z.number().int().min(1).max(MAX_PAGES).optional().describe('Pages to fetch for paginated list operations.'),
      }),
      annotations: {
        readOnlyHint: opts.readOnly,
        destructiveHint: !opts.readOnly,
        idempotentHint: false,
        openWorldHint: !opts.readOnly,
      },
    },
    async ({ name, arguments: args, max_pages }, ctx) => {
      const op = byName.get(name);
      if (!op) {
        return errorResult(new Error(`Unknown or disabled operation "${name}". Use pennylane_search_operations.`));
      }
      const checked = await validatorFor(op)['~standard'].validate(args);
      if (checked.issues) {
        const issues = checked.issues.map((i) => i.message).join('; ');
        return errorResult(new Error(`Invalid arguments for ${name}: ${issues}. See pennylane_describe_operation.`));
      }
      try {
        const data = await executeOperation(client, op, checked.value, { signal: ctx.mcpReq.signal, maxPages: max_pages });
        return okResult(data, opts.maxResultChars);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return 3;
}
