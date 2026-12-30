/**
 * Save File To Library — Native Workspace/Library Tool
 *
 * Reads a regular file from inside the platform-pinned workspace environment
 * (after resolving `..` and symlinks on the remote side) and uploads it to a
 * Knowledge Library via the shared multipart upload helper.
 *
 * Security invariants:
 *   - `environmentId` is pinned by the platform from run state; the model never
 *     chooses it (overwritten in NativeToolRegistry.callTool and read only from
 *     state here).
 *   - Only regular files under the workspace root after remote symlink and `..`
 *     resolution are allowed. Directories, pipes, sockets, devices, dangling
 *     symlinks, and paths escaping the workspace are refused.
 *   - File size is checked via SFTP stat BEFORE reading, against
 *     `maxSaveFileBytes()` (25 MB by default).
 *   - Capability gate checks BOTH `exec:execute` on the pinned environment and
 *     `knowledge:write` on `libraryId`.
 */

import { changes } from '../tool-annotations';
import * as path from 'path';
import type {
  NativeToolDefinition,
  NativeToolContext,
  NativeMcpResult,
} from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import { guessMimeTypeFromFilename } from './_mime';
import {
  DEFAULT_MAX_SAVE_FILE_BYTES,
  SFTP_READ_CHUNK_BYTES,
  maxSaveFileBytes,
  resolvePinnedEnvironmentId,
  uploadBufferToLibrary,
  recordSavedLibraryFile,
} from './library-upload';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

const RESOLVE_TIMEOUT_MS = 15_000;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function toolError(code: string, message: string, extra?: AnyObject): NativeMcpResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message, code, isError: true, ...extra }),
      },
    ],
    isError: true,
  };
}

function isUnderWorkspace(resolvedPath: string, resolvedRoot: string): boolean {
  const prefix = resolvedRoot === '/' ? '/' : `${resolvedRoot}/`;
  return resolvedPath.startsWith(prefix);
}

const saveFileToLibraryTool: NativeToolDefinition = {
  annotations: changes(),
  description:
    'Save a regular file from the current workspace into a Knowledge Library. ' +
    'Only regular files inside the workspace directory are allowed (symlinks and .. are resolved on the remote side). ' +
    `Files up to ${Math.round(DEFAULT_MAX_SAVE_FILE_BYTES / (1024 * 1024))} MB are accepted. ` +
    'Returns { documentId, name, size, mimeType, libraryId } without waiting for background indexing.',
  server: 'library',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Path to the file inside the workspace (relative to /workspace, or absolute under /workspace).',
      },
      libraryId: {
        type: 'string',
        description: 'Target Knowledge Library id.',
      },
      title: {
        type: 'string',
        description:
          'Optional display filename for the uploaded document. Defaults to the last segment of `path`.',
      },
    },
    required: ['path', 'libraryId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const rawPath = typeof rawArgs?.path === 'string' ? rawArgs.path.trim() : '';
    const libraryId = typeof rawArgs?.libraryId === 'string' ? rawArgs.libraryId.trim() : '';
    const rawTitle = rawArgs?.title;

    if (!rawPath) {
      return toolError('VALIDATION', 'path is required and must be a non-empty string');
    }
    if (rawPath.includes('\0')) {
      return toolError('VALIDATION', 'path must not contain NUL bytes');
    }
    if (!libraryId) {
      return toolError('VALIDATION', 'libraryId is required and must be a non-empty string');
    }
    if (rawTitle !== undefined && typeof rawTitle !== 'string') {
      return toolError('VALIDATION', 'title must be a string when provided');
    }
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (title.includes('\0')) {
      return toolError('VALIDATION', 'title must not contain NUL bytes');
    }

    // Platform-pinned only: never read args.environmentId from the model.
    const environmentId = resolvePinnedEnvironmentId(context?.state);
    if (!environmentId) {
      return toolError(
        'NO_ENVIRONMENT',
        'save_file_to_library requires a pinned workspace environment',
      );
    }

    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError(
        'NO_USER',
        'save_file_to_library requires a userId in graph state',
      );
    }

    // ── Load environment + acquire pooled session ─────────────────────────
    let env: AnyObject;
    let sshKey: string;
    try {
      const resolved = await loadAndResolveEnvironment(environmentId, userId);
      env = resolved.env as AnyObject;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      return toolError(code, err instanceof Error ? err.message : String(err), { environmentId });
    }

    let session;
    try {
      session = await environmentManager.acquire(env as never, sshKey, userId);
    } catch (err: unknown) {
      return toolError(
        'ENV_ACQUIRE_FAILED',
        `Failed to acquire environment session: ${err instanceof Error ? err.message : String(err)}`,
        { environmentId },
      );
    }

    // ── Lexical workspace containment check ───────────────────────────────
    const rawRoot =
      (typeof context?.state?.data?.workingDir === 'string' && context.state.data.workingDir.trim()) ||
      (typeof context?.state?.parameters?.workingDir === 'string' && context.state.parameters.workingDir.trim()) ||
      (typeof env?.workingDir === 'string' && env.workingDir.trim()) ||
      '/workspace';
    const workspaceRoot = path.posix.resolve('/', rawRoot);
    const candidate = path.posix.isAbsolute(rawPath)
      ? path.posix.resolve(rawPath)
      : path.posix.resolve(workspaceRoot, rawPath);

    if (!isUnderWorkspace(candidate, workspaceRoot)) {
      return toolError(
        'PATH_OUTSIDE_WORKSPACE',
        `Refused: "${rawPath}" is outside the workspace directory "${workspaceRoot}". Only regular files inside the workspace can be saved.`,
      );
    }

    // ── Remote canonical path + symlink + regular-file verification ───────
    const resolveCmd =
      `r=$(realpath ${shellQuote(workspaceRoot)} 2>/dev/null || readlink -f ${shellQuote(workspaceRoot)} 2>/dev/null) || exit 11; ` +
      `t=${shellQuote(candidate)}; ` +
      `if [ ! -e "$t" ]; then [ -L "$t" ] && exit 16 || exit 12; fi; ` +
      `rt=$(realpath "$t" 2>/dev/null || readlink -f "$t" 2>/dev/null) || exit 13; ` +
      `if [ -f "$rt" ]; then k=file; elif [ -d "$rt" ]; then k=dir; else k=other; fi; ` +
      `printf '%s\\0%s\\0%s' "$r" "$rt" "$k"`;

    let execRes;
    try {
      execRes = await session.exec(resolveCmd, {
        timeout: RESOLVE_TIMEOUT_MS,
        abortSignal: context?.abortSignal ?? undefined,
      });
    } catch (err: unknown) {
      return toolError(
        'PATH_RESOLVE_FAILED',
        `Failed to inspect "${rawPath}" on remote environment: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (execRes.exitCode === 12) {
      return toolError('NOT_FOUND', `File not found: "${rawPath}"`);
    }
    if (execRes.exitCode === 16) {
      return toolError(
        'NOT_REGULAR_FILE',
        `Refused: "${rawPath}" is a broken symbolic link. Only regular files inside the workspace can be saved.`,
      );
    }
    if (execRes.exitCode === 11) {
      return toolError(
        'PATH_RESOLVE_FAILED',
        `Workspace directory "${workspaceRoot}" could not be resolved on the remote environment.`,
      );
    }
    if (execRes.exitCode !== 0) {
      const detail = String(execRes.stderr || execRes.stdout || '').trim().slice(0, 200);
      return toolError(
        'PATH_RESOLVE_FAILED',
        `Could not resolve "${rawPath}" on the remote environment${detail ? `: ${detail}` : ''}`,
      );
    }

    const parts = execRes.stdout.split('\0');
    if (parts.length !== 3 || !parts[0].startsWith('/') || !parts[1].startsWith('/')) {
      return toolError('PATH_RESOLVE_FAILED', `Unexpected path resolution output for "${rawPath}"`);
    }
    const realRoot = path.posix.resolve(parts[0]);
    const realTarget = path.posix.resolve(parts[1]);
    const kind = parts[2];

    if (!isUnderWorkspace(realTarget, realRoot)) {
      return toolError(
        'PATH_OUTSIDE_WORKSPACE',
        `Refused: "${rawPath}" resolves to "${realTarget}", which is outside the workspace directory "${realRoot}". Only regular files inside the workspace can be saved.`,
      );
    }
    if (kind !== 'file') {
      const what = kind === 'dir' ? 'a directory' : 'not a regular file';
      return toolError(
        'NOT_REGULAR_FILE',
        `Refused: "${rawPath}" is ${what}. Only regular files can be saved to a library.`,
      );
    }

    // ── Check size BEFORE reading ─────────────────────────────────────────
    const limit = maxSaveFileBytes();
    let st;
    try {
      st = await session.sftpStat(realTarget);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_STAT_FAILED';
      return toolError(code, `Failed to stat "${rawPath}": ${msg}`);
    }

    if (!st.isFile || st.isDirectory || st.isSymbolicLink) {
      return toolError(
        'NOT_REGULAR_FILE',
        `Refused: "${rawPath}" is not a regular file. Only regular files can be saved to a library.`,
      );
    }
    if (typeof st.size === 'number' && st.size > limit) {
      return toolError(
        'TOO_LARGE',
        `Refused: "${rawPath}" is ${st.size} bytes, which exceeds the ${limit}-byte (${Math.round(limit / (1024 * 1024))} MB) limit.`,
        { size: st.size, limit },
      );
    }

    // ── Read file via SFTP (chunked for files over a single relay frame) ──
    let buffer: Buffer;
    try {
      if (st.size <= SFTP_READ_CHUNK_BYTES) {
        buffer = await session.sftpRead(realTarget);
      } else {
        const chunks: Buffer[] = [];
        let offset = 0;
        while (offset < st.size) {
          const length = Math.min(SFTP_READ_CHUNK_BYTES, st.size - offset);
          const chunk = await session.sftpRead(realTarget, { offset, length });
          if (chunk.length === 0) break;
          chunks.push(chunk);
          offset += chunk.length;
          if (offset > limit) {
            return toolError(
              'TOO_LARGE',
              `Refused: "${rawPath}" exceeded the ${limit}-byte limit while reading.`,
              { size: offset, limit },
            );
          }
        }
        buffer = Buffer.concat(chunks);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_READ_FAILED';
      return toolError(code, `Failed to read "${rawPath}": ${msg}`);
    }

    if (buffer.length > limit) {
      return toolError(
        'TOO_LARGE',
        `Refused: "${rawPath}" is ${buffer.length} bytes, which exceeds the ${limit}-byte (${Math.round(limit / (1024 * 1024))} MB) limit.`,
        { size: buffer.length, limit },
      );
    }

    // ── Upload via shared library upload helper (no wait for indexing) ────
    const pathBasename = path.posix.basename(candidate);
    const filename = title || pathBasename;
    const mimeType = guessMimeTypeFromFilename(filename, pathBasename);

    const uploaded = await uploadBufferToLibrary(
      { libraryId, buffer, filename, mimeType, wait: false },
      context,
    );
    if (!uploaded.ok) {
      return toolError(
        'UPLOAD_FAILED',
        uploaded.error,
        uploaded.status !== undefined ? { status: uploaded.status } : undefined,
      );
    }

    const runId = context?.runId || context?.state?.runId || context?.state?.data?.runId;
    recordSavedLibraryFile(runId, {
      documentId: uploaded.documentId,
      name: filename,
      size: buffer.length,
      mimeType,
      libraryId,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            documentId: uploaded.documentId,
            name: filename,
            size: buffer.length,
            mimeType,
            libraryId,
            ...(uploaded.payload.processingStatus
              ? { processingStatus: uploaded.payload.processingStatus }
              : {}),
          }),
        },
      ],
      ...(uploaded.isError ? { isError: true } : {}),
    };
  },
};

export default saveFileToLibraryTool;
module.exports = saveFileToLibraryTool;
