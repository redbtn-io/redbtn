/**
 * What a model gets of the output of a command: colours removed, credentials
 * masked, and when it is very long cut, with the whole of it saved next to the
 * command. In that order, so nothing is saved or cut before it is masked.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { IEnvironmentSession } from '../../environments/IEnvironmentSession';
import type { ExecResult } from '../../environments/types';
import type { NativeToolContext } from '../native-registry';
import { redactOutput } from '../../utils/redact-sensitive';
import { isData, LIMITS, limitFor, shortenOutput } from '../shorten';

/** Kept of a stream: this much of its beginning, and this much of its end. */
const KEPT = 500_000;
/** Longer than anything redaction recognises. */
const FRAGMENT = 8192;

/** A cut can go through a credential, and half of one is not recognised: the line it is in goes as well. */
export function fromNextLine(text: string): string {
  const at = text.indexOf('\n') + 1;
  return text.slice(at && at < FRAGMENT ? at : FRAGMENT);
}
function toLastLine(text: string): string {
  const at = text.lastIndexOf('\n') + 1;
  return text.slice(0, text.length - at < FRAGMENT ? at : -FRAGMENT);
}

/** A stream as it arrives. The session itself keeps only the last 64 KB. */
export class Stream {
  length = 0;
  private head = '';
  private tail = '';

  add(chunk: string): void {
    this.length += chunk.length;
    const room = KEPT - this.head.length;
    this.head += chunk.slice(0, room);
    this.tail += chunk.slice(room);
    if (this.tail.length > 2 * KEPT) this.tail = this.tail.slice(-KEPT);
  }

  /** What was kept, as the pieces it is in. */
  parts(): string[] {
    if (this.length === this.head.length + this.tail.length) return [this.head + this.tail];
    return [toLastLine(this.head), fromNextLine(this.tail)];
  }
}

/** Runs a command and returns all it printed, also what a session would have dropped. */
export async function execWhole(session: IEnvironmentSession, command: string, cwd?: string): Promise<ExecResult> {
  const stdout = new Stream();
  const result = await session.exec(command, {
    ...(cwd ? { cwd } : {}),
    onChunk: ({ stream, chunk }) => { if (stream === 'stdout') stdout.add(chunk); },
  });
  if (!result.truncated || stdout.length <= result.stdout.length) return result;
  const parts = stdout.parts();
  return { ...result, stdout: parts.join(''), truncated: parts.length > 1 };
}

// Colours, cursor movement, window titles.
// eslint-disable-next-line no-control-regex
const TERMINAL_RE = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)/g;

/** Colours first: they can stand in the middle of a credential. */
export const readable = (text: string): string => redactOutput(text.replace(TERMINAL_RE, ''));

const folderKey = randomBytes(32);
const SAVE_MS = 20_000;

/**
 * Save masked output for the rest of the run. The folder has a name nobody can
 * guess, is open to its owner only, and removes itself after a day, or goes
 * with the workspace. Written by commands, since file access of a managed
 * workspace ends at its working directory and nothing may show up in there.
 */
async function save(session: IEnvironmentSession, runId: string, text: string): Promise<string | undefined> {
  const folder = `/tmp/tool-output-${createHmac('sha256', folderKey).update(runId).digest('hex').slice(0, 24)}`;
  const file = `${folder}/${randomBytes(4).toString('hex')}.txt`;
  const packed = gzipSync(text).toString('base64');
  const run = async (script: string) => {
    const { exitCode } = await session.exec(`(umask 077; ${script})`, { timeout: SAVE_MS });
    if (exitCode !== 0) throw new Error(`exit code ${exitCode}`);
  };
  await run(`mkdir ${folder} 2>/dev/null && (nohup sh -c 'sleep 86400; rm -rf ${folder}' </dev/null >/dev/null 2>&1 &); test -O ${folder}`);
  // In pieces: a single argument of a command can hold 128 KB.
  for (let at = 0; at < packed.length; at += 90_000) await run(`printf %s '${packed.slice(at, at + 90_000)}' >> ${file}.gz`);
  await run(`base64 -d < ${file}.gz | gzip -d > ${file} && rm ${file}.gz`);
  return file;
}

/** The answer does not wait for a machine that has stopped answering. */
async function saved(session: IEnvironmentSession | null, runId: string, text: string): Promise<string | undefined> {
  if (!session) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => { timer = setTimeout(done, SAVE_MS, undefined); });
  return Promise.race([save(session, runId, text), late])
    .catch((err) => { console.warn(`[command-output] not saved: ${err instanceof Error ? err.message : err}`); return undefined; })
    .finally(() => clearTimeout(timer));
}

/** Where the whole output is, for the mark in a text that was cut. */
export const wholeIn = (file: string) => `All of it is in ${file}: search it with run_command, for example grep -n or sed -n '100,200p'.`;

/** Both streams share the limit: a long one gets at least half, and whatever the other leaves. Data gets what a file does. */
export function limits(context: NativeToolContext, stdout: string, stderr: string): { stdout: number; stderr: number } {
  const all = limitFor(context, LIMITS.output);
  const of = (text: string, other: string) => (isData(text) ? limitFor(context, LIMITS.answer) : Math.max(all / 2, all - other.length));
  return { stdout: of(stdout, stderr), stderr: of(stderr, stdout) };
}

/** What a model gets of the two streams of a command. Without a session a long one is cut and not saved. */
export async function outputForModel(
  session: IEnvironmentSession | null,
  context: NativeToolContext,
  streams: { stdout: Stream; stderr: Stream },
): Promise<{ stdout: string; stderr: string; totalBytes: number; truncated: boolean }> {
  const text = (stream: Stream) => {
    const parts = stream.parts();
    const lost = stream.length - parts.reduce((sum, part) => sum + part.length, 0);
    return parts.map(readable).join(`[... ${lost.toLocaleString('en-US')} characters left out, too many to keep ...]\n`);
  };
  const all = { stdout: text(streams.stdout), stderr: text(streams.stderr) };
  const max = limits(context, all.stdout, all.stderr);
  const cut = async (name: 'stdout' | 'stderr') => {
    if (all[name].length <= max[name]) return all[name];
    const file = await saved(session, context.runId ?? randomUUID(), all[name]);
    return shortenOutput(all[name], max[name], file ? wholeIn(file) : 'All of it could not be saved: run a command that prints less.');
  };
  const stdout = await cut('stdout');
  const stderr = await cut('stderr');
  return {
    stdout,
    stderr,
    totalBytes: streams.stdout.length + streams.stderr.length,
    truncated: stdout !== all.stdout || stderr !== all.stderr || [streams.stdout, streams.stderr].some((s) => s.parts().length > 1),
  };
}
