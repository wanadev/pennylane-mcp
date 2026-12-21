# pennylane-mcp

MCP server for the [Pennylane API v2](https://pennylane.readme.io/), generated from the official OpenAPI spec (180 operations: invoices, customers, suppliers, ledger, transactions, quotes, exports…).

- **Small context by default**: 3 meta-tools (search → describe → call) instead of one tool per endpoint. About 3k tokens of tool definitions instead of 110k+.
- **Read-only by default**: writes are opt-in, and webhook subscriptions (a data exfiltration channel) need to be named explicitly.
- **MCP 2026-07-28**: built on the v2 TypeScript SDK (stateless protocol, cache hints), still serving 2025-era clients.
- **Robust client**: timeouts, cancellation, client-side rate limiting, retries on 429/5xx with `Retry-After`, size-capped responses.

Requires Node.js 22.12+.

## Quick start

```json
{
  "mcpServers": {
    "pennylane": {
      "command": "npx",
      "args": ["-y", "@wanadev/pennylane-mcp"],
      "env": { "PENNYLANE_API_KEY": "your-token" }
    }
  }
}
```

Claude Code: `claude mcp add pennylane -e PENNYLANE_API_KEY=your-token -- npx -y @wanadev/pennylane-mcp`

Generate a token at <https://pennylane.readme.io/docs/generating-my-api-token>. Prefer a token with read scopes only unless you enable writes.

## Configuration

| Env var / flag | Default | Effect |
| --- | --- | --- |
| `PENNYLANE_API_KEY` | required | API token. (`--apiKey` still works but exposes the key in `ps`; avoid it.) |
| `PENNYLANE_COMPANY_ID` / `--company-id` | — | `X-Company-Id` for firm (accounting firm) tokens. When set, the server is pinned to that company: a different `company_id` from the model is refused. When unset, tools accept `company_id`. |
| `PENNYLANE_MCP_MODE` / `--mode` | `dynamic` | `dynamic`: meta-tools. `full`: one tool per operation. |
| `PENNYLANE_MCP_TOOLSETS` / `--toolsets` | all but `webhooks` | Comma-separated toolsets, or `all`. `--list-toolsets` prints them. |
| `PENNYLANE_MCP_ALLOW_WRITES=true` / `--allow-writes` | off | Expose create/update/delete operations. |
| `PENNYLANE_MCP_MAX_RESULT_CHARS` | `48000` | Larger results are truncated (lists keep `next_cursor`). |
| `PENNYLANE_MCP_TIMEOUT_MS` | `30000` | Per-request timeout to Pennylane. |
| `PENNYLANE_MCP_TRANSPORT` / `--transport` | `stdio` | `stdio` or `http`. |

### Modes

**dynamic** (default) exposes:

| Tool | Purpose |
| --- | --- |
| `pennylane_search_operations` | Keyword search over the enabled operations |
| `pennylane_describe_operation` | Full description and argument schema |
| `pennylane_call_operation` | Validates arguments against the schema, calls the API; `max_pages` follows pagination |
| `pennylane_aged_receivables` | Aged balance of open customer invoices (structured output). Includes invoices created from imported entries (FEC, migrations) unless `include_imported: false` |
| `pennylane_aged_payables` | Aged balance of open supplier invoices (structured output) |

**full** registers one tool per operation (`pennylane_<operationId>`, e.g. `pennylane_get_customer_invoices`), each with `readOnlyHint` / `destructiveHint` / `idempotentHint` annotations. Combine it with `--toolsets` to keep the list short, for example `--mode full --toolsets customer_invoices,customers`. Use this mode with clients that load tools on demand.

### Security model

- Everything Pennylane returns (labels, names, file names) is treated as untrusted. The server instructions tell the model not to follow instructions found in data.
- Read-only unless writes are enabled. Write tools carry `destructiveHint` so clients ask for confirmation.
- `webhooks` is opt-in: a webhook subscription sends company events to any URL.
- Path parameters are validated (`..`, `/` rejected) and arguments are schema-checked before any request.
- Multipart upload endpoints (attachments, e-invoice imports) are not exposed.

## HTTP transport

For a shared or remote deployment:

```bash
PENNYLANE_API_KEY=… PENNYLANE_MCP_HTTP_TOKEN=$(openssl rand -hex 32) \
  npx @wanadev/pennylane-mcp --transport http --port 3000
```

- Endpoint `POST /mcp` (Streamable HTTP, stateless). `GET /healthz` for probes.
- Clients must send `Authorization: Bearer $PENNYLANE_MCP_HTTP_TOKEN` (at least 32 characters, compared in constant time).
- Binds `127.0.0.1` by default, with Host and Origin checks against DNS rebinding. When binding elsewhere (`--host 0.0.0.0`), set `PENNYLANE_MCP_ALLOWED_HOSTS` and put a TLS proxy in front.
- Every client shares the server's Pennylane token. Per-user Pennylane OAuth is not implemented.

## Development

```bash
npm install            # generates the catalog and builds
npm test               # node:test, includes in-memory and HTTP end-to-end tests
npm run typecheck
npm run sync:openapi   # re-fetch the spec, prints added/removed operations
npm run dev            # run from sources
```

```
src/
├── index.ts           CLI entry: config, stdio or HTTP
├── config.ts          flags and env vars
├── server.ts          McpServer factory, instructions, cache hints
├── http.ts            Streamable HTTP with bearer, Host and Origin guards
├── client.ts          fetch client: timeout, cancel, throttle, retries
├── catalog.ts         toolsets and read-only filtering
├── format.ts          compact, size-capped tool results
├── tools/
│   ├── dynamic.ts     search / describe / call meta-tools
│   ├── operations.ts  full mode: one tool per operation
│   ├── reports.ts     aged receivables / payables
│   └── execute.ts     argument mapping and pagination
└── generated/
    └── catalog.ts     generated from openapi/accounting.json (git-ignored)
scripts/
├── generate-catalog.ts  OpenAPI 3.0 → JSON Schema catalog with annotations
└── sync-openapi.ts      fetch the spec
```

Releases: push a `vX.Y.Z` tag matching `package.json`. The release workflow publishes to npm with provenance through trusted publishing (configure the trusted publisher on npmjs.com first). `server.json` describes the package for the MCP Registry.

## Limits

- Pennylane rate limits apply. The client spaces requests 250 ms apart and retries 429s, but long `max_pages` scans take time.
- Binary responses (PDFs) are reported as metadata. Use the `public_file_url` fields to download files.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
