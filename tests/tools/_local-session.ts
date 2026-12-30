/**
 * An environment that is this machine: commands really run in bash, files are
 * real, and the output of a command is kept the way the SSH session keeps it
 * (the last 64 KB of each stream, everything else only in the pieces).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const KEPT = 64 * 1024;

export function localSession(root = mkdtempSync(path.join(tmpdir(), 'tool-test-'))) {
  const sent: string[] = [];
  return {
    root,
    /** Every command that ran. */
    sent,
    exec(command: string, opts: any = {}): Promise<any> {
      sent.push(command);
      return new Promise((resolve, reject) => {
        const child = spawn('bash', ['-s'], { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const all = { stdout: '', stderr: '' };
        let truncated = false;
        let seq = 0;
        for (const stream of ['stdout', 'stderr'] as const) {
          child[stream].setEncoding('utf8').on('data', (chunk: string) => {
            all[stream] += chunk;
            if (all[stream].length > KEPT) { all[stream] = all[stream].slice(-KEPT); truncated = true; }
            opts.onChunk?.({ stream, chunk, seq: seq++ });
          });
        }
        const timer = opts.timeout && setTimeout(() => { process.kill(-child.pid!, 'SIGKILL'); reject(new Error(`timed out after ${opts.timeout} ms`)); }, opts.timeout);
        child.on('close', (exitCode) => { clearTimeout(timer); resolve({ ...all, exitCode, durationMs: 1, truncated }); });
        child.stdin.end(command);
      });
    },
    sftpRead: (file: string) => readFile(file),
    sftpReaddir: async (dir: string) => Promise.all((await readdir(dir, { withFileTypes: true })).map(async (entry) => {
      const { size, mtime } = await stat(path.join(dir, entry.name));
      return { name: entry.name, type: entry.isDirectory() ? 'dir' : 'file', size, modifiedAt: mtime };
    })),
  };
}

/** A Redis with the hash commands the job tools use. */
export function hashRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const redis: any = {
    hset: async (key: string, field: string, value: string) => { (hashes.get(key) ?? hashes.set(key, new Map()).get(key)!).set(field, value); return 1; },
    hget: async (key: string, field: string) => hashes.get(key)?.get(field) ?? null,
    expire: async () => 1,
    pipeline: () => {
      const queue: Array<() => Promise<unknown>> = [];
      const pipe: any = { exec: async () => { for (const call of queue) await call(); } };
      for (const name of ['hset', 'expire']) pipe[name] = (...args: unknown[]) => { queue.push(() => redis[name](...args)); return pipe; };
      return pipe;
    },
  };
  return redis;
}
