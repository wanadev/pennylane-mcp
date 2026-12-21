import type { CallToolResult } from '@modelcontextprotocol/server';
import { PennylaneApiError } from './client.js';

/** ~12k tokens; beyond that a single tool result crowds out the conversation. */
export const DEFAULT_MAX_RESULT_CHARS = 48_000;

/**
 * Serialises an API payload compactly. When it is too large, list pages keep
 * their pagination fields and as many items as fit, with a note telling the
 * model how to get the rest.
 */
export function formatPayload(data: unknown, maxChars = DEFAULT_MAX_RESULT_CHARS): string {
  const full = JSON.stringify(data);
  if (full === undefined) return 'null';
  if (full.length <= maxChars) return full;

  const page = data as { items?: unknown[] } | null;
  if (page && typeof page === 'object' && Array.isArray(page.items)) {
    const items = page.items;
    let lo = 0;
    let hi = items.length;
    // Largest prefix of items that fits.
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = JSON.stringify({ ...page, items: items.slice(0, mid) });
      if (candidate.length + 200 <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    // The cursor points past the dropped items: handing it out would make the model skip them.
    const truncated = {
      ...page,
      items: items.slice(0, lo),
      has_more: true,
      next_cursor: null,
      _truncated: {
        returned_items: lo,
        page_items: items.length,
        hint:
          'Result truncated to fit the context and the cursor was withheld because it would skip the dropped items. ' +
          'Repeat the request with a smaller `limit` (or fewer pages), add a `filter`, or fetch single records by id.',
      },
    };
    return JSON.stringify(truncated);
  }

  return `${full.slice(0, maxChars)}…\n[truncated: ${full.length} characters in total. Narrow the request with filters or fetch single records.]`;
}

export function okResult(data: unknown, maxChars?: number): CallToolResult {
  return { content: [{ type: 'text', text: formatPayload(data, maxChars) }] };
}

/** Tool-level error the model can read and act on (not a protocol error). */
export function errorResult(err: unknown): CallToolResult {
  let text: string;
  if (err instanceof PennylaneApiError) {
    text = err.status ? `Pennylane HTTP ${err.status}: ${err.message}` : err.message;
    if (err.status === 429) text += ' — rate limited, wait before retrying.';
    if (err.details !== undefined) text += `\n${formatPayload(err.details, 4_000)}`;
  } else {
    text = err instanceof Error ? err.message : String(err);
  }
  return { isError: true, content: [{ type: 'text', text }] };
}
