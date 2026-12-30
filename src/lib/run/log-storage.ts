import type Redis from 'ioredis';
import mongoose, { type Schema } from 'mongoose';
import { waitForDatabase } from './database-wait';

// RedLog batches in memory and consumes a batch even when insertMany throws.
// Use its injected storage interfaces so retries keep the original log IDs,
// timestamps, schema, indexes and namespace. Never re-emit a log to retry it.
export function logStorage(redis: Redis, uri: string) {
  const writer = {
    pipeline() {
      const commands: (string | number)[][] = [];
      const add = (name: string) => (...args: string[]) => commands.push([name, ...args]);
      return {
        setex: add('setex'), rpush: add('rpush'), expire: add('expire'), publish: add('publish'),
        async exec() {
          // RedLog starts each entry with SETEX of the unique log key.
          // Use that same key as the receipt for its lists and live events.
          const key = commands[0][1];
          const batch = JSON.stringify(commands);
          return waitForDatabase('Redis', () => redis.eval(`
            if redis.call('exists', KEYS[1]) == 1 then return 0 end
            for _, command in ipairs(cjson.decode(ARGV[1])) do redis.call(unpack(command)) end
            return 1
          `, 1, key, batch), true);
        },
      };
    },
  };

  const models = {
    Schema: mongoose.Schema,
    model(name: string, schema: Schema) {
      const model = mongoose.models[name] ?? mongoose.model(name, schema);
      return {
        async insertMany(batch: Array<{ logId: string; timestamp: Date }>) {
          const writes = batch.map(doc => ({
            updateOne: { filter: { logId: doc.logId }, update: { $setOnInsert: doc }, upsert: true },
          }));
          await waitForDatabase('MongoDB', async () => {
            if (!mongoose.connection.db) await mongoose.connect(uri);
            // RedLog drops this batch on acknowledgement. A standalone
            // primary can acknowledge w:1 before the next journal flush,
            // so a crash can erase a successful write with no error to retry.
            await model.collection.bulkWrite(writes, {
              ordered: false,
              writeConcern: { j: true },
            });
          }, true);
        },
      };
    },
  };
  return {
    redis: writer as unknown as Redis,
    mongoose: models as unknown as typeof mongoose,
  };
}
