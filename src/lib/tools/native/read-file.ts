/**
 * Read File — Native FS Tool (Env Phase C — fs pack)
 *
 * Read one or more files (or specific line ranges) from a managed Environment
 * via the EnvironmentSession's SFTP channel. Returns content with 1-indexed
 * line-number prefixes (e.g. `42\tconst x = 1`), enforces sensible line and
 * character limits with a clear note how to read more, coalesces overlapping
 * ranges, and skips content already delivered unchanged earlier in the same
 * model run unless `force: true`.
 */

import { reads } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import {
  checkUnseenFileRanges,
  dedupScopeKey,
  mergeLineIntervals,
  recordSeenFileRanges,
  sha256Hex,
  type LineInterval,
} from './_fs-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface LineRangeArg {
  offset?: number;
  limit?: number;
  startLine?: number;
  endLine?: number;
}

interface FileReadSpec extends LineRangeArg {
  path: string;
  ranges?: LineRangeArg[];
}

interface ReadFileArgs extends LineRangeArg {
  environmentId: string;
  path?: string;
  ranges?: LineRangeArg[];
  files?: FileReadSpec[];
  force?: boolean;
}

const DEFAULT_OFFSET = 0;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 10_000;
const DEFAULT_MAX_CHARS = 16_000;
const EXPLICIT_MAX_CHARS = 32_000;
const FORCE_MAX_CHARS = 64_000;
const MAX_LINE_CHARS = 800;
const MAX_FILES_PER_CALL = 20;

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

interface NormalizedRange {
  offset: number;
  limit: number;
  explicitLimit: boolean;
}

function validateRange(r: LineRangeArg, label: string): { ok: true; range: NormalizedRange } | { ok: false; error: string } {
  if (r.offset !== undefined && (typeof r.offset !== 'number' || !Number.isInteger(r.offset) || r.offset < 0)) {
    return { ok: false, error: `${label}offset must be a non-negative integer` };
  }
  if (r.limit !== undefined) {
    if (typeof r.limit !== 'number' || !Number.isInteger(r.limit) || r.limit < 1) {
      return { ok: false, error: `${label}limit must be a positive integer` };
    }
    if (r.limit > MAX_LIMIT) {
      return { ok: false, error: `${label}limit must be <= ${MAX_LIMIT}` };
    }
  }
  if (r.startLine !== undefined && (typeof r.startLine !== 'number' || !Number.isInteger(r.startLine) || r.startLine < 1)) {
    return { ok: false, error: `${label}startLine must be a positive integer (>= 1)` };
  }
  if (r.endLine !== undefined && (typeof r.endLine !== 'number' || !Number.isInteger(r.endLine) || r.endLine < 1)) {
    return { ok: false, error: `${label}endLine must be a positive integer (>= 1)` };
  }

  let offset = r.offset ?? DEFAULT_OFFSET;
  let limit = r.limit ?? DEFAULT_LIMIT;
  let explicitLimit = r.limit !== undefined;

  if (r.startLine !== undefined) {
    offset = r.startLine - 1;
    if (r.endLine !== undefined) {
      if (r.endLine < r.startLine) {
        return { ok: false, error: `${label}endLine must be >= startLine` };
      }
      limit = Math.min(MAX_LIMIT, r.endLine - r.startLine + 1);
      explicitLimit = true;
    }
  } else if (r.endLine !== undefined) {
    if (r.endLine <= offset) {
      return { ok: false, error: `${label}endLine must be > offset` };
    }
    limit = Math.min(MAX_LIMIT, r.endLine - offset);
    explicitLimit = true;
  }

  return { ok: true, range: { offset, limit, explicitLimit } };
}

function capDisplayLine(line: string, force: boolean): string {
  if (force || line.length <= MAX_LINE_CHARS) return line;
  const omitted = line.length - MAX_LINE_CHARS;
  return `${line.slice(0, MAX_LINE_CHARS)} …[${omitted} chars omitted; pass force: true for full line]`;
}

function formatIntervals(intervals: readonly LineInterval[]): string {
  return intervals.map((iv) => `${iv.start + 1}-${iv.end}`).join(', ');
}

interface RenderedFileRead {
  path: string;
  content: string;
  lineCount: number;
  totalLines: number;
  truncated: boolean;
  offset: number;
  limit: number;
  nextOffset?: number;
  unchanged?: boolean;
  note?: string;
  ranges?: Array<{ startLine: number; endLine: number }>;
  charsUsed: number;
  charCapped: boolean;
}

function renderFileRanges(params: {
  path: string;
  text: string;
  requestedRanges: NormalizedRange[];
  charBudget: number;
  scopeKey: string | null;
  force: boolean;
  multiRangeMode: boolean;
}): RenderedFileRead {
  const { path, text, requestedRanges, charBudget, scopeKey, force, multiRangeMode } = params;
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const totalLines = lines.length;

  const firstReq = requestedRanges[0] ?? { offset: 0, limit: DEFAULT_LIMIT, explicitLimit: false };
  const clampedIntervals: LineInterval[] = requestedRanges.map((r) => {
    const start = Math.min(r.offset, totalLines);
    const end = Math.min(start + r.limit, totalLines);
    return { start, end };
  });
  const mergedRequested = mergeLineIntervals(clampedIntervals);
  const fileSha = scopeKey ? sha256Hex(text) : '';

  let toDeliver = mergedRequested;
  let skippedUnchanged = 0;
  if (scopeKey && !force && mergedRequested.length > 0) {
    const check = checkUnseenFileRanges(scopeKey, path, fileSha, mergedRequested);
    toDeliver = check.unseen;
    skippedUnchanged = check.skippedLines;
  }

  // All requested lines were already delivered unchanged earlier in this run.
  if (mergedRequested.length > 0 && toDeliver.length === 0 && skippedUnchanged > 0) {
    const first = mergedRequested[0];
    const last = mergedRequested[mergedRequested.length - 1];
    const hasMore = last.end < totalLines;
    return {
      path,
      content: '',
      lineCount: 0,
      totalLines,
      truncated: hasMore || first.start > 0,
      offset: first.start,
      limit: firstReq.limit,
      ...(hasMore ? { nextOffset: last.end } : {}),
      unchanged: true,
      note: `Unchanged since earlier read in this run (lines ${formatIntervals(mergedRequested)}); pass force: true to return content again.${hasMore ? ` More lines follow at offset: ${last.end}.` : ''}`,
      charsUsed: 0,
      charCapped: false,
    };
  }

  // Render unseen intervals within `charBudget`.
  const blocks: string[] = [];
  const deliveredIntervals: LineInterval[] = [];
  let charsUsed = 0;
  let lineCount = 0;
  let charCapped = false;
  let stoppedAtLine: number | undefined;

  for (const iv of toDeliver) {
    const blockLines: string[] = [];
    let deliveredEnd = iv.start;

    for (let idx = iv.start; idx < iv.end; idx++) {
      const formatted = `${idx + 1}\t${capDisplayLine(lines[idx], force)}`;
      const addLen = formatted.length + (blockLines.length > 0 ? 1 : 0);
      if (charsUsed + addLen > charBudget && lineCount > 0) {
        charCapped = true;
        stoppedAtLine = idx;
        break;
      }
      blockLines.push(formatted);
      charsUsed += addLen;
      lineCount++;
      deliveredEnd = idx + 1;
    }

    if (deliveredEnd > iv.start) {
      deliveredIntervals.push({ start: iv.start, end: deliveredEnd });
      if (multiRangeMode && toDeliver.length > 1) {
        blocks.push(`--- lines ${iv.start + 1}-${deliveredEnd} ---\n${blockLines.join('\n')}`);
      } else {
        blocks.push(blockLines.join('\n'));
      }
    }

    if (charCapped) break;
  }

  if (scopeKey && deliveredIntervals.length > 0) {
    recordSeenFileRanges(scopeKey, path, fileSha, deliveredIntervals);
  }

  const content = blocks.join('\n');
  const sliceStart = Math.min(firstReq.offset, totalLines);
  const lastDeliveredEnd =
    deliveredIntervals.length > 0
      ? deliveredIntervals[deliveredIntervals.length - 1].end
      : sliceStart;
  const truncated = charCapped || lineCount + skippedUnchanged < totalLines;
  const nextOffset =
    stoppedAtLine !== undefined
      ? stoppedAtLine
      : lastDeliveredEnd < totalLines
        ? lastDeliveredEnd
        : undefined;

  const notes: string[] = [];
  if (skippedUnchanged > 0) {
    notes.push(`Skipped ${skippedUnchanged} unchanged line${skippedUnchanged === 1 ? '' : 's'} already read earlier in this run.`);
  }
  if (charCapped && stoppedAtLine !== undefined) {
    notes.push(
      `Stopped at line ${stoppedAtLine} of ${totalLines} (size cap). Pass offset: ${stoppedAtLine} (or startLine: ${stoppedAtLine + 1}) to read more.`,
    );
  } else if (nextOffset !== undefined && truncated && lineCount > 0) {
    notes.push(
      `Showing lines ${formatIntervals(deliveredIntervals)} of ${totalLines}. Pass offset: ${nextOffset} (or startLine: ${nextOffset + 1}) to read more.`,
    );
  }

  return {
    path,
    content,
    lineCount,
    totalLines,
    truncated,
    offset: sliceStart,
    limit: firstReq.limit,
    ...(nextOffset !== undefined && truncated ? { nextOffset } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
    ...(multiRangeMode
      ? { ranges: deliveredIntervals.map((iv) => ({ startLine: iv.start + 1, endLine: iv.end })) }
      : {}),
    charsUsed,
    charCapped,
  };
}

const rangeItemSchema = {
  type: 'object',
  properties: {
    offset: { type: 'integer', minimum: 0, description: '0-based line offset.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Max lines (default ${DEFAULT_LIMIT}).` },
    startLine: { type: 'integer', minimum: 1, description: '1-based start line (inclusive).' },
    endLine: { type: 'integer', minimum: 1, description: '1-based end line (inclusive).' },
  },
};

const readFileTool: NativeToolDefinition = {
  annotations: reads(),
  description:
    `Read one or more files with line numbers (default ${DEFAULT_LIMIT} lines); pass \`files\` or \`ranges\` to batch reads in one call, and \`offset\`/\`startLine\` to page.`,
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
        description: 'Absolute path to a single file to read (omit when using `files`).',
      },
      offset: {
        type: 'integer',
        description: '0-based lines to skip from the start. Default 0.',
        minimum: 0,
        default: DEFAULT_OFFSET,
      },
      limit: {
        type: 'integer',
        description: `Max lines to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
      },
      startLine: {
        type: 'integer',
        description: '1-based start line (inclusive); alternative to offset.',
        minimum: 1,
      },
      endLine: {
        type: 'integer',
        description: '1-based end line (inclusive); alternative to limit.',
        minimum: 1,
      },
      ranges: {
        type: 'array',
        items: rangeItemSchema,
        description: 'Multiple line ranges to read from `path` in one call (overlaps merged).',
      },
      files: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute file path.' },
            offset: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
            startLine: { type: 'integer', minimum: 1 },
            endLine: { type: 'integer', minimum: 1 },
            ranges: { type: 'array', items: rangeItemSchema },
          },
          required: ['path'],
        },
        description: `Read several files (and optional ranges) in one call (up to ${MAX_FILES_PER_CALL}).`,
      },
      force: {
        type: 'boolean',
        description: 'Return content even if the same unchanged lines were already read earlier in this run.',
        default: false,
      },
    },
    required: ['environmentId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<ReadFileArgs>;

    // ── Validation ─────────────────────────────────────────────────────────
    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }
    const hasPath = typeof args.path === 'string' && args.path.length > 0;
    const hasFiles = Array.isArray(args.files) && args.files.length > 0;
    if (args.path !== undefined && (typeof args.path !== 'string' || args.path.length === 0)) {
      return validationError('path must be a non-empty string');
    }
    if (args.files !== undefined && (!Array.isArray(args.files) || args.files.length === 0)) {
      return validationError('files, when provided, must be a non-empty array');
    }
    if (!hasPath && !hasFiles) {
      return validationError('path or files is required');
    }
    if (args.force !== undefined && typeof args.force !== 'boolean') {
      return validationError('force must be a boolean');
    }

    // Build normalized per-file request list, merging duplicate paths.
    const fileMap = new Map<string, { path: string; ranges: NormalizedRange[]; multiRange: boolean }>();

    const addFileSpec = (spec: FileReadSpec, label: string): string | null => {
      if (!spec || typeof spec.path !== 'string' || spec.path.length === 0) {
        return `${label}path is required and must be a non-empty string`;
      }
      const rawRanges: LineRangeArg[] =
        Array.isArray(spec.ranges) && spec.ranges.length > 0
          ? spec.ranges
          : [{ offset: spec.offset, limit: spec.limit, startLine: spec.startLine, endLine: spec.endLine }];

      const normalized: NormalizedRange[] = [];
      for (let i = 0; i < rawRanges.length; i++) {
        const res = validateRange(rawRanges[i] ?? {}, `${label}range[${i}].`);
        if (!res.ok) return res.error;
        normalized.push(res.range);
      }

      const existing = fileMap.get(spec.path);
      if (existing) {
        existing.ranges.push(...normalized);
        existing.multiRange = true;
      } else {
        fileMap.set(spec.path, {
          path: spec.path,
          ranges: normalized,
          multiRange: Array.isArray(spec.ranges) && spec.ranges.length > 0,
        });
      }
      return null;
    };

    if (hasPath) {
      if (args.ranges !== undefined && !Array.isArray(args.ranges)) {
        return validationError('ranges must be an array');
      }
      const err = addFileSpec(
        {
          path: args.path!,
          offset: args.offset,
          limit: args.limit,
          startLine: args.startLine,
          endLine: args.endLine,
          ranges: args.ranges,
        },
        '',
      );
      if (err) return validationError(err);
    }

    if (hasFiles) {
      if (args.files!.length > MAX_FILES_PER_CALL) {
        return validationError(`files supports at most ${MAX_FILES_PER_CALL} entries per call`);
      }
      for (let i = 0; i < args.files!.length; i++) {
        const err = addFileSpec(args.files![i], `files[${i}].`);
        if (err) return validationError(err);
      }
    }

    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError('NO_USER', 'read_file requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.');
    }

    // ── Load + access-check + secret-resolve ────────────────────────────────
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

    // ── Acquire session ─────────────────────────────────────────────────────
    let session;
    try {
      session = await environmentManager.acquire(env, sshKey, userId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return toolError('ENV_ACQUIRE_FAILED', `Failed to acquire environment session: ${msg}`, {
        environmentId: args.environmentId,
      });
    }

    const force = args.force === true;
    const scopeKey = dedupScopeKey(context, args.environmentId);
    const specs = [...fileMap.values()];

    // ── Single-file path (preserves exact top-level output shape) ──────────
    if (!hasFiles && specs.length === 1) {
      const spec = specs[0];
      let buffer: Buffer;
      try {
        buffer = await session.sftpRead(spec.path);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_READ_FAILED';
        return toolError(code, `Failed to read ${spec.path}: ${msg}`, {
          environmentId: args.environmentId,
          path: spec.path,
        });
      }

      const explicit = spec.ranges.some((r) => r.explicitLimit);
      const charBudget = force ? FORCE_MAX_CHARS : explicit ? EXPLICIT_MAX_CHARS : DEFAULT_MAX_CHARS;
      const rendered = renderFileRanges({
        path: spec.path,
        text: buffer.toString('utf8'),
        requestedRanges: spec.ranges,
        charBudget,
        scopeKey,
        force,
        multiRangeMode: spec.multiRange,
      });

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            content: rendered.content,
            lineCount: rendered.lineCount,
            totalLines: rendered.totalLines,
            truncated: rendered.truncated,
            offset: rendered.offset,
            limit: rendered.limit,
            ...(rendered.nextOffset !== undefined ? { nextOffset: rendered.nextOffset } : {}),
            ...(rendered.unchanged ? { unchanged: true } : {}),
            ...(rendered.ranges ? { ranges: rendered.ranges } : {}),
            ...(rendered.note ? { note: rendered.note } : {}),
            path: spec.path,
            environmentId: args.environmentId,
          }),
        }],
      };
    }

    // ── Multi-file path ────────────────────────────────────────────────────
    let remainingBudget = force ? FORCE_MAX_CHARS : EXPLICIT_MAX_CHARS;
    const results: AnyObject[] = [];
    let batchTruncated = false;

    for (const spec of specs) {
      if (remainingBudget <= 0) {
        batchTruncated = true;
        results.push({
          path: spec.path,
          truncated: true,
          note: 'Skipped because batch size cap was reached; read this file in a follow-up call.',
        });
        continue;
      }

      let buffer: Buffer;
      try {
        buffer = await session.sftpRead(spec.path);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_READ_FAILED';
        results.push({ path: spec.path, error: msg, code });
        continue;
      }

      const rendered = renderFileRanges({
        path: spec.path,
        text: buffer.toString('utf8'),
        requestedRanges: spec.ranges,
        charBudget: remainingBudget,
        scopeKey,
        force,
        multiRangeMode: spec.multiRange,
      });
      remainingBudget = Math.max(0, remainingBudget - rendered.charsUsed);
      if (rendered.charCapped) batchTruncated = true;

      results.push({
        path: spec.path,
        content: rendered.content,
        lineCount: rendered.lineCount,
        totalLines: rendered.totalLines,
        truncated: rendered.truncated,
        offset: rendered.offset,
        ...(rendered.nextOffset !== undefined ? { nextOffset: rendered.nextOffset } : {}),
        ...(rendered.unchanged ? { unchanged: true } : {}),
        ...(rendered.ranges ? { ranges: rendered.ranges } : {}),
        ...(rendered.note ? { note: rendered.note } : {}),
      });
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          files: results,
          totalFiles: results.length,
          ...(batchTruncated ? { truncated: true, note: 'Batch size cap reached; read remaining files or offsets in a follow-up call.' } : {}),
          environmentId: args.environmentId,
        }),
      }],
    };
  },
};

export default readFileTool;
module.exports = readFileTool;
