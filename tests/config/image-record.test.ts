import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  findOne: vi.fn(async ({ _id }) => _id === 'models'
    ? { media: { describeImage: 'chosen-vision' } }
    : { image: { prompt: 'Describe exactly.  ', context: '{{prompt}}({{hint}})' } }),
}));
vi.mock('mongoose', () => ({ default: { connection: {
  readyState: 1,
  db: { collection(name: string) { expect(name).toBe('engineConfig'); return db; } },
} } }));

import { describeImageWithGemini } from '../../src/lib/media/describe-image';
import { SHIPPED_PROMPTS } from '../../src/lib/config/prompts';

it('loads the configured image prompt and model on the first request and keeps template data literal', async () => {
  const sdk = createRequire(import.meta.url)('@google/genai');
  const generateContent = vi.fn(async () => ({ text: 'result' }));
  const ctor = vi.spyOn(sdk, 'GoogleGenAI').mockImplementation(class {
    models = { generateContent };
  });
  vi.stubEnv('GOOGLE_API_KEY', 'test');
  vi.stubEnv('VIEW_IMAGE_DESCRIBE_MODEL', '');
  try {
    const image = { mimeType: 'image/png', data: 'bytes' };
    expect(SHIPPED_PROMPTS.image.prompt).not.toContain('engineer');
    await expect(describeImageWithGemini(image, '$& {{prompt}}')).resolves.toBe('result');
    expect(generateContent).toHaveBeenCalledWith({
      model: 'chosen-vision',
      contents: [{ role: 'user', parts: [{ inlineData: image }, { text: 'Describe exactly.  ($& {{prompt}})' }] }],
    });
    await describeImageWithGemini(image);
    expect(db.findOne).toHaveBeenCalledTimes(2);
  } finally {
    ctor.mockRestore();
    vi.unstubAllEnvs();
  }
});
