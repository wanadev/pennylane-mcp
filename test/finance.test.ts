import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { buildSummary, summarise } from '../src/tools/financials.js';
import { computeForecast } from '../src/tools/forecast.js';
import { scoreMatch, suggestMatches } from '../src/tools/reconcile.js';
import { previousYear } from '../src/tools/shared.js';
import { resolveInside, sniff } from '../src/tools/upload.js';
import { connect, fakeFetch, json, testConfig } from './helpers.js';

const inv = (o: Record<string, unknown>) => ({ paid: false, draft: false, currency: 'EUR', ...o }) as never;
const page = (items: unknown[]) => json({ items, has_more: false, next_cursor: null });

// ---------- cash forecast ----------

test('cash forecast places invoices on their deadline week and tracks the lowest balance', () => {
  const asOf = new Date('2026-12-21T00:00:00Z');
  const out = computeForecast(
    [{ id: 1, name: 'Main', currency: 'EUR', balance: '1000.00' }],
    [
      inv({ id: 1, remaining_amount_with_tax: '300', deadline: '2026-12-29' }), // week 2
      inv({ id: 2, remaining_amount_with_tax: '50', deadline: '2026-11-01' }), // overdue
      inv({ id: 3, remaining_amount_with_tax: '20', deadline: null }),
      inv({ id: 4, remaining_amount_with_tax: '999', deadline: '2027-06-01' }), // beyond 4 weeks
    ],
    [inv({ id: 5, remaining_amount_with_tax: '1200', deadline: '2026-12-22' })], // week 1
    asOf,
    4,
    'exclude',
    true,
  );
  const eur = out.by_currency.EUR!;
  assert.equal(eur.opening_balance, '1000.00');
  assert.equal(eur.weeks[0]!.outflows, '1200.00');
  assert.equal(eur.weeks[0]!.closing_balance, '-200.00');
  assert.equal(eur.weeks[1]!.inflows, '300.00');
  assert.equal(eur.weeks[1]!.closing_balance, '100.00');
  assert.equal(eur.overdue_receivables, '50.00');
  assert.equal(eur.no_deadline_receivables, '20.00');
  assert.equal(eur.beyond_horizon_receivables, '999.00');
  assert.equal(eur.lowest_balance, '-200.00');
  assert.equal(eur.lowest_balance_week, '2026-12-21');
});

test('cash forecast can assume overdue invoices are settled in week 1', () => {
  const out = computeForecast(
    [],
    [inv({ id: 1, remaining_amount_with_tax: '50', deadline: '2026-01-01' })],
    [],
    new Date('2026-12-21T00:00:00Z'),
    2,
    'first_week',
    true,
  );
  assert.equal(out.by_currency.EUR!.weeks[0]!.inflows, '50.00');
});

test('cash forecast tool reads bank accounts and both invoice lists', async () => {
  const { fetch, calls } = fakeFetch((req) => {
    if (req.url.pathname.endsWith('/bank_accounts')) return page([{ id: 1, name: 'Main', currency: 'EUR', balance: '10.00' }]);
    if (req.url.pathname.endsWith('/customer_invoices'))
      return page([{ id: 1, paid: false, currency: 'EUR', remaining_amount_with_tax: '5', deadline: '2026-12-22' }]);
    return page([]);
  });
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({ name: 'pennylane_cash_forecast', arguments: { as_of: '2026-12-21', weeks: 2 } });
  assert.equal(res.isError, undefined);
  const out = res.structuredContent as Record<string, any>;
  assert.equal(out.by_currency.EUR.weeks[0].closing_balance, '15.00');
  assert.deepEqual(
    calls.map((c) => c.url.pathname.split('/').pop()),
    ['bank_accounts', 'customer_invoices', 'supplier_invoices'],
  );
});

// ---------- financial summary ----------

test('financial summary follows the French chart of accounts', () => {
  const t = summarise([
    { number: '706000', debits: '0', credits: '10000.00' },
    { number: '709000', debits: '500.00', credits: '0' },
    { number: '601000', debits: '2000.00', credits: '0' },
    { number: '641000', debits: '3000.00', credits: '0' },
    { number: '681100', debits: '400.00', credits: '0' },
    { number: '661000', debits: '100.00', credits: '0' },
    { number: '771000', debits: '0', credits: '50.00' },
    { number: '695000', debits: '800.00', credits: '0' },
    { number: '445710', debits: '1500.00', credits: '1900.00' },
    { number: '445660', debits: '400.00', credits: '400.00' },
    { number: '512000', debits: '99999.00', credits: '0' },
  ]);
  assert.equal(t.revenue, 950_000);
  assert.equal(t.operating_result, 950_000 - 200_000 - 300_000 - 40_000);
  assert.equal(t.financial_result, -10_000);
  assert.equal(t.exceptional_result, 5_000);
  assert.equal(t.income_tax, 80_000);
  assert.equal(t.net_result, 950_000 + 5_000 - 200_000 - 300_000 - 40_000 - 10_000 - 80_000);
  assert.equal(t.vat_collected, 190_000);
  assert.equal(t.vat_deductible, 40_000);
  assert.equal(t.accounts, 8);

  const s = buildSummary({ start: '2026-01-01', end: '2026-12-31' }, t, null, null, true);
  assert.equal(s.figures.revenue, '9500.00');
  assert.equal(s.vat_net, '1500.00');
  assert.equal(s.by_group.find((g) => g.group === '64')?.label, 'Payroll');
});

test('previous year keeps the day, except 29 February', () => {
  assert.equal(previousYear('2026-03-31'), '2025-03-31');
  assert.equal(previousYear('2028-02-29'), '2027-02-28');
});

test('financial summary tool compares with the same period one year earlier', async () => {
  const { fetch, calls } = fakeFetch((req) =>
    req.url.searchParams.get('period_start') === '2026-01-01'
      ? page([{ number: '706000', debits: '0', credits: '200' }])
      : page([{ number: '706000', debits: '0', credits: '100' }]),
  );
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({
    name: 'pennylane_financial_summary',
    arguments: { period_start: '2026-01-01', period_end: '2026-06-30' },
  });
  const out = res.structuredContent as Record<string, any>;
  assert.equal(out.figures.revenue, '200.00');
  assert.equal(out.previous.revenue, '100.00');
  assert.equal(out.change_pct.revenue, 100);
  assert.equal(calls[1]!.url.searchParams.get('period_start'), '2025-01-01');
  assert.equal(calls[1]!.url.searchParams.get('period_end'), '2025-06-30');
});

// ---------- reconciliation ----------

test('a transaction with the exact amount and invoice number scores high', () => {
  const c = scoreMatch(
    { id: 1, label: 'VIR ACME FACT F-2026-042', amount: '120.00', currency: 'EUR', currency_amount: '120.00', date: '2026-12-10' },
    inv({ id: 9, invoice_number: 'F-2026-042', remaining_amount_with_tax: '120.00', date: '2026-11-10', deadline: '2026-12-10' }),
    'customer',
    0,
  );
  assert.ok(c && c.score >= 80, JSON.stringify(c));
});

test('suggestions route money in to customer invoices and money out to supplier invoices', () => {
  const out = suggestMatches(
    [
      { id: 1, label: 'VIR CLIENT', amount: '100.00', date: '2026-12-10', attachment_required: true },
      { id: 2, label: 'PRLV FOURNISSEUR', amount: '-40.00', date: '2026-12-10', attachment_required: true },
      { id: 3, label: 'FRAIS', amount: '-1.00', date: '2026-12-10', attachment_required: false },
      { id: 4, label: 'INCONNU', amount: '77.00', date: '2026-12-10', attachment_required: true },
    ],
    [inv({ id: 10, remaining_amount_with_tax: '100.00', date: '2026-12-01' })],
    [inv({ id: 20, remaining_amount_with_tax: '40.00', date: '2026-12-01' })],
    { tolerancePct: 0, minScore: 40, perTransaction: 3, onlyUnjustified: true },
  );
  assert.equal(out.transactions_to_match, 3);
  const byTx = new Map(out.suggestions.map((s) => [s.transaction.id, s.candidates[0]!]));
  assert.equal(byTx.get(1)?.invoice_id, 10);
  assert.equal(byTx.get(1)?.apply.operation, 'pennylane_post_customer_invoice_matched_transactions');
  assert.deepEqual(byTx.get(1)?.apply.arguments, { customer_invoice_id: 10, body: { transaction_id: 1 } });
  assert.equal(byTx.get(2)?.invoice_id, 20);
  assert.equal(byTx.get(2)?.invoice_type, 'supplier_invoice');
  assert.deepEqual(out.unmatched_transaction_ids, [4]);
});

test('match suggestion tool filters transactions by date and suggests the apply call', async () => {
  const { fetch, calls } = fakeFetch((req) => {
    if (req.url.pathname.endsWith('/transactions'))
      return page([{ id: 5, label: 'VIR F42', amount: '60.00', date: '2026-12-01', attachment_required: true }]);
    if (req.url.pathname.endsWith('/customer_invoices'))
      return page([{ id: 42, invoice_number: 'F42', paid: false, currency: 'EUR', remaining_amount_with_tax: '60.00', date: '2026-11-20' }]);
    return page([]);
  });
  const client = await connect(testConfig(), fetch);
  const res = await client.callTool({
    name: 'pennylane_suggest_matches',
    arguments: { date_from: '2026-11-01', date_to: '2026-12-21' },
  });
  const out = res.structuredContent as Record<string, any>;
  assert.equal(out.writes_enabled, false);
  assert.equal(out.suggestions[0].candidates[0].invoice_id, 42);
  assert.equal(out.suggestions[0].candidates[0].confidence, 'high');
  const filter = JSON.parse(calls[0]!.url.searchParams.get('filter')!);
  assert.deepEqual(filter, [
    { field: 'date', operator: 'gteq', value: '2026-11-01' },
    { field: 'date', operator: 'lteq', value: '2026-12-21' },
  ]);
});

// ---------- uploads ----------

const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj<<>>endobj\n%%EOF\n', 'latin1');

async function uploadFixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'pl-mcp-'));
  const root = path.join(base, 'uploads');
  await mkdir(root);
  await writeFile(path.join(root, 'invoice.pdf'), PDF);
  await writeFile(path.join(root, 'fake.pdf'), 'not a pdf');
  await mkdir(path.join(root, '.secret'));
  await writeFile(path.join(root, '.secret', 'x.pdf'), PDF);
  await writeFile(path.join(base, 'outside.pdf'), PDF);
  await symlink(path.join(base, 'outside.pdf'), path.join(root, 'link.pdf'));
  return { base, root };
}

test('file types are recognised from their content', () => {
  assert.equal(sniff(PDF), 'pdf');
  assert.equal(sniff(Buffer.from('\ufeff  <?xml version="1.0"?><Invoice/>')), 'xml');
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'png');
  assert.equal(sniff(Buffer.from('MZ\x90\x00')), undefined);
});

test('uploads stay inside the allowed folders', async () => {
  const { base, root } = await uploadFixture();
  assert.equal(await resolveInside('invoice.pdf', [root]), path.join(await realpath(root), 'invoice.pdf'));
  await assert.rejects(resolveInside('../outside.pdf', [root]), /outside the allowed/);
  await assert.rejects(resolveInside(path.join(base, 'outside.pdf'), [root]), /outside the allowed/);
  await assert.rejects(resolveInside('link.pdf', [root]), /outside the allowed/);
  await assert.rejects(resolveInside('.secret/x.pdf', [root]), /Hidden/);
  await assert.rejects(resolveInside('missing.pdf', [root]), /not found/);
  await assert.rejects(resolveInside('invoice.pdf', []), /No upload folder/);
});

test('upload tool is only exposed with writes and upload folders', async () => {
  const { root } = await uploadFixture();
  const { fetch } = fakeFetch(() => json({}));
  const cases: [Partial<Config>, boolean][] = [
    [{ readOnly: true, uploadDirs: [root] }, false],
    [{ readOnly: false, uploadDirs: [] }, false],
    [{ readOnly: false, uploadDirs: [root] }, true],
  ];
  for (const [over, expected] of cases) {
    const client = await connect(testConfig(over), fetch);
    const { tools } = await client.listTools();
    assert.equal(tools.some((t) => t.name === 'pennylane_upload_file'), expected, JSON.stringify(over));
  }
});

test('upload tool sends a multipart attachment and refuses mislabelled files', async () => {
  const { root } = await uploadFixture();
  const { fetch, calls } = fakeFetch(() => json({ id: 3, url: 'https://x', filename: 'invoice.pdf' }, 201));
  const client = await connect(testConfig({ readOnly: false, uploadDirs: [root] }), fetch);

  const ok = await client.callTool({ name: 'pennylane_upload_file', arguments: { path: 'invoice.pdf' } });
  assert.equal(ok.isError, undefined, JSON.stringify(ok.content));
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url.pathname, '/api/external/v2/file_attachments');
  const form = calls[0]!.body as FormData;
  const file = form.get('file') as File;
  assert.equal(file.type, 'application/pdf');
  assert.equal(file.size, PDF.length);
  assert.equal(form.get('filename'), 'invoice.pdf');
  assert.equal(calls[0]!.headers.get('content-type'), null);

  const bad = await client.callTool({ name: 'pennylane_upload_file', arguments: { path: 'fake.pdf' } });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 1);
});

test('supplier e-invoice import sends invoice options as JSON', async () => {
  const { root } = await uploadFixture();
  const { fetch, calls } = fakeFetch(() => json({ id: 8, url: 'https://x' }, 201));
  const client = await connect(testConfig({ readOnly: false, uploadDirs: [root] }), fetch);
  const res = await client.callTool({
    name: 'pennylane_upload_file',
    arguments: { path: 'invoice.pdf', kind: 'supplier_e_invoice', supplier_id: 12 },
  });
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  assert.equal(calls[0]!.url.pathname, '/api/external/v2/supplier_invoices/e_invoices/imports');
  const options = (calls[0]!.body as FormData).get('invoice_options') as Blob;
  assert.equal(options.type, 'application/json');
  assert.deepEqual(JSON.parse(await options.text()), { supplier_id: 12 });
});
