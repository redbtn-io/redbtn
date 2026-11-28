import { describe, expect, test } from 'vitest';
import {
  geminiTtsPrompt,
  GEMINI_TTS_FALLBACK_HEADER,
  isGeminiTextInsteadOfSpeechError,
} from '../../src/lib/tools/native/synthesize-speech';

describe('geminiTtsPrompt', () => {
  test('sends the transcript bare by default, so no instruction can be spoken', () => {
    expect(geminiTtsPrompt('Hey Red, count to eight.')).toBe('Hey Red, count to eight.');
    expect(geminiTtsPrompt('')).toBe('');
    expect(geminiTtsPrompt(undefined as unknown as string)).toBe('');
  });

  test('the fallback puts direction in labelled sections ahead of the transcript', () => {
    const out = geminiTtsPrompt('ok', true);
    expect(out).toBe(GEMINI_TTS_FALLBACK_HEADER + 'ok');
    expect(out).toContain('### TRANSCRIPT\nok');
    expect(out).not.toMatch(/exactly as written|adding nothing/i);
  });
});

describe('isGeminiTextInsteadOfSpeechError', () => {
  test('matches the 400 Gemini returns when it treats a transcript as a prompt', () => {
    expect(isGeminiTextInsteadOfSpeechError(new Error('Model tried to generate text, but it should only be used for TTS'))).toBe(true);
  });
  test('ignores other errors so they still surface', () => {
    expect(isGeminiTextInsteadOfSpeechError(new Error('429 RESOURCE_EXHAUSTED'))).toBe(false);
    expect(isGeminiTextInsteadOfSpeechError(undefined)).toBe(false);
  });
});
