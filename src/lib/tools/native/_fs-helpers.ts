/**
 * Shared helpers for the workspace filesystem tools (`read_file`, `grep_files`,
 * `list_dir`, `glob`):
 *
 * - Default noisy-directory ignore list (`node_modules`, `.git`, `dist`, etc.)
 *   that automatically steps aside when the caller explicitly asks for one of
 *   those directories or passes `includeIgnored: true`.
 * - Line-range normalization and overlap coalescing so a single call never
 *   returns the same line twice.
 * - Per-run SHA-256 content deduplication cache for model callers so unchanged
 *   files or identical searches are never dumped into context twice.
 *
 * @module lib/tools/native/_fs-helpers
 */

import { createHash } from 'node:crypto';
import type { NativeToolContext } from '../native-registry';
import { isModelCaller } from '../caller-trust';

/** Directories left out by default unless explicitly requested or `includeIgnored: true`. */
export const DEFAULT_IGNORED_DIRS: readonly string[] = [
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.nuxt',
  '.turbo',
  '.svelte-kit',
];

/**
 * True when any path segment in `pathOrPattern` explicitly names `dirName`
 * (e.g. `node_modules/pkg/index.ts`, `/workspace/.git/HEAD`, `dist/**`).
 */
export function mentionsDir(pathOrPattern: string, dirName: string): boolean {
  const segments = pathOrPattern.replace(/\\/g, '/').split('/');
  return segments.some((seg) => seg === dirName);
}

/**
 * Compute the active ignore list for a call.
 *
 * - When `includeIgnored` is true, default ignores are dropped (only explicit
 *   `extraIgnore` entries apply).
 * - Any default ignored directory explicitly named in `targets` (paths or
 *   patterns) is removed so asking for `node_modules/...` works as expected.
 */
export function resolveIgnoredDirs(
  targets: readonly string[],
  includeIgnored = false,
  extraIgnore: readonly string[] = [],
): string[] {
  const result = new Set<string>();
  if (!includeIgnored) {
    for (const dir of DEFAULT_IGNORED_DIRS) {
      if (!targets.some((t) => mentionsDir(t, dir))) {
        result.add(dir);
      }
    }
  }
  for (const name of extraIgnore) {
    if (name) result.add(name);
  }
  return [...result];
}

/** True when any path segment of `relPath` is in `ignoredSet`. */
export function pathHasIgnoredSegment(relPath: string, ignoredSet: ReadonlySet<string>): boolean {
  if (ignoredSet.size === 0) return false;
  const segments = relPath.replace(/\\/g, '/').split('/');
  return segments.some((seg) => ignoredSet.has(seg));
}

// ── Line-range merging ───────────────────────────────────────────────────────

/** Half-open 0-indexed line interval `[start, end)`. */
export interface LineInterval {
  start: number;
  end: number;
}

/**
 * Sort and coalesce overlapping or adjacent `[start, end)` intervals so no
 * line is ever returned twice.
 */
export function mergeLineIntervals(intervals: readonly LineInterval[]): LineInterval[] {
  const valid = intervals
    .filter((iv) => iv.end > iv.start)
    .map((iv) => ({ start: iv.start, end: iv.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length <= 1) return valid;

  const merged: LineInterval[] = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = valid[i];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Subtract already-seen intervals `seen` from `requested`, returning only the
 * portions of `requested` that have not been seen before.
 */
export function subtractLineIntervals(
  requested: readonly LineInterval[],
  seen: readonly LineInterval[],
): LineInterval[] {
  if (seen.length === 0) return mergeLineIntervals(requested);
  const normSeen = mergeLineIntervals(seen);
  const remaining: LineInterval[] = [];

  for (const req of mergeLineIntervals(requested)) {
    let curStart = req.start;
    const curEnd = req.end;
    for (const s of normSeen) {
      if (s.end <= curStart) continue;
      if (s.start >= curEnd) break;
      if (s.start > curStart) {
        remaining.push({ start: curStart, end: s.start });
      }
      curStart = Math.max(curStart, s.end);
      if (curStart >= curEnd) break;
    }
    if (curStart < curEnd) {
      remaining.push({ start: curStart, end: curEnd });
    }
  }

  return remaining;
}

// ── Per-run SHA-256 content deduplication cache ──────────────────────────────

const MAX_FILE_CACHE_ENTRIES = 4000;
const MAX_QUERY_CACHE_ENTRIES = 4000;

interface SeenFileRecord {
  sha256: string;
  ranges: LineInterval[];
  updatedAt: number;
}

interface SeenQueryRecord {
  sha256: string;
  updatedAt: number;
}

const seenFiles = new Map<string, SeenFileRecord>();
const seenQueries = new Map<string, SeenQueryRecord>();

export function __clearFsDedupCacheForTests(): void {
  seenFiles.clear();
  seenQueries.clear();
}

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Build a dedup scope key for model calls that belong to a run or session.
 * Returns `null` for non-model callers (graph/automation fixed steps) or when
 * there is no run/session identity, ensuring fixed steps never have content
 * elided.
 */
export function dedupScopeKey(
  context: NativeToolContext | null | undefined,
  environmentId: string,
): string | null {
  if (!isModelCaller(context)) return null;
  const runOrSession =
    context?.runId ||
    (typeof context?.state?.sessionId === 'string' && context.state.sessionId) ||
    (typeof context?.privateDesktopAgentId === 'string' && context.privateDesktopAgentId) ||
    null;
  if (!runOrSession) return null;
  return `${runOrSession}:${environmentId}`;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Check which parts of `requested` line intervals for `path` are unseen for
 * the current file content `sha256`. If the file changed since the last read,
 * old ranges are invalidated and all `requested` intervals are returned.
 */
export function checkUnseenFileRanges(
  scopeKey: string,
  filePath: string,
  fileSha256: string,
  requested: readonly LineInterval[],
): { unseen: LineInterval[]; skippedLines: number } {
  const key = `${scopeKey}:${filePath}`;
  const existing = seenFiles.get(key);
  const mergedReq = mergeLineIntervals(requested);

  if (!existing || existing.sha256 !== fileSha256) {
    return { unseen: mergedReq, skippedLines: 0 };
  }

  const unseen = subtractLineIntervals(mergedReq, existing.ranges);
  const reqCount = mergedReq.reduce((acc, r) => acc + (r.end - r.start), 0);
  const unseenCount = unseen.reduce((acc, r) => acc + (r.end - r.start), 0);
  return { unseen, skippedLines: Math.max(0, reqCount - unseenCount) };
}

/** Record that `delivered` line intervals of `filePath` (at `fileSha256`) were sent to the model. */
export function recordSeenFileRanges(
  scopeKey: string,
  filePath: string,
  fileSha256: string,
  delivered: readonly LineInterval[],
): void {
  if (delivered.length === 0) return;
  const key = `${scopeKey}:${filePath}`;
  const existing = seenFiles.get(key);
  const nextRanges =
    existing && existing.sha256 === fileSha256
      ? mergeLineIntervals([...existing.ranges, ...delivered])
      : mergeLineIntervals(delivered);
  lruSet(
    seenFiles,
    key,
    { sha256: fileSha256, ranges: nextRanges, updatedAt: Date.now() },
    MAX_FILE_CACHE_ENTRIES,
  );
}

/**
 * Check whether an identical tool query already returned the exact same
 * payload hash earlier in this run. Updates the cache when fresh.
 */
export function checkAndRecordQueryResult(
  scopeKey: string,
  toolName: string,
  queryKey: string,
  payloadText: string,
  minDedupChars = 300,
): boolean {
  if (payloadText.length < minDedupChars) return false;
  const key = `${scopeKey}:${toolName}:${queryKey}`;
  const hash = sha256Hex(payloadText);
  const existing = seenQueries.get(key);
  if (existing && existing.sha256 === hash) {
    existing.updatedAt = Date.now();
    return true;
  }
  lruSet(seenQueries, key, { sha256: hash, updatedAt: Date.now() }, MAX_QUERY_CACHE_ENTRIES);
  return false;
}
