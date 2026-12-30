import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';

const mocks = vi.hoisted(() => ({
  findOne: vi.fn(),
}));

vi.mock('mongoose', () => {
  const fake = {
    connection: {
      db: {
        collection: () => ({
          findOne: (...args: unknown[]) => mocks.findOne(...args),
        }),
      },
    },
  };
  return { default: fake, ...fake };
});

function makeContext(): NativeToolContext {
  return {
    publisher: { user: 'user-1', authToken: 'jwt-test' },
    state: { userId: 'user-1', authToken: 'jwt-test' },
    runId: 'run-1',
    nodeId: 'node-1',
    toolId: 'tool-1',
    abortSignal: null,
  };
}

describe('search_documents', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
    process.env.WEBAPP_URL = 'http://test-webapp.example';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.WEBAPP_URL;
  });

  test('uses libraryId to search through the library API', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          results: [
            { id: 'r1', text: 'answer', score: 0.9, metadata: { source: 'doc.md' } },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof globalThis.fetch;

    const tool = (await import('../../src/lib/tools/native/search-documents')).default;
    const result = await tool.handler(
      { libraryId: 'lib-1', query: 'hello', topK: 3, threshold: 0.2 },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://test-webapp.example/api/v1/libraries/lib-1/search');
    expect(calls[0].init?.method).toBe('POST');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer jwt-test');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      query: 'hello',
      limit: 3,
      threshold: 0.2,
    });
    expect(result.content[0].text).toContain('answer');
  });

  test('resolves legacy collection names to active libraries before searching', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ libraries: [{ libraryId: 'lib-resolved', vectorCollection: 'col-1' }] }))
      .mockResolvedValueOnce(Response.json({ results: [] }));

    const tool = (await import('../../src/lib/tools/native/search-documents')).default;
    const result = await tool.handler(
      { collection: 'col-1', query: 'hello' },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    expect(mocks.findOne).not.toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'http://test-webapp.example/api/v1/libraries?includeShared=true',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-User-Id': 'user-1' }) }),
    );
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'http://test-webapp.example/api/v1/libraries/lib-resolved/search',
      expect.any(Object),
    );
  });

  test('rejects raw search when neither libraryId nor resolvable collection is supplied', async () => {
    const tool = (await import('../../src/lib/tools/native/search-documents')).default;
    const result = await tool.handler({ query: 'hello' }, makeContext());

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('libraryId is required');
  });

  test('passes through pendingDocuments and returns structured results alongside markdown', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            { id: 'r1', text: 'match-1', score: 0.85, metadata: { source: 'doc.md' } },
          ],
          pendingDocuments: [{ documentId: 'doc-pending-1', name: 'pending.pdf' }],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof globalThis.fetch;

    const tool = (await import('../../src/lib/tools/native/search-documents')).default;
    const result = await tool.handler(
      { libraryId: 'lib-1', query: 'hello' },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    // Formatted markdown contains the match and pending note
    expect(result.content[0].text).toContain('match-1');
    expect(result.content[0].text).toContain('[similarity: 0.850]');
    expect(result.content[0].text).toContain('1 document(s) currently pending indexing');

    // Structured JSON content block
    expect(result.content[1]).toBeDefined();
    const structured = JSON.parse(result.content[1].text);
    expect(structured.results).toHaveLength(1);
    expect(structured.results[0].score).toBe(0.85);
    expect(structured.pendingDocuments).toEqual([
      { documentId: 'doc-pending-1', name: 'pending.pdf' },
    ]);

    // Top-level envelope fields
    expect(result.results).toHaveLength(1);
    expect(result.pendingDocuments).toEqual([
      { documentId: 'doc-pending-1', name: 'pending.pdf' },
    ]);
  });

  test('surfaces pendingDocuments when no documents matched query', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [],
          pendingDocuments: [{ documentId: 'doc-pending-2', name: 'indexing.pdf' }],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof globalThis.fetch;

    const tool = (await import('../../src/lib/tools/native/search-documents')).default;
    const result = await tool.handler(
      { libraryId: 'lib-1', query: 'miss' },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('No relevant documents found');
    expect(result.content[0].text).toContain('1 document(s) pending indexing');

    const structured = JSON.parse(result.content[1].text);
    expect(structured.results).toEqual([]);
    expect(structured.pendingDocuments).toEqual([
      { documentId: 'doc-pending-2', name: 'indexing.pdf' },
    ]);
  });
});

