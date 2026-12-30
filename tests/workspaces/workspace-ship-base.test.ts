/**
 * workspace_ship: a pull request into a branch other than the workspace's own
 * base needs a write grant naming that base (engine 0.0.297).
 *
 * The workspace's write grant (ws_ id / bare repo) is what the dispatch gate
 * checks; it covers PRs into the workspace base only. `base: "main"` from a
 * `beta` workspace needs `workspace:write@<o>/<r>@main` (or
 * `github.com/<o>/<r>@main`), and is refused before anything is pushed.
 * No DB (fake collection), no GitHub (installation lookup mocked), no queue
 * (fake lifecycle queue).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../src/lib/tools/native/workspace-common', async (orig) => {
  const m: any = await orig();
  return { ...m, resolveJobInstallation: vi.fn(async () => ({ githubInstallationId: 42 })), noteShippedPullRequest: vi.fn(async () => {}) };
});

import { findShippedPullRequest } from '../../src/lib/permissions/workspace-grants';
import ship from '../../src/lib/tools/native/workspace-ship';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import type { CapabilityProfile } from '../../src/lib/permissions/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const RUN = 'run_ship_base_test';
const WS_DOC = {
  workspaceId: 'ws_b',
  activeCheckouts: [{ runId: RUN, checkoutId: 'chk_b', environmentId: 'env_b', nodeId: '10.100.0.5',
    mode: 'branch', checkoutKey: 'k', leaseExpiresAt: Date.now() + 60000 }],
  userId: 'user_b',
  name: 'github.com/Acme/app@beta',
  config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' },
};

const probe = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/environments/loadAndResolveEnvironment', () => ({
  loadAndResolveEnvironment: async () => ({ env: {}, sshKey: '' }),
}));
vi.mock('../../src/lib/environments/EnvironmentManager', () => ({
  environmentManager: { acquire: async () => ({ exec: probe }) },
}));

function harness(config: Any = WS_DOC.config) {
  const calls: Any[] = [];
  const state: Any = {
    runId: RUN,
    userId: 'user_b',
    data: { userId: 'user_b', ws: { workspaceId: 'ws_b', checkoutId: 'chk_b', environmentId: 'env_b', nodeId: '10.100.0.5', mode: 'branch', checkoutKey: 'k' } },
    workspaceDb: { collection: () => ({ findOne: async () => ({ ...WS_DOC, config }), updateOne: async () => ({}) }) },
    workspaceQueue: {
      async runJob(queueName: string, jobName: string, data: Any) {
        calls.push({ queueName, jobName, data });
        return { ok: true, prUrl: data.repoPath === 'server' ? 'https://github.com/Tools/api/pull/4' : 'https://github.com/Acme/app/pull/3', prNumber: 3, branch: data.branch, created: true };
      },
    },
  };
  const ctx: Any = { state, runId: RUN, publisher: { user: 'user_b' }, nodeId: 'n', toolId: 't', abortSignal: null };
  return { ctx, calls };
}

const parse = (r: Any) => JSON.parse(r.content[0].text);
const writeOn = (...selectors: string[]): CapabilityProfile => ({
  name: 'op',
  capabilities: selectors.map((selector) => ({ resource: 'workspace', actions: ['write'], selector })) as Any,
});

afterEach(() => {
  probe.mockReset();
  runControlRegistry.unregister(RUN);
});

describe('workspace_ship PR base', () => {
  it.each([{ nodeId: 'another' }, { environmentId: 'env_other' }, { checkoutId: 'chk_other' }])(
    'refuses a checkout redirected by graph data (%j)', async changes => {
      const { ctx, calls } = harness();
      Object.assign(ctx.state.data.ws, changes);
      const out = parse(await ship.handler({ branch: 'task/x', title: 't' }, ctx));
      expect(out.code).toBe('NO_WORKSPACE');
      expect(calls).toHaveLength(0);
    });

  it('into the workspace base (default or explicit): ships under the workspace grant', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b') });
    for (const args of [{}, { base: 'beta' }]) {
      const { ctx, calls } = harness();
      const out = parse(await ship.handler({ branch: 'task/x', title: 't', ...args }, ctx));
      expect(out.prUrl).toBe('https://github.com/Acme/app/pull/3');
      expect(calls[0].data).not.toHaveProperty('repoPath');
      expect(calls[0].data).not.toHaveProperty('gitBranch');
      expect(calls[0].data).toMatchObject({
        base: 'beta', gitRepoUrl: WS_DOC.config.gitRepoUrl,
        repos: [{ url: WS_DOC.config.gitRepoUrl, branch: 'beta', path: '', githubInstallationId: 42 }],
      });
    }
  });

  it('into another base with only the workspace grant: FORBIDDEN, nothing pushed', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b', 'github.com/Acme/app') });
    const { ctx, calls } = harness();
    const out = parse(await ship.handler({ branch: 'task/x', title: 't', base: 'main' }, ctx));
    expect(out.code).toBe('FORBIDDEN');
    expect(out.error).toMatch(/workspace:write on 'acme\/app@main'/);
    expect(calls).toHaveLength(0);
  });

  it('into another base with a grant naming it: ships into that base', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b', 'acme/app@main') });
    const { ctx, calls } = harness();
    const out = parse(await ship.handler({ branch: 'task/x', title: 't', base: 'main' }, ctx));
    expect(out.prUrl).toBeDefined();
    expect(calls[0].data.base).toBe('main');
  });

  it('legacy exec:execute@* ships into any base; an invalid base is rejected', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: { name: 'l', capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }] } });
    const { ctx, calls } = harness();
    expect(parse(await ship.handler({ branch: 'task/x', title: 't', base: 'main' }, ctx)).prUrl).toBeDefined();
    expect(calls[0].data.base).toBe('main');
    expect(parse(await ship.handler({ branch: 'task/x', title: 't', base: 'bad base' }, ctx)).code).toBe('VALIDATION');
  });
});

describe('workspace_ship with multiple repositories', () => {
  const repos = [
    { url: 'https://github.com/Acme/app', path: 'web', branch: 'beta' },
    { url: 'https://github.com/Tools/api', path: 'server', branch: 'main' },
  ];
  const args = { title: 'update', branch: 'task/update' };

  it('refuses a foreign checkout even under a workspace grant', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b') });
    const { ctx, calls } = harness();
    ctx.publisher = { user: 'user_b', connectionIdentityUserId: 'another-user' };
    expect(parse(await ship.handler(args, ctx)).code).toBe('NOT_FOUND');
    expect(calls).toHaveLength(0);
  });

  it('keeps the legacy push remote private even on worker errors', async () => {
    const gitRepoUrl = 'https://private-value@github.com/Acme/app.git';
    const { ctx, calls } = harness({ gitRepoUrl });
    expect(parse(await ship.handler(args, ctx)).ok).toBe(true);
    expect(calls[0].data.gitRepoUrl).toBe(gitRepoUrl);
    ctx.state.workspaceQueue.runJob = async () => { throw new Error('Failed to push ' + gitRepoUrl); };
    const error = parse(await ship.handler(args, ctx)).error;
    expect(error).toContain('Failed to push');
    expect(error).not.toContain('private-value');
  });

  it('ignores repo and mergeOrder on a singleton', async () => {
    const { ctx, calls } = harness();
    for (const extra of [{ repo: 'app' }, { mergeOrder: [] }, { repo: 'ignored', mergeOrder: ['nope'] }]) {
      expect(parse(await ship.handler({ ...args, ...extra }, ctx)).ok).toBe(true);
    }
    expect(calls).toHaveLength(3);
  });

  it('uses the edited singleton base when the original and current grants allow it', async () => {
    const { ctx, calls } = harness();
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b') });
    ctx.state.data.ws.repos = [{ url: WS_DOC.config.gitRepoUrl, branch: 'old', path: '' }];
    expect(parse(await ship.handler(args, ctx)).ok).toBe(true);
    expect(calls[0].data.base).toBe('beta');
  });

  it('accepts engine spellings in both selectors and merge order', async () => {
    const { ctx, calls } = harness({ repos });
    for (const repo of ['SERVER', 'tools/api.git', 'https://github.com/Tools/api.git',
      'git@github.com:tools/api.git', 'ssh://git@github.com/tools/API', 'ssh://git@github.com/Tools/api.git@feature/x@y', 'github.com/tools/api@main', 'Tools/API@main']) {
      const result = parse(await ship.handler({ ...args, repo, mergeOrder: ['WEB', repo] }, ctx));
      expect(result.ok, repo).toBe(true);
      expect(calls.at(-1).data.repoPath).toBe('server');
    }
    expect(parse(await ship.handler({ ...args, repo: 'server', mergeOrder: [] }, ctx)).ok).toBe(true);
    expect(parse(await ship.handler({ ...args, repo: 'unknown' }, ctx)).code).toBe('NO_REPO');
  });

  it('asks for repo without suggesting a wildcard when probing lacks command access', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b') });
    const { ctx, calls } = harness({ repos });
    const result = parse(await ship.handler(args, ctx));
    expect(result.error).toMatch(/Specify repo/);
    expect(result.error).not.toContain('*');
    expect(probe).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each(['server', undefined])('rejects partial access before probing or pushing %s', async repo => {
    const profile = writeOn('tools/api');
    profile.capabilities.push({ resource: 'exec', actions: ['execute'], selector: 'env_b' });
    runControlRegistry.register(RUN, 'w', { capabilityProfile: profile });
    const { ctx, calls } = harness({ repos });
    expect(parse(await ship.handler({ ...args, repo }, ctx)).code).toBe('FORBIDDEN');
    expect(calls).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it('rechecks removed repositories before shipping in a narrower scope', async () => {
    const { ctx, calls } = harness({ repos });
    ctx.state.data.ws.repos = [...repos, { path: 'secret', url: 'https://github.com/team/secret', branch: 'main' }];
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('acme/app', 'tools/api') });
    const result = parse(await ship.handler({ ...args, repo: 'server' }, ctx));
    expect(result.code).toBe('FORBIDDEN');
    expect(result.error).toContain('team/secret');
    expect(calls).toEqual([]);
  });

  it('refuses a renamed PR and never grants the workspace permission to merge it', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('ws_b') });
    const { ctx } = harness({ repos });
    const prUrl = 'https://github.com/tools/renamed/pull/4';
    ctx.state.workspaceQueue.runJob = async () => ({ prUrl });
    const result = parse(await ship.handler({ ...args, repo: 'server' }, ctx));
    expect(result.code).toBe('REPO_RENAMED');
    expect(findShippedPullRequest(RUN, prUrl)).toBeNull();
  });

  it('refuses a replaced repository in the same folder even after lease cleanup', async () => {
    const { ctx, calls } = harness({ repos });
    ctx.state.data.ws.repos = [repos[0], { ...repos[1], url: 'https://github.com/private/api' }];
    const result = parse(await ship.handler({ ...args, repo: 'server' }, ctx));
    expect(result.code).toBe('CHECKOUT_MISMATCH');
    expect(result.error).toContain('server');
    expect(calls).toHaveLength(0);
  });

  it('ignores commits already present at checkout and detects new work in a kept copy', async () => {
    const profile = writeOn('ws_b');
    profile.capabilities.push({ resource: 'exec', actions: ['execute'], selector: 'env_b' });
    runControlRegistry.register(RUN, 'w', { capabilityProfile: profile });
    const { ctx, calls } = harness({ repos });
    const root = mkdtempSync(join(tmpdir(), 'ship-'));
    const git = (path: string, ...args: string[]) => execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
    ], { cwd: join(root, path), encoding: 'utf8' }).trim();
    try {
      ctx.state.data.ws.mode = 'exclusive';
      ctx.state.data.ws.repos = repos.map(repo => {
        git('', 'init', '-q', repo.path);
        git(repo.path, 'commit', '-qm', 'base', '--allow-empty');
        git(repo.path, 'update-ref', 'refs/remotes/origin/' + repo.branch, 'HEAD');
        if (repo.path === 'web') git(repo.path, 'commit', '-qm', 'prior', '--allow-empty');
        return { ...repo, commit: git(repo.path, 'rev-parse', 'HEAD') };
      });
      probe.mockImplementation(async (command, { cwd }) => ({
        exitCode: 0, stdout: execFileSync('sh', ['-c', command], { cwd: cwd.replace('/workspace', root), encoding: 'utf8' }),
      }));
      expect(parse(await ship.handler(args, ctx)).code).toBe('REPO_REQUIRED');
      expect(calls).toHaveLength(0);
      git('server', 'commit', '-qm', 'new work', '--allow-empty');
      await ship.handler(args, ctx);
      expect(calls[0].data.repoPath).toBe('server');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks write and alternate base on the selected repository and passes its path and merge order', async () => {
    runControlRegistry.register(RUN, 'w', { capabilityProfile: writeOn('tools/api@main', 'acme/app@beta') });
    const { ctx, calls } = harness({ repos });
    expect(parse(await ship.handler({ ...args, repo: 'server', base: 'release' }, ctx)).code).toBe('FORBIDDEN');
    expect(calls).toHaveLength(0);
    for (const repo of ['server', 'Tools/API']) {
      await ship.handler({ ...args, repo, mergeOrder: ['server', 'acme/app'] }, ctx);
    }
    const shipped = findShippedPullRequest(RUN, 'https://github.com/Tools/api/pull/4');
    expect(shipped?.aliases).toContain('tools/api@main');
    expect(shipped?.aliases).not.toContain('acme/app');
    expect(calls).toHaveLength(2);
    for (const { data } of calls) {
      expect(data).toMatchObject({ repoPath: 'server', repos, base: 'main', githubInstallationId: 42 });
      expect(data.repos[1].githubInstallationId).toBe(42);
      expect(data.repos[0]).not.toHaveProperty('githubInstallationId');
      expect(data.body).toContain('1. tools/api (this PR)\n2. acme/app');
      expect(data).not.toHaveProperty('gitRepoUrl');
      expect(data).not.toHaveProperty('gitBranch');
    }
  });

  it('scans both folders and ships only a unique change with full coverage', async () => {
    const profile = writeOn('tools/api', 'acme/app');
    profile.capabilities.push({ resource: 'exec', actions: ['execute'], selector: 'env_b' });
    runControlRegistry.register(RUN, 'w', { capabilityProfile: profile });
    const { ctx, calls } = harness({ repos });
    for (const [a, b, code] of [
      ['clean', 'clean', 'REPO_REQUIRED'], ['changed', 'changed', 'REPO_REQUIRED'],
      ['clean', 'changed', undefined],
    ]) {
      probe.mockResolvedValueOnce({ exitCode: 0, stdout: a }).mockResolvedValueOnce({ exitCode: 0, stdout: b });
      const result = parse(await ship.handler(args, ctx));
      expect(result.code).toBe(code);
      if (a === b) expect(result.error).toContain(a === 'clean' ? 'none' : 'acme/app, tools/api');
    }
    expect(probe.mock.calls.map(c => c[1].cwd)).toEqual(Array(3).fill(['/workspace/web', '/workspace/server']).flat());
    expect(calls).toHaveLength(1);
    expect(calls[0].data.repoPath).toBe('server');
  });
});
