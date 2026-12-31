/**
 * A small stand-in for everything on the far side of the relay: Redis, the hub
 * and the connector on the runner. It follows the agreement the three parts are
 * built to, and each side can also play its older version:
 *
 *   - `resultAck` on `register` / `registered`: only if BOTH sides send it does
 *     the connector keep results and parts, and the hub confirm them
 *   - kept frames are sent again after every `registered`, oldest first, `resent: true`
 *   - several connections may listen on one address; the hub claims a request in
 *     Redis, so one of them passes it on, and later frames for it go the same way
 *   - the hub passes a result on once per request id (claim in Redis)
 *   - `exec_status` is answered with running / done / unknown
 *   - an older pair does none of this. When its hub is stopped cleanly it answers
 *     every open request with `connector_disconnected`, though the command goes on
 *
 * Time is `setTimeout`, so tests drive it with fake timers.
 */
import { EventEmitter } from 'node:events';

type Frame = Record<string, any>;

/** Shared by every fake ioredis client of a test. */
export class RedisStandIn {
  readonly clients = new Set<RedisClient>();
  readonly keys = new Map<string, number>();
  /** Which connector runs a request (`desktop:route:{id}`). */
  readonly routes = new Map<string, unknown>();
  readonly published: Array<{ channel: string; frame: Frame; receivers: number }> = [];

  has(key: string): boolean {
    const until = this.keys.get(key);
    return until !== undefined && until > Date.now();
  }
  set(key: string, ttlMs: number): void {
    this.keys.set(key, Date.now() + ttlMs);
  }
  /** SET NX: true for the first caller only. */
  claim(key: string): boolean {
    if (this.has(key)) return false;
    this.set(key, 3_600_000);
    return true;
  }
  publish(channel: string, message: string): number {
    const to = [...this.clients].filter((c) => c.channels.has(channel));
    this.published.push({ channel, frame: JSON.parse(message), receivers: to.length });
    for (const c of to) void Promise.resolve().then(() => c.emit('message', channel, message));
    return to.length;
  }
  /** Frames of one kind that somebody received, on the command channel. */
  sent(kind: string): Frame[] {
    return this.published
      .filter((p) => p.channel.startsWith('desktop:cmd:') && p.frame.kind === kind && p.receivers > 0)
      .map((p) => p.frame);
  }
}

/** The part of ioredis the engine uses. */
export class RedisClient extends EventEmitter {
  readonly channels = new Set<string>();
  constructor(private readonly server: RedisStandIn) {
    super();
    server.clients.add(this);
  }
  async exists(key: string) { return this.server.has(key) ? 1 : 0; }
  async pubsub(_command: 'NUMSUB', channel: string): Promise<[string, number]> {
    return [channel, [...this.server.clients].filter((c) => c.channels.has(channel)).length];
  }
  async publish(channel: string, message: string) { return this.server.publish(channel, message); }
  async subscribe(...names: string[]) { names.forEach((n) => this.channels.add(n)); return names.length; }
  async unsubscribe() { this.channels.clear(); return 0; }
  async quit() { this.disconnect(); return 'OK'; }
  disconnect() { this.server.clients.delete(this); }
}

const PRESENCE_TTL_MS = 70_000;

/** One hub process. A restart is `stop()` on this one and a new `HubStandIn`. */
export class HubStandIn {
  private redis: RedisClient | null = null;
  private connector: ConnectorStandIn | null = null;
  private acks = false;
  /** Requests passed on and not answered yet. */
  private readonly open = new Set<string>();

  constructor(
    private readonly server: RedisStandIn,
    private readonly address: { userId: string; installId: string },
    private readonly opts: { resultAck: boolean } = { resultAck: true },
  ) {}

  private get presence() { return `desktop:presence:${this.address.userId}:${this.address.installId}`; }

  register(connector: ConnectorStandIn, frame: Frame): Frame {
    this.connector = connector;
    this.acks = this.opts.resultAck && frame.resultAck === true;
    this.redis = new RedisClient(this.server);
    void this.redis.subscribe(`desktop:cmd:${this.address.userId}:${this.address.installId}`);
    this.redis.on('message', (_channel: string, raw: string) => this.passOn(JSON.parse(raw)));
    this.ping();
    return { kind: 'registered', ...(this.opts.resultAck && frame.resultAck ? { resultAck: true } : {}) };
  }

  ping(): void { this.server.set(this.presence, PRESENCE_TTL_MS); }

  /** A frame from the engine. */
  private passOn(frame: Frame): void {
    if (this.opts.resultAck) {
      if (frame.kind === 'exec_cancel' || frame.kind === 'exec_status') {
        if (this.server.routes.get(frame.id) !== this.connector) return;
      } else {
        if (!this.server.claim(`desktop:sent:${frame.id}`)) return;
        this.server.routes.set(frame.id, this.connector);
      }
    }
    if (frame.kind === 'exec') this.open.add(frame.id);
    this.connector?.receive(frame);
  }

  /** A frame from the connector. */
  receive(frame: Frame): void {
    const { kind, id } = frame;
    if (kind === 'exec_chunk') {
      // Old engines do not filter playback. A new hub must remember
      // forwarded numbers across processes, just as it remembers results.
      if (this.opts.resultAck && frame.n !== undefined &&
          !this.server.claim(`desktop:part:${id}:${frame.n}`)) return;
      this.server.publish(`desktop:stream:${id}`, JSON.stringify(frame));
    } else if (kind === 'exec_status') {
      // An older hub does not know this frame and drops it.
      if (this.opts.resultAck) this.server.publish(`desktop:reply:${id}`, JSON.stringify(frame));
    } else {
      this.open.delete(id);
      if (!this.opts.resultAck || this.server.claim(`desktop:claim:${id}`)) {
        this.server.publish(`desktop:reply:${id}`, JSON.stringify(frame));
      }
      if (this.acks) this.connector?.receive({ type: 'result_ack', id });
    }
  }

  /** The process ends. `forgets`: it took the presence key with it on the way out. */
  stop({ forgets }: { forgets: boolean }): void {
    this.redis?.disconnect();
    if (forgets) this.server.keys.delete(this.presence);
    if (forgets && !this.acks) {
      for (const id of this.open) {
        const error = { code: 'connector_disconnected', message: 'The connector disconnected' };
        this.server.publish(`desktop:reply:${id}`, JSON.stringify({ kind: 'exec_result', id, ok: false, error }));
      }
    }
    const connector = this.connector;
    this.connector = null;
    connector?.disconnected();
  }
}

export interface ScriptedCommand { ms: number; parts?: string[]; exitCode?: number }

/** `redbtn connect` on the runner. */
export class ConnectorStandIn {
  hub: HubStandIn | null = null;
  /** Set to the running hub process, null while none is up. */
  hubUp: HubStandIn | null = null;
  readonly runs: string[] = [];
  readonly cancelled: string[] = [];
  private keeps = false;
  private kept: Frame[] = [];
  private readonly running = new Map<string, () => void>();
  private retryMs = 1_000;

  constructor(
    private readonly commands: Record<string, ScriptedCommand>,
    private readonly opts: { resultAck: boolean } = { resultAck: true },
  ) {
    setInterval(() => this.hub?.ping(), 25_000);
  }

  connect(): void {
    if (this.hub) return;
    if (!this.hubUp) return this.retry();
    this.retryMs = 1_000;
    this.hub = this.hubUp;
    const registered = this.hub.register(this, { kind: 'register', ...(this.opts.resultAck ? { resultAck: true } : {}) });
    this.keeps = this.opts.resultAck && registered.resultAck === true;
    const again = this.kept;
    if (!this.keeps) this.kept = [];
    for (const frame of again) this.hub?.receive({ ...frame, resent: true });
  }

  disconnected(): void {
    this.hub = null;
    this.retry();
  }

  /** 1, 3, 7, 15, 31, 61, 91 ... seconds after the connection was lost. */
  private retry(): void {
    setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }

  /** Lose everything it knew, as a restarted container does. */
  forget(): void {
    this.running.clear();
    this.kept = [];
  }

  /** The process dies and is started again: a new socket within seconds, the hub stays up. */
  crash(): void {
    this.forget();
    this.hub?.stop({ forgets: false });
  }

  private send(frame: Frame): void {
    if (this.keeps) this.kept.push(frame);
    this.hub?.receive(frame);
  }

  receive(frame: Frame): void {
    const id = String(frame.id);
    if (frame.type === 'result_ack') {
      this.kept = this.kept.filter((f) => f.id !== id);
    } else if (frame.kind === 'exec') {
      this.run(id, frame);
    } else if (frame.kind === 'exec_cancel') {
      this.cancelled.push(id);
      this.running.get(id)?.();
    } else if (frame.kind === 'exec_status' && this.opts.resultAck) {
      const result = this.kept.find((f) => f.id === id && f.kind === 'exec_result');
      const status = this.running.has(id) ? 'running' : result ? 'done' : 'unknown';
      this.hub?.receive({ kind: 'exec_status', id, status });
      if (status === 'done') this.hub?.receive({ ...result, resent: true });
    }
  }

  private run(id: string, frame: Frame): void {
    this.runs.push(frame.command);
    const { ms, parts = [], exitCode = 0 } = this.commands[frame.command];
    parts.forEach((chunk, n) => setTimeout(() => {
      if (this.running.has(id)) {
        this.send({ kind: 'exec_chunk', id, stream: 'stdout', chunk, seq: n, ...(this.opts.resultAck ? { n } : {}) });
      }
    }, ((n + 1) * ms) / (parts.length + 1)));
    const end = (result: Frame): void => {
      if (!this.running.delete(id)) return;
      this.send({ kind: 'exec_result', id, ...result });
    };
    this.running.set(id, () => end({ ok: false, error: { code: 'command_cancelled', message: 'Command killed by interrupt' } }));
    setTimeout(() => end({
      ok: true,
      result: { stdout: parts.join(''), stderr: '', exitCode, durationMs: ms, truncated: false },
    }), ms);
  }
}
