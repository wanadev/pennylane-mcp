#!/usr/bin/env node
import { createRequire } from 'node:module';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { allToolsets, OPT_IN_TOOLSETS } from './catalog.js';
import { parseConfig } from './config.js';
import { startHttp } from './http.js';
import { createServerFactory, describeSelection } from './server.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

function log(msg: string): void {
  process.stderr.write(`pennylane-mcp: ${msg}\n`);
}

async function main(): Promise<void> {
  const config = parseConfig(process.argv, process.env, version);

  if (config.listToolsets) {
    for (const t of allToolsets()) process.stdout.write(`${t}${OPT_IN_TOOLSETS.has(t) ? ' (opt-in)' : ''}\n`);
    return;
  }

  const factory = createServerFactory(config, version);
  log(`v${version}: ${describeSelection(config)}`);
  if (config.uploadDirs.length && config.readOnly) log('warning: upload folders are ignored in read-only mode (add --allow-writes).');

  let close: () => Promise<void>;
  if (config.transport === 'http') {
    const http = await startHttp(factory, {
      host: config.host,
      port: config.port,
      token: config.httpToken!,
      allowedHosts: config.allowedHosts,
    });
    log(`listening on http://${config.host}:${config.port}/mcp`);
    if (config.allowedHosts.length === 0) {
      log('warning: Host header check disabled (non-loopback bind without PENNYLANE_MCP_ALLOWED_HOSTS); run behind a TLS proxy.');
    }
    close = () => new Promise((resolve) => http.close(() => resolve()));
  } else {
    const handle = serveStdio(factory, { onerror: (err) => log(`stdio: ${err.message}`) });
    close = () => handle.close();
  }

  const shutdown = (signal: string): void => {
    log(`received ${signal}, shutting down`);
    void close().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  const e = err as { code?: string; message?: string };
  // commander already printed help/version/usage errors.
  if (e.code?.startsWith('commander.')) process.exit(e.code === 'commander.helpDisplayed' || e.code === 'commander.version' ? 0 : 1);
  log(`fatal: ${e.message ?? String(err)}`);
  process.exit(1);
});
