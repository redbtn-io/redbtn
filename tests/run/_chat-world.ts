/**
 * A chat, one run after the other, with the real functions: the stored
 * conversation -> get_context_history -> the context node's concat -> the
 * neuron step -> RunPublisher, which stores the answer again. Only the ends are
 * stand-ins: the database, Redis, the hub, and the model, which follows a
 * script and keeps exactly what it was sent.
 */
import { afterEach, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { PNG } from 'pngjs';
import { AIMessageChunk } from '@langchain/core/messages';
import getContextTool from '../../src/lib/tools/native/get-context';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { executeTransform } from '../../src/lib/nodes/universal/executors/transformExecutor';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { forgetFailedPictures } from '../../src/lib/nodes/universal/executors/attachmentImages';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { noteContinuedRun } from '../../src/lib/run/step-resume';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { memoryRedis } from './_real-run';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

export const CONV = 'dddddddddddddddddddddddd';
export const VISION = { provider: 'google', model: 'gemini-2.5-flash' };

// ── The hub ──────────────────────────────────────────────────────────────────

/** A different picture for every id; `side` makes it heavier (noise does not compress). */
export function picture(id: string, side = 2): Buffer {
  const png = new PNG({ width: side, height: side });
  let seed = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
  for (let i = 0; i < png.data.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    png.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
  }
  return PNG.sync.write(png);
}
export const pixels = (id: string, side?: number) =>
  ({ type: 'image_url', image_url: { url: `data:image/png;base64,${picture(id, side).toString('base64')}` } });
export const image = (id: string) =>
  ({ attachmentId: id, kind: 'image', mimeType: 'image/png', filename: `${id}.png`, size: 1000, url: `/api/v1/attachments/${id}` });

export const hub = { side: 2, gone: new Set<string>(), asked: [] as string[] };
export const hubFetch = async (url: Any): Promise<Response> => {
  if (!String(url).startsWith('http://hub.test/')) throw new Error(`unexpected request: ${url}`);
  const id = String(url).match(/\/api\/v1\/attachments\/(.+)$/)?.[1];
  if (!id) return new Response('{"ok":true}', { status: 200 }); // the note that view_image was used
  hub.asked.push(id);
  return hub.gone.has(id) ? new Response('{}', { status: 404 }) : new Response(new Uint8Array(picture(id, hub.side)), { status: 200 });
};

// ── The model ────────────────────────────────────────────────────────────────

/**
 * What the model does in one call. `hang`: it stops in the middle, calls this,
 * and waits for the end. `quiet`: a cancelled stream then just ends, without an error.
 */
export interface Turn { text?: string; calls?: Array<{ name: string; args?: object }>; hang?: () => void; quiet?: boolean; fail?: Error }

let callId = 0;
/**
 * A LangChain model as far as the engine uses one: it honours the signal.
 * `show`: where the text of a step without tools goes, as the run does it.
 */
function scripted(turns: Turn[], sent: Any[][], show?: (text: string) => Promise<void>) {
  const next = (messages: Any[]): Turn => {
    sent.push(messages.map(plain));
    const turn = turns[sent.length - 1];
    if (!turn) throw new Error(`the script has no call ${sent.length}`);
    if (turn.fail) throw turn.fail;
    return turn;
  };
  const end = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    const stop = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  const calls = (turn: Turn) => (turn.calls ?? []).map((c) => ({ id: `call_${++callId}`, name: c.name, args: { ...c.args } }));
  const model: Any = {
    bindTools: () => model,
    async invoke(messages: Any[], { signal }: Any) {
      const turn = next(messages);
      if (turn.hang) { turn.hang(); await end(signal); }
      return { content: turn.text ?? '', tool_calls: calls(turn) };
    },
    async stream(messages: Any[], { signal }: Any) {
      const turn = next(messages);
      return (async function* () {
        for (const piece of (turn.text ?? '').match(/[\s\S]{1,40}/g) ?? []) {
          await show?.(piece);
          yield new AIMessageChunk({ content: piece });
        }
        if (turn.hang) { turn.hang(); await end(signal).catch((err) => { if (!turn.quiet) throw err; }); }
        for (const [index, c] of calls(turn).entries()) {
          yield new AIMessageChunk({ content: '', tool_call_chunks: [{ id: c.id, name: c.name, args: JSON.stringify(c.args), index, type: 'tool_call_chunk' }] });
        }
        if (!turn.text && !turn.calls) yield new AIMessageChunk({ content: '' });
      })();
    },
  };
  return model;
}

/** A message as the providers see it, whichever class it is an instance of. */
export function plain(m: Any): Any {
  const type = m.role ?? m._getType?.() ?? m.type;
  return JSON.parse(JSON.stringify({
    role: type === 'human' ? 'user' : type === 'ai' ? 'assistant' : type,
    content: m.content,
    ...(m.name ? { name: m.name } : {}),
    ...(m.tool_calls?.length ? { tool_calls: m.tool_calls.map((c: Any) => ({ id: c.id, name: c.name, args: c.args })) } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
  }));
}

export const textOf = (m: Any): string => typeof m.content === 'string' ? m.content
  : m.content.map((p: Any) => (p.type === 'text' ? p.text : `<${p.type}>`)).join('');
export const allText = (messages: Any[]): string => messages.map(textOf).join('\n');
export const count = (text: string, part: string): number => text.split(part).length - 1;
export const picturesIn = (messages: Any[]): string[] =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: Any) => p.type === 'image_url').map((p: Any) => p.image_url.url);

// ── The chat ─────────────────────────────────────────────────────────────────

export interface RunSetup {
  previous?: string;
  /** Extra fields of the neuron step. */
  config?: Any;
  neuron?: Any;
  /** Instead of the script: the client the engine really uses. */
  client?: Any;
  /** Extra fields of `state.data`. */
  data?: Any;
}

export class Chat {
  /** The conversation document. */
  doc: Any = { _id: CONV, userId: 'user_a', participants: [{ userId: 'user_a', role: 'owner', displayName: 'Alice' }], messages: [] };
  redis: Any = memoryRedis();
  private runs = 0;
  private said = 0;

  /**
   * `inOrder`: an interrupted answer is stored right after the message it
   * answered. As it is, it comes after the message that interrupted it.
   */
  constructor(private readonly inOrder = false) {}

  say(content: string, files?: Any[], senderId = 'user_a'): void {
    this.doc.messages.push({ id: `m${++this.said}`, role: 'user', content, senderId, timestamp: new Date(), ...(files ? { attachments: files } : {}) });
  }

  db = {
    collection: () => ({
      findOne: async () => structuredClone(this.doc),
      insertOne: async () => ({}),
      updateOne: async (filter: Any, update: Any) => {
        const id = filter['messages.id'];
        const has = (wanted: string) => this.doc.messages.find((m: Any) => m.id === wanted);
        if (update.$push?.messages && !has(id?.$ne)) this.doc.messages.push(structuredClone(update.$push.messages));
        for (const [path, value] of Object.entries(update.$set ?? {})) {
          const field = path.match(/^messages\.\$\.(.+)$/)?.[1];
          const message = field && typeof id === 'string' ? has(id) : undefined;
          if (!message) continue;
          const keys = field!.split('.');
          const last = keys.pop()!;
          keys.reduce((o: Any, k) => (o[k] ??= {}), message)[last] = structuredClone(value);
        }
        return { matchedCount: 1, modifiedCount: 1 };
      },
    }),
  };

  /** A run that begins, as `run()` does it, and is stopped before its step. */
  async begin(runId: string, previous?: string): Promise<void> {
    if (previous) await noteContinuedRun(this.redis, runId, previous);
  }

  steer(runId: string): void { runControlRegistry.requestGracefulStop(runId, 'steered'); }
  cancel(runId: string): void { runControlRegistry.cancel(runId, 'cancelled'); }

  /** One run for the message that was said last. */
  async run(turns: Turn[], { previous, config = {}, neuron = VISION, client, data = {} }: RunSetup = {}, runId = `run_${++this.runs}`) {
    const last = this.doc.messages.filter((m: Any) => m.role === 'user').at(-1);
    const answers = this.doc.messages.indexOf(last) + 1;
    const sent: Any[][] = [];
    await this.begin(runId, previous);
    const publisher = new RunPublisher({ redis: this.redis, runId, agentId: data.options?.agentId, userId: 'user_a' });
    await publisher.init('chat', 'Chat', {}, CONV, 'chat', `answer_${runId}`);
    const ctx = runControlRegistry.register(runId, 'test', {
      runPublisher: publisher,
      capabilityProfile: { name: 'may look', capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }] },
      neuronRegistry: {
        getConfig: async () => neuron,
        getModel: async () => client ?? scripted(turns, sent, config.tools ? undefined : (text) => publisher.chunk(text)),
        callNeuron: (...args: Any[]) => (NeuronRegistry.prototype.callNeuron as Any).apply({}, args),
      },
    });
    const state: Any = {
      runId, userId: 'user_a', parameters: {},
      _currentGraphNodeId: 'respond', _currentStepIndex: 0,
      data: {
        runId, userId: 'user_a', conversationId: CONV, options: { conversationId: CONV },
        input: { message: last.content, attachments: last.attachments ?? [], _trigger: { type: 'chat' } },
        messages: last.content ? [{ role: 'user', content: last.content }] : [],
        ...(previous ? { previousRun: { runId: previous } } : {}),
        ...data,
      },
    };
    let answer: Any;
    let error: Any;
    try {
      const loaded = await getContextTool.handler({ conversationId: CONV, format: 'llm' }, { state, publisher: null } as Any);
      state.data.contextMessages = JSON.parse(loaded.content[0].text as string);
      const joined: Any = await executeTransform(
        { operation: 'concat', inputField: 'data.contextMessages', concatWith: 'data.messages', outputField: 'data.messages', fallbackToConcat: true } as Any, state);
      state.data.messages = joined['data.messages'];
      const out: Any = await executeNeuron({
        neuronId: 'n', systemPrompt: 'You are an assistant.', userPrompt: '{{state.data.messages}}', outputField: 'data.response', stream: true, ...config,
      } as Any, state);
      answer = out[config.outputField ?? 'data.response'];
    } catch (err) { error = err; }

    const stopped = ctx.gracefulStopRequested || ctx.controller.signal.aborted;
    if (stopped) await publisher.interrupt('steered');
    else if (error) await publisher.fail(error.message);
    else await publisher.complete({ content: publisher.getCachedState()?.output.content || answer || '' });
    ctx.controller.abort('run-completed');
    runControlRegistry.unregister(runId);
    if (this.inOrder) {
      const added = this.doc.messages.filter((m: Any) => m.id.startsWith(`answer_${runId}`));
      this.doc.messages = this.doc.messages.filter((m: Any) => !added.includes(m));
      this.doc.messages.splice(answers, 0, ...added);
    }
    const stored = this.doc.messages.filter((m: Any) => m.id.startsWith(`answer_${runId}`));
    return { runId, sent, answer, error, stopped, stored, state, status: publisher.getCachedState()?.status, output: publisher.getCachedState()?.output.content ?? '' };
  }
}

/** Finished tool calls, by name and `q`. */
export const looked: string[] = [];
let duringLook: ((q: string) => void | Promise<void>) | undefined;
export const whileLooking = (then: typeof duringLook) => { duringLook = then; };

// It has the rights of the real one, and answers like it.
getNativeRegistry().register('view_image', {
  description: 'Look at a picture', server: 'test', inputSchema: { type: 'object', properties: { attachmentId: { type: 'string' } } },
  handler: async ({ attachmentId }: Any) => ({
    content: [{ type: 'image', data: picture(attachmentId, hub.side).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: `{"source":"${attachmentId}"}` }],
  }),
} as Any);
getNativeRegistry().register('look_up', {
  description: 'Look something up', server: 'test', inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  handler: async ({ q }: Any) => {
    await duringLook?.(q);
    looked.push(q);
    return { content: [{ type: 'text', text: `found ${q}` }] };
  },
} as Any);

/** Everything around a chat, new for every test of the file. */
export function useChatWorld(): void {
  beforeEach(() => {
    __setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 } as Any);
    forgetFailedPictures();
    looked.length = 0;
    duringLook = undefined;
    Object.assign(hub, { side: 2, gone: new Set(), asked: [] });
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as never);
    vi.stubEnv('WEBAPP_URL', 'http://hub.test');
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'service-key');
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    vi.stubGlobal('fetch', vi.fn(hubFetch));
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); (mongoose.connection as Any).db = undefined; });
}

export function openChat(inOrder = false): Chat {
  const chat = new Chat(inOrder);
  (mongoose.connection as Any).db = chat.db;
  return chat;
}
