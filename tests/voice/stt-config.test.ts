/**
 * Speech recognition takes its models and instructions from the model config;
 * the environment still overrides the models.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_MODEL_CONFIG, __setModelConfigForTests } from '../../src/lib/config/model-config';
import { isSttAvailable, transcribe as transcribeWithClient } from '../../src/lib/tts/transcriber';
import { transcribe, type SttProvider } from '../../src/lib/voice/stt-request';

const STORED = {
  media: {
    stt: 'stored-gemini',
    sttFallback: 'stored-fallback',
    sttInstruction: 'Stored instruction.',
    sttLanguageHint: 'Expect {language}.',
    sttWhisper: 'stored-whisper',
    sttOpenai: 'stored-openai',
    sttTranscriber: 'stored-client',
  },
};

type Sent = { url: string; body: unknown };
let sent: Sent[] = [];

const fakeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(url), body: init?.body });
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
  for (const name of ['STT_MODEL', 'OPENAI_STT_MODEL', 'GEMINI_STT_MODEL', 'GEMINI_STT_FALLBACK_MODEL']) {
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

  it.each([
    ['transcribe', () => run('whisper'), 'stored-whisper'],
    ['the Whisper client', () => transcribeWithClient(Buffer.from([1])), 'stored-client'],
  ])('reads the record before the first request of %s', async (_name, first, expected) => {
    const values = { readyState: 1, db: { collection: () => ({ findOne: async () => STORED }) } };
    for (const key of keys) Object.defineProperty(connection, key, { configurable: true, get: () => values[key] });
    await first();
    expect(model()).toBe(expected);
  });
});

describe('the migration of the system record', () => {
  const script = readFileSync(
    path.resolve(__dirname, '../../ops/migrations/2027-01-01-stt-model-config.js'),
    'utf8',
  );
  const migrate = (record: unknown, apply: boolean) => {
    const updateOne = vi.fn();
    const db = { getSiblingDB: () => ({ engineConfig: { findOne: () => record, updateOne } }) };
    new Function('db', 'print', `var APPLY = ${apply}; var DBS = ['test'];\n${script}`)(db, () => {});
    return updateOne;
  };

  it('writes the values the engine ships', () => {
    const written = migrate(null, true).mock.calls[0][1].$set;
    const { media } = SHIPPED_MODEL_CONFIG;
    const shipped = Object.entries(media).filter(([key]) => key.startsWith('stt'));
    expect(written).toEqual(Object.fromEntries(shipped.map(([key, value]) => [`media.${key}`, value])));
  });

  it('keeps edited values and writes nothing on a dry run', () => {
    const written = migrate({ media: { sttInstruction: 'mine' } }, true).mock.calls[0][1].$set;
    expect(written).not.toHaveProperty(['media.sttInstruction']);
    expect(migrate(null, false)).not.toHaveBeenCalled();
  });
});
