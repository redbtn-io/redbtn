import { runControlRegistry } from '../../run/RunControlRegistry';
import { hasLegacyExecWildcard, RUN_SCOPE } from '../../permissions/workspace-grants';
import { getCapabilityProfile, getCapabilityScopeKey } from '../../run/contextLookup';
import { decide } from '../../permissions/matcher';
import { isFailClosedResource } from '../../permissions/enforce';
import { getDataToolRule } from '../../permissions/tool-map';
import type { CapabilityProfile } from '../../permissions/types';
import { elementsAccess, elementsAvailable, isElementsTool } from '../elements-access';
import { getNativeRegistry, type NativeToolContext, type NativeToolDefinition, type NativeToolInfo } from '../native-registry';
import { isAllowed, META_TOOL_NAMES, readConfig } from '../native/list-available-tools';
import { gatewayCatalog, type Catalog, type Tool } from './gateway';
import { toolEffect } from './effect';

export function nativeTool(name: string, definition: NativeToolDefinition | NativeToolInfo): Tool {
  const { server, description, inputSchema, annotations } = definition;
  return { name, source: 'native', namespace: server || 'system', description, inputSchema, effect: toolEffect(annotations) };
}

export function address(tool: Tool) {
  return tool.source === 'native' ? tool.name : 'gateway:' + tool.namespace + '/' + tool.name;
}

function gatewayEnabled(profile?: CapabilityProfile) {
  return profile?.capabilities.some(g => {
    const selector = g.selector.trim();
    return g.resource === 'tool' && g.actions.includes('execute') &&
      (selector.startsWith('gateway:') || (selector.endsWith('*') && 'gateway:'.startsWith(selector.slice(0, -1))));
  });
}

const broad = new Set(['list_namespaces', 'list_libraries', 'desktop_list', 'device_list', 'browser_list']);

// Discovery asks whether any target is possible. The registry checks the
// concrete arguments, derived grants, workspace aliases and guard at dispatch.
function canUseNative(name: string, profile?: CapabilityProfile) {
  const rule = getDataToolRule(name);
  if (!rule) return true;
  if (!profile) return !isFailClosedResource(rule.resource);
  return [rule, ...(rule.extraChecks ?? [])].every(check => {
    const actions = new Set([check.action]);
    if (check.actionFor) {
      actions.add(check.actionFor({ op: 'get', action: 'list', checkOnly: true }));
      actions.add(check.actionFor({ events: [{ evaluate: true }] }));
    }
    if (check.resource === 'workspace' && hasLegacyExecWildcard(profile)) return true;
    return profile.capabilities.some(grant => {
      if (grant.resource !== check.resource || !grant.actions.some(a => actions.has(a))) return false;
      const selector = grant.selector.trim();
      if (!selector || selector === 'none') return false;
      if (broad.has(name)) return selector === '*';
      if (name === 'private_desktop') return decide(profile, 'computer', 'control', 'private-desktop').allowed;
      return check.resource !== 'computer' || selector !== 'private-desktop';
    });
  });
}

export function allowed(context: NativeToolContext, tool: Tool, profile: CapabilityProfile | undefined) {
  if (META_TOOL_NAMES.has(tool.name) || !isAllowed(tool.name, readConfig(context.state))) return false;
  if (context.meta && !context.meta.allow(tool.source, tool.namespace, tool.name, tool.effect)) return false;
  // Preserve invoke_tool's tool-name gate, even for natives outside the data map.
  if (profile && !decide(profile, 'tool', 'execute', address(tool)).allowed) return false;
  return tool.source === 'native' || !!profile;
}

export async function catalog(context: NativeToolContext, source?: string, namespace?: string): Promise<Catalog> {
  const profile: CapabilityProfile | undefined = getCapabilityProfile(context.state);
  const registry = getNativeRegistry();
  if (profile && !decide(profile, 'tool', 'execute', 'call_tool').allowed) return { tools: [] };
  // For a registered run, writable state cannot supply a missing grant.
  // A trusted subgraph can have a profile even when the parent has none.
  const run = runControlRegistry.get(context.runId ?? undefined);
  const registered = !run || run.capabilityProfile || getCapabilityScopeKey(context.state) !== RUN_SCOPE;
  const remote = source !== 'native' && registered && gatewayEnabled(profile)
    ? gatewayCatalog(context) : Promise.resolve<Catalog>({ tools: [] });
  const native = source === 'gateway' ? [] : registry.listTools();
  const elements = native.some(t => isElementsTool(t.name)) &&
    await elementsAvailable(elementsAccess(context.state, false, context.toolId, context.listedTools));
  const { tools, unavailable } = await remote;
  const all: Tool[] = native.filter(t => t.server !== 'meta' && canUseNative(t.name, profile) &&
    (!isElementsTool(t.name) || elements))
    .map(t => nativeTool(t.name, t));
  // Check against the whole registry, including denied and hidden tools.
  // A caller cannot bypass a denial by explicitly requesting its gateway copy.
  all.push(...tools.filter(t => !registry.has(t.name)));
  return {
    tools: all.filter(t => (!namespace || t.namespace === namespace || t.namespace.startsWith(namespace + '/')) &&
      allowed(context, t, profile)),
    unavailable,
  };
}

const noise = new Set(
  'a an the to of for in on my and or with by from tool tools me please can you i what is are s'.split(' '),
);
function words(text: string) {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !noise.has(w)).map(w =>
    w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' :
    w !== 'meeting' && w !== 'messaging' && w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) :
    w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))];
}

// Terms people say in place of the API name.
const synonyms = new Map([
  ['text', ['sms', 'messaging']], ['sms', ['messaging']], ['email', ['gmail', 'mail']],
  ['mail', ['gmail', 'email']], ['calendar', ['gcal']], ['meeting', ['event']], ['agenda', ['calendar']],
  ['schedule', ['calendar', 'insert']], ['deploy', ['redeploy', 'lifecycle']], ['redeploy', ['lifecycle']],
  ['message', ['messaging', 'chat']], ['dm', ['message']], ['post', ['send']],
  ['computer', ['desktop']], ['screen', ['screenshot']], ['phone', ['call']],
  ['find', ['search', 'list']], ['show', ['list', 'get']], ['create', ['insert', 'add']],
  ['pr', ['pull']], ['folder', ['dir']], ['picture', ['image']],
]);

export function rank(tools: Tool[], query: string) {
  const terms = words(query.slice(0, 300)).slice(0, 24);
  const calendar = terms.some(term => ['calendar', 'agenda', 'meeting'].includes(term));
  return tools.map(tool => {
    if (tool.name.toLowerCase() === query.toLowerCase()) return { tool, score: Infinity };
    const name = words(tool.name);
    const area = words(tool.namespace);
    const desc = words(tool.description.slice(0, 600));
    let score = 0;
    for (const term of terms) {
      const alternatives = synonyms.get(term) ?? [];
      const match = name.includes(term) ? 14 : area.includes(term) ? 12 :
        alternatives.some(a => name.includes(a) || area.includes(a)) ? 10 :
        name.some(w => term.length >= 3 && w.startsWith(term)) ? 6 :
        desc.includes(term) ? 3 : alternatives.some(a => desc.includes(a)) ? 1 : 0;
      if (match) score += match + 6;
    }
    if (score && terms.includes('text') && tool.namespace === 'twilio/messaging' && name.includes('send')) score += 12;
    if (score && terms.includes('message') && name.includes('send')) score += 2;
    // A calendar or meeting lookup usually starts without an event id.
    // Prefer listing events to fetching one by id. An explicit action
    // such as get, insert or delete still outweighs this preference.
    if (score && calendar && area.includes('calendar') && name.includes('event')) {
      if (name.includes(terms.includes('schedule') ? 'insert' : 'list')) score += 10;
    }
    return { tool, score };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score ||
    a.tool.name.length - b.tool.name.length || a.tool.name.localeCompare(b.tool.name)).map(hit => hit.tool);
}

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1])));
    }
    row = next;
  }
  return row[b.length];
}

export function closest(tools: Tool[], name: string) {
  return tools.map(t => ({ name: t.name, namespace: t.namespace, d: distance(name.slice(0, 128), t.name) }))
    .sort((a, b) => a.d - b.d).slice(0, 3).map(({ name, namespace }) => ({ name, namespace }));
}
