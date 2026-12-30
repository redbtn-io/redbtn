import { describe, expect, it } from 'vitest';
import { checkoutRepos, normalizeRepos, repositoryFields, repositoryPrompt, workspaceRepos } from '../../src/lib/workspaces/repositories';

const app = { url: 'https://github.com/Acme/app.git', branch: 'beta' };
const api = { url: 'https://github.com/Tools/api', branch: 'main' };

describe('workspace repository contract', () => {
  it('reads legacy documents without modifying them, and writes only singletons in both forms', () => {
    const legacy = { gitRepoUrl: app.url, gitBranch: app.branch };
    const repos = workspaceRepos(legacy);
    expect(repos).toEqual([{ ...app, path: '' }]);
    expect(legacy).not.toHaveProperty('repos');
    expect(repositoryFields(repos)).toEqual({ repos, ...legacy });
    expect(workspaceRepos({ gitRepoUrl: api.url })[0].branch).toBe('main');
    expect(workspaceRepos({ ...legacy, repos: [] })).toEqual([]);
    expect(repositoryFields([])).toEqual({ repos: [] });
    const pair = normalizeRepos([app, api]);
    expect(pair.map(r => r.path)).toEqual(['app', 'api']);
    expect(repositoryFields(pair)).toEqual({ repos: pair });
  });

  it('assigns separate sibling folders to repositories with the same name', () => {
    const repos = normalizeRepos([app, { ...api, url: 'https://github.com/Tools/app' }, { ...api, path: 'server' }]);
    expect(repos.map(r => r.path)).toEqual(['Acme-app', 'Tools-app', 'server']);
  });

  it.each(['', '.', '..', '.git', '.GIT', '/absolute', 'two/levels', 'a b', 'a'.repeat(101)])(
    'rejects unsafe multi-repository folder %j', path => {
      expect(() => normalizeRepos([{ ...app, path }, api])).toThrow();
    });

  it('rejects aliases, collisions, credentials, foreign hosts and invalid branches', () => {
    expect(() => normalizeRepos([app, { ...api, url: 'https://github.com/acme/APP' }])).toThrow(/Duplicate/);
    expect(() => normalizeRepos([app, { ...api, path: 'app' }])).toThrow(/Duplicate/);
    expect(() => normalizeRepos([{ ...app, path: 'nested' }])).toThrow();
    for (const url of ['https://u:p@github.com/a/b', 'https://example.org/a/b', 'https://github.com/o/r/sub']) {
      expect(() => normalizeRepos([{ ...app, url }])).toThrow();
    }
    expect(() => normalizeRepos([{ ...app, branch: 'bad..branch' }])).toThrow();
    const ten = Array.from({ length: 10 }, (_, i) => ({ ...app, url: api.url + i }));
    expect(normalizeRepos(ten)).toHaveLength(10);
    expect(() => normalizeRepos([...ten, app])).toThrow();
  });

  it('renders every checkout and warning by path, including an older single-repository worker', () => {
    const repos = normalizeRepos([app, api]);
    const statuses = checkoutRepos(repos, { repos: [
      { ...repos[1], updated: false, commit: 'cafe', note: 'Fetch failed. Files may be old.' },
      { ...repos[0], updated: true, commit: 'beef' },
    ] });
    const prompt = repositoryPrompt(statuses);
    expect(prompt).toContain(app.url + ' in /workspace/app (branch beta, commit beef)');
    expect(prompt).toContain(api.url + ' in /workspace/api (branch main, commit cafe) — Fetch failed. Files may be old.');
    expect(repositoryPrompt(checkoutRepos(normalizeRepos([app]), {}))).toBe('');
    expect(repositoryPrompt([{ ...statuses[1], path: '' }])).toContain('Files may be old.');
  });
});

it('keeps an unreported singleton update unknown after a retry', () => {
  const repos = normalizeRepos([app]);
  const first = checkoutRepos(repos, { commit: 'abcdef' });
  expect(repositoryPrompt(checkoutRepos(repos, { repos: first }))).toBe('');
});

it('opens old SSH remotes on any host', () => {
  const gitRepoUrl = 'ssh://git@gitlab.example.com/team/app.git';
  expect(workspaceRepos({ gitRepoUrl })[0].url).toBe(gitRepoUrl);
});
