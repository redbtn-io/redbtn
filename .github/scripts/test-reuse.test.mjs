import assert from 'node:assert/strict';
import test from 'node:test';
import { findProof } from './test-reuse.mjs';

const repo = 'redbtn-io/redbtn';
const now = Date.parse('2026-12-31T12:00:00Z');
const head = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const passed = { status: 'completed', conclusion: 'success' };

function fixture() {
  const run = {
    ...passed, id: 42, run_attempt: 1, event: 'pull_request', created_at: new Date(now).toISOString(),
    path: '.github/workflows/ci.yml', repository: { full_name: repo },
    head_repository: { full_name: repo }, head_sha: head,
  };
  const jobs = [1, 2].map(i => ({
    ...passed, name: `Tests (${i} of 2)`, steps: [{ ...passed, name: 'Test tree ' + tree }],
  }));
  const responses = new Map([
    ['actions/workflows/ci.yml/runs?status=success&per_page=20', { workflow_runs: [run] }],
    ['git/commits/' + head, { sha: head, tree: { sha: tree } }],
    ['actions/runs/42/attempts/1/jobs?per_page=100', { jobs, total_count: jobs.length }],
  ]);
  const input = {
    repo, runId: 43, now, tree, count: 2,
    get: async path => responses.get(path),
  };
  return { run, jobs, input, responses };
}

test('a green PR tested the same tree under a different commit', async () => {
  assert.equal(await findProof(fixture().input), 42);
});

test('a full beta run is also evidence', async () => {
  const { input, run } = fixture();
  Object.assign(run, { event: 'push', head_branch: 'beta' });
  assert.equal(await findProof(input), 42);
});

for (const [reason, changes] of Object.entries({
  failed: { conclusion: 'failure' },
  cancelled: { conclusion: 'cancelled' },
  incomplete: { status: 'in_progress' },
  fork: { head_repository: { full_name: 'someone/redbtn' } },
  stale: { created_at: '2026-12-23T12:00:00Z' },
  future: { created_at: '2027-01-01T12:00:00Z' },
  unrelated: { path: '.github/workflows/release.yml' },
  'unknown attempt': { run_attempt: null },
  current: { id: 43 },
})) {
  test('rejects ' + reason + ' run', async () => {
    const { input, run } = fixture();
    Object.assign(run, changes);
    assert.equal(await findProof(input), undefined);
  });
}

test('only a complete successful rerun is evidence', async () => {
  const { input, run, responses, jobs } = fixture();
  run.run_attempt = 2;
  const path = 'actions/runs/42/attempts/2/jobs?per_page=100';
  responses.set(path, { jobs: jobs.slice(1), total_count: 1 });
  assert.equal(await findProof(input), undefined);
  responses.set(path, { jobs, total_count: 2 });
  assert.equal(await findProof(input), 42);
});

test('PR head matches but the tested merge tree differs', async () => {
  const { input, jobs } = fixture();
  for (const job of jobs) job.steps[0].name = 'Test tree ' + 'f'.repeat(40);
  assert.equal(await findProof(input), undefined);
});

test('reused, incomplete, skipped or cancelled shards cannot prove a new run', async () => {
  for (const change of [
    jobs => jobs.splice(0), jobs => jobs.pop(),
    jobs => { jobs[0].conclusion = 'cancelled'; },
    jobs => { jobs[1].steps[0].conclusion = 'skipped'; },
  ]) {
    const { input, jobs } = fixture();
    change(jobs);
    assert.equal(await findProof(input), undefined);
  }
});

test('no answer from GitHub', async () => {
  const { input } = fixture();
  input.get = async () => { throw Error('timeout'); };
  assert.equal(await findProof(input), undefined);
});

// Only the manifest blob IDs change. A subtree ID covers all files below it.
function bump(edit = () => {}) {
  const { input, responses } = fixture();
  input.tree = 'c'.repeat(40);
  let id = 0;
  for (const sha of [tree, input.tree]) {
    const version = sha === tree ? '1.0.0' : '1.0.1-alpha';
    const pkg = { name: 'engine', version, scripts: { test: 'vitest run' } };
    const lock = { version, packages: { '': { version }, 'node_modules/lib': { version: '1.0.0' } } };
    const source = { path: 'src', type: 'tree', mode: '040000', sha: 'd'.repeat(40) };
    if (sha === input.tree) edit({ pkg, lock, source });
    const entries = [source];
    for (const [path, data] of [['package.json', pkg], ['package-lock.json', lock]]) {
      const blob = String(++id).repeat(40);
      const content = Buffer.from(JSON.stringify(data, null, 2) + '\n').toString('base64');
      responses.set('git/blobs/' + blob, { sha: blob, encoding: 'base64', content });
      entries.push({ path, mode: '100644', type: 'blob', sha: blob });
    }
    responses.set('git/trees/' + sha, { sha, truncated: false, tree: entries });
  }
  return { input, responses };
}

test('only version and the npm lockfile root versions changed', async () => {
  assert.equal(await findProof(bump().input), 42);
});

for (const [reason, edit] of Object.entries({
  'one line of source': ({ source }) => { source.sha = 'e'.repeat(40); },
  'an npm script': ({ pkg }) => { pkg.scripts.test = 'true'; },
  'a dependency version': ({ lock }) => { lock.packages['node_modules/lib'].version = '2.0.0'; },
  'a file mode': ({ source }) => { source.mode = '120000'; },
})) {
  test('rejects version plus ' + reason, async () => {
    assert.equal(await findProof(bump(edit).input), undefined);
  });
}

test('truncated GitHub tree', async () => {
  const { input, responses } = bump();
  responses.get('git/trees/' + tree).truncated = true;
  assert.equal(await findProof(input), undefined);
});

test('a version PR goes past the beta reuse to the actual green PR', async () => {
  const { input, responses } = bump();
  const { workflow_runs } = responses.get('actions/workflows/ci.yml/runs?status=success&per_page=20');
  workflow_runs.unshift({ ...workflow_runs[0], event: 'push', head_branch: 'beta', id: 44 });
  responses.set('actions/runs/44/attempts/1/jobs?per_page=100', {
    jobs: [{ name: 'tests', status: 'completed', conclusion: 'skipped' }], total_count: 1,
  });
  assert.equal(await findProof(input), 42);
});

test('duplicate JSON keys cannot disappear during normalization', async () => {
  const { input, responses } = bump();
  const pkg = responses.get('git/blobs/' + '3'.repeat(40));
  const text = Buffer.from(pkg.content, 'base64').toString();
  pkg.content = Buffer.from(text.replace('{', '{\n  "scripts": {},')).toString('base64');
  assert.equal(await findProof(input), undefined);
});
