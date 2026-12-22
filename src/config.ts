import path from 'node:path';
import { Command, Option } from 'commander';

export type Mode = 'dynamic' | 'full';
export type TransportKind = 'stdio' | 'http';

export interface Config {
  apiKey: string;
  companyId?: string;
  mode: Mode;
  /** undefined = default toolsets (all but opt-in ones). */
  toolsets?: string[];
  readOnly: boolean;
  transport: TransportKind;
  host: string;
  port: number;
  /** Bearer token clients must present in HTTP mode. */
  httpToken?: string;
  allowedHosts: string[];
  maxResultChars: number;
  timeoutMs: number;
  /** Folders pennylane_upload_file may read from; empty disables uploads. */
  uploadDirs: string[];
  listToolsets: boolean;
}

function truthy(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(v?.trim() ?? '');
}

function list(v: string | undefined): string[] | undefined {
  const items = v
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items?.length ? items : undefined;
}

function int(name: string, v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${v}"`);
  return n;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function parseConfig(argv: string[], env: NodeJS.ProcessEnv, version: string): Config {
  const program = new Command()
    .name('pennylane-mcp')
    .description('MCP server for the Pennylane API v2')
    .version(version)
    .addOption(new Option('--mode <mode>', 'dynamic: 3 meta-tools to search/describe/call any operation (small context); full: one tool per operation').choices(['dynamic', 'full']))
    .option('--toolsets <list>', 'comma-separated toolsets to expose, or "all" (default: all except webhooks)')
    .option('--allow-writes', 'expose create/update/delete operations (default: read-only)')
    .option('--company-id <id>', 'default X-Company-Id for firm tokens')
    .addOption(new Option('--transport <kind>', 'stdio or http').choices(['stdio', 'http']))
    .option('--host <host>', 'HTTP bind address (default 127.0.0.1)')
    .option('--port <port>', 'HTTP port (default 3000)')
    .option('--upload-dirs <list>', `folders files may be uploaded from, separated by "${path.delimiter}" (needs --allow-writes)`)
    .option('--list-toolsets', 'print the available toolsets and exit')
    .addOption(new Option('--apiKey <key>').hideHelp())
    .allowExcessArguments(false)
    .exitOverride();
  program.parse(argv);
  const o = program.opts<Record<string, string | boolean | undefined>>();

  if (o.apiKey) {
    process.stderr.write(
      'pennylane-mcp: warning: --apiKey exposes the key in the process list and shell history; set PENNYLANE_API_KEY instead.\n',
    );
  }
  const apiKey = env.PENNYLANE_API_KEY?.trim() || (o.apiKey as string | undefined)?.trim();
  if (!apiKey && !o.listToolsets) {
    throw new Error(
      'Pennylane API key is required: set PENNYLANE_API_KEY. See https://pennylane.readme.io/docs/generating-my-api-token',
    );
  }

  const transport = ((o.transport as string | undefined) ?? env.PENNYLANE_MCP_TRANSPORT ?? 'stdio') as TransportKind;
  if (transport !== 'stdio' && transport !== 'http') throw new Error(`Unknown transport "${transport}"`);
  const mode = ((o.mode as string | undefined) ?? env.PENNYLANE_MCP_MODE ?? 'dynamic') as Mode;
  if (mode !== 'dynamic' && mode !== 'full') throw new Error(`Unknown mode "${mode}"`);

  const host = (o.host as string | undefined) ?? env.PENNYLANE_MCP_HOST ?? '127.0.0.1';
  const httpToken = env.PENNYLANE_MCP_HTTP_TOKEN?.trim() || undefined;
  if (transport === 'http' && !httpToken) {
    throw new Error('HTTP transport requires PENNYLANE_MCP_HTTP_TOKEN (a long random secret clients send as a Bearer token).');
  }
  if (httpToken && httpToken.length < 32) throw new Error('PENNYLANE_MCP_HTTP_TOKEN must be at least 32 characters.');

  const companyId = (o.companyId as string | undefined) ?? (env.PENNYLANE_COMPANY_ID?.trim() || undefined);
  if (companyId && !/^[0-9]+$/.test(companyId)) throw new Error('Company id must be numeric.');

  return {
    apiKey: apiKey ?? '',
    companyId,
    mode,
    toolsets: list(o.toolsets as string | undefined) ?? list(env.PENNYLANE_MCP_TOOLSETS),
    readOnly: !(o.allowWrites === true || truthy(env.PENNYLANE_MCP_ALLOW_WRITES)),
    transport,
    host,
    port: int('port', (o.port as string | undefined) ?? env.PENNYLANE_MCP_PORT, 3000),
    httpToken,
    allowedHosts: list(env.PENNYLANE_MCP_ALLOWED_HOSTS) ?? (LOOPBACK.has(host) ? ['localhost', '127.0.0.1', '[::1]'] : []),
    maxResultChars: int('PENNYLANE_MCP_MAX_RESULT_CHARS', env.PENNYLANE_MCP_MAX_RESULT_CHARS, 48_000),
    timeoutMs: int('PENNYLANE_MCP_TIMEOUT_MS', env.PENNYLANE_MCP_TIMEOUT_MS, 30_000),
    uploadDirs: (((o.uploadDirs as string | undefined) ?? env.PENNYLANE_MCP_UPLOAD_DIRS ?? '')
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => path.resolve(d))),
    listToolsets: o.listToolsets === true,
  };
}
