import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.js';

const argv = (...a: string[]) => ['node', 'pennylane-mcp', ...a];

test('defaults are safe: dynamic, read-only, stdio, loopback', () => {
  const c = parseConfig(argv(), { PENNYLANE_API_KEY: 'k' }, '1.0.0');
  assert.equal(c.mode, 'dynamic');
  assert.equal(c.readOnly, true);
  assert.equal(c.transport, 'stdio');
  assert.equal(c.host, '127.0.0.1');
});

test('env key wins over the deprecated flag', () => {
  const c = parseConfig(argv('--apiKey', 'flag'), { PENNYLANE_API_KEY: 'env' }, '1.0.0');
  assert.equal(c.apiKey, 'env');
});

test('writes and toolsets are configurable', () => {
  const c = parseConfig(argv('--allow-writes', '--toolsets', 'customers, quotes'), { PENNYLANE_API_KEY: 'k' }, '1.0.0');
  assert.equal(c.readOnly, false);
  assert.deepEqual(c.toolsets, ['customers', 'quotes']);
});

test('http transport requires a strong token', () => {
  assert.throws(() => parseConfig(argv('--transport', 'http'), { PENNYLANE_API_KEY: 'k' }, '1'), /PENNYLANE_MCP_HTTP_TOKEN/);
  assert.throws(
    () => parseConfig(argv('--transport', 'http'), { PENNYLANE_API_KEY: 'k', PENNYLANE_MCP_HTTP_TOKEN: 'short' }, '1'),
    /32 characters/,
  );
});

test('missing key is an error', () => {
  assert.throws(() => parseConfig(argv(), {}, '1'), /PENNYLANE_API_KEY/);
});

test('upload folders are split on the platform delimiter and made absolute', () => {
  const c = parseConfig(argv(), { PENNYLANE_API_KEY: 'k', PENNYLANE_MCP_UPLOAD_DIRS: ['/tmp/a', 'rel'].join(path.delimiter) }, '1');
  assert.deepEqual(c.uploadDirs, ['/tmp/a', path.resolve('rel')]);
  assert.deepEqual(parseConfig(argv(), { PENNYLANE_API_KEY: 'k' }, '1').uploadDirs, []);
});
