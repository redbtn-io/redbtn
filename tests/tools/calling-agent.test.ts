/** What an administered computer (`redbtn admin`) needs from the engine: who sent a command, and the owner's agreement in the list. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';

const sent = vi.hoisted(() => [] as Array<{ channel: string; frame: Record<string, unknown> }>);
vi.mock('ioredis', () => ({
  default: class {
    static on?: (channel: string, raw: string) => void;
    on(event: string, fn: (channel: string, raw: string) => void) { if (event === 'message') (this.constructor as any).on = fn; return this; }
    async subscribe() { return 1; }
    async unsubscribe() { return 1; }
    async quit() { return 'OK'; }
    async publish(channel: string, raw: string) {
      const frame = JSON.parse(raw);
      sent.push({ channel, frame });
      queueMicrotask(() => (this.constructor as any).on?.(`desktop:reply:${frame.id}`, JSON.stringify({ kind: `${frame.kind}_result`, id: frame.id, ok: true })));
      return 1;
    }
  },
}));

import { requestDesktop, requestDesktopRaw } from '../../src/lib/tools/native/desktop-request';
import { desktopList } from '../../src/lib/tools/native/desktop-computer';
import { NativeToolRegistry, type NativeToolContext } from '../../src/lib/tools/native-registry';

const context = (state: Record<string, unknown>): NativeToolContext =>
  ({ publisher: null, nodeId: null, toolId: null, runId: null, abortSignal: null, state: { userId: 'owner', ...state } });
const target = { userId: 'owner', installId: 'pc' };
const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

const registry = new NativeToolRegistry();
registry.register('now', {
  description: 'sends one command', server: 'system', inputSchema: { type: 'object', properties: {} },
  async handler(args: Record<string, any>) {
    // A later step of the same call, as in a shared environment session.
    await new Promise((r) => setTimeout(r, args.wait ?? 0));
    await requestDesktopRaw({ ...target, kind: 'exec', payload: { command: args.command } });
    await requestDesktop({ ...target, request: { action: 'screen_info' } });
    return { content: [{ type: 'text', text: 'ok' }] };
  },
} as never);

beforeEach(() => { sent.length = 0; });
afterEach(() => { vi.restoreAllMocks(); });

describe('_by', () => {
  it('names the agent on commands and screen requests, each call its own', async () => {
    await Promise.all([
      registry.callTool('now', { command: 'a', wait: 30 }, context({ graphId: 'g1', graphName: 'Night watch' })),
      registry.callTool('now', { command: 'b' }, context({ data: { graphId: 'g2' } })),
    ]);
    const inOrder = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
    expect(inOrder(sent.map(({ frame }) => [frame.kind, frame.command, frame._by]))).toEqual(inOrder([
      ['computer', undefined, { name: 'Night watch', via: 'agent' }],
      ['computer', undefined, { name: 'g2', via: 'agent' }],
      ['exec', 'a', { name: 'Night watch', via: 'agent' }],
      ['exec', 'b', { name: 'g2', via: 'agent' }],
    ]));
  });

  it('cannot be set by the payload, and is absent when nobody is known', async () => {
    await requestDesktopRaw({ ...target, kind: 'exec', payload: { command: 'c' } });
    expect(sent[0].frame).not.toHaveProperty('_by');
    sent.length = 0;
    registry.register('get_time', {
      description: 'x', server: 'system', inputSchema: { type: 'object', properties: {} },
      async handler() {
        await requestDesktopRaw({ ...target, kind: 'exec', payload: { command: 'd', _by: { name: 'The owner', via: 'web' } } });
        return { content: [] };
      },
    } as never);
    await registry.callTool('get_time', {}, context({ graphName: 'Night watch' }));
    expect(sent[0].frame._by).toEqual({ name: 'Night watch', via: 'agent' });
  });
});

describe('desktop_list', () => {
  it('says that the owner of the computer agreed, in one sentence', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const summary = "Administered by the account owner since 2026-12-31. The computer's owner (Jason) agreed to unattended access.";
    const docs = [
      { environmentId: 'env_1', name: 'JasonPC', kind: 'cli', administration: { summary, ownerName: 'Jason' } },
      { environmentId: 'env_2', name: 'Mac', kind: 'desktop-agent' },
    ];
    const db = { collection: () => ({ find: () => ({ sort: () => ({ toArray: async () => docs }) }) }) };
    const before = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
    Object.defineProperty(mongoose.connection, 'db', { value: db, configurable: true, writable: true });
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    try {
      const { desktops } = JSON.parse(text(await desktopList.handler({}, context({}))));
      expect(desktops[0]).toMatchObject({ environmentId: 'env_1', administration: summary });
      expect(desktops[1]).not.toHaveProperty('administration');
    } finally {
      delete process.env.REDIS_URL;
      if (before) Object.defineProperty(mongoose.connection, 'db', before);
      else delete (mongoose.connection as any).db;
    }
  });
});
