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
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DIST } from '../run/_real-run';
import { callTool, KINDS, WAY_CALLS, WAYS } from './calls';
import { jobs } from './jobs';
import { openWorld, steady } from './world';

const RECORD = process.env.COMPAT_RECORD;
const FILE = path.resolve(__dirname, 'recorded.json');
const dist = RECORD || process.env.COMPAT_DIST || DIST;

const RECORD_OF_BEFORE = 'How the earlier run ended is recorded: get_recent_runs with {"runId": "run-before", "includeOutput": true} '
  + 'gives its status and error, where unsaved work was saved, and the runs it was waiting for with how each ended. ';

/**
 * Cases that answer differently on purpose: why, the places that differ, and what must be true now (`whole` has the
 * long texts in full). `added`: requests that are new, by their number in `sent`. Each must be there exactly so, and
 * everything else is compared without them.
 */
const CHANGED: Record<string, { why: string; at?: RegExp; now?: (outcome: any, whole: any) => boolean; added?: Record<number, any[]> }> = {
  'job: a graph that uses names of its own': { why: 'no tool signs in with, or sees, a field the graph calls authToken', at: /\/(authToken|authorization|resultLength): / },
  'job: a graph that stores a card in data.runId': { why: 'tools are counted for the run, not for the card', at: /^\/sent\/\d+\/2\/(runId|idempotencyKey): "card-7/ },
  'job: a private desktop and a card in data.runId': { why: 'the second call works too', at: /./, now: ({ result }) => result.status === 'completed' && result.data.later.status === 'ready' },
  'private_desktop in a run whose steps wrote other ids': { why: 'the same', at: /./, now: ({ answer }) => answer.content[0].status === 'ready' },
  'job: loops and branches': { why: 'a loop does not report the run id as written by it', at: /\/updatedFields: without runId$/ },
  'job: a loop of a run for its caller': { why: 'nor the caller', at: /\/updatedFields: without (runId|callerUserId)$/ },
  'job: a run that continues another': {
    why: 'the snapshot of the earlier run leaves its _secrets out, and the notice says how to read what that run did',
    at: /\/previousRun\/(newTrigger|state\/data\/input)\/_secrets: .* -> undefined$|^\/sent\/\d+\/3\/3\/1: "\[INTERRUPT NOTICE\] /,
    now: (_, { sent }) => {
      const notices = sent.filter(([kind]: string[]) => kind === 'model').map((call: any) => call[3][3][1]);
      return notices.length === 2 && notices.every((text: string) => text.startsWith('[INTERRUPT NOTICE] ') && text.includes(RECORD_OF_BEFORE));
    },
  },
  'job: a run inside a given grant': {
    why: 'the run writes down which run it waits for, and how that one ended',
    added: {
      34: ['db', 'runEvents', 'updateOne', { runId: 'run-job-12' }, { $push: { waitedFor: { runId: 'run_1796083200000_ijepmtij6', status: 'running' } } }],
      49: ['db', 'runEvents', 'updateOne', { runId: 'run-job-12', 'waitedFor.runId': 'run_1796083200000_ijepmtij6' }, { $set: { 'waitedFor.$.status': 'completed' } }],
    },
  },
  'job: a list in data.options': { why: 'a subgraph gets the list, not an object made of it', at: /\/(options|resultLength): / },
  // The first tool of the run that needs the model config reads it, and the others use what it read.
  'synthesize_speech in a run': {
    why: 'speech synthesis reads the configured provider, model and voice before its first request',
    added: { 0: ['db', 'engineConfig', 'findOne', { _id: 'models' }, { maxTimeMS: 2000 }] },
  },
  'tts_synthesize in a run': {
    why: 'synthesize_speech has read the model config before; the request to Gemini is the same',
    at: /^\/sent\//,
    now: ({ sent }) => !differences(recorded['tts_synthesize in a run'].sent.slice(1), sent).length,
  },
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
for (const kind of Object.keys(KINDS)) {
  const list = `list_available_tools in ${kind}`;
  if (recorded[list]?.answer?.content?.[0]?.tools?.[2]?.name === 'get_recent_runs') {
    CHANGED[list] = {
      why: 'get_recent_runs now describes caller-wide recent activity',
      at: /^\/answer\/content\/0\/tools\/2\/description: /,
      now: ({ answer }) => answer.content[0].tools[2].description.includes('recent activity'),
    };
  }
  if (recorded[`ssh_tail in ${kind}`]?.answer.content[0].success) {
    CHANGED[`ssh_tail in ${kind}`] = {
      why: 'a failed read ends the script; running is more than a process number; a job without an exit code is explained; the record of an ended job has its number where 0.0.358-alpha does not signal it',
      at: /^(\/sent\/\d+\/2: .*exec bash -c|\/sent\/\d+\/4: .*\\"status\\":\\"exited\\",\\"pid\\":4242,.* -> (?!.*\\"pid\\").*,\\"endedPid\\":4242\}"$|\/answer\/content\/0\/note: undefined -> "The job is gone and left no exit code)/,
    };
  }
  if (recorded[`ssh_run_async in ${kind}`]?.answer.content[0].success) {
    CHANGED[`ssh_run_async in ${kind}`] = {
      why: 'a job has a process group of its own, and is noted for its user and its run; the answer is the same',
      at: /^\/sent\/\d+(\/2: .*exec bash -c|\/4: .*jobId.* -> .*userId|: undefined -> \["redis","(hset|expire)","run:run-1:jobs")/,
    };
  }
  if (recorded[`ssh_kill in ${kind}`]?.answer.content[0].success) {
    CHANGED[`ssh_kill in ${kind}`] = {
      why: 'the whole job is ended, and the answer says what is gone and what is not',
      at: /^(\/sent\/\d+(\/2: .*exec bash -c|\/4: .*jobId)|\/answer\/content\/0\/(gone|ended|remaining|exitCode|note|processWasRunning): )/,
      now: ({ answer }) => answer.content[0].ok && answer.content[0].gone && answer.content[0].exitCode === 143 && answer.content[0].terminatedAt,
    };
  }
  if (recorded[`list_automations in ${kind}`]?.answer?.content?.[0]?.automations) {
    CHANGED[`list_automations in ${kind}`] = { why: 'a list is for choosing one, the rest is in get_automation', at: /^\/answer\/content\/0\/automations\/0\/(tags|triggers|triggerTypes): / };
  }
  const name = `search_tools in ${kind}`;
  if (!recorded[name]?.answer?.content?.[0]?.results?.length) continue;
  CHANGED[name] = {
    why: 'search results include the effect of each non-read tool',
    at: /^\/answer\/content\/0\/results\/(0|1|4)\/effect: undefined -> "destroy"$/,
    now: ({ answer }) => [0, 1, 4].every(i => answer?.content?.[0]?.results?.[i]?.effect === 'destroy'),
  };
}
/**
 * Requests to a computer now say which agent sent them, for the log of an administered one, and the
 * check before them says from which subgraphs or voice session. Only in what is sent, never in an answer.
 */
const WHO = /^\/sent\/\d+\/[34]\/(_by: undefined -> \{"name":"[^"]+","via":"agent"\}|subgraphs: undefined -> \[.*\]|streamSessionId: undefined -> (null|"[^"]+"))$/;
const whole: Record<string, any> = {};
const keep = (name: string, outcome: any) => {
  const all = steady(outcome);
  current[name] = short(all);
  if (CHANGED[name]?.now) whole[name] = all;
};

/** What is wrong with a case, if anything. */
function complaints(name: string): string[] {
  if (RECORD) return [];
  const change = CHANGED[name];
  const { added = {} } = change ?? {};
  const sent = current[name].sent.filter((entry: any, i: number) => !(i in added) || differences(added[i], entry).length);
  const found = differences(recorded[name], { ...current[name], sent }).filter((d) => !WHO.test(d));
  if (change?.at && !found.length) return [`${name}: is listed as changed (${change.why}) but is the same`];
  const missing = current[name].sent.length - sent.length !== Object.keys(added).length;
  if (missing || (change?.now && !change.now(current[name], whole[name]))) return [`${name}: ${change.why}, but it does not`, ...found];
  return found.filter((d) => !change?.at?.test(d)).map((d) => `${name} ${d}`);
}

describe.skipIf(!existsSync(dist) && !process.env.CI)('compared with 0.0.354-alpha', () => {
  let world: ReturnType<typeof openWorld>;
  beforeAll(() => {
    if (!process.env.COMPAT_LOUD) for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) console[m] = () => {};
    world = openWorld(dist);
  });
  beforeEach(() => world.restart()); // also before a test is repeated: runs of the first attempt would be resumed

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
