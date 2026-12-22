import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { PennylaneClient } from '../src/client.js';
import type { Config } from '../src/config.js';
import { createServerFactory } from '../src/server.js';

export interface Recorded {
  method: string;
  url: URL;
  headers: Headers;
  body?: unknown;
}

/** fetch stub: answers from `respond` and records every request. */
export function fakeFetch(respond: (req: Recorded) => Response | Promise<Response>): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const rec: Recorded = {
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: init?.body instanceof FormData ? init.body : init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(rec);
    return respond(rec);
  }) as typeof fetch;
  return { fetch: f, calls };
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    apiKey: 'test-key',
    mode: 'dynamic',
    readOnly: true,
    transport: 'stdio',
    host: '127.0.0.1',
    port: 3000,
    allowedHosts: [],
    maxResultChars: 48_000,
    timeoutMs: 1_000,
    uploadDirs: [],
    listToolsets: false,
    ...over,
  };
}

export async function connect(config: Config, f: typeof fetch): Promise<Client> {
  const api = new PennylaneClient('test-key', { fetch: f, minIntervalMs: 0, sleep: async () => {} });
  const server = createServerFactory(config, '0.0.0-test', api)();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}
