import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SECRET_SET_MARK } from '../../src/lib/utils/stored-secrets';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';

const S = {
  webhookSecret: 'whsec-infra-201',
  token: 'tok-infra-202',
  apiKey: 'key-infra-203',
  headerAuth: 'hdr-infra-204',
  urlPass: 'urlpw-infra-205',
  urlQueryToken: 'qtok-infra-206',
  envSecret: 'env-infra-207',
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwInfraPem208',
};

const INFRA_SECRETS = Object.values(S);

const mocks = vi.hoisted(() => ({
  requestDesktopRaw: vi.fn(),
  loadAndResolveEnvironment: vi.fn(),
  redisHgetall: vi.fn(),
  logQuery: vi.fn(),
  drainRunComponentEvents: vi.fn(),
  getContextForConversation: vi.fn(),
  getTrailingSummary: vi.fn(),
  getExecutiveSummary: vi.fn(),
  checkConversationAccess: vi.fn(),
  dbCollection: vi.fn(),
  redisScan: vi.fn(),
  redisExists: vi.fn(),
}));

vi.mock('../../src/lib/tools/native/desktop-request', () => ({
  requestDesktop: vi.fn(),
  requestDesktopRaw: mocks.requestDesktopRaw,
}));

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', () => ({
  loadAndResolveEnvironment: mocks.loadAndResolveEnvironment,
}));

vi.mock('../../src/lib/tools/native/ssh-run-async', () => ({
  jobsHashKey: (id: string) => `ssh:jobs:${id}`,
  getRedisClient: async () => ({ hgetall: mocks.redisHgetall }),
}));

vi.mock('../../src/lib/run/run-publisher', () => ({
  drainRunComponentEvents: mocks.drainRunComponentEvents,
}));

vi.mock('../../src/lib/tools/native/_conversation-access', () => ({
  resolveCallerUserId: () => 'user_1',
  checkConversationAccess: mocks.checkConversationAccess,
}));

vi.mock('../../src/lib/memory/memory', () => ({
  MemoryManager: class {
    getContextForConversation = mocks.getContextForConversation;
    getTrailingSummary = mocks.getTrailingSummary;
    getExecutiveSummary = mocks.getExecutiveSummary;
  },
}));

vi.mock('mongoose', () => ({
  default: {
    connection: {
      readyState: 1,
      db: { collection: (...args: unknown[]) => mocks.dbCollection(...args) },
    },
    Types: { ObjectId: { isValid: () => false } },
  },
  connection: {
    readyState: 1,
    db: { collection: (...args: unknown[]) => mocks.dbCollection(...args) },
  },
  Types: { ObjectId: { isValid: () => false } },
}));

vi.mock('ioredis', () => ({
  default: class {
    scan = mocks.redisScan;
    exists = mocks.redisExists;
    disconnect = vi.fn();
  },
}));

import { createRequire } from 'node:module';
import {
  desktopSettings,
  desktopPing,
  desktopList,
} from '../../src/lib/tools/native/desktop-computer';
import { BROWSER_TOOLS } from '../../src/lib/tools/native/browser-tools';
import { DEVICE_TOOLS } from '../../src/lib/tools/native/device-tools';
import sshJobsTool from '../../src/lib/tools/native/ssh-jobs';
import queryLogsTool, { __setLogReaderForTest } from '../../src/lib/tools/native/query-logs';
import getContextTool from '../../src/lib/tools/native/get-context';
import readComponentEventsTool from '../../src/lib/tools/native/read-component-events';

const nodeRequire = createRequire(import.meta.url);

function makeCtx(extra: Partial<NativeToolContext> = {}): NativeToolContext {
  return {
    runId: 'run_infra_1',
    nodeId: 'node_infra_1',
    state: {
      userId: 'user_1',
      conversationId: 'conv_infra_1',
    },
    ...extra,
  };
}

function assertClean(text: string, secrets: string[]): void {
  for (const s of secrets) {
    expect(text).not.toContain(s);
  }
  expect(text).toContain(SECRET_SET_MARK);
}

describe('Infrastructure-backed native tools — secret masking and write-back preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.WEBAPP_URL;
    mocks.loadAndResolveEnvironment.mockResolvedValue({
      env: { environmentId: 'env_1', installId: 'inst_1' },
    });
    mocks.redisScan.mockResolvedValue(['0', []]);
    mocks.redisExists.mockResolvedValue(1);
    mocks.checkConversationAccess.mockResolvedValue({ ok: true });
    __setLogReaderForTest({ query: mocks.logQuery });
    mocks.dbCollection.mockReturnValue({
      find: () => ({ sort: () => ({ toArray: async () => [] }) }),
      findOne: async () => null,
    });
  });

  it('desktop_settings masks secrets on get/set and preserves secrets on set write-back', async () => {
    const serverSettings: Record<string, unknown> = {
      ttsSpeed: 1.0,
      apiKey: S.apiKey,
      webhookSecret: S.webhookSecret,
      proxyUrl: `https://svc:${S.urlPass}@proxy.example.test/v1?token=${S.urlQueryToken}`,
      headers: { Authorization: `Bearer ${S.headerAuth}`, Accept: 'application/json' },
      env: { RUNTIME_TOKEN: S.envSecret },
    };

    const setPatches: Array<Record<string, unknown>> = [];
    mocks.requestDesktopRaw.mockImplementation(async ({ payload }: { payload: { op: string; patch?: Record<string, unknown> } }) => {
      if (payload.op === 'get') {
        return { ok: true, settings: { ...serverSettings } };
      }
      if (payload.patch) {
        setPatches.push(payload.patch);
        Object.assign(serverSettings, payload.patch);
      }
      return { ok: true, settings: { ...serverSettings } };
    });

    // 1. op:'get' masks all secrets
    const getRes = await desktopSettings.handler(
      { environmentId: 'env_1', op: 'get' },
      makeCtx(),
    );
    expect(getRes.isError).toBeFalsy();
    assertClean(getRes.content[0].text, [
      S.apiKey,
      S.webhookSecret,
      S.urlPass,
      S.urlQueryToken,
      S.headerAuth,
      S.envSecret,
    ]);

    // 2. op:'set' with ONLY top-level exact '[set]' keys skips sending patch to desktop
    const noopRes = await desktopSettings.handler(
      {
        environmentId: 'env_1',
        op: 'set',
        patch: { apiKey: SECRET_SET_MARK, webhookSecret: SECRET_SET_MARK },
      },
      makeCtx(),
    );
    expect(noopRes.isError).toBeFalsy();
    expect(setPatches).toHaveLength(0);

    // 3. op:'set' with mixed top-level exact '[set]', nested/URL '[set]', and real edit
    const setRes = await desktopSettings.handler(
      {
        environmentId: 'env_1',
        op: 'set',
        patch: {
          ttsSpeed: 1.25,
          apiKey: SECRET_SET_MARK,
          proxyUrl: `https://${SECRET_SET_MARK}@proxy.example.test/v2?token=${SECRET_SET_MARK}`,
          headers: { Authorization: SECRET_SET_MARK, Accept: 'text/plain' },
          env: { RUNTIME_TOKEN: SECRET_SET_MARK },
        },
      },
      makeCtx(),
    );
    expect(setRes.isError).toBeFalsy();
    assertClean(setRes.content[0].text, [S.apiKey, S.urlPass, S.urlQueryToken, S.headerAuth, S.envSecret]);
    expect(setPatches).toHaveLength(1);
    expect('apiKey' in setPatches[0]).toBe(false);
    expect(setPatches[0].ttsSpeed).toBe(1.25);
    expect(setPatches[0].proxyUrl).toBe(
      `https://svc:${S.urlPass}@proxy.example.test/v2?token=${S.urlQueryToken}`,
    );
    expect(setPatches[0].headers).toEqual({
      Authorization: `Bearer ${S.headerAuth}`,
      Accept: 'text/plain',
    });
    expect(setPatches[0].env).toEqual({ RUNTIME_TOKEN: S.envSecret });
  });

  it('desktop_ping masks returned settings', async () => {
    mocks.requestDesktopRaw.mockResolvedValue({
      ok: true,
      settings: {
        token: S.token,
        apiKey: S.apiKey,
        env: { SECRET: S.envSecret },
        endpoint: `https://svc:${S.urlPass}@desktop.example.test/?token=${S.urlQueryToken}`,
      },
    });

    const res = await desktopPing.handler({ environmentId: 'env_1' }, makeCtx());
    expect(res.isError).toBeFalsy();
    assertClean(res.content[0].text, [S.token, S.apiKey, S.envSecret, S.urlPass, S.urlQueryToken]);
  });

  it('desktop_list, browser_list, and device_list mask secrets in environment listings', async () => {
    const secretName = `Host https://svc:${S.urlPass}@host.example.test/?token=${S.urlQueryToken}`;

    const dRes = await desktopList.handler(
      {},
      makeCtx({
        listComputers: async () => [
          {
            environmentId: 'env_d1',
            name: secretName,
            kind: 'desktop-agent',
            installId: 'inst_1',
            machineId: 'm1',
            online: true,
            lastSeenAt: null,
            capabilities: [],
          },
        ],
      }),
    );
    expect(dRes.isError).toBeFalsy();
    assertClean(dRes.content[0].text, [S.urlPass, S.urlQueryToken]);

    mocks.dbCollection.mockReturnValue({
      find: () => ({
        sort: () => ({
          toArray: async () => [
            { environmentId: 'env_b1', name: secretName, installId: 'inst_b', capabilities: [] },
          ],
        }),
      }),
    });

    // browser_list uses CJS require('mongoose')
    const cjsMongoose = nodeRequire('mongoose');
    const prevDb = cjsMongoose.connection.db;
    cjsMongoose.connection.db = { collection: (...args: unknown[]) => mocks.dbCollection(...args) };
    try {
      const bRes = await BROWSER_TOOLS.browser_list.handler({}, makeCtx());
      expect(bRes.isError).toBeFalsy();
      assertClean(bRes.content[0].text, [S.urlPass, S.urlQueryToken]);
    } finally {
      cjsMongoose.connection.db = prevDb;
    }

    const devRes = await DEVICE_TOOLS.device_list.handler({}, makeCtx());
    expect(devRes.isError).toBeFalsy();
    assertClean(devRes.content[0].text, [S.urlPass, S.urlQueryToken]);
  });

  it('ssh_jobs masks credentials in stored Redis job commands', async () => {
    mocks.redisHgetall.mockResolvedValue({
      job_1: JSON.stringify({
        jobId: 'job_1',
        command: `curl -H "Authorization: Bearer ${S.headerAuth}" https://svc:${S.urlPass}@api.example.test/deploy?token=${S.urlQueryToken} && export api_key=${S.apiKey}`,
        startedAt: '2026-06-01T00:00:00Z',
        status: 'running',
        pid: 4242,
      }),
    });

    const res = await sshJobsTool.handler({ environmentId: 'env_1' }, makeCtx());
    expect(res.isError).toBeFalsy();
    assertClean(res.content[0].text, [S.headerAuth, S.urlPass, S.urlQueryToken, S.apiKey]);
  });

  it('query_logs masks structured and string secrets from log entries', async () => {
    mocks.logQuery.mockResolvedValue([
      {
        level: 'info',
        category: 'tool',
        message: `Webhook failed for https://svc:${S.urlPass}@api.example.test/?token=${S.urlQueryToken} with Authorization: Bearer ${S.headerAuth}`,
        metadata: {
          webhookSecret: S.webhookSecret,
          headers: { 'X-Api-Key': S.apiKey },
          env: { SECRET_KEY: S.envSecret },
          privateKey: `-----BEGIN PRIVATE KEY-----\n${S.pemBody}\n-----END PRIVATE KEY-----`,
        },
      },
    ]);

    const res = await queryLogsTool.handler({ runId: 'run_infra_1' }, makeCtx());
    expect(res.isError).toBeFalsy();
    assertClean(res.content[0].text, [
      S.urlPass,
      S.urlQueryToken,
      S.headerAuth,
      S.webhookSecret,
      S.apiKey,
      S.envSecret,
      S.pemBody,
    ]);
  });

  it('get_context_history masks secrets across raw, formatted, and llm formats', async () => {
    const richMsg = [
      `Authorization: Bearer ${S.headerAuth}`,
      `https://svc:${S.urlPass}@api.example.test/hook?token=${S.urlQueryToken}`,
      `secret=${S.webhookSecret}`,
      `-----BEGIN PRIVATE KEY-----\n${S.pemBody}\n-----END PRIVATE KEY-----`,
    ].join('\n');

    mocks.getContextForConversation.mockResolvedValue([
      { role: 'user', content: richMsg, timestamp: Date.now(), metadata: { apiKey: S.apiKey } },
    ]);
    mocks.getTrailingSummary.mockResolvedValue(`Summary token=${S.token}`);
    mocks.getExecutiveSummary.mockResolvedValue(`Exec api_key=${S.apiKey}`);

    for (const format of ['raw', 'formatted', 'llm'] as const) {
      const res = await getContextTool.handler(
        { conversationId: 'conv_infra_1', format, includeSummary: true, summaryType: 'both' },
        makeCtx(),
      );
      expect(res.isError).toBeFalsy();
      assertClean(res.content[0].text, [
        S.headerAuth,
        S.urlPass,
        S.urlQueryToken,
        S.webhookSecret,
        S.pemBody,
        S.token,
      ]);
    }
  });

  it('read_component_events (Redis fallback path) masks secrets in event payloads', async () => {
    mocks.drainRunComponentEvents.mockResolvedValue([
      {
        componentId: 'form_1',
        payload: {
          webhookSecret: S.webhookSecret,
          token: S.token,
          apiKey: S.apiKey,
          headers: { Authorization: `Bearer ${S.headerAuth}` },
          callbackUrl: `https://svc:${S.urlPass}@hooks.example.test/in?token=${S.urlQueryToken}`,
          env: { SECRET: S.envSecret },
          privateKey: `-----BEGIN PRIVATE KEY-----\n${S.pemBody}\n-----END PRIVATE KEY-----`,
        },
      },
    ]);

    const res = await readComponentEventsTool.handler(
      { runId: 'run_infra_1', peek: true },
      makeCtx({ publisher: { redis: {} } as unknown as NativeToolContext['publisher'] }),
    );
    expect(res.isError).toBeFalsy();
    assertClean(res.content[0].text, INFRA_SECRETS);
  });
});
