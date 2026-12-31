/**
 * A lane must not notice a restart of the hub.
 *
 * The runner drops off the hub, is back within seconds, and the command it was
 * running went on. These tests replace the hub under a `DesktopAgentSession`
 * (the real session, the real relay, the real presence probe) and look at three
 * things: the result is the one the command would have had without the restart,
 * the command ran exactly once, and when the result really is lost the error
 * says that the command may have run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RedisClient, RedisStandIn, HubStandIn, ConnectorStandIn, type ScriptedCommand } from './_relay-world';

const world = vi.hoisted(() => ({ redis: null as any, options: [] as any[] }));
vi.mock('ioredis', () => {
  const Client = function (_url: string, options: unknown) {
    world.options.push(options);
    return new RedisClient(world.redis);
  };
  return { default: Client };
});
// The probe loads ioredis with `require`, which the mock above does not reach.
vi.mock('../../src/lib/environments/desktop-presence', async (original) => {
  const real = await original<typeof import('../../src/lib/environments/desktop-presence')>();
  return {
    ...real,
    probeDesktopPresence: (args: Parameters<typeof real.probeDesktopPresence>[0]) =>
      real.probeDesktopPresence(args, () => new RedisClient(world.redis)),
  };
});

import { COMMAND_LOST, DesktopAgentSession, ENV_OFFLINE } from '../../src/lib/environments/DesktopAgentSession';
import { PRESENCE_GAP_MS } from '../../src/lib/environments/desktop-presence';
import { buildEnv } from './_helpers';

const ADDRESS = { userId: 'user_1', installId: 'cli-abc' };
const MIN = 60_000;
const FIVE_MINUTES: ScriptedCommand = { ms: 5 * MIN, parts: Array.from({ length: 30 }, (_, i) => `line ${i}\n`) };

let redis: RedisStandIn;
let hub: HubStandIn;
let connector: ConnectorStandIn;
let hubKnows: boolean;

function start(
  commands: Record<string, ScriptedCommand>,
  knows: { hub?: boolean; connector?: boolean } = {},
): DesktopAgentSession {
  hubKnows = knows.hub ?? true;
  connector = new ConnectorStandIn(commands, { resultAck: knows.connector ?? true });
  startHub();
  connector.connect();
  const env = buildEnv({ environmentId: 'env_runner', kind: 'cli', ...ADDRESS, lastSeenAt: new Date() });
  return new DesktopAgentSession(env, ADDRESS.userId, ADDRESS.installId, 10 * MIN);
}
function startHub(): void {
  hub = new HubStandIn(redis, ADDRESS, { resultAck: hubKnows });
  connector.hubUp = hub;
}
/** Replace the hub: the old process goes now, the new one is up `downMs` later. */
function replaceHub(downMs: number, opts = { forgets: true }): void {
  connector.hubUp = null;
  hub.stop(opts);
  setTimeout(startHub, downMs);
}
/** Run `op` and keep how it ended, so that a rejection never goes unhandled while time passes. */
function watch<T>(op: Promise<T>): { value?: T; error?: any; at?: number } {
  const seen: { value?: T; error?: any; at?: number } = {};
  op.then((v) => { seen.value = v; seen.at = Date.now(); }, (e) => { seen.error = e; seen.at = Date.now(); });
  return seen;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  redis = world.redis = new RedisStandIn();
});
afterEach(() => { vi.useRealTimers(); });

describe('a command that runs across a restart of the hub', () => {
  const combinations = [
    { hub: true, connector: true },
    { hub: true, connector: false },
    { hub: false, connector: true },
    { hub: false, connector: false },
  ];
  for (const knows of combinations) {
    const name = `${knows.connector ? 'new' : 'old'} connector, ${knows.hub ? 'new' : 'old'} hub`;

    it(`${name}: five minutes, hub replaced three times, same result, run once`, async () => {
      const session = start({ build: FIVE_MINUTES }, knows);
      const undisturbed = watch(session.exec('build'));
      await pass(5 * MIN + 1_000);

      const parts: string[] = [];
      const disturbed = watch(session.exec('build', { onChunk: (c) => parts.push(c.chunk) }));
      // An older pair survives only a hub that is killed; see the clean stop below.
      const forgets = knows.hub && knows.connector;
      for (let i = 0; i < 3; i++) {
        await pass(MIN);
        replaceHub(15_000, { forgets });
      }
      await pass(5 * MIN);

      expect(disturbed.error).toBeUndefined();
      expect(disturbed.value).toEqual(undisturbed.value);
      expect(connector.runs).toEqual(['build', 'build']);
      expect(new Set(parts).size).toBe(parts.length);
      // Only a pair that both keep the parts loses none of them.
      if (knows.hub && knows.connector) {
        expect(parts.join('')).toBe(disturbed.value!.stdout);
        // Check what a legacy engine would see, before engine-side filtering.
        const id = redis.sent('exec')[1].id;
        const stream = redis.published.filter(p => p.channel === `desktop:stream:${id}`);
        expect(stream.map(p => p.frame.chunk)).toEqual(FIVE_MINUTES.parts);
      }
    });
  }

  it('that waited for the hub says when it really went out', async () => {
    const session = start({ build: { ms: 1_000 } });
    replaceHub(15_000);
    const from = Date.now();
    const sent: number[] = [];
    const op = watch(session.exec('build', { onSent: () => sent.push(Date.now() - from) }));
    await pass(MIN);
    expect(op.value?.exitCode).toBe(0);
    expect(sent.at(-1)).toBeGreaterThanOrEqual(15_000);
    expect(op.at! - from - sent.at(-1)!).toBeLessThan(2_000);
  });

  it('that ends while the hub is away delivers its result after the runner is back', async () => {
    const session = start({ test: { ms: 60_000, parts: ['ok'], exitCode: 3 } });
    const seen = watch(session.exec('test'));
    await pass(50_000);
    replaceHub(40_000);
    await pass(80_000);
    expect(seen.value).toMatchObject({ stdout: 'ok', exitCode: 3 });
    expect(connector.runs).toEqual(['test']);
  });

  for (const downMs of [65_000, 88_000]) {
    it(`outlasts the last attempt of a runner whose hub was away for ${downMs / 1000} s`, async () => {
      const session = start({ test: { ms: 100_000, parts: ['ok'] } });
      const seen = watch(session.exec('test'));
      await pass(39_900); // just before a look, the worst moment
      replaceHub(downMs); // the runner is back after 91 s
      await pass(100_000);
      expect(seen.value?.stdout).toBe('ok');
      expect(connector.runs).toEqual(['test']);
    });
  }

  it('is not given up at its own time limit while the hub is away', async () => {
    const session = start({ test: { ms: 60_000, parts: ['ok'] } });
    // The engine would stop listening after 60 + 30 s; the runner is back after ~103 s.
    const seen = watch(session.exec('test', { timeout: 60_000 }));
    await pass(40_000);
    replaceHub(60_000);
    await pass(90_000);
    expect(seen.value).toMatchObject({ stdout: 'ok', exitCode: 0 });
  });

  it('keeps listening past the relay deadline when a killed hub leaves a stale key', async () => {
    const session = start({ test: { ms: 15_000, parts: ['ok'] } });
    const seen = watch(session.exec('test', { timeout: 15_000 }));
    await pass(5_000);
    replaceHub(45_000, { forgets: false });
    await pass(70_000);
    expect(seen.value?.stdout).toBe('ok');
    expect(connector.runs).toEqual(['test']);
  });

  it('checks presence at the deadline even if the next scheduled poll is later', async () => {
    // A short sftp request can reach its deadline before the first poll.
    start({});
    const env = buildEnv({ kind: 'cli', ...ADDRESS });
    const session = new DesktopAgentSession(env, ADDRESS.userId, ADDRESS.installId, 5_000);
    const seen = watch(session.sftpRead('/file'));
    await pass(1_000);
    const id = redis.sent('sftp_read')[0].id;
    replaceHub(10_000);
    await pass(17_000);
    expect(seen.at).toBeUndefined();
    await pass(30_000);
    expect(redis.sent('exec_status')).toHaveLength(0);
    hub.receive({ kind: 'sftp_read_result', id, ok: true, result: { contentB64: 'b2s=' } });
    await pass(1);
    expect(seen.value?.toString()).toBe('ok');
    expect(redis.sent('sftp_read')).toHaveLength(1);
  });

  it('gets a cancel that was sent into the gap', async () => {
    const session = start({ build: FIVE_MINUTES });
    const stop = new AbortController();
    const seen = watch(session.exec('build', { abortSignal: stop.signal }));
    await pass(MIN);
    replaceHub(20_000);
    stop.abort();
    await pass(50_000);
    expect(connector.cancelled).toHaveLength(1);
    expect(seen.error).toMatchObject({ code: 'command_cancelled' });
  });

  it('gets a cancel that was sent into a gap too short for any look to see it', async () => {
    const session = start({ build: FIVE_MINUTES });
    const stop = new AbortController();
    const seen = watch(session.exec('build', { abortSignal: stop.signal }));
    await pass(2_000);
    replaceHub(4_000, { forgets: false });
    await pass(1_000);
    stop.abort();
    await pass(8_000);
    expect(connector.cancelled).toHaveLength(1);
    expect(seen.error).toMatchObject({ code: 'command_cancelled' });
    expect(redis.clients.size).toBe(1);
  });

  it('gets the cancel again when the first one was received and came to nothing', async () => {
    const session = start({ build: FIVE_MINUTES });
    const stop = new AbortController();
    const seen = watch(session.exec('build', { abortSignal: stop.signal }));
    await pass(1_000);
    vi.spyOn(connector, 'receive').mockImplementationOnce(() => undefined);
    stop.abort();
    await pass(15_000);
    expect(seen.error).toMatchObject({ code: 'command_cancelled' });
  });
});

describe('a result that does not come after the gap', () => {
  it('is asked about every 30 seconds, and not sooner than that after a gap', async () => {
    const session = start({ build: FIVE_MINUTES });
    const seen = watch(session.exec('build'));
    await pass(MIN + 1_000);
    expect(redis.sent('exec_status')).toHaveLength(2);
    replaceHub(10_000);
    await pass(40_000); // back after 15 s: what the runner kept comes first
    expect(redis.sent('exec_status')).toHaveLength(2);
    await pass(15_000);
    expect(redis.sent('exec_status')).toHaveLength(3);
    await pass(5 * MIN);
    expect(redis.sent('exec_status').length).toBeLessThanOrEqual(10);
    expect(seen.value?.exitCode).toBe(0);
  });

  it('goes on when a status question fails, and does not mistake other frames for the result', async () => {
    const session = start({ build: FIVE_MINUTES });
    const seen = watch(session.exec('build'));
    await pass(5_000);
    const id = redis.sent('exec')[0].id;
    const reply = (frame: object) => redis.publish(`desktop:reply:${id}`, JSON.stringify(frame));
    reply({ kind: 'exec_status', id, status: 'unknown' }); // unsolicited
    replaceHub(10_000);
    await pass(20_000);
    const publish = redis.publish.bind(redis);
    const spy = vi.spyOn(redis, 'publish').mockImplementation((channel, message) => {
      if (JSON.parse(message).kind === 'exec_status') throw new Error('publish outcome uncertain');
      return publish(channel, message);
    });
    await pass(MIN);
    expect(spy.mock.calls.some(([, message]) => JSON.parse(message).kind === 'exec_status')).toBe(true);
    spy.mockRestore();
    reply({ kind: 'exec_status_result', id: 'wrong', status: 'unknown' });
    reply({ type: 'exec_status', id, status: 'running' });
    reply({ kind: 'ack', id });
    await pass(1);
    expect(seen.at).toBeUndefined();
    await pass(5 * MIN);
    expect(seen.value?.stdout).toBe(FIVE_MINUTES.parts!.join(''));
    expect(connector.runs).toEqual(['build']);
  });

  it('keeps the original subscription for done and the resent result', async () => {
    const session = start({ test: { ms: 12_000, parts: ['ok'] } });
    const seen = watch(session.exec('test'));
    await pass(5_000);
    const id = redis.sent('exec')[0].id;
    replaceHub(10_000);
    await pass(11_000);
    // Lose the first result on re-registration before the hub can claim or ack it.
    const forward = hub.receive.bind(hub);
    let dropped = false;
    vi.spyOn(hub, 'receive').mockImplementation(frame => {
      if (frame.kind === 'exec_result' && !dropped) {
        dropped = true;
        return;
      }
      forward(frame);
    });
    await pass(45_000);
    expect(dropped).toBe(true);
    expect(redis.sent('exec_status')).toEqual([{ kind: 'exec_status', id }]);
    expect(redis.published.filter(p => p.channel === `desktop:reply:${id}`).map(p => p.frame)).toEqual([
      { kind: 'exec_status', id, status: 'done' },
      expect.objectContaining({ kind: 'exec_result', id, resent: true }),
    ]);
    expect(seen.value?.stdout).toBe('ok');
    expect(connector.runs).toEqual(['test']);
  });

  it('"unknown" is an error that says the command may have run', async () => {
    const session = start({ build: FIVE_MINUTES });
    const seen = watch(session.exec('build'));
    await pass(MIN);
    connector.forget(); // the container was restarted along with the connection
    replaceHub(10_000);
    await pass(70_000);
    expect(seen.error).toMatchObject({ name: 'DesktopAgentError', code: COMMAND_LOST });
    expect(seen.error.message).toMatch(/may have run/);
    expect(connector.runs).toEqual(['build']);
  });

  // Neither side keeps the result unless both do, and then it is as it was
  // before: lost. The question gets no answer, so the time limit decides.
  for (const knows of [{ hub: true, connector: false }, { hub: false, connector: true }, { hub: false, connector: false }]) {
    const name = `${knows.connector ? 'new' : 'old'} connector, ${knows.hub ? 'new' : 'old'} hub`;
    it(`${name}: the time limit decides, and the error says it may have run`, async () => {
      const session = start({ test: { ms: 60_000 } }, knows);
      const seen = watch(session.exec('test', { timeout: 2 * MIN }));
      await pass(55_000);
      replaceHub(20_000, { forgets: false }); // the result falls into the gap
      await pass(80_000);
      expect(redis.sent('exec_status').length).toBeGreaterThan(0);
      expect(seen.at).toBeUndefined();
      await pass(2 * MIN);
      expect(seen.error).toMatchObject({ code: 'desktop_failed', mayHaveRun: true });
      expect(seen.error.message).toMatch(/may have run/);
      expect(connector.runs).toEqual(['test']);
    });

    it(`${name}: a hub that is stopped cleanly ends it at once, and the error says it may have run`, async () => {
      const session = start({ build: FIVE_MINUTES }, knows);
      const seen = watch(session.exec('build'));
      await pass(MIN);
      replaceHub(5_000);
      await pass(100);
      expect(seen.error).toMatchObject({ code: 'connector_disconnected', mayHaveRun: true });
      expect(seen.error.message).toMatch(/may have run/);
      // Given up, so it must not go on unwatched.
      await pass(10_000);
      expect(connector.cancelled).toHaveLength(1);
    });
  }

  it('is not waited for without end while the hub keeps restarting', async () => {
    const session = start({ build: FIVE_MINUTES });
    const seen = watch(session.exec('build', { timeout: 40_000 }));
    const began = Date.now();
    for (let i = 0; i < 20; i++) {
      await pass(14_000);
      replaceHub(11_000, { forgets: false });
      await pass(11_000);
    }
    // 40 s of its own, 30 s for the answer, and at most 3 minutes of patience.
    expect(seen.at! - began).toBeLessThanOrEqual(252_000);
    expect(seen.error).toMatchObject({ code: 'desktop_failed', mayHaveRun: true });
  });
});

describe('a runner that dies while the hub stays up', () => {
  it('is noticed within 45 seconds, though no look at the presence key saw it gone', async () => {
    const session = start({ build: FIVE_MINUTES, ls: { ms: 100, parts: ['a'] } });
    const seen = watch(session.exec('build'));
    const next = watch(session.exec('ls'));
    await pass(11_000);
    connector.crash(); // back after a second
    await pass(45_000);
    expect(seen.error).toMatchObject({ code: COMMAND_LOST, mayHaveRun: true });
    expect(next.value?.stdout).toBe('a');
    expect(connector.runs).toEqual(['build', 'ls']);
  });

  it('is noticed as fast when the hub went away with the request in its hands', async () => {
    const session = start({ build: FIVE_MINUTES });
    vi.spyOn(connector, 'receive').mockImplementationOnce(() => undefined);
    const seen = watch(session.exec('build'));
    await pass(45_000);
    expect(seen.error).toMatchObject({ code: COMMAND_LOST, mayHaveRun: true });
    expect(connector.runs).toEqual([]);
  });

  it('gives a request that waited for a hub its 30 seconds before the first question', async () => {
    const session = start({ build: FIVE_MINUTES });
    replaceHub(25_000, { forgets: false });
    watch(session.exec('build'));
    await pass(25_000);
    while (!connector.runs.length) await pass(500);
    await pass(29_000);
    expect(redis.sent('exec_status')).toHaveLength(0);
    await pass(12_000);
    expect(redis.sent('exec_status')).toHaveLength(1);
  });
});

describe('two connectors on one address', () => {
  /** A second connector of the same install, such as a desktop app next to a CLI. */
  function another(commands: Record<string, ScriptedCommand>): ConnectorStandIn {
    const other = new ConnectorStandIn(commands);
    other.hubUp = new HubStandIn(redis, ADDRESS);
    other.connect();
    return other;
  }

  it('run a command once, and the one that runs it answers for it', async () => {
    const commands = { build: FIVE_MINUTES };
    const session = start(commands);
    const other = another(commands);
    const seen = watch(session.exec('build'));
    await pass(100);
    expect([...connector.runs, ...other.runs]).toEqual(['build']);
    await pass(5 * MIN);
    expect(seen.value?.stdout).toBe(FIVE_MINUTES.parts!.join(''));
    expect([...connector.runs, ...other.runs]).toEqual(['build']);
  });

  it('take a file operation too', async () => {
    const session = start({});
    another({});
    watch(session.sftpRead('/file'));
    await pass(100);
    expect(redis.sent('sftp_read')).toHaveLength(1);
  });
});

describe('a new command while the hub is away', () => {
  it('waits for the machine and runs once', async () => {
    const session = start({ ls: { ms: 100, parts: ['a'] } });
    replaceHub(60_000);
    const seen = watch(session.exec('ls'));
    await pass(59_000);
    expect(seen.at).toBeUndefined();
    await pass(40_000);
    expect(seen.value?.stdout).toBe('a');
    expect(connector.runs).toEqual(['ls']);
  });

  it('allows a registration at the very end of the wait', async () => {
    const session = start({ ls: { ms: 100, parts: ['a'] } });
    replaceHub(PRESENCE_GAP_MS);
    setTimeout(() => connector.connect(), PRESENCE_GAP_MS);
    const seen = watch(session.exec('ls'));
    await pass(PRESENCE_GAP_MS - 1);
    expect(redis.published).toHaveLength(0);
    await pass(101);
    expect(seen.value?.stdout).toBe('a');
    expect(connector.runs).toEqual(['ls']);
  });

  it('waits to publish even when a killed hub leaves its presence key behind', async () => {
    const session = start({ ls: { ms: 100, parts: ['a'] } });
    // The hub was killed, so its presence key lives on for up to 70 s.
    replaceHub(20_000, { forgets: false });
    const seen = watch(session.exec('ls'));
    await pass(19_000);
    expect(redis.published).toHaveLength(0);
    await pass(20_000);
    expect(seen.value?.stdout).toBe('a');
    expect(redis.sent('exec')).toHaveLength(1);
    expect(connector.runs).toEqual(['ls']);
  });

  it('runs although a hub that hangs still holds its subscription', async () => {
    const session = start({ ls: { ms: 100, parts: ['a'] } });
    await new RedisClient(redis).subscribe('desktop:cmd:user_1:cli-abc');
    const seen = watch(session.exec('ls'));
    await pass(200);
    expect(seen.value?.stdout).toBe('a');
    expect(connector.runs).toEqual(['ls']);
  });

  it('never retries an ambiguous dispatch, even when Redis lost the acknowledgement', async () => {
    const session = start({ ls: { ms: 100 } });
    const original = RedisClient.prototype.publish;
    const dispatch = vi.spyOn(RedisClient.prototype, 'publish').mockImplementationOnce(async function (
      this: RedisClient, ...args
    ) {
      await original.apply(this, args);
      throw new Error('connection lost');
    });
    try {
      const seen = watch(session.exec('ls'));
      await pass(2 * MIN);
      expect(redis.published.filter((p) => p.frame.kind === 'exec')).toHaveLength(1);
      expect(seen.error).toMatchObject({ code: 'desktop_failed', mayHaveRun: true });
      expect(seen.error.message).toMatch(/may have run/);
      expect(connector.cancelled).toHaveLength(1);
      expect(connector.runs).toEqual(['ls']);
      expect(redis.clients.size).toBe(1);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('the time it waits does not count against its own limit', async () => {
    const session = start({ slow: { ms: 50_000, parts: ['a'] } });
    replaceHub(40_000, { forgets: false });
    const seen = watch(session.exec('slow', { timeout: 55_000 }));
    await pass(140_000);
    expect(seen.value?.stdout).toBe('a');
  });

  it('that is stopped while it waits never runs', async () => {
    const session = start({ ls: { ms: 100 } });
    replaceHub(30_000, { forgets: false });
    const stop = new AbortController();
    const seen = watch(session.exec('ls', { abortSignal: stop.signal }));
    await pass(5_000);
    stop.abort();
    await pass(2 * MIN);
    expect(seen.error).toMatchObject({ code: 'command_cancelled' });
    expect(connector.runs).toEqual([]);
  });
});

describe('a machine that stays away', () => {
  it('fails a running command after two minutes, says it may have run, and cancels it when the hub is back', async () => {
    const session = start({ build: { ms: 8 * MIN } });
    const seen = watch(session.exec('build'));
    await pass(MIN);
    replaceHub(5 * MIN);
    await pass(110_000);
    expect(seen.at).toBeUndefined();
    await pass(30_000);
    expect(seen.error).toMatchObject({ code: ENV_OFFLINE, mayHaveRun: true });
    expect(seen.error.message).toMatch(/may have run/);
    // How long it was away, not how old the environment document is.
    expect(seen.error.message).toMatch(/no presence for 12\d s/);
    expect(connector.cancelled).toEqual([]);
    await pass(4 * MIN);
    expect(connector.cancelled).toHaveLength(1);
    expect(redis.clients.size).toBe(1); // only the hub remains
  });

  it('is not sent a cancel for ever: a command is over at its own time limit', async () => {
    const session = start({ build: FIVE_MINUTES });
    const seen = watch(session.exec('build', { timeout: 5 * MIN }));
    await pass(MIN);
    replaceHub(30 * MIN);
    await pass(3 * MIN);
    expect(seen.error).toMatchObject({ code: ENV_OFFLINE });
    expect(redis.clients.size).toBe(1); // still trying
    await pass(2 * MIN);
    expect(redis.clients.size).toBe(0);
  });

  it('fails a new command after two minutes and the next one at once; neither runs later', async () => {
    const session = start({ ls: { ms: 100 } });
    replaceHub(5 * MIN);
    const first = watch(session.exec('ls'));
    await pass(110_000);
    expect(first.at).toBeUndefined();
    await pass(15_000);
    expect(first.error).toMatchObject({ code: ENV_OFFLINE, mayHaveRun: false });
    const second = watch(session.exec('ls'));
    await pass(100);
    expect(second.error).toMatchObject({ code: ENV_OFFLINE });
    await pass(10 * MIN);
    expect(connector.runs).toEqual([]);
  });

  it('a request no hub ever took says that it was not run, and is not sent afterwards', async () => {
    const session = start({ ls: { ms: 100 } });
    hub.stop({ forgets: false });
    connector.hubUp = null;
    const keepKey = setInterval(() => redis.set('desktop:presence:user_1:cli-abc', 70_000), 10_000);
    const seen = watch(session.exec('ls'));
    await pass(PRESENCE_GAP_MS + 5_000);
    expect(seen.error).toMatchObject({ code: ENV_OFFLINE, mayHaveRun: false });
    expect(seen.error.message).toMatch(/was not run/);
    clearInterval(keepKey);
    startHub();
    await pass(5 * MIN);
    expect(connector.runs).toEqual([]);
  });
});

describe('the wire', () => {
  it('drops an output part it has seen, whatever order they come in, and keeps unnumbered ones', async () => {
    const session = start({ build: FIVE_MINUTES });
    const parts: string[] = [];
    const seen = watch(session.exec('build', { onChunk: (c) => parts.push(c.chunk) }));
    await pass(1);
    const id = redis.sent('exec')[0].id;
    const part = (chunk: string, n?: number) =>
      redis.publish(`desktop:stream:${id}`, JSON.stringify({ kind: 'exec_chunk', id, stream: 'stdout', chunk, seq: 0, n }));
    part('b', 101); part('a', 100); part('b', 101); part('a', 100); part('x'); part('x');
    await pass(1);
    expect(parts).toEqual(['b', 'a', 'x', 'x']);
    expect(seen.at).toBeUndefined();
  });

  it('counts the parts of stdout and stderr apart, should a connector number them so', async () => {
    const session = start({ build: FIVE_MINUTES });
    const parts: string[] = [];
    watch(session.exec('build', { onChunk: (c) => parts.push(`${c.stream} ${c.chunk}`) }));
    await pass(1);
    const id = redis.sent('exec')[0].id;
    for (const stream of ['stdout', 'stderr', 'stdout']) {
      redis.publish(`desktop:stream:${id}`, JSON.stringify({ kind: 'exec_chunk', id, stream, chunk: 'a', seq: 0, n: 0 }));
    }
    await pass(1);
    expect(parts).toEqual(['stdout a', 'stderr a']);
  });

  it('drops replays without discarding unseen lower numbers on long streams', async () => {
    const session = start({ build: FIVE_MINUTES });
    const parts: string[] = [];
    watch(session.exec('build', { onChunk: c => parts.push(c.chunk) }));
    await pass(1);
    const id = redis.sent('exec')[0].id;
    const part = (n: number) => redis.publish(`desktop:stream:${id}`,
      JSON.stringify({ kind: 'exec_chunk', id, stream: 'stdout', n, chunk: String(n) }));
    for (let n = 1; n <= 4100; n++) part(n);
    part(0);
    part(1);
    part(4100);
    await pass(1);
    expect(parts).toHaveLength(4101);
    expect(parts.at(-1)).toBe('0');
  });

  it('does not let ioredis publish an unconfirmed command a second time', async () => {
    const session = start({ ls: { ms: 100 } });
    world.options.length = 0;
    void watch(session.exec('ls'));
    await pass(1_000);
    expect(world.options).toContainEqual(expect.objectContaining({ autoResendUnfulfilledCommands: false }));
  });
});
