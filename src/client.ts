export const PENNYLANE_BASE_URL = 'https://app.pennylane.com/api/external/v2';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  method: HttpMethod;
  /** Path template under /api/external/v2, e.g. "/customers/{id}". */
  path: string;
  pathParams?: Record<string, unknown>;
  /** Query parameters; undefined/null entries are dropped. */
  query?: Record<string, unknown>;
  /** JSON-serialised, except FormData which is sent as multipart/form-data. */
  body?: unknown;
  /** Sent as X-Company-Id (firm tokens). Falls back to the client default. */
  companyId?: string;
  /** Cancels the request (e.g. MCP notifications/cancelled). */
  signal?: AbortSignal;
}

export interface ClientOptions {
  baseUrl?: string;
  /** Default X-Company-Id for firm tokens. */
  companyId?: string;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Retries on 429/502/503/504 and network errors (idempotent methods only for the latter). */
  maxRetries?: number;
  /** Minimum spacing between requests; Pennylane allows ~4 req/s. */
  minIntervalMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class PennylaneApiError extends Error {
  readonly status?: number;
  readonly details?: unknown;
  readonly retryAfterMs?: number;

  constructor(message: string, opts: { status?: number; details?: unknown; retryAfterMs?: number; cause?: unknown }) {
    super(message, { cause: opts.cause });
    this.name = 'PennylaneApiError';
    this.status = opts.status;
    this.details = opts.details;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface ApiResponse<T = unknown> {
  data: T;
  contentType: string;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const IDEMPOTENT = new Set<HttpMethod>(['GET', 'PUT', 'DELETE']);
const MAX_RETRY_DELAY_MS = 30_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Encodes one path segment, refusing values that would change the path (`..`, `/`, empty). */
export function encodePathSegment(name: string, value: unknown): string {
  if (value === undefined || value === null) throw new PennylaneApiError(`Missing path parameter "${name}"`, {});
  const s = String(value);
  if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) {
    throw new PennylaneApiError(`Invalid value for path parameter "${name}"`, {});
  }
  return encodeURIComponent(s);
}

export function buildUrl(baseUrl: string, path: string, pathParams?: Record<string, unknown>, query?: Record<string, unknown>): URL {
  const filled = path.replace(/\{([^}]+)\}/g, (_, key: string) => encodePathSegment(key, pathParams?.[key]));
  const url = new URL(baseUrl.replace(/\/+$/, '') + (filled.startsWith('/') ? filled : `/${filled}`));
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) url.searchParams.append(key, String(v));
    } else if (typeof value === 'object') {
      url.searchParams.set(key, JSON.stringify(value));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

/** Parses Retry-After (seconds or HTTP date) or Pennylane's ratelimit-reset (epoch seconds). */
function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ra = headers.get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const date = Date.parse(ra);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const reset = Number(headers.get('ratelimit-reset') ?? headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    // Either a delta in seconds or an epoch timestamp.
    return reset > 1e9 ? Math.max(0, reset * 1000 - now) : reset * 1000;
  }
  return undefined;
}

export class PennylaneClient {
  private readonly baseUrl: string;
  private readonly companyId?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private nextSlot = 0;

  constructor(
    private readonly apiKey: string,
    opts: ClientOptions = {},
  ) {
    this.baseUrl = opts.baseUrl ?? PENNYLANE_BASE_URL;
    this.companyId = opts.companyId;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.minIntervalMs = opts.minIntervalMs ?? 250;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** Spaces requests out so bursts from the model don't trip the rate limiter. */
  private async throttle(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minIntervalMs;
    if (slot > now) await this.sleep(slot - now, signal);
  }

  async request<T = unknown>(opts: RequestOptions): Promise<ApiResponse<T>> {
    const url = buildUrl(this.baseUrl, opts.path, opts.pathParams, opts.query);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': 'pennylane-mcp',
    };
    // A configured company is a boundary: the model may not switch to another client company.
    if (this.companyId && opts.companyId && opts.companyId !== this.companyId) {
      throw new PennylaneApiError(
        `This server is pinned to company ${this.companyId} (PENNYLANE_COMPANY_ID); company_id ${opts.companyId} is not allowed.`,
        {},
      );
    }
    const companyId = opts.companyId ?? this.companyId;
    if (companyId) headers['X-Company-Id'] = companyId;
    let body: string | FormData | undefined;
    if (opts.body instanceof FormData) {
      // fetch sets the multipart boundary itself.
      body = opts.body;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    for (let attempt = 0; ; attempt++) {
      await this.throttle(opts.signal);
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

      let res: Response;
      try {
        opts.signal?.throwIfAborted();
        res = await this.fetchImpl(url, { method: opts.method, headers, body, signal });
      } catch (err) {
        if (opts.signal?.aborted) throw new PennylaneApiError('Request cancelled', { cause: err });
        const timedOut = timeout.aborted;
        if (attempt < this.maxRetries && IDEMPOTENT.has(opts.method)) {
          await this.sleep(this.backoff(attempt), opts.signal);
          continue;
        }
        throw new PennylaneApiError(
          timedOut ? `Pennylane did not answer within ${this.timeoutMs} ms` : `Network error calling Pennylane: ${(err as Error).message}`,
          { cause: err },
        );
      }

      const contentType = res.headers.get('content-type') ?? '';
      if (res.ok) {
        return { data: (await this.readBody(res, contentType)) as T, contentType };
      }

      const wait = retryAfterMs(res.headers);
      if (RETRYABLE_STATUS.has(res.status) && attempt < this.maxRetries) {
        await res.body?.cancel();
        // 429 means the request was not processed, so even POST is safe to replay.
        if (res.status === 429 || IDEMPOTENT.has(opts.method)) {
          await this.sleep(Math.min(wait ?? this.backoff(attempt), MAX_RETRY_DELAY_MS), opts.signal);
          continue;
        }
      }

      const details = await this.readBody(res, contentType).catch(() => undefined);
      const d = details as Record<string, unknown> | undefined;
      const message =
        (typeof d?.message === 'string' && d.message) ||
        (typeof d?.error === 'string' && d.error) ||
        `Pennylane API responded with HTTP ${res.status}`;
      throw new PennylaneApiError(message, { status: res.status, details, retryAfterMs: wait });
    }
  }

  private backoff(attempt: number): number {
    return Math.min(500 * 2 ** attempt + Math.floor(Math.random() * 250), MAX_RETRY_DELAY_MS);
  }

  private async readBody(res: Response, contentType: string): Promise<unknown> {
    if (res.status === 204) return null;
    if (contentType.includes('json')) {
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
    if (contentType.startsWith('text/')) return res.text();
    const bytes = await res.arrayBuffer();
    return { binary: true, contentType, bytes: bytes.byteLength };
  }
}
