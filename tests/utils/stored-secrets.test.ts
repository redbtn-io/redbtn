import { describe, it, expect } from 'vitest';
import {
  SECRET_SET_MARK,
  maskStoredSecrets,
  preserveStoredSecrets,
  preservePatchOps,
  containsSecretSetMark,
  isExactSecretMark,
  isSensitiveFieldName,
  isSensitiveHeaderName,
  isSchemaFieldSecret,
  maskSecretsInString,
} from '../../src/lib/utils/stored-secrets';

const SAMPLE_PRIVATE_KEY = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQTestKeyBody1234',
  '-----END PRIVATE KEY-----',
].join('\n');

const SAMPLE_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9.sig_Part_0123456789abcdef';

describe('stored-secrets — maskStoredSecrets', () => {
  it('masks webhook trigger secrets (single secret, array, map, rotation objects) without leaking fragments', () => {
    const doc = {
      automationId: 'auto_1',
      name: 'Order Hook',
      triggers: [
        {
          id: 'trg_1',
          type: 'webhook',
          config: {
            path: '/hooks/orders',
            secret: 'wh-primary-secret-998877',
            secrets: [
              'wh-list-secret-111',
              {
                id: 'rot_1',
                value: 'wh-rot-secret-222',
                active: true,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
            signingSecrets: {
              current: 'wh-map-secret-333',
              previous: 'wh-map-secret-444',
              empty: '',
            },
          },
        },
      ],
    };

    const masked = maskStoredSecrets(doc, { documentType: 'automation' }) as typeof doc;
    const serialized = JSON.stringify(masked);

    expect(serialized).not.toContain('wh-primary');
    expect(serialized).not.toContain('998877');
    expect(serialized).not.toContain('wh-list-secret');
    expect(serialized).not.toContain('wh-rot-secret');
    expect(serialized).not.toContain('wh-map-secret');

    expect(masked.triggers[0].config.path).toBe('/hooks/orders');
    expect(masked.triggers[0].config.secret).toBe(SECRET_SET_MARK);
    expect(masked.triggers[0].config.secrets[0]).toBe(SECRET_SET_MARK);
    expect(masked.triggers[0].config.secrets[1]).toEqual({
      id: 'rot_1',
      value: SECRET_SET_MARK,
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
    });
    expect(masked.triggers[0].config.signingSecrets).toEqual({
      current: SECRET_SET_MARK,
      previous: SECRET_SET_MARK,
      empty: '',
    });
  });

  it('uses schema meaning FIRST even when field names look completely non-secret', () => {
    const doc = {
      inputSchema: [
        { key: 'customPassCode', type: 'password', default: 'schema-default-111' },
        { key: 'opaqueField', type: 'secret', value: 'schema-val-222' },
        { key: 'flaggedField', type: 'string', secret: true },
        { key: 'sensitiveField', type: 'string', sensitive: true },
        { key: 'writeOnlyField', type: 'string', writeOnly: true },
        { key: 'formattedField', type: 'string', format: 'password' },
        { key: 'extField', type: 'string', 'x-secret': true },
        { key: 'label', type: 'string', default: 'visible-label' },
      ],
      defaultInput: {
        customPassCode: 'real-code-aaa',
        opaqueField: 'real-opaque-bbb',
        flaggedField: 'real-flagged-ccc',
        sensitiveField: 'real-sensitive-ddd',
        writeOnlyField: 'real-writeonly-eee',
        formattedField: 'real-formatted-fff',
        extField: 'real-ext-ggg',
        label: 'hello-world',
      },
    };

    const masked = maskStoredSecrets(doc, { documentType: 'automation' }) as typeof doc;
    const raw = JSON.stringify(masked);
    for (const leaked of [
      'schema-default-111',
      'schema-val-222',
      'real-code-aaa',
      'real-opaque-bbb',
      'real-flagged-ccc',
      'real-sensitive-ddd',
      'real-writeonly-eee',
      'real-formatted-fff',
      'real-ext-ggg',
    ]) {
      expect(raw).not.toContain(leaked);
    }

    expect(masked.inputSchema[0].default).toBe(SECRET_SET_MARK);
    expect(masked.inputSchema[1].value).toBe(SECRET_SET_MARK);
    expect(masked.inputSchema[7].default).toBe('visible-label');

    expect(masked.defaultInput).toEqual({
      customPassCode: SECRET_SET_MARK,
      opaqueField: SECRET_SET_MARK,
      flaggedField: SECRET_SET_MARK,
      sensitiveField: SECRET_SET_MARK,
      writeOnlyField: SECRET_SET_MARK,
      formattedField: SECRET_SET_MARK,
      extField: SECRET_SET_MARK,
      label: 'hello-world',
    });
  });

  it('applies JSON Schema properties, items, additionalProperties, and combinators', () => {
    const schema = {
      type: 'object',
      properties: {
        plainName: { type: 'string' },
        hiddenSlot: { type: 'string', format: 'password', default: 'def-999', examples: ['ex-888'] },
        itemsList: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              payload: { type: 'string', writeOnly: true },
            },
          },
        },
        nestedBag: {
          type: 'object',
          additionalProperties: { type: 'string', 'x-sensitive': true },
        },
        combined: {
          allOf: [{ type: 'object', properties: { pin: { type: 'string', secret: true } } }],
        },
      },
    };

    const value = {
      plainName: 'ok',
      hiddenSlot: 'slot-secret-1',
      itemsList: [
        { id: 'i1', payload: 'item-secret-2' },
        { id: 'i2', payload: 'item-secret-3' },
      ],
      nestedBag: { a: 'bag-secret-4', b: 'bag-secret-5' },
      combined: { pin: '987654' },
    };

    const maskedData = maskStoredSecrets(value, { schema }) as typeof value;
    expect(maskedData).toEqual({
      plainName: 'ok',
      hiddenSlot: SECRET_SET_MARK,
      itemsList: [
        { id: 'i1', payload: SECRET_SET_MARK },
        { id: 'i2', payload: SECRET_SET_MARK },
      ],
      nestedBag: { a: SECRET_SET_MARK, b: SECRET_SET_MARK },
      combined: { pin: SECRET_SET_MARK },
    });

    const maskedSchema = maskStoredSecrets({ schema }) as { schema: typeof schema };
    expect(maskedSchema.schema.properties.hiddenSlot.default).toBe(SECRET_SET_MARK);
    expect(maskedSchema.schema.properties.hiddenSlot.examples).toEqual([SECRET_SET_MARK]);
  });

  it('masks HTTP headers (map and array forms) while preserving non-secret headers', () => {
    const doc = {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer hdr-token-111',
        'X-Api-Key': 'hdr-apikey-222',
        'X-Webhook-Secret': 'hdr-whsec-333',
        Cookie: 'session=hdr-cookie-444',
        'X-Custom-Auth': 'Basic dXNlcjpwYXNzNDU2',
        'X-Callback-Url': 'https://svc:hdr-url-pw-555@hooks.example.test/cb?token=hdr-qtok-666',
      },
      requestHeaders: [
        { name: 'User-Agent', value: 'engine/1.0' },
        { name: 'Authorization', value: 'Bearer arr-token-777' },
        { key: 'X-Signing-Key', value: 'arr-sign-888' },
      ],
    };

    const masked = maskStoredSecrets(doc) as typeof doc;
    const raw = JSON.stringify(masked);
    for (const s of [
      'hdr-token-111',
      'hdr-apikey-222',
      'hdr-whsec-333',
      'hdr-cookie-444',
      'dXNlcjpwYXNzNDU2',
      'hdr-url-pw-555',
      'hdr-qtok-666',
      'arr-token-777',
      'arr-sign-888',
    ]) {
      expect(raw).not.toContain(s);
    }

    expect(masked.headers['Content-Type']).toBe('application/json');
    expect(masked.headers.Accept).toBe('application/json');
    expect(masked.headers.Authorization).toBe(SECRET_SET_MARK);
    expect(masked.headers['X-Api-Key']).toBe(SECRET_SET_MARK);
    expect(masked.headers['X-Webhook-Secret']).toBe(SECRET_SET_MARK);
    expect(masked.headers.Cookie).toBe(SECRET_SET_MARK);
    expect(masked.headers['X-Custom-Auth']).toBe(SECRET_SET_MARK);
    expect(masked.headers['X-Callback-Url']).toBe(
      `https://${SECRET_SET_MARK}@hooks.example.test/cb?token=${SECRET_SET_MARK}`,
    );
    expect(masked.requestHeaders).toEqual([
      { name: 'User-Agent', value: 'engine/1.0' },
      { name: 'Authorization', value: SECRET_SET_MARK },
      { key: 'X-Signing-Key', value: SECRET_SET_MARK },
    ]);
  });

  it('masks URLs with logins and sensitive query params while preserving ssh://git@', () => {
    const cases: Array<[string, string]> = [
      [
        'https://alice:pw-secret-1@api.example.test/v1/items',
        `https://${SECRET_SET_MARK}@api.example.test/v1/items`,
      ],
      [
        'https://pat-secret-2@git.example.test/org/repo.git',
        `https://${SECRET_SET_MARK}@git.example.test/org/repo.git`,
      ],
      [
        'postgres://dbadmin:dbpw-3@db.internal:5432/prod',
        `postgres://${SECRET_SET_MARK}@db.internal:5432/prod`,
      ],
      [
        'wss://stream.example.test/ws?room=42&token=live-tok-4&api_key=ak-5&mode=fast',
        `wss://stream.example.test/ws?room=42&token=${SECRET_SET_MARK}&api_key=${SECRET_SET_MARK}&mode=fast`,
      ],
      ['ssh://git@git.example.test/org/repo.git', 'ssh://git@git.example.test/org/repo.git'],
    ];

    for (const [input, expected] of cases) {
      expect(maskSecretsInString(input)).toBe(expected);
    }
  });

  it('masks all non-empty environment values in env maps and env arrays', () => {
    const doc = {
      env: {
        NODE_ENV: 'production',
        PORT: '8080',
        DATABASE_URL: 'postgres://u:p@db.internal/app',
        EMPTY_VAR: '',
      },
      envVars: [
        { name: 'LOG_LEVEL', value: 'info' },
        { name: 'SIGNING_KEY', value: 'env-sign-secret' },
        { name: 'UNSET', value: '' },
      ],
    };

    const masked = maskStoredSecrets(doc, { documentType: 'environment' }) as typeof doc;
    expect(masked.env).toEqual({
      NODE_ENV: SECRET_SET_MARK,
      PORT: SECRET_SET_MARK,
      DATABASE_URL: SECRET_SET_MARK,
      EMPTY_VAR: '',
    });
    expect(masked.envVars).toEqual([
      { name: 'LOG_LEVEL', value: SECRET_SET_MARK },
      { name: 'SIGNING_KEY', value: SECRET_SET_MARK },
      { name: 'UNSET', value: '' },
    ]);
  });

  it('masks PEM keys, JWTs, auth headers, and inline key=value secrets without corrupting prose or non-secret metadata', () => {
    const doc = {
      secretName: 'WEBHOOK_SECRET',
      secretNames: ['API_TOKEN', 'SIGNING_KEY'],
      secretRef: 'vault/app/token',
      hasSecret: true,
      secretCount: 2,
      keyCount: 5,
      sshKeyPath: '/home/app/.ssh/id_ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestPublic',
      checkoutKey: 'main-worktree',
      holder: 'lease-holder-abc',
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      tokens: { input: 120, output: 45, total: 165 },
      prose: 'Basic setup supports Bearer token authentication and Basic plan configuration.',
      codeNote: 'token: string, apiKey: config.apiKey, totalTokens: 42',
      leakedPem: `Loaded key:\n${SAMPLE_PRIVATE_KEY}\ndone`,
      leakedTruncatedPem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtruncated',
      leakedJwt: `session=${SAMPLE_JWT}`,
      leakedAuth: 'curl -H "Authorization: Bearer live-tok-999" https://api.example.test',
      leakedBasic: 'Basic dXNlcjpzZWNyZXQ5OTk=',
      leakedInline: 'export api_key=raw-inline-key-777 password=raw-inline-pw-888',
    };

    const masked = maskStoredSecrets(doc) as typeof doc;
    expect(masked.secretName).toBe('WEBHOOK_SECRET');
    expect(masked.secretNames).toEqual(['API_TOKEN', 'SIGNING_KEY']);
    expect(masked.secretRef).toBe('vault/app/token');
    expect(masked.hasSecret).toBe(true);
    expect(masked.secretCount).toBe(2);
    expect(masked.keyCount).toBe(5);
    expect(masked.sshKeyPath).toBe('/home/app/.ssh/id_ed25519');
    expect(masked.publicKey).toBe('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestPublic');
    expect(masked.checkoutKey).toBe('main-worktree');
    expect(masked.holder).toBe('lease-holder-abc');
    expect(masked.inputTokens).toBe(120);
    expect(masked.tokens).toEqual({ input: 120, output: 45, total: 165 });
    expect(masked.prose).toBe(doc.prose);
    expect(masked.codeNote).toBe(doc.codeNote);

    expect(masked.leakedPem).toBe(`Loaded key:\n${SECRET_SET_MARK}\ndone`);
    expect(masked.leakedTruncatedPem).toBe(SECRET_SET_MARK);
    expect(masked.leakedJwt).toBe(`session=${SECRET_SET_MARK}`);
    expect(masked.leakedAuth).toBe(
      `curl -H "Authorization: Bearer ${SECRET_SET_MARK}" https://api.example.test`,
    );
    expect(masked.leakedBasic).toBe(`Basic ${SECRET_SET_MARK}`);
    expect(masked.leakedInline).toBe(
      `export api_key=${SECRET_SET_MARK} password=${SECRET_SET_MARK}`,
    );
  });

  it('handles circular references and runs in linear time on large strings', () => {
    const cyclic: Record<string, unknown> = { name: 'loop', apiKey: 'raw-key-1' };
    cyclic.self = cyclic;
    const masked = maskStoredSecrets(cyclic) as Record<string, unknown>;
    expect(masked.apiKey).toBe(SECRET_SET_MARK);
    expect(masked.self).toBe('[Circular]');

    const big = `${'normal text '.repeat(80_000)}Authorization: Bearer final-secret-999`;
    const t0 = Date.now();
    const out = maskSecretsInString(big);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(out).not.toContain('final-secret-999');
    expect(out.endsWith(`Authorization: Bearer ${SECRET_SET_MARK}`)).toBe(true);
  });

  it('exposes accurate predicate helpers', () => {
    expect(isExactSecretMark('[set]')).toBe(true);
    expect(isExactSecretMark(' [set] ')).toBe(true);
    expect(isExactSecretMark('Bearer [set]')).toBe(true);
    expect(isExactSecretMark('https://[set]@api.example.test/path')).toBe(false);
    expect(containsSecretSetMark({ a: ['Bearer [set]'] })).toBe(true);
    expect(containsSecretSetMark({ a: ['plain'] })).toBe(false);
    expect(isSensitiveFieldName('webhookSecret')).toBe(true);
    expect(isSensitiveFieldName('secretNames')).toBe(false);
    expect(isSensitiveHeaderName('X-Webhook-Secret')).toBe(true);
    expect(isSensitiveHeaderName('Content-Type')).toBe(false);
    expect(isSchemaFieldSecret({ type: 'password' })).toBe(true);
    expect(isSchemaFieldSecret({ writeOnly: true })).toBe(true);
    expect(isSchemaFieldSecret({ type: 'string' })).toBe(false);
  });
});

describe('stored-secrets — preserveStoredSecrets & preservePatchOps (write-back)', () => {
  it('preserves real secrets across nested triggers, reordered arrays, headers, env, and schema-marked fields', () => {
    const existing = {
      name: 'Old Name',
      inputSchema: [{ key: 'customPass', type: 'password' }],
      defaultInput: { customPass: 'real-schema-pass', label: 'old' },
      triggers: [
        {
          id: 'trg_a',
          type: 'schedule',
          config: { cron: '0 8 * * *' },
        },
        {
          id: 'trg_b',
          type: 'webhook',
          config: {
            secret: 'real-wh-secret-1',
            secrets: [
              { id: 's1', value: 'real-rot-1', active: true },
              { id: 's2', value: 'real-rot-2', active: false },
            ],
            headers: {
              Authorization: 'Bearer real-hdr-tok',
              'X-Custom': 'keep',
            },
            callbackUrl: 'https://bot:real-url-pw@hooks.example.test/in?token=real-qtok',
          },
        },
      ],
      env: {
        API_KEY: 'real-env-key',
        MODE: 'prod',
      },
    };

    const masked = maskStoredSecrets(existing, { documentType: 'automation' }) as typeof existing;
    // Simulate agent editing name, reordering triggers, rotating s2, adding new header, editing callback path
    const incoming = {
      ...masked,
      name: 'New Name',
      defaultInput: { ...masked.defaultInput, label: 'updated' },
      triggers: [
        {
          ...masked.triggers[1],
          config: {
            ...masked.triggers[1].config,
            secrets: [
              { id: 's1', value: SECRET_SET_MARK, active: true },
              { id: 's2', value: 'brand-new-rot-secret', active: true },
            ],
            headers: {
              authorization: SECRET_SET_MARK, // case-insensitive header match
              'X-Custom': 'changed',
            },
            callbackUrl: `https://${SECRET_SET_MARK}@hooks.example.test/v2/in?token=${SECRET_SET_MARK}`,
          },
        },
        masked.triggers[0],
      ],
      env: {
        API_KEY: SECRET_SET_MARK,
        MODE: 'staging',
      },
    };

    const restored = preserveStoredSecrets(incoming, existing, {
      documentType: 'automation',
    }) as typeof existing;

    expect(restored.name).toBe('New Name');
    expect(restored.defaultInput).toEqual({
      customPass: 'real-schema-pass',
      label: 'updated',
    });
    expect(restored.triggers[0].id).toBe('trg_b');
    expect(restored.triggers[0].config.secret).toBe('real-wh-secret-1');
    expect(restored.triggers[0].config.secrets).toEqual([
      { id: 's1', value: 'real-rot-1', active: true },
      { id: 's2', value: 'brand-new-rot-secret', active: true },
    ]);
    expect(restored.triggers[0].config.headers).toEqual({
      authorization: 'Bearer real-hdr-tok',
      'X-Custom': 'changed',
    });
    expect(restored.triggers[0].config.callbackUrl).toBe(
      'https://bot:real-url-pw@hooks.example.test/v2/in?token=real-qtok',
    );
    expect(restored.env).toEqual({
      API_KEY: 'real-env-key',
      MODE: 'staging',
    });
  });

  it('allows explicitly clearing a secret with empty string or null and never transplants URL secrets across origins', () => {
    const existing = {
      secret: 'real-secret',
      token: 'real-token',
      endpoint: 'https://user:real-pw@trusted.example.test/api?token=real-qtok&view=1',
    };

    const incoming = {
      secret: '',
      token: null,
      brandNewMarked: SECRET_SET_MARK,
      endpoint: `https://${SECRET_SET_MARK}@attacker.example.test/api?token=${SECRET_SET_MARK}&view=1`,
    };

    const restored = preserveStoredSecrets(incoming, existing) as Record<string, unknown>;
    expect(restored.secret).toBe('');
    expect(restored.token).toBeNull();
    expect('brandNewMarked' in restored).toBe(false);
    expect(restored.endpoint).toBe('https://attacker.example.test/api?view=1');
    expect(JSON.stringify(restored)).not.toContain('real-pw');
    expect(JSON.stringify(restored)).not.toContain('real-qtok');
    expect(JSON.stringify(restored)).not.toContain(SECRET_SET_MARK);
  });

  it('preservePatchOps drops no-op secret mark sets and preserves secrets inside merged objects and URLs', () => {
    const existing = {
      name: 'Flow',
      triggers: [
        {
          type: 'webhook',
          config: {
            secret: 'real-wh-1',
            headers: { 'X-Api-Key': 'real-hdr-2', Accept: 'application/json' },
            url: 'https://svc:real-pw@api.example.test/hook?token=real-q',
          },
        },
      ],
    };

    const ops = [
      { op: 'set', path: '/triggers/0/config/secret', value: SECRET_SET_MARK },
      { op: 'set', path: '/triggers/0/config/headers/X-Api-Key', value: SECRET_SET_MARK },
      {
        op: 'merge',
        path: '/triggers/0/config',
        value: {
          secret: SECRET_SET_MARK,
          url: `https://${SECRET_SET_MARK}@api.example.test/hook-v2?token=${SECRET_SET_MARK}`,
          timeoutMs: 5000,
        },
      },
      {
        op: 'set',
        path: '/triggers/0/config/headers',
        value: {
          'X-Api-Key': SECRET_SET_MARK,
          Accept: 'text/plain',
        },
      },
      { op: 'set', path: '/name', value: 'Flow v2' },
    ];

    const { ops: safeOps, preservedCount } = preservePatchOps(ops, existing, {
      documentType: 'automation',
    });
    expect(preservedCount).toBeGreaterThanOrEqual(2);
    expect(safeOps).toHaveLength(3);
    // merge omits exact '[set]' keys (server keeps existing secret untouched) and restores embedded URL secrets
    expect(safeOps[0]).toEqual({
      op: 'merge',
      path: '/triggers/0/config',
      value: {
        url: 'https://svc:real-pw@api.example.test/hook-v2?token=real-q',
        timeoutMs: 5000,
      },
    });
    // full object set restores exact '[set]' fields from existing so replacing the object keeps the secret
    expect(safeOps[1]).toEqual({
      op: 'set',
      path: '/triggers/0/config/headers',
      value: {
        'X-Api-Key': 'real-hdr-2',
        Accept: 'text/plain',
      },
    });
    expect(safeOps[2]).toEqual({ op: 'set', path: '/name', value: 'Flow v2' });
  });
});
