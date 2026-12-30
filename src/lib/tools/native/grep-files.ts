/**
 * Grep Files — Native FS Tool (Env Phase C — fs pack)
 *
 * Search file contents for one or more regex patterns across one or more paths
 * on a managed Environment. Prefers ripgrep (`rg`) and falls back to
 * `grep -rn`. Leaves noisy directories (`node_modules`, `.git`, `dist`, ...)
 * out unless explicitly asked for, caps results and line lengths with a clear
 * note how to get more, deduplicates overlapping matches/context, and avoids
 * repeating unchanged results in the same model run unless `force: true`.
 */

import { destroys } from '../tool-annotations';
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

interface GrepFilesArgs {
  environmentId: string;
  pattern?: string;
  patterns?: string[];
  path?: string;
  paths?: string[];
  contextLines?: number;
  maxResults?: number;
  offset?: number;
  filesOnly?: boolean;
  includeIgnored?: boolean;
  force?: boolean;
}

interface GrepMatch {
  file: string;
  line: number;
  content: string;
  context?: string[];
}

const DEFAULT_CONTEXT_LINES = 0;
const DEFAULT_MAX_RESULTS = 30;
const MAX_MAX_RESULTS = 1000;
const DEFAULT_MAX_CHARS = 10_000;
const EXPLICIT_MAX_CHARS = 24_000;
const MAX_LINE_CHARS = 240;
const MAX_PATTERNS = 20;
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

/**
 * Quote a string for safe interpolation inside single-quoted bash.
 */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Truncate an overly long matched/context line, keeping text near the first match. */
function truncateLine(line: string, patternRe: RegExp | null): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  if (patternRe) {
    const m = patternRe.exec(line);
    if (m && m.index >= 0) {
      const start = Math.max(0, m.index - Math.floor(MAX_LINE_CHARS / 3));
      const end = Math.min(line.length, start + MAX_LINE_CHARS);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < line.length ? `…[+${line.length - end}c]` : '';
      return `${prefix}${line.slice(start, end)}${suffix}`;
    }
  }
  return `${line.slice(0, MAX_LINE_CHARS)}…[+${line.length - MAX_LINE_CHARS}c]`;
}

/**
 * Parse `rg --json` line-delimited output into matches, deduplicating `(file, line)`
 * and overlapping context lines so no line is emitted twice.
 */
function parseRgJson(
  stdout: string,
  contextLines: number,
  maxCollect: number,
  ignoredSet: ReadonlySet<string>,
): GrepMatch[] {
  const matches: GrepMatch[] = [];
  const seenLinesByFile = new Map<string, Set<number>>();
  const markSeen = (file: string, lineNum: number): boolean => {
    let set = seenLinesByFile.get(file);
    if (!set) {
      set = new Set();
      seenLinesByFile.set(file, set);
    }
    if (set.has(lineNum)) return false;
    set.add(lineNum);
    return true;
  };

  let lastMatch: GrepMatch | null = null;
  let lastFile = '';
  let pendingContextBefore: Array<{ lineNum: number; text: string }> = [];

  for (const rawLine of stdout.split('\n')) {
    if (!rawLine.trim()) continue;
    let entry: AnyObject;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }
    const type = entry.type;
    if (type === 'begin') {
      lastFile = entry.data?.path?.text || lastFile;
      lastMatch = null;
      pendingContextBefore = [];
      continue;
    }
    if (type === 'context' && contextLines > 0) {
      if (ignoredSet.size > 0 && pathHasIgnoredSegment(lastFile, ignoredSet)) continue;
      const text = entry.data?.lines?.text;
      const lineNum = typeof entry.data?.line_number === 'number' ? entry.data.line_number : -1;
      if (typeof text === 'string') {
        const cleaned = text.replace(/\n$/, '');
        if (lineNum > 0 && !markSeen(lastFile, lineNum)) continue;
        if (lastMatch) {
          if (!lastMatch.context) lastMatch.context = [];
          lastMatch.context.push(cleaned);
        } else {
          pendingContextBefore.push({ lineNum, text: cleaned });
        }
      }
      continue;
    }
    if (type === 'match') {
      const file = entry.data?.path?.text || lastFile || '';
      if (ignoredSet.size > 0 && pathHasIgnoredSegment(file, ignoredSet)) {
        pendingContextBefore = [];
        continue;
      }
      const lineNumber = typeof entry.data?.line_number === 'number' ? entry.data.line_number : 0;
      if (lineNumber > 0 && !markSeen(file, lineNumber)) {
        pendingContextBefore = [];
        continue;
      }
      const text = entry.data?.lines?.text;
      const content = typeof text === 'string' ? text.replace(/\n$/, '') : '';
      const m: GrepMatch = { file, line: lineNumber, content };
      if (contextLines > 0 && pendingContextBefore.length > 0) {
        m.context = pendingContextBefore.map((c) => c.text);
        pendingContextBefore = [];
      }
      matches.push(m);
      lastMatch = m;
      if (matches.length >= maxCollect) break;
      continue;
    }
    if (type === 'end') {
      lastMatch = null;
      pendingContextBefore = [];
    }
  }
  return matches;
}

/**
 * Parse `grep -rn -H` output into matches, deduplicating `(file, line)` and
 * overlapping context lines so no line is emitted twice.
 */
function parseGrepOutput(
  stdout: string,
  contextLines: number,
  maxCollect: number,
  ignoredSet: ReadonlySet<string>,
): GrepMatch[] {
  const matches: GrepMatch[] = [];
  const seenLinesByFile = new Map<string, Set<number>>();
  const markSeen = (file: string, lineNum: number): boolean => {
    let set = seenLinesByFile.get(file);
    if (!set) {
      set = new Set();
      seenLinesByFile.set(file, set);
    }
    if (set.has(lineNum)) return false;
    set.add(lineNum);
    return true;
  };

  const groups = contextLines > 0 ? stdout.split(/^--$/m) : [stdout];
  for (const group of groups) {
    const lines = group.split('\n').filter((l) => l.length > 0);
    const groupMatches: GrepMatch[] = [];
    let groupContext: string[] = [];
    for (const line of lines) {
      const matchRe = /^([^:]+):(\d+):(.*)$/;
      const ctxRe = /^([^:]+)-(\d+)-(.*)$/;
      let m = matchRe.exec(line);
      let isMatch = true;
      if (!m && contextLines > 0) {
        m = ctxRe.exec(line);
        isMatch = false;
      }
      if (!m) continue;
      const file = m[1];
      if (ignoredSet.size > 0 && pathHasIgnoredSegment(file, ignoredSet)) continue;
      const lineNumber = parseInt(m[2], 10);
      const content = m[3];
      if (!markSeen(file, lineNumber)) continue;
      if (isMatch) {
        const entry: GrepMatch = { file, line: lineNumber, content };
        if (contextLines > 0 && groupContext.length > 0) {
          entry.context = [...groupContext];
          groupContext = [];
        }
        groupMatches.push(entry);
      } else if (contextLines > 0) {
        if (groupMatches.length > 0) {
          const last = groupMatches[groupMatches.length - 1];
          if (!last.context) last.context = [];
          last.context.push(content);
        } else {
          groupContext.push(content);
        }
      }
    }
    for (const gm of groupMatches) {
      if (matches.length >= maxCollect) break;
      matches.push(gm);
    }
    if (matches.length >= maxCollect) break;
  }
  return matches.slice(0, maxCollect);
}

const grepFilesTool: NativeToolDefinition = {
  // The remote search command can interpret the caller-supplied path as an option.
  annotations: destroys(),
  description:
    `Search files by regex (skips node_modules/.git/dist by default; limit ${DEFAULT_MAX_RESULTS}); use \`filesOnly: true\` to locate files first, or \`paths\`/\`patterns\` to batch searches.`,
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
        description: 'Regex pattern to search for (omit when using `patterns`).',
      },
      patterns: {
        type: 'array',
        items: { type: 'string' },
        description: `Multiple regex patterns to search in one call (up to ${MAX_PATTERNS}).`,
      },
      path: {
        type: 'string',
        description: 'Optional file or directory to search within. Defaults to workingDir.',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: `Multiple files or directories to search in one call (up to ${MAX_PATHS}).`,
      },
      contextLines: {
        type: 'integer',
        description: `Context lines before and after each match (0..50, default ${DEFAULT_CONTEXT_LINES}).`,
        minimum: 0,
        maximum: 50,
        default: DEFAULT_CONTEXT_LINES,
      },
      maxResults: {
        type: 'integer',
        description: `Max matches to return (default ${DEFAULT_MAX_RESULTS}, max ${MAX_MAX_RESULTS}).`,
        minimum: 1,
        maximum: MAX_MAX_RESULTS,
        default: DEFAULT_MAX_RESULTS,
      },
      offset: {
        type: 'integer',
        description: 'Skip this many matches for pagination. Default 0.',
        minimum: 0,
        default: 0,
      },
      filesOnly: {
        type: 'boolean',
        description: 'Return only matching file paths and per-file match counts (cheapest way to locate files).',
        default: false,
      },
      includeIgnored: {
        type: 'boolean',
        description: 'Search inside ignored folders like node_modules, .git, and dist. Default false.',
        default: false,
      },
      force: {
        type: 'boolean',
        description: 'Return results even if unchanged since an identical search earlier in this run.',
        default: false,
      },
    },
    required: ['environmentId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<GrepFilesArgs>;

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
      if (p.length > 1024) {
        return validationError('pattern is too long (>1024 chars)');
      }
    }

    const targets: string[] = [];
    if (args.path !== undefined) {
      if (typeof args.path !== 'string' || args.path.length === 0) {
        return validationError('path, when provided, must be a non-empty string');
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
    if (targets.length === 0) targets.push('.');

    let contextLines = DEFAULT_CONTEXT_LINES;
    if (args.contextLines !== undefined) {
      if (typeof args.contextLines !== 'number' || !Number.isInteger(args.contextLines) || args.contextLines < 0 || args.contextLines > 50) {
        return validationError('contextLines must be an integer in 0..50');
      }
      contextLines = args.contextLines;
    }
    const explicitMax = args.maxResults !== undefined;
    let maxResults = DEFAULT_MAX_RESULTS;
    if (args.maxResults !== undefined) {
      if (typeof args.maxResults !== 'number' || !Number.isInteger(args.maxResults) || args.maxResults < 1 || args.maxResults > MAX_MAX_RESULTS) {
        return validationError(`maxResults must be an integer in 1..${MAX_MAX_RESULTS}`);
      }
      maxResults = args.maxResults;
    }
    let offset = 0;
    if (args.offset !== undefined) {
      if (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0) {
        return validationError('offset must be a non-negative integer');
      }
      offset = args.offset;
    }
    const filesOnly = args.filesOnly === true;
    const includeIgnored = args.includeIgnored === true;
    const force = args.force === true;

    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError('NO_USER', 'grep_files requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.');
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

    // ── Probe for ripgrep ──────────────────────────────────────────────────
    let useRg = false;
    try {
      const probe = await session.exec('command -v rg', {});
      useRg = probe.exitCode === 0 && probe.stdout.trim().length > 0;
    } catch {
      useRg = false;
    }

    // ── Build the search command ───────────────────────────────────────────
    const ignoredDirs = resolveIgnoredDirs(targets, includeIgnored);
    const ignoredSet = new Set(ignoredDirs);
    const patternFlags = patterns.map((p) => `-e ${shellQuote(p)}`).join(' ');
    const targetArgs = targets.map(shellQuote).join(' ');
    // Collect one extra past offset+maxResults so we know whether more exist.
    const collectCap = Math.min(MAX_MAX_RESULTS + 1, offset + maxResults + 1);
    const perFileCap = filesOnly ? MAX_MAX_RESULTS : collectCap;

    let command: string;
    if (useRg) {
      const ctxFlag = !filesOnly && contextLines > 0 ? `--context ${contextLines} ` : '';
      const ignoreFlags = includeIgnored
        ? '--no-ignore --hidden '
        : ignoredDirs.map((d) => `--glob ${shellQuote(`!${d}/**`)}`).join(' ') + (ignoredDirs.length ? ' ' : '');
      command = `rg --json --line-number --no-heading -m ${perFileCap} ${ignoreFlags}${ctxFlag}${patternFlags} ${targetArgs}`;
    } else {
      const ctxFlag = !filesOnly && contextLines > 0 ? `-A ${contextLines} -B ${contextLines} ` : '';
      const excludeFlags = ignoredDirs.map((d) => `--exclude-dir=${shellQuote(d)}`).join(' ') + (ignoredDirs.length ? ' ' : '');
      command = `grep -r -n -H -E -m ${perFileCap} ${excludeFlags}${ctxFlag}${patternFlags} ${targetArgs}`;
    }

    // ── Exec ────────────────────────────────────────────────────────────────
    let result;
    try {
      result = await session.exec(command, {});
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return toolError('GREP_FAILED', `Search exec failed: ${msg}`, {
        environmentId: args.environmentId,
        pattern: patterns.length === 1 ? patterns[0] : patterns,
        engine: useRg ? 'rg' : 'grep',
      });
    }

    if (result.exitCode !== 0 && result.exitCode !== 1) {
      return toolError(
        'GREP_FAILED',
        `Search command exited with code ${result.exitCode}: ${result.stderr || result.stdout}`,
        {
          environmentId: args.environmentId,
          pattern: patterns.length === 1 ? patterns[0] : patterns,
          exitCode: result.exitCode,
          engine: useRg ? 'rg' : 'grep',
        },
      );
    }

    // ── Parse + filter ignored segments before counting toward collectCap ──
    const parsed = useRg
      ? parseRgJson(result.stdout, filesOnly ? 0 : contextLines, filesOnly ? 10_000 : collectCap, ignoredSet)
      : parseGrepOutput(result.stdout, filesOnly ? 0 : contextLines, filesOnly ? 10_000 : collectCap, ignoredSet);

    const scopeKey = dedupScopeKey(context, args.environmentId);
    const queryKey = JSON.stringify({ patterns, targets, contextLines, maxResults, offset, filesOnly, includeIgnored });

    // ── filesOnly mode ─────────────────────────────────────────────────────
    if (filesOnly) {
      const counts = new Map<string, number>();
      for (const m of parsed) {
        counts.set(m.file, (counts.get(m.file) ?? 0) + 1);
      }
      const allFiles = [...counts.entries()].map(([file, count]) => ({ file, matches: count }));
      const paged = allFiles.slice(offset, offset + maxResults);
      const truncated = offset + paged.length < allFiles.length || result.truncated;
      const nextOffset = truncated ? offset + paged.length : undefined;
      const payload = {
        files: paged,
        totalFiles: allFiles.length,
        totalMatches: parsed.length,
        truncated,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
        ...(truncated
          ? { note: `Showing ${paged.length} of ${allFiles.length} files. Pass offset: ${nextOffset} or narrow path/pattern.` }
          : {}),
        pattern: patterns.length === 1 ? patterns[0] : patterns,
        path: targets.length === 1 ? targets[0] : targets,
        engine: useRg ? 'rg' : 'grep',
        environmentId: args.environmentId,
      };
      const payloadText = JSON.stringify(payload);
      if (scopeKey && !force && checkAndRecordQueryResult(scopeKey, 'grep_files', queryKey, payloadText)) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              unchanged: true,
              totalFiles: allFiles.length,
              totalMatches: parsed.length,
              note: 'Unchanged since earlier grep_files call in this run; pass force: true to repeat.',
              environmentId: args.environmentId,
            }),
          }],
        };
      }
      return { content: [{ type: 'text', text: payloadText }] };
    }

    // ── Standard match mode with line-length + total-char budget ───────────
    let highlightRe: RegExp | null = null;
    try {
      highlightRe = new RegExp(patterns[0]);
    } catch {
      highlightRe = null;
    }

    const charBudget = force ? 64_000 : explicitMax ? EXPLICIT_MAX_CHARS : DEFAULT_MAX_CHARS;
    const sliced = parsed.slice(offset);
    const outMatches: GrepMatch[] = [];
    let charsUsed = 0;
    let charCapped = false;

    for (let i = 0; i < sliced.length && outMatches.length < maxResults; i++) {
      const m = sliced[i];
      const entry: GrepMatch = {
        file: m.file,
        line: m.line,
        content: force ? m.content : truncateLine(m.content, highlightRe),
        ...(m.context && m.context.length > 0
          ? { context: force ? m.context : m.context.map((c) => truncateLine(c, null)) }
          : {}),
      };
      const entryChars = JSON.stringify(entry).length;
      if (outMatches.length > 0 && charsUsed + entryChars > charBudget) {
        charCapped = true;
        break;
      }
      outMatches.push(entry);
      charsUsed += entryChars;
    }

    const hasMore = charCapped || parsed.length > offset + outMatches.length || outMatches.length >= maxResults || result.truncated;
    const nextOffset = hasMore ? offset + outMatches.length : undefined;
    const note = hasMore
      ? `Showing ${outMatches.length} match${outMatches.length === 1 ? '' : 'es'}${charCapped ? ' (size cap)' : ''}. Pass offset: ${nextOffset}, narrow path/pattern, or use filesOnly: true.`
      : undefined;

    const payload = {
      matches: outMatches,
      total: outMatches.length,
      truncated: hasMore,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      ...(note ? { note } : {}),
      pattern: patterns.length === 1 ? patterns[0] : patterns,
      path: targets.length === 1 ? targets[0] : targets,
      engine: useRg ? 'rg' : 'grep',
      environmentId: args.environmentId,
    };
    const payloadText = JSON.stringify(payload);

    if (scopeKey && !force && checkAndRecordQueryResult(scopeKey, 'grep_files', queryKey, payloadText)) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            unchanged: true,
            total: outMatches.length,
            note: 'Unchanged since earlier grep_files call in this run; pass force: true to repeat.',
            environmentId: args.environmentId,
          }),
        }],
      };
    }

    return { content: [{ type: 'text', text: payloadText }] };
  },
};

export default grepFilesTool;
module.exports = grepFilesTool;
