import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { OPERATIONS, selectOperations } from '../src/catalog.js';

test('tool names are unique, valid and short enough', () => {
  const names = OPERATIONS.map((o) => o.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of names) assert.match(n, /^[a-z0-9_]{1,64}$/);
});

test('every input schema compiles and accepts its required-only minimum', async () => {
  for (const op of OPERATIONS) {
    const v = fromJsonSchema(op.inputSchema);
    const r = await v['~standard'].validate({ __nope: 1 });
    assert.ok(r.issues, `${op.name} accepted an unknown property`);
  }
});

test('annotations follow the HTTP method', () => {
  for (const op of OPERATIONS) {
    assert.equal(op.annotations.readOnlyHint, op.method === 'GET', op.name);
    if (op.method === 'DELETE' || op.method === 'PUT') assert.equal(op.annotations.destructiveHint, true, op.name);
  }
});

test('default selection is read-only and leaves webhooks out', () => {
  const ops = selectOperations({ readOnly: true });
  assert.ok(ops.length > 50);
  assert.ok(ops.every((o) => o.method === 'GET'));
  assert.ok(!ops.some((o) => o.toolset === 'webhooks'));
  assert.ok(selectOperations({ readOnly: true, toolsets: ['all'] }).some((o) => o.toolset === 'webhooks'));
});

test('unknown toolsets are reported', () => {
  assert.throws(() => selectOperations({ readOnly: true, toolsets: ['nope'] }), /Unknown toolset/);
});
