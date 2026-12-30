import Ajv from 'ajv';
import { reads, destroys } from '../tool-annotations';
import { getCapabilityProfile } from '../../run/contextLookup';
import { getNativeRegistry, type NativeToolDefinition } from '../native-registry';
import { META_TOOL_NAMES } from '../native/list-available-tools';
import { coerceArgsToSchema } from '../coerce-args';
import { callGateway, type Tool } from './gateway';
import { address, allowed, catalog, closest, nativeTool, rank } from './catalog';
import { bytes, inputs, json, MAX_BYTES, readPage, schemaPage, shortResult } from './results';

const namespace = { type: 'string', description: 'Native server or gateway namespace, e.g. google/gmail.' };
const hint = '* required. For full inputs use search_tools with query set to the exact name, namespace and full true.';
const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export const searchTools: NativeToolDefinition = {
  annotations: reads(),
  server: 'meta',
  description: 'Find native and gateway tools by task. Omit query for areas and counts. Call a match with call_tool.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      source: { type: 'string', enum: ['native', 'gateway'] },
      namespace,
      limit: { type: 'integer', description: 'Default 6, maximum 12.' },
      full: { type: 'boolean', description: 'Return the full schema for an exact tool name.' },
      offset: { type: 'integer', description: 'Next schema offset, when provided.' },
    },
  },
  async handler(args, context) {
    const query = string(args?.query);
    const source = string(args?.source);
    if (source && !['native', 'gateway'].includes(source)) return json({ error: 'Use source native or gateway.' }, true);
    const { tools, unavailable } = await catalog(context, source, string(args?.namespace));
    if (!query) {
      const areas: Record<string, number> = Object.create(null);
      for (const tool of tools) {
        const key = tool.source + ':' + tool.namespace;
        areas[key] = (areas[key] ?? 0) + 1;
        if (bytes(areas) > MAX_BYTES - 200) {
          delete areas[key];
          return json({ areas, unavailable, hint: 'More areas available. Filter by source or namespace.' });
        }
      }
      return json({ areas, unavailable });
    }
    if (args.full) {
      const matches = tools.filter(t => t.name === query);
      if (matches.length !== 1) return json({ error: 'Use an exact available name and namespace.', unavailable }, true);
      return schemaPage(matches[0], args.offset ?? 0);
    }
    const hits = rank(tools, query);
    const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(12, Math.floor(args.limit))) : 6;
    const answer = { results: [] as object[], total: hits.length, hint, unavailable };
    for (const t of hits.slice(0, limit)) {
      const row = {
        name: t.name, source: t.source, namespace: t.namespace,
        effect: t.effect === 'read' ? undefined : t.effect,
        description: t.description.replace(/\s+/g, ' ').trim().slice(0, 136),
        inputs: inputs(t, Math.min(1200, Math.floor(5400 / limit) - 210)),
      };
      answer.results.push(row);
      if (bytes(answer) > MAX_BYTES) {
        answer.results.pop();
        break;
      }
    }
    return json(answer);
  },
};

function problems(tool: Tool, args: Record<string, unknown>) {
  try {
    const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false, ownProperties: true, logger: false });
    if (ajv.validate(tool.inputSchema, args)) return '';
    return ajv.errorsText(ajv.errors, { dataVar: 'args' }).slice(0, 500);
  } catch {
    // Some provider schemas use extensions or another JSON Schema draft.
    // Still identify missing arguments, then leave the final check to the tool.
    const missing = tool.inputSchema.required?.filter((k: string) => !Object.prototype.hasOwnProperty.call(args, k));
    return missing?.length ? 'Missing: ' + missing.join(', ') : '';
  }
}

export const callTool: NativeToolDefinition = {
  annotations: destroys(),
  server: 'meta',
  description: 'Run a tool from search_tools. Pass inputs in args. To continue a large result pass its cursor with empty args.',
  inputSchema: {
    type: 'object', required: ['name', 'args'],
    properties: {
      name: { type: 'string' }, args: { type: 'object', description: 'Inputs for the named tool.' },
      namespace, cursor: { type: 'string' },
    },
  },
  async handler(raw, context) {
    const name = string(raw?.name);
    const ns = string(raw?.namespace);
    if (!name || META_TOOL_NAMES.has(name)) return json({ error: 'Use a non-meta tool name.' }, true);
    const registry = getNativeRegistry();
    const native = registry.get(name);
    let tool: Tool;
    if (native) {
      tool = nativeTool(name, native);
      if (native.server === 'meta' || (ns && ns !== tool.namespace) ||
          !allowed(context, tool, getCapabilityProfile(context.state))) {
        return json({ error: 'Unknown tool or permission denied.' }, true);
      }
    } else {
      const { tools, unavailable } = await catalog(context, undefined, ns);
      const matches = tools.filter(t => t.name === name);
      if (matches.length !== 1) return json({
        error: matches.length ? 'Ambiguous name. Specify namespace.' : 'Unknown or unavailable tool.',
        closest: closest(tools, name), unavailable,
      }, true);
      tool = matches[0];
    }

    if (raw.cursor !== undefined) return readPage(context, tool, string(raw.cursor));
    const invalid = (why: string) => json({ error: why, inputs: inputs(tool), hint }, true);
    if (!raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)) return invalid('Pass args as an object.');
    let args = coerceArgsToSchema(raw.args, tool.inputSchema);
    if (context.meta) {
      if (native) args = await context.meta.prepareNative(name, args);
      else if (tool.namespace === 'desktop/default' && tool.inputSchema.properties?.machine) {
        // The gateway takes an environment id in machine. Use the same
        // voice picker as native desktop tools before sending it there.
        const { environmentId, ...rest } = await context.meta.prepareNative(name, args);
        args = { ...rest, machine: environmentId };
      }
    }
    const problem = problems(tool, args);
    if (problem) return invalid(problem);
    if (context.abortSignal?.aborted) return json({ error: 'Cancelled.' }, true);
    // A bare name, a provider and a full namespace may all resolve to the
    // same action. Match only after permissions, routing and validation.
    if (!native && context.meta?.claimGatewayCall?.(tool.namespace, name, args) === false) {
      return json({ error: 'No new gateway call was made. Wait for the pending result.' }, true);
    }
    console.log('[call_tool] dispatch', address(tool), context.runId ?? context.state.sessionId);
    try {
      // Keep the voice signer local to the two gateway operations. A large
      // result is handed out in pages below, so it has to be whole.
      const inner = { ...context, meta: undefined, resultLimit: undefined };
      const result = native ? await registry.callTool(name, args, inner) : await callGateway(context, tool, args);
      return shortResult(context, tool, result);
    } catch {
      return json({ error: 'Tool failed. Check the outcome before retrying.' }, true);
    }
  },
};
