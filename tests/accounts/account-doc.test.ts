/** Where a user's account level comes from. Runs against a real MongoDB when there is one. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { accountsDbName, loadAccountDoc, loadAccountLevel } from '../../src/lib/accounts/account-doc';

const URI = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017';
const MAIN = `account_main_${process.pid}`, ACCOUNTS = `account_auth_${process.pid}`;
const env = { AUTH_MONGODB_URI: `mongodb://u:p@db:27017/${ACCOUNTS}?authSource=admin` } as NodeJS.ProcessEnv;
const connection = mongoose.createConnection();
const deps = { env, mongoose: { connection, isValidObjectId: mongoose.isValidObjectId, Types: mongoose.Types } };
const id = () => new mongoose.Types.ObjectId();
const admin = id(), basic = id(), local = id(), odd = id();
let available = false;
try {
  await connection.openUri(URI, { dbName: MAIN, serverSelectionTimeoutMS: 1500 });
  available = true;
} catch { /* no database here */ }

beforeAll(async () => {
  if (!available) return;
  await connection.useDb(ACCOUNTS).collection('users').insertMany([{ _id: admin, accountLevel: 0 }, { _id: basic, accountLevel: 3 }, { _id: odd, accountLevel: 'admin' }]);
  await connection.useDb(MAIN).collection('users').insertMany([{ _id: admin, accountLevel: 4 }, { _id: local, accountLevel: 1 }]);
});
afterAll(async () => {
  if (available) for (const name of [MAIN, ACCOUNTS]) await connection.useDb(name).dropDatabase();
  await connection.close();
});

describe('accountsDbName', () => {
  it('is the database AUTH_MONGODB_URI names, else redauth', () => {
    expect(accountsDbName(env)).toBe(ACCOUNTS);
    expect(accountsDbName({} as NodeJS.ProcessEnv)).toBe('redauth');
    expect(accountsDbName({ AUTH_MONGODB_URI: 'mongodb://db:27017/?a=b' } as unknown as NodeJS.ProcessEnv)).toBe('redauth');
  });
});

describe('loadAccountLevel', () => {
  it.skipIf(!available)('reads the accounts database, not a leftover in the main one', async () => {
    expect(await loadAccountLevel(String(admin), deps)).toBe(0);
    expect(await loadAccountLevel(String(basic), deps)).toBe(3);
  });

  it.skipIf(!available)('finds the account of a self-hosted hub in its own database', async () => {
    expect(await loadAccountLevel(String(local), deps)).toBe(1);
  });

  it.skipIf(!available)('gives the lowest level to anybody it does not know', async () => {
    for (const user of [String(id()), String(odd), 'org:abc', '']) expect(await loadAccountLevel(user, deps)).toBe(4);
    expect(await loadAccountDoc('org:abc', deps)).toBeNull();
  });
});
