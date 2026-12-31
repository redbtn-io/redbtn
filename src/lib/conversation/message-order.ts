/**
 * The order in which a conversation is read.
 *
 * `user_conversations.messages[]` is in the order of writing: what a person
 * sends is written when it comes in, an answer when it is finished. Whatever
 * somebody sends while an agent is writing therefore stands before the answer.
 * Nothing is changed there; everything that reads a conversation puts it into
 * this order (`inReadingOrder`):
 *
 *   1. An answer is everything one run wrote (`metadata.runId`; without one,
 *      the segments `<id>-s<N>` of one message). It stays together, so text,
 *      tool calls and their results are never torn apart.
 *   2. An answer goes up over the messages of people that came later: those
 *      sent after it had begun and, if it had to wait itself, everything from
 *      the next message on that has a run of its own. Only its beginning
 *      counts: one that took ten minutes stands before all that was sent in
 *      those ten minutes. Nothing else moves, so an answer during which nobody
 *      wrote stays exactly where it is.
 *   3. After means clearly after (`CLOCK_TOLERANCE_MS`), because the two times
 *      come from two machines.
 *   4. An answer never passes the message it answers, whatever the clocks say.
 *      The time in the id of its run tells which one that is. Without that, at
 *      least one message stays between two answers of the same agent, which has
 *      one run at a time in a conversation (RunLock).
 *
 * The result depends on the stored messages alone, and a new message changes
 * nothing before it: a turn begins with what the turn before it was sent. The
 * exception is an answer that others did not wait for, for example that of a
 * slower agent. It appears at its place once it is there.
 */
import { storedMessageKind } from './response-kind';
import type { AttachmentRef } from './attachments';

/** Clocks of two machines may differ by this much without anything changing its place. */
export const CLOCK_TOLERANCE_MS = 500;
const DAY_MS = 24 * 60 * 60_000;

/** `metadata.source` of a message the push_message tool posted: complete when written, and no answer. */
const PUSHED = 'push_message_tool';

// A stored message: its shape is the hub's, every field may be missing.
type Stored = Record<string, any>;

interface Entry<T> {
  from: 'person' | 'agent' | 'other';
  rows: T[];
  /** When it was sent, or when the answer was begun. Unknown: it stays where it is. */
  at?: number;
  /** When the run of the answer was asked for. Of a message: the run for it, or for the last one before it that has one. */
  asked?: number;
  /** The message the run was asked for. */
  question?: Entry<T>;
  agent?: string;
  run?: string;
}

/** A stored time in ms; undefined when there is no usable one. */
export function messageTime(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Number(value) || Date.parse(value) : Number(value ?? NaN);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The run that wrote a stored message, the agent it ran as, and the tool that posted it. */
export function messageOrigin(m: Stored): { runId?: string; agentId?: string; source?: string } {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const sender = text(m.senderId);
  return {
    runId: text(m.metadata?.runId) ?? text(m.runId) ?? text(m.graphRun?.runId),
    agentId: text(m.metadata?.agentId) ?? text(m.agentId) ?? (sender?.startsWith('agent:') ? text(sender.slice(6)) : undefined),
    source: text(m.metadata?.source) ?? text(m.source),
  };
}

/** Messages with the same key are one answer. */
function answerKey(m: Stored, index: number): string {
  const { runId } = messageOrigin(m);
  const id = m.id ?? m.messageId;
  return runId ? `run ${runId}` : id ? `message ${String(id).replace(/-s\d+$/, '')}` : `row ${index}`;
}

/** The time in the id of a run. */
const runTime = (runId: string | undefined) => messageTime(/^run_(\d{13})_/.exec(runId ?? '')?.[1]);

/**
 * When an answer was begun, and when its run was asked for.
 *
 * The timestamp of a message is that of its beginning when the hub's archiver
 * wrote it, and of its end when the engine did (ConversationPublisher
 * .persistMessage); then the first node or tool of the run tells. The id of a
 * run holds the time it was made, on the hub together with the message it is
 * for. Of a run that failed or was cut off that is often the only trace of the
 * beginning.
 */
function timesOf(rows: Stored[]): { at?: number; asked?: number } {
  const known = (times: unknown[]) => times.map(messageTime).filter((t): t is number => t !== undefined);
  const written = known(rows.map((m) => m.timestamp));
  if (!written.length) return {};
  const steps = rows.flatMap((m): Stored[] => [
    ...Object.values<Stored>(m.graphRun?.nodeProgress ?? {}),
    ...(Array.isArray(m.toolExecutions) ? m.toolExecutions : []),
  ]);
  const earliest = Math.min(...written, ...known(steps.map((s) => s?.startedAt ?? s?.startTime)));
  const asked = runTime(messageOrigin(rows[0]).runId);
  // An id that only looks like a time says nothing.
  if (asked === undefined || Math.abs(earliest - asked) > DAY_MS) return { at: earliest };
  const stopped = rows.some((m) => ['error', 'interrupted'].includes(storedMessageKind(m) ?? ''));
  return { at: stopped ? asked : earliest, asked };
}

/** The conversation as entries, an answer at the place of its first message. */
function entriesOf<T extends object>(messages: readonly T[], currentRunId?: string): Entry<T>[] {
  const entries: Entry<T>[] = [];
  const answers = new Map<string, Entry<T>>();
  messages.forEach((message, i) => {
    const m = message as Stored;
    const { runId, agentId, source } = messageOrigin(m);
    if ((m.role !== 'assistant' && m.role !== 'tool') || source === PUSHED) {
      entries.push({ from: m.role === 'user' ? 'person' : 'other', rows: [message], at: messageTime(m.timestamp) });
      return;
    }
    const key = answerKey(m, i);
    let answer = answers.get(key);
    if (!answer) {
      answer = { from: 'agent', rows: [], run: runId };
      answers.set(key, answer);
      entries.push(answer);
    }
    answer.rows.push(message);
    answer.agent ??= agentId;
  });

  const people = entries.filter((entry) => entry.from === 'person');
  /** The message a run was asked for: the nearest one, as the hub makes both at the same moment. */
  const questionOf = (asked: number): Entry<T> | undefined => {
    const apart = (entry: Entry<T>) => Math.abs((entry.at as number) - asked);
    return people
      .filter((entry) => entry.at !== undefined && entry.at <= asked + CLOCK_TOLERANCE_MS)
      .reduce<Entry<T> | undefined>((best, entry) => (best && apart(best) < apart(entry) ? best : entry), undefined);
  };
  for (const answer of answers.values()) {
    Object.assign(answer, timesOf(answer.rows));
    if (answer.asked !== undefined) answer.question = questionOf(answer.asked);
  }
  for (const asked of [...[...answers.values()].map((answer) => answer.asked), runTime(currentRunId)]) {
    const question = asked === undefined ? undefined : questionOf(asked);
    if (question) question.asked = Math.min(question.asked ?? Infinity, asked as number);
  }
  people.forEach((entry, i) => {
    const before = people[i - 1]?.asked;
    if (before !== undefined) entry.asked = Math.max(entry.asked ?? before, before);
  });
  return entries;
}

/** Did this message come later than the answer? */
function isLater<T>(message: Entry<T>, answer: Entry<T>): boolean {
  if (message === answer.question || message.at === undefined || answer.at === undefined) return false;
  if (message.at > answer.at + CLOCK_TOLERANCE_MS) return true;
  return message.asked !== undefined && answer.asked !== undefined && message.asked > answer.asked;
}

/** Where an answer belongs among the entries that were written before it. */
function placeOf<T>(answer: Entry<T>, before: Entry<T>[]): number {
  if (answer.at === undefined) return before.length;
  /** The messages that came later, first one first. */
  const later: number[] = [];
  let i = before.length - 1;
  for (; i >= 0; i--) {
    const entry = before[i];
    if (entry.from === 'agent' && entry.agent === answer.agent && (entry.run || !answer.run)) break;
    if (entry.from !== 'person' || entry.at === undefined) continue;
    if (!isLater(entry, answer)) break;
    later.unshift(i);
  }
  const hasQuestion =
    answer.asked !== undefined || before[i]?.from === 'person' || before.slice(i + 1, later[0]).some((entry) => entry.from === 'person');
  return (hasQuestion ? later[0] : later[1]) ?? before.length;
}

/**
 * Stored messages, oldest first, with every answer behind what it answers and
 * before what came later. `currentRunId`: the run that reads them. It has
 * written nothing yet, but what it is for has no other answer.
 */
export function inReadingOrder<T extends object>(messages: readonly T[], currentRunId?: string): T[] {
  const ordered: Entry<T>[] = [];
  for (const entry of entriesOf(messages, currentRunId)) {
    ordered.splice(entry.from === 'agent' ? placeOf(entry, ordered) : ordered.length, 0, entry);
  }
  return ordered.flatMap((entry) => entry.rows);
}

/** What a run was started with. */
export interface CurrentTurn {
  /** Its message, or several that waited together, in their order. */
  messages: Array<{ content?: unknown }>;
  /** The files that came with them. */
  files?: AttachmentRef[];
  runId?: string;
  agentId?: string;
}

interface ReadMessage {
  id?: string;
  role: string;
  content: unknown;
  timestamp?: number;
  kind?: string;
  runId?: string;
  agentId?: string;
  source?: string;
  attachments?: AttachmentRef[];
}

/**
 * The conversation with the messages a run answers at the end, in their order.
 * They are not always there by themselves: others may have written meanwhile,
 * another agent may have answered already, or this one has answered what came
 * before them.
 *
 * An older message with the same words is not one of them: it has its answer.
 * An agent takes messages in their order, so each of its answers is for the
 * first one that has none yet. One that failed or was cut off is no answer.
 * A message sent at the moment the run was asked for is what it is for anyway.
 */
export function withCurrentLast<T extends ReadMessage>(messages: T[], current: CurrentTurn): T[] {
  const { files = [], runId, agentId } = current;
  const open: T[] = [];
  const answers = new Set<string>();
  messages.forEach((m, i) => {
    if (m.role === 'user') open.push(m);
    if (m.role !== 'assistant' || m.kind || m.source === PUSHED) return;
    if ((runId && m.runId === runId) || (m.agentId && m.agentId !== agentId)) return;
    if (!answers.has(answerKey(m, i))) open.shift();
    answers.add(answerKey(m, i));
  });

  const words = (content: unknown) => (typeof content === 'string' ? content.trim() : JSON.stringify(content ?? ''));
  const sameFile = (a: AttachmentRef, b: AttachmentRef) =>
    a.attachmentId && b.attachmentId ? a.attachmentId === b.attachmentId : !!a.filename && a.filename === b.filename;
  const hasFile = (m: T) => !!m.attachments?.some((a) => files.some((b) => sameFile(a, b)));
  const asked = runTime(runId);
  const isItsReason = (m: T) => asked !== undefined && Math.abs((m.timestamp ?? 0) - asked) <= CLOCK_TOLERANCE_MS;

  const last: T[] = [];
  for (const { content } of [...current.messages].reverse()) {
    const same = messages.filter(
      (m) => m.role === 'user' && !last.includes(m) && words(m.content) === words(content) && (open.includes(m) || isItsReason(m)),
    );
    // Without words only the file or the time tells which message it is.
    const likely = [same.filter(hasFile), same.filter(isItsReason), words(content) ? same : []].find((list) => list.length);
    // Several people can send the same words or filename within the clock
    // tolerance. Prefer the nearest timestamp, as questionOf does.
    const distance = (m: T) => asked === undefined ? Infinity : Math.abs((m.timestamp ?? 0) - asked);
    const message = likely?.reduce((best, m) => distance(best) < distance(m) ? best : m);
    if (message) last.unshift(message);
  }
  return [...messages.filter((m) => !last.includes(m)), ...last];
}
