import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CatalogEntry } from '../catalog.js';
import { PennylaneApiError, type PennylaneClient } from '../client.js';
import { errorResult, okResult } from '../format.js';
import { companyIdInput } from './shared.js';

/** Pennylane's limit for file attachments. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

type FileType = 'pdf' | 'png' | 'jpeg' | 'gif' | 'tiff' | 'bmp' | 'xml';

const MIME: Record<FileType, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
  xml: 'application/xml',
};

/** Identifies a file by its first bytes; the extension is not trusted. */
export function sniff(bytes: Uint8Array): FileType | undefined {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'pdf'; // %PDF-
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (starts(0xff, 0xd8, 0xff)) return 'jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'gif'; // GIF8
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return 'tiff';
  if (starts(0x42, 0x4d)) return 'bmp'; // BM
  let i = starts(0xef, 0xbb, 0xbf) ? 3 : 0; // UTF-8 BOM
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (bytes[i] === 0x3c) return 'xml'; // <
  return undefined;
}

const KINDS = {
  attachment: {
    path: '/file_attachments',
    types: ['pdf', 'png', 'jpeg', 'gif', 'tiff', 'bmp'] as FileType[],
    toolset: undefined as string | undefined,
  },
  supplier_e_invoice: {
    path: '/supplier_invoices/e_invoices/imports',
    types: ['pdf', 'xml'] as FileType[],
    toolset: 'supplier_invoices' as string | undefined,
  },
};
type Kind = keyof typeof KINDS;

/**
 * Resolves `requested` inside one of `roots`, following symlinks first so a
 * link cannot point outside. Refuses hidden files and folders.
 */
export async function resolveInside(requested: string, roots: readonly string[]): Promise<string> {
  if (!roots.length) throw new PennylaneApiError('No upload folder is configured (PENNYLANE_MCP_UPLOAD_DIRS).', {});
  const realRoots = await Promise.all(
    roots.map((r) =>
      realpath(r).catch(() => {
        throw new PennylaneApiError(`Upload folder ${r} does not exist.`, {});
      }),
    ),
  );
  const candidate = path.isAbsolute(requested) ? requested : path.join(realRoots[0]!, requested);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new PennylaneApiError(`File not found: ${requested}`, {});
  }
  for (const root of realRoots) {
    const rel = path.relative(root, real);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      if (rel.split(path.sep).some((part) => part.startsWith('.'))) {
        throw new PennylaneApiError('Hidden files and folders cannot be uploaded.', {});
      }
      return real;
    }
  }
  throw new PennylaneApiError(`${requested} is outside the allowed upload folders: ${roots.join(', ')}`, {});
}

async function readFile(file: string): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new PennylaneApiError(`${file} is not a regular file.`, {});
    if (stat.size === 0) throw new PennylaneApiError(`${file} is empty.`, {});
    if (stat.size > MAX_UPLOAD_BYTES) throw new PennylaneApiError(`${file} is larger than 100 MB.`, {});
    const buf = new Uint8Array(stat.size);
    await handle.read(buf, 0, stat.size, 0);
    return buf;
  } finally {
    await handle.close();
  }
}

const uploadInput = z.object({
  path: z.string().min(1).describe('File to upload: absolute, or relative to the first upload folder.'),
  kind: z
    .enum(['attachment', 'supplier_e_invoice'])
    .default('attachment')
    .describe(
      'attachment: PDF or image stored as a file attachment; its id can then be given as file_attachment_id (e.g. to ' +
        'pennylane_import_supplier_invoice). supplier_e_invoice: Factur-X PDF, UBL or CII XML imported as a supplier invoice.',
    ),
  filename: z.string().max(255).regex(/^[^\x00/\\]+$/).optional().describe('Name to store (attachment only). Default: the file name.'),
  supplier_id: z.number().int().optional().describe('Supplier of the imported e-invoice (supplier_e_invoice only).'),
  company_id: companyIdInput,
});

export function registerUploadTool(
  server: McpServer,
  client: PennylaneClient,
  ops: readonly CatalogEntry[],
  uploadDirs: readonly string[],
): number {
  const toolsets = new Set(ops.map((o) => o.toolset));
  const kinds = (Object.keys(KINDS) as Kind[]).filter((k) => {
    const t = KINDS[k].toolset;
    return !t || toolsets.has(t);
  });

  server.registerTool(
    'pennylane_upload_file',
    {
      title: 'Upload a file to Pennylane',
      description:
        `Uploads a local file from the allowed folders (${uploadDirs.join(', ')}) to Pennylane. ` +
        `Kinds available: ${kinds.join(', ')}. The file type is checked from its content. Max 100 MB. ` +
        'Only upload files the user asked for.',
      inputSchema: uploadInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: requested, kind, filename, supplier_id, company_id }, ctx) => {
      try {
        if (!kinds.includes(kind)) throw new PennylaneApiError(`Upload kind "${kind}" is not enabled on this server.`, {});
        const spec = KINDS[kind];
        const file = await resolveInside(requested, uploadDirs);
        const bytes = await readFile(file);
        const type = sniff(bytes);
        if (!type || !spec.types.includes(type)) {
          throw new PennylaneApiError(
            `${path.basename(file)} is ${type ?? 'of an unknown type'}; ${kind} accepts ${spec.types.join(', ')}.`,
            {},
          );
        }
        const name = filename ?? path.basename(file);
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: MIME[type] }), name);
        if (kind === 'attachment') {
          form.append('filename', name);
        } else if (supplier_id !== undefined) {
          form.append('invoice_options', new Blob([JSON.stringify({ supplier_id })], { type: 'application/json' }));
        }
        const res = await client.request({
          method: 'POST',
          path: spec.path,
          body: form,
          companyId: company_id,
          signal: ctx.mcpReq.signal,
        });
        return okResult(res.data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
  return 1;
}
