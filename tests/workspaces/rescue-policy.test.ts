import { describe, expect, it, vi } from 'vitest';
import { lineHasSecret, patchHasSecret } from '../../src/lib/workspaces/rescue-secrets';
import { describeRescue, rescueCheckout } from '../../src/lib/workspaces/rescue';
import { WorkspaceSession, LEASE_RENEW_INTERVAL_MS, type LifecycleQueue } from '../../src/lib/workspaces/WorkspaceLifecycle';
import { WorkspaceLeaseLostError } from '../../src/lib/workspaces/types';

vi.mock('../../src/lib/workspaces/github-installations', () => ({
  resolveGithubInstallation: async () => ({ installationId: 7 }),
  isMissingInstallation: () => false,
}));

describe('rescue secret detection', () => {
  it('lets code that only names a credential through', () => {
    for (const line of [
      'const token = generateToken();', 'export default { apiKey: process.env.OPENAI_API_KEY };',
      'user.password = hashedPassword;', 'Send `Authorization: Bearer YOUR_TOKEN`.', '.sk-button { color: red }',
      "password: 'changeme'", 'token: string;', 'passwordField: "password_confirmation"',
      'password_file: /run/secrets/db1234', '// mongodb://user:pass@host:27017/db', 'DB_PASSWORD=${DB_PASSWORD}',
    ]) expect(lineHasSecret(line), line).toBe(false);
  });

  it('catches literal credentials, including the forms the first version missed', () => {
    for (const line of [
      'machine github.com login bot password hunter2hunter2xx',
      '    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlFcEFJQkFBS0NBUUVB',
      // Built from parts so no credential-shaped literal is committed.
      'https://hooks.slack.com/services/' + ['T00000000', 'B00000000', 'X'.repeat(24)].join('/'),
      'https://discord.com/api/web' + 'hooks/123456789012345678/' + 'AbCdEfGhIjKlMnOp'.repeat(3),
      'DB_PASS=Zx9vQ2mLp4Rt', 'SESSION_KEY=4f3c2a1b9e8d7c6b5a4f3e2d1c0b9a8f', "password = 'hunter2hunter2'",
      'aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG' + '/bPxRfiCYzQ8vKEY2', 'AKIA' + 'IOSFODNN7EXAMPLQ',
      'ghp_' + 'a'.repeat(36), '-----BEGIN OPENSSH PRIVATE KEY-----', 'DATABASE_URL=postgres://app:pa55word@db:5432/app',
      '"api_key": "a8f9d7c6b5e4a3f2d1c0"', '//registry.npmjs.org/:_authToken=npm_' + 'A1b2'.repeat(9),
      'Authorization: Bearer abc123def456ghi789jkl012', 'OPENAI_API_KEY=sk-proj-' + 'Ab1'.repeat(15),
    ]) expect(lineHasSecret(line), line).toBe(true);
  });

  it('reads only added lines, messages and names of a patch', () => {
    const removed = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-DB_PASS=Zx9vQ2mLp4Rt\n+DB_PASS=${DB_PASS}\n';
    expect(patchHasSecret(removed)).toBe(false);
    expect(patchHasSecret(removed + '+export TOKEN=ab12cd34ef56gh78\n')).toBe(true);
  });
});

describe('rescue reports', () => {
  it('says one sentence per repository and nothing when nothing was needed', () => {
    const base = { repository: 'org/app', branch: 'red/rescue-run_1' };
    expect(describeRescue({ ...base, status: 'clean' })).toBe('');
    expect(describeRescue({ ...base, status: 'denied' })).toBe('org/app: this lane may not push, so its unsaved work stays on the kept volume.');
    for (const status of ['saved', 'secret', 'exists', 'too-large', 'missing', 'pending', 'unsupported', 'failed'] as const) {
      const text = describeRescue({ ...base, status });
      expect(text.split(/\.\s/).length, status).toBe(1);
      expect(text.endsWith('.'), status).toBe(true);
    }
    expect(describeRescue({ ...base, status: 'failed', reason: 'Took longer than 240 s; nothing was pushed.' }))
      .toBe('org/app: saving to red/rescue-run_1 failed (Took longer than 240 s; nothing was pushed), so the work stays on the kept volume.');
  });

  const workspace: any = { workspaceId: 'ws', userId: 'u', config: { repos: [{ url: 'https://github.com/org/app', path: '', branch: 'main' }] } };
  const checkout: any = { checkoutId: 'c', runId: 'run_1', rescueOnRelease: true, repos: [{ url: 'https://github.com/org/app', path: '', branch: 'main' }] };
  const queue = (runJob: LifecycleQueue['runJob']): LifecycleQueue => ({ runJob, hasWorkers: async () => true, enqueue: async () => {} });

  it('reports a node that predates the rescue job as unsupported', async () => {
    const [report] = await rescueCheckout(queue(async () => {
      throw new Error('rescue failed on workspace-lifecycle--n: Unknown workspace lifecycle action: rescue (job: rescue)');
    }), 'q', workspace, checkout);
    expect(report.status).toBe('unsupported');
  });

  it('accepts the new node answers and never repeats a credential in a reason', async () => {
    const [report] = await rescueCheckout(queue(async (_q, _n, data) => ({
      branch: data.branch, status: 'too-large', reason: 'Push to https://x:ghp_' + 'A'.repeat(36) + '@github.com refused',
    })), 'q', workspace, checkout);
    expect(report.status).toBe('too-large');
    expect(report.reason).not.toContain('ghp_');
  });
});

describe('release gate', () => {
  function setup(rescueOnRelease: true | 'retain') {
    const jobs: Array<{ name: string; data: any }> = [];
    const store: any = {
      releaseWorkspace: vi.fn(async () => {}), clearWorkspaceNode: async () => {}, setWorkspaceNode: async () => {},
      setParkedCheckout: async () => {}, clearParkedCheckout: async () => {},
      renewWorkspaceLease: vi.fn(async () => { throw new WorkspaceLeaseLostError('claimed by recovery'); }),
    };
    const q: LifecycleQueue = {
      hasWorkers: async () => true, enqueue: async () => {},
      async runJob(_q, name, data) {
        jobs.push({ name, data });
        return name === 'rescue' ? { branch: data.branch, status: 'saved' } : { volumeRemoved: data.removeVolume === true };
      },
    };
    const repo = { url: 'https://github.com/org/app', path: '', branch: 'main' };
    const session = new WorkspaceSession(store, {
      workspace: { workspaceId: 'ws', userId: 'u', config: { repos: [repo] } },
      checkout: { checkoutId: 'c', runId: 'run_1', mode: 'branch', checkoutKey: 'k', rescueOnRelease, repos: [repo] },
      nodeId: 'n',
    } as any, q, 1_800_000);
    return { session, jobs, store };
  }

  it('a normal end never asks the node to push', async () => {
    const { session, jobs } = setup(true);
    await session.release({ skipSnapshot: true });
    expect(jobs.map(j => j.name)).toEqual(['snapshot']);
    expect(jobs[0].data.removeVolume).toBe(true);
  });

  it('a lane that may not push keeps its volume after an abnormal end', async () => {
    const { session, jobs } = setup('retain');
    await session.release({ skipSnapshot: true, rescue: true });
    expect(session.rescue.map(r => r.status)).toEqual(['denied']);
    expect(jobs.map(j => j.name)).toEqual(['snapshot']);
    expect(jobs[0].data).toMatchObject({ removeVolume: false, failed: true });
  });

  it('a lease that recovery claimed is not rescued twice and its volume stays', async () => {
    vi.useFakeTimers();
    try {
      const { session, jobs, store } = setup(true);
      session.startRenewing();
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_INTERVAL_MS + 10);
      expect(store.renewWorkspaceLease).toHaveBeenCalled();
      await session.release({ skipSnapshot: true, rescue: true });
      expect(jobs.map(j => j.name)).toEqual(['snapshot']);
      expect(jobs[0].data.removeVolume).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
