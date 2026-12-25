/**
 * A run's record that has reached MongoDB's 16 MB limit, against a real MongoDB.
 *
 * On 2026-12-16 a long run filled its `runEvents` record to 16,777,202 bytes.
 * Its verdict no longer fitted, so the run looked unfinished for nine days and
 * every engine read its 121 MB state out of Redis once a minute to try again.
 * Whether an update fits is MongoDB's decision, so a stand-in cannot prove this.
 *
 * Runs where MONGODB_TEST_URI is set (CI sets it). It never falls back to
 * MONGODB_URI, which may be a live database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { markRunTerminal, type ReaperDb, type ReaperRedis } from '../../src/lib/run/orphan-reaper';

const URI = process.env.MONGODB_TEST_URI;
const LIMIT = 16 * 1024 * 1024;
const RUN = `run-full-record-${process.pid}-${Date.now()}`;
const FINISHED = new Date('2026-12-16T20:54:11.866Z');

/** `run:{id}` holds the verdict; nothing else is stored. */
const redis = {
  get: async (key: string) =>
    key === `run:${RUN}` ? JSON.stringify({ runId: RUN, status: 'completed', completedAt: FINISHED.getTime() }) : null,
  set: async () => 'OK',
  del: async () => 0,
  exists: async () => 0,
  expire: async () => 1,
  eval: async () => 0,
  scan: async () => ['0', []],
} as unknown as ReaperRedis;

describe.skipIf(!URI)('a run record at the 16 MB limit', () => {
  let connection: mongoose.Connection;
  const records = () => connection.db!.collection('runEvents');

  beforeAll(async () => {
    connection = await mongoose.createConnection(URI!, { serverSelectionTimeoutMS: 5000 }).asPromise();
    const event = (seq: number, text: string) => ({ type: 'chunk', seq, data: { text }, timestamp: FINISHED });
    const record = {
      _id: new mongoose.Types.ObjectId(),
      runId: RUN,
      status: 'running',
      startedAt: new Date('2026-12-16T18:43:53.177Z'),
      updatedAt: FINISHED,
      eventCount: 256,
      droppedEvents: 0,
      events: Array.from({ length: 256 }, (_, seq) => event(seq, 'x'.repeat(seq === 0 ? 0 : 60_000))),
    };
    const { calculateObjectSize } = mongoose.mongo.BSON;
    record.events[0].data.text = 'x'.repeat(LIMIT - 14 - calculateObjectSize(record));
    expect(calculateObjectSize(record)).toBe(16_777_202);
    await records().insertOne(record);
  }, 30_000);

  afterAll(async () => {
    if (!connection) return;
    await records().deleteOne({ runId: RUN });
    await connection.close();
  });

  it('gets its verdict, at the cost of the last stored event', async () => {
    // MongoDB really does refuse the plain update. Which of the two codes it
    // answers with depends on its version.
    const refusal = await records()
      .updateMany({ runId: RUN }, { $set: { status: 'completed', completedAt: FINISHED } })
      .then(() => null, (err) => err.code);
    expect([17419, 10334]).toContain(refusal);

    const res = await markRunTerminal({
      redis,
      db: connection.db as unknown as ReaperDb,
      runId: RUN,
      reason: 'reconcile',
      status: 'completed',
      now: FINISHED,
      collections: ['runEvents'],
    });

    expect(res).toMatchObject({ durableModified: 1, durableFailed: false });
    const [after] = await records()
      .aggregate([
        { $match: { runId: RUN } },
        { $project: { _id: 0, status: 1, completedAt: 1, droppedEvents: 1, stored: { $size: '$events' } } },
      ])
      .toArray();
    expect(after).toEqual({ status: 'completed', completedAt: FINISHED, droppedEvents: 1, stored: 255 });
  }, 30_000);
});
