#!/usr/bin/env node
/**
 * Reads openapi/accounting.json and emits src/generated/catalog.ts: one
 * entry per Pennylane operation, with a JSON Schema (draft 2020-12) input
 * schema, its toolset and MCP tool annotations derived from the HTTP method.
 *
 * The server turns the catalog into tools at runtime (full mode) or serves it
 * through search/describe/call meta-tools (dynamic mode).
 *
 * Run with: npm run generate
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { CatalogEntry } from '../src/catalog.js';

type JsonSchema = Record<string, unknown>;

interface OpenApiDoc {
  info?: { version?: string };
  paths: Record<string, PathItem>;
}
type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
type PathItem = Partial<Record<HttpMethod, Operation>> & { parameters?: Parameter[] };
interface Operation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Parameter[];
  requestBody?: { required?: boolean; content?: Record<string, { schema?: JsonSchema }> };
  tags?: string[];
  deprecated?: boolean;
}
interface Parameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  description?: string;
  required?: boolean;
  schema?: JsonSchema;
}

const HTTP_METHODS: HttpMethod[] = ['get', 'post', 'put', 'patch', 'delete'];
const V2_PREFIX = '/api/external/v2';
const TOOL_PREFIX = 'pennylane_';
const MAX_TOOL_NAME = 64;
const MAX_DESC = 1024;
const MAX_PARAM_DESC = 200;
/** Deeper nested properties keep their types but lose descriptions (they dominate schema size). */
const MAX_DESC_DEPTH = 3;
const COMPANY_HEADER = 'X-Company-Id';
/** Formats AJV understands without ajv-formats; others are dropped to keep validation strict-safe. */
const KEPT_FORMATS = new Set(['date', 'date-time', 'email', 'uri']);
/** POST operations that cancel, unlink or otherwise undo state. */
const DESTRUCTIVE_POST = /cancel|delete|remove|unlink|unmatch|archive/i;
/** Operations that reach outside Pennylane (emails, e-invoicing network, webhooks). */
const OPEN_WORLD = /email|send|webhook|mail_request|to_pa/i;

// ---------- helpers ----------

function camelToSnake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .toLowerCase()
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function slug(s: string): string {
  return camelToSnake(s.replace(/\s+/g, '_'));
}

function clean(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const c = s.replace(/\s+/g, ' ').trim();
  return c.length > max ? `${c.slice(0, max - 1)}…` : c;
}

/**
 * OpenAPI 3.0 schema → JSON Schema 2020-12: `nullable` becomes a null type,
 * boolean exclusive bounds become numeric ones, examples and unknown formats
 * are dropped, nested descriptions are shortened.
 */
export function toJsonSchema(input: unknown, depth = 0): JsonSchema {
  if (!input || typeof input !== 'object') return {};
  const src = input as JsonSchema;
  const out: JsonSchema = {};

  for (const [key, value] of Object.entries(src)) {
    switch (key) {
      case 'nullable':
      case 'example':
      case 'examples':
      case 'xml':
      case 'externalDocs':
      case 'discriminator':
      case 'deprecated':
        break;
      case 'description':
        if (depth <= MAX_DESC_DEPTH) out.description = clean(value as string, depth === 0 ? MAX_DESC : MAX_PARAM_DESC);
        break;
      case 'format':
        if (KEPT_FORMATS.has(value as string)) out.format = value;
        break;
      case 'properties': {
        const props: Record<string, JsonSchema> = {};
        for (const [name, sub] of Object.entries(value as Record<string, unknown>)) {
          props[name] = toJsonSchema(sub, depth + 1);
        }
        out.properties = props;
        break;
      }
      case 'items':
        out.items = Array.isArray(value) ? toJsonSchema(value[0], depth + 1) : toJsonSchema(value, depth + 1);
        break;
      case 'additionalProperties':
        out.additionalProperties = typeof value === 'boolean' ? value : toJsonSchema(value, depth + 1);
        break;
      case 'oneOf':
      case 'anyOf':
      case 'allOf':
        out[key] = (value as unknown[]).map((v) => toJsonSchema(v, depth + 1));
        break;
      case 'exclusiveMinimum':
      case 'exclusiveMaximum':
        if (value === true) {
          const bound = key === 'exclusiveMinimum' ? 'minimum' : 'maximum';
          out[key] = src[bound];
        } else if (typeof value === 'number') {
          out[key] = value;
        }
        break;
      case 'minimum':
      case 'maximum': {
        const excl = key === 'minimum' ? src.exclusiveMinimum : src.exclusiveMaximum;
        if (excl !== true) out[key] = value;
        break;
      }
      default:
        out[key] = value;
    }
  }

  if (src.nullable === true) {
    if (typeof out.type === 'string') {
      out.type = [out.type, 'null'];
      if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
    } else if (!Array.isArray(out.type)) {
      return { anyOf: [out, { type: 'null' }] };
    }
  }
  return out;
}

// ---------- catalog ----------

function annotationsFor(method: HttpMethod, operationId: string): CatalogEntry['annotations'] {
  const openWorldHint = OPEN_WORLD.test(operationId);
  switch (method) {
    case 'get':
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint };
    case 'put':
    case 'patch':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint };
    case 'delete':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint };
    case 'post':
      return {
        readOnlyHint: false,
        destructiveHint: DESTRUCTIVE_POST.test(operationId),
        idempotentHint: false,
        openWorldHint,
      };
  }
}

type Skip = { skip: string };

function buildEntry(method: HttpMethod, path: string, op: Operation, pathLevel: Parameter[]): CatalogEntry | Skip {
  const operationId =
    op.operationId ??
    `${method}_${path.replace(V2_PREFIX, '').replace(/\{([^}]+)\}/g, 'by_$1').replace(/[^a-zA-Z0-9]+/g, '_')}`;
  const name = `${TOOL_PREFIX}${camelToSnake(operationId)}`;
  if (name.length > MAX_TOOL_NAME) return { skip: `${name}: name longer than ${MAX_TOOL_NAME}` };
  if (!/^[a-z0-9_]+$/.test(name)) return { skip: `${name}: invalid characters` };

  const content = op.requestBody?.content ?? {};
  const contentTypes = Object.keys(content);
  const jsonBody = content['application/json']?.schema;
  if (contentTypes.length > 0 && !jsonBody) {
    return { skip: `${name}: request body is ${contentTypes.join(', ')} (only JSON is supported)` };
  }

  const params: Parameter[] = [];
  const seen = new Set<string>();
  for (const p of [...(op.parameters ?? []), ...pathLevel]) {
    const key = `${p.in}:${p.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    params.push(p);
  }

  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const pathParams: string[] = [];
  const queryParams: string[] = [];
  let companyHeader = false;

  for (const p of params) {
    if (p.in === 'header' && p.name === COMPANY_HEADER) {
      companyHeader = true;
      continue;
    }
    if (p.in !== 'path' && p.in !== 'query') continue;
    if (p.name === 'company_id' || p.name === 'body') return { skip: `${name}: parameter name "${p.name}" is reserved` };
    const schema = toJsonSchema(p.schema ?? {}, 1);
    const description = clean(p.description, MAX_PARAM_DESC);
    if (description) schema.description = description;
    if (p.in === 'path') {
      pathParams.push(p.name);
      required.push(p.name);
    } else {
      queryParams.push(p.name);
      if (p.required) required.push(p.name);
    }
    properties[p.name] = schema;
  }

  if (companyHeader) {
    properties.company_id = {
      type: 'string',
      pattern: '^[0-9]+$',
      description:
        'Company to act on (sent as X-Company-Id). Only needed with a firm token; defaults to PENNYLANE_COMPANY_ID.',
    };
  }
  if (jsonBody) {
    properties.body = { ...toJsonSchema(jsonBody, 1), description: 'Request body (JSON).' };
    if (op.requestBody?.required) required.push('body');
  }

  const inputSchema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) inputSchema.required = required;

  const toolset = slug(op.tags?.[0] ?? path.replace(V2_PREFIX, '').split('/')[1] ?? 'misc');
  const description = clean(op.description ?? op.summary ?? `${method.toUpperCase()} ${path}`, MAX_DESC)!;

  return {
    name,
    operationId,
    method: method.toUpperCase() as CatalogEntry['method'],
    path: path.replace(V2_PREFIX, ''),
    toolset,
    title: clean(op.summary, 200) ?? name,
    description: op.deprecated ? `[Deprecated] ${description}` : description,
    pathParams,
    queryParams,
    hasBody: !!jsonBody,
    companyHeader,
    paginated: method === 'get' && queryParams.includes('cursor'),
    inputSchema,
    annotations: annotationsFor(method, operationId),
  };
}

export function buildCatalog(spec: OpenApiDoc): { entries: CatalogEntry[]; skipped: string[] } {
  const entries: CatalogEntry[] = [];
  const skipped: string[] = [];
  const names = new Set<string>();

  for (const [path, item] of Object.entries(spec.paths)) {
    if (!path.startsWith(V2_PREFIX)) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      const result = buildEntry(method, path, op, item.parameters ?? []);
      if ('skip' in result) {
        skipped.push(result.skip);
        continue;
      }
      if (names.has(result.name)) {
        // Never silently rename: a collision means the spec changed shape and needs a look.
        throw new Error(`Duplicate tool name ${result.name} (${method.toUpperCase()} ${path})`);
      }
      names.add(result.name);
      entries.push(result);
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { entries, skipped };
}

async function main(): Promise<void> {
  const specUrl = new URL('../openapi/accounting.json', import.meta.url);
  const outDir = new URL('../src/generated/', import.meta.url);
  const spec = JSON.parse(await readFile(specUrl, 'utf-8')) as OpenApiDoc;
  const { entries, skipped } = buildCatalog(spec);

  const source = `// AUTO-GENERATED by scripts/generate-catalog.ts — do not edit.
// Regenerate with: npm run generate
// Source: openapi/accounting.json (Pennylane API v2, spec ${spec.info?.version ?? 'unknown'})

import type { CatalogEntry } from '../catalog.js';

export const SPEC_VERSION = ${JSON.stringify(spec.info?.version ?? 'unknown')};

export const OPERATIONS: readonly CatalogEntry[] = ${JSON.stringify(entries)};
`;
  await mkdir(outDir, { recursive: true });
  await writeFile(new URL('catalog.ts', outDir), source);

  for (const s of skipped) process.stderr.write(`  skipped ${s}\n`);
  process.stderr.write(`Generated ${entries.length} operations (skipped ${skipped.length}) → src/generated/catalog.ts\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    process.stderr.write(`generate-catalog failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  });
}
