/**
 * What a model gets when an answer is much longer than usual.
 *
 * An answer of ordinary size is never touched. A longer one is only ever cut:
 * whatever is left out is replaced by a mark that says how much, and the rest
 * stays as it was. Nothing depends on earlier calls. A fixed step of a graph
 * never gets here: callers ask `isModelCaller` first.
 */
import type { NativeMcpResult, NativeToolContext } from './native-registry';
import { isModelCaller } from './caller-trust';
import { redactOutput } from '../utils/redact-sensitive';
import { FAILURE_LINES, matchesAny, PROGRESS_LINES } from './output-patterns';

/**
 * In characters, about ten times the average answer in production (run_command
 * 834 tokens, read_file 2,093, grep_files 1,919 on 2026-12-30): an ordinary
 * task needs no second call, only the few huge answers are cut. A second call
 * for the rest costs more than it saves, see tests/compat/compare.mjs.
 */
export const LIMITS = {
  /** What a command printed: both streams together. */
  output: 30_000,
  /** What a model asked to see: files, searches, listings, records, JSON, diffs. */
  answer: 80_000,
  /** All the text of one tool result in the engine's own tool loop. */
  loop: 8_000,
};

/** The limit for this caller. Below its hard limit by what JSON adds to a text. */
export function limitFor(context: NativeToolContext, limit: number): number {
  return Math.min(limit, Math.floor((context.resultLimit ?? Infinity) * 0.85));
}

const count = (n: number, what: string) => `${n.toLocaleString('en-US')} ${what}${n === 1 ? '' : 's'}`;
const lineCount = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
/** Room for the marks themselves. */
const MARKS = 500;

/** Beginning, middle and end: whole lines where that costs little, and no half characters. */
function split(text: string, head: number, tail: number): [string, string, string] {
  let from = Math.floor(head);
  let to = Math.ceil(text.length - tail);
  const line = text.lastIndexOf('\n', from - 1) + 1;
  if (line > from / 2) from = line;
  else if (/[\uD800-\uDBFF]/.test(text[from - 1])) from--;
  const next = text.indexOf('\n', to - 1) + 1;
  if (next && next - to < tail / 2) to = next;
  else if (/[\uDC00-\uDFFF]/.test(text[to])) to++;
  return [text.slice(0, from), text.slice(from, to), text.slice(to)];
}

/** A text with its middle left out. Masked first: half a credential is not recognised any more. */
export function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const safe = redactOutput(text);
  if (safe.length <= max) return safe;
  const room = Math.max(max - 50, 20);
  const [head, middle, tail] = split(safe, room * 0.6, room * 0.4);
  return `${head}[... ${count(middle.length, 'character')} left out ...]${tail}`;
}

/** As many of the first items as fit, at least one. */
export function fit<T>(items: T[], max: number): T[] {
  let size = 0;
  const end = items.findIndex((item) => (size += JSON.stringify(item).length + 1) > max);
  return end < 0 ? items : items.slice(0, Math.max(end, 1));
}

// ── Output of commands ───────────────────────────────────────────────────────

/** JSON, also one record per line, and diffs: read as a whole, and no line in them is noise. */
export function isData(text: string): boolean {
  if (/^(?:diff --git |\+\+\+ \S)/m.test(text.split('\n', 40).join('\n'))) return true;
  if (!/^\s*[[{]/.test(text)) return false;
  return [text, text.trimStart().split('\n', 1)[0]].some((json) => { try { return Boolean(JSON.parse(json)); } catch { return false; } });
}

/** What makes a line one of many: being progress, or being the same sentence again. Table rows and code are neither. */
function noise(line: string): string | undefined {
  if (matchesAny(PROGRESS_LINES, line) && !matchesAny(FAILURE_LINES, line)) return 'progress';
  return line.length < 500 && /[a-z]{3}/i.test(line) && line.trim().includes(' ') && !/[,;|\t{}]/.test(line) ? line : undefined;
}

/** Leaves out all but the last of five or more such lines in a row. */
function withoutNoise(text: string): string {
  if (isData(text)) return text;
  const lines = text.split('\n').flatMap((line) => {
    const updates = line.split(/\r(?!$)/);
    return updates.some((u) => matchesAny(PROGRESS_LINES, u)) ? updates : [line];
  });
  const kept: string[] = [];
  for (let i = 0, end; i < lines.length; i = end) {
    const kind = noise(lines[i]);
    for (end = i + 1; kind && end < lines.length && noise(lines[end]) === kind;) end++;
    if (end - i < 5) kept.push(...lines.slice(i, end));
    else kept.push(`[... ${count(end - i - 1, 'line')} like the next one left out ...]`, lines[end - 1]);
  }
  return kept.join('\n');
}

/** The lines of a part that is left out which say what failed, with the three that follow each. */
function failuresIn(part: string, max: number, firstLine?: number): string {
  const found: string[] = [];
  const seen = new Set<string>();
  let size = 0, follow = 0, missed = 0;
  part.split('\n').forEach((line, i) => {
    const failure = matchesAny(FAILURE_LINES, line);
    if (failure ? seen.has(line) : !line.trim() || follow <= 0) return;
    const row = (firstLine === undefined ? '' : `${firstLine + i}: `) + cutMiddle(line, 500);
    if (size + row.length > max) { if (failure) missed++; follow = 0; return; }
    follow = failure ? 3 : follow - 1;
    if (failure) seen.add(line);
    found.push(row);
    size += row.length + 1;
  });
  if (!found.length) return '';
  return `[... lines in that part that look like failures${missed ? `, and ${missed} more of them` : ''}: ...]\n${found.join('\n')}\n[... the output goes on after the part left out ...]\n`;
}

/**
 * Output of a command, already masked, cut to about `max` characters: its
 * beginning, what failed in the part left out, and most of all its end.
 * `whole` says where all of it is; `numbered` that line numbers are the same there.
 */
export function shortenOutput(text: string, max: number, whole: string, numbered = true): string {
  if (text.length <= max) return text;
  const tidy = withoutNoise(text);
  if (tidy.length <= max) return `[... only progress and repeated lines are left out below. ${whole} ...]\n${tidy}`;
  const room = Math.max(max - MARKS, 100);
  let [head, middle, tail] = split(tidy, room * 0.4, room * 0.6);
  let failures = failuresIn(middle, room);
  if (failures) {
    [head, middle, tail] = split(tidy, room * 0.25, room * 0.45);
    failures = failuresIn(middle, room * 0.3, numbered && tidy === text && head.endsWith('\n') ? lineCount(head) + 1 : undefined);
  }
  const mark = `[... ${count(lineCount(middle), 'line')} (${count(middle.length, 'character')}) left out here. ${whole} ...]`;
  return `${head}${mark}${head.endsWith('\n') || failures ? '\n' : ''}${failures}${tail}`;
}

// ── Records ──────────────────────────────────────────────────────────────────

const failed = (entry: any) => Boolean(entry && typeof entry === 'object'
  && (entry.error || /error|fail|fatal/i.test(`${entry.level ?? ''} ${entry.status ?? ''}`)));

/** The same record with long texts and long lists cut. Entries that report an error stay longest. */
function cutRecord(value: any, chars: number, entries: number): any {
  if (typeof value === 'string') return cutMiddle(value, chars);
  if (Array.isArray(value)) {
    const half = entries / 2;
    const out: any[] = [];
    let gap = 0, errors = 0;
    value.forEach((entry, i) => {
      if (i >= half && i < value.length - half && !(failed(entry) && errors++ < half)) { gap++; return; }
      if (gap) out.push(`[... ${gap} left out ...]`);
      gap = 0;
      out.push(cutRecord(entry, chars, entries));
    });
    return out;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutRecord(v, chars, entries)]));
  }
  return value;
}

/** For the `properties` of a tool that answers with {@link recordAnswer}. */
export const FULL = {
  full: { type: 'boolean', description: 'Return all of a very long answer.' },
};

/** The answer of a tool that returns records: whole, unless it is huge and a model did not ask for all of it. */
export function recordAnswer(payload: Record<string, any>, args: { full?: unknown }, context: NativeToolContext): NativeMcpResult {
  let text = JSON.stringify(payload);
  const max = limitFor(context, LIMITS.answer);
  if (isModelCaller(context) && args.full !== true && text.length > max) {
    const shortened = `All of it is ${count(text.length, 'character')}. What is missing here is marked "left out". `
      + (context.resultLimit ? 'Ask for less at a time to see it.' : 'Ask for less, or pass full: true to get it all.');
    for (const [chars, entries] of [[4000, 1000], [1000, 200], [400, 60], [200, 20], [100, 6]]) {
      text = JSON.stringify({ shortened, ...cutRecord(payload, chars, entries) });
      if (text.length <= max) break;
    }
    if (text.length > max) text = JSON.stringify({ shortened, start: cutMiddle(JSON.stringify(payload), max * 0.7) });
  }
  return { content: [{ type: 'text', text }] };
}
