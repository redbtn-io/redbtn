// MONGODB_URI=... node ops/migrations/agent-prompts.mjs --db NAME [--apply] [--undo]
// See docs/agent-prompts.md for selection and rollout. No data is sent to a model.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const prefix = read('../run-agent/run-agent.graph.json').config.nodeSystemPrefix;
const legacy = read('./agent-prompts.legacy.json');
const shipped = read('../../src/lib/config/prompts.defaults.json');
const migration = 'agent-prompts-v1';
const systemOwner = '000000000000000000000001';

function hasNeuron(steps) {
  return Array.isArray(steps) && steps.some(s => s.type === 'neuron' || hasNeuron(s.config?.steps) || hasNeuron(s.config?.body));
}

// GraphRegistry uses the published nodes when present. Inline steps win over nodeId.
export function inspectGraph(graph, registry, include = []) {
  const missing = [];
  const nodes = [...(graph.published?.nodes ?? graph.nodes ?? [])];
  // compileGraphFromConfig installs this registry node on the failure path.
  if (!nodes.some(n => n.id === 'error_handler')) nodes.push({ id: 'error_handler' });
  const steps = nodes.map(n => {
    if (n.config?.steps) return n.config.steps;
    const key = n.config?.nodeId || n.id;
    if (!registry.has(key)) missing.push(key);
    return registry.get(key);
  });
  // A write (e.g. redbtn-cli-router) alone does not depend on the startup value.
  const templates = JSON.stringify(steps, (key, value) =>
    key === 'outputField' || key === 'description' ? undefined : value);
  const fields = {};
  const config = graph.config ?? {};
  if (!Object.hasOwn(config, 'nodeSystemPrefix') && (steps.some(hasNeuron) || /\bsystemPrefix\b/.test(templates))) fields.nodeSystemPrefix = prefix;
  if (!Object.hasOwn(config, 'initialSystemMessage') && /\bsystemMessage\b/.test(templates)) {
    fields.initialSystemMessage = process.env.SYSTEM_PROMPT || legacy.initialSystemMessage;
  }
  const system = graph.isSystem === true || ['system', systemOwner].includes(String(graph.userId));
  const eligible = include.includes(graph.graphId) || (system && !graph.parentGraphId && !graph.forkedFrom);
  return { fields, eligible, missing };
}

export async function migrate(db, { apply, undo, include = [], legacyImages = false }, log = console.log) {
  const graphs = db.collection('graphs');
  const backups = db.collection('graph_seed_backups');
  const records = db.collection('engineConfig');
  if (undo) {
    for await (const row of backups.find({ migration })) {
      const target = row.systemRecord ? records : graphs;
      log('undo', row.graphId, Object.keys(row.added));
      if (!apply) continue;
      // Compare and swap. Do not roll back over an owner's later edits.
      const result = row.systemRecord
        ? await target.deleteOne({ _id: 'prompts', $expr: { $eq: ['$$ROOT', { $literal: row.added }] } })
        : await target.updateOne({ _id: row.graph, config: row.added }, row.previous === undefined
          ? { $unset: { config: '' } } : { $set: { config: row.previous } });
      if (result.deletedCount || result.matchedCount) await backups.deleteOne({ _id: row._id });
      else log('skipped changed or missing document', row.graphId);
    }
    return;
  }

  if (!await records.findOne({ _id: 'prompts' })) {
    const added = { _id: 'prompts', ...shipped };
    if (legacyImages) added.image = { ...added.image, prompt: legacy.imagePrompt };
    log('seed engineConfig.prompts', legacyImages ? 'legacy image prompt' : 'neutral image prompt');
    if (apply) {
      await backups.insertOne({ migration, systemRecord: true, graphId: 'engineConfig.prompts', added });
      await records.insertOne(added);
    }
  }
  const registry = new Map();
  for await (const node of db.collection('nodes').find({}, { projection: { nodeId: 1, steps: 1 } })) registry.set(node.nodeId, node.steps);
  for await (const graph of graphs.find({})) {
    const { eligible, fields, missing } = inspectGraph(graph, registry, include);
    if (missing.length) log('unresolved nodes', graph.graphId, missing);
    if (!Object.keys(fields).length) continue;
    log(eligible ? 'supply' : 'review only', graph.graphId, String(graph._id), Object.keys(fields));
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
    include: { type: 'string', multiple: true }, 'legacy-images': { type: 'boolean' },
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
