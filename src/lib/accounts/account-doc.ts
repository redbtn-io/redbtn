import { mongo } from '../run/database-wait';
/**
 * The account document of a user: level, default models, default graph.
 *
 * Accounts live in the accounts database (`redauth`), on the same server as the
 * main one. Three places used to look in the main database's own `users`
 * collection, a leftover without current accounts, so every user counted as
 * level 4 (free), admins too.
 */
const DEFAULT_ACCOUNTS_DB = 'redauth';

/** The lowest level: what a user is when their account can't be read. */
export const LOWEST_ACCOUNT_LEVEL = 4;

/** Named by AUTH_MONGODB_URI, as in the hub. */
export function accountsDbName(env: NodeJS.ProcessEnv = process.env): string {
  const match = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(env.AUTH_MONGODB_URI ?? '');
  return match?.[1] ? decodeURIComponent(match[1]) : DEFAULT_ACCOUNTS_DB;
}

interface Connection {
  db?: { databaseName: string };
  useDb(name: string, options: { useCache: boolean }): { collection(name: string): { findOne(filter: unknown): Promise<unknown> } };
}

/**
 * Null when nobody has that id. A self-hosted hub may keep its accounts in the
 * main database, so that one is asked second.
 */
export async function loadAccountDoc(
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  { mongoose = require('mongoose'), env = process.env }: { mongoose?: any; env?: NodeJS.ProcessEnv } = {},
): Promise<Record<string, any> | null> {
  if (!mongoose.isValidObjectId(userId)) return null;
  const connection: Connection = mongoose.connection;
  const main = connection.db?.databaseName;
  if (!main) return null;
  const _id = new mongoose.Types.ObjectId(userId);
  for (const name of new Set([accountsDbName(env), main])) {
    const doc = await mongo(() => connection.useDb(name, { useCache: true }).collection('users').findOne({ _id }));
    if (doc) return doc as Record<string, any>;
  }
  return null;
}

/** 0 is an admin, 4 the free plan. */
export async function loadAccountLevel(userId: string, deps?: Parameters<typeof loadAccountDoc>[1]): Promise<number> {
  const doc = await loadAccountDoc(userId, deps);
  return typeof doc?.accountLevel === 'number' ? doc.accountLevel : LOWEST_ACCOUNT_LEVEL;
}
