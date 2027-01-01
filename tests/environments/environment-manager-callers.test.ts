/**
 * Pooled sessions belong to their caller: one per environment, user, SSH
 * credential and target. A worker is shared by many people.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { EnvironmentManager } from '../../src/lib/environments/EnvironmentManager';
import type { IEnvironmentSession } from '../../src/lib/environments/IEnvironmentSession';
import type { IEnvironment } from '../../src/lib/environments/types';
import { buildEnv, flushAsync, MockSshClient } from './_helpers';

let manager: EnvironmentManager;
afterEach(async () => { await manager?.closeAll(); });

function pool(setup?: (client: MockSshClient, n: number) => void) {
  const clients: MockSshClient[] = [];
  const configs: any[] = [];
  manager = new EnvironmentManager({
    clientFactory: (() => {
      const client = new MockSshClient();
      const connect = client.connect.bind(client);
      client.connect = (config: any) => { configs.push(config); return connect(config); };
      setup?.(client, clients.length);
      clients.push(client);
      return client;
    }) as any,
  });
  return { clients, configs };
}
const userOf = (session: IEnvironmentSession) => (session as unknown as { userId: string }).userId;

describe('sessions belong to their caller', () => {
  it('gives each user of a shared environment an own session', async () => {
    const { clients } = pool();
    const env = buildEnv({ isPublic: true });
    const a = await manager.acquire(env, 'key-a', 'alice');
    const b = await manager.acquire(env, 'key-b', 'bob');
    expect(b).not.toBe(a);
    expect([userOf(a), userOf(b)]).toEqual(['alice', 'bob']);
    await b.exec('whoami');
    expect(clients[0].execCalls).toHaveLength(0);
    expect(clients[1].execCalls).toHaveLength(1);
  });

  it('separates two users even when they hold the same key', async () => {
    const { clients } = pool();
    const env = buildEnv();
    expect(await manager.acquire(env, 'key', 'alice')).not.toBe(await manager.acquire(env, 'key', 'bob'));
    expect(clients).toHaveLength(2);
  });

  it('reuses the session of the same caller, key and target', async () => {
    const { clients } = pool();
    const first = await manager.acquire(buildEnv(), 'key', 'alice');
    expect(await manager.acquire(buildEnv(), 'key', 'alice')).toBe(first);
    expect(clients).toHaveLength(1);
  });

  it.each(['cli', 'desktop-agent', 'browser'] as const)('separates the users of a %s environment', async (kind) => {
    pool();
    const env = buildEnv({ kind, installId: 'install-1' });
    const a = await manager.acquire(env, '', 'alice');
    const b = await manager.acquire(env, '', 'bob');
    expect([userOf(a), userOf(b)]).toEqual(['alice', 'bob']);
  });

  it('opens a new session with the new key after a rotation', async () => {
    const { configs } = pool();
    const old = await manager.acquire(buildEnv(), 'old-key', 'alice');
    const next = await manager.acquire(buildEnv(), 'new-key', 'alice');
    expect(next).not.toBe(old);
    expect(configs.map((c) => c.privateKey.toString())).toEqual(['old-key', 'new-key']);
  });

  it.each<[string, Partial<IEnvironment>]>([
    ['host', { host: '10.0.0.2' }],
    ['port', { port: 2222 }],
    ['SSH user', { user: 'other' }],
    ['installId', { installId: 'install-2' }],
    ['kind', { kind: 'cli' }],
  ])('opens a new session when the %s changes', async (_name, change) => {
    pool();
    const old = await manager.acquire(buildEnv({ installId: 'install-1' }), 'key', 'alice');
    expect(await manager.acquire(buildEnv({ installId: 'install-1', ...change }), 'key', 'alice')).not.toBe(old);
  });

  it('shares one handshake per caller among concurrent acquires', async () => {
    const { clients } = pool();
    const env = buildEnv();
    const [a1, b1, a2, b2] = await Promise.all(
      ['alice', 'bob', 'alice', 'bob'].map((user) => manager.acquire(env, `key-${user}`, user)),
    );
    expect(a2).toBe(a1);
    expect(b2).toBe(b1);
    expect(b1).not.toBe(a1);
    expect(clients).toHaveLength(2);
  });

  it('keeps the failed handshake of one caller away from another', async () => {
    pool((client, n) => { if (n === 0) client.behaviour.onConnect = async () => { throw new Error('denied'); }; });
    const env = buildEnv();
    const [a, b] = await Promise.allSettled([manager.acquire(env, 'bad', 'alice'), manager.acquire(env, 'good', 'bob')]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('fulfilled');
    await expect(manager.acquire(env, 'good', 'alice')).resolves.toMatchObject({ state: 'open' });
    expect(manager.size()).toBe(2);
  });
});

describe('ids, status and forceClose stay by environment', () => {
  it('lists an environment once and answers with the latest caller', async () => {
    pool();
    const env = buildEnv();
    await manager.acquire(env, 'key-a', 'alice');
    await manager.acquire(env, 'key-b', 'bob');
    expect(manager.ids()).toEqual([env.environmentId]);
    expect(manager.status(env.environmentId)?.userId).toBe('bob');
    await manager.acquire(env, 'key-a', 'alice');
    expect(manager.status(env.environmentId)?.userId).toBe('alice');
  });

  it('closes the sessions of every caller of that environment only', async () => {
    pool();
    const a = await manager.acquire(buildEnv(), 'key-a', 'alice');
    const b = await manager.acquire(buildEnv(), 'key-b', 'bob');
    const other = await manager.acquire(buildEnv({ environmentId: 'env_other' }), 'key-a', 'alice');
    await manager.forceClose('env_test');
    expect([a.state, b.state, other.state]).toEqual(['closed', 'closed', 'open']);
    expect(manager.ids()).toEqual(['env_other']);
    expect(manager.status('env_test')).toBeNull();
  });

  it.each(['handshake', 'openCommand'])('rejects an acquire that is still in its %s and stays closed', async (phase) => {
    let release: (() => void) | undefined;
    const { clients } = pool((client, n) => {
      if (n > 0) return;
      if (phase === 'handshake') client.behaviour.onConnect = () => new Promise<void>((done) => { release = done; });
      else client.behaviour.onExec = (_command, channel) => { release = () => channel.finish(0); };
    });
    const env = buildEnv(phase === 'openCommand' ? { openCommand: 'prepare' } : {});
    const opened: string[] = [];
    manager.onLifecycle((event) => { if (event.to === 'open') opened.push(event.to); });
    const outcome = manager.acquire(env, 'key', 'alice').then(() => 'opened', () => 'rejected');
    await flushAsync();
    await manager.forceClose(env.environmentId);
    expect(await outcome).toBe('rejected');
    release?.();
    await flushAsync();
    expect(opened).toEqual([]);
    expect(clients[0].ended).toBe(true);
    expect(manager.size()).toBe(0);
  });

  it('opens afresh after a forceClose during an open', async () => {
    pool((client, n) => { if (n === 0) client.behaviour.onConnect = () => new Promise<void>(() => {}); });
    const env = buildEnv();
    void manager.acquire(env, 'key', 'alice').catch(() => {});
    await flushAsync();
    await manager.forceClose(env.environmentId);
    await expect(manager.acquire(env, 'key', 'alice')).resolves.toMatchObject({ state: 'open' });
  });

  it('does not reopen a session that is force-closed while it reconnects', async () => {
    let release!: () => void;
    const { clients } = pool((client, n) => {
      if (n === 1) client.behaviour.onConnect = () => new Promise<void>((done) => { release = done; });
    });
    const env = buildEnv({ reconnect: { maxAttempts: 3, backoffMs: 1, maxBackoffMs: 1 } });
    const session = await manager.acquire(env, 'key', 'alice');
    clients[0].simulateDrop();
    await new Promise((done) => setTimeout(done, 30));
    await manager.forceClose(env.environmentId);
    release();
    await flushAsync();
    expect(session.state).toBe('closed');
    expect(clients[1].ended).toBe(true);
  });
});
