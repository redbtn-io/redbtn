// MONGODB_URI=... node ops/migrations/message-times.mjs --db NAME --graph ID [--apply] [--undo]
import { MongoClient } from 'mongodb';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const migration = 'message-times-v1';
const setting = { enabled: true, roles: ['user'], format: '12h', defaultTimeZone: 'UTC' };

export async function migrate(db, { graph: graphId, apply, undo }, log = console.log) {
  if (!graphId) throw new Error('Specify one graph id');
  const graphs = db.collection('graphs');
  const backups = db.collection('graph_seed_backups');
  const matches = await graphs.find({ graphId }).limit(2).toArray();
  if (matches.length !== 1) throw new Error('Expected exactly one graph');
  const graph = matches[0];
  const system = graph.isSystem || ['system', '000000000000000000000001'].includes(String(graph.userId));
  if (!system || graph.parentGraphId || graph.forkedFrom) throw new Error('Expected an original system graph');
  const id = { migration, graph: graph._id };
  const dates = ['nodeSystemPrefix', 'initialSystemMessage'].filter(k => graph.config?.[k]?.includes('{{date}}'));
  log('graph', graphId, String(graph._id), 'system date slots', dates);
  if (undo) {
    const saved = await backups.findOne(id);
    if (!saved) return log('No saved change');
    if (!apply) {
      const same = JSON.stringify(graph.config) === JSON.stringify(saved.added);
      return log(same ? 'would restore the previous config' : 'config changed since apply: undo would refuse', graphId);
    }
    log('restore previous config', graphId);
    const result = await graphs.updateOne({ _id: graph._id, graphId, config: saved.added },
      saved.previous === undefined ? { $unset: { config: '' } } : { $set: { config: saved.previous } });
    if (!result.matchedCount) throw new Error('Config changed since apply. Review saved config before undo.');
    await backups.deleteOne({ _id: saved._id });
    return;
  }
  if (Object.hasOwn(graph.config ?? {}, 'messageTimes')) return log('Keeping existing config.messageTimes', graph.config.messageTimes);
  if (await backups.findOne(id)) throw new Error('Review existing backup before applying again');
  log('set config.messageTimes', setting);
  if (!apply) return;
  const added = { ...graph.config, messageTimes: setting };
  const backup = { ...id, graphId, added };
  if (Object.hasOwn(graph, 'config')) backup.previous = graph.config;
  const saved = await backups.insertOne(backup);
  const result = await graphs.updateOne({
    _id: graph._id, graphId, config: Object.hasOwn(graph, 'config') ? graph.config : { $exists: false },
  }, { $set: { config: added } });
  if (!result.matchedCount) {
    await backups.deleteOne({ _id: saved.insertedId });
    throw new Error('Concurrent edit. Preview again.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, graph: { type: 'string' }, 'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' }, undo: { type: 'boolean' },
  } });
  if (!process.env.MONGODB_URI || !values.db || !values.graph) throw new Error('Set MONGODB_URI and specify --db NAME --graph ID');
  if (values.apply && values['dry-run']) throw new Error('Choose one of --dry-run or --apply');
  if (!values.apply) console.log('Dry run');
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await migrate(client.db(values.db), values);
  } finally {
    await client.close();
  }
}
