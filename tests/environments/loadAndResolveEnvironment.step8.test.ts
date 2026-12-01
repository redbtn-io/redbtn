import { describe, it, expect, vi } from 'vitest';
import {
  loadAndResolveEnvironment,
  EnvironmentAccessDeniedError,
  EnvironmentSecretMissingError,
  EnvironmentSharedSecretMissingError,
  EnvironmentOrgSecretMissingError,
} from '../../src/lib/environments/loadAndResolveEnvironment';

// Step 8 loader pins. All key material is invented. The person mode cases
// are the no-tightening pins: they must behave exactly as the loader did
// before the org branch existed.

const PERSON = 'user_person_1';
const ORG_ID = 'org_step8_test';
const ORG_PRINCIPAL = `org:${ORG_ID}`;
const FAKE_KEY = 'invented-key-material-not-a-real-key';

function rawEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    environmentId: 'env_step8_1',
    userId: PERSON,
    name: 'Step 8 harness env',
    kind: 'self-hosted',
    host: '127.0.0.1',
    port: 22,
    user: 'harness',
    secretRef: 'step8-ssh-key',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function depsFor(raw: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return {
    findEnvironment: vi.fn(async () => raw),
    secretsResolver: vi.fn(async () => FAKE_KEY as string | null),
    orgSecretsResolver: vi.fn(async () => FAKE_KEY as string | null),
    ...extra,
  };
}

describe('loadAndResolveEnvironment: person mode (unchanged)', () => {
  it('owner resolves the key from their own scope, org resolver untouched', async () => {
    const deps = depsFor(rawEnv());
    const { env, sshKey } = await loadAndResolveEnvironment('env_step8_1', PERSON, deps);
    expect(sshKey).toBe(FAKE_KEY);
    expect(deps.secretsResolver).toHaveBeenCalledWith('step8-ssh-key', PERSON);
    expect(deps.orgSecretsResolver).not.toHaveBeenCalled();
    expect(env.ownerKind).toBe('person');
    expect(env.orgId).toBeUndefined();
  });

  it('non-owner of a public environment resolves their own key', async () => {
    const deps = depsFor(rawEnv({ isPublic: true }));
    const { sshKey } = await loadAndResolveEnvironment('env_step8_1', 'user_other', deps);
    expect(sshKey).toBe(FAKE_KEY);
    expect(deps.secretsResolver).toHaveBeenCalledWith('step8-ssh-key', 'user_other');
    expect(deps.orgSecretsResolver).not.toHaveBeenCalled();
  });

  it('non-owner of a public environment with no key of that name gets the shared secret error, never the owner key', async () => {
    const deps = depsFor(rawEnv({ isPublic: true }), {
      secretsResolver: vi.fn(async () => null),
    });
    await expect(loadAndResolveEnvironment('env_step8_1', 'user_other', deps))
      .rejects.toBeInstanceOf(EnvironmentSharedSecretMissingError);
  });

  it('owner with a missing secret gets the owner secret error', async () => {
    const deps = depsFor(rawEnv(), { secretsResolver: vi.fn(async () => null) });
    await expect(loadAndResolveEnvironment('env_step8_1', PERSON, deps))
      .rejects.toBeInstanceOf(EnvironmentSecretMissingError);
  });

  it('non-owner of a private environment is refused', async () => {
    const deps = depsFor(rawEnv());
    await expect(loadAndResolveEnvironment('env_step8_1', 'user_other', deps))
      .rejects.toBeInstanceOf(EnvironmentAccessDeniedError);
  });

  it('a push kind returns with no key and no resolver call', async () => {
    const deps = depsFor(rawEnv({ kind: 'desktop-agent', secretRef: undefined, host: undefined, user: undefined }));
    const { sshKey } = await loadAndResolveEnvironment('env_step8_1', PERSON, deps);
    expect(sshKey).toBe('');
    expect(deps.secretsResolver).not.toHaveBeenCalled();
    expect(deps.orgSecretsResolver).not.toHaveBeenCalled();
  });
});

describe('loadAndResolveEnvironment: org mode (Step 8)', () => {
  const orgRaw = () => rawEnv({ userId: ORG_PRINCIPAL, ownerKind: 'org', orgId: ORG_ID });

  it('applyDefaults carries ownerKind and orgId through', async () => {
    const deps = depsFor(orgRaw());
    const { env } = await loadAndResolveEnvironment('env_step8_1', ORG_PRINCIPAL, deps);
    expect(env.ownerKind).toBe('org');
    expect(env.orgId).toBe(ORG_ID);
    expect(env.userId).toBe(ORG_PRINCIPAL);
  });

  it('an org run resolves the secretRef name from the org store, never the caller scope', async () => {
    const deps = depsFor(orgRaw());
    const { sshKey } = await loadAndResolveEnvironment('env_step8_1', ORG_PRINCIPAL, deps, { automationId: 'auto_step8_1' });
    expect(sshKey).toBe(FAKE_KEY);
    expect(deps.orgSecretsResolver).toHaveBeenCalledWith('step8-ssh-key', ORG_ID, 'auto_step8_1');
    expect(deps.secretsResolver).not.toHaveBeenCalled();
  });

  it('a missing org secret fails closed naming the org, the environment, and the name', async () => {
    const deps = depsFor(orgRaw(), { orgSecretsResolver: vi.fn(async () => null) });
    const err = await loadAndResolveEnvironment('env_step8_1', ORG_PRINCIPAL, deps).catch((e) => e);
    expect(err).toBeInstanceOf(EnvironmentOrgSecretMissingError);
    expect(err.code).toBe('ENV_ORG_SECRET_MISSING');
    expect(err.message).toContain(ORG_ID);
    expect(err.message).toContain('env_step8_1');
    expect(err.message).toContain('step8-ssh-key');
    expect(deps.secretsResolver).not.toHaveBeenCalled();
  });

  it('a person run never resolves an org environment (the seat run pin)', async () => {
    const deps = depsFor(orgRaw());
    await expect(loadAndResolveEnvironment('env_step8_1', PERSON, deps))
      .rejects.toBeInstanceOf(EnvironmentAccessDeniedError);
    expect(deps.orgSecretsResolver).not.toHaveBeenCalled();
    expect(deps.secretsResolver).not.toHaveBeenCalled();
  });

  it('a different org principal is refused', async () => {
    const deps = depsFor(orgRaw());
    await expect(loadAndResolveEnvironment('env_step8_1', 'org:some_other_org', deps))
      .rejects.toBeInstanceOf(EnvironmentAccessDeniedError);
  });

  it('an org row reached by a non-principal through isPublic never touches the org store', async () => {
    const deps = depsFor(rawEnv({ userId: ORG_PRINCIPAL, ownerKind: 'org', orgId: ORG_ID, isPublic: true }));
    const { sshKey } = await loadAndResolveEnvironment('env_step8_1', PERSON, deps);
    expect(sshKey).toBe(FAKE_KEY);
    expect(deps.secretsResolver).toHaveBeenCalledWith('step8-ssh-key', PERSON);
    expect(deps.orgSecretsResolver).not.toHaveBeenCalled();
  });
});
