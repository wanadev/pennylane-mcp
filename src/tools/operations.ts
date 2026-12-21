import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server';
import type { CatalogEntry } from '../catalog.js';
import type { PennylaneClient } from '../client.js';
import { errorResult, okResult } from '../format.js';
import { executeOperation } from './execute.js';

/** Full mode: one MCP tool per Pennylane operation. */
export function registerOperationTools(
  server: McpServer,
  client: PennylaneClient,
  ops: readonly CatalogEntry[],
  maxResultChars: number,
): number {
  for (const op of ops) {
    server.registerTool(
      op.name,
      {
        title: op.title,
        description: op.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(op.inputSchema),
        annotations: op.annotations,
        _meta: { 'pennylane/toolset': op.toolset, 'pennylane/endpoint': `${op.method} ${op.path}` },
      },
      async (args, ctx) => {
        try {
          const data = await executeOperation(client, op, args, { signal: ctx.mcpReq.signal });
          return okResult(data, maxResultChars);
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }
  return ops.length;
}
