import { expect, it } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { migrate } from '../../ops/migrations/message-times.mjs';

it('previews, applies once, protects later edits and restores only the selected graph', async () => {
  const graph = { _id: 'one', graphId: 'shared', isSystem: true, config: { nodeSystemPrefix: 'Today is {{date}}.' } as any };
  const original = structuredClone(graph);
  let backup: any;
  const db = { collection: (name: string) => name === 'graphs' ? {
    find: ({ graphId }: any) => ({ limit: () => ({ toArray: () => graphId === graph.graphId ? [structuredClone(graph)] : [] }) }),
    updateOne: ({ _id, config }: any, update: any) => {
      if (_id !== graph._id || !isDeepStrictEqual(graph.config, config)) return { matchedCount: 0 };
      graph.config = structuredClone(update.$set.config);
      return { matchedCount: 1 };
    },
  } : {
    findOne: () => backup,
    insertOne: (row: any) => { backup = structuredClone(row); return { insertedId: 1 }; },
    deleteOne: () => { backup = undefined; },
  } };
  const run = (apply = false, undo = false) => migrate(db, { graph: 'shared', apply, undo }, () => {});
  await run();
  expect(graph).toEqual(original);
  expect(backup).toBeUndefined();
  await run(true);
  await run(true);
  expect(graph.config.messageTimes).toEqual({ enabled: true, roles: ['user'], format: '12h', defaultTimeZone: 'UTC' });
  expect(backup.previous).toEqual(original.config);
  await run(false, true);
  expect(graph.config.messageTimes.enabled).toBe(true);
  graph.config.lane = false;
  await expect(run(true, true)).rejects.toThrow('Config changed');
  delete graph.config.lane;
  await run(true, true);
  expect(graph).toEqual(original);
  expect(backup).toBeUndefined();
  graph.isSystem = false;
  await expect(run(true)).rejects.toThrow('system graph');
});
