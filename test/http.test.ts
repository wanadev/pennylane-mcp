import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { checkBearer, startHttp } from '../src/http.js';
import { PennylaneClient } from '../src/client.js';
import { createServerFactory } from '../src/server.js';
import { fakeFetch, json, testConfig } from './helpers.js';

const TOKEN = 'x'.repeat(40);

test('bearer check', () => {
  assert.equal(checkBearer(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(checkBearer('Bearer nope', TOKEN), false);
  assert.equal(checkBearer(null, TOKEN), false);
});

test('HTTP endpoint enforces token and Host, then serves MCP', async () => {
  const { fetch } = fakeFetch(() => json({}));
  const api = new PennylaneClient('k', { fetch, minIntervalMs: 0 });
  const server = await startHttp(createServerFactory(testConfig(), '0.0.0-test', api), {
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    allowedHosts: ['127.0.0.1', 'localhost'],
  });
  after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/mcp`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

  assert.equal((await fetch_(url, { method: 'POST', headers, body })).status, 401);
  assert.equal(
    (await fetch_(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}`, host: 'evil.example' }, body })).status,
    403,
  );
  const ok = await fetch_(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}` }, body });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(await ok.text(), /pennylane_search_operations/);

  // Modern (2026-07-28) client over Streamable HTTP.
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }),
  );
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === 'pennylane_call_operation'));
  await client.close();
});

// Node's fetch forbids overriding Host; use http.request for that case.
import { request } from 'node:http';
function fetch_(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: init.method, headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
