import { afterEach, describe, expect, it } from 'vitest';
import {
  SHIPPED_MODEL_CONFIG,
  __setModelConfigForTests,
  currentModelConfig,
  loadModelConfig,
  mergeModelConfig,
} from '../../src/lib/config/model-config';

afterEach(() => __setModelConfigForTests(undefined));

describe('mergeModelConfig', () => {
  it('uses the shipped values when nothing is stored', () => {
    expect(mergeModelConfig(null)).toEqual(SHIPPED_MODEL_CONFIG);
  });

  it('lets the stored document win field by field', () => {
    const merged = mergeModelConfig({ aliases: { 'opus-5': 'mine', fresh: 'abc' }, media: { tts: 'new-tts' } });
    expect(merged.aliases['opus-5']).toBe('mine');
    expect(merged.aliases.fresh).toBe('abc');
    expect(merged.media.tts).toBe('new-tts');
    expect(merged.media.stt).toBe(SHIPPED_MODEL_CONFIG.media.stt);
  });

  it('ignores blank values and removes an alias set to null', () => {
    const merged = mergeModelConfig({ aliases: { 'opus-5': null, 'sonnet-5': '' }, media: { tts: '  ', stt: 7 } });
    expect(merged.aliases).not.toHaveProperty('opus-5');
    expect(merged.aliases['sonnet-5']).toBe(SHIPPED_MODEL_CONFIG.aliases['sonnet-5']);
    expect(merged.media).toEqual(SHIPPED_MODEL_CONFIG.media);
  });
});

describe('loading', () => {
  it('falls back to the shipped values without a database', async () => {
    expect(await loadModelConfig()).toEqual(SHIPPED_MODEL_CONFIG);
  });

  it('serves stored values once loaded', async () => {
    __setModelConfigForTests({ media: { tts: 'new-tts' } });
    expect((await currentModelConfig()).media.tts).toBe('new-tts');
    expect((await loadModelConfig()).media.tts).toBe('new-tts');
  });
});
