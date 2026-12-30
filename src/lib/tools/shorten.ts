/**
 * What a model gets when an answer is much longer than usual: everything that
 * is short (status, exit code, names), the lines and entries that report a
 * failure, and the beginning and end of the rest. What is left out is marked.
 * An answer within its limit is never touched, and a fixed step of a graph
 * never gets here: only callers with a model set `resultLimit`.
 */
import type { NativeToolContext } from './native-registry';

/** Characters of a tool result in the engine's own tool loop. */
export const LOOP_LIMIT = 8_000;
/** The same for an agent that calls the tools over MCP. */
export const AGENT_LIMIT = 80_000;

/**
 * Tools whose answer is shortened, all of which can be asked for less. Several
 * times their average answer in production (3,000 to 8,000 characters), so that
 * ordinary work needs no second call.
 */
const LIMITS: Record<string, number> = {
  run_command: 30_000,
  ssh_tail: 30_000,
  read_file: AGENT_LIMIT,
  grep_files: 30_000,
  list_dir: AGENT_LIMIT,
  get_run_logs: AGENT_LIMIT,
  get_stream_session: AGENT_LIMIT,
  list_stream_sessions: AGENT_LIMIT,
  list_documents: AGENT_LIMIT,
  list_libraries: AGENT_LIMIT,
  list_automations: AGENT_LIMIT,
  list_graphs: AGENT_LIMIT,
};

/** How long the answer of a tool may be, `Infinity` when nobody shortens it. */
export const limitFor = (tool: string, context: NativeToolContext | undefined): number =>
  (context?.resultLimit && LIMITS[tool] ? Math.min(context.resultLimit, LIMITS[tool]) : Infinity);

/** For a model, when the environment itself did not hand over all that a command printed. */
export const LOST = 'The environment did not keep all of this output, and what is missing is not marked. Where running it again is safe, print less: filter it, or write it to a file and read parts of that.';

/** Lines of test runners, compilers, package managers and shells that say what went wrong. */
const FAILURE = new RegExp([
  /^\s*(?:FAIL|FAILED|FATAL|ERROR|PANIC)\b/,
  /^\s*(?:✗|✘|✕|×|●)\s+\S/,
  /^\s*(?:not ok\b|--- FAIL:|npm (?:ERR!|error)(?:\s|$)|E\s{2,}\S|! \[(?:remote )?rejected\])/,
  /^\s*(?:Traceback \(most recent call last\)|[Pp]anic:|[Ff]atal:|Caused by:|thread '.*' panicked|Segmentation fault|Killed$)/,
  /^\s*(?:Uncaught |Unhandled |\[)?(?:[A-Z][\w.]*)?(?:Error|Exception)(?: \[\w+\])?\]?:/,
  /(?:^|[\s:)\]])(?:[Ff]atal |[Ii]nternal )?(?:[Ee]rror|ERROR)(?:\s+[A-Z]+\d+|\[\w+\])?:/,
  /^\s*\d+:\d+\s+error\s/,
  /^\S+\.go:\d+:\d+: /,
  /\b[1-9]\d* (?:tests? |suites? )?(?:failed|failures?|errors?)\b/,
  /\b(?:command not found|No such file or directory|[Pp]ermission denied|Cannot find module|Module not found|[Oo]ut of memory)\b/,
  /\b(?:exited with (?:code|status)|exit (?:code|status)):? [1-9]/,
  /^(?:CONFLICT \(|Automatic merge failed)/,
].map((pattern) => pattern.source).join('|'));
/** What an image build puts before each line of a command. */
const BUILD_PREFIX = /^#\d+ (?:\d+\.\d+ )?/;
/** An entry of a list that reports a failure, as JSON. */
const FAILED_ENTRY = /"error":(?!null|false|""|\{\}|\[\])|"(?:level|status|severity)":"[^"]*(?:error|fail|fatal)/i;
/** Colours, cursor movement, window titles. */
// eslint-disable-next-line no-control-regex
const TERMINAL = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)/g;

/** Length in the final answer, where a line break or a quote takes two characters. */
const size = (value: unknown): number => (JSON.stringify(value) ?? '').length;
const count = (n: number, what: string) => `${n.toLocaleString('en-US')} ${what}${n === 1 ? '' : 's'}`;

/** One long line: its beginning and its end. */
function cutLine(line: string, max: number): string {
  if (size(line) <= max) return line;
  const room = Math.max(max - 60, 0) * (line.length / size(line));
  let from = Math.floor(room * 0.4);
  let to = line.length - Math.floor(room * 0.6);
  // No half characters.
  if (/[\uDC00-\uDFFF]/.test(line[from] ?? '')) from--;
  if (/[\uDC00-\uDFFF]/.test(line[to] ?? '')) to++;
  return `${line.slice(0, Math.max(from, 0))}[... ${count(to - from, 'character')} left out ...]${line.slice(to)}`;
}

/** The items that fit: first those that failed with the `after` that follow them, then the beginning, then the end. */
function choose<T>(items: T[], max: number, failed: (item: T) => boolean, after: number, mark: (left: T[]) => T): T[] {
  const kept = new Set<number>();
  let room = max;
  const take = (i: number, leave: number): boolean => {
    if (kept.has(i)) return true;
    const left = room - size(items[i]);
    if (left < leave) return false;
    room = left;
    kept.add(i);
    return true;
  };
  items.forEach((item, i) => {
    if (failed(item)) for (let j = i; j <= i + after && j < items.length && take(j, max * 0.7); j++);
  });
  const end = room * 0.6;
  for (let i = 0; i < items.length && take(i, end); i++);
  for (let i = items.length - 1; i >= 0 && take(i, 0); i--);
  if (!kept.size) kept.add(0);

  const chosen: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const from = i;
    while (i < items.length && !kept.has(i)) i++;
    if (i > from) chosen.push(mark(items.slice(from, i)));
    if (i < items.length) chosen.push(items[i]);
  }
  return chosen;
}

function cutText(text: string, max: number): string {
  if (size(text) <= max) return text;
  const all = text.replace(TERMINAL, '').split('\n');
  const lines = all.map((line) => cutLine(line, max / Math.min(all.length, 4)));
  if (size(lines.join('\n')) <= max) return lines.join('\n');
  const seen = new Set<string>();
  // The start of a line is enough, so that a file in one line costs nothing.
  const failed = (line: string) => FAILURE.test(line.slice(0, 1000).replace(BUILD_PREFIX, '')) && !seen.has(line) && Boolean(seen.add(line));
  return choose(lines, max, failed, 3, (left) => `[... ${count(left.length, 'line')} (${count(left.join('\n').length, 'character')}) left out ...]`).join('\n');
}

/** The same value with every text and every list in it cut to `max`. */
function cutValue(value: unknown, max: number): unknown {
  if (typeof value === 'string') return cutText(value, max);
  if (Array.isArray(value)) {
    if (size(value) <= max) return value;
    const items = value.map((item) => cutValue(item, (max * 0.8) / Math.min(value.length, 4)));
    const failed = (item: unknown) => FAILED_ENTRY.test(JSON.stringify(item) ?? '');
    return choose(items, max, failed, 0, (left) => `[... ${left.length.toLocaleString('en-US')} left out ...]`);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, cutValue(inner, max)]));
  }
  return value;
}

/** A final answer cut to `max` characters. JSON stays JSON, and as much is kept as fits. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const shortened = `The whole answer has ${count(text.length, 'character')}, too many for one answer. What is missing is marked "left out". To see it ask again for less: a filter, an offset or a limit.`;
  const ways = [(each: number) => `[${shortened}]\n${cutText(text, each)}`];
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object') {
      ways.unshift((each) => {
        const cut = cutValue(value, each) as Record<string, unknown>;
        if (Array.isArray(cut)) return JSON.stringify(cut);
        return JSON.stringify({ shortened, ...cut, ...(typeof cut.truncated === 'boolean' ? { truncated: true } : {}) });
      });
    }
  } catch { /* not JSON */ }
  for (const way of ways) {
    let best: string | undefined;
    for (let low = 0, high = max; high - low > max / 100;) {
      const each = (low + high) / 2;
      const answer = way(each);
      if (answer.length <= max) [best, low] = [answer, each];
      else high = each;
    }
    if (best) return best;
  }
  return text.slice(0, max);
}
