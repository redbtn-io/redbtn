/**
 * Read File — Native FS Tool (Env Phase C — fs pack)
 *
 * Read a file from a managed Environment via the EnvironmentSession's SFTP
 * channel. Returns the content with each line prefixed by its 1-indexed line
 * number, so an agent can cite exact positions when proposing edits.
 *
 * Supports `offset` + `limit` for paged reads. `truncated` tells the caller
 * whether more content exists beyond the window. A model gets as many whole
 * lines as fit its limit (`shorten.ts`) and where to go on; the lines
 * themselves are always exactly those of the file.
 */

import { reads } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { isModelCaller } from '../caller-trust';
import { cutMiddle, limitFor, LIMITS } from '../shorten';
import { resolveRunUserIdOrEmpty } from './_run-identity';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface ReadFileArgs {
  environmentId: string;
  path: string;
  offset?: number;
  limit?: number;
}

const DEFAULT_OFFSET = 0;
const DEFAULT_LIMIT = 2000;
const MAX_LIMIT = 10000;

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

/** The lines that fit; of a single line that is longer than that, its beginning and end. */
function linesThatFit(lines: string[], max: number): string[] {
  let size = 0;
  const end = lines.findIndex((line) => (size += line.length + 1) > max);
  return end < 0 ? lines : end === 0 ? [cutMiddle(lines[0], max)] : lines.slice(0, end);
}

const readFileTool: NativeToolDefinition = {
  annotations: reads(),
  description:
    'Read a file from a managed Environment via SFTP. Returns content with each line prefixed by its 1-indexed line number and a tab (e.g. "42\\tconst x = 1") so the LLM can cite exact line positions. Supports offset + limit to read a window of lines from large files. Defaults: offset=0, limit=2000 lines. Requires environmentId.',
  server: 'fs',
  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'ID of the managed Environment configured under /api/v1/environments. Required.',
      },
      path: {
        type: 'string',
        description: 'Absolute path to the file on the remote machine.',
      },
      offset: {
        type: 'integer',
        description: 'Number of lines to skip from the start of the file. Defaults to 0 (read from the top).',
        minimum: 0,
        default: DEFAULT_OFFSET,
      },
      limit: {
        type: 'integer',
        description: `Maximum number of lines to return. Defaults to ${DEFAULT_LIMIT}. Hard cap ${MAX_LIMIT}.`,
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
      },
    },
    required: ['environmentId', 'path'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<ReadFileArgs>;

    // ── Validation ─────────────────────────────────────────────────────────
    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }
    if (!args.path || typeof args.path !== 'string') {
      return validationError('path is required and must be a string');
    }
    let offset = DEFAULT_OFFSET;
    if (args.offset !== undefined) {
      if (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0) {
        return validationError('offset must be a non-negative integer');
      }
      offset = args.offset;
    }
    let limit = DEFAULT_LIMIT;
    if (args.limit !== undefined) {
      if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1) {
        return validationError('limit must be a positive integer');
      }
      if (args.limit > MAX_LIMIT) {
        return validationError(`limit must be <= ${MAX_LIMIT}`);
      }
      limit = args.limit;
    }

    // ── userId source — the DELEGATED caller first (state.callerUserId, set by
    // buildInitialState iff the run executes as executionIdentity:'caller'),
    // then the run owner. An environment and its SSH key are caller-side
    // resources under docs/RUN-AS-CALLER-DELEGATION-SPEC.md, exactly as for the
    // ssh_* tools. Resolving only the owner here is what denied every file/exec
    // tool on a delegated run with ENV_ACCESS_DENIED while ssh_run_async on the
    // SAME environment worked (run_1789534315735_ixbvhn, 2026-09-16).
    // Undelegated runs carry no callerUserId, so they are unchanged.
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

    // ── SFTP read ───────────────────────────────────────────────────────────
    let buffer: Buffer;
    try {
      buffer = await session.sftpRead(args.path);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = /ENOENT|No such file/i.test(msg) ? 'NOT_FOUND' : 'SFTP_READ_FAILED';
      return toolError(code, `Failed to read ${args.path}: ${msg}`, {
        environmentId: args.environmentId,
        path: args.path,
      });
    }

    // ── Slice into the requested line window ───────────────────────────────
    const text = buffer.toString('utf8');
    // Split preserves the trailing newline as an empty trailing element when
    // the file ends with \n — drop it so totalLines reflects the file's real
    // line count rather than text.split('\n').length.
    const lines = text.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const totalLines = lines.length;

    const sliceStart = Math.min(offset, totalLines);
    const sliceEnd = Math.min(sliceStart + limit, totalLines);
    // Prefix each line with its 1-indexed line number + tab.
    const asked = lines.slice(sliceStart, sliceEnd).map((line, idx) => `${sliceStart + idx + 1}\t${line}`);
    const numbered = isModelCaller(context)
      ? linesThatFit(asked, limitFor(context, args.limit === undefined ? LIMITS.answer : LIMITS.asked))
      : asked;

    const lineCount = numbered.length;
    const nextOffset = sliceStart + lineCount;
    const note = lineCount < asked.length
      ? `Lines ${sliceStart + 1}-${nextOffset} of ${totalLines}: more would be too long for one answer. Go on with offset ${nextOffset}.`
      : numbered[0] !== asked[0] ? 'This line is too long for one answer. Read the rest of it with run_command, for example cut -c.' : undefined;

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          content: numbered.join('\n'),
          lineCount,
          totalLines,
          truncated: lineCount < totalLines,
          offset: sliceStart,
          limit,
          ...(note ? { note } : {}),
          path: args.path,
          environmentId: args.environmentId,
        }),
      }],
    };
  },
};

export default readFileTool;
module.exports = readFileTool;
