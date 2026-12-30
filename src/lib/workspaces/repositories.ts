import type { IWorkspaceConfig, WorkspaceRepo, WorkspaceRepoStatus } from './types';

export const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
const GITHUB_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

/** One parser for permission identities, checkout comparisons and installation lookups. */
export function githubSlug(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  const match =
    /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(raw) ||
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw) ||
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(raw);
  if (!match || match.slice(1).some(s => s === '.' || s === '..')) return null;
  return match[1] + '/' + match[2];
}

export function sameRepository(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  const slug = githubSlug(expected);
  return !!slug && slug.toLowerCase() === githubSlug(actual)?.toLowerCase();
}

export const REPOSITORY_RENAMED =
  'The repository name no longer matches. If it was renamed on GitHub, update the workspace and its grants, then retry.';

// Legacy remotes can include URL userinfo (even just a token as the
// username). Only the worker needs it. Preserve the conventional SSH user.
export function stripRepoCredentials(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/"'<>]*@)/gi,
      (match, scheme, user) => scheme.toLowerCase() === 'ssh://' && user === 'git@' ? match : scheme)
    .replace(/([?&](?:access_token|private_token|token|password)=)[^&\s"'<>#]*/gi, '$1[redacted]');
}

/** Only absent lists use the pre-repos document shape. An explicit [] wins. */
export function workspaceRepos(config?: Partial<IWorkspaceConfig> | null): WorkspaceRepo[] {
  if (config?.repos !== undefined) return normalizeRepos(config.repos);
  const url = config?.gitRepoUrl?.trim();
  return url ? [{ url: stripRepoCredentials(url), branch: config?.gitBranch?.trim() || 'main', path: '' }] : [];
}

/** Only use when building a clone or push job, never in state or tool results. */
export function workerRemote(config: IWorkspaceConfig, repo: WorkspaceRepo): WorkspaceRepo {
  const url = config.repos === undefined && config.gitRepoUrl?.trim();
  return url ? { ...repo, url } : repo;
}

export function normalizeRepos(input: Array<Omit<WorkspaceRepo, 'path'> & { path?: string }>): WorkspaceRepo[] {
  if (!Array.isArray(input) || input.length > 10) throw new Error('Expected a list of at most 10 repositories');
  const seen = new Set<string>();
  const names = new Map<string, number>();
  const parsed = input.map(entry => {
    const match = typeof entry?.url === 'string' && GITHUB_URL.exec(entry.url);
    if (!match || match.slice(1).some(s => s === '.' || s === '..')) {
      throw new Error('Expected an HTTPS GitHub repository URL without credentials');
    }
    const [, owner, name] = match;
    const slug = (owner + '/' + name).toLowerCase();
    if (seen.has(slug)) throw new Error('Duplicate repository ' + slug);
    seen.add(slug);
    names.set(name.toLowerCase(), (names.get(name.toLowerCase()) ?? 0) + 1);
    const branch = entry.branch;
    if (typeof branch !== 'string' || !BRANCH_RE.test(branch) || /\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$)/.test(branch)) {
      throw new Error('Invalid branch for ' + slug);
    }
    return { entry, owner, name };
  });
  const paths = new Set<string>();
  return parsed.map(({ entry, owner, name }) => {
    const { branch } = entry;
    const url = entry.url.replace(/^https:\/\/github\.com\//i, 'https://github.com/');
    const defaultPath = names.get(name.toLowerCase())! > 1 ? owner + '-' + name : name;
    const path = entry.path === undefined ? (input.length === 1 ? '' : defaultPath) : entry.path;
    if (typeof path !== 'string' || (input.length === 1 ? path !== '' :
      !/^[A-Za-z0-9._-]{1,100}$/.test(path) || ['.', '..', '.git'].includes(path.toLowerCase()))) {
      throw new Error('Invalid workspace folder for ' + owner + '/' + name);
    }
    if (paths.has(path.toLowerCase())) throw new Error('Duplicate workspace folder ' + path);
    paths.add(path.toLowerCase());
    return { url, branch, path };
  });
}

/** Shared by document writes and redRun jobs. Never advertise one member as the whole workspace. */
export function repositoryFields(repos: WorkspaceRepo[]) {
  return repos.length === 1 ? { repos, gitRepoUrl: repos[0].url, gitBranch: repos[0].branch } : { repos };
}

export function selectRepo(repos: WorkspaceRepo[], selector: string): WorkspaceRepo | undefined {
  if (repos.length === 1) return repos[0];
  const key = selector.trim().toLowerCase();
  if (!key) return undefined;
  const folder = repos.find(r => r.path.toLowerCase() === key);
  if (folder) return folder;
  // Strip only a suffix after the repository, never the SSH user separator.
  const remote = key.replace(/^github\.com\//, '');
  const sshPrefix = /^(?:ssh:\/\/)?git@/.exec(remote)?.[0] ?? '';
  const suffix = remote.indexOf('@', sshPrefix.length);
  const slug = githubSlug(suffix < 0 ? remote : remote.slice(0, suffix));
  return slug ? repos.find(r => githubSlug(r.url)?.toLowerCase() === slug) : undefined;
}

// The installation belongs only to a worker job. Never enrich the
// configuration or the statuses copied into Mongo and the model context.
export function jobRepo(
  repo: WorkspaceRepo, githubInstallationId: number | null,
): WorkspaceRepo & { githubInstallationId?: number } {
  return githubInstallationId == null ? repo : { ...repo, githubInstallationId };
}

/** Keep configuration authoritative even if a worker omits or reorders its results. */
export function checkoutRepos(repos: WorkspaceRepo[], spawn: { repos?: WorkspaceRepoStatus[]; commit?: string }): WorkspaceRepoStatus[] {
  return repos.map(repo => {
    const status = Array.isArray(spawn.repos) ? spawn.repos.find(r => r?.path === repo.path) : undefined;
    if (status?.url && !sameRepository(stripRepoCredentials(repo.url), stripRepoCredentials(status.url))) {
      throw new Error(REPOSITORY_RENAMED);
    }
    const commit = status?.commit ?? (repos.length === 1 ? spawn.commit : undefined);
    return {
      url: stripRepoCredentials(repo.url), path: repo.path, branch: repo.branch,
      commit: typeof commit === 'string' ? stripRepoCredentials(commit) : '',
      ...(typeof status?.updated === 'boolean' ? { updated: status.updated } : {}),
      ...(typeof status?.note === 'string' && status.note ? { note: stripRepoCredentials(status.note) } :
        status?.updated === false ? { note: 'This repository was left as it was.' } :
        !status && repos.length > 1 ? { note: 'The worker did not confirm this checkout. Verify the files before use.' } : {}),
    };
  });
}

export function repositoryPrompt(repos: WorkspaceRepoStatus[]): string {
  if (repos.length < 2 && !repos.some(repo => repo.note)) return '';
  const rows = repos.map(r => {
    const folder = r.path ? '/workspace/' + r.path : '/workspace';
    return '- ' + r.url + ' in ' + folder + ' (branch ' + r.branch + ', commit ' + (r.commit || 'unknown') + ')' +
      (r.note ? ' — ' + r.note : '');
  });
  return stripRepoCredentials(['## Workspace repositories', ...rows].join('\n'));
}
