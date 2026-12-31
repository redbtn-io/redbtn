/**
 * Real processes for the background-job tests: an in-memory Redis, and the ways
 * a command reaches a machine. Nothing here pretends to be a process.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { Server, utils } from 'ssh2';
import type { ExecOptions, ExecResult, IEnvironment } from '../../src/lib/environments/types';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';

export const HAS_PROC = existsSync('/proc/self/stat');
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function makeRedis() {
  const data = new Map<string, Map<string, string>>();
  const redis = {
    data,
    async hset(key: string, field: string, value: string) {
      if (!data.has(key)) data.set(key, new Map());
      data.get(key)!.set(field, value);
      return 1;
    },
    async hget(key: string, field: string) { return data.get(key)?.get(field) ?? null; },
    async hgetall(key: string) { return Object.fromEntries(data.get(key) ?? []); },
    async expire() { return 1; },
    pipeline() {
      const ops: Array<() => Promise<unknown>> = [];
      const p = {
        hset(...a: [string, string, string]) { ops.push(() => redis.hset(...a)); return p; },
        expire() { return p; },
        async exec() { for (const op of ops) await op(); },
      };
      return p;
    },
    on() { /* noop */ },
  };
  return redis;
}

/** What the connector passes on of each stream: the FIRST 64 KB. */
const CONNECTOR_KEEPS = 64 * 1024;
const kept = (text: string) => text.slice(0, CONNECTOR_KEEPS);

/**
 * How `redbtn connect` runs a command. `shared` is 0.0.17 and older: everything
 * in the connector's own process group, a timeout kills only the shell, a cancel
 * is not known. `own` is 0.0.19: a group per command, which it kills.
 */
export class LocalSession {
  readonly commands: string[] = [];
  /** What runs the commands. The connector uses /bin/sh: dash in a workspace container. */
  shell = '/bin/sh';
  /**
   * False: the connector is process 1 of its container and collects no orphans, so
   * whatever it started stays as a zombie. True: an init process above it does.
   */
  init = true;
  private readonly connectors: ChildProcess[] = [];
  /** Changes a command on its way, e.g. to hide /proc. */
  edit = (command: string) => command;
  /** Runs after a command has run and before its answer is seen. */
  after: (command: string) => Promise<void> | void = () => {};
  env: NodeJS.ProcessEnv = {};
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly groups: 'shared' | 'own' = 'shared') {}

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    this.commands.push(command);
    if (opts.alongside) return this.run(command, opts);
    const next = this.chain.then(() => this.run(command, opts), () => this.run(command, opts));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async run(command: string, opts: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    const own = this.groups === 'own';
    opts.onSent?.();
    const result = await new Promise<ExecResult>((resolve, reject) => {
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...opts.env, ...this.env };
      if (!this.init) {
        this.noInit(command, { ...opts, env }).then(resolve, reject);
        return;
      }
      const child = spawn(this.shell, ['-c', this.edit(command)], {
        cwd: opts.cwd, detached: own, stdio: [own ? 'ignore' : 'pipe', 'pipe', 'pipe'], env,
      });
      let stdout = '', stderr = '', why = '';
      const end = (reason: string) => {
        why = reason;
        if (own) process.kill(-child.pid!, 'SIGKILL');
        else child.kill('SIGKILL');
      };
      const timer = setTimeout(end, Math.min(opts.timeout ?? 60_000, 2 ** 31 - 1), 'command_timeout');
      const cancel = () => end('command_cancelled');
      if (own) opts.abortSignal?.addEventListener('abort', cancel);
      child.stdout!.setEncoding('utf8').on('data', (d) => { stdout = kept(stdout + d); });
      child.stderr!.setEncoding('utf8').on('data', (d) => { stderr = kept(stderr + d); });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.abortSignal?.removeEventListener('abort', cancel);
        if (own && why) reject(Object.assign(new Error(why), { code: why }));
        else resolve({ stdout, stderr, exitCode: code ?? 137, durationMs: Date.now() - started, truncated: false });
      });
    });
    await this.after(command);
    return result;
  }

  /** Every command gets a process above it that takes its orphans (as process 1 does), and never collects them. */
  private noInit(command: string, opts: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const child = spawn('perl', ['-MPOSIX', '-e', NO_INIT, this.shell, '-c', this.edit(command)], {
        cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: opts.env, detached: true,
      });
      this.connectors.push(child);
      let stdout = '', stderr = '', said = '', open = 3;
      child.stdout!.setEncoding('utf8').on('data', (d) => { stdout = kept(stdout + d); });
      child.stderr!.setEncoding('utf8').on('data', (d) => { stderr = kept(stderr + d); });
      child.stdio[3]!.on('data', (d) => { said += d; });
      const timer = setTimeout(() => {
        reject(Object.assign(new Error('command_timeout'), { code: 'command_timeout' }));
      }, Math.min(opts.timeout ?? 60_000, 2 ** 31 - 1));
      for (const stream of [child.stdout!, child.stderr!, child.stdio[3]!]) {
        stream.on('close', () => {
          if (--open) return;
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: Number(said) >> 8 || Number(said), durationMs: Date.now() - started, truncated: false });
        });
      }
    });
  }

  close(): void {
    for (const connector of this.connectors) connector.kill('SIGKILL');
  }
}

/** Arguments: the command. PR_SET_CHILD_SUBREAPER, then it waits for that one child only and stays. */
const NO_INIT = `
  syscall((POSIX::uname())[4] eq "aarch64" ? 167 : 157, 36, 1, 0, 0, 0) == 0 or die "no subreaper";
  open(my $say, ">&=3");
  my $child = fork();
  if (!$child) { close($say); setpgid(0, 0); exec @ARGV; }
  close(STDOUT); close(STDERR);
  waitpid($child, 0);
  print $say $?;
  close($say);
  sleep 100000;
`;

/** A real SSH server on localhost. Like sshd it gives every command a session of its own. */
export async function sshServer() {
  const host = utils.generateKeyPairSync('ed25519');
  const user = utils.generateKeyPairSync('ed25519');
  const server = new Server({ hostKeys: [host.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, info) => {
        const channel = acceptExec();
        const child = spawn('/bin/bash', ['-c', info.command], { detached: true, stdio: 'pipe' });
        channel.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stdout.on('data', (d) => channel.write(d));
        child.stderr.on('data', (d) => channel.stderr.write(d));
        child.on('close', (code) => {
          channel.exit(code ?? 137);
          channel.end();
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    key: user.private,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const ENV: IEnvironment = {
  environmentId: 'env_jobs', userId: 'user-1', name: 'jobs', kind: 'cli', installId: 'cli-1',
  host: '127.0.0.1', port: 22, user: 'tester', secretRef: 'KEY', workingDir: '/tmp',
  idleTimeoutMs: 60_000, maxLifetimeMs: 600_000,
  reconnect: { maxAttempts: 1, backoffMs: 50, maxBackoffMs: 100 },
  archiveOutputLogs: false, isPublic: false, createdAt: new Date(), updatedAt: new Date(),
} as IEnvironment;

export function context(runId: string | null = null): NativeToolContext {
  return {
    publisher: null, state: { userId: 'user-1', data: { environmentId: ENV.environmentId } }, runId,
    nodeId: 'node', toolId: 'tool', abortSignal: null,
  };
}

/** "state start" of a process, null when there is none. */
export function processState(pid: number): { state: string; group: number; start: string } | null {
  if (HAS_PROC) {
    try {
      const f = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
      return { state: f[0], group: Number(f[2]), start: f[19] };
    } catch {
      return null;
    }
  }
  try {
    process.kill(pid, 0);
    return { state: '?', group: 0, start: '' };
  } catch {
    return null;
  }
}

export function alive(pid: number): boolean {
  const p = processState(pid);
  return !!p && !/^[ZXx]/.test(p.state);
}

export async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`Still not true after ${ms} ms: ${what}`);
    await wait(20);
  }
}

/**
 * Starts a daemon as tmux and other servers are one: a session of its own, no parent
 * any more, and it runs what others ask it for (a line in `<dir>/ask`), each in a
 * session of its own. Its number is in `<dir>/daemon`.
 */
export const daemon = (dir: string) => `mkfifo ${dir}/ask; (setsid bash -c '
  echo $$ > ${dir}/daemon; exec 3<> ${dir}/ask
  while read -r what <&3; do setsid bash -c "$what" & done' > /dev/null 2>&1 &); until [ -s ${dir}/daemon ]; do sleep 0.02; done`;

/** The numbers a test's processes wrote into a file, once there are `count`. */
export async function pidsIn(file: string, count: number): Promise<number[]> {
  const read = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number) : []);
  await until(() => read().length >= count);
  return read();
}

/** Processes of the test itself, and the files of its jobs. */
export class Cleanup {
  private readonly children: ChildProcess[] = [];
  readonly pids = new Set<number>();
  private readonly before = new Set(readdirSync('/tmp'));

  /** A process that has nothing to do with any job, leading a group with a child in it. */
  async stranger(): Promise<{ pid: number; child: number; start: string }> {
    const child = spawn('bash', ['-c', 'sleep 900 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.children.push(child);
    const line = await new Promise<string>((resolve) => child.stdout!.once('data', (d) => resolve(String(d))));
    this.pids.add(child.pid!).add(Number(line));
    return { pid: child.pid!, child: Number(line), start: processState(child.pid!)!.start };
  }

  /** A process that has ended and that its parent will never collect. */
  async zombie(): Promise<{ pid: number; start: string }> {
    // It ends after its parent has become `sleep`, which collects nobody.
    const parent = spawn('bash', ['-c', 'sleep 0.3 & echo $!; exec sleep 900'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.children.push(parent);
    const line = await new Promise<string>((resolve) => parent.stdout!.once('data', (d) => resolve(String(d))));
    const pid = Number(line);
    await until(() => processState(pid)?.state === 'Z');
    return { pid, start: processState(pid)!.start };
  }

  run(): void {
    for (const pid of [...this.pids, ...this.children.map((c) => c.pid!)]) {
      if (pid > 1 && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    for (const f of readdirSync('/tmp')) {
      if (/^(?:job|cmd|lane)_/.test(f) && !this.before.has(f)) rmSync(`/tmp/${f}`, { recursive: true, force: true });
    }
  }
}

/** What ssh_run_async sent before jobs had a group of their own (beta at 2c82aa1). */
export function olderStart(jobId: string, command: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `bash -c ${q(`(nohup bash -c ${q(command)} > /tmp/${jobId}_out 2> /tmp/${jobId}_err; echo $? > /tmp/${jobId}_exit) > /dev/null 2>&1 & echo $!`)}`;
}

/** What ssh_kill of 0.0.358-alpha, the version that is live, sends for a record it finds. */
export function liveKill(record: { pid?: unknown }, signal = 'TERM'): string {
  return `kill -${signal} ${record.pid} 2>&1; echo "EXIT:$?"`;
}
