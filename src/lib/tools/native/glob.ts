/**
 * Glob — Native FS Tool (Env Phase C — fs pack)
 *
 * Find files matching one or more shell glob patterns (with `**` recursion)
 * on a managed Environment. Leaves noisy folders (`node_modules`, `.git`,
 * `dist`, ...) out unless explicitly asked for, enforces sensible limits with
 * pagination (`offset` / `limit`) and a clear note how to get more,
 * deduplicates matches across patterns, and avoids repeating unchanged results
 * in the same model run unless `force: true`.
 */

import { reads } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import {
  checkAndRecordQueryResult,
  dedupScopeKey,
  pathHasIgnoredSegment,
  resolveIgnoredDirs,
} from './_fs-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface GlobArgs {
  environmentId: string;
  pattern?: string;
  patterns?: string[];
  basePath?: string;
  limit?: number;
  offset?: number;
  includeIgnored?: boolean;
  force?: boolean;
}

const DEFAULT_LIMIT = 100;
const MAX_RESULTS = 1000;
const MAX_PATTERNS = 20;
const GLOB_SAFE_PATTERN = /^[A-Za-z0-9_./*?[\]{}!@,~+\-=:#% ^]+$/;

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

const globTool: NativeToolDefinition = {
  annotations: reads(),
  description:
    `Find files by glob pattern (skips node_modules/.git/dist by default; limit ${DEFAULT_LIMIT}); pass \`patterns\` to match several globs in one call, or \`offset\` to page.`,
  server: 'fs',
  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'ID of the managed Environment.',
      },
      pattern: {
        type: 'string',
        description: 'Shell glob pattern supporting `*`, `?`, `**`, `[abc]`, `{a,b}` (omit when using `patterns`).',
      },
      patterns: {
        type: 'array',
        items: { type: 'string' },
        description: `Multiple glob patterns to match in one call (up to ${MAX_PATTERNS}; results deduplicated).`,
      },
      basePath: {
        type: 'string',
        description: 'Optional working directory to glob from. Defaults to environment workingDir.',
      },
      limit: {
        type: 'integer',
        description: `Max paths to return (default ${DEFAULT_LIMIT}, max ${MAX_RESULTS}).`,
        minimum: 1,
        maximum: MAX_RESULTS,
        default: DEFAULT_LIMIT,
      },
      offset: {
        type: 'integer',
        description: 'Skip this many matching paths for pagination. Default 0.',
        minimum: 0,
        default: 0,
      },
      includeIgnored: {
        type: 'boolean',
        description: 'Include matches inside default-ignored folders like node_modules, .git, and dist. Default false.',
        default: false,
      },
      force: {
        type: 'boolean',
        description: 'Return paths even if unchanged since an identical glob earlier in this run.',
        default: false,
      },
    },
    required: ['environmentId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<GlobArgs>;

    // ── Validation ─────────────────────────────────────────────────────────
    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }

    const patterns: string[] = [];
    if (args.pattern !== undefined) {
      if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
        return validationError('pattern must be a non-empty string');
      }
      patterns.push(args.pattern);
    }
    if (args.patterns !== undefined) {
      if (!Array.isArray(args.patterns) || args.patterns.length === 0 || !args.patterns.every((p) => typeof p === 'string' && p.length > 0)) {
        return validationError('patterns, when provided, must be a non-empty array of strings');
      }
      if (args.patterns.length > MAX_PATTERNS) {
        return validationError(`patterns supports at most ${MAX_PATTERNS} entries`);
      }
      for (const p of args.patterns) {
        if (!patterns.includes(p)) patterns.push(p);
      }
    }
    if (patterns.length === 0) {
      return validationError('pattern or patterns is required');
    }
    for (const p of patterns) {
      if (p.length > 512) {
        return validationError('pattern is too long (>512 chars)');
      }
      if (!GLOB_SAFE_PATTERN.test(p)) {
        return validationError('pattern contains characters that are not allowed (only printable safe chars + glob meta)');
      }
    }
    if (args.basePath !== undefined && (typeof args.basePath !== 'string' || args.basePath.length === 0)) {
      return validationError('basePath, when provided, must be a non-empty string');
    }
    let limit = DEFAULT_LIMIT;
    if (args.limit !== undefined) {
      if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_RESULTS) {
        return validationError(`limit must be an integer in 1..${MAX_RESULTS}`);
      }
      limit = args.limit;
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

    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError('NO_USER', 'glob requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.');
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

    // ── Build the bash glob command ────────────────────────────────────────
    const targetsForIgnore = args.basePath ? [...patterns, args.basePath] : patterns;
    const ignoredDirs = resolveIgnoredDirs(targetsForIgnore, includeIgnored);
    const ignoredSet = new Set(ignoredDirs);

    // Emit each pattern through bash globstar/dotglob/nullglob. Patterns are
    // already allow-listed by GLOB_SAFE_PATTERN (no quotes, $, backticks, or
    // shell operators). Filter ignored directories on the remote side via awk
    // (always exit 0) so noisy trees like node_modules never bloat SSH output.
    const patternArgs = patterns.map((p) => p.replace(/ /g, '\\ ')).join(' ');
    const filterPipe =
      ignoredDirs.length > 0
        ? ` | awk '!(/(^|\\/)(${ignoredDirs.map((d) => d.replace(/\./g, '\\.')).join('|')})(\\/|$)/)'`
        : '';
    const bashScript = `shopt -s globstar dotglob nullglob; printf "%s\\n" ${patternArgs}${filterPipe}`;
    const escapedBash = bashScript.replace(/'/g, `'\\''`);
    const command = `bash -c '${escapedBash}'`;

    // ── Exec ────────────────────────────────────────────────────────────────
    let result;
    try {
      result = await session.exec(command, args.basePath ? { cwd: args.basePath } : {});
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return toolError('GLOB_FAILED', `Glob exec failed: ${msg}`, {
        environmentId: args.environmentId,
        pattern: patterns.length === 1 ? patterns[0] : patterns,
      });
    }

    if (result.exitCode !== 0) {
      return toolError(
        'GLOB_FAILED',
        `Glob command exited with code ${result.exitCode}: ${result.stderr || result.stdout}`,
        {
          environmentId: args.environmentId,
          pattern: patterns.length === 1 ? patterns[0] : patterns,
          exitCode: result.exitCode,
        },
      );
    }

    // ── Parse, deduplicate, and filter ignored segments ────────────────────
    const seen = new Set<string>();
    const allPaths: string[] = [];
    for (const rawLine of result.stdout.split('\n')) {
      const p = rawLine.trim();
      if (!p) continue;
      if (ignoredSet.size > 0 && pathHasIgnoredSegment(p, ignoredSet)) continue;
      if (seen.has(p)) continue;
      seen.add(p);
      allPaths.push(p);
    }

    const totalRaw = allPaths.length;
    const paths = allPaths.slice(offset, offset + limit);
    const truncated = offset + paths.length < totalRaw || result.truncated;
    const nextOffset = truncated ? offset + paths.length : undefined;
    const note = truncated
      ? `Showing ${paths.length} of ${totalRaw} paths (from offset ${offset}). Pass offset: ${nextOffset}, a higher limit, or a narrower pattern.`
      : undefined;

    const payload = {
      paths,
      total: paths.length,
      totalRaw,
      truncated,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      ...(note ? { note } : {}),
      pattern: patterns.length === 1 ? patterns[0] : patterns,
      basePath: args.basePath,
      environmentId: args.environmentId,
    };
    const payloadText = JSON.stringify(payload);

    const scopeKey = dedupScopeKey(context, args.environmentId);
    const queryKey = JSON.stringify({ patterns, basePath: args.basePath ?? '', limit, offset, includeIgnored });
    if (scopeKey && !force && checkAndRecordQueryResult(scopeKey, 'glob', queryKey, payloadText)) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            unchanged: true,
            total: paths.length,
            totalRaw,
            note: 'Unchanged since earlier glob call in this run; pass force: true to repeat.',
            environmentId: args.environmentId,
          }),
        }],
      };
    }

    return { content: [{ type: 'text', text: payloadText }] };
  },
};

export default globTool;
module.exports = globTool;
