/**
 * Whoever writes in a chat gets an answer, or an error they can see.
 *
 * Models sometimes end with nothing: no text and no tool call. The step that
 * speaks to the person then asks once more (neuronExecutor). If that is empty
 * as well, it is noted on the run, and the run ends as failed instead of
 * "completed" with nothing (`functions/run.ts`).
 *
 * # Runs that may end without a word
 *
 * No field says "this run is meant to say nothing", so it is read from what a
 * run was started for:
 *   - no conversation, or a trigger of type `cron` or `subgraph`: nobody reads it;
 *   - an automation: `input._automation` (enrich-input.ts) or `automationRunId`;
 *   - a group, in which an agent may decide that a message is not for it: its
 *     conversation has more than one person or more than one agent;
 *   - a run that was stopped: whoever stopped it knows, or the next run answers.
 * And whatever the text: a card, a file or a pushed message is an answer.
 */
import { SHIPPED_PROMPTS, promptsFor, type PromptOverrides } from '../config/prompts';
import { isUsableConversationId } from '../conversation/conversation-id';
import { getRunPublisher } from './contextLookup';
import { toTriggerType } from './trigger-types';
import { runControlRegistry } from './RunControlRegistry';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** Where a graph puts its answer. */
const ANSWER_FIELDS = ['data.response', 'response'];
/** Tools that write to the chat themselves. */
const WRITING_TOOLS = new Set(['push_message', 'store_message']);

export const ASK_AGAIN = SHIPPED_PROMPTS.empty.prompt;
export const NO_ANSWER = SHIPPED_PROMPTS.empty.error;

const contextOf = (state: AnyObject) => runControlRegistry.get(state?.runId || state?.data?.runId);

/** Stopped by the person, or replaced by a newer message: the next run answers. */
function isStopped(state: AnyObject): boolean {
  const context = contextOf(state);
  return !!context && (!!context.gracefulStopRequested || context.controller.signal.aborted);
}

/** What is left for a person to read. */
function readable(text: unknown): string {
  return typeof text === 'string' ? text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim() : '';
}

function conversationOf(state: AnyObject): string | undefined {
  const id = contextOf(state)?.identity?.conversationId ?? state?.data?.options?.conversationId ?? state?.data?.conversationId;
  return isUsableConversationId(id) ? id : undefined;
}

function startedByPerson(state: AnyObject): boolean {
  const { input, options } = state?.data ?? {};
  return !!conversationOf(state) && !input?._automation && !options?.automationRunId
    && !['cron', 'subgraph'].includes(toTriggerType(input?._trigger?.type));
}

function showedSomething(state: AnyObject): boolean {
  const publisher = getRunPublisher(state);
  const shown = publisher?.getCachedState?.();
  return !!publisher?.showedMedia || !!readable(shown?.output?.content)
    || (shown?.tools ?? []).some((t: AnyObject) => t.status === 'completed' && WRITING_TOOLS.has(t.toolName));
}

async function isGroup(conversationId: string): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mongoose = require('mongoose');
  const db = mongoose.connection?.readyState === 1 ? mongoose.connection.db : null;
  const conversation: AnyObject | null | undefined = await db?.collection('user_conversations').findOne(
    mongoose.Types.ObjectId.isValid(conversationId) ? { _id: new mongoose.Types.ObjectId(conversationId) } : { conversationId },
    { projection: { participants: 1, agents: 1, 'messages.role': 1, 'messages.senderId': 1 } },
  );
  // People of a linked group may write without being participants.
  const people = (ids: unknown[]) => new Set(ids.filter((id) => id && !String(id).startsWith('agent:'))).size;
  return (conversation?.agents?.length ?? 0) > 1
    || people((conversation?.participants ?? []).map((p: AnyObject) => p?.userId)) > 1
    || people((conversation?.messages ?? []).map((m: AnyObject) => (m?.role === 'user' ? m.senderId : null))) > 1;
}

/** Does this step owe the person an answer that `text` is not, and has the run given them nothing else? */
export async function answerMissing(config: { outputField: string; stream?: boolean; prompts?: PromptOverrides }, state: AnyObject, text: unknown): Promise<boolean> {
  if (typeof text !== 'string' || readable(text)) return false;
  if (isStopped(state) || !promptsFor(state, config).empty.enabled) return false;
  const speaks = config.stream === true || (!state?.data?._subgraph && ANSWER_FIELDS.includes(config.outputField));
  if (!speaks || !startedByPerson(state) || showedSomething(state)) return false;
  return !(await isGroup(conversationOf(state) as string).catch(() => false));
}

/** The second try was empty as well. The run goes on: a later step may still say something. */
export function noteNoAnswer(state: AnyObject, error = NO_ANSWER): void {
  const context = contextOf(state);
  if (context) {
    context.noAnswer = true;
    context.noAnswerError = error;
  }
}

export const hasNoAnswer = (state: AnyObject): boolean => contextOf(state)?.noAnswer === true;

/**
 * At the end of a run without an error: why the person has got nothing, or null.
 * Also when the step that answers has failed and its `errorHandling` let the
 * run go on without a word.
 */
export function unanswered(state: AnyObject, data: AnyObject | undefined, answer: string): string | null {
  if (readable(answer) || isStopped(state) || !startedByPerson(state) || showedSomething(state)) return null;
  if (hasNoAnswer(state)) return contextOf(state)?.noAnswerError ?? promptsFor(state).empty.error;
  return ANSWER_FIELDS.map((field) => data?._stepErrors?.[field]?.message).find((message) => typeof message === 'string' && message) ?? null;
}
