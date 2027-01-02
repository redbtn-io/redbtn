// MONGODB_URI=... node ops/migrations/agent-prompts.mjs --db NAME [--include GRAPH_ID] [--nameless GRAPH_ID|all] [--apply] [--undo]
// See docs/agent-prompts.md for selection and rollout. No data is sent to a model.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const legacy = read('./agent-prompts.legacy.json');
const shipped = read('../../src/lib/config/prompts.defaults.json');
const migration = 'agent-prompts-v1';
const systemOwner = '000000000000000000000001';

function hasNeuron(steps) {
  return Array.isArray(steps) && steps.some(s => s.type === 'neuron' || hasNeuron(s.config?.steps) || hasNeuron(s.config?.body));
}

// The registry stores both { steps } and single { type, config } documents.
function stepsOf(node) {
  if (Array.isArray(node)) return node;
  return node?.steps ?? (node?.type ? [node] : []);
}

// Only declared nodes count. The compiler adds an error_handler to every graph.
// `nameless` graphs keep the date and the old rules, without the sentence that
// calls the agent Red. Names a graph, or `all` for every graph that is not
// selected otherwise. A shared flow serves many agents, so name it here.
export function inspectGraph(graph, registry, include = [], nameless = []) {
  const missing = [];
  const parameters = [graph.parameters, graph.config?.parameters];
  const steps = (graph.published?.nodes ?? graph.nodes ?? []).map(n => {
    const config = n.config ?? {};
    parameters.push(n.parameters, config.parameters);
    if (config.steps || config.type === 'neuron' || (config.type && config.config)) return stepsOf(config);
    if (n.type === 'neuron' && !config.nodeId) return [n];
    const key = config.nodeId || n.id;
    const node = registry.get(key);
    if (!node) missing.push(key);
    parameters.push(node?.parameters);
    return stepsOf(node);
  });
  // A destination (e.g. redbtn-cli-router) alone does not read the startup value.
  const templates = JSON.stringify([steps, parameters], (key, value) =>
    ['outputField', 'setField', 'description'].includes(key) ? undefined : value);
  const system = graph.isSystem === true || ['system', systemOwner].includes(String(graph.userId));
  const selected = include.includes(graph.graphId) || (system && !graph.parentGraphId && !graph.forkedFrom);
  const unnamed = nameless.includes(graph.graphId) || (!selected && nameless.includes('all'));
  const text = unnamed ? legacy.nameless : legacy;
  const fields = {};
  const config = graph.config ?? {};
  if (!Object.hasOwn(config, 'nodeSystemPrefix') && steps.some(hasNeuron)) {
    fields.nodeSystemPrefix = text.nodeSystemPrefix;
  }
  if (!Object.hasOwn(config, 'initialSystemMessage') && /\bsystemMessage\b/.test(templates)) {
    fields.initialSystemMessage = (!unnamed && process.env.SYSTEM_PROMPT) || text.initialSystemMessage;
  }
  return { fields, eligible: selected || unnamed, nameless: unnamed, missing };
}

export async function migrate(db, { apply, undo, include = [], nameless = [], legacyImages = false }, log = console.log) {
  const graphs = db.collection('graphs');
  const backups = db.collection('graph_seed_backups');
  const records = db.collection('engineConfig');
  if (undo) {
    // Restore the most recent layer first if a graph was seeded in multiple runs.
    for await (const row of backups.find({ migration }, { sort: { _id: -1 } })) {
      const target = row.systemRecord ? records : graphs;
      const filter = row.systemRecord
        ? { _id: 'prompts', $expr: { $eq: ['$$ROOT', { $literal: row.added }] } }
        : { _id: row.graph, config: row.added };
      const removed = row.systemRecord ? ['prompts'] :
        Object.keys(row.added).filter(key => !Object.hasOwn(row.previous ?? {}, key));
      if (!apply) {
        if (await target.findOne(filter)) log('would undo', row.graphId, removed);
        else log('skipped changed or missing document', row.graphId);
        continue;
      }
      // Compare and swap. Do not roll back over an owner's later edits.
      const result = row.systemRecord
        ? await target.deleteOne(filter)
        : await target.updateOne(filter, row.previous === undefined
          ? { $unset: { config: '' } } : { $set: { config: row.previous } });
      if (result.deletedCount || result.matchedCount) {
        log('undo', row.graphId, removed);
        await backups.deleteOne({ _id: row._id });
      } else log('skipped changed or missing document', row.graphId);
    }
    return;
  }

  const existing = await records.findOne({ _id: 'prompts' });
  if (existing && legacyImages && existing.image?.prompt !== legacy.imagePrompt) {
    throw new Error('--legacy-images cannot overwrite engineConfig.prompts. Set image.prompt manually or undo the unchanged seed first.');
  }
  if (!existing) {
    // MongoDB stores _id first. Back up the final BSON field order, including
    // a unique marker so an interrupted attempt cannot undo another writer's seed.
    const added = { _id: 'prompts', ...shipped, _seedId: randomUUID() };
    if (legacyImages) added.image = { ...added.image, prompt: legacy.imagePrompt };
    log('seed engineConfig.prompts', legacyImages ? 'legacy image prompt' : 'neutral image prompt');
    if (apply) {
      const saved = await backups.insertOne({ migration, systemRecord: true, graphId: 'engineConfig.prompts', added });
      try {
        await records.insertOne(added);
      } catch (error) {
        // A duplicate key means we lost the race. On an ambiguous network
        // failure keep the backup in case the server committed the insert.
        if (error.code === 11000) await backups.deleteOne({ _id: saved.insertedId });
        throw error;
      }
    }
  }
  const registry = new Map();
  const projection = { nodeId: 1, steps: 1, type: 1, config: 1, parameters: 1 };
  for await (const node of db.collection('nodes').find({}, { projection })) registry.set(node.nodeId, node);
  for await (const graph of graphs.find({})) {
    const { eligible, fields, missing, nameless: unnamed } = inspectGraph(graph, registry, include, nameless);
    if (missing.length) log('unresolved nodes', graph.graphId, missing);
    if (!Object.keys(fields).length) continue;
    log(unnamed ? 'supply nameless' : eligible ? 'supply' : 'review only', graph.graphId, String(graph._id), Object.keys(fields));
    if (!eligible || !apply) continue;
    const added = { ...graph.config, ...fields };
    const backup = { migration, graph: graph._id, graphId: graph.graphId, added };
    if (Object.hasOwn(graph, 'config')) backup.previous = graph.config;
    const saved = await backups.insertOne(backup);
    const result = await graphs.updateOne({
      _id: graph._id, config: Object.hasOwn(graph, 'config') ? graph.config : { $exists: false },
    }, { $set: { config: added } });
    if (!result.matchedCount) {
      await backups.deleteOne({ _id: saved.insertedId });
      log('skipped concurrent edit', graph.graphId);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { parseArgs } = await import('node:util');
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, undo: { type: 'boolean' },
    include: { type: 'string', multiple: true }, nameless: { type: 'string', multiple: true }, 'legacy-images': { type: 'boolean' },
  } });
  if (!process.env.MONGODB_URI || !values.db) throw new Error('Set MONGODB_URI and specify --db NAME');
  if (values.apply && values['dry-run']) throw new Error('Choose one of --dry-run or --apply');
  if (!values.apply) console.log('Dry run');
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await migrate(client.db(values.db), { ...values, legacyImages: values['legacy-images'] });
  } finally {
    await client.close();
  }
}
