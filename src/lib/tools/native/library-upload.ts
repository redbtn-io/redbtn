/**
 * Shared multipart upload plumbing for `upload_to_library` and
 * `save_file_to_library`, plus the size limits and per-run saved-file ledger.
 */
import type { NativeToolContext } from '../native-registry';
import { runControlRegistry } from '../../run/RunControlRegistry';
import { resolveIngestionOutcome } from './library-wait';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** Default maximum file size for `save_file_to_library` (25 MB). */
export const DEFAULT_MAX_SAVE_FILE_BYTES = 25 * 1024 * 1024;

/** Chunk size for SFTP reads larger than a single relay frame (stays under DesktopAgentSession's 8 MB cap). */
export const SFTP_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** Active byte limit for `save_file_to_library` (overridable via SAVE_FILE_TO_LIBRARY_MAX_BYTES). */
export function maxSaveFileBytes(): number {
  const raw = Number(process.env.SAVE_FILE_TO_LIBRARY_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_SAVE_FILE_BYTES;
}

export function getLibraryBaseUrl(): string {
  return process.env.WEBAPP_URL || 'http://localhost:3000';
}

export function buildLibraryUploadHeaders(context: NativeToolContext): Record<string, string> {
  // Multipart fetch — do NOT set Content-Type, fetch generates the boundary.
  const headers: Record<string, string> = {};

  const authToken =
    (context?.state?.authToken as string | undefined) ||
    (context?.state?.data?.authToken as string | undefined);
  const userId =
    (context?.state?.userId as string | undefined) ||
    (context?.state?.data?.userId as string | undefined);
  const internalKey = process.env.INTERNAL_SERVICE_KEY;

  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  if (userId) headers['X-User-Id'] = userId;
  if (internalKey) headers['X-Internal-Key'] = internalKey;

  return headers;
}

/** Platform-pinned environment id from run state (never model-chosen). */
export function resolvePinnedEnvironmentId(state: AnyObject | undefined): string {
  const candidates = [
    state?.data?.ws?.environmentId,
    state?.data?.environmentId,
    state?.parameters?.environmentId,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

export interface UploadBufferParams {
  libraryId: string;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  wait?: boolean;
  waitTimeoutMs?: number;
}

export type UploadBufferResult =
  | {
      ok: true;
      documentId: string | null;
      doc: AnyObject;
      payload: Record<string, unknown>;
      isError: boolean;
    }
  | {
      ok: false;
      error: string;
      status?: number;
    };

/**
 * Upload raw bytes to `POST /api/v1/libraries/:libraryId/upload` (multipart)
 * and resolve deferred ingestion per `wait` / `waitTimeoutMs`.
 */
export async function uploadBufferToLibrary(
  params: UploadBufferParams,
  context: NativeToolContext,
): Promise<UploadBufferResult> {
  const baseUrl = getLibraryBaseUrl();
  const url = `${baseUrl}/api/v1/libraries/${encodeURIComponent(params.libraryId)}/upload`;
  const headers = buildLibraryUploadHeaders(context);

  try {
    const formData = new FormData();
    const blob = new Blob([new Uint8Array(params.buffer)], { type: params.mimeType });
    formData.append('file', blob, params.filename);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      let errBody = '';
      try {
        errBody = await response.text();
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        error:
          `Library upload API ${response.status} ${response.statusText}` +
          (errBody ? `: ${errBody.slice(0, 200)}` : ''),
        status: response.status,
      };
    }

    const data = (await response.json()) as AnyObject;
    const doc = (data?.document as AnyObject) ?? {};
    const { payload, isError } = await resolveIngestionOutcome(
      doc,
      { wait: params.wait, waitTimeoutMs: params.waitTimeoutMs },
      baseUrl,
      params.libraryId,
      headers,
    );
    return {
      ok: true,
      documentId: (doc.documentId as string | undefined) ?? null,
      doc,
      payload,
      isError,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Run-scoped saved-file ledger (surfaces saved files to post-agent steps) ─

export interface SavedLibraryFile {
  documentId: string | null;
  name: string;
  size: number;
  mimeType: string;
  libraryId: string;
}

type RunControlWithSavedFiles = ReturnType<typeof runControlRegistry.get> & {
  savedLibraryFiles?: SavedLibraryFile[];
};

export function recordSavedLibraryFile(
  runId: string | null | undefined,
  file: SavedLibraryFile,
): void {
  if (!runId) return;
  const ctx = runControlRegistry.get(runId) as RunControlWithSavedFiles | undefined;
  if (!ctx) return;
  if (!ctx.savedLibraryFiles) ctx.savedLibraryFiles = [];
  ctx.savedLibraryFiles.push(file);
}

export function listSavedLibraryFiles(
  runId: string | null | undefined,
): SavedLibraryFile[] {
  if (!runId) return [];
  const ctx = runControlRegistry.get(runId) as RunControlWithSavedFiles | undefined;
  return ctx?.savedLibraryFiles ? [...ctx.savedLibraryFiles] : [];
}
