import { checkConversationAccess } from './_conversation-access';
import Redis from 'ioredis';
import { createConversationPublisher } from '../../conversation';
import { runIdentity } from '../../run/identity';
/**
 * push_message -- native tool for sending messages to conversations
 *
 * Pushes a message to a conversation stream in real-time.
 * The message appears immediately in the chat UI and is persisted to MongoDB.
 *
 * Can target the current run's conversation (default) or any conversation by ID.
 */

import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { isUsableConversationId } from '../../conversation/conversation-id';

const definition: NativeToolDefinition = {
  description: 'Push a message to a conversation. Appears instantly in the chat UI and is saved to the database. Can target any conversation by ID.',
  server: 'system',
  inputSchema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description: 'Message content to send',
      },
      conversationId: {
        type: 'string',
        description: 'Target conversation ID. Defaults to the current run\'s conversation.',
      },
      role: {
        type: 'string',
        enum: ['assistant', 'system'],
        description: 'Message role (default: assistant)',
      },
    },
    required: ['content'],
  },

  async handler(args: Record<string, unknown>, context: NativeToolContext): Promise<NativeMcpResult> {
    const content = (args.content as string || '').trim();
    if (!content) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'Content is required' }) }],
        isError: true,
      };
    }

    const role = (args.role as string) || 'assistant';

    const identity = runIdentity(context);
    const conversationId = args.conversationId ?? identity?.conversationId;
    if (!identity || !isUsableConversationId(conversationId)) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'No usable conversationId available for this run.' }) }],
        isError: true,
      };
    }

    if (args.conversationId !== undefined) {
      const access = await checkConversationAccess(conversationId, identity.userId, { allowRoles: ['owner', 'member'] });
      if (!access.ok) return {
        content: [{ type: 'text', text: JSON.stringify({ error: access.error }) }], isError: true,
      };
    }

    const { publisher } = context;
    publisher?.emit?.('log', `push_message to ${conversationId}: ${content.substring(0, 50)}...`);

    try {
      const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
      const redis = new Redis(redisUrl);

      try {
        const convPublisher = createConversationPublisher({
          redis,
          conversationId,
        });

        const messageId = await convPublisher.pushMessage({
          role: role as 'assistant' | 'system',
          content,
          metadata: {
            source: 'push_message_tool',
            runId: identity?.runId,
          },
        });

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              messageId,
              conversationId,
            }),
          }],
        };
      } finally {
        await redis.quit().catch(() => { /* ignore */ });
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      publisher?.emit?.('log', `push_message failed: ${msg}`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: `Failed to push message: ${msg}` }) }],
        isError: true,
      };
    }
  },
};

export = definition;
