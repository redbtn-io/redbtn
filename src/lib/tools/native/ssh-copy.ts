/**
 * SSH Copy — Native System Tool
 *
 * Copies files to a remote machine via SSH/SFTP. Supports three content sources:
 *
 * 1. **Knowledge Library** — `libraryId` (+ optional `documentId`, `since`)
 *    Reads files directly from GridFS (no HTTP, no auth tokens needed).
 *    Can sync an entire library or a single document.
 *
 * 2. **Source URL** — `sourceUrl`
 *    Fetches content from any URL and writes it to the remote path.
 *
 * 3. **Inline content** — `content` (+ optional `contentBase64`)
 *    Writes raw string or base64-decoded content directly.
 *
 * Uses ssh2 SFTP for efficient binary-safe file transfer.
 *
 * # Two execution modes (Phase B)
 *
 * 1. **environmentId mode (preferred)** — when `environmentId` is provided,
 *    the tool routes through `EnvironmentManager.acquire()` and uses the
 *    pooled session's SFTP channel. Multiple sequential `ssh_copy` calls
 *    against the same env reuse the same connection.
 *
 * 2. **inline mode (legacy)** — opens a one-shot SSH+SFTP connection per
 *    call. Backwards-compatible with all existing graphs.
 */

import { destroys } from '../tool-annotations';
import { Client, SFTPWrapper } from 'ssh2';
import mongoose from 'mongoose';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { getCapabilityProfile } from '../../run/contextLookup';
import { enforceToolCapability } from '../../permissions/enforce';
import { readAllowlistedSshKey } from './ssh-key-path';
import { safeFetch } from '../../net/ssrf-guard';
import { callerIsTrusted } from './_outbound-url';
import { resolveRunUserId, resolveRunUserIdOrEmpty } from './_run-identity';

// Test seam — mirrors ssh_shell's factory so the inline SSH path can be
// exercised with a mock client (no real network) in unit tests.
type SshClientFactory = () => Client;
let sshClientFactory: SshClientFactory = () => new Client();

export function __setSshCopyClientFactoryForTests(factory: SshClientFactory | null): void {
  sshClientFactory = factory ?? (() => new Client());
}

// Use GridFSBucket and ObjectId from mongoose's bundled mongodb to avoid BSON version mismatch
const { GridFSBucket } = mongoose.mongo;
const ObjectId = mongoose.Types.ObjectId;
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface SshCopyArgs {
  /**
   * **Phase B (preferred):** Use a managed Environment session for the SSH
   * connection. When set, all inline auth/host fields are ignored.
   */
  environmentId?: string;

  // SSH connection (inline mode — ignored when environmentId is set)
  host?: string;
  port?: number;
  user?: string;
  sshKeyPath?: string;
  sshKey?: string;
  password?: string;

  // Destination
  remotePath: string;

  // Source: Knowledge Library
  libraryId?: string;
  documentId?: string;
  since?: string; // ISO date — only copy docs added after this

  // Source: URL
  sourceUrl?: string;

  // Source: Inline
  content?: string;
  contentBase64?: boolean;
  filename?: string; // Used with content/sourceUrl to name the remote file

  // Options
  overwrite?: boolean;
  createDirs?: boolean;
}

interface FileToTransfer {
  filename: string;
  buffer: Buffer;
}

function getBaseUrl(): string {
  return process.env.WEBAPP_URL || 'http://localhost:3000';
}

function buildLibraryAccessHeaders(context: NativeToolContext): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const authToken =
    (context?.state?.authToken as string | undefined) ||
    (context?.state?.data?.authToken as string | undefined);
  // The DELEGATED caller first, then the run owner — the same rule the rest of
  // this tool now uses. On a delegated run the library read must be access
  // checked as the person the run acts FOR: with an owner-resolved header and a
  // caller-resolved environment (below), a caller could trigger a delegated
  // automation that copies the OWNER's private documents onto the CALLER's own
  // host. Undelegated runs carry no callerUserId and are unchanged.
  const userId = resolveRunUserId(context);
  const internalKey = process.env.INTERNAL_SERVICE_KEY;

  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  if (userId) headers['X-User-Id'] = userId;
  if (internalKey) headers['X-Internal-Key'] = internalKey;

  return headers;
}

async function verifyLibraryReadAccess(libraryId: string | undefined, context: NativeToolContext): Promise<void> {
  if (!libraryId) return;

  const profile = getCapabilityProfile(context?.state);
  enforceToolCapability(profile ?? null, 'get_document', { libraryId });

  const url = `${getBaseUrl()}/api/v1/libraries/${encodeURIComponent(libraryId)}?limit=1`;
  const response = await fetch(url, { headers: buildLibraryAccessHeaders(context) });
  if (!response.ok) {
    let errBody = '';
    try {
      errBody = await response.text();
    } catch {
      /* ignore */
    }
    throw new Error(
      `Knowledge Library access denied for ${libraryId}: ${response.status} ${response.statusText}` +
      (errBody ? `: ${errBody.slice(0, 200)}` : ''),
    );
  }
}

// ---------------------------------------------------------------------------
// Content resolution helpers
// ---------------------------------------------------------------------------

async function resolveFromLibrary(
  args: SshCopyArgs,
  publisher: AnyObject | null,
  nodeId: string,
  context: NativeToolContext,
): Promise<FileToTransfer[]> {
  const { libraryId, documentId, since } = args;
  await verifyLibraryReadAccess(libraryId, context);

  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB connection not available — cannot read Knowledge Library');

  const librariesCol = db.collection('libraries');
  const library = await librariesCol.findOne({ libraryId });
  if (!library) throw new Error(`Knowledge Library not found: ${libraryId}`);

  let docs = library.documents || [];

  // Filter to specific document
  if (documentId) {
    docs = docs.filter((d: AnyObject) => d.documentId === documentId);
    if (docs.length === 0) throw new Error(`Document ${documentId} not found in library ${libraryId}`);
  }

  // Filter by date
  if (since) {
    const sinceDate = new Date(since);
    docs = docs.filter((d: AnyObject) => new Date(d.addedAt) >= sinceDate);
  }

  // Only copy docs that have a GridFS file
  docs = docs.filter((d: AnyObject) => d.gridFsFileId);

  if (docs.length === 0) {
    return [];
  }

  if (publisher) {
    try {
      (publisher as AnyObject).publish({
        type: 'tool_output',
        nodeId,
        data: { chunk: `[ssh_copy] Preparing ${docs.length} file(s) from library "${library.name}"\n`, stream: 'stdout' },
      });
    } catch (_) { /* ignore */ }
  }

  const bucket = new GridFSBucket(db, { bucketName: 'library_files' });
  const files: FileToTransfer[] = [];

  for (const doc of docs) {
    try {
      const stream = bucket.openDownloadStream(new ObjectId(doc.gridFsFileId));
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      // Use original filename or document source or title
      const filename = doc.source || doc.title || `doc_${doc.documentId}`;
      files.push({ filename, buffer });

      console.log(`[ssh_copy] Read ${filename} (${buffer.length} bytes) from GridFS`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[ssh_copy] Failed to read document ${doc.documentId} from GridFS: ${msg}`);
    }
  }

  return files;
}

async function resolveFromUrl(args: SshCopyArgs, trusted: boolean): Promise<FileToTransfer[]> {
  const { sourceUrl, filename } = args;
  if (!sourceUrl) throw new Error('sourceUrl is required');

  console.log(`[ssh_copy] Fetching ${sourceUrl}`);
  // SECURITY: `sourceUrl` is model-supplied, and this tool runs on the worker
  // inside the private fleet network. `safeFetch` refuses private / loopback /
  // link-local targets and re-checks every redirect hop (max 5) — a plain
  // `fetch(..., { redirect: 'follow' })` would let a public URL bounce into
  // 10.0.0.0/8 and copy the response onto a remote host. No credentials are
  // attached here and none must ever be.
  const response = await safeFetch(sourceUrl, {}, { followRedirects: true, trusted });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${sourceUrl}: ${response.status} ${response.statusText}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  // Determine filename
  let resolvedFilename = filename;
  if (!resolvedFilename) {
    // Try Content-Disposition header
    const cd = response.headers.get('content-disposition');
    const cdMatch = cd?.match(/filename="?([^";\n]+)"?/);
    if (cdMatch) {
      resolvedFilename = cdMatch[1].trim();
    } else {
      // Fall back to URL path
      const urlPath = new URL(sourceUrl).pathname;
      resolvedFilename = urlPath.split('/').pop() || 'downloaded_file';
    }
  }

  return [{ filename: resolvedFilename, buffer }];
}

function resolveFromContent(args: SshCopyArgs): FileToTransfer[] {
  const { content, contentBase64, filename } = args;
  if (content === undefined || content === null) throw new Error('content is required');

  const buffer = contentBase64
    ? Buffer.from(content, 'base64')
    : Buffer.from(content, 'utf8');

  return [{ filename: filename || 'file', buffer }];
}

// ---------------------------------------------------------------------------
// SFTP transfer
// ---------------------------------------------------------------------------

function sftpWriteFile(sftp: SFTPWrapper, remotePath: string, buffer: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = sftp.createWriteStream(remotePath);
    ws.on('error', reject);
    ws.on('close', () => resolve());
    ws.end(buffer);
  });
}

function sftpMkdir(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  return new Promise((resolve) => {
    sftp.mkdir(dirPath, (err) => {
      // Ignore EEXIST — directory already exists
      resolve();
    });
  });
}

function sftpStat(sftp: SFTPWrapper, filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    sftp.stat(filePath, (err) => {
      resolve(!err);
    });
  });
}

async function sftpMkdirp(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  const parts = dirPath.split('/').filter(Boolean);
  let current = dirPath.startsWith('/') ? '' : '';
  for (const part of parts) {
    current += '/' + part;
    await sftpMkdir(sftp, current);
  }
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

const sshCopy: NativeToolDefinition = {
  annotations: destroys(),
  description: 'Copy files to a remote machine via SSH/SFTP. Supports three content sources: Knowledge Library (libraryId), URL (sourceUrl), or inline content. Can sync an entire library to a remote directory. Pass `environmentId` (preferred) to use a pooled, drop-tolerant managed Environment session.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'PREFERRED: ID of a managed Environment configured under /api/v1/environments. When set, the tool uses a pooled SSH/SFTP session (no per-call handshake, drop-tolerant). All inline host/user/sshKey fields are ignored when this is set.',
      },
      host: {
        type: 'string',
        description: 'SSH hostname or IP address (ignored when environmentId is set)',
      },
      port: {
        type: 'number',
        description: 'SSH port (default: 22)',
        default: 22,
      },
      user: {
        type: 'string',
        description: 'SSH username (default: alpha)',
        default: 'alpha',
      },
      sshKeyPath: {
        type: 'string',
        description: 'Path to an SSH private key file on the worker machine. Supports ~ expansion. Reads are confined to the operator-allowlisted directories in the SSH_KEY_PATH_ALLOWED_DIRS env var (and are refused entirely when it is unset) — it cannot read arbitrary worker paths. Prefer passing the key content inline via `sshKey` from `_secrets`.',
      },
      sshKey: {
        type: 'string',
        description: 'SSH private key content (PEM string). Preferred: use this with a key stored in `_secrets` instead of sshKeyPath.',
      },
      password: {
        type: 'string',
        description: 'SSH password. Only used when no key is provided.',
      },
      remotePath: {
        type: 'string',
        description: 'Remote directory to copy files into (for library/URL), or full file path (for single file). Created automatically if it does not exist.',
      },

      // Knowledge Library source
      libraryId: {
        type: 'string',
        description: 'Copy files from this Knowledge Library. Reads directly from GridFS — no auth tokens needed.',
      },
      documentId: {
        type: 'string',
        description: 'Copy a specific document from the library. Requires libraryId.',
      },
      since: {
        type: 'string',
        description: 'ISO date string. Only copy documents added after this date. Useful for incremental sync.',
      },

      // URL source
      sourceUrl: {
        type: 'string',
        description: 'Fetch content from this URL and copy to remotePath.',
      },

      // Inline source
      content: {
        type: 'string',
        description: 'Inline content to write to the remote file.',
      },
      contentBase64: {
        type: 'boolean',
        description: 'If true, content is base64-encoded and will be decoded before writing.',
        default: false,
      },
      filename: {
        type: 'string',
        description: 'Filename for inline content or URL downloads. Used when remotePath is a directory.',
      },

      // Options
      overwrite: {
        type: 'boolean',
        description: 'Overwrite existing files (default: true).',
        default: true,
      },
    },
    required: ['remotePath'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = rawArgs as SshCopyArgs;
    const {
      environmentId,
      host,
      port = 22,
      user = 'alpha',
      sshKeyPath,
      sshKey,
      password,
      remotePath,
      overwrite = true,
    } = args;

    const publisher = context?.publisher || null;
    const nodeId = context?.nodeId || 'ssh_copy';
    const startTime = Date.now();

    // ── Phase B: environmentId mode ─────────────────────────────────────────
    if (environmentId && typeof environmentId === 'string') {
      // Resolve files first (same logic as inline mode), then route through
      // the environment session for the SFTP transfer.
      let files: FileToTransfer[];
      try {
        if (args.libraryId) {
          files = await resolveFromLibrary(args, publisher, nodeId, context);
        } else if (args.sourceUrl) {
          files = await resolveFromUrl(args, callerIsTrusted(context));
        } else if (args.content !== undefined) {
          files = resolveFromContent(args);
        } else {
          return {
            content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No content source provided. Specify libraryId, sourceUrl, or content.' }) }],
            isError: true,
          };
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Content resolution failed: ${msg}` }) }],
          isError: true,
        };
      }

      return executeViaEnvironment({
        environmentId,
        files,
        remotePath,
        overwrite,
        isDirectoryHint: !!args.libraryId,
        context,
        publisher,
        nodeId,
        startTime,
      });
    }

    // ── Inline mode (legacy) ────────────────────────────────────────────────
    if (!host) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: 'ssh_copy requires either `environmentId` (preferred) or inline `host` to connect',
          }),
        }],
        isError: true,
      };
    }

    console.log(`[ssh_copy] Target: ${user}@${host}:${port}:${remotePath}`);

    // -----------------------------------------------------------------------
    // 1. Resolve content source
    // -----------------------------------------------------------------------
    let files: FileToTransfer[];
    try {
      if (args.libraryId) {
        files = await resolveFromLibrary(args, publisher, nodeId, context);
      } else if (args.sourceUrl) {
        files = await resolveFromUrl(args, callerIsTrusted(context));
      } else if (args.content !== undefined) {
        files = resolveFromContent(args);
      } else {
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No content source provided. Specify libraryId, sourceUrl, or content.' }) }],
          isError: true,
        };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ssh_copy] Content resolution failed: ${msg}`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Content resolution failed: ${msg}` }) }],
        isError: true,
      };
    }

    if (files.length === 0) {
      const duration = Date.now() - startTime;
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: true, filesTransferred: 0, message: 'No files to transfer (library may be empty or no documents match the since filter)', durationMs: duration }) }],
      };
    }

    const totalBytes = files.reduce((sum, f) => sum + f.buffer.length, 0);
    console.log(`[ssh_copy] ${files.length} file(s) to transfer, ${totalBytes} bytes total`);

    // -----------------------------------------------------------------------
    // 2. SSH connect + SFTP transfer
    // -----------------------------------------------------------------------
    return new Promise((resolve) => {
      const conn = sshClientFactory();
      let settled = false;

      const settle = (error: Error | null, result?: AnyObject) => {
        if (settled) return;
        settled = true;
        try { conn.end(); } catch (_) { /* ignore */ }

        const duration = Date.now() - startTime;

        if (error) {
          console.error(`[ssh_copy] Error after ${duration}ms: ${error.message}`);
          resolve({
            content: [{ type: 'text', text: JSON.stringify({ success: false, error: error.message, durationMs: duration }) }],
            isError: true,
          });
          return;
        }

        console.log(`[ssh_copy] Completed in ${duration}ms`);
        resolve({
          content: [{ type: 'text', text: JSON.stringify({ success: true, ...result, durationMs: duration }) }],
        });
      };

      // Build SSH config (same pattern as ssh_shell)
      const connConfig: Record<string, unknown> = {
        host,
        port,
        username: user,
        readyTimeout: 15000,
        keepaliveInterval: 15000,
      };

      if (sshKey) {
        connConfig.privateKey = Buffer.from(sshKey, 'utf8');
      } else if (sshKeyPath) {
        try {
          connConfig.privateKey = readAllowlistedSshKey(sshKeyPath);
        } catch (readErr: unknown) {
          const msg = readErr instanceof Error ? readErr.message : String(readErr);
          return settle(new Error(msg));
        }
      } else if (password) {
        connConfig.password = password;
      }

      if (context?.abortSignal) {
        context.abortSignal.addEventListener('abort', () => {
          settle(new Error('SSH copy aborted by caller'));
        }, { once: true });
      }

      conn.on('ready', () => {
        conn.sftp((err, sftp) => {
          if (err) return settle(err);

          (async () => {
            // Determine if remotePath is a directory target
            const isMultiFile = files.length > 1;
            const endsWithSlash = remotePath.endsWith('/');
            const isDirectory = isMultiFile || endsWithSlash || !!args.libraryId;

            if (isDirectory) {
              // Ensure remote directory exists
              await sftpMkdirp(sftp, remotePath);
            } else {
              // Ensure parent directory exists
              const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/'));
              if (parentDir) await sftpMkdirp(sftp, parentDir);
            }

            const transferred: Array<{ filename: string; bytes: number }> = [];
            const skipped: string[] = [];

            for (const file of files) {
              const targetPath = isDirectory
                ? `${remotePath.replace(/\/+$/, '')}/${file.filename}`
                : remotePath;

              // Check overwrite
              if (!overwrite) {
                const exists = await sftpStat(sftp, targetPath);
                if (exists) {
                  skipped.push(file.filename);
                  continue;
                }
              }

              // Ensure parent directory for this specific file
              const fileParent = targetPath.substring(0, targetPath.lastIndexOf('/'));
              if (fileParent) await sftpMkdirp(sftp, fileParent);

              await sftpWriteFile(sftp, targetPath, file.buffer);
              transferred.push({ filename: file.filename, bytes: file.buffer.length });

              if (publisher) {
                try {
                  (publisher as AnyObject).publish({
                    type: 'tool_output',
                    nodeId,
                    data: {
                      chunk: `[ssh_copy] Transferred ${file.filename} (${file.buffer.length} bytes) → ${targetPath}\n`,
                      stream: 'stdout',
                    },
                  });
                } catch (_) { /* ignore */ }
              }
            }

            settle(null, {
              filesTransferred: transferred.length,
              filesSkipped: skipped.length,
              totalBytes: transferred.reduce((s, f) => s + f.bytes, 0),
              files: transferred,
              ...(skipped.length > 0 ? { skipped } : {}),
            });
          })().catch((asyncErr: Error) => settle(asyncErr));
        });
      });

      conn.on('error', (connErr: Error) => settle(connErr));
      conn.on('timeout', () => settle(new Error(`SSH connection to ${host}:${port} timed out`)));
      conn.on('end', () => {
        if (!settled) settle(new Error('SSH connection closed unexpectedly'));
      });

      conn.connect(connConfig as any);
    });
  },
};

// ---------------------------------------------------------------------------
// Phase B — environmentId-mode handler
// ---------------------------------------------------------------------------

interface ExecuteViaEnvironmentArgs {
  environmentId: string;
  files: FileToTransfer[];
  remotePath: string;
  overwrite: boolean;
  /**
   * Treat remotePath as a directory regardless of multi-file count. Library
   * sources always set this — they sync N files into a directory even when
   * N === 1.
   */
  isDirectoryHint: boolean;
  context: NativeToolContext;
  publisher: AnyObject | null;
  nodeId: string;
  startTime: number;
}

/**
 * Run the SFTP transfer through a managed Environment session. Mirrors the
 * inline path's directory semantics + per-file write loop, but uses
 * `EnvironmentSession`'s SFTP wrapper instead of opening a fresh ssh2.Client.
 *
 * Note: `EnvironmentSession.sftpWrite` does atomic temp+rename writes for
 * each file. The inline path uses a streaming write — different but
 * equivalent in outcome. Atomic temp+rename is the safer default; if you
 * need streaming for huge files, fall back to the inline path.
 */
async function executeViaEnvironment(args: ExecuteViaEnvironmentArgs): Promise<NativeMcpResult> {
  const { environmentId, files, remotePath, overwrite, isDirectoryHint, context, publisher, nodeId, startTime } = args;
  // The DELEGATED caller first, then the run owner. Environments are
  // caller-resolved under docs/RUN-AS-CALLER-DELEGATION-SPEC.md; ssh_copy was
  // the one ssh-family tool that never got the rule, which the spec recorded as
  // an open item and production confirmed on 2026-09-16
  // (run_1789534315735_ixbvhn: ENV_ACCESS_DENIED on the caller's environment
  // while ssh_run_async against the SAME environment worked).
  const userId = resolveRunUserIdOrEmpty(context);

  if (!userId) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: `ssh_copy with environmentId requires a userId in graph state — got empty.`,
        }),
      }],
      isError: true,
    };
  }

  if (files.length === 0) {
    const duration = Date.now() - startTime;
    return {
      content: [{ type: 'text', text: JSON.stringify({ success: true, filesTransferred: 0, message: 'No files to transfer (library may be empty or no documents match the since filter)', durationMs: duration, environmentId }) }],
    };
  }

  let env_, sshKey;
  try {
    const resolved = await loadAndResolveEnvironment(environmentId, userId);
    env_ = resolved.env;
    sshKey = resolved.sshKey;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
    return {
      content: [{ type: 'text', text: JSON.stringify({ success: false, error: msg, code, environmentId }) }],
      isError: true,
    };
  }

  let session;
  try {
    session = await environmentManager.acquire(env_, sshKey, userId);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Failed to acquire environment session: ${msg}`, environmentId }) }],
      isError: true,
    };
  }

  // Determine if remotePath is a directory target — same logic as inline path.
  const isMultiFile = files.length > 1;
  const endsWithSlash = remotePath.endsWith('/');
  const isDirectory = isMultiFile || endsWithSlash || isDirectoryHint;

  // Helper: ensure a directory exists on the remote via SFTP. Walks parts
  // and best-effort mkdirs each one (EEXIST tolerated). We use exec + mkdir
  // -p instead of session.sftpReaddir because EnvironmentSession.sftpReaddir
  // doesn't expose mkdir directly. exec is portable enough for this.
  const ensureRemoteDir = async (dir: string) => {
    try {
      await session.exec(`mkdir -p ${JSON.stringify(dir)}`);
    } catch (err) {
      // Surface the failure so the caller knows the parent dir creation
      // failed — otherwise a write to a missing dir returns a confusing
      // "no such file or directory" error.
      throw new Error(`Failed to create remote directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    if (isDirectory) {
      await ensureRemoteDir(remotePath);
    } else {
      const parentDir = remotePath.substring(0, remotePath.lastIndexOf('/'));
      if (parentDir) await ensureRemoteDir(parentDir);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: JSON.stringify({ success: false, error: msg, environmentId }) }],
      isError: true,
    };
  }

  const transferred: Array<{ filename: string; bytes: number }> = [];
  const skipped: string[] = [];

  for (const file of files) {
    const targetPath = isDirectory
      ? `${remotePath.replace(/\/+$/, '')}/${file.filename}`
      : remotePath;

    if (!overwrite) {
      try {
        await session.sftpStat(targetPath);
        // stat succeeded — file exists, skip
        skipped.push(file.filename);
        continue;
      } catch {
        // stat failed — file doesn't exist, proceed with write
      }
    }

    // Ensure THIS file's parent dir exists (handles nested paths in libraries).
    const fileParent = targetPath.substring(0, targetPath.lastIndexOf('/'));
    if (fileParent) {
      try {
        await ensureRemoteDir(fileParent);
      } catch {
        // Best-effort — write below will surface the failure clearly.
      }
    }

    try {
      await session.sftpWrite(targetPath, file.buffer);
      transferred.push({ filename: file.filename, bytes: file.buffer.length });

      if (publisher) {
        try {
          (publisher as AnyObject).publish({
            type: 'tool_output',
            nodeId,
            data: {
              chunk: `[ssh_copy] Transferred ${file.filename} (${file.buffer.length} bytes) → ${targetPath}\n`,
              stream: 'stdout',
            },
          });
        } catch { /* ignore */ }
      }
    } catch (writeErr: unknown) {
      const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
      const duration = Date.now() - startTime;
      return {
        content: [{ type: 'text', text: JSON.stringify({
          success: false,
          error: `Failed to write ${targetPath}: ${msg}`,
          mayHaveRun: (writeErr as { mayHaveRun?: boolean })?.mayHaveRun,
          environmentId,
          filesTransferredBeforeFailure: transferred.length,
          durationMs: duration,
        }) }],
        isError: true,
      };
    }
  }

  const duration = Date.now() - startTime;
  return {
    content: [{ type: 'text', text: JSON.stringify({
      success: true,
      filesTransferred: transferred.length,
      filesSkipped: skipped.length,
      totalBytes: transferred.reduce((s, f) => s + f.bytes, 0),
      files: transferred,
      ...(skipped.length > 0 ? { skipped } : {}),
      durationMs: duration,
      environmentId,
    }) }],
  };
}

export default sshCopy;
module.exports = sshCopy;
