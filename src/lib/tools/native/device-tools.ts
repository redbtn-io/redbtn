/**
 * device-tools: device_* native tools for the user's own hardware devices
 * (redbtn Core, code name redController).
 *
 * A device is an environment of kind 'device', reached over the same Redis
 * request/reply relay as desktops and browsers, with kind:'device' and
 * request { mod, cmd, args }. Its commands depend on the function it is running,
 * so the tools are generic: device_describe says what is there, device_run runs it.
 *
 * Errors come back as { ok:false, error:{ code, message } } with isError; nothing throws
 * into the run.
 */
import { reads, destroys, type ToolAnnotations } from '../tool-annotations';
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { visibleToAgent } from './_environment-target';
import { resolveRunUserId } from './_run-identity';
import { requestDesktopRaw } from './desktop-request';
import { DEVICE_TOOL_TEXT as TEXT, DeviceError, describe, install, key, run, type, type DeviceReply, type SendCommand } from './device-core';
import { maskStoredSecrets } from '../../utils/stored-secrets';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export interface DeviceRow {
  environmentId: string;
  name: string;
  installId: string;
  online: boolean;
}

function textResult(value: unknown, isError = false): NativeMcpResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}

async function listDevices(userId: string): Promise<DeviceRow[]> {
  const mongoose = await import('mongoose');
  const db = (mongoose.connection ?? (mongoose as AnyObject).default?.connection)?.db;
  if (!db) throw new DeviceError('device_failed', 'Database connection not available.');
  const docs = await db.collection('environments').find({ userId, kind: 'device' }).sort({ updatedAt: -1 }).toArray();
  if (!docs.length) return [];
  const { default: Redis } = await import('ioredis');
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: 3 });
  try {
    return await Promise.all(
      docs.map(async (d: AnyObject) => ({
        environmentId: String(d.environmentId),
        name: String(d.name ?? ''),
        installId: String(d.installId ?? ''),
        online: !!d.installId && (await redis.exists(`desktop:presence:${userId}:${d.installId}`)) === 1,
      })),
    );
  } finally {
    redis.disconnect();
  }
}

const label = (d: DeviceRow): string => `${d.name || '(unnamed)'} [${d.environmentId}]`;

/** The one device a call means. An exact id or name beats a partial name; never a guess between several. */
export function pickDevice(devices: DeviceRow[], wanted: unknown): DeviceRow {
  const q = typeof wanted === 'string' ? wanted.trim().toLowerCase() : '';
  if (!devices.length) throw new DeviceError('no_device', 'This account has no devices. One is added under Environments in redbtn.');
  const exact = devices.filter((d) => d.environmentId.toLowerCase() === q || d.name.toLowerCase() === q);
  const hits = !q ? devices : exact.length ? exact : devices.filter((d) => d.name.toLowerCase().includes(q));
  if (!hits.length) throw new DeviceError('no_device', `No device matches "${String(wanted)}". Devices: ${devices.map(label).join(', ')}.`);
  const online = hits.filter((d) => d.online);
  if (online.length === 1) return online[0];
  if (!online.length) throw new DeviceError('device_offline', `${hits.map(label).join(', ')} ${hits.length === 1 ? 'is' : 'are'} offline.`);
  throw new DeviceError('ambiguous_device', `Several devices are online, pass \`device\`: ${online.map(label).join(', ')}.`);
}

const TARGET = Symbol('selected device');
function makeTool(
  annotations: ToolAnnotations,
  description: string,
  properties: AnyObject,
  required: string[],
  act: (send: SendCommand, args: AnyObject) => Promise<unknown>,
): NativeToolDefinition {
  return {
    description,
    annotations,
    server: 'device',
    inputSchema: {
      type: 'object',
      properties: {
        ...properties,
        device: {
          type: 'string',
          description: 'Which device: environmentId, or part of its name. Optional when exactly one is online. device_list shows them.',
        },
      },
      required,
    },
    async bindTarget(args, context) {
      const userId = String(resolveRunUserId(context) || context?.state?.options?.userId || '').trim();
      if (!userId) throw new DeviceError('device_failed', 'No userId available for device access.');
      const target = pickDevice(await listDevices(userId), args?.device);
      return { args: { ...args, [TARGET]: target }, environmentId: target.environmentId };
    },
    handler: (args, context) =>
      guarded(context, async (userId) => {
        const target = (args as { [TARGET]?: DeviceRow })?.[TARGET] ?? pickDevice(await listDevices(userId), args?.device);
        context?.publisher?.emit?.('log', `device tool → ${label(target)}`);
        return act(
          async (mod, cmd, cmdArgs) =>
            (await requestDesktopRaw({
              userId,
              installId: target.installId,
              kind: 'device',
              payload: { request: { mod, cmd, ...(cmdArgs ? { args: cmdArgs } : {}) } },
              timeoutMs: 25_000,
            })) as DeviceReply,
          args || {},
        );
      }),
  };
}

async function guarded(context: NativeToolContext, act: (userId: string) => Promise<unknown>): Promise<NativeMcpResult> {
  try {
    const userId = String(resolveRunUserId(context) || context?.state?.options?.userId || '').trim();
    if (!userId) throw new DeviceError('device_failed', 'No userId available in run context; cannot target any device.');
    return textResult({ ok: true, ...((await act(userId)) as AnyObject) });
  } catch (err) {
    const code = err instanceof DeviceError ? err.code : 'device_failed';
    return textResult({ ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } }, true);
  }
}

export const DEVICE_TOOLS: Record<string, NativeToolDefinition> = {
  device_list: {
    description: TEXT.list,
    annotations: reads(),
    server: 'device',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: (_args, context) =>
      guarded(context, async (userId) =>
        maskStoredSecrets(
          {
            devices: (await listDevices(userId)).filter((d) => visibleToAgent(_args, d.environmentId)).map(({ environmentId, name, online }) => ({ environmentId, name, online })),
          },
          { documentType: 'environment' },
        ),
      ),
  },
  // Asking the device can confirm a pending firmware update.
  device_describe: makeTool(destroys(), TEXT.describe, {}, [], (send) => describe(send)),
  device_run: makeTool(
    destroys(),
    TEXT.run,
    {
      command: { type: 'string', description: 'Command name from device_describe, for example "sys.status".' },
      args: { type: 'object', description: 'Arguments for that command, as device_describe lists them.' },
    },
    ['command'],
    async (send, a) => ({ result: await run(send, a.command, a.args) }),
  ),
  device_install: makeTool(
    destroys(),
    TEXT.install,
    { function: { type: 'string', description: 'Function name, from `installable` in device_describe.' } },
    ['function'],
    (send, a) => install(send, a.function),
  ),
  device_type: makeTool(destroys(), TEXT.type, { text: { type: 'string', description: 'What to type.' } }, ['text'], (send, a) => type(send, a.text)),
  device_key: makeTool(
    destroys(),
    TEXT.key,
    { keys: { type: 'array', items: { type: 'string' }, description: 'Modifiers (ctrl, shift, alt, win/cmd) plus at most one key.' } },
    ['keys'],
    (send, a) => key(send, a.keys),
  ),
};
