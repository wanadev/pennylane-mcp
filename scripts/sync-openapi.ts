#!/usr/bin/env node
/**
 * Re-fetches the Pennylane OpenAPI spec from the official docs site.
 * Run with: npm run sync:openapi
 */
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const OPENAPI_URL = 'https://pennylane.readme.io/openapi/accounting.json';
const OUT = new URL('../openapi/accounting.json', import.meta.url);

type Spec = { paths?: Record<string, Record<string, { operationId?: string }>>; info?: { version?: string } };

/** "METHOD /path (operationId)" for every operation, to show what a sync changes. */
function operations(spec: Spec): Set<string> {
  const out = new Set<string>();
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method];
      if (op) out.add(`${method.toUpperCase()} ${path} (${op.operationId ?? '?'})`);
    }
  }
  return out;
}

async function readSpec(filePath: URL): Promise<Spec> {
  if (!existsSync(filePath)) return {};
  return JSON.parse(await readFile(filePath, 'utf-8')) as Spec;
}

async function main(): Promise<void> {
  const before = await readSpec(OUT);

  process.stderr.write(`Fetching ${OPENAPI_URL}...\n`);
  const res = await fetch(OPENAPI_URL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} when fetching OpenAPI`);
  }
  const text = await res.text();
  // Validate it parses.
  const json = JSON.parse(text) as Spec;
  if (!json.paths || Object.keys(json.paths).length === 0) throw new Error('Fetched spec has no paths; refusing to overwrite.');
  await writeFile(OUT, text);

  const was = operations(before);
  const now = operations(json);
  const added = [...now].filter((o) => !was.has(o));
  const removed = [...was].filter((o) => !now.has(o));
  process.stderr.write(`OpenAPI synced: spec version ${json.info?.version ?? 'unknown'}, ${now.size} operations\n`);
  for (const o of added) process.stderr.write(`  + ${o}\n`);
  for (const o of removed) process.stderr.write(`  - ${o}\n`);
  process.stderr.write('Review `git diff openapi/` before committing: tool descriptions come from this file.\n');
}

main().catch((err: unknown) => {
  process.stderr.write(`sync-openapi failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
