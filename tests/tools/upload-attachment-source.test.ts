import { afterEach, expect, it, vi } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tool from '../../src/lib/tools/native/upload-attachment';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const context: any = { publisher: null, state: { userId: 'u', data: { userId: 'u' } }, runId: null };

it("never reads the server's own disk", async () => {
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const file = join(mkdtempSync(join(tmpdir(), 'upload-')), 'x');
  writeFileSync(file, 'private');
  for (const args of [{ filePath: file }, { filePath: '/proc/self/environ', base64: 'aGk=', filename: 'a.txt' }]) {
    const result = await tool.handler(args, context);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private');
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(tool.inputSchema)).not.toContain('filePath');
});
