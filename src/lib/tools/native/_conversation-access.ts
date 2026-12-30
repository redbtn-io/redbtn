/**
 * Internal access-control helper shared by the conversation-memory native
 * tools (`store_message`, `get_context_history`) that call `MemoryManager`
 * directly against `user_conversations` instead of proxying through the
 * webapp REST API.
 *
 * Sibling tools like `get_messages` / `add_participant` get their ownership
 * check "for free" from the webapp route they proxy to. These two skip that
 * route entirely for latency (in-process, no HTTP hop), which also means
 * they skip the ownership check — any caller who can reach the tool could
 * read or write any conversation by ID, not just its own. This mirrors the
 * `resolveRole` access model used by get-recent-runs.ts, applied to the
 * `user_conversations` collection's `{ userId, participants[] }` shape.
 *
 * Filename is prefixed with `_` — see _task-helpers.ts for the convention.
 */

import mongoose from 'mongoose';
import type { NativeToolContext } from '../native-registry';
import { isSystemResource } from '../../system-resource';
import {
  InvalidConversationIdError,
  isUsableConversationId,
} from '../../conversation/conversation-id';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export type ConversationRole = 'owner' | 'member' | 'viewer';

export interface ConversationAccessResult {
  ok: boolean;
  role: ConversationRole | null;
  error: string | null;
}

export { resolveRunOwnerUserId as resolveCallerUserId } from '../../run/identity';

/**
 * Build a MongoDB filter to match the conversation document in
 * `user_conversations`. Mirrors MemoryManager.buildConversationFilter.
 *
 * Throws {@link InvalidConversationIdError} on unusable ids: a
 * `{ conversationId: undefined }` filter is serialised by the driver as
 * `null` and matches ANY doc lacking that field, so we never query.
 */
function buildConversationFilter(conversationId: string): AnyObject {
  if (!isUsableConversationId(conversationId)) {
    throw new InvalidConversationIdError(conversationId, 'buildConversationFilter');
  }
  const { ObjectId } = mongoose.Types;
  return ObjectId.isValid(conversationId)
    ? { _id: new ObjectId(conversationId) }
    : { conversationId };
}

/**
 * Resolve the caller's role on a conversation document:
 *   1. participants[].userId === userId → that role
 *   2. doc.userId === userId            → owner
 *   3. doc is system-owned              → viewer
 *   4. otherwise → null (forbidden)
 */
function resolveRole(doc: AnyObject, userId: string): ConversationRole | null {
  const participants = doc?.participants as Array<{ userId: string; role: string }> | undefined;
  if (Array.isArray(participants) && participants.length > 0) {
    const p = participants.find((x) => x?.userId === userId);
    if (p?.role === 'owner' || p?.role === 'member' || p?.role === 'viewer') {
      return p.role;
    }
  }
  if (doc?.userId && String(doc.userId) === userId) {
    return 'owner';
  }
  if (isSystemResource(doc)) {
    return 'viewer';
  }
  return null;
}

/**
 * Verify the caller may access `conversationId` at the given role level.
 * Fails closed: no Mongo connection, no matching document, or no
 * resolvable role are all denied.
 *
 * @param allowRoles Roles that satisfy the check. Defaults to any role
 *   (read access). Pass `['owner', 'member']` for write operations —
 *   `viewer` mirrors add-participant.ts's "viewer can only read" semantics.
 */
export async function checkConversationAccess(
  conversationId: string,
  callerUserId: string,
  opts: { allowRoles?: ConversationRole[] } = {},
): Promise<ConversationAccessResult> {
  const allowRoles = opts.allowRoles ?? ['owner', 'member', 'viewer'];

  // Refuse before touching Mongo: an unusable id must never become a query
  // filter (see buildConversationFilter). Automation/cron runs without a
  // conversation land here via get_context_history and store_message.
  if (!isUsableConversationId(conversationId)) {
    return {
      ok: false,
      role: null,
      error: `Invalid conversationId: ${String(conversationId)}`,
    };
  }

  const db = mongoose.connection.db;
  if (!db) {
    return { ok: false, role: null, error: 'MongoDB connection not available' };
  }

  const filter = buildConversationFilter(conversationId);
  const doc = await db.collection('user_conversations').findOne(filter, {
    projection: { userId: 1, participants: 1, isSystem: 1 },
  });

  const role = doc && resolveRole(doc, callerUserId);
  if (!role || !allowRoles.includes(role)) {
    return { ok: false, role: null, error: `Conversation not found: ${conversationId}` };
  }
  return { ok: true, role, error: null };
}
