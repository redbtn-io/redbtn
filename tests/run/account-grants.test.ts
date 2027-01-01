/**
 * What a run may do: its graph's declaration and a handed-in grant, never more
 * than the operator-managed `capabilityProfile` of the account it acts for.
 * The real `run()` of a build (`npm run build` first).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { graph, loadEngine, set, tool } from './_real-run';

const engine = loadEngine();
const { getCapabilityProfile } = engine.load('lib/run/contextLookup.js');
const accounts = engine.load('lib/accounts/account-doc.js');

let docs: Record<string, any>;
let seen: any[];
beforeEach(() => {
  docs = {};
  seen = [];
  accounts.loadAccountDoc = async (userId: string) => docs[userId] ?? null;
});
engine.probe('probe', (context) => { seen.push(getCapabilityProfile(context.state) ?? null); });

type Grant = [resource: string, actions: string, selector: string];
const profile = (...grants: Grant[]) => ({
  name: 'p',
  capabilities: grants.map(([resource, actions, selector]) => ({ resource, actions: actions.split(','), selector })),
});
const account = (...grants: Grant[]) => ({ capabilityProfile: profile(...grants) });
/** `resource:action,action@selector` of each grant, sorted. */
const grants = (p: any) => p && p.capabilities.map((c: any) => `${c.resource}:${[...c.actions].sort()}@${c.selector}`).sort();

const look = tool('probe');
const main = (declared?: object, steps = [look]) => graph('main', [steps], declared ? { capabilities: declared } : {});
const declared = profile(['exec', 'execute', '*'], ['state', 'read,write', '*']);

describe('account grants at run start', () => {
  it('gives no fail-closed resource to an account without grants, whatever the graph declares', async () => {
    docs.owner = { accountLevel: 0 };
    await engine.run([main(profile(
      ['exec', 'execute', '*'], ['computer', 'control', '*'], ['environment', 'write', '*'], ['workspace', 'execute', '*'],
      ['browser', 'control', '*'], ['device', 'control', '*'], ['state', 'read', '*'],
    ))]);
    expect(grants(seen[0])).toEqual(['state:read@*']);
  });

  it('keeps an unprofiled run of an account without grants as it was', async () => {
    await engine.run([main()]);
    expect(seen).toEqual([null]);
  });

  it('refuses a real run_command the account does not grant', async () => {
    const result = await engine.run([main(declared, [tool('run_command', { command: 'true', environmentId: 'env_a' })])]);
    expect(JSON.stringify([result.error, result.data])).toMatch(/does not allow execute on exec/);
  });

  it('intersects the declaration with the account grants', async () => {
    docs.owner = account(['exec', 'execute', 'env_a'], ['state', 'read', '*'], ['web', 'read', '*']);
    await engine.run([main(declared)]);
    expect(grants(seen[0])).toEqual(['exec:execute@env_a', 'state:read@*']);
  });

  it('uses the grants of the caller on a delegated run', async () => {
    docs.owner = account(['exec', 'execute', '*'], ['state', 'read,write', '*']);
    docs.caller = account(['state', 'read', 'caller/*']);
    await engine.run([main(declared)], { connectionIdentityUserId: 'caller' });
    expect(grants(seen[0])).toEqual(['state:read@caller/*']);
  });

  it('intersects declaration, engine override and account', async () => {
    docs.owner = account(['state', 'read', 'a*'], ['exec', 'execute', '*']);
    await engine.run([main(declared)], { capabilityProfileOverride: profile(['state', 'read,write', '*'], ['web', 'read', '*']) });
    expect(grants(seen[0])).toEqual(['state:read@a*']);
  });

  it('limits an unprofiled graph to the account and opens no fail-closed resource', async () => {
    docs.owner = account(['exec', 'execute', '*'], ['state', 'read', '*']);
    await engine.run([main()]);
    expect(grants(seen[0])).toEqual(['state:read@*']);
  });

  it('reads an exec wildcard of the account as covering declared workspace grants', async () => {
    docs.owner = account(['exec', 'execute', '*']);
    await engine.run([main(profile(['workspace', 'execute', 'ws_1']))]);
    expect(grants(seen[0])).toEqual(['workspace:execute@ws_1']);
  });

  it.each([['a text', 'everything'], ['no list', { name: 'x' }]])('grants nothing when the account profile is %s', async (_n, bad) => {
    docs.owner = { capabilityProfile: bad };
    await engine.run([main(declared)]);
    expect(grants(seen[0])).toEqual([]);
  });

  it('grants nothing when the account cannot be read', async () => {
    accounts.loadAccountDoc = async () => { throw new Error('down'); };
    await engine.run([main(declared)]);
    expect(grants(seen[0])).toEqual([]);
  });

  it('reads the grants again for every run', async () => {
    docs.owner = account(['exec', 'execute', '*']);
    await engine.run([main(declared)]);
    docs.owner = account(['state', 'read', '*']);
    await engine.run([main(declared)]);
    expect(seen.map(grants)).toEqual([['exec:execute@*'], ['state:read@*']]);
  });
});

describe('nested graphs never widen', () => {
  const call = (graphId: string, extra: object = {}) => ({ type: 'graph', config: { graphId, outputField: 'data.sub', ...extra } });
  const child = (graphId: string, declaredSub: object | undefined, steps: any[] = [look]) =>
    graph(graphId, [steps], declaredSub ? { capabilities: declaredSub } : {});
  const wide = profile(['exec', 'execute', '*'], ['state', 'read,write', '*']);

  it('keeps a trusted subgraph inside its parent', async () => {
    docs.owner = account(['exec', 'execute', '*'], ['state', 'read,write', '*']);
    await engine.run([main(profile(['exec', 'execute', 'env_a']), [call('sub')]), child('sub', wide)]);
    expect(grants(seen[0])).toEqual(['exec:execute@env_a']);
  });

  it('gives a subgraph of an unprofiled run no fail-closed resource', async () => {
    await engine.run([main(undefined, [call('sub')]), child('sub', wide)]);
    expect(grants(seen[0])).toEqual(['state:read,write@*']);
  });

  it.each([
    ['as is', {}],
    ['with mapped input', { inputMapping: { note: '{{state.data.runId}}' } }],
  ])('keeps a narrowed subgraph narrow in a graph it calls %s', async (_name, extra) => {
    docs.owner = account(['state', 'read,write', '*']);
    await engine.run([
      main(wide, [call('jail')]),
      child('jail', profile(['state', 'read', 'jail/*']), [call('inner', extra)]),
      child('inner', undefined),
    ]);
    expect(grants(seen[0])).toEqual(['state:read@jail/*']);
  });

  it('keeps a subgraph narrow when a step there rewrites its scope', async () => {
    docs.owner = account(['state', 'read,write', '*']);
    await engine.run([
      main(wide, [call('jail')]),
      child('jail', profile(['state', 'read', 'jail/*']), [set('data._capabilityScope', 'elsewhere'), look]),
    ]);
    expect(grants(seen[0])).toEqual(['state:read@jail/*']);
  });
});
