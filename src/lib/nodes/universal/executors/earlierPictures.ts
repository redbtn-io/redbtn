/**
 * Pictures of earlier messages that a provider refuses.
 *
 * They are sent again on every turn, so one that a provider does not take (or
 * a model that takes none) would fail every later turn of the chat. When a
 * request with such pictures is refused, it is made once more with their lines
 * instead, and if that works they stay lines in this conversation for a while.
 * The provider does not say which one it was, so that goes for all of them.
 *
 * Remembered in this process only: another worker finds out with one refused
 * request of its own.
 */
import { sentTime } from '../../../conversation/message-times';
import { HumanMessage } from '@langchain/core/messages';
import { LRUCache } from 'lru-cache';
import { errorText, httpStatusOf } from './neuronFallback';

const REFUSED_FOR_MS = 60 * 60_000;
const refused = new LRUCache<string, true>({ max: 10_000, ttl: REFUSED_FOR_MS });

/** The provider said no to the request itself, not to the key, the rate or for being down. */
function isRefusedRequest(err: unknown): boolean {
  const status = httpStatusOf(err) ?? (err as { status_code?: number } | null)?.status_code; // the latter: Ollama
  if (status === 400 || status === 413 || status === 415 || status === 422) return true;
  if (status === 401 || status === 403 || status === 429) return false;
  // "This model takes no images" also comes as a 404 (OpenRouter), a 500 (llama.cpp) or without a status.
  // Not the "vision" in a model's name, which any outage may mention.
  return /\bimages? (input|url)|\bmulti-?modal\b|(?<![\w.-])vision(?![\w.-])/.test(errorText(err));
}

export class EarlierPictures {
  /** Content parts of the messages that are such pictures. */
  private readonly parts = new Map<unknown, { key: string; line: string }>();

  /** `scope`: the conversation and the neuron, because another model may take what this one refused. */
  constructor(private readonly scope: string) {}

  wasRefused(key: string | undefined): boolean {
    return refused.has(`${this.scope}:${key}`);
  }

  /** `part` is the picture `key` of an earlier message; `line` can stand for it. */
  add(part: unknown, key: string | undefined, line: string): void {
    this.parts.set(part, { key: `${this.scope}:${key}`, line });
  }

  /** Calls the model, a second time without the pictures if need be. `messages`: what it took in the end. */
  async send<T>(messages: any[], call: (messages: any[]) => Promise<T>): Promise<{ answer: T; messages: any[] }> {
    try {
      return { answer: await call(messages), messages };
    } catch (err) {
      const inThere = messages.flatMap((m) => (Array.isArray(m?.content) ? m.content : [])).filter((p) => this.parts.has(p));
      if (!inThere.length || !isRefusedRequest(err)) throw err;
      console.warn(
        `[NeuronExecutor] Request refused; once more without the ${inThere.length} picture(s) of earlier messages: ` +
          (err instanceof Error ? err.message : String(err)).slice(0, 300),
      );
      const without = messages.map((m) => this.asLines(m));
      const answer = await call(without);
      for (const part of inThere) refused.set((this.parts.get(part) as { key: string }).key, true);
      return { answer, messages: without };
    }
  }

  private asLines(message: any): any {
    if (!Array.isArray(message?.content) || !message.content.some((p: unknown) => this.parts.has(p))) return message;
    const parts = message.content.map((p: unknown) => (this.parts.has(p) ? { type: 'text', text: this.parts.get(p)?.line } : p));
    // Plain text where nothing else is left: a model that cannot see may take only that.
    const content = parts.every((p: any) => p?.type === 'text') ? parts.map((p: any) => p.text).join('\n') : parts;
    return message instanceof HumanMessage ? Object.assign(new HumanMessage({ content, ...(message.name ? { name: message.name } : {}) }), sentTime((message as { sentAtMs?: number }).sentAtMs)) : { ...message, content };
  }
}
