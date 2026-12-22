<div align="center">

# Pennylane MCP

**Give Claude, Cursor, VS Code and any MCP client safe access to your [Pennylane](https://www.pennylane.com/) accounting data.**

[![npm version](https://img.shields.io/npm/v/@wanadev/pennylane-mcp?logo=npm&color=cb3837)](https://www.npmjs.com/package/@wanadev/pennylane-mcp)
[![npm downloads](https://img.shields.io/npm/dm/@wanadev/pennylane-mcp?logo=npm)](https://www.npmjs.com/package/@wanadev/pennylane-mcp)
[![CI](https://github.com/wanadev/pennylane-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/wanadev/pennylane-mcp/actions/workflows/ci.yml)
[![npm provenance](https://img.shields.io/badge/provenance-SLSA%20v1-2ea44f?logo=sigstore)](https://www.npmjs.com/package/@wanadev/pennylane-mcp#provenance)
<br>
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-6b4fbb)](https://modelcontextprotocol.io/)
[![Pennylane API](https://img.shields.io/badge/Pennylane%20API-v2%20·%20180%20operations-00b386)](https://pennylane.readme.io/)
[![Node.js](https://img.shields.io/node/v/@wanadev/pennylane-mcp?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](tsconfig.json)
[![License: MIT](https://img.shields.io/github/license/wanadev/pennylane-mcp)](LICENSE)

[Quick start](#quick-start) · [What you can ask](#what-you-can-ask) · [Configuration](#configuration) · [Security](#security-model) · [HTTP](#http-transport) · [Development](#development)

</div>

---

An MCP server for the [Pennylane API v2](https://pennylane.readme.io/), generated from the official OpenAPI spec: invoices, customers, suppliers, ledger, bank transactions, quotes, exports, mandates… 180 operations in total.

|  |  |
| --- | --- |
| 🪶 **Small context** | 3 meta-tools (search → describe → call) and a few reports instead of one tool per endpoint: about **5k tokens** of tool definitions instead of 110k+. |
| 🔒 **Read-only by default** | Writes are opt-in. Webhook subscriptions, a data exfiltration channel, must be named explicitly. |
| 📊 **Business reports** | Aged receivables and payables, cash forecast, income statement summary with VAT, computed server-side with structured output. |
| 🏦 **Bank reconciliation** | Scored suggestions of which open invoice each bank transaction settles, ready to apply after confirmation. |
| 📎 **Uploads** | Receipts and Factur-X / UBL / CII e-invoices from allow-listed local folders (opt-in). |
| ⚡ **MCP 2026-07-28** | Built on the v2 TypeScript SDK (stateless protocol, cache hints, tool annotations), still serving 2025-era clients. |
| 🛡️ **Robust client** | Timeouts, cancellation, client-side rate limiting, retries on 429/5xx with `Retry-After`, size-capped responses. |
| ✅ **Supply chain** | Published from CI with npm trusted publishing and SLSA provenance. Four runtime dependencies, no axios. |

## Quick start

1. Generate a Pennylane API token ([guide](https://pennylane.readme.io/docs/generating-my-api-token)). Give it read scopes only unless you plan to enable writes.
2. Add the server to your client. You need Node.js 22.12 or later.

<details open>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add pennylane -e PENNYLANE_API_KEY=your-token -- npx -y @wanadev/pennylane-mcp
```

</details>

<details>
<summary><b>Claude Desktop</b></summary>

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config):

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

</details>

<details>
<summary><b>Cursor</b></summary>

Add to `~/.cursor/mcp.json`, or to `.cursor/mcp.json` in a project:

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

</details>

<details>
<summary><b>VS Code</b></summary>

Add to `.vscode/mcp.json`. VS Code prompts for the token once and stores it securely:

```json
{
  "inputs": [
    { "type": "promptString", "id": "pennylane-key", "description": "Pennylane API token", "password": true }
  ],
  "servers": {
    "pennylane": {
      "command": "npx",
      "args": ["-y", "@wanadev/pennylane-mcp"],
      "env": { "PENNYLANE_API_KEY": "${input:pennylane-key}" }
    }
  }
}
```

</details>

<details>
<summary><b>Accounting firm token (several companies)</b></summary>

Pin the server to one company with `PENNYLANE_COMPANY_ID`:

```json
"env": { "PENNYLANE_API_KEY": "your-firm-token", "PENNYLANE_COMPANY_ID": "123456" }
```

Leave it unset to let the model pass `company_id` per call.

</details>

## What you can ask

> *"Which customer invoices are more than 60 days overdue? Group them by customer."*
>
> *"Show me our aged payables as of December 31st."*
>
> *"List last week's bank transactions that aren't matched to an invoice."*
>
> *"Quelles factures fournisseurs de plus de 1 000 € avons-nous reçues ce mois-ci ?"*
>
> *"What's the trial balance for fiscal year 2026?"*
>
> *"Will we run short of cash in the next three months?"*
>
> *"Summarise our first half: revenue, net result and VAT due, compared with last year."*
>
> *"Match last month's unreconciled bank transactions to invoices. Show me before applying anything."*
>
> *"Upload the PDF receipts in my Downloads/receipts folder."*

In the default mode, the model finds the right endpoint by itself:

```mermaid
sequenceDiagram
    participant M as Model
    participant S as pennylane-mcp
    participant P as Pennylane API
    M->>S: pennylane_search_operations("overdue customer invoices")
    S-->>M: get_customer_invoices, …
    M->>S: pennylane_describe_operation("get_customer_invoices")
    S-->>M: argument schema (filters, cursor, limit)
    M->>S: pennylane_call_operation(name, arguments, max_pages)
    S->>P: GET /api/external/v2/customer_invoices (validated, throttled, retried)
    P-->>S: JSON pages
    S-->>M: compact result, truncated if too large
```

## Configuration

| Env var / flag | Default | Effect |
| --- | --- | --- |
| `PENNYLANE_API_KEY` | **required** | API token. (`--apiKey` still works but exposes the key in `ps`; avoid it.) |
| `PENNYLANE_COMPANY_ID` / `--company-id` | none | `X-Company-Id` for firm tokens. When set, the server is pinned to that company and refuses a different `company_id` from the model. When unset, tools accept `company_id`. |
| `PENNYLANE_MCP_MODE` / `--mode` | `dynamic` | `dynamic`: meta-tools. `full`: one tool per operation. |
| `PENNYLANE_MCP_TOOLSETS` / `--toolsets` | all but `webhooks` | Comma-separated toolsets, or `all`. `--list-toolsets` prints them. |
| `PENNYLANE_MCP_ALLOW_WRITES=true` / `--allow-writes` | off | Expose create, update and delete operations. |
| `PENNYLANE_MCP_MAX_RESULT_CHARS` | `48000` | Larger results are truncated (lists keep `next_cursor`). |
| `PENNYLANE_MCP_TIMEOUT_MS` | `30000` | Per-request timeout to Pennylane. |
| `PENNYLANE_MCP_TRANSPORT` / `--transport` | `stdio` | `stdio` or `http`. |
| `PENNYLANE_MCP_UPLOAD_DIRS` / `--upload-dirs` | none | Folders `pennylane_upload_file` may read, separated by `:` (`;` on Windows). Needs writes enabled. |

### Modes

**`dynamic`** (default) exposes three meta-tools and the reports:

| Tool | Purpose |
| --- | --- |
| `pennylane_search_operations` | Keyword search over the enabled operations |
| `pennylane_describe_operation` | Full description and argument schema |
| `pennylane_call_operation` | Validates arguments against the schema, then calls the API; `max_pages` follows pagination |
| `pennylane_aged_receivables` | Aged balance of open customer invoices (structured output). Includes invoices created from imported entries (FEC, migrations) unless `include_imported: false` |
| `pennylane_aged_payables` | Aged balance of open supplier invoices (structured output) |
| `pennylane_cash_forecast` | Week-by-week cash projection per currency: bank balances plus open invoices on their deadlines, with the lowest projected balance |
| `pennylane_financial_summary` | Income statement summary for a period from the trial balance (French chart of accounts): results, payroll, VAT collected and deductible, groups 60-79, change versus the previous year |
| `pennylane_suggest_matches` | Bank reconciliation: scored invoice candidates for each transaction, with the call that records the match. Never matches by itself |
| `pennylane_upload_file` | Only with writes and `PENNYLANE_MCP_UPLOAD_DIRS`: uploads a file attachment or imports a supplier e-invoice |

The report and reconciliation tools are also registered in `full` mode.

**`full`** registers one tool per operation (`pennylane_<operationId>`, e.g. `pennylane_get_customer_invoices`), each with `readOnlyHint`, `destructiveHint` and `idempotentHint` annotations. Combine it with `--toolsets` to keep the list short, for example `--mode full --toolsets customer_invoices,customers`. Use this mode with clients that load tools on demand.

| Setup | Tools | Approx. context |
| --- | ---: | ---: |
| `dynamic` (default) | 8 | ~5k tokens |
| `full`, read-only | 101 | ~39k tokens |
| `full --toolsets all --allow-writes` | 181 | ~117k tokens |

<details>
<summary><b>Toolsets</b></summary>

`bank_accounts` · `bank_establishments` · `billing_email_templates` · `billing_subscriptions` · `categories` · `category_groups` · `changelogs` · `commercial_documents` · `company` · `customer_invoice_templates` · `customer_invoices` · `customers` · `exports` · `file_attachments` · `fiscal_years` · `journals` · `ledger_accounts` · `ledger_entries` · `ledger_entry_lines` · `mandates` · `numberings` · `pa_registrations` · `products` · `purchase_requests` · `quotes` · `supplier_invoices` · `suppliers` · `transactions` · `trial_balance` · `users` · `webhooks` (opt-in)

Run `npx @wanadev/pennylane-mcp --list-toolsets` for the list matching your installed version.

</details>

## Security model

- **Untrusted data.** Everything Pennylane returns (labels, names, file names) is treated as untrusted. The server instructions tell the model not to follow instructions found in data.
- **Read-only unless enabled.** Write tools carry `destructiveHint`, so clients ask for confirmation.
- **No silent exfiltration.** `webhooks` is opt-in: a webhook subscription sends company events to any URL.
- **Validated input.** Path parameters are checked (`..` and `/` rejected) and arguments are schema-checked before any request.
- **Confirm before matching.** `pennylane_suggest_matches` only proposes; recording a match is a separate write call.
- **Contained uploads.** `pennylane_upload_file` exists only with writes and explicit upload folders. Paths are resolved through symlinks and must stay inside those folders, hidden files are refused, and the file type is read from the content, not the extension. Other multipart endpoints are not exposed.

Found a vulnerability? Please report it privately through [GitHub security advisories](https://github.com/wanadev/pennylane-mcp/security/advisories/new) rather than in a public issue.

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

## Limits

- Pennylane rate limits apply. The client spaces requests 250 ms apart and retries 429s, but long `max_pages` scans take time.
- Binary responses (PDFs) are reported as metadata. Use the `public_file_url` fields to download files.

## Development

```bash
npm install            # generates the catalog and builds
npm test               # node:test, includes in-memory and HTTP end-to-end tests
npm run typecheck
npm run sync:openapi   # re-fetch the spec, prints added/removed operations
npm run dev            # run from sources
```

<details>
<summary><b>Project layout</b></summary>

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
│   ├── forecast.ts    cash forecast
│   ├── financials.ts  income statement and VAT summary
│   ├── reconcile.ts   bank reconciliation suggestions
│   ├── upload.ts      file attachments and e-invoice imports
│   ├── shared.ts      amounts, dates, open invoices, pagination
│   └── execute.ts     argument mapping and pagination
└── generated/
    └── catalog.ts     generated from openapi/accounting.json (git-ignored)
scripts/
├── generate-catalog.ts  OpenAPI 3.0 → JSON Schema catalog with annotations
└── sync-openapi.ts      fetch the spec
```

</details>

**Releasing:** push a `vX.Y.Z` tag matching `package.json`. The release workflow publishes to npm with provenance through trusted publishing, after approval in the `npm` environment. `server.json` describes the package for the MCP Registry.

Issues and pull requests are welcome. See [CHANGELOG.md](CHANGELOG.md) for the release history.

## License

[MIT](LICENSE) © [Wanadev](https://www.wanadev.fr/)

<sub>Not affiliated with or endorsed by Pennylane.</sub>
