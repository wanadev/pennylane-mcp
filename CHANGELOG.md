# Changelog

## 0.4.0

### Breaking

- **Read-only by default.** Create/update/delete operations need `--allow-writes` or `PENNYLANE_MCP_ALLOW_WRITES=true`.
- **Dynamic mode by default.** The server exposes `pennylane_search_operations`, `pennylane_describe_operation` and `pennylane_call_operation` instead of one tool per operation (about 3k tokens of tool definitions instead of about 110k). The previous behaviour is `--mode full`.
- **`webhooks` toolset is opt-in.** Webhook subscriptions can send company events to any URL; enable them with `--toolsets all` or by name.
- Entry point is `build/index.js`. Tool argument for the X-Company-Id header is `company_id`.
- Multipart upload operations are no longer exposed (they could not work: the server sent JSON).
- `--apiKey` is hidden and prints a warning; use `PENNYLANE_API_KEY`.

### Added

- MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.6), protocol revision 2026-07-28, with 2025-era clients still served.
- Tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every operation.
- `--toolsets` / `PENNYLANE_MCP_TOOLSETS` and `--list-toolsets`.
- Firm tokens: `PENNYLANE_COMPANY_ID` / `--company-id` sends `X-Company-Id`. When set, the server is pinned to that company and refuses another `company_id`.
- Reports with structured output: `pennylane_aged_receivables`, `pennylane_aged_payables`.
- `max_pages` on `pennylane_call_operation` to follow cursor pagination.
- Streamable HTTP transport (`--transport http`): bearer token, Host/Origin checks, loopback bind by default, `/healthz`.
- Server instructions (pagination, filters, untrusted data) and `tools/list` cache hints.
- Tests (node:test, in-memory and HTTP end-to-end), CI, npm trusted publishing with provenance, Dependabot, `server.json` for the MCP Registry.

### Changed

- HTTP client on `fetch` (axios removed): per-request timeout, MCP cancellation, 250 ms request spacing, retries on 429/502/503/504 honouring `Retry-After` (POST is only replayed after a 429).
- Compact JSON results capped at `PENNYLANE_MCP_MAX_RESULT_CHARS`; truncated list pages withhold `next_cursor` so the model does not skip items.
- Generator emits a JSON Schema catalog (`scripts/generate-catalog.ts`) instead of Zod source; arguments are validated before any request.
- Path parameters reject `.`, `..` and `/`.
- `npm run sync:openapi` lists added and removed operations.

### Pennylane API (spec synced 2026-12-21, 180 operations)

- New: `GET /customer_invoices/{id}/installments`, `PUT /customer_invoices/{id}/installments/{id}/mark_as_paid`, `GET` and `POST /customer_invoices/{id}/comments`.
- Removed upstream: `POST /ledger_attachments`.
- `GET /customer_invoices` now leaves out invoices created from imported accounting entries (FEC, journal imports, migrations) unless `include_invoices_created_from_ledger_entries=true`. `pennylane_aged_receivables` sets it by default (`include_imported`).
- New fields: `custom_fields` on customer invoices, quotes, commercial documents and billing subscriptions; `email_status`, `seller_identifiers`, `electronic_billing_address` on customer invoices; `quantity`/`unit` on ledger entry lines; `ean_code` on products and invoice lines; `bic` on suppliers; ledger account number on customers and suppliers; `customer`/`supplier` on ledger accounts; `enabled` on ledger account updates; `kind` on category groups; `trade_name` on `/me`.
- New filters and params: `self_billed` filter on customer invoices, `include=invoice_lines` on supplier invoices, `filter` on ledger entry and ledger entry line changelogs, `rank`/`section_rank` sorts on invoice lines.
- VAT rates `FR_21_construction` and `ES_000_NS`.
- Deprecated upstream: `e_invoicing.source_file_url` on supplier invoices, replaced by `source_file_url`.
