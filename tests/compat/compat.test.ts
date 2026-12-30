/**
 * What worked in 0.0.354-alpha works the same way now.
 *
 * Every native tool in ten kinds of context, and the jobs of today, played
 * against a world in memory (`world.ts`). `recorded.json` holds what that
 * release answered and sent; this build must do the same, except for the cases
 * in CHANGED, which say what is different and why.
 *
 * Needs `npm run build`; CI builds first and must not skip. To record again:
 *   npm pack @redbtn/redbtn@0.0.354-alpha   (unpack it below this repository)
 *   COMPAT_RECORD=<path to package/dist> npx vitest run tests/compat
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DIST } from '../run/_real-run';
import { callTool, KINDS, WAY_CALLS, WAYS } from './calls';
import { jobs } from './jobs';
import { openWorld, steady } from './world';

const RECORD = process.env.COMPAT_RECORD;
const FILE = path.resolve(__dirname, 'recorded.json');
const dist = RECORD || process.env.COMPAT_DIST || DIST;

/** Cases that answer differently on purpose: why, the places that differ, and what must be true now. */
const CHANGED: Record<string, { why: string; at: RegExp; now?: (outcome: any) => boolean }> = {
  'job: a graph that uses names of its own': { why: 'no tool signs in with, or sees, a field the graph calls authToken', at: /\/(authToken|authorization|resultLength): / },
  'job: a graph that stores a card in data.runId': { why: 'tools are counted for the run, not for the card', at: /^\/sent\/\d+\/2\/(runId|idempotencyKey): "card-7/ },
  'job: a private desktop and a card in data.runId': { why: 'the second call works too', at: /./, now: ({ result }) => result.status === 'completed' && result.data.later.status === 'ready' },
  'private_desktop in a run whose steps wrote other ids': { why: 'the same', at: /./, now: ({ answer }) => answer.content[0].status === 'ready' },
  'job: loops and branches': { why: 'a loop does not report the run id as written by it', at: /\/updatedFields: without runId$/ },
  'job: a loop of a run for its caller': { why: 'nor the caller', at: /\/updatedFields: without (runId|callerUserId)$/ },
  'job: a run that continues another': { why: 'the snapshot of the earlier run leaves its _secrets out', at: /\/previousRun\/(newTrigger|state\/data\/input)\/_secrets: .* -> undefined$/ },
  'job: a list in data.options': { why: 'a subgraph gets the list, not an object made of it', at: /\/(options|resultLength): / },
};

/** Long texts by their beginning and a fingerprint, so the record stays readable. */
const short = (value: any): any => typeof value === 'string'
  ? value.length > 300 ? `${value.slice(0, 120)}… ${value.length} ${createHash('sha256').update(value).digest('hex').slice(0, 16)}` : value
  : Array.isArray(value) ? value.map(short)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, short(v)])) : value;

/** The answers are JSON in a text block: opened, so that a difference has a place. */
const opened = (answer: any) => {
  const text = answer?.content?.[0]?.text;
  if (typeof text !== 'string') return answer;
  try { return { ...answer, content: [JSON.parse(text), ...answer.content.slice(1)] }; } catch { return answer; }
};

const names = (list: any) => Array.isArray(list) && list.length > 0 && list.every((x) => typeof x === 'string');

function differences(was: any, now: any, at = ''): string[] {
  if (names(was) && names(now) && was.length !== now.length) {
    return [...was.filter((x: string) => !now.includes(x)).map((x: string) => `${at}: without ${x}`), ...now.filter((x: string) => !was.includes(x)).map((x: string) => `${at}: with ${x}`)];
  }
  if (was && now && typeof was === 'object' && typeof now === 'object' && Array.isArray(was) === Array.isArray(now)) {
    return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap((k) => differences(was[k], now[k], `${at}/${k}`));
  }
  return JSON.stringify(was) === JSON.stringify(now) ? [] : [`${at}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`];
}

const current: Record<string, any> = {};
/** The file holds every outcome once: `cases` says which one belongs to which case. */
const file = !RECORD && existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { cases: {}, outcomes: [] };
const recorded: Record<string, any> = Object.fromEntries(Object.entries<number>(file.cases).map(([name, i]) => [name, file.outcomes[i]]));
// The recorded "state" search has six tool descriptors wherever discovery is
// allowed. Only state_patch, state_atomic and set_global_state gain a field.
const MODEL_KINDS = new Set([
  'a command line agent of a run',
  'a voice session',
  'a voice session with few rights',
]);
const succeeded = (caseName: string) => Boolean(recorded[caseName] && !recorded[caseName].answer?.isError && !recorded[caseName].answer?.threw);

for (const kind of Object.keys(KINDS)) {
  const list = `list_available_tools in ${kind}`;
  if (recorded[list]?.answer?.content?.[0]?.tools?.[2]?.name === 'get_recent_runs') {
    CHANGED[list] = {
      why: 'get_recent_runs describes caller-wide recent activity, and get_stream_session / list_automations / get_run now have one-sentence descriptions naming the shortest path',
      at: /^\/answer\/content\/0\/tools\/(2|19|20|22)\/description: /,
      now: ({ answer }) =>
        answer.content[0].tools[2].description.includes('recent activity') &&
        answer.content[0].tools[19].description.includes('compact') &&
        answer.content[0].tools[20].description.includes('compact') &&
        answer.content[0].tools[22].description.includes('compact'),
    };
  }
  const name = `search_tools in ${kind}`;
  if (recorded[name]?.answer?.content?.[0]?.results?.length) {
    CHANGED[name] = {
      why: 'search results include the effect of each non-read tool',
      at: /^\/answer\/content\/0\/results\/(0|1|4)\/effect: undefined -> "destroy"$/,
      now: ({ answer }) => [0, 1, 4].every(i => answer?.content?.[0]?.results?.[i]?.effect === 'destroy'),
    };
  }

  // Step 1: incremental ssh_tail reads new bytes since last look and tracks file sizes.
  if (succeeded(`ssh_tail in ${kind}`)) {
    CHANGED[`ssh_tail in ${kind}`] = {
      why: 'ssh_tail now reads incrementally by byte offset and tracks stdout/stderr byte sizes (TAG_SIZES)',
      at: /^\/sent\/5\/2: /,
      now: ({ sent }) => String(sent?.[5]?.[2] ?? '').includes('if [ -f /tmp/job_<id> ]; then sz=$(wc -c'),
    };
  }

  // Step 2: sensible FS limits, default ignored folders, and compact model list_dir entries.
  if (recorded[`read_file in ${kind}`]?.answer?.content?.[0]?.limit === 2000) {
    CHANGED[`read_file in ${kind}`] = {
      why: 'read_file default line limit lowered from 2000 to 200',
      at: /^\/answer\/content\/0\/limit: 2000 -> 200$/,
      now: ({ answer }) => answer?.content?.[0]?.limit === 200,
    };
  }
  if (succeeded(`grep_files in ${kind}`)) {
    CHANGED[`grep_files in ${kind}`] = {
      why: 'grep_files now excludes noisy dirs (node_modules/.git/dist/...) by default and uses a lower default match cap (30)',
      at: /^\/sent\/5\/2: /,
      now: ({ sent }) => String(sent?.[5]?.[2] ?? '').includes('-m 31'),
    };
  }
  if (succeeded(`glob in ${kind}`)) {
    CHANGED[`glob in ${kind}`] = {
      why: 'glob now filters out noisy dirs (node_modules/.git/dist/...) on the remote side by default',
      at: /^\/sent\/4\/2: /,
      now: ({ sent }) => String(sent?.[4]?.[2] ?? '').includes('shopt -s globstar dotglob') && String(sent?.[4]?.[2] ?? '').includes('… 307 '),
    };
  }

  // Model-only compact defaults (fixed graph/automation steps and hub routes stay identical).
  if (!MODEL_KINDS.has(kind)) continue;

  if (succeeded(`list_dir in ${kind}`)) {
    CHANGED[`list_dir in ${kind}`] = {
      why: 'list_dir returns compact entry names by default for model callers (details: true for stat objects)',
      at: /^\/answer\/content\/0\/entries\/0: /,
      now: ({ answer }) => answer?.content?.[0]?.entries?.[0] === 'a.txt',
    };
  }
  if (succeeded(`list_stream_sessions in ${kind}`)) {
    CHANGED[`list_stream_sessions in ${kind}`] = {
      why: 'list_stream_sessions returns compact summaries with default limit 20 for model callers (full: true for raw docs)',
      at: /^(\/answer\/content\/0\/(total|note)|\/sent\/1\/2): /,
      now: ({ answer, sent }) => String(sent?.[1]?.[2] ?? '').includes('limit=20') && typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`get_stream_session in ${kind}`)) {
    CHANGED[`get_stream_session in ${kind}`] = {
      why: 'get_stream_session returns compact summary with note for model callers (full: true for full doc)',
      at: /^\/answer\/content\/0\/note: /,
      now: ({ answer }) => typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`list_documents in ${kind}`)) {
    CHANGED[`list_documents in ${kind}`] = {
      why: 'list_documents returns compact entries (without createdAt) with default limit 20 for model callers (full: true for full entries)',
      at: /^(\/answer\/content\/0\/(documents\/0\/createdAt|note)|\/sent\/0\/2): /,
      now: ({ answer, sent }) =>
        String(sent?.[0]?.[2] ?? '').includes('limit=20') &&
        answer?.content?.[0]?.documents?.[0]?.createdAt === undefined &&
        typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`list_libraries in ${kind}`)) {
    CHANGED[`list_libraries in ${kind}`] = {
      why: 'list_libraries returns compact summaries (omitting empty description) with total/note for model callers',
      at: /^\/answer\/content\/0\/(libraries\/0\/description|total|note): /,
      now: ({ answer }) => answer?.content?.[0]?.libraries?.[0]?.description === undefined && typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`list_automations in ${kind}`)) {
    CHANGED[`list_automations in ${kind}`] = {
      why: 'list_automations returns compact summaries (omitting tags/triggers) with default limit 20 for model callers',
      at: /^(\/answer\/content\/0\/(automations\/0\/(tags|triggers)|total|note)|\/sent\/0\/2): /,
      now: ({ answer, sent }) =>
        String(sent?.[0]?.[2] ?? '').includes('limit=20') &&
        answer?.content?.[0]?.automations?.[0]?.triggers === undefined &&
        typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`list_graphs in ${kind}`)) {
    CHANGED[`list_graphs in ${kind}`] = {
      why: 'list_graphs returns compact summaries (omitting empty/false metadata) with default limit 25 for model callers',
      at: /^(\/answer\/content\/0\/(graphs\/0\/(description|isOwned|isSystem)|total|note)|\/sent\/0\/2): /,
      now: ({ answer, sent }) =>
        String(sent?.[0]?.[2] ?? '').includes('limit=25') &&
        answer?.content?.[0]?.graphs?.[0]?.description === undefined &&
        typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`get_graph in ${kind}`)) {
    CHANGED[`get_graph in ${kind}`] = {
      why: 'get_graph returns compact summary (nodeCount/edgeCount/note, omitting layout/node configs) for model callers',
      at: /^\/answer\/content\/0\/(graph\/(nodeCount|edgeCount)|note): /,
      now: ({ answer }) => answer?.content?.[0]?.graph?.nodeCount === 0 && typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`get_run in ${kind}`)) {
    CHANGED[`get_run in ${kind}`] = {
      why: 'get_run returns compact run summary (omitting raw payload fields into omittedFields) for model callers',
      at: /^\/answer\/content\/0\/(run\/|omittedFields|note)/,
      now: ({ answer }) =>
        answer?.content?.[0]?.run?.runId === 'run-9' &&
        Array.isArray(answer?.content?.[0]?.omittedFields) &&
        typeof answer?.content?.[0]?.note === 'string',
    };
  }
  if (succeeded(`get_run_logs in ${kind}`)) {
    CHANGED[`get_run_logs in ${kind}`] = {
      why: 'get_run_logs returns compact log lines with default limit 40 and note for model callers',
      at: /^\/answer\/content\/0\/(limit|note): /,
      now: ({ answer }) => answer?.content?.[0]?.limit === 40 && typeof answer?.content?.[0]?.note === 'string',
    };
  }
}
const keep = (name: string, outcome: any) => { current[name] = short(steady(outcome)); };

/** What is wrong with a case, if anything. */
function complaints(name: string): string[] {
  if (RECORD) return [];
  const found = differences(recorded[name], current[name]);
  const change = CHANGED[name];
  if (change && !found.length) return [`${name}: is listed as changed (${change.why}) but is the same`];
  if (change?.now && !change.now(current[name])) return [`${name}: ${change.why}, but it does not`, ...found];
  return found.filter((d) => !change?.at.test(d)).map((d) => `${name} ${d}`);
}

describe.skipIf(!existsSync(dist) && !process.env.CI)('compared with 0.0.354-alpha', () => {
  let world: ReturnType<typeof openWorld>;
  beforeAll(() => {
    if (!process.env.COMPAT_LOUD) for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) console[m] = () => {};
    world = openWorld(dist);
  });

  it('every tool, in every kind of context', { timeout: 240_000 }, async () => {
    const tools = world.engine.native.listTools().filter((t: any) => t.server !== 'test');
    const idle: string[] = [];
    for (const tool of tools) {
      let reached = false;
      for (const [kind, k] of Object.entries(KINDS)) {
        const { answer, sent } = await callTool(world, tool, k);
        keep(`${tool.name} in ${kind}`, { answer: opened(answer), sent });
        // Reached its handler: it answered, or asked somebody other than the audit.
        reached ||= (!answer?.isError && !answer?.threw) || sent.some((s) => !/exec-attempts|denials/.test(String(s[2])));
      }
      if (!reached) idle.push(tool.name);
    }
    expect(tools.length).toBeGreaterThanOrEqual(209);
    expect(idle).toEqual([]);
    expect(Object.keys(current).flatMap(complaints)).toEqual([]);
  });

  it('every way to a tool', { timeout: 60_000 }, async () => {
    const wrong: string[] = [];
    for (const [way, go] of Object.entries(WAYS)) for (const [kind, k] of Object.entries(KINDS)) for (const [i, [tool, args]] of WAY_CALLS.entries()) {
      const name = `${way}: ${tool} ${i} in ${kind}`;
      keep(name, await callTool(world, { name: tool }, k, (context) => go(world.engine, tool, args, context)));
      wrong.push(...complaints(name));
    }
    expect(wrong).toEqual([]);
  });

  it('the jobs of today', { timeout: 120_000 }, async () => {
    const wrong: string[] = [];
    for (const [name, job] of Object.entries(jobs(world))) {
      const { answer, sent } = await world.watch(name.includes('caller') ? 'u-2' : 'u-1', job);
      const { redis: _r, metadata: _m, ...result } = answer ?? {};
      const events = answer?.events?.filter((e: any) => !e.event).map(({ output: _o, state: _s, input: _i, errorStack: _e, ...event }: any) => event);
      delete result.events;
      keep(`job: ${name}`, { result, events, sent });
      expect(sent.map(([kind]) => kind), name).toContain('usage'); // counted, so also compared
      wrong.push(...complaints(`job: ${name}`));
    }
    expect(wrong).toEqual([]);
  });

  it('nothing recorded is missing', () => {
    if (!RECORD) return expect(Object.keys(recorded).filter((name) => !(name in current))).toEqual([]);
    const outcomes = [...new Set(Object.values(current).map((v) => JSON.stringify(v)))];
    const cases = Object.entries(current).map(([name, v]) => `${JSON.stringify(name)}: ${outcomes.indexOf(JSON.stringify(v))}`);
    writeFileSync(FILE, `{"cases": {\n${cases.join(',\n')}\n}, "outcomes": [\n${outcomes.join(',\n')}\n]}\n`);
  });
});
