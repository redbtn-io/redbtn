/**
 * What the device_* tools do once a device is chosen, given a way to send it one
 * command. No transport in here. The MCP gateway carries the same file
 * (mcp-gateway `src/namespaces/device/core.ts`): change both.
 */
export interface DeviceReply {
  ok?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}
export type SendCommand = (mod: string, cmd: string, args?: Record<string, unknown>) => Promise<DeviceReply>;

export class DeviceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'DeviceError';
  }
}

const HINTS: Record<string, string> = {
  NOT_CONNECTED: 'No computer or phone is connected to the device over Bluetooth, so nothing was sent.',
  UNKNOWN_MODULE: 'The function running on this device has no such command. device_describe lists what it can do.',
  UNKNOWN_COMMAND: 'The function running on this device has no such command. device_describe lists what it can do.',
  UNKNOWN_FUNCTION: 'There is no function with that name for this device.',
  NOT_SIGNED: 'That function is not signed by its publisher, so the device refused it.',
  OTA_BUSY: 'The device is already installing something.',
};

type Json = Record<string, any>;

/** Send one command; the result, or a DeviceError worth reading. */
export async function call(send: SendCommand, mod: string, cmd: string, args?: Record<string, unknown>): Promise<Json> {
  const r = await send(mod, cmd, args);
  if (r.ok === true) return (r.result ?? {}) as Json;
  const code = r.error?.code || 'device_failed';
  const said = r.error?.message && r.error.message !== code ? r.error.message : '';
  throw new DeviceError(code, [HINTS[code], said].filter(Boolean).join(' ') || `The device answered ${code}.`);
}

/** Not for a remote caller: the device or the hub refuses them, or they are the raw update protocol. */
const HIDDEN = /^(link|claim|source|ota_.*)$/;

export async function describe(send: SendCommand): Promise<Json> {
  const d = await call(send, 'sys', 'describe');
  const f = await call(send, 'sys', 'functions');
  const s = await call(send, 'sys', 'status');
  return {
    running: f.running?.name,
    build: f.running?.build,
    ready: s.modules ?? {},
    // The names in the last list the device read from its source.
    installable: Array.isArray(f.known) ? f.known : [],
    spare: f.spare?.name,
    chip: d.chip,
    commands: ((d.modules ?? []) as Json[]).flatMap((m) =>
      ((m.commands ?? []) as Json[])
        .filter((c) => m.name !== 'sys' || !HIDDEN.test(String(c.name ?? c.cmd)))
        .map((c) => {
          const { name, cmd, ...rest } = c;
          return { command: `${m.name}.${name ?? cmd}`, ...rest };
        }),
    ),
  };
}

export async function run(send: SendCommand, command: unknown, args: unknown): Promise<Json> {
  const m = /^([a-z0-9_]+)\.([a-z0-9_]+)$/i.exec(typeof command === 'string' ? command.trim() : '');
  if (!m) throw new DeviceError('invalid_request', 'command must look like "sys.status". device_describe lists them.');
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    throw new DeviceError('invalid_request', 'args must be an object.');
  }
  return call(send, m[1], m[2], args as Record<string, unknown> | undefined);
}

export const TYPE_MAX = 400;
const TYPE_CHUNK = 80; // about 8 s at the board's typing speed; the hub waits 20 s for one command

export async function type(send: SendCommand, text: unknown): Promise<Json> {
  if (typeof text !== 'string' || !text) throw new DeviceError('invalid_request', 'text is required.');
  const t = text.replace(/\r\n?/g, '\n');
  if (t.length > TYPE_MAX) throw new DeviceError('too_long', `That is ${t.length} characters. Send at most ${TYPE_MAX} per call.`);
  const bad = [...new Set([...t].filter((c) => !/[\x20-\x7e\n\t]/.test(c)))];
  if (bad.length) {
    throw new DeviceError('untypable', `The device types a US keyboard and has no key for: ${bad.join(' ')}. Nothing was typed.`);
  }
  let typed = 0;
  while (typed < t.length) {
    const part = t.slice(typed, typed + TYPE_CHUNK);
    try {
      await call(send, 'hid', 'type', { text: part });
    } catch (e) {
      const err = e as DeviceError;
      if (typed === 0 && err.code !== 'TIMEOUT') throw err;
      throw new DeviceError(err.code ?? 'device_failed', `${err.message} Stopped after ${typed} of ${t.length} characters; some of the next ${part.length} may have been typed.`);
    }
    typed += part.length;
  }
  return { typed };
}

const MODS = new Map(Object.entries({
  ctrl: 1, control: 1, shift: 2, alt: 4, opt: 4, option: 4,
  gui: 8, win: 8, windows: 8, cmd: 8, command: 8, meta: 8, super: 8,
}));
const KEYS = new Map(Object.entries({
  enter: 0x28, return: 0x28, esc: 0x29, escape: 0x29, backspace: 0x2a, tab: 0x2b, space: 0x2c,
  '-': 0x2d, '=': 0x2e, '[': 0x2f, ']': 0x30, '\\': 0x31, ';': 0x33, "'": 0x34, '`': 0x35, ',': 0x36, '.': 0x37, '/': 0x38,
  capslock: 0x39, printscreen: 0x46, scrolllock: 0x47, pause: 0x48, insert: 0x49, home: 0x4a, pageup: 0x4b,
  delete: 0x4c, del: 0x4c, end: 0x4d, pagedown: 0x4e, right: 0x4f, left: 0x50, down: 0x51, up: 0x52, menu: 0x65,
}));

/** Key names to a HID usage code and modifier mask. */
export function keyCombo(keys: unknown): { code: number; mods: number } {
  const list = Array.isArray(keys) ? keys : [];
  if (!list.length) throw new DeviceError('invalid_request', 'keys is required, for example ["ctrl", "c"].');
  let code = 0;
  let mods = 0;
  for (const raw of list) {
    const k = String(raw).trim().toLowerCase();
    const mod = MODS.get(k);
    if (mod) { mods |= mod; continue; }
    const f = /^f([1-9]|1[0-2])$/.exec(k);
    const c = KEYS.get(k) ? KEYS.get(k)!
      : f ? 0x39 + Number(f[1])
      : /^[a-z]$/.test(k) ? 0x04 + k.charCodeAt(0) - 97
      : /^[1-9]$/.test(k) ? 0x1d + Number(k)
      : k === '0' ? 0x27 : 0;
    if (!c) throw new DeviceError('invalid_request', `Unknown key "${String(raw)}". Use a letter, a digit, f1 to f12, or: ${[...KEYS.keys()].join(' ')}.`);
    if (code) throw new DeviceError('invalid_request', 'Only one key plus modifiers (ctrl, shift, alt, win/cmd) per call.');
    code = c;
  }
  return { code, mods };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function key(send: SendCommand, keys: unknown): Promise<Json> {
  const { code, mods } = keyCombo(keys);
  try {
    await call(send, 'hid', 'key_down', { code, mods });
  } finally {
    // Also after a lost reply: the key may be down. One retry, since a held key keeps typing.
    await call(send, 'hid', 'key_up').catch(async (e) => {
      if ((e as DeviceError).code === 'NOT_CONNECTED') return;
      await call(send, 'hid', 'key_up');
    });
  }
  return { pressed: keys };
}

/**
 * Change what the device is. It downloads the function, restarts into it and comes
 * back, which takes about 35 s, so replies stop for a while on the way.
 */
export async function install(send: SendCommand, name: unknown, opts: { waitMs?: number; pollMs?: number } = {}): Promise<Json> {
  if (typeof name !== 'string' || !/^[\w-]{1,31}$/.test(name)) throw new DeviceError('invalid_request', 'function is required, for example "hid".');
  const before = await call(send, 'sys', 'functions');
  await call(send, 'sys', 'install', { name });
  const until = Date.now() + (opts.waitMs ?? 50_000);
  while (Date.now() < until) {
    await sleep(opts.pollMs ?? 3000);
    let now: Json;
    try {
      now = await call(send, 'sys', 'functions');
    } catch {
      continue; // restarting
    }
    if (now.running?.name === name && now.running?.slot !== before.running?.slot) {
      return { running: name, build: now.running.build };
    }
    if (now.install?.state === 'failed') {
      const code = now.install.err || 'install_failed';
      throw new DeviceError(code, `${HINTS[code] ?? `The install failed: ${code}.`}${now.install.msg ? ` ${now.install.msg}` : ''} It still runs ${now.running?.name}.`);
    }
  }
  return { installing: name, note: 'Not finished yet. Check with device_describe in half a minute; do not start it again.' };
}

export const DEVICE_TOOL_TEXT = {
  list: "List the user's own hardware devices (redbtn Core / redController boards) with their ids, names and whether they are online.",
  describe:
    'What a device can do right now: the function it is running, the functions it can switch to, and every command with its arguments. ' +
    'Commands change with the function, so call this before device_run.',
  run: 'Run one command on a device, by the names device_describe lists, for example command "hid.move" with args {"dx": 20, "dy": 0}.',
  install:
    'Change which function a device runs, for example "hid" (Bluetooth keyboard and mouse) or "base" (setup only). ' +
    'The device downloads it and restarts, which takes about 35 seconds, and stops doing what it did before.',
  type:
    `Type text on whatever computer or phone the device is connected to over Bluetooth, as a real keyboard (needs the "hid" function). US keyboard characters only, at most ${TYPE_MAX} per call, about 10 a second. ` +
    'A newline presses Enter. The device cannot see the screen, so make sure the right window has focus.',
  key: 'Press one key or shortcut on the computer or phone the device is connected to over Bluetooth (needs the "hid" function), for example ["enter"], ["ctrl", "c"] or ["cmd", "space"].',
};
