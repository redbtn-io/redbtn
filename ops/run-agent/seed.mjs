// Install / update the platform system graph `run-agent` ("Run an agent") as a SYSTEM graph.
//
// RUN (dry run by default):
//   MONGODB_URI=... node ops/run-agent/seed.mjs --db redbtn [--db redbtn-beta]
//   ... --apply      write
//   ... --owner <userId>   give the graph to one account instead of the platform: only that account can run it.
// AFTER: redis PUBLISH graph:invalidate run-agent (or wait the 5-minute GraphRegistry TTL).
// Idempotent: an unchanged graph is left alone; a changed one is replaced,
// with the previous document saved to graph_seed_backups.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MongoClient } from 'mongodb';

const SYSTEM_USER_ID = '000000000000000000000001';
const here = path.dirname(fileURLToPath(import.meta.url));
const graph = JSON.parse(readFileSync(path.join(here, 'run-agent.graph.json'), 'utf8'));

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const OWNER = argv.includes('--owner') ? argv[argv.indexOf('--owner') + 1] : null;
if (OWNER !== null && !/^[0-9a-f]{24}$/.test(OWNER || '')) { console.error('--owner needs a user id'); process.exit(2); }
if (OWNER) Object.assign(graph, { isSystem: false, isPublic: false });
const GRAPH_OWNER = OWNER || SYSTEM_USER_ID;
const DBS = argv.flatMap((a, i) => (a === '--db' ? [argv[i + 1]] : [])).filter(Boolean);
const uri = process.env.MONGODB_URI;
if (!uri || DBS.length === 0) {
  console.error('usage: MONGODB_URI=... node ops/run-agent/seed.mjs --db <name> [--db <name>] [--apply]');
  process.exit(2);
}

const managed = [
  'name',
  'description',
  'graphType',
  'tier',
  'isPublic',
  'isSystem',
  'tags',
  'inputSchema',
  'parameters',
  'config',
  'capabilities',
  'nodes',
  'edges',
];
const client = new MongoClient(uri);
await client.connect();
try {
  for (const dbn of DBS) {
    const col = client.db(dbn).collection('graphs');
    const existing = await col.findOne({ graphId: graph.graphId });
    const desired = Object.fromEntries(managed.map((k) => [k, graph[k]]));
    if (existing) {
      const same = existing.userId === GRAPH_OWNER && managed.every((k) => JSON.stringify(existing[k]) === JSON.stringify(desired[k]));
      if (same) { console.log(`${dbn}: ${graph.graphId} up to date`); continue; }
      console.log(`${dbn}: ${graph.graphId} differs -> ${APPLY ? 'updating' : 'would update'}`);
      if (APPLY) {
        await client.db(dbn).collection('graph_seed_backups').insertOne({ graphId: graph.graphId, at: new Date(), previous: existing });
        await col.updateOne({ graphId: graph.graphId }, { $set: { ...desired, userId: GRAPH_OWNER, updatedAt: new Date() }, $unset: { draft: '', published: '' } });
      }
    } else {
      console.log(`${dbn}: ${graph.graphId} missing -> ${APPLY ? 'inserting' : 'would insert'}`);
      if (APPLY) {
        await col.insertOne({ graphId: graph.graphId, userId: GRAPH_OWNER, ...desired, isDefault: false, isImmutable: false, version: '1.0.0', layout: {}, createdAt: new Date(), updatedAt: new Date() });
      }
    }
  }
} finally {
  await client.close();
}
