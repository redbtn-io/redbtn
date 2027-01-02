/**
 * Silence is decided by the sound or by the model's answer, never by the
 * alphabet the answer is written in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GEMINI_SILENCE_MARKERS, isGeminiSilence, transcribe } from '../../src/lib/voice/stt-request';

const SPEECH: Array<[string, string]> = [
  ['yes', 'Yes'],
  ['no', 'No.'],
  ['ok', 'OK'],
  ['one digit', '0'],
  ['digits', '42'],
  ['emoji', '😀'],
  ['emoji with skin tone', '👍🏽'],
  ['flag', '🇯🇵'],
  ['joined emoji', '👩‍💻'],
  ['keycap', '#️⃣'],
  ['emoji beside a marker', '🎵 music'],
  ['flag beside a marker', 'silence 🇬🇷'],
  ['joined emoji beside a marker', 'noise 👨‍👩‍👧'],
  ['Chinese', '今天天气很好。'],
  ['Japanese', 'こんにちは、元気ですか？'],
  ['Japanese katakana', 'コーヒー'],
  ['Korean', '안녕하세요'],
  ['Arabic', 'مرحبا، كيف حالك؟'],
  ['Russian', 'Привет, как дела?'],
  ['Greek', 'Καλημέρα'],
  ['Hebrew', 'שלום'],
  ['Hindi', 'नमस्ते'],
  ['Thai', 'สวัสดี'],
  ['non-Latin digits', '١٢٣'],
  ['one character', '好'],
  ['non-Latin beside a marker word', '播放 music'],
  ['Cyrillic beside a marker word', 'Выключи noise'],
  ['accented letters beside a marker word', 'é noise'],
];

const answering = (text: string) =>
  vi.fn(async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ) as unknown as typeof fetch;

const heard = async (text: string) =>
  (await transcribe({
    audio: new Uint8Array([1, 2, 3]),
    provider: 'gemini',
    mimeType: 'audio/wav',
    language: null,
    fetchImpl: answering(text),
  })).text;

afterEach(() => vi.unstubAllEnvs());

describe('speech in any script is not silence', () => {
  it.each(SPEECH)('%s', async (_name, text) => {
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
    expect(isGeminiSilence(text)).toBe(false);
    expect(await heard(text)).toBe(text);
  });
});

describe('an answer that says nothing is still silence', () => {
  it.each([
    ...GEMINI_SILENCE_MARKERS,
    '[ Silence ]',
    '(no speech)',
    '*inaudible*',
    '#silence',
    'N/A',
    'No speech detected.',
    '（silence）',
    '...',
    '。',
    '؟',
    '[]',
  ])('%j', async (text) => {
    vi.stubEnv('GOOGLE_API_KEY', 'test-key');
    expect(await heard(text)).toBe('');
  });
});
