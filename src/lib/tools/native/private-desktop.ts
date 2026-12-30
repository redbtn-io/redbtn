/** Private desktop actions never resolve a personal connector or accept a target. */
import { destroys } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult } from '../native-registry';
import { callPrivateDesktop, type DesktopOperation } from '../../run/private-desktops';

const actions = ['start', 'status', 'screenshot', 'click', 'move', 'scroll', 'type', 'key', 'end'];
const coordinate = (maximum: number) => ({ type: 'integer', minimum: 0, maximum });
const offset = { type: 'integer', minimum: -2000, maximum: 2000 };
const integer = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function operation(args: Record<string, unknown>): { op: DesktopOperation; request?: object } | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const only = (...keys: string[]) => Object.keys(args).every(k => k === 'action' || keys.includes(k));
  const { action, x, y, dx = 0, dy = 0, button = 'left', double = false, keys, text } = args;
  switch (action) {
    case 'start': case 'status': case 'end':
      return only() ? { op: action } : null;
    case 'screenshot':
      return only() ? { op: 'request', request: { action: 'screenshot', format: 'png' } } : null;
    case 'move': case 'click': {
      if (!integer(x, 0, 1279) || !integer(y, 0, 799)) return null;
      if (action === 'move') return only('x', 'y') ? { op: 'request', request: { action: 'mouse', op: 'move', x, y } } : null;
      if (!only('x', 'y', 'button', 'double') || typeof button !== 'string' ||
          !['left', 'middle', 'right'].includes(button) || typeof double !== 'boolean') return null;
      return { op: 'request', request: { action: 'mouse', op: 'click', x, y, button, double } };
    }
    case 'scroll':
      if (!only('dx', 'dy') || !integer(dx, -2000, 2000) || !integer(dy, -2000, 2000) || (!dx && !dy)) return null;
      return { op: 'request', request: { action: 'mouse', op: 'scroll', dx, dy } };
    case 'type':
      if (!only('text') || typeof text !== 'string' || !text.length || text.length > 2000) return null;
      return { op: 'request', request: { action: 'keyboard', op: 'type', text } };
    case 'key':
      if (!only('keys') || !Array.isArray(keys) || !keys.length || keys.length > 6 ||
          !keys.every(k => typeof k === 'string' && !!k.trim() && k.length <= 32)) return null;
      return { op: 'request', request: { action: 'keyboard', op: 'tap', keys } };
    default:
      return null;
  }
}

function failure(message: string): NativeMcpResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const privateDesktop: NativeToolDefinition = {
  annotations: destroys(),
  server: 'redbtn',
  description: 'Use an isolated desktop assigned only to this agent. Start once, then check status until ready. ' +
    'Take a screenshot before input. Use its pixel coordinates for click and move. Type enters text, key taps a chord, ' +
    'and scroll uses dx/dy. If paused, wait for the owner to return control. Never substitute a personal machine ' +
    'or replay an uncertain input. End releases this desktop.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { type: 'string', enum: actions },
      x: coordinate(1279), y: coordinate(799),
      button: { type: 'string', enum: ['left', 'middle', 'right'] },
      double: { type: 'boolean' }, dx: offset, dy: offset,
      text: { type: 'string', minLength: 1, maxLength: 2000 },
      keys: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 32 }, minItems: 1, maxItems: 6,
        description: 'One chord, for example ["Control","L"] or ["Enter"].' },
    },
  },
  handler: async (args, context) => {
    const call = operation(args);
    if (!call) return failure('Invalid private desktop action or parameters. Do not pass a target or identity.');
    try {
      const body = await callPrivateDesktop(context, call.op, call.request);
      if (body.error === 'not_started') return failure('No private desktop yet. Call start before requesting an action.');
      if (body.error) return failure('Private desktop unavailable (' + body.error + '). Check status before continuing.');
      const { status, environmentId, name, expiresAt, result } = body;
      if (typeof status !== 'string' || !['starting', 'ready', 'paused', 'ended', 'none'].includes(status) ||
          (environmentId != null && (typeof environmentId !== 'string' || !/^vd_[A-Za-z0-9_-]+$/.test(environmentId))) ||
          (status === 'ready' && !environmentId)) return failure('Invalid private desktop response.');
      if (call.op === 'request' && (status !== 'ready' || result?.ok !== true)) {
        return failure('Private desktop action not confirmed (' + status + '). Check status before continuing.');
      }
      const summary = {
        status,
        ...(environmentId && { environmentId, path: '/connections/environments/desktops?desktop=' + environmentId }),
        ...(typeof name === 'string' && { name }),
        ...(typeof expiresAt === 'string' && { expiresAt }),
      };
      if (args.action === 'screenshot') {
        const { width, height, base64, format } = result.image ?? {};
        const mimeType = result.image?.mimeType ?? (format === 'jpeg' ? 'image/jpeg' : format === 'png' ? 'image/png' : undefined);
        if (!integer(width, 1, 16384) || !integer(height, 1, 16384) || typeof base64 !== 'string' ||
            !base64 || base64.length > 12 * 1024 * 1024 || !['image/jpeg', 'image/png'].includes(mimeType) ||
            Buffer.from(base64, 'base64').toString('base64') !== base64) {
          return failure('Private desktop screenshot unavailable.');
        }
        // Stream handlers consume JSON. Graph vision paths consume the MCP
        // image directly and should never see the pixels as model text.
        const image = { width, height, mimeType, ...(context.privateDesktopStream && { base64 }) };
        return { content: [
          { type: 'text', text: JSON.stringify({ ...summary, image }) },
          { type: 'image', data: base64, mimeType },
        ] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(summary) }] };
    } catch {
      return failure('Private desktop request not confirmed. Check status and screenshot before any further input.');
    }
  },
};

export default privateDesktop;
