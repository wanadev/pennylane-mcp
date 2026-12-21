import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUrl, PennylaneApiError, PennylaneClient } from '../src/client.js';
import { formatPayload } from '../src/format.js';
import { fakeFetch, json } from './helpers.js';

const BASE = 'https://app.pennylane.com/api/external/v2';

/**
 * A fetch that never answers until aborted. It holds a ref'd timer: abort
 * timers are unref'd, and on Node 22 the test runner otherwise sees an idle
 * event loop and cancels the test.
 */
function hangingFetch(onCall?: () => void): typeof fetch {
  return ((_: unknown, init?: RequestInit) => {
    onCall?.();
    const keepAlive = setInterval(() => {}, 1_000);
    return new Promise((_r, reject) => {
      const stop = (): void => {
        clearInterval(keepAlive);
        reject(init?.signal?.reason);
      };
      if (init?.signal?.aborted) return stop();
      init?.signal?.addEventListener('abort', stop, { once: true });
    });
  }) as typeof fetch;
}
const noWait = { minIntervalMs: 0, sleep: async () => {} };

test('path parameters cannot escape their segment', () => {
  for (const bad of ['..', '.', '', 'a/b', '..\\x']) {
    assert.throws(() => buildUrl(BASE, '/categories/{id}', { id: bad }), PennylaneApiError, JSON.stringify(bad));
  }
  assert.equal(buildUrl(BASE, '/categories/{id}', { id: 'a b' }).pathname, '/api/external/v2/categories/a%20b');
});

test('query drops null/undefined and keeps scalars', () => {
  const u = buildUrl(BASE, '/x', undefined, { a: 1, b: undefined, c: null, d: 'x' });
  assert.equal(u.search, '?a=1&d=x');
});

test('retries 429 using Retry-After, then succeeds', async () => {
  const waits: number[] = [];
  let n = 0;
  const { fetch } = fakeFetch(() => (++n === 1 ? json({ error: 'slow down' }, 429, { 'retry-after': '2' }) : json({ ok: true })));
  const c = new PennylaneClient('k', { fetch, minIntervalMs: 0, sleep: async (ms) => void waits.push(ms) });
  const res = await c.request({ method: 'POST', path: '/x', body: {} });
  assert.deepEqual(res.data, { ok: true });
  assert.deepEqual(waits, [2000]);
});

test('does not replay a POST after a 503', async () => {
  const { fetch, calls } = fakeFetch(() => json({ message: 'down' }, 503));
  const c = new PennylaneClient('k', { fetch, ...noWait });
  await assert.rejects(c.request({ method: 'POST', path: '/x', body: {} }), { status: 503 });
  assert.equal(calls.length, 1);
});

test('gives up after maxRetries on GET', async () => {
  const { fetch, calls } = fakeFetch(() => json({}, 503));
  const c = new PennylaneClient('k', { fetch, maxRetries: 2, ...noWait });
  await assert.rejects(c.request({ method: 'GET', path: '/x' }), { status: 503 });
  assert.equal(calls.length, 3);
});

test('times out a hanging request', async () => {
  const c = new PennylaneClient('k', { fetch: hangingFetch(), timeoutMs: 50, maxRetries: 0, ...noWait });
  await assert.rejects(c.request({ method: 'GET', path: '/x' }), /did not answer within 50 ms/);
});

test('cancellation aborts without retrying', async () => {
  const ac = new AbortController();
  let calls = 0;
  const c = new PennylaneClient('k', { fetch: hangingFetch(() => calls++), ...noWait });
  const p = c.request({ method: 'GET', path: '/x', signal: ac.signal });
  ac.abort();
  await assert.rejects(p, /cancelled/);
  assert.ok(calls <= 1);
});

test('large list pages are truncated but keep pagination fields', () => {
  const page = { items: Array.from({ length: 500 }, (_, i) => ({ id: i, label: 'x'.repeat(100) })), has_more: true, next_cursor: 'abc' };
  const out = JSON.parse(formatPayload(page, 10_000));
  assert.ok(out.items.length > 0 && out.items.length < 500);
  assert.equal(out.next_cursor, null);
  assert.equal(out._truncated.page_items, 500);
});

test('truncated pages withhold the cursor so dropped items are not skipped', () => {
  const page = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, label: 'x'.repeat(100) })), has_more: false, next_cursor: 'abc' };
  const out = JSON.parse(formatPayload(page, 5_000));
  assert.equal(out.next_cursor, null);
  assert.equal(out.has_more, true);
});

test('a pinned company cannot be overridden per call', async () => {
  const { fetch, calls } = fakeFetch(() => json({}));
  const c = new PennylaneClient('k', { fetch, companyId: '111', ...noWait });
  await assert.rejects(c.request({ method: 'GET', path: '/customers', companyId: '222' }), /pinned to company 111/);
  await c.request({ method: 'GET', path: '/customers', companyId: '111' });
  await c.request({ method: 'GET', path: '/customers' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((r) => r.headers.get('x-company-id') === '111'));
});
