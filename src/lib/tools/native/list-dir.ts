/**
 * List Dir — Native FS Tool (Env Phase C — fs pack)
 *
 * Enumerate entries in one or more directories on a managed Environment via
 * SFTP. Leaves noisy folders (`node_modules`, `.git`, `dist`, ...) out unless
 * asked for, enforces sensible entry limits with pagination (`offset` /
 * `maxEntries`) and a clear note how to get more, returns compact name strings
 * by default for model callers (`details: true` for sizes/timestamps), and
 * avoids repeating unchanged listings in the same model run unless `force: true`.
 */

import { reads } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import { isModelCaller } from '../caller-trust';
import {
  checkAndRecordQueryResult,
  dedupScopeKey,
  DEFAULT_IGNORED_DIRS,
  resolveIgnoredDirs,
} from './_fs-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface ListDirArgs {
  environmentId: string;
  path?: string;
  paths?: string[];
  recursive?: boolean;
  ignore?: string[];
  includeIgnored?: boolean;
  maxEntries?: number;
  offset?: number;
  details?: boolean;
  force?: boolean;
}

interface DirEntry {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size: number;
  modifiedAt: string;
}

const DEFAULT_MAX_ENTRIES = 100;
const MAX_MAX_ENTRIES = 5000;
const MAX_RECURSE_DEPTH = 16;
const MAX_PATHS = 20;

function validationError(message: string): NativeMcpResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code: 'VALIDATION', isError: true }) }],
    isError: true,
  };
}

function toolError(code: string, message: string, extra?: AnyObject): NativeMcpResult {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ error: message, code, isError: true, ...extra }),
    }],
    isError: true,
  };
}

function formatCompactEntry(e: DirEntry): string {
  if (e.type === 'dir') return `${e.name}/`;
  if (e.type === 'link') return `${e.name}@`;
  return e.name;
}

interface ListedDirectory {
  path: string;
  entries: DirEntry[] | string[];
  total: number;
  truncated: boolean;
  nextOffset?: number;
  skipped?: string[];
  note?: string;
}

async function listOneDir(params: {
  session: { sftpReaddir: (dir: string) => Promise<{ name: string; type: 'file' | 'dir' | 'link' | 'other'; size: number; modifiedAt: Date }[]> };
  dirPath: string;
  recursive: boolean;
  ignoreSet: ReadonlySet<string>;
  maxEntries: number;
  offset: number;
  details: boolean;
}): Promise<ListedDirectory> {
  const { session, dirPath, recursive, ignoreSet, maxEntries, offset, details } = params;

  const readLevel = async (dir: string) => {
    try {
      return await session.sftpReaddir(dir);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw Object.assign(new Error(`Failed to read directory ${dir}: ${msg}`), {
        code: /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_READDIR_FAILED',
      });
    }
  };

  const collected: DirEntry[] = [];
  const skipped = new Set<string>();
  let seenCount = 0;
  let truncated = false;
  const needCount = offset + maxEntries;

  const pushEntry = (entry: DirEntry): boolean => {
    if (seenCount < offset) {
      seenCount++;
      return true;
    }
    if (collected.length >= maxEntries) {
      truncated = true;
      return false;
    }
    collected.push(entry);
    seenCount++;
    return true;
  };

  if (!recursive) {
    const raw = await readLevel(dirPath);
    for (const e of raw) {
      if (ignoreSet.has(e.name)) {
        skipped.add(e.name);
        continue;
      }
      const ok = pushEntry({
        name: e.name,
        type: e.type,
        size: e.size,
        modifiedAt: e.modifiedAt.toISOString(),
      });
      if (!ok) break;
    }
    // Check if there were more non-ignored entries beyond offset+maxEntries when loop hit cap cleanly.
    if (!truncated && seenCount >= needCount) {
      const remaining = raw.filter((e) => !ignoreSet.has(e.name)).length;
      if (remaining > needCount) truncated = true;
    }
  } else {
    const queue: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }];
    while (queue.length > 0 && !truncated) {
      const { rel, depth } = queue.shift()!;
      const fullDir = rel === '' ? dirPath : `${dirPath.replace(/\/+$/, '')}/${rel}`;
      let raw;
      try {
        raw = await readLevel(fullDir);
      } catch (err: unknown) {
        if (rel === '') throw err;
        continue;
      }
      for (const e of raw) {
        if (ignoreSet.has(e.name)) {
          if (rel === '') skipped.add(e.name);
          continue;
        }
        const relPath = rel === '' ? e.name : `${rel}/${e.name}`;
        const ok = pushEntry({
          name: relPath,
          type: e.type,
          size: e.size,
          modifiedAt: e.modifiedAt.toISOString(),
        });
        if (!ok) break;
        if (e.type === 'dir' && depth + 1 < MAX_RECURSE_DEPTH) {
          queue.push({ rel: relPath, depth: depth + 1 });
        }
      }
    }
  }

  const nextOffset = truncated ? offset + collected.length : undefined;
  const note = truncated
    ? `Showing ${collected.length} entries (from offset ${offset}). Pass offset: ${nextOffset}, a higher maxEntries, or a narrower path for more.`
    : undefined;

  return {
    path: dirPath,
    entries: details ? collected : collected.map(formatCompactEntry),
    total: collected.length,
    truncated,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(skipped.size > 0 && !details ? { skipped: [...skipped] } : {}),
    ...(note ? { note } : {}),
  };
}

const listDirTool: NativeToolDefinition = {
  annotations: reads(),
  description:
    `List one or more directories (skips node_modules/.git/dist by default; limit ${DEFAULT_MAX_ENTRIES}); pass \`paths\` to batch listings, \`details: true\` for sizes/mtime, or \`offset\` to page.`,
  server: 'fs',
  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'ID of the managed Environment.',
      },
      path: {
        type: 'string',
        description: 'Absolute directory path to list (omit when using `paths`).',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: `Multiple directory paths to list in one call (up to ${MAX_PATHS}).`,
      },
      recursive: {
        type: 'boolean',
        description: 'Walk subdirectories recursively. Default false.',
        default: false,
      },
      ignore: {
        type: 'array',
        items: { type: 'string' },
        description: `Additional basenames to skip (merged with defaults: ${DEFAULT_IGNORED_DIRS.slice(0, 6).join(', ')}, ...).`,
      },
      includeIgnored: {
        type: 'boolean',
        description: 'Include default-ignored folders like node_modules, .git, and dist. Default false.',
        default: false,
      },
      maxEntries: {
        type: 'integer',
        description: `Max entries returned (default ${DEFAULT_MAX_ENTRIES}, max ${MAX_MAX_ENTRIES}).`,
        minimum: 1,
        maximum: MAX_MAX_ENTRIES,
        default: DEFAULT_MAX_ENTRIES,
      },
      offset: {
        type: 'integer',
        description: 'Skip this many entries for pagination. Default 0.',
        minimum: 0,
        default: 0,
      },
      details: {
        type: 'boolean',
        description: 'Include { name, type, size, modifiedAt } objects instead of compact names (default false for models, true for graph steps).',
      },
      force: {
        type: 'boolean',
        description: 'Return listing even if unchanged since an identical call earlier in this run.',
        default: false,
      },
    },
    required: ['environmentId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<ListDirArgs>;

    // ── Validation ─────────────────────────────────────────────────────────
    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }

    const targets: string[] = [];
    if (args.path !== undefined) {
      if (typeof args.path !== 'string' || args.path.length === 0) {
        return validationError('path must be a non-empty string');
      }
      targets.push(args.path);
    }
    if (args.paths !== undefined) {
      if (!Array.isArray(args.paths) || args.paths.length === 0 || !args.paths.every((p) => typeof p === 'string' && p.length > 0)) {
        return validationError('paths, when provided, must be a non-empty array of strings');
      }
      if (args.paths.length > MAX_PATHS) {
        return validationError(`paths supports at most ${MAX_PATHS} entries`);
      }
      for (const p of args.paths) {
        if (!targets.includes(p)) targets.push(p);
      }
    }
    if (targets.length === 0) {
      return validationError('path or paths is required');
    }

    const recursive = args.recursive === true;
    if (args.ignore !== undefined) {
      if (!Array.isArray(args.ignore) || !args.ignore.every((p) => typeof p === 'string')) {
        return validationError('ignore must be an array of strings');
      }
    }
    let maxEntries = DEFAULT_MAX_ENTRIES;
    if (args.maxEntries !== undefined) {
      if (typeof args.maxEntries !== 'number' || !Number.isInteger(args.maxEntries) || args.maxEntries < 1 || args.maxEntries > MAX_MAX_ENTRIES) {
        return validationError(`maxEntries must be an integer in 1..${MAX_MAX_ENTRIES}`);
      }
      maxEntries = args.maxEntries;
    }
    let offset = 0;
    if (args.offset !== undefined) {
      if (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0) {
        return validationError('offset must be a non-negative integer');
      }
      offset = args.offset;
    }
    const includeIgnored = args.includeIgnored === true;
    const force = args.force === true;
    const details = typeof args.details === 'boolean' ? args.details : !isModelCaller(context);

    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError('NO_USER', 'list_dir requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.');
    }

    // ── Load + acquire ─────────────────────────────────────────────────────
    let env, sshKey;
    try {
      const resolved = await loadAndResolveEnvironment(args.environmentId, userId);
      env = resolved.env;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      return toolError(code, msg, { environmentId: args.environmentId });
    }

    let session;
    try {
      session = await environmentManager.acquire(env, sshKey, userId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return toolError('ENV_ACQUIRE_FAILED', `Failed to acquire environment session: ${msg}`, {
        environmentId: args.environmentId,
      });
    }

    const scopeKey = dedupScopeKey(context, args.environmentId);
    const queryKey = JSON.stringify({ targets, recursive, ignore: args.ignore ?? [], includeIgnored, maxEntries, offset, details });

    // ── Single-directory path (preserves exact response shape) ─────────────
    if (!args.paths && targets.length === 1) {
      const dirPath = targets[0];
      const ignoreSet = new Set(resolveIgnoredDirs([dirPath], includeIgnored, args.ignore ?? []));
      let listed: ListedDirectory;
      try {
        listed = await listOneDir({
          session,
          dirPath,
          recursive,
          ignoreSet,
          maxEntries,
          offset,
          details,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code || 'SFTP_READDIR_FAILED';
        return toolError(code, msg, { environmentId: args.environmentId, path: dirPath });
      }

      const payload = {
        entries: listed.entries,
        total: listed.total,
        truncated: listed.truncated,
        ...(listed.nextOffset !== undefined ? { nextOffset: listed.nextOffset } : {}),
        ...(listed.skipped ? { skipped: listed.skipped } : {}),
        ...(listed.note ? { note: listed.note } : {}),
        path: dirPath,
        recursive,
        environmentId: args.environmentId,
      };
      const payloadText = JSON.stringify(payload);

      if (scopeKey && !force && checkAndRecordQueryResult(scopeKey, 'list_dir', queryKey, payloadText)) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              unchanged: true,
              total: listed.total,
              path: dirPath,
              note: 'Unchanged since earlier list_dir call in this run; pass force: true to repeat.',
              environmentId: args.environmentId,
            }),
          }],
        };
      }

      return { content: [{ type: 'text', text: payloadText }] };
    }

    // ── Multi-directory path ───────────────────────────────────────────────
    const directories: AnyObject[] = [];
    for (const dirPath of targets) {
      const ignoreSet = new Set(resolveIgnoredDirs([dirPath], includeIgnored, args.ignore ?? []));
      try {
        const listed = await listOneDir({
          session,
          dirPath,
          recursive,
          ignoreSet,
          maxEntries,
          offset,
          details,
        });
        directories.push(listed);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code || 'SFTP_READDIR_FAILED';
        directories.push({ path: dirPath, error: msg, code });
      }
    }

    const payload = {
      directories,
      totalDirectories: directories.length,
      recursive,
      environmentId: args.environmentId,
    };
    const payloadText = JSON.stringify(payload);
    if (scopeKey && !force && checkAndRecordQueryResult(scopeKey, 'list_dir', queryKey, payloadText)) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            unchanged: true,
            totalDirectories: directories.length,
            note: 'Unchanged since earlier list_dir call in this run; pass force: true to repeat.',
            environmentId: args.environmentId,
          }),
        }],
      };
    }

    return { content: [{ type: 'text', text: payloadText }] };
  },
};

export default listDirTool;
module.exports = listDirTool;
