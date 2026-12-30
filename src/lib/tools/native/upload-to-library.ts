/**
 * Upload To Library — Native Library Tool
 *
 * Uploads a binary file (base64-encoded) to a Knowledge Library via the
 * webapp API (`POST /api/v1/libraries/:libraryId/upload`, multipart).
 *
 * Spec: TOOL-HANDOFF.md §4.4
 *   - inputs: libraryId (required), fileBase64 (required), filename (required), mimeType (required)
 *   - output: { documentId, chunks: number }
 *
 * For text-only ingestion, prefer `add_document` with `content`. This tool
 * is the dedicated path for binary files (pdf/docx/png/etc.) where the
 * webapp does the parsing + OCR + indexing.
 *
 * Functionally a focused subset of `add_document` (binary path only). Kept
 * separate so agents have a clear "I have a file" entry point that requires
 * only the four binary fields.
 */

import { changes } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeToolContext,
  NativeMcpResult,
} from '../native-registry';
import { WAIT_SCHEMA_PROPERTIES } from './library-wait';
import { uploadBufferToLibrary } from './library-upload';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface UploadToLibraryArgs {
  libraryId: string;
  fileBase64: string;
  filename: string;
  mimeType: string;
  wait?: boolean;
  waitTimeoutMs?: number;
}

const uploadToLibraryTool: NativeToolDefinition = {
  annotations: changes(),
  description:
    'Upload a binary file (base64) to a Knowledge Library. The webapp parses, chunks, and embeds the file. Use for pdf/docx/png/csv/etc. For plain text ingestion, prefer `add_document`.',
  server: 'library',
  inputSchema: {
    type: 'object',
    properties: {
      libraryId: {
        type: 'string',
        description: 'Library id to upload into.',
      },
      fileBase64: {
        type: 'string',
        description: 'Base64-encoded file contents.',
      },
      filename: {
        type: 'string',
        description: 'Filename including extension (used for parser dispatch).',
      },
      mimeType: {
        type: 'string',
        description: 'MIME type, e.g. "application/pdf" or "image/png".',
      },
      ...WAIT_SCHEMA_PROPERTIES,
    },
    required: ['libraryId', 'fileBase64', 'filename', 'mimeType'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<UploadToLibraryArgs>;
    const libraryId =
      typeof args.libraryId === 'string' ? args.libraryId.trim() : '';
    const filename = typeof args.filename === 'string' ? args.filename : '';
    const mimeType = typeof args.mimeType === 'string' ? args.mimeType : '';
    const fileBase64 =
      typeof args.fileBase64 === 'string' ? args.fileBase64 : '';

    if (!libraryId || !filename || !mimeType || !fileBase64) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error:
                'libraryId, fileBase64, filename, and mimeType are all required',
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    let buffer: Buffer;
    try {
      buffer = Buffer.from(fileBase64, 'base64');
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error:
                'Failed to decode fileBase64: ' +
                (err instanceof Error ? err.message : String(err)),
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    const uploaded = await uploadBufferToLibrary(
      {
        libraryId,
        buffer,
        filename,
        mimeType,
        wait: args.wait,
        waitTimeoutMs: args.waitTimeoutMs,
      },
      context,
    );

    if (!uploaded.ok) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              uploaded.status !== undefined
                ? { error: uploaded.error, status: uploaded.status }
                : { error: uploaded.error },
            ),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(uploaded.payload) }],
      ...(uploaded.isError ? { isError: true } : {}),
    };
  },
};

export default uploadToLibraryTool;
module.exports = uploadToLibraryTool;
