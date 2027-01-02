import { appendFileSync } from 'node:fs';

const maxAge = 7 * 24 * 60 * 60 * 1000;
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const passed = item => item.status === 'completed' && item.conclusion === 'success';

async function manifest(get, sha, lock) {
  const blob = await get('git/blobs/' + sha);
  if (blob.sha !== sha || blob.encoding !== 'base64') throw Error('Invalid blob');
  const bytes = Buffer.from(blob.content, 'base64');
  const data = JSON.parse(bytes);
  // Require a lossless round trip in this repo's npm format. Duplicate keys,
  // lossy numbers or even unrelated formatting changes must cause a miss.
  if (!bytes.equals(Buffer.from(JSON.stringify(data, null, 2) + '\n'))) {
    throw Error('Non-canonical manifest');
  }
  for (const entry of lock ? [data, data.packages['']] : [data]) {
    if (typeof entry.version !== 'string' || !entry.version) throw Error('Missing version');
    delete entry.version;
  }
  return JSON.stringify(data);
}

// A non-recursive Git tree already covers every descendant through subtree IDs.
async function root(get, sha) {
  const result = await get('git/trees/' + sha);
  if (result.sha !== sha || result.truncated !== false || !result.tree.length) {
    throw Error('Incomplete tree');
  }
  const entries = new Map();
  for (const entry of result.tree) {
    if (!entry.path || entries.has(entry.path) || !entry.mode || !entry.type || !isSha(entry.sha)) {
      throw Error('Invalid tree entry');
    }
    entries.set(entry.path, entry);
  }
  return entries;
}

async function sameInputs(get, current, previous) {
  if (current === previous) return true;
  const a = await root(get, current);
  const b = await root(get, previous);
  if (a.size !== b.size) return false;
  const changed = [];
  for (const [path, file] of a) {
    const other = b.get(path);
    if (other?.mode !== file.mode || other.type !== file.type) return false;
    if (other.sha === file.sha) continue;
    if (file.type !== 'blob' || file.mode !== '100644' ||
        !['package.json', 'package-lock.json'].includes(path)) return false;
    changed.push(path);
  }
  for (const path of changed) {
    const lock = path === 'package-lock.json';
    if (await manifest(get, a.get(path).sha, lock) !== await manifest(get, b.get(path).sha, lock)) {
      return false;
    }
  }
  return changed.length > 0;
}

function tested(jobs, tree, count) {
  for (let i = 1; i <= count; i++) {
    const matches = jobs.filter(job => job.name === `Tests (${i} of ${count})`);
    if (matches.length !== 1 || !passed(matches[0]) ||
        !matches[0].steps.some(step => step.name === 'Test tree ' + tree && passed(step))) {
      return false;
    }
  }
  return true;
}

export async function findProof({ get, repo, runId, tree, count, now = Date.now() }) {
  if (!isSha(tree) || !Number.isSafeInteger(count) || count < 1) return;
  try {
    const { workflow_runs } = await get('actions/workflows/ci.yml/runs?status=success&per_page=20');
    for (const run of workflow_runs) {
      const age = now - Date.parse(run.created_at);
      if (!passed(run) || !(age >= 0 && age <= maxAge) ||
          !Number.isSafeInteger(run.id) || run.id === runId ||
          !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 ||
          run.path !== '.github/workflows/ci.yml' || run.repository?.full_name !== repo ||
          run.head_repository?.full_name !== repo || !isSha(run.head_sha) ||
          !(run.event === 'pull_request' || (run.event === 'push' && run.head_branch === 'beta'))) continue;

      // GitHub reports the PR head, but checkout tests the synthetic merge.
      // Require the actual test steps to attest to that very same tree. This
      // also excludes old workflows and green runs that only reused tests.
      const commit = await get('git/commits/' + run.head_sha);
      if (commit.sha !== run.head_sha || !isSha(commit.tree.sha)) return;
      const candidate = commit.tree.sha;
      if (!await sameInputs(get, tree, candidate)) continue;
      // A rerun of just the failed jobs is insufficient on its own.
      const path = `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
      const { jobs, total_count } = await get(path);
      if (jobs.length === total_count && tested(jobs, candidate, count)) return run.id;
    }
  } catch {
    console.log('Could not verify prior CI evidence. Running all tests.');
  }
}

if (import.meta.main) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY: repo, GH_TOKEN, GITHUB_RUN_ID, TREE, SHARDS } = process.env;
  const signal = AbortSignal.timeout(30_000);
  const cache = new Map();
  async function get(path) {
    if (cache.has(path)) return cache.get(path);
    const response = await fetch(`${GITHUB_API_URL}/repos/${repo}/${path}`, {
      headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' },
      redirect: 'error', signal,
    });
    if (!response.ok) throw Error('GitHub request failed');
    const result = await response.json();
    cache.set(path, result);
    return result;
  }
  const proof = await findProof({
    get, repo, runId: Number(GITHUB_RUN_ID), tree: TREE, count: JSON.parse(SHARDS).length,
  });
  if (proof) appendFileSync(process.env.GITHUB_OUTPUT, `proof=${proof}\n`);
}
