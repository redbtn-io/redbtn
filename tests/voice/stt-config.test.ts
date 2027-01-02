/**
 * Speech providers, models, voices and instructions come from the model config.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_MODEL_CONFIG, __setModelConfigForTests, currentModelConfig } from '../../src/lib/config/model-config';
import { isSttAvailable, transcribe as transcribeWithClient } from '../../src/lib/tts/transcriber';
import { synthesize, isTtsAvailable } from '../../src/lib/tts/synthesizer';
import synthesizeSpeech, { geminiTtsPrompt } from '../../src/lib/tools/native/synthesize-speech';
import type { RunPublisher } from '../../src/lib/run/run-publisher';
import { VoiceClient } from '../../src/lib/tts/voice-client';
import transcribeAudio from '../../src/lib/tools/native/transcribe-audio';
import {
  appendWhisperParams, defaultSttProvider, geminiSttFallbackModel, geminiSttInstruction,
  geminiSttLanguageHint, geminiSttModel, GEMINI_STT_INSTRUCTION, openaiSttModel, sttModel,
  transcribe, type SttProvider,
} from '../../src/lib/voice/stt-request';

const STORED = {
  media: {
    ttsProvider: 'gemini',
    ttsKokoroVoice: 'stored-voice',
    ttsKokoro: 'stored-kokoro',
    ttsFallbackInstruction: 'Read this.',
    sttProvider: 'openai',
    stt: 'stored-gemini',
    sttFallback: 'stored-fallback',
    sttInstruction: 'Stored instruction.',
    sttLanguageHint: 'Expect {language}.',
    sttWhisper: 'stored-whisper',
    sttOpenai: 'stored-openai',
    sttTranscriber: 'stored-client',
  },
};

const context = { publisher: null, state: {}, runId: 'test', nodeId: 'test', toolId: 'test', abortSignal: null };
function toolPayload(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  expect(first.type).toBe('text');
  return JSON.parse(first.text ?? '');
}

type Sent = { url: string; body: unknown };
let sent: Sent[] = [];

const fakeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(url), body: init?.body });
  if (String(url).endsWith('/audio/speech')) return new Response(new Uint8Array([0, 0]));
  return new Response(JSON.stringify({ text: 'ok', candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
});

const run = (provider: SttProvider, language: string | null = 'ru') =>
  transcribe({ audio: new Uint8Array([1]), provider, mimeType: 'audio/wav', language });
const gemini = () => ({ url: sent[0].url, body: JSON.parse(sent[0].body as string) });
const model = () => (sent[0].body as FormData).get('model');

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubEnv('GOOGLE_API_KEY', 'g');
  vi.stubEnv('OPENAI_API_KEY', 'o');
  for (const name of ['STT_PROVIDER', 'STT_MODEL', 'OPENAI_STT_MODEL', 'GEMINI_STT_MODEL', 'GEMINI_STT_FALLBACK_MODEL']) {
    vi.stubEnv(name, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  __setModelConfigForTests(undefined);
});

describe('without a stored record', () => {
  it('sends the shipped models, instruction and language hint', async () => {
    await run('gemini');
    expect(gemini().url).toContain(`/models/${SHIPPED_MODEL_CONFIG.media.stt}:`);
    expect(gemini().body.systemInstruction.parts[0].text).toBe(SHIPPED_MODEL_CONFIG.media.sttInstruction);
    expect(gemini().body.contents[0].parts[0].text).toBe('The speech is in ru.');
    for (const [provider, expected] of [['whisper', 'base'], ['openai', 'whisper-1']] as const) {
      sent = [];
      await run(provider);
      expect(model()).toBe(expected);
    }
    sent = [];
    await transcribeWithClient(Buffer.from([1]));
    expect(model()).toBe('whisper-1');
  });
});

describe('with a stored record', () => {
  beforeEach(() => __setModelConfigForTests(STORED));

  it('uses Kokoro when the stored synthesis provider is unsupported', async () => {
    __setModelConfigForTests({ media: { ttsProvider: 'invalid' } });
    const result = await synthesizeSpeech.handler({ text: 'Hi', format: 'pcm' }, context);
    expect(toolPayload(result)).toMatchObject({ provider: 'kokoro', voice: 'af_heart' });
  });

  it('sends the stored Gemini model, instruction and language hint', async () => {
    await run('gemini');
    expect(gemini().url).toContain('/models/stored-gemini:');
    expect(gemini().body.systemInstruction.parts[0].text).toBe('Stored instruction.');
    expect(gemini().body.contents[0].parts[0].text).toBe('Expect ru.');
  });

  it('sends no language hint when the language is to be detected', async () => {
    await run('gemini', null);
    expect(gemini().body.contents[0].parts).toHaveLength(1);
  });

  it('sends the stored Whisper, OpenAI and client models', async () => {
    await run('whisper');
    expect(model()).toBe('stored-whisper');
    sent = [];
    await run('openai');
    expect(model()).toBe('stored-openai');
    sent = [];
    await transcribeWithClient(Buffer.from([1]));
    expect(model()).toBe('stored-client');
    sent = [];
    await isSttAvailable();
    expect(model()).toBe('stored-client');
  });

  it.each([
    ['', 'stored-fallback'],
    ['env-fallback', 'env-fallback'],
  ])('retries an audio refusal once with the right fallback (override %j)', async (override, expected) => {
    vi.stubEnv('GEMINI_STT_FALLBACK_MODEL', override);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { message: 'This model does not support audio' } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'yes' }] } }] }));
    const result = await transcribe({ audio: new Uint8Array([1]), provider: 'gemini', fetchImpl });
    expect(result.text).toBe('yes');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toContain('/models/stored-gemini:');
    expect(fetchImpl.mock.calls[1][0]).toContain('/models/' + expected + ':');
    expect(fetchImpl.mock.calls[1][1].body).toBe(fetchImpl.mock.calls[0][1].body);
  });

  it('prefers a requested provider over the environment and the environment over storage', async () => {
    vi.stubEnv('STT_PROVIDER', 'gemini');
    expect((await transcribe({ audio: new Uint8Array([1]) })).provider).toBe('gemini');
    expect((await run('whisper')).provider).toBe('whisper');
  });

  it('ignores unsupported provider names', async () => {
    vi.stubEnv('STT_PROVIDER', 'invalid');
    expect(await defaultSttProvider()).toBe('openai');
    __setModelConfigForTests({ media: { sttProvider: 'invalid' } });
    expect(await defaultSttProvider()).toBe('whisper');
  });

  it('lets the environment override the models', async () => {
    vi.stubEnv('STT_MODEL', 'env-whisper');
    vi.stubEnv('OPENAI_STT_MODEL', 'env-openai');
    vi.stubEnv('GEMINI_STT_MODEL', 'env-gemini');
    await run('whisper');
    expect(model()).toBe('env-whisper');
    sent = [];
    await run('openai');
    expect(model()).toBe('env-openai');
    sent = [];
    await run('gemini');
    expect(gemini().url).toContain('/models/env-gemini:');
  });
});

describe('a fresh process', () => {
  const connection = mongoose.connection;
  const keys = ['readyState', 'db'] as const;

  afterEach(() => {
    for (const key of keys) delete (connection as unknown as Record<string, unknown>)[key];
  });

  beforeEach(() => {
    const values = { readyState: 1, db: { collection: () => ({ findOne: async () => STORED }) } };
    for (const key of keys) Object.defineProperty(connection, key, { configurable: true, get: () => values[key] });
  });

  it('uses the stored Gemini retry instruction even when called directly', async () => {
    expect(await geminiTtsPrompt('Hi', true)).toBe('Read this.\nHi');
  });

  it('respects a Kokoro request over a stored Gemini default and reports the actual model and voice', async () => {
    const result = await synthesizeSpeech.handler({ text: 'Hi', provider: 'kokoro', format: 'pcm' }, context);
    const expected = { model: 'stored-kokoro', voice: 'stored-voice' };
    expect(JSON.parse(sent[0].body as string)).toMatchObject(expected);
    expect(toolPayload(result)).toMatchObject({ provider: 'kokoro', ...expected });
  });

  it.each([
    ['synthesizer', () => synthesize('Hello')],
    ['health check', () => isTtsAvailable()],
    ['VoiceClient', () => new VoiceClient().synthesize('Hello')],
    ['streaming', async () => {
      const stream = new VoiceClient().createStreamingTts({ publish: vi.fn() } as unknown as RunPublisher);
      stream.push('Hello there.');
      await stream.flush();
    }],
  ])('uses stored Kokoro settings on the first call through %s', async (_name, first) => {
    await first();
    expect(JSON.parse(sent[0].body as string)).toMatchObject({ model: 'stored-kokoro', voice: 'stored-voice' });
  });

  it('keeps client and call overrides and picks up voice edits on an existing client', async () => {
    const client = new VoiceClient();
    const pinned = new VoiceClient({ voice: 'pinned' });
    await client.synthesize('Hello');
    __setModelConfigForTests({ media: { ttsKokoroVoice: 'edited' } });
    await client.synthesize('Hello');
    await pinned.synthesize('Hello');
    await pinned.synthesize('Hello', { voice: 'requested' });
    expect(sent.map(call => JSON.parse(call.body as string).voice)).toEqual([
      'stored-voice', 'edited', 'pinned', 'requested',
    ]);
  });

  it('uses the stored provider and model on the first transcribe_audio call', async () => {
    const result = await transcribeAudio.handler(
      { audioBase64: 'AQ==', mimeType: 'audio/wav' },
      context,
    );
    expect(toolPayload(result)).toMatchObject({ provider: 'openai', text: 'ok' });
    expect(model()).toBe('stored-openai');
  });

  it.each([
    ['defaultSttProvider', defaultSttProvider, 'openai'],
    ['sttModel', sttModel, 'stored-whisper'],
    ['openaiSttModel', openaiSttModel, 'stored-openai'],
    ['geminiSttModel', geminiSttModel, 'stored-gemini'],
    ['geminiSttFallbackModel', geminiSttFallbackModel, 'stored-fallback'],
    ['geminiSttInstruction', geminiSttInstruction, 'Stored instruction.'],
    ['geminiSttLanguageHint', () => geminiSttLanguageHint('de'), 'Expect de.'],
    ['currentModelConfig', async () => (await currentModelConfig()).media.stt, 'stored-gemini'],
  ])('%s waits for the first read when called directly', async (_name, read, expected) => {
    expect(await read()).toBe(expected);
  });

  it('waits for the stored model before appending Whisper parameters', async () => {
    const form = new FormData();
    await appendWhisperParams(form, null);
    expect(form.get('model')).toBe('stored-whisper');
  });

  it('reads the current instruction through the legacy export', async () => {
    expect(await GEMINI_STT_INSTRUCTION()).toBe('Stored instruction.');
    __setModelConfigForTests({ media: { sttInstruction: 'New instruction.' } });
    expect(await GEMINI_STT_INSTRUCTION()).toBe('New instruction.');
  });

  it.each([
    ['VoiceClient', () => new VoiceClient().transcribe(Buffer.from([1])), 'stored-client'],
    ['transcribe', () => run('whisper'), 'stored-whisper'],
    ['the Whisper client', () => transcribeWithClient(Buffer.from([1])), 'stored-client'],
  ])('reads the record before the first request of %s', async (_name, first, expected) => {
    await first();
    expect(model()).toBe(expected);
  });
});

describe('the migration of the system record', () => {
  const script = readFileSync(
    path.resolve(__dirname, '../../ops/migrations/2027-01-01-stt-model-config.js'),
    'utf8',
  );
  const migrate = (record: unknown, apply: boolean, print = vi.fn()) => {
    const updateOne = vi.fn();
    const db = { getSiblingDB: () => ({ engineConfig: { findOne: () => record, updateOne } }) };
    new Function('db', 'print', `var APPLY = ${apply}; var DBS = ['test'];\n${script}`)(db, print);
    return updateOne;
  };

  it('writes the values the engine ships', () => {
    const written = migrate(null, true).mock.calls[0][1].$set;
    const { media } = SHIPPED_MODEL_CONFIG;
    const shipped = Object.entries(media).filter(([key]) => key.startsWith('stt') || (key.startsWith('tts') && key !== 'tts'));
    expect(written).toEqual(Object.fromEntries(shipped.map(([key, value]) => [`media.${key}`, value])));
  });

  it('prints guarded rollback commands for newly added fields only', () => {
    const print = vi.fn();
    migrate({ media: { ttsProvider: 'gemini', sttProvider: 'whisper' } }, true, print);
    const updateOne = vi.fn();
    const db = { getSiblingDB: () => ({ engineConfig: { updateOne } }) };
    for (const [line] of print.mock.calls.slice(1)) new Function('db', line)(db);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'models', 'media.ttsKokoroVoice': 'af_heart' },
      { $unset: { 'media.ttsKokoroVoice': '' } },
    );
    for (const [filter] of updateOne.mock.calls) {
      expect(filter).not.toHaveProperty(['media.ttsProvider']);
      expect(filter).not.toHaveProperty(['media.sttProvider']);
    }
  });

  it('keeps edited values and writes nothing on a dry run', () => {
    const written = migrate({ media: { sttInstruction: 'mine' } }, true).mock.calls[0][1].$set;
    expect(written).not.toHaveProperty(['media.sttInstruction']);
    expect(migrate(null, false)).not.toHaveBeenCalled();
  });
});
