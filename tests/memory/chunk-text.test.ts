import { describe, expect, it } from 'vitest';
import { VectorStoreManager } from '../../src/lib/memory/vectors';

const store = new VectorStoreManager('http://localhost:1', 'http://localhost:1');
const words = (count: number) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ');

describe('chunkText', () => {
  it.each([
    ['one long paragraph', words(1000)],
    ['a long paragraph between short ones', `Intro.\n\n${words(1000)}\n\nOutro.`],
  ])('stores %s once', async (_, text) => {
    const chunks = await store.chunkText(text, { chunkSize: 1000, chunkOverlap: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(1000);
    expect(chunks[0] + chunks.slice(1).map((c) => c.slice(100)).join('')).toBe(text);
  });

  it('keeps splitting by paragraph when every paragraph fits', async () => {
    const text = [words(80), words(80), words(80)].join('\n\n');
    expect(await store.chunkText(text, { chunkSize: 600, chunkOverlap: 0 })).toEqual(text.split('\n\n'));
  });
});
