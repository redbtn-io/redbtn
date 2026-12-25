import { test, expect } from 'vitest';
import assert from 'node:assert/strict';
import { describe, install, key, keyCombo, run, type, type DeviceReply, type SendCommand } from '../../src/lib/tools/native/device-core';
import { DEVICE_TOOLS, pickDevice } from '../../src/lib/tools/native/device-tools';
import { enforceToolCapability, normalizeProfile } from '../../src/lib/permissions/enforce';
import { getDataToolRule } from '../../src/lib/permissions/tool-map';
import { isGuardedExecTool } from '../../src/lib/permissions/exec-guard';

const err = (code: string, message = code): DeviceReply => ({ ok: false, error: { code, message } });
function fake(answer: (c: string, args: any, n: number) => DeviceReply | undefined): { send: SendCommand; log: Array<[string, any]> } {
  const log: Array<[string, any]> = [];
  return { log, send: async (m, c, a) => { log.push([`${m}.${c}`, a]); return answer(`${m}.${c}`, a, log.length) ?? { ok: true, result: {} }; } };
}

test('every device tool is well formed, guarded, and fails safe without a user', async () => {
  for (const [name, def] of Object.entries(DEVICE_TOOLS)) {
    expect(def.server, name).toBe('device');
    expect(getDataToolRule(name)?.resource, name).toBe('device');
    expect(isGuardedExecTool(name), name).toBe(true);
    const r: any = await def.handler({}, { state: {}, runId: 'r', publisher: null } as any);
    expect(r.isError, name).toBe(true);
  }
});

test('denied without a grant; a grant covers only its device and verb', () => {
  expect(() => enforceToolCapability(null, 'device_type', { text: 'x' })).toThrow(/fail-closed/);
  const p = normalizeProfile({ name: 'p', capabilities: [{ resource: 'device', actions: ['read'], selector: '*' }, { resource: 'device', actions: ['control'], selector: 'env_a' }] });
  expect(() => enforceToolCapability(p, 'device_list', {})).not.toThrow();
  expect(() => enforceToolCapability(p, 'device_key', { device: 'env_a', keys: ['a'] })).not.toThrow();
  expect(() => enforceToolCapability(p, 'device_key', { device: 'env_b', keys: ['a'] })).toThrow();
  expect(() => enforceToolCapability(p, 'device_key', { keys: ['a'] })).toThrow();
});

test('picks a device only when it is clear which one', () => {
  const d = (environmentId: string, name: string, online = true) => ({ environmentId, name, online, installId: `i-${environmentId}` });
  const all = [d('env_a', 'Desk Core'), d('env_b', 'Car Core', false), d('env_c', 'Desk Core 2')];
  expect(pickDevice(all, 'desk core').environmentId).toBe('env_a');
  expect(pickDevice(all, 'env_c').environmentId).toBe('env_c');
  expect(() => pickDevice(all, undefined)).toThrow(/Several devices/);
  expect(() => pickDevice(all, 'car')).toThrow(/offline/);
  expect(() => pickDevice([], undefined)).toThrow(/no devices/);
});

test('device_describe lists runnable commands and leaves out refused ones', async () => {
  const { send } = fake((c) => ({
    'sys.describe': { ok: true, result: { chip: 'ESP32', modules: [
      { name: 'sys', commands: [{ name: 'status' }, { name: 'link' }, { name: 'claim' }, { name: 'source' }, { name: 'ota_begin' }] },
      { name: 'hid', commands: [{ name: 'move', args: [{ name: 'dx' }], help: 'Move' }] },
    ] } },
    'sys.functions': { ok: true, result: { running: { name: 'hid', build: 'b1' }, known: ['base', 'hid'] } },
    'sys.status': { ok: true, result: { modules: { hid: { ready: false } } } },
  } as Record<string, DeviceReply>)[c]);
  const d = await describe(send);
  assert.deepEqual(d.commands, [{ command: 'sys.status' }, { command: 'hid.move', args: [{ name: 'dx' }], help: 'Move' }]);
  assert.deepEqual([d.running, d.installable], ['hid', ['base', 'hid']]);
});

test('device_run checks its input and passes the device error on', async () => {
  const f = fake((c) => (c === 'hid.click' ? err('NOT_CONNECTED') : undefined));
  await assert.rejects(run(f.send, 'status', {}), /must look like/);
  await assert.rejects(run(f.send, 'sys.status', [1]), /args must be an object/);
  assert.equal(f.log.length, 0);
  await assert.rejects(run(f.send, 'hid.click', {}), /No computer or phone is connected/);
});

test('device_type splits long text in order, and refuses what it cannot type before typing', async () => {
  const f = fake(() => undefined);
  const text = 'abcdefghij'.repeat(20);
  assert.deepEqual(await type(f.send, text), { typed: 200 });
  assert.equal(f.log.map(([, a]) => a.text).join(''), text);
  assert.ok(f.log.every(([, a]) => a.text.length <= 80));
  const g = fake(() => undefined);
  await assert.rejects(type(g.send, 'caf\u00e9'), /no key for: \u00e9/);
  await assert.rejects(type(g.send, 'x'.repeat(401)), /at most 400/);
  assert.equal(g.log.length, 0);
  const h = fake((_c, _a, n) => (n === 2 ? err('TIMEOUT', 'late') : undefined));
  await assert.rejects(type(h.send, text), /Stopped after 80 of 200/);
  assert.equal(h.log.length, 2);
});

test('device_key maps names and always lets go', async () => {
  assert.deepEqual(keyCombo(['Ctrl', 'C']), { code: 6, mods: 1 });
  assert.deepEqual(keyCombo(['cmd', 'shift', '4']), { code: 0x21, mods: 10 });
  assert.deepEqual(keyCombo(['f12']), { code: 0x45, mods: 0 });
  assert.deepEqual(keyCombo(['win']), { code: 0, mods: 8 });
  assert.throws(() => keyCombo(['a', 'b']), /Only one key/);
  assert.throws(() => keyCombo(['constructor']), /Unknown key/);
  assert.throws(() => keyCombo([]), /required/);
  const f = fake((c) => (c === 'hid.key_down' ? err('TIMEOUT') : undefined));
  await assert.rejects(key(f.send, ['a']));
  assert.deepEqual(f.log.map(([c]) => c), ['hid.key_down', 'hid.key_up']);
  const g = fake((c, _a, n) => (c === 'hid.key_up' && n === 2 ? err('TIMEOUT') : undefined));
  await key(g.send, ['a']);
  assert.deepEqual(g.log.map(([c]) => c), ['hid.key_down', 'hid.key_up', 'hid.key_up']);
});

test('device_install waits through the restart, and reports a failure', async () => {
  const fn = (name: string, slot: string, inst: object = { state: 'idle' }): DeviceReply => ({ ok: true, result: { running: { name, slot, build: 'b' }, install: inst } });
  const ok = fake((c, _a, n) => (c === 'sys.functions' ? (n === 1 ? fn('hid', 'app1') : n < 5 ? err('environment_offline') : fn('base', 'app0')) : undefined));
  assert.deepEqual(await install(ok.send, 'base', { pollMs: 1 }), { running: 'base', build: 'b' });
  assert.equal(ok.log.filter(([c]) => c === 'sys.install').length, 1);
  const bad = fake((c, _a, n) => (c === 'sys.functions' ? (n === 1 ? fn('hid', 'app1') : fn('hid', 'app1', { state: 'failed', err: 'UNKNOWN_FUNCTION' })) : undefined));
  await assert.rejects(install(bad.send, 'nope', { pollMs: 1 }), /no function with that name.*still runs hid/);
  const slow = fake((c) => (c === 'sys.functions' ? fn('hid', 'app1', { state: 'downloading' }) : undefined));
  assert.equal((await install(slow.send, 'base', { pollMs: 1, waitMs: 20 })).installing, 'base');
});
