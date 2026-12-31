import { describe, expect, it } from 'vitest';
import { lineHasSecret, patchHasSecret } from '../../src/lib/workspaces/rescue-secrets';
import { describeRescue } from '../../src/lib/workspaces/rescue';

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
  it('says what the run shows in one sentence, and nothing when nothing was needed', () => {
    const base = { repository: '', branch: 'red/rescue-run_1', node: '10.100.0.4' };
    expect(describeRescue({ ...base, status: 'clean' })).toBe('');
    expect(describeRescue({ ...base, status: 'saved' })).toBe('Work saved to red/rescue-run_1.');
    expect(describeRescue({ ...base, status: 'waiting' })).toBe('Waiting: 10.100.0.4 is away, next try when it is back.');
    expect(describeRescue({ ...base, status: 'waiting', reason: 'the push did not complete', nextTryAt: new Date('2026-12-31T14:05:30Z') }))
      .toBe('Waiting: the push did not complete, next try 2026-12-31 14:05 UTC.');
    expect(describeRescue({ ...base, status: 'waiting', reason: 'the workspace is in use' })).toBe('Waiting: the workspace is in use, next try when it is free.');
    expect(describeRescue({ ...base, status: 'expired', reason: 'the push did not complete' })).toBe('Not saved: the push did not complete, tried for 7 days.');
    expect(describeRescue({ ...base, status: 'denied' })).toBe('Not saved: this lane may not push; it stays on the kept volume.');
    expect(describeRescue({ ...base, status: 'expired' })).toBe('Not saved: 10.100.0.4 did not come back within 7 days.');
    expect(describeRescue({ ...base, status: 'reused' })).toBe('Not saved: a newer run used the folder after this lane ended.');
    expect(describeRescue({ ...base, repository: 'api', status: 'failed', reason: 'the push did not complete.' }))
      .toBe('api: Not saved: the push did not complete; it stays on the kept volume.');
    for (const status of ['secret', 'exists', 'too-large', 'missing', 'failed'] as const) {
      const text = describeRescue({ ...base, status });
      expect(text, status).toMatch(/^Not saved: [^.]+\.$/);
    }
  });
});
