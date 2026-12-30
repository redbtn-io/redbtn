/**
 * save_file_to_library:
 *   - platform-pinned environmentId (model never chooses it)
 *   - path escapes, prefix tricks, symlinks outside workspace, dirs, FIFOs, dangling symlinks
 *   - 25 MB default size limit checked BEFORE reading
 *   - chunked SFTP read for files larger than a single relay frame
 *   - filename/title + MIME detection (shared with repo map, fallback octet-stream)
 *   - shared upload path & upload error handling (HTTP error, network error)
 *   - dual capability gate (exec:execute on pinned env AND knowledge:write on libraryId)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const h = vi.hoisted(() => ({
  loadAndResolveEnvironment: vi.fn(),
  acquire: vi.fn(),
}));

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async (orig) => {
  const m: any = await orig();
  return { ...m, loadAndResolveEnvironment: h.loadAndResolveEnvironment };
});

vi.mock('../../src/lib/environments/EnvironmentManager', async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    environmentManager: {
      ...m.environmentManager,
      acquire: h.acquire,
    },
  };
});

import saveFileToLibrary from '../../src/lib/tools/native/save-file-to-library';
import {
  DEFAULT_MAX_SAVE_FILE_BYTES,
  SFTP_READ_CHUNK_BYTES,
  listSavedLibraryFiles,
} from '../../src/lib/tools/native/library-upload';
import { NativeToolRegistry } from '../../src/lib/tools/native-registry';
import { enforceToolCapability } from '../../src/lib/permissions/enforce';
import { DATA_TOOL_RULES } from '../../src/lib/permissions/tool-map';
import { CapabilityDeniedError, type CapabilityProfile } from '../../src/lib/permissions/types';
import { isGuardedExecTool, AUDIT_EXEMPT_TOOLS, __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { addDerivedGrant } from '../../src/lib/permissions/workspace-grants';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const parse = (r: Any) => JSON.parse(r.content[0].text);

function makeCtx(overrides: Partial<Any> = {}): Any {
  return {
    publisher: { user: 'user_1', authToken: 'tok_1' },
    runId: 'run_save_file_1',
    nodeId: 'node_1',
    toolId: 'tool_1',
    abortSignal: null,
    state: {
      runId: 'run_save_file_1',
      userId: 'user_1',
      authToken: 'tok_1',
      data: {
        environmentId: 'env_pinned',
        workingDir: '/workspace',
        ws: { workspaceId: 'ws_1', environmentId: 'env_pinned', checkoutId: 'chk_1' },
      },
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<Any> = {}) {
  return {
    environmentId: 'env_pinned',
    exec: vi.fn(async () => ({
      stdout: '/workspace\0/workspace/out/report.csv\0file',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
      truncated: false,
    })),
    sftpStat: vi.fn(async () => ({
      size: 11,
      mode: 0o100644,
      modifiedAt: new Date(),
      isDirectory: false,
      isFile: true,
      isSymbolicLink: false,
    })),
    sftpRead: vi.fn(async () => Buffer.from('a,b\n1,2\n3,4')),
    ...overrides,
  };
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  process.env.WEBAPP_URL = 'http://test-webapp.example';
  delete process.env.SAVE_FILE_TO_LIBRARY_MAX_BYTES;
  h.loadAndResolveEnvironment.mockReset();
  h.acquire.mockReset();
  h.loadAndResolveEnvironment.mockResolvedValue({
    env: { environmentId: 'env_pinned', workingDir: '/workspace' },
    sshKey: 'key',
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.SAVE_FILE_TO_LIBRARY_MAX_BYTES;
  runControlRegistry.unregister('run_save_file_1');
  runControlRegistry.unregister('run_save_file_gate');
  vi.restoreAllMocks();
});

describe('save_file_to_library — schema, registration & constants', () => {
  it('registers in NativeToolRegistry, omits environmentId from schema, and defaults limit to 25 MB', () => {
    const registrySrc = readFileSync(resolve(__dirname, '../../src/lib/tools/native-registry.ts'), 'utf8');
    expect(registrySrc).toContain("'save_file_to_library'");
    expect(saveFileToLibrary.inputSchema.required).toEqual(['path', 'libraryId']);
    expect(saveFileToLibrary.inputSchema.properties.environmentId).toBeUndefined();
    expect(DEFAULT_MAX_SAVE_FILE_BYTES).toBe(25 * 1024 * 1024);
  });

  it('maps exec:execute + knowledge:write in DATA_TOOL_RULES and is NOT audit-exempt', () => {
    const rule = DATA_TOOL_RULES.save_file_to_library;
    expect(rule?.resource).toBe('exec');
    expect(rule?.action).toBe('execute');
    expect(rule?.extraChecks).toHaveLength(1);
    expect(rule?.extraChecks?.[0].resource).toBe('knowledge');
    expect(rule?.extraChecks?.[0].action).toBe('write');
    expect(isGuardedExecTool('save_file_to_library')).toBe(true);
    expect(AUDIT_EXEMPT_TOOLS.has('save_file_to_library')).toBe(false);
  });
});

describe('save_file_to_library — happy path, MIME, title & chunked reads', () => {
  it('reads from the pinned env, detects MIME, uploads without waiting, and returns documentId/name/size', async () => {
    const session = makeSession();
    h.acquire.mockResolvedValue(session);

    let capturedUrl = '';
    let capturedForm: FormData | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedForm = init?.body as FormData;
      return new Response(
        JSON.stringify({
          success: true,
          document: { documentId: 'doc_csv_1', processingStatus: 'pending', jobId: 'job_1' },
        }),
        { status: 202 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    runControlRegistry.register('run_save_file_1', 'w');

    // Model attempts to override environmentId — must be ignored in favour of pinned env.
    const res = await saveFileToLibrary.handler(
      { path: 'out/report.csv', libraryId: 'lib_42', environmentId: 'env_attacker' },
      makeCtx(),
    );

    expect(res.isError).toBeFalsy();
    expect(h.loadAndResolveEnvironment).toHaveBeenCalledWith('env_pinned', 'user_1');
    expect(fetchMock).toHaveBeenCalledTimes(1); // wait:false => no status polling
    expect(capturedUrl).toBe('http://test-webapp.example/api/v1/libraries/lib_42/upload');
    const file = capturedForm!.get('file') as File;
    expect(file.name).toBe('report.csv');
    expect(file.type).toBe('text/csv');

    expect(parse(res)).toMatchObject({
      documentId: 'doc_csv_1',
      name: 'report.csv',
      size: 11,
      mimeType: 'text/csv',
      libraryId: 'lib_42',
    });
    expect(listSavedLibraryFiles('run_save_file_1')).toEqual([
      { documentId: 'doc_csv_1', name: 'report.csv', size: 11, mimeType: 'text/csv', libraryId: 'lib_42' },
    ]);
  });

  it('uses title when provided, falls back to path extension for MIME, and octet-stream for unknown extensions', async () => {
    const uploadedFiles: Array<{ name: string; type: string }> = [];
    globalThis.fetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      const f = (init?.body as FormData).get('file') as File;
      uploadedFiles.push({ name: f.name, type: f.type });
      return new Response(JSON.stringify({ document: { documentId: 'doc_x' } }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;

    // 1. Title without extension inherits MIME from path extension (.pdf).
    const s1 = makeSession({
      exec: vi.fn(async () => ({ stdout: '/workspace\0/workspace/brief.pdf\0file', stderr: '', exitCode: 0, durationMs: 1, truncated: false })),
    });
    h.acquire.mockResolvedValueOnce(s1);
    const r1 = await saveFileToLibrary.handler({ path: 'brief.pdf', libraryId: 'lib_1', title: 'Executive Brief' }, makeCtx());
    expect(r1.isError).toBeFalsy();
    expect(parse(r1)).toMatchObject({ name: 'Executive Brief', mimeType: 'application/pdf' });

    // 2. Unknown extension falls back to application/octet-stream.
    const s2 = makeSession({
      exec: vi.fn(async () => ({ stdout: '/workspace\0/workspace/blob.custombin\0file', stderr: '', exitCode: 0, durationMs: 1, truncated: false })),
    });
    h.acquire.mockResolvedValueOnce(s2);
    const r2 = await saveFileToLibrary.handler({ path: 'blob.custombin', libraryId: 'lib_1' }, makeCtx());
    expect(r2.isError).toBeFalsy();
    expect(parse(r2)).toMatchObject({ name: 'blob.custombin', mimeType: 'application/octet-stream' });

    expect(uploadedFiles).toEqual([
      { name: 'Executive Brief', type: 'application/pdf' },
      { name: 'blob.custombin', type: 'application/octet-stream' },
    ]);
  });

  it('chunks sftpRead when file size exceeds SFTP_READ_CHUNK_BYTES', async () => {
    const total = SFTP_READ_CHUNK_BYTES + 1024;
    const part1 = Buffer.alloc(SFTP_READ_CHUNK_BYTES, 0x41);
    const part2 = Buffer.alloc(1024, 0x42);
    const session = makeSession({
      exec: vi.fn(async () => ({ stdout: '/workspace\0/workspace/big.bin\0file', stderr: '', exitCode: 0, durationMs: 1, truncated: false })),
      sftpStat: vi.fn(async () => ({
        size: total,
        mode: 0o100644,
        modifiedAt: new Date(),
        isDirectory: false,
        isFile: true,
        isSymbolicLink: false,
      })),
      sftpRead: vi.fn(async (_p: string, opts?: { offset?: number; length?: number }) => {
        if (opts?.offset === 0) return part1;
        return part2;
      }),
    });
    h.acquire.mockResolvedValue(session);

    let uploadedSize = 0;
    globalThis.fetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      const f = (init?.body as FormData).get('file') as File;
      uploadedSize = f.size;
      return new Response(JSON.stringify({ document: { documentId: 'doc_big' } }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;

    const res = await saveFileToLibrary.handler({ path: 'big.bin', libraryId: 'lib_1' }, makeCtx());
    expect(res.isError).toBeFalsy();
    expect(session.sftpRead).toHaveBeenCalledTimes(2);
    expect(session.sftpRead).toHaveBeenNthCalledWith(1, '/workspace/big.bin', { offset: 0, length: SFTP_READ_CHUNK_BYTES });
    expect(session.sftpRead).toHaveBeenNthCalledWith(2, '/workspace/big.bin', { offset: SFTP_READ_CHUNK_BYTES, length: 1024 });
    expect(uploadedSize).toBe(total);
    expect(parse(res).size).toBe(total);
  });
});

describe('save_file_to_library — path escapes, symlinks & non-regular files', () => {
  it('refuses lexical path escapes and prefix tricks before calling remote exec or sftpRead', async () => {
    const session = makeSession();
    h.acquire.mockResolvedValue(session);

    for (const badPath of ['../etc/passwd', 'a/../../etc/passwd', '/etc/passwd', '/workspace-evil/secret.txt', '/workspace', '.']) {
      const ctx = makeCtx();
      ctx.state.data.workingDir = '/';
      ctx.state.parameters = { workingDir: '/' };
      const r = await saveFileToLibrary.handler({ path: badPath, libraryId: 'lib_1' }, ctx);
      expect(r.isError, badPath).toBe(true);
      expect(parse(r).code, badPath).toBe('PATH_OUTSIDE_WORKSPACE');
    }
    expect(session.exec).not.toHaveBeenCalled();
    expect(session.sftpStat).not.toHaveBeenCalled();
    expect(session.sftpRead).not.toHaveBeenCalled();
  });

  it('refuses symlinks that resolve outside the workspace (and prefix-matched sibling dirs)', async () => {
    for (const target of ['/etc/passwd', '/workspace-other/secret.txt', '/workspace']) {
      const session = makeSession({
        exec: vi.fn(async () => ({
          stdout: `/workspace\0${target}\0file`,
          stderr: '',
          exitCode: 0,
          durationMs: 1,
          truncated: false,
        })),
      });
      h.acquire.mockResolvedValueOnce(session);

      const r = await saveFileToLibrary.handler({ path: 'escape-link', libraryId: 'lib_1' }, makeCtx());
      expect(r.isError, target).toBe(true);
      expect(parse(r).code, target).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(parse(r).error).toMatch(/outside the workspace/i);
      expect(session.sftpStat).not.toHaveBeenCalled();
      expect(session.sftpRead).not.toHaveBeenCalled();
    }
  });

  it('allows symlinks resolving to a regular file inside the workspace', async () => {
    const session = makeSession({
      exec: vi.fn(async () => ({
        stdout: '/workspace\0/workspace/nested/real.txt\0file',
        stderr: '',
        exitCode: 0,
        durationMs: 1,
        truncated: false,
      })),
    });
    h.acquire.mockResolvedValue(session);
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ document: { documentId: 'doc_sym' } }), { status: 201 }),
    ) as unknown as typeof globalThis.fetch;

    const r = await saveFileToLibrary.handler({ path: 'latest.txt', libraryId: 'lib_1' }, makeCtx());
    expect(r.isError).toBeFalsy();
    expect(session.sftpStat).toHaveBeenCalledWith('/workspace/nested/real.txt');
    expect(session.sftpRead).toHaveBeenCalledWith('/workspace/nested/real.txt');
    expect(parse(r)).toMatchObject({ documentId: 'doc_sym', name: 'latest.txt', mimeType: 'text/plain' });
  });

  it('refuses directories, special files (FIFO/device/socket), broken symlinks, and missing files', async () => {
    const cases: Array<{ label: string; execRes: Any; expectedCode: string }> = [
      { label: 'directory', execRes: { stdout: '/workspace\0/workspace/sub\0dir', stderr: '', exitCode: 0 }, expectedCode: 'NOT_REGULAR_FILE' },
      { label: 'fifo/other', execRes: { stdout: '/workspace\0/workspace/pipe\0other', stderr: '', exitCode: 0 }, expectedCode: 'NOT_REGULAR_FILE' },
      { label: 'broken symlink', execRes: { stdout: '', stderr: '', exitCode: 16 }, expectedCode: 'NOT_REGULAR_FILE' },
      { label: 'missing file', execRes: { stdout: '', stderr: '', exitCode: 12 }, expectedCode: 'NOT_FOUND' },
    ];
    for (const c of cases) {
      const session = makeSession({ exec: vi.fn(async () => ({ durationMs: 1, truncated: false, ...c.execRes })) });
      h.acquire.mockResolvedValueOnce(session);
      const r = await saveFileToLibrary.handler({ path: 'target', libraryId: 'lib_1' }, makeCtx());
      expect(r.isError, c.label).toBe(true);
      expect(parse(r).code, c.label).toBe(c.expectedCode);
      expect(session.sftpRead).not.toHaveBeenCalled();
    }
  });

  it('refuses NUL bytes in path and missing pinned environment', async () => {
    const rNul = await saveFileToLibrary.handler({ path: 'bad\0path', libraryId: 'lib_1' }, makeCtx());
    expect(rNul.isError).toBe(true);
    expect(parse(rNul).code).toBe('VALIDATION');

    const noEnvCtx = makeCtx({ state: { userId: 'user_1', data: {} } });
    const rNoEnv = await saveFileToLibrary.handler(
      { path: 'ok.txt', libraryId: 'lib_1', environmentId: 'env_attacker' },
      noEnvCtx,
    );
    expect(rNoEnv.isError).toBe(true);
    expect(parse(rNoEnv).code).toBe('NO_ENVIRONMENT');
    expect(h.loadAndResolveEnvironment).not.toHaveBeenCalled();
  });
});

describe('save_file_to_library — size limit & upload failures', () => {
  it('checks file size BEFORE reading and refuses files over 25 MB with a clear message', async () => {
    const session = makeSession({
      sftpStat: vi.fn(async () => ({
        size: DEFAULT_MAX_SAVE_FILE_BYTES + 1,
        mode: 0o100644,
        modifiedAt: new Date(),
        isDirectory: false,
        isFile: true,
        isSymbolicLink: false,
      })),
    });
    h.acquire.mockResolvedValue(session);

    const r = await saveFileToLibrary.handler({ path: 'out/report.csv', libraryId: 'lib_1' }, makeCtx());
    expect(r.isError).toBe(true);
    const body = parse(r);
    expect(body.code).toBe('TOO_LARGE');
    expect(body.error).toMatch(/25 MB/);
    expect(session.sftpRead).not.toHaveBeenCalled();
  });

  it('allows exact limit and refuses limit + 1 when SAVE_FILE_TO_LIBRARY_MAX_BYTES is set', async () => {
    process.env.SAVE_FILE_TO_LIBRARY_MAX_BYTES = '100';
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ document: { documentId: 'doc_100' } }), { status: 201 }),
    ) as unknown as typeof globalThis.fetch;

    const okSession = makeSession({
      sftpStat: vi.fn(async () => ({ size: 100, mode: 0o100644, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false })),
      sftpRead: vi.fn(async () => Buffer.alloc(100, 0x61)),
    });
    h.acquire.mockResolvedValueOnce(okSession);
    const ok = await saveFileToLibrary.handler({ path: 'out/report.csv', libraryId: 'lib_1' }, makeCtx());
    expect(ok.isError).toBeFalsy();
    expect(parse(ok).size).toBe(100);

    const bigSession = makeSession({
      sftpStat: vi.fn(async () => ({ size: 101, mode: 0o100644, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false })),
    });
    h.acquire.mockResolvedValueOnce(bigSession);
    const big = await saveFileToLibrary.handler({ path: 'out/report.csv', libraryId: 'lib_1' }, makeCtx());
    expect(big.isError).toBe(true);
    expect(parse(big).code).toBe('TOO_LARGE');
    expect(bigSession.sftpRead).not.toHaveBeenCalled();
  });

  it('surfaces HTTP and network upload failures cleanly', async () => {
    h.acquire.mockResolvedValue(makeSession());

    globalThis.fetch = vi.fn(async () =>
      new Response('quota exceeded', { status: 413, statusText: 'Payload Too Large' }),
    ) as unknown as typeof globalThis.fetch;
    const rHttp = await saveFileToLibrary.handler({ path: 'out/report.csv', libraryId: 'lib_1' }, makeCtx());
    expect(rHttp.isError).toBe(true);
    expect(parse(rHttp)).toMatchObject({ code: 'UPLOAD_FAILED', status: 413 });
    expect(parse(rHttp).error).toMatch(/413/);

    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;
    const rNet = await saveFileToLibrary.handler({ path: 'out/report.csv', libraryId: 'lib_1' }, makeCtx());
    expect(rNet.isError).toBe(true);
    expect(parse(rNet)).toMatchObject({ code: 'UPLOAD_FAILED' });
    expect(parse(rNet).error).toMatch(/ECONNREFUSED/);
  });
});

describe('save_file_to_library — dual capability & platform pin at dispatch', () => {
  const denied = (p: CapabilityProfile | null, args: Record<string, unknown>): CapabilityDeniedError | null => {
    try {
      enforceToolCapability(p, 'save_file_to_library', args);
      return null;
    } catch (e) {
      if (e instanceof CapabilityDeniedError) return e;
      throw e;
    }
  };

  it('requires BOTH exec:execute on the pinned env AND knowledge:write on libraryId', () => {
    const args = { path: 'a.txt', libraryId: 'lib_ok', environmentId: 'env_ok' };
    // Unprofiled -> fail-closed on exec
    expect(denied(null, args)?.resource).toBe('exec');

    // Only exec -> denied on knowledge:write
    const onlyExec: CapabilityProfile = {
      name: 'e',
      capabilities: [{ resource: 'exec', actions: ['execute'], selector: 'env_ok' }],
    };
    expect(denied(onlyExec, args)).toMatchObject({ resource: 'knowledge', action: 'write', address: 'lib_ok' });

    // Only knowledge -> denied on exec:execute
    const onlyKnow: CapabilityProfile = {
      name: 'k',
      capabilities: [{ resource: 'knowledge', actions: ['write'], selector: 'lib_ok' }],
    };
    expect(denied(onlyKnow, args)).toMatchObject({ resource: 'exec', action: 'execute', address: 'env_ok' });

    // Wrong library -> denied
    const wrongLib: CapabilityProfile = {
      name: 'wl',
      capabilities: [
        { resource: 'exec', actions: ['execute'], selector: 'env_ok' },
        { resource: 'knowledge', actions: ['write'], selector: 'lib_other' },
      ],
    };
    expect(denied(wrongLib, args)).toMatchObject({ resource: 'knowledge', action: 'write', address: 'lib_ok' });

    // Wrong environment -> denied
    const wrongEnv: CapabilityProfile = {
      name: 'we',
      capabilities: [
        { resource: 'exec', actions: ['execute'], selector: 'env_other' },
        { resource: 'knowledge', actions: ['write'], selector: 'lib_ok' },
      ],
    };
    expect(denied(wrongEnv, args)).toMatchObject({ resource: 'exec', action: 'execute', address: 'env_ok' });

    // Both granted -> allowed
    const both: CapabilityProfile = {
      name: 'both',
      capabilities: [
        { resource: 'exec', actions: ['execute'], selector: 'env_ok' },
        { resource: 'knowledge', actions: ['write'], selector: 'lib_ok' },
      ],
    };
    expect(denied(both, args)).toBeNull();
  });

  it('callTool overwrites model-chosen environmentId with the platform pin and enforces derived checkout grant', async () => {
    __setRedisForTest({
      get: async () => null,
      incr: async () => 1,
      expire: async () => 1,
    });
    const auditBodies: Any[] = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('/api/v1/permissions/exec-attempts')) {
        auditBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ document: { documentId: 'doc_gate' } }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;

    const reg = new NativeToolRegistry();
    const handlerSpy = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '{"ok":true}' }] }));
    reg.register('save_file_to_library', {
      description: 'test',
      inputSchema: saveFileToLibrary.inputSchema,
      handler: handlerSpy,
    });

    runControlRegistry.register('run_save_file_gate', 'w', {
      capabilityProfile: {
        name: 'ws-and-lib',
        capabilities: [
          { resource: 'workspace', actions: ['execute'], selector: 'ws_1' },
          { resource: 'knowledge', actions: ['write'], selector: 'lib_ok' },
        ],
      },
    });
    addDerivedGrant('run_save_file_gate', 'run', { resource: 'exec', actions: ['execute'], selector: 'env_ws' });

    const callCtx: Any = {
      publisher: { user: 'user_1', authToken: 'tok_1' },
      runId: 'run_save_file_gate',
      nodeId: 'n',
      toolId: 't',
      abortSignal: null,
      state: {
        runId: 'run_save_file_gate',
        userId: 'user_1',
        authToken: 'tok',
        data: { environmentId: 'env_ws', ws: { workspaceId: 'ws_1', environmentId: 'env_ws' } },
      },
    };

    // Allowed library with attacker-supplied environmentId -> overwritten to env_ws and allowed!
    const ok = await reg.callTool(
      'save_file_to_library',
      { path: 'a.txt', libraryId: 'lib_ok', environmentId: 'env_attacker' },
      callCtx,
    );
    expect(ok.isError).toBeFalsy();
    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(auditBodies[0]?.address).toBe('env_ws');

    // Denied library -> refused before handler runs!
    const badLib = await reg.callTool(
      'save_file_to_library',
      { path: 'a.txt', libraryId: 'lib_forbidden', environmentId: 'env_ws' },
      callCtx,
    );
    expect(badLib.isError).toBe(true);
    expect(handlerSpy).toHaveBeenCalledTimes(1);
  });
});
