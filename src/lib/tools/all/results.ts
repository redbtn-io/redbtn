import { createHash, randomUUID } from 'node:crypto';
import type { NativeMcpResult, NativeToolContext } from '../native-registry';
import { getCapabilityProfile } from '../../run/contextLookup';
import { currentInvocation, requireRunIdentity, runOwnerKey } from '../../run/identity';
import type { Tool } from './gateway';

export const MAX_BYTES = 6000;
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const json = (value: unknown, isError = false): NativeMcpResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError }),
});

export function inputs(tool: Tool, budget = 1250) {
  const { properties = {}, required = [] } = tool.inputSchema;
  const parts: string[] = [];
  const keys = Object.keys(properties).sort((a, b) => Number(required.includes(b)) - Number(required.includes(a)));
  for (const key of keys) {
    const prop = properties[key] ?? {};
    const type = prop.type === 'array' ? (prop.items?.type ?? 'any') + '[]' : prop.type ?? 'any';
    const choices = prop.enum ? '(' + prop.enum.join('|') + ')' : '';
    const part = key + (required.includes(key) ? '*' : '') + ':' + type + choices;
    if (bytes([...parts, part]) > budget) {
      parts.push('...');
      break;
    }
    parts.push(part);
  }
  return parts.join(', ');
}

// Offset counts UTF-16 code units. Measure the JSON after escaping, and
// never split a surrogate pair between pages.
function chunk(text: string, offset: number) {
  let size = Math.min(text.length - offset, 5300);
  while (bytes(text.slice(offset, offset + size)) > 5400) size = Math.floor(size * 0.8);
  if (/[\uD800-\uDBFF]/.test(text.charAt(offset + size - 1))) size--;
  return text.slice(offset, offset + size);
}

export function schemaPage(tool: Tool, offset: number) {
  const raw = JSON.stringify(tool.inputSchema);
  if (offset < 0 || !Number.isSafeInteger(offset) || offset >= raw.length) return json({ error: 'Invalid schema offset.' }, true);
  if (!offset && bytes({ inputSchema: tool.inputSchema }) <= MAX_BYTES) return json({ inputSchema: tool.inputSchema });
  const schemaPart = chunk(raw, offset);
  const end = offset + schemaPart.length;
  return json({ schemaPart, ...(end < raw.length && { nextOffset: end, hint: 'Repeat search_tools with this offset.' }) });
}

interface Saved {
  owner: string;
  text: string;
  expires: number;
  failed: boolean;
}

const pages = new Map<string, Saved>();
function owner(context: NativeToolContext, tool: Tool) {
  const identity = requireRunIdentity(context);
  const active = currentInvocation();
  return createHash('sha256').update(JSON.stringify([
    runOwnerKey(identity), active?.run.runId ?? identity.runId, identity.streamId, identity.sessionId, context.nodeId,
    context.privateDesktopAgentId, active?.scope, getCapabilityProfile(), context.credentials?.headers,
    identity.authToken, identity.gatewayToken, tool.source, tool.namespace, tool.name,
  ])).digest('hex');
}

function page(id: string, saved: Saved, offset: number) {
  const part = chunk(saved.text, offset);
  const end = offset + part.length;
  return json({
    part, ...(saved.failed && { error: 'Tool reported failure.' }),
    ...(end < saved.text.length && {
      cursor: id + ':' + end,
      hint: 'More available for 3 minutes. Use call_tool with the same name and namespace, args {}, and this cursor. No rerun.',
    }),
  }, saved.failed);
}

export function readPage(context: NativeToolContext, tool: Tool, cursor: string) {
  const [id, index] = cursor.split(':');
  const saved = pages.get(id);
  const offset = Number(index);
  if (!saved || saved.expires <= Date.now() || saved.owner !== owner(context, tool) ||
      !Number.isSafeInteger(offset) || offset < 0 || offset >= saved.text.length) {
    return json({ error: 'Invalid or expired cursor. The tool was not run.' }, true);
  }
  return page(id, saved, offset);
}

export function shortResult(context: NativeToolContext, tool: Tool, result: NativeMcpResult) {
  const images = result.content.filter(c => c.type === 'image');
  let text = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (images.length) {
    // Keep pixels in MCP image blocks, outside the model's text budget.
    for (const image of images) {
      if (!image.data) continue;
      // The voice transport looks for a data URL before an image block.
      // Replace the whole URL so the marker never passes as image bytes.
      text = text.split(`data:${image.mimeType};base64,${image.data}`).join('[see attached image]')
        .split(image.data).join('[see attached image]');
    }
  }
  if (Buffer.byteLength(text) <= MAX_BYTES) {
    return { content: [{ type: 'text' as const, text }, ...images], isError: result.isError };
  }
  const id = randomUUID();
  const saved = { owner: owner(context, tool), text, expires: Date.now() + 180_000, failed: !!result.isError };
  const first = page(id, saved, 0);
  if (Buffer.byteLength(text) > 2_000_000) {
    return json({ part: chunk(text, 0), truncated: true,
      hint: 'Over 2 MB. Request a narrower range or smaller page from the source. Check before repeating any action.' }, result.isError);
  }
  for (const [key, value] of pages) if (value.expires <= Date.now() || pages.size >= 16) pages.delete(key);
  pages.set(id, saved);
  setTimeout(() => pages.delete(id), 180_000).unref();
  first.content.push(...images);
  return first;
}
