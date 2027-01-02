/**
 * Interrupt CONTINUATION for neuron steps.
 *
 * George's definition of an interrupt: "it should basically be 'continuing'
 * the turn just with the new context... the run stops and saves states and
 * appends that message and reruns."
 *
 * The interrupted run (A) keeps a per-step record of its in-flight work in
 * Redis (`run:step-resume:{runA}`, field = step key):
 *   - API neurons: the tool-loop transcript (system/user/assistant tool_calls/
 *     tool results), written after every iteration and when the run is stopped
 *     or steered, with a synthetic "interrupted before completion" result for
 *     any call that never returned, and with the text of an answer that was cut
 *     off. This is the ONE place a continued step gets the earlier work from:
 *     of the conversation it takes only what the person has said since.
 *   - CLI neurons (claude-code, agy-cli, codex-cli): the session/conversation/thread id (known
 *     before or captured the moment the CLI emits it) and, on abort, the CLI's
 *     own transcript files, so the session can be resumed on any worker.
 * A completed step deletes its record, and the one it continued.
 *
 * A run can be stopped before it reaches the step. It has no record then, only
 * the note which run it continues (`noteContinuedRun`), and the next one goes
 * on from there.
 *
 * The continuing run (B) is started with `resumeFromRunId = A`, which the
 * engine surfaces as `state.data.previousRun`. When B executes the SAME step
 * (same graph node id + step index) it consumes A's record: the API loop is
 * seeded with A's messages and the CLI `--resume`s A's session, then whatever the
 * person has said since is appended behind an [INTERRUPT NOTICE]. Nothing per graph beyond
 * passing `resumeFromRunId`. A step opts out with `continueInterrupted: false`.
 *
 * Not checkpoint-based on purpose: LangGraph only checkpoints at node
 * boundaries, and an interrupted node never reaches one.
 */
import { sentTime } from '../conversation/message-times';
import * as zlib from 'zlib';
import { createHash } from 'node:crypto';
import { forStoredRun } from './stored-state';
import { redactSensitive } from '../utils/redact-sensitive';
import { RunKeys } from './types';
import { getRunPublisher } from './contextLookup';
import { activeRunContext } from './private-desktops';
import { SHIPPED_PROMPTS, checkInText, promptsFor, type Prompts } from '../config/prompts';
import { fillSlots } from '../utils/node-helpers';

const defaults = SHIPPED_PROMPTS.resume;
import { shownFile, type AttachmentRef } from '../conversation/attachments';
import { mergeMessageContent } from '../nodes/universal/executors/normalizeMessages';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export interface StepResumeRedis {
  hset(key: string, field: string, value: string): Promise<unknown>;
  hget(key: string, field: string): Promise<string | null>;
  hdel(key: string, ...fields: string[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
}

/** Serialisable message, provider-neutral (LangChain message fields). */
export interface StoredMessage {
  sentAtMs?: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: unknown;
  tool_calls?: Array<{ id?: string; name: string; args: AnyObject; type?: string }>;
  tool_call_id?: string;
  name?: string;
  additional_kwargs?: AnyObject;
  /** By their place in `content`: the files whose pictures were there. The line of text that is there now stands for them. */
  pictures?: Record<number, AttachmentRef>;
}

/** One message of the person, before several in a row were joined. */
export interface PersonMessage {
  sentAtMs?: number;
  /** The same for this message in every run (`messageKey`). */
  key: string;
  content: unknown;
}

export interface StepResumeRecord {
  v: 1;
  stepKey: string;
  kind: 'api' | 'cli';
  status: 'in-progress' | 'interrupted';
  neuronId?: string;
  updatedAt: number;
  /** API: the loop transcript. */
  messages?: StoredMessage[];
  /** API: the keys of the person's messages that were known when it was opened. */
  said?: string[];
  /** API: nothing was said or done since: it ends with what the person said last. */
  idle?: boolean;
  /** CLI: 'claude-code' | 'agy-cli' | 'codex-cli' | ... */
  cli?: string;
  /** CLI: session (claude) or conversation (agy) id. */
  sessionId?: string;
  /** CLI: transcript files (relative path -> base64 gzip). */
  files?: Record<string, string>;
}

export const STEP_RESUME_TTL_SECONDS_DEFAULT = defaults.ttlSeconds;
export const MAX_TOOL_RESULT_CHARS = 40_000;
export const MAX_RECORD_BYTES = 6 * 1024 * 1024;
export const INTERRUPTED_TOOL_RESULT = defaults.interrupted;
export const NOT_STARTED_TOOL_RESULT = defaults.notStarted;
export const INTERRUPT_NOTICE_TAG = defaults.tag;
export const CHECKPOINT_MIN_INTERVAL_MS = defaults.checkpointMs;
/** Field of a run's records that names the run it continues. No step key looks like it. */
const CONTINUES = '_continues';

/** Text the agent was still writing when it was stopped. */
export function unfinishedText(text: string, resume = defaults): string {
  return fillSlots(resume.unfinished, { text: text.trimEnd() });
}

export function stepResumeTtlSeconds(resume = defaults): number {
  const raw = Number(process.env.STEP_RESUME_TTL_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : resume.ttlSeconds;
}

/**
 * Stable identity of "this step" across two runs of the same graph:
 * graph node id + step index (set by universalNode), falling back to the
 * step's outputField.
 */
export function stepResumeKey(state: AnyObject, config: AnyObject): string {
  const node = typeof state?._currentGraphNodeId === 'string' ? state._currentGraphNodeId : '';
  const idx = typeof state?._currentStepIndex === 'number' ? state._currentStepIndex : undefined;
  if (node && idx !== undefined) return `${node}#${idx}`;
  return `out:${String(config?.outputField || 'neuron')}`;
}

/** The interrupted run this run continues, if any (and the step allows it). */
export function previousRunIdFor(state: AnyObject, config: AnyObject): string | undefined {
  if (config?.continueInterrupted === false || !promptsFor(state, config).resume.enabled) return undefined;
  const pr = state?.data?.previousRun ?? state?.previousRun;
  const id = pr?.runId;
  // A run continues the one it was started for, no other a step may name.
  const identity = activeRunContext()?.identity;
  if (identity && id !== identity.previousRunId) return undefined;
  return typeof id === 'string' && id ? id : undefined;
}

export async function saveStepResume(
  redis: StepResumeRedis,
  runId: string,
  record: StepResumeRecord,
  resume = defaults,
): Promise<void> {
  const key = RunKeys.stepResume(runId);
  // Providers may repeat arguments in content blocks and additional_kwargs.
  if (record.kind === 'api') record = redactSensitive(forStoredRun(record));
  let body = JSON.stringify(record);
  if (Buffer.byteLength(body) > MAX_RECORD_BYTES && record.messages) {
    body = JSON.stringify({ ...record, messages: shrinkMessages(record.messages, MAX_RECORD_BYTES, resume) });
  }
  if (Buffer.byteLength(body) > MAX_RECORD_BYTES) {
    // Still too big (CLI transcript): keep the id, drop the files. A CLI
    // resume then starts a fresh session with the notice (logged by caller).
    body = JSON.stringify({ ...record, files: undefined, messages: undefined, tooLarge: true });
  }
  await redis.hset(key, record.stepKey, body);
  await redis.expire(key, stepResumeTtlSeconds(resume));
}

export async function deleteStepResume(redis: StepResumeRedis, runId: string, stepKey: string): Promise<void> {
  await redis.hdel(RunKeys.stepResume(runId), stepKey);
}

export async function loadStepResume(
  redis: StepResumeRedis,
  runId: string,
  stepKey: string,
): Promise<StepResumeRecord | null> {
  const raw = await redis.hget(RunKeys.stepResume(runId), stepKey);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as StepResumeRecord;
    return rec && rec.v === 1 ? rec : null;
  } catch {
    return null;
  }
}

/**
 * Load the interrupted run's record for this step, waiting briefly while the
 * interrupted step is still writing its final state (`in-progress`): a CLI step
 * needs a moment to copy its transcript after the child is killed, an API step
 * until the tool it runs has ended. What is there after that wait is used.
 */
export async function awaitStepResume(
  redis: StepResumeRedis,
  runId: string,
  stepKey: string,
  opts: { kind?: 'api' | 'cli'; maxWaitMs?: number; pollMs?: number; resume?: Prompts['resume'] } = {},
): Promise<StepResumeRecord | null> {
  let rec = await loadStepResume(redis, runId, stepKey);
  const cli = (opts.kind ?? rec?.kind) === 'cli';
  const timing = opts.resume ?? defaults;
  const poll = opts.pollMs ?? (cli ? timing.cliPollMs : timing.apiPollMs);
  const deadline = Date.now() + (opts.maxWaitMs ?? (cli ? timing.cliWaitMs : timing.apiWaitMs));
  while (rec && rec.status === 'in-progress' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, poll));
    rec = await loadStepResume(redis, runId, stepKey);
  }
  return rec;
}

/** Note at the start of a run which one it continues, for the case that it is stopped before its step begins. */
export async function noteContinuedRun(redis: StepResumeRedis, runId: string, previousRunId: string, resume = defaults): Promise<void> {
  const key = RunKeys.stepResume(runId);
  await redis.hset(key, CONTINUES, previousRunId);
  await redis.expire(key, stepResumeTtlSeconds(resume));
}

/** The record of the last run in the row that got as far as this step. */
async function findStepResume(
  redis: StepResumeRedis, runId: string, stepKey: string, kind: 'api' | 'cli', resume: Prompts['resume'],
): Promise<{ record: StepResumeRecord | null; runId: string }> {
  const seen = new Set<string>();
  for (let id = runId; ;) {
    const record = await awaitStepResume(redis, id, stepKey, { kind, resume });
    seen.add(id);
    const before = record ? null : await redis.hget(RunKeys.stepResume(id), CONTINUES);
    if (!before || seen.has(before) || seen.size >= 50) return { record, runId: id };
    id = before;
  }
}

// ─── Messages ────────────────────────────────────────────────────────────────

function messageType(m: AnyObject): string {
  if (m && typeof m._getType === 'function') {
    try {
      return m._getType();
    } catch {
      /* fall through */
    }
  }
  if (m && typeof m.getType === 'function') {
    try {
      return m.getType();
    } catch {
      /* fall through */
    }
  }
  const r = String(m?.role || m?.type || '');
  // A provider response handed back as a plain object (tests, some adapters).
  if (!r && m && Array.isArray(m.tool_calls)) return 'ai';
  return r;
}

const DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;


const isPicture = (part: AnyObject): boolean => part.type === 'image_url' || part.type === 'image' || part.type === 'media';
/** Stands for a picture that is no stored file, and tells one such picture from another. */
const omitted = (part: AnyObject, resume = defaults): string =>
  `${resume.omitted} ${createHash('sha256').update(JSON.stringify(part)).digest('hex').slice(0, 8)}`;

function slimContent(content: unknown, isToolResult: boolean, resume = defaults): unknown {
  if (typeof content === 'string') {
    const s = content.replace(DATA_URL_RE, () => resume.omitted);
    return isToolResult && s.length > MAX_TOOL_RESULT_CHARS
      ? fillSlots(resume.truncated, { text: s.slice(0, MAX_TOOL_RESULT_CHARS), length: s.length })
      : s;
  }
  if (Array.isArray(content)) {
    return content.map((part: AnyObject) => {
      if (!part || typeof part !== 'object') return part;
      if (isPicture(part)) return { type: 'text', text: shownFile(part)?.line ?? omitted(part, resume) };
      if (part.type === 'text' && typeof part.text === 'string') {
        return { ...part, text: slimContent(part.text, isToolResult, resume) };
      }
      return part;
    });
  }
  return content;
}

/** Any LangChain message / plain {role} object -> StoredMessage. */
export function toStoredMessage(m: AnyObject, resume = defaults): StoredMessage | null {
  const t = messageType(m);
  const role: StoredMessage['role'] | null =
    t === 'system' ? 'system'
    : t === 'human' || t === 'user' ? 'user'
    : t === 'ai' || t === 'assistant' ? 'assistant'
    : t === 'tool' ? 'tool'
    : null;
  if (!role) return null;
  const out: StoredMessage = { role, content: slimContent(m.content, role === 'tool', resume) };
  if (typeof m.sentAtMs === 'number') out.sentAtMs = m.sentAtMs;
  // Some providers get the name, so without it the same message would be another one.
  if (typeof m.name === 'string' && m.name) out.name = m.name;
  const pictures = (Array.isArray(m.content) ? m.content : []).flatMap((part: unknown, i: number) => {
    const file = shownFile(part)?.file;
    return file ? [[i, file] as const] : [];
  });
  if (pictures.length) out.pictures = Object.fromEntries(pictures);
  if (role === 'assistant') {
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.tool_calls = m.tool_calls.map((c: AnyObject) => ({
        id: c.id,
        name: c.name,
        args: c.args ?? {},
        type: 'tool_call',
      }));
    }
    if (m.additional_kwargs && typeof m.additional_kwargs === 'object' && Object.keys(m.additional_kwargs).length) {
      try {
        out.additional_kwargs = JSON.parse(JSON.stringify(m.additional_kwargs));
      } catch {
        /* non-serialisable extras are dropped */
      }
    }
  }
  if (role === 'tool') out.tool_call_id = m.tool_call_id;
  return out;
}

/**
 * Every assistant tool_call must be answered by a tool message before the
 * next non-tool message (Anthropic, OpenAI and Gemini all reject a dangling
 * call). Inserts a synthetic "interrupted before completion" result for each
 * call that never got one.
 */
export function closeDanglingToolCalls(messages: StoredMessage[], resume = defaults): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j].role === 'tool') {
      if (messages[j].tool_call_id) answered.add(String(messages[j].tool_call_id));
      out.push(messages[j]);
      j++;
    }
    for (const c of m.tool_calls) {
      if (c.id && !answered.has(String(c.id))) {
        out.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: resume.interrupted });
      }
    }
    i = j - 1;
  }
  return out;
}

export function toStoredTranscript(messages: AnyObject[], resume = defaults): StoredMessage[] {
  return closeDanglingToolCalls(messages.map(m => toStoredMessage(m, resume)).filter((m): m is StoredMessage => !!m), resume);
}

/** Shrink tool results (oldest first) until the transcript fits `maxBytes`. */
export function shrinkMessages(messages: StoredMessage[], maxBytes: number, resume = defaults): StoredMessage[] {
  const out = messages.map((m) => ({ ...m }));
  for (let i = 0; i < out.length && Buffer.byteLength(JSON.stringify(out)) > maxBytes; i++) {
    if (out[i].role === 'tool') out[i].content = resume.dropped;
  }
  return out;
}

export function noticeFor(newPrompt: string, previousRunId?: string, resume = defaults): string {
  if (!resume.noticeEnabled || newPrompt.includes(resume.tag)) return newPrompt;
  const record = previousRunId ? fillSlots(resume.record, { runId: previousRunId }) : '';
  const notice = fillSlots(resume.notice, { tag: resume.tag, record, message: newPrompt });
  // A custom heading without a slot must never swallow the person's message.
  return resume.notice.includes('{{message}}') ? notice : [notice, newPrompt].filter(Boolean).join('\n\n');
}

/** Text of a user message's content (string or parts). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p: AnyObject) => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : String(content);
}

// ─── CLI transcript files ────────────────────────────────────────────────────

export function packFile(buf: Buffer): string {
  return zlib.gzipSync(buf).toString('base64');
}

export function unpackFile(b64: string): Buffer {
  return zlib.gunzipSync(Buffer.from(b64, 'base64'));
}

/**
 * Choose between the transcript captured when the kill was requested and the
 * one read again in `finally`. The bridge removes the step dir on cancel, and
 * a CLI that is still shutting down then writes a fresh stub file (its exit
 * bookkeeping only, no conversation) at the same path. That stub is non-empty,
 * so "prefer whatever is there now" resumed an empty session. The larger set
 * wins: a transcript only grows while the CLI runs.
 */
export function pickTranscriptFiles(
  later: Record<string, string>,
  snapshot: Record<string, string> | null,
): Record<string, string> {
  const size = (files: Record<string, string> | null): number => {
    let n = 0;
    for (const v of Object.values(files ?? {})) {
      try {
        n += unpackFile(v).length;
      } catch {
        /* unreadable entry counts as nothing */
      }
    }
    return n;
  };
  if (!snapshot || !Object.keys(snapshot).length) return later;
  return size(snapshot) >= size(later) ? snapshot : later;
}

/** True when a claude-code transcript holds at least one conversation turn. */
export function claudeTranscriptHasTurns(files: Record<string, string>): boolean {
  for (const v of Object.values(files)) {
    try {
      if (/"type":"(user|assistant)"/.test(unpackFile(v).toString('utf8'))) return true;
    } catch {
      /* not a readable entry */
    }
  }
  return false;
}

/** Claude Code's transcript directory slug for a cwd (`/a/b c` -> `-a-b-c`). */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

// ─── Restore + the per-step tracker ──────────────────────────────────────────

/** StoredMessage -> LangChain message (lazy import keeps this module light for tests). */
export function fromStoredMessage(m: StoredMessage): AnyObject {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const lc = require('@langchain/core/messages');
  const name = m.name ? { name: m.name } : {};
  switch (m.role) {
    case 'system':
      return new lc.SystemMessage({ content: m.content as never });
    case 'user':
      return Object.assign(new lc.HumanMessage({ content: m.content as never, ...name }), sentTime(m.sentAtMs));
    case 'assistant':
      return Object.assign(new lc.AIMessage({
        ...name,
        content: (m.content ?? '') as never,
        tool_calls: (m.tool_calls ?? []).map((c) => ({ id: c.id, name: c.name, args: c.args ?? {}, type: 'tool_call' })),
        additional_kwargs: m.additional_kwargs ?? {},
      }), sentTime(m.sentAtMs));
    case 'tool':
    default:
      return new lc.ToolMessage({
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
        tool_call_id: String(m.tool_call_id ?? ''),
        ...name,
      });
  }
}

/**
 * A lane check-in without a transcript to resume: add the check-in to the
 * last user message instead of sending two user turns in a row.
 */
export function appendToLastUser(baseMessages: AnyObject[], text: string): AnyObject[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const lc = require('@langchain/core/messages');
  const out = [...baseMessages];
  for (let i = out.length - 1; i >= 0; i--) {
    const t = messageType(out[i]);
    if (t !== 'human' && t !== 'user') continue;
    const content = out[i].content;
    out[i] = Object.assign(new lc.HumanMessage({
      content: Array.isArray(content) ? [...content, { type: 'text', text }] as never : `${contentText(content ?? '')}\n\n${text}`,
    }), sentTime(out[i].sentAtMs));
    return out;
  }
  return [...out, new lc.HumanMessage({ content: text })];
}

/** The messages of the person in a request, for a step that does not hand them over one by one. */
function personMessages(messages: AnyObject[]): PersonMessage[] {
  return messages
    .filter((m) => /^(human|user)$/.test(messageType(m)))
    .map((m) => ({
      key: contentText(toStoredMessage(m)?.content).trim(), content: m.content, ...sentTime(m.sentAtMs),
    }));
}

/**
 * What the person has said that the transcript does not have yet. `said`: what
 * it has, by key. The two lists overlap: the history of a chat loses its oldest
 * messages, and gets new ones at its end. The context join has already removed
 * the run input's copy. Two messages with identical words can both be real.
 */
function newMessages(all: PersonMessage[], said: string[] = [], idle = false): PersonMessage[] {
  // The last one started this run. It is new, whatever it says, unless nobody has reacted to it yet.
  let from = Math.max(0, all.length - 1);
  let longest = 0;
  for (let end = 0; said.length && end < all.length - (idle ? 0 : 1); end++) {
    let n = 0;
    while (n <= end && n < said.length && all[end - n].key === said[said.length - 1 - n]) n++;
    if (n > longest) [longest, from] = [n, end + 1];
  }
  return all.slice(from);
}

export interface ContinueOptions {
  resume?: Prompts['resume'];
  /** Every message of the person in this run's own history, oldest first. */
  person?: PersonMessage[];
  /** Of the transcript's record. */
  said?: string[];
  idle?: boolean;
  /** This run shows send times. Without, the record's own are dropped. */
  timed?: boolean;
  /** Pictures of the transcript, by the files its messages name. */
  pictures?: Map<AttachmentRef, unknown>;
}

/**
 * The continuing run's opening: FRESH system message(s) from this run, the
 * interrupted run's transcript (its own system dropped) as the model has read
 * it, then what the person has said since, behind the interrupt notice. After a
 * run that had not said or done anything yet there is nothing to give notice
 * of: the new messages just follow the earlier ones, like any in a row.
 */
export function buildContinuedMessages(
  baseMessages: AnyObject[], resumed: StoredMessage[], notice?: string, previousRunId?: string, options: ContinueOptions = {},
): AnyObject[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const lc = require('@langchain/core/messages');
  const resume = options.resume ?? defaults;
  const freshSystem = baseMessages.filter((m) => messageType(m) === 'system');
  // A picture that is no stored file: this run may have the very same one.
  const same = new Map<string, unknown>();
  for (const part of baseMessages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))) {
    if (part && typeof part === 'object' && isPicture(part)) same.set(omitted(part, resume), part);
  }
  const history = closeDanglingToolCalls(resumed.filter((m) => m.role !== 'system'), resume);
  let messages: AnyObject[] = history.map((m) => fromStoredMessage(!Array.isArray(m.content) ? m : {
    ...m,
    content: m.content.map((part: AnyObject, i) => options.pictures?.get(m.pictures?.[i] as AttachmentRef) ?? same.get(part?.text) ?? part),
  }));
  // The setting was switched off since: one message per turn, like any untimed run.
  if (!options.timed && messages.some(m => m.sentAtMs !== undefined)) {
    messages = messages.reduce<AnyObject[]>((all, m) => {
      delete m.sentAtMs;
      const last = all[all.length - 1];
      if (last && messageType(last) === 'human' && messageType(m) === 'human') last.content = mergeMessageContent(last.content, m.content);
      else all.push(m);
      return all;
    }, []);
  }
  if (notice) return [...freshSystem, ...messages, new lc.HumanMessage({ content: notice })];

  const fresh = newMessages(options.person ?? personMessages(baseMessages), options.said, options.idle);
  // Keep timed messages separate until the request is rendered. A notice
  // has no send time of its own.
  if (options.timed && (fresh.some(m => m.sentAtMs !== undefined) || (messages[messages.length - 1]?.sentAtMs !== undefined && fresh.length))) {
    const noticed = options.idle || fresh.some(m => contentText(m.content).includes(resume.tag));
    const heading = noticed ? '' : noticeFor('', previousRunId, resume).trimEnd();
    return [...freshSystem, ...messages, ...(heading ? [new lc.HumanMessage({ content: heading })] : []),
      ...fresh.map(m => Object.assign(new lc.HumanMessage({ content: m.content as never }), sentTime(m.sentAtMs)))];
  }
  let content = fresh.length ? fresh.map((m) => m.content).reduce((all, next) => mergeMessageContent(all, next)) : undefined;
  if (options.idle) {
    if (content === undefined) return [...freshSystem, ...messages];
    const last = messages[messages.length - 1];
    const joins = !!last && messageType(last) === 'human';
    if (joins) content = mergeMessageContent((messages.pop() as AnyObject).content, content);
    return [...freshSystem, ...messages, new lc.HumanMessage({ content: content as never, ...(joins && last.name ? { name: last.name } : {}) })];
  }
  const noticed = !Array.isArray(content) ? noticeFor(contentText(content), previousRunId, resume)
    : !resume.noticeEnabled || contentText(content).includes(resume.tag) ? content
    : [{ type: 'text', text: noticeFor('', previousRunId, resume) }, ...content];
  return [...freshSystem, ...messages, new lc.HumanMessage({ content: noticed as never })];
}

/**
 * One neuron step's continuation bookkeeping. Never throws: every Redis
 * failure degrades to "no continuation", exactly today's behaviour.
 */
export class StepResumeTracker {
  /** The interrupted run's record this step continues. */
  resumed: StepResumeRecord | null = null;
  /** The run that record belongs to. It is kept until this step is done, for a retry of it. */
  private source: string | null = null;
  private lastSavedCount = -1;
  private lastSavedAt = 0;
  private messagesRef: AnyObject[] | null = null;
  private opening = 0;
  private said: string[] | undefined;

  private constructor(
    private readonly redis: StepResumeRedis | null,
    readonly runId: string | null,
    readonly stepKey: string,
    readonly kind: 'api' | 'cli',
    readonly neuronId: string | undefined,
    readonly previousRunId: string | undefined,
    /** A lane check-in: continue this run's own silent attempt. */
    private readonly prompts: Prompts,
    readonly checkIn = false,
  ) {}

  static async create(
    state: AnyObject,
    config: AnyObject,
    kind: 'api' | 'cli',
    neuronId?: string,
    deps?: { redis?: StepResumeRedis | null; log?: (msg: string) => void },
  ): Promise<StepResumeTracker> {
    let redis: StepResumeRedis | null = deps?.redis ?? null;
    if (!deps || deps.redis === undefined) {
      try {
        redis = getRunPublisher(state)?.getRedisClient?.() ?? null;
      } catch {
        redis = null;
      }
    }
    const runId = (state?.runId || state?.data?.runId || null) as string | null;
    const tracker = new StepResumeTracker(
      redis,
      runId,
      stepResumeKey(state, config),
      kind,
      neuronId,
      previousRunIdFor(state, config),
      promptsFor(state, config),
      config?.laneCheckIn === true,
    );
    // A check-in continues the silent attempt this run just stopped, whose
    // record it saved under its own id; otherwise only a previous run counts.
    const source = tracker.checkIn ? runId
      : tracker.previousRunId && tracker.previousRunId !== runId ? tracker.previousRunId : null;
    if (redis && source) {
      try {
        // A check-in is about this run's own attempt, never about the run before.
        const { record: rec, runId: from } = tracker.checkIn
          ? { record: await awaitStepResume(redis, source, tracker.stepKey, { kind, resume: tracker.prompts.resume }), runId: source }
          : await findStepResume(redis, source, tracker.stepKey, kind, tracker.prompts.resume);
        if (rec?.kind === kind) {
          tracker.resumed = rec;
          tracker.source = from;
          (deps?.log ?? console.log)(
            `[StepResume] ${tracker.stepKey}: continuing ${tracker.checkIn ? 'the silent attempt of' : 'interrupted'} run ${from} ` +
              `(${kind}${rec.messages ? `, ${rec.messages.length} messages` : ''}${rec.sessionId ? `, session ${rec.sessionId}` : ''})`,
          );
        }
      } catch (err) {
        (deps?.log ?? console.warn)(`[StepResume] load failed (continuing without): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return tracker;
  }

  get enabled(): boolean {
    return !!this.redis && !!this.runId;
  }

  /** API: the files whose pictures the transcript has lost, by message, and those of the new messages after them. */
  files(person: PersonMessage[] = []): AttachmentRef[][] {
    const files = (this.resumed?.messages ?? []).map((m) => Object.values(m.pictures ?? {}));
    if (!files.some((list) => list.length)) return [];
    const fresh = newMessages(person, this.resumed?.said, this.resumed?.idle);
    return [...files, ...fresh.map((m) => (Array.isArray(m.content) ? m.content.flatMap((part) => shownFile(part)?.file ?? []) : []))];
  }

  /** API: the opening messages for this step (seeded when continuing). */
  seed(baseMessages: AnyObject[], options: Pick<ContinueOptions, 'person' | 'pictures' | 'timed'> = {}): AnyObject[] {
    const person = options.person ?? personMessages(baseMessages);
    const { said, idle, messages } = this.resumed ?? {};
    const checkIn = this.checkIn ? checkInText(this.prompts.lane) : undefined;
    const msgs = messages?.length
      ? buildContinuedMessages(baseMessages, messages, checkIn, this.previousRunId, { ...options, person, said, idle, resume: this.prompts.resume })
      : checkIn ? appendToLastUser(baseMessages, checkIn) : [...baseMessages];
    this.said = person.map((m) => m.key);
    this.opening = msgs.length;
    this.messagesRef = msgs;
    return msgs;
  }

  /**
   * API: persist the transcript so far (call at each iteration boundary).
   * Throttled: a stop saves the exact transcript anyway; this periodic copy
   * only covers a process that dies outright.
   */
  async checkpoint(messages: AnyObject[] = this.messagesRef ?? []): Promise<void> {
    if (!this.enabled || messages.length === this.lastSavedCount) return;
    const now = Date.now();
    if (now - this.lastSavedAt < this.prompts.resume.checkpointMs) return;
    this.lastSavedAt = now;
    this.lastSavedCount = messages.length;
    await this.saveTranscript('in-progress', messages);
  }

  /**
   * API: the run was cancelled. Whatever is finished is saved now: the tool
   * that is still running may ignore that, and the next run does not wait.
   */
  async snapshot(): Promise<void> {
    if (this.enabled && this.messagesRef) await this.saveTranscript('in-progress', this.messagesRef);
  }

  private saveTranscript(status: StepResumeRecord['status'], messages: AnyObject[]): Promise<void> {
    return this.save({ status, messages: toStoredTranscript(messages, this.prompts.resume), said: this.said, idle: messages.length <= this.opening });
  }

  /** CLI: the prompt for this attempt (resumed sessions get only the new message). */
  userPrompt(original: string): string {
    if (this.resumed) return this.checkIn ? checkInText(this.prompts.lane) : noticeFor(original, this.previousRunId, this.prompts.resume);
    return this.checkIn ? `${original}\n\n${checkInText(this.prompts.lane)}` : original;
  }

  /** CLI: record the session id the moment it is known. */
  async recordSession(cli: string, sessionId: string): Promise<void> {
    if (!this.enabled || !sessionId) return;
    await this.save({ status: 'in-progress', cli, sessionId });
  }

  /** CLI: the step ended without completing — keep the transcript files. */
  async recordInterruptedCli(cli: string, sessionId: string, files: Record<string, string>): Promise<void> {
    if (!this.enabled || !sessionId) return;
    await this.save({ status: 'interrupted', cli, sessionId, files });
  }

  /** The step finished: nothing to continue. */
  async complete(): Promise<void> {
    await this.forget(this.runId);
    if (this.source && this.source !== this.runId) await this.forget(this.source);
  }

  private async forget(runId: string | null): Promise<void> {
    if (!this.enabled || !runId) return;
    try {
      await deleteStepResume(this.redis!, runId, this.stepKey);
    } catch {
      /* best-effort */
    }
  }

  /** API: the step threw. Stopped => keep a well-formed transcript; else drop it. */
  async onError(err: unknown, stopped: boolean): Promise<void> {
    if (!this.enabled) return;
    if (stopped && this.kind === 'api' && this.messagesRef) {
      await this.saveTranscript('interrupted', this.messagesRef);
      return;
    }
    if (!stopped) await this.forget(this.runId);
    void err;
  }

  private async save(partial: Partial<StepResumeRecord>): Promise<void> {
    try {
      await saveStepResume(this.redis!, this.runId!, {
        v: 1,
        stepKey: this.stepKey,
        kind: this.kind,
        status: 'in-progress',
        neuronId: this.neuronId,
        updatedAt: Date.now(),
        ...partial,
      } as StepResumeRecord, this.prompts.resume);
      // Once the stopped successor is durable it supersedes the earlier
      // transcript. Otherwise a later lookup can walk past a completed step
      // and revive stale work. Keep the source during retries and failed saves.
      if (partial.status === 'interrupted' && this.source && this.source !== this.runId) {
        await this.forget(this.source);
      }
    } catch (err) {
      console.warn(`[StepResume] save failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
