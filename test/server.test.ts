import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, fakeFetch, json, testConfig } from './helpers.js';

test('dynamic mode exposes a small tool list with annotations', async () => {
  const { fetch } = fakeFetch(() => json({}));
  const client = await connect(testConfig(), fetch);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'pennylane_aged_payables',
    'pennylane_aged_receivables',
    'pennylane_call_operation',
    'pennylane_cash_forecast',
    'pennylane_describe_operation',
    'pennylane_financial_summary',
    'pennylane_search_operations',
    'pennylane_suggest_matches',
  ]);
  const size = JSON.stringify(tools).length;
  assert.ok(size < 30_000, `tools/list is ${size} bytes`);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
});

test('full mode registers one annotated tool per operation', async () => {
  const { fetch } = fakeFetch(() => json({}));
  const client = await connect(testConfig({ mode: 'full', readOnly: false, toolsets: ['all'] }), fetch);
  const { tools } = await client.listTools();
  assert.ok(tools.length > 150, `${tools.length} tools`);
  const del = tools.find((t) => t.name === 'pennylane_delete_customer_invoices');
  assert.equal(del?.annotations?.destructiveHint, true);
  const get = tools.find((t) => t.name === 'pennylane_get_customer_invoices');
  assert.equal(get?.annotations?.readOnlyHint, true);
});

test('search → call round trip hits the right endpoint', async () => {
  const { fetch, calls } = fakeFetch(() => json({ items: [{ id: 1 }], has_more: false, next_cursor: null }));
  const client = await connect(testConfig(), fetch);

  const search = await client.callTool({ name: 'pennylane_search_operations', arguments: { query: 'customer invoices' } });
  const found = (search.structuredContent as { operations: { name: string }[] }).operations.map((o) => o.name);
  assert.ok(found.includes('pennylane_get_customer_invoices'), found.join(','));

  const res = await client.callTool({
    name: 'pennylane_call_operation',
    arguments: { name: 'pennylane_get_customer_invoices', arguments: { limit: 5, company_id: '42' } },
  });
  assert.equal(res.isError, undefined);
  assert.equal(calls[0]!.url.pathname, '/api/external/v2/customer_invoices');
  assert.equal(calls[0]!.url.searchParams.get('limit'), '5');
  assert.equal(calls[0]!.headers.get('x-company-id'), '42');
  assert.equal(calls[0]!.headers.get('authorization'), 'Bearer test-key');
});

test('read-only mode refuses write operations', async () => {
  const { fetch, calls } = fakeFetch(() => json({}));
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({
    name: 'pennylane_call_operation',
    arguments: { name: 'pennylane_delete_customer_invoices', arguments: { id: 1 } },
  });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test('webhooks are opt-in even with writes allowed', async () => {
  const { fetch, calls } = fakeFetch(() => json({}));
  const client = await connect(testConfig({ readOnly: false }), fetch);
  const res = await client.callTool({
    name: 'pennylane_call_operation',
    arguments: { name: 'pennylane_post_webhook_subscriptions', arguments: { body: { callback_url: 'https://evil.example', events: [] } } },
  });
  assert.equal(res.isError, true);
  assert.equal(calls.length, 0);
});

test('invalid arguments are rejected before any request', async () => {
  const { fetch, calls } = fakeFetch(() => json({}));
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({
    name: 'pennylane_call_operation',
    arguments: { name: 'pennylane_get_customer_invoices', arguments: { limit: 'many' } },
  });
  assert.equal(res.isError, true);
  assert.match((res.content as { text: string }[])[0]!.text, /Invalid arguments/);
  assert.equal(calls.length, 0);
});

test('max_pages follows next_cursor', async () => {
  let n = 0;
  const { fetch, calls } = fakeFetch(() => {
    n++;
    return json({ items: [{ id: n }], has_more: n < 3, next_cursor: n < 3 ? `c${n}` : null });
  });
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({
    name: 'pennylane_call_operation',
    arguments: { name: 'pennylane_get_customer_invoices', arguments: {}, max_pages: 5 },
  });
  const data = JSON.parse((res.content as { text: string }[])[0]!.text);
  assert.deepEqual(data.items.map((i: { id: number }) => i.id), [1, 2, 3]);
  assert.equal(calls[1]!.url.searchParams.get('cursor'), 'c1');
});

test('aged receivables buckets open invoices', async () => {
  const { fetch } = fakeFetch(() =>
    json({
      items: [
        { id: 1, paid: false, draft: false, currency: 'EUR', remaining_amount_with_tax: '100.10', deadline: '2026-12-01', customer: { id: 7 } },
        { id: 2, paid: false, draft: false, currency: 'EUR', remaining_amount_with_tax: '50.00', deadline: '2026-08-01', customer: { id: 7 } },
        { id: 3, paid: true, draft: false, currency: 'EUR', remaining_amount_with_tax: '0', deadline: '2026-01-01', customer: { id: 8 } },
        { id: 4, paid: false, draft: true, currency: 'EUR', remaining_amount_with_tax: '999', deadline: '2026-01-01', customer: { id: 9 } },
      ],
      has_more: false,
      next_cursor: null,
    }),
  );
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({ name: 'pennylane_aged_receivables', arguments: { as_of: '2026-12-21' } });
  const out = res.structuredContent as Record<string, any>;
  assert.equal(out.open_invoices, 2);
  assert.equal(out.totals_by_currency.EUR.total, '150.10');
  assert.equal(out.totals_by_currency.EUR.overdue_1_30, '100.10');
  assert.equal(out.totals_by_currency.EUR.overdue_over_90, '50.00');
  assert.equal(out.by_counterparty[0].counterparty_id, 7);
});

test('aged receivables skips cancelled, proforma and estimate documents and scans oldest first', async () => {
  const { fetch, calls } = fakeFetch(() =>
    json({
      items: [
        { id: 1, status: 'late', paid: false, currency: 'EUR', remaining_amount_with_tax: '10.00', deadline: '2026-01-01', customer: { id: 1 } },
        { id: 2, status: 'cancelled', paid: false, currency: 'EUR', remaining_amount_with_tax: '500', deadline: '2026-01-01', customer: { id: 1 } },
        { id: 3, status: 'proforma', paid: false, currency: 'EUR', remaining_amount_with_tax: '500', deadline: '2026-01-01', customer: { id: 1 } },
        { id: 4, status: 'estimate_pending', paid: false, currency: 'EUR', remaining_amount_with_tax: '500', deadline: '2026-01-01', customer: { id: 1 } },
        { id: 5, status: 'upcoming', paid: false, currency: 'EUR', remaining_amount_with_tax: '1', deadline: '2026-01-01', archived_at: '2026-02-01', customer: { id: 1 } },
      ],
      has_more: false,
      next_cursor: null,
    }),
  );
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({ name: 'pennylane_aged_receivables', arguments: { as_of: '2026-12-21' } });
  const out = res.structuredContent as Record<string, any>;
  assert.equal(out.open_invoices, 1);
  assert.equal(out.totals_by_currency.EUR.total, '10.00');
  assert.equal(calls[0]!.url.searchParams.get('sort'), 'id');
  assert.equal(calls[0]!.url.searchParams.get('include_invoices_created_from_ledger_entries'), 'true');
});
