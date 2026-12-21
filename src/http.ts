import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  type McpServer,
} from '@modelcontextprotocol/server';

export interface HttpOptions {
  host: string;
  port: number;
  /** Static bearer token clients must send. */
  token: string;
  /** Accepted Host header names; empty disables the check (only behind a trusted proxy). */
  allowedHosts: string[];
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Constant-time bearer check (hashing first equalises lengths). */
export function checkBearer(header: string | null, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return !!m && timingSafeEqual(digest(m[1]!.trim()), digest(token));
}

/**
 * Streamable HTTP on /mcp, stateless (2026-07-28), with a stateless fallback
 * for 2025-era clients. Guards: Host allowlist (DNS rebinding), Origin check,
 * bearer token.
 */
export function startHttp(factory: () => McpServer, opts: HttpOptions): Promise<Server> {
  const handler = createMcpHandler(() => factory(), {
    onerror: (err) => process.stderr.write(`pennylane-mcp: http: ${err.message}\n`),
  });

  const fetchLike = {
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/healthz') return new Response('ok');
      if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });

      if (opts.allowedHosts.length) {
        const rejected = hostHeaderValidationResponse(request, opts.allowedHosts);
        if (rejected) return rejected;
      }
      // Requests without Origin (non-browser clients) pass; browser origins must be allowlisted.
      const badOrigin = originValidationResponse(request, opts.allowedHosts);
      if (badOrigin) return badOrigin;

      if (!checkBearer(request.headers.get('authorization'), opts.token)) {
        return new Response(JSON.stringify({ error: 'invalid_token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' },
        });
      }
      return handler.fetch(request);
    },
  };

  const server = createServer(toNodeHandler(fetchLike));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolve(server));
  });
}
