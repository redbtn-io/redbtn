import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

// Run after npm run build, like the real worker integration tests. The recording
// comes from node tests/compat/record-alpha.cjs, never from the checkout.
it('matches 0.0.354-alpha on merged jobs, chat images, graph steps and all native callers', () => {
  const expected = JSON.parse(readFileSync(join(__dirname, '0.0.354-alpha.json'), 'utf8'));
  const actual = JSON.parse(execFileSync(process.execPath, [
    join(__dirname, 'alpha.cjs'), resolve(__dirname, '../..'),
  ], { encoding: 'utf8', timeout: 50000 }));
  // The intentional exception for missing state applies to both job formats.
  expect(expected.jobs['missing state'].input.a).toBe('{{state:ns.empty}}');
  Object.assign(expected.jobs['missing state'].input, { a: '', b: 'before  after' });
  expected.jobs['with chat'].input.defaultKey = '';
  expect(Object.keys(actual.tools)).toHaveLength(209);
  expect(actual).toEqual(expected);
});
