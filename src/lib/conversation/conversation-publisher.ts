import { appendEvent, nextSequence } from '../run/redis-events';
import { mongo, waitForDatabase, waitForTerminalWrite } from '../run/database-wait';
/**
 * ConversationPublisher -- publishes messages and events to a conversation stream.
 *
 * Unlike RunPublisher (which manages run lifecycle state), this is a pure event
 * emitter. Multiple publishers can target the same conversation simultaneously.
 *
 * Events are published to:
 * - Redis pub/sub channel: conversation:stream:{conversationId}
 * - Redis list: conversation:events:{conversationId} (for replay)
 *
 * Messages can optionally be persisted to MongoDB via the conversation model.
 *
 * Archive side-channel:
 * - After every publish(), enqueues a BullMQ job to `conversation-archive` queue
 *   (unless ARCHIVE_QUEUE_DISABLED=true). Attachment events have their base64
 *   payload stripped before enqueueing — only the reference (fileId/url) is
 *   archived.
 */

import { storedMessageKind, type ResponseKind } from './response-kind';
import type Redis from 'ioredis';
import { ConversationKeys, ConversationConfig, type ConversationEvent } from './types';
import { assertUsableConversationId } from './conversation-id';
import { bullmqPrefix } from '../channel';

// ---------------------------------------------------------------------------
// Module-level singleton BullMQ Queue instances (C-1 fix)
// One Queue per (name, prefix) pair — shared across all ConversationPublisher instances.
//
// IMPORTANT: BullMQ Queue requires a connection config object (host/port/password),
// NOT an existing ioredis instance. We parse REDIS_URL once and reuse the config.
// Passing an ioredis instance directly causes queue.add() to fail silently.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Queue: _BullQueue } = require('bullmq');
const _archiveQueues = new Map<string, InstanceType<typeof _BullQueue>>();

/**
 * Parse REDIS_URL into a BullMQ-compatible connection config object.
 * BullMQ needs { host, port, password } — not an ioredis instance.
 */
function parseBullMQConnectionFromEnv(): { host: string; port: number; password?: string; username?: string; db?: number; tls?: object } {
  const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
  try {
    const parsed = new URL(url);
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const db = parsed.pathname && parsed.pathname !== '/' ? parseInt(parsed.pathname.slice(1), 10) : 0;
    return {
      host: parsed.hostname || 'localhost',
      port: parseInt(parsed.port || '6379', 10),
      ...(password && { password }),
      ...(username && { username }),
      ...(db && { db }),
      ...(parsed.protocol === 'rediss:' && { tls: {} }),
    };
  } catch {
    return { host: 'localhost', port: 6379 };
  }
}

let _bullMQConnection: ReturnType<typeof parseBullMQConnectionFromEnv> | null = null;

function getBullMQConnection(): ReturnType<typeof parseBullMQConnectionFromEnv> {
  if (!_bullMQConnection) {
    _bullMQConnection = parseBullMQConnectionFromEnv();
  }
  return _bullMQConnection;
}

function getArchiveQueue(name: string, _redis: unknown, prefix: string): InstanceType<typeof _BullQueue> {
  const key = `${prefix}:${name}`;
  if (!_archiveQueues.has(key)) {
    _archiveQueues.set(key, new _BullQueue(name, { connection: getBullMQConnection(), prefix }));
  }
  return _archiveQueues.get(key)!;
}

export function createConversationArchiveJobId(conversationId: string, seq: number, timestamp = Date.now()): string {
  return `${conversationId}_${timestamp}_${seq}`;
}

export interface ConversationPublisherOptions {
  redis: Redis;
  conversationId: string;
  userId?: string;
  eventsTtl?: number;
}

export class ConversationPublisher {
  private readonly redis: Redis;
  private readonly conversationId: string;
  private readonly userId?: string;
  private readonly channel: string;
  private readonly eventsKey: string;
  private readonly ttl: number;

  constructor(options: ConversationPublisherOptions) {
    assertUsableConversationId(options?.conversationId, 'ConversationPublisher');
    this.redis = options.redis;
    this.conversationId = options.conversationId;
    this.userId = options.userId;
    this.channel = ConversationKeys.stream(options.conversationId);
    this.eventsKey = ConversationKeys.events(options.conversationId);
    this.ttl = options.eventsTtl ?? ConversationConfig.EVENTS_TTL_SECONDS;
  }

  /**
   * Push a complete message to the conversation.
   * Published immediately and optionally persisted to MongoDB.
   */
  async pushMessage(params: {
    role: 'user' | 'assistant' | 'system';
    content: string;
    messageId?: string;
    metadata?: Record<string, unknown>;
    persist?: boolean;
  }): Promise<string> {
    const messageId = params.messageId || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await this.publish({
      type: 'message',
      messageId,
      role: params.role,
      content: params.content,
      metadata: params.metadata,
      timestamp: Date.now(),
    });

    // Persist to MongoDB if requested (default: true)
    if (params.persist !== false) {
      await this.persistMessage({
        messageId,
        role: params.role,
        content: params.content,
        metadata: params.metadata,
      });
    }

    return messageId;
  }

  /**
   * Begin streaming a message -- UI shows an empty bubble.
   * Optional metadata (e.g., `{ audio: true }`) is passed through to the
   * subscriber so the client can render role/content-specific decorations
   * like a mic icon for voice messages.
   */
  async startMessage(
    messageId: string,
    role: string = 'assistant',
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.publish({
      type: 'message_start',
      messageId,
      role,
      ...(metadata ? { metadata } : {}),
      timestamp: Date.now(),
    });
  }

  /** Stream a chunk of content to an active message */
  async streamChunk(messageId: string, content: string, thinking?: boolean): Promise<void> {
    await this.publish({
      type: 'message_chunk',
      messageId,
      content,
      thinking: thinking || false,
      timestamp: Date.now(),
    });
  }

  /** Complete a streaming message */
  async completeMessage(messageId: string, finalContent?: string): Promise<void> {
    await this.publish({
      type: 'message_complete',
      messageId,
      finalContent,
      timestamp: Date.now(),
    });
  }

  // ── Run-aware streaming methods ──
  // Used by RunPublisher to forward events to the conversation stream.

  /** Signal a run has started in this conversation */
  async publishRunStart(runId: string, messageId: string, graphId: string, graphName: string): Promise<void> {
    await this.publish({
      type: 'run_start',
      runId,
      messageId,
      graphId,
      graphName,
      timestamp: Date.now(),
    });
  }

  /** Stream a thinking/reasoning chunk from a run */
  async streamThinking(runId: string, messageId: string, content: string): Promise<void> {
    await this.publish({
      type: 'thinking_chunk',
      runId,
      messageId,
      content,
      timestamp: Date.now(),
    });
  }

  /** Stream a content chunk from a run */
  async streamContent(runId: string, messageId: string, content: string): Promise<void> {
    await this.publish({
      type: 'content_chunk',
      runId,
      messageId,
      content,
      timestamp: Date.now(),
    });
  }

  /** Publish a tool event from a run */
  async publishToolEvent(runId: string, messageId: string, event: {
    type: 'tool_start' | 'tool_progress' | 'tool_complete' | 'tool_error';
    toolId: string;
    toolName: string;
    toolType: string;
    input?: unknown;
    step?: string;
    progress?: number;
    data?: Record<string, unknown>;
    result?: unknown;
    metadata?: Record<string, unknown>;
    error?: string;
    /** Source of the tool call. Defaults to 'step' for backward compat. */
    triggeredBy?: 'step' | 'neuron';
    /** Owning neuron step id when triggeredBy === 'neuron'. */
    neuronStepId?: string;
    timestamp: number;
  }): Promise<void> {
    await this.publish({
      type: 'tool_event',
      runId,
      messageId,
      event,
      timestamp: Date.now(),
    });
  }

  /** Signal a run has completed in this conversation.
   *
   *  ALSO does a backstop direct MongoDB write of the assistant message
   *  (content + toolExecutions). The archiver is the primary writer; this
   *  backstop only fills gaps when conv-event forwarding was silently lossy.
   *  Idempotent via the `$ne: messageId` filter in `persistMessage` for the
   *  initial $push, plus an in-place `$set` for toolExecutions that updates
   *  the message regardless of which writer landed first.
   *
   *  `tools` is the run's full tool history (state.tools array). When the
   *  archiver missed tool_event forwards, the persisted message has
   *  toolExecutions: [] — this set updates it to the truth.
   *
   *  `agentId` is the conversation-participant agent id for multi-agent
   *  attribution. When present it is stamped onto `metadata.agentId` of the
   *  persisted message so the chat UI can render the correct name/avatar/colour
   *  on reload (live streaming already receives agentId via SSE enrichment).
   */
  async publishRunComplete(
    runId: string,
    messageId: string,
    finalContent?: string,
    tools?: unknown[],
    graphRun?: unknown,
    agentId?: string,
    /** Set when the final content is not a model answer (see response-kind.ts). */
    responseKind?: ResponseKind,
  ): Promise<void> {
    // Start the live event first. A stalled Redis reply must not prevent
    // the independently deduplicated Mongo backstop from storing the turn.
    const delivery = this.publish({
      type: 'run_complete',
      runId,
      messageId,
      finalContent,
      ...(graphRun ? { graphRun } : {}),
      ...(agentId ? { agentId } : {}),
      ...(responseKind ? { responseKind } : {}),
      timestamp: Date.now(),
    }).catch(error => console.warn('[ConversationPublisher] Terminal delivery failed:', error));
    await waitForTerminalWrite(delivery);
    // Persist whenever we have a messageId — runs can complete with empty
    // finalContent (tool-only outputs, voice paths, edge cases) and the
    // tools still need to land on the Mongo message. The archiver's $push
    // is a no-op when it already wrote the row; the in-place $set on
    // `messages.$.toolExecutions` lands either way. Without this gap-fix,
    // tool history was lost permanently on empty-content completions.
    if (messageId) {
      try {
        await this.persistMessage({
          messageId,
          role: 'assistant',
          content: finalContent || '',
          metadata: { runId, ...(agentId ? { agentId } : {}), ...(responseKind ? { kind: responseKind } : {}) },
          toolExecutions: Array.isArray(tools) ? tools : undefined,
          graphRun,
          agentId,
        });
      } catch (err) {
        console.error('[ConversationPublisher] Backstop persistMessage failed:', err);
      }
    }
    await delivery;
  }

  /** Signal a run has failed in this conversation.
   *
   *  When `tools` is provided we ALSO persist them as a backstop on the
   *  assistant message. Failed runs frequently ran tools before the failure
   *  and that history was previously lost — only completed runs persisted
   *  tool data. Same in-place $set semantics as `publishRunComplete`.
   *
   *  `agentId` is the conversation-participant agent id for multi-agent
   *  attribution. Stamped onto `metadata.agentId` so failed/interrupted runs
   *  are attributed the same way completed runs are.
   */
  async publishRunError(
    runId: string,
    messageId: string,
    error: string,
    tools?: unknown[],
    agentId?: string,
    /**
     * Mark the persisted assistant turn `metadata.kind: 'error'` so context
     * loaders keep it out of prompt history. True for a failed run; an
     * interrupted run keeps whatever partial answer it streamed unmarked.
     */
    markAsError = false,
  ): Promise<void> {
    // Start the live event first. A stalled Redis reply must not prevent
    // the independently deduplicated Mongo backstop from storing the turn.
    const delivery = this.publish({
      type: 'run_error',
      runId,
      messageId,
      error,
      ...(agentId ? { agentId } : {}),
      timestamp: Date.now(),
    }).catch(error => console.warn('[ConversationPublisher] Terminal delivery failed:', error));
    await waitForTerminalWrite(delivery);
    // Persist when we have tools OR an agentId to stamp. Even with no tool
    // history, we need the message to carry the agentId attribution so reload
    // doesn't render a grey "Assistant" bubble for failed/interrupted agents.
    //
    // INTENTIONAL BEHAVIOR CHANGE: a multi-agent run that errors before
    // emitting any content or tools now persists an EMPTY-content row
    // ({ content: '', metadata: { runId, runError, agentId } }) where
    // previously nothing was persisted. A correctly-attributed empty bubble
    // beats a silently missing one — the runError metadata tells the UI what
    // happened. Dedup ($ne on messages.id) prevents duplicates if the
    // archiver wrote the row first.
    if (messageId && (Array.isArray(tools) && tools.length > 0 || agentId || markAsError)) {
      try {
        await this.persistMessage({
          messageId,
          role: 'assistant',
          content: '',
          metadata: { runId, runError: error, ...(agentId ? { agentId } : {}), ...(markAsError ? { kind: 'error' } : {}) },
          toolExecutions: Array.isArray(tools) && tools.length > 0 ? tools : undefined,
          agentId,
        });
      } catch (err) {
        console.error('[ConversationPublisher] Failed/interrupted backstop persistMessage failed:', err);
      }
    }
    await delivery;
  }

  /**
   * Signal a run has been interrupted in this conversation.
   *
   * Persists completed tool history AND any partial content streamed so far,
   * marked with `metadata.kind = 'interrupted'`.
   */
  async publishRunInterrupted(
    runId: string,
    messageId: string,
    reason: string,
    tools?: unknown[],
    agentId?: string,
    content?: string,
  ): Promise<void> {
    // Start the live event first. A stalled Redis reply must not prevent
    // the independently deduplicated Mongo backstop from storing the turn.
    const delivery = this.publish({
      type: 'run_interrupted',
      runId,
      messageId,
      reason,
      ...(agentId ? { agentId } : {}),
      timestamp: Date.now(),
    }).catch(error => console.warn('[ConversationPublisher] Terminal delivery failed:', error));
    await waitForTerminalWrite(delivery);

    if (messageId) {
      try {
        await this.persistMessage({
          messageId,
          role: 'assistant',
          content: content || '',
          metadata: {
            runId,
            runInterruptedReason: reason,
            ...(agentId ? { agentId } : {}),
            kind: 'interrupted',
          },
          toolExecutions: Array.isArray(tools) && tools.length > 0 ? tools : undefined,
          agentId,
        });
      } catch (err) {
        console.error('[ConversationPublisher] Interrupted persistMessage failed:', err);
      }
    }
    await delivery;
  }

  /**
   * Publish an attachment event to the conversation stream.
   * Called by RunPublisher when a file is produced or received during a run.
   * The chat UI uses this to render inline previews without polling.
   */
  async publishAttachment(runId: string, event: {
    type: 'attachment';
    attachmentId: string;
    kind: 'image' | 'video' | 'audio' | 'document' | 'file';
    mimeType: string;
    filename: string;
    size: number;
    fileId?: string;
    url?: string;
    base64?: string;
    caption?: string;
    timestamp: number;
  }, messageId?: string): Promise<void> {
    await this.publish({
      type: 'attachment',
      runId,
      // W-4: include messageId so the archiver can associate this attachment
      // with the correct in-flight message instead of silently dropping it.
      ...(messageId ? { messageId } : {}),
      attachmentId: event.attachmentId,
      kind: event.kind,
      mimeType: event.mimeType,
      filename: event.filename,
      size: event.size,
      fileId: event.fileId,
      url: event.url,
      base64: event.base64,
      caption: event.caption,
      timestamp: event.timestamp,
    });
  }

  /**
   * Publish a chat-component event to the conversation stream. Called by
   * RunPublisher.publishComponent after the spec has been schema-validated.
   * Mirror of `publishAttachment` — the spec is the "non-text artifact" and
   * the conversation archiver persists it to `messages[].components[]`.
   *
   * Phase 2 of `chat-interactive-widgets`. Schema:
   * `lib/chat-components/spec-schema.ts`.
   */
  async publishComponent(runId: string, event: {
    type: 'component';
    componentId: string;
    spec: Record<string, unknown>;
    timestamp: number;
  }, messageId?: string): Promise<void> {
    await this.publish({
      type: 'component',
      runId,
      ...(messageId ? { messageId } : {}),
      componentId: event.componentId,
      spec: event.spec,
      timestamp: event.timestamp,
    });
  }

  /** Show/hide typing indicator */
  async setTyping(isTyping: boolean, sourceRunId?: string): Promise<void> {
    await this.publish({
      type: 'typing',
      isTyping,
      sourceRunId,
      timestamp: Date.now(),
    });
  }

  /**
   * Agent presence — "this run is working / idle in the conversation", decoupled
   * from any output message. Drives the "Working / Reconnecting" indicator
   * without a pre-allocated empty assistant message. Ephemeral (not replayed).
   */
  async publishPresence(
    runId: string,
    state: 'working' | 'reconnecting' | 'idle',
    opts?: { messageId?: string; agentId?: string },
  ): Promise<void> {
    await this.publish({
      type: 'agent_presence',
      runId,
      ...(opts?.messageId ? { messageId: opts.messageId } : {}),
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      state,
      timestamp: Date.now(),
    });
  }

  /** Send a status update */
  async status(action: string, description?: string): Promise<void> {
    await this.publish({
      type: 'status',
      action,
      description,
      timestamp: Date.now(),
    });
  }

  // ── Live/stream-specific methods ──

  /** Publish a base64 audio chunk (ephemeral — not stored in replay or archive).
   *  Note: does NOT auto-tag the message. Whether a message counts as "audio"
   *  is a function of the initiating user's interface at send time, not
   *  whether the server happened to produce audio bytes. Tagging is decided
   *  client-side and signalled via publishMessageAudio (e.g. the webapp's
   *  /audio endpoint, fired when a voice-mode user completes a turn). */
  async publishAudioChunk(messageId: string, data: string, mimeType: string, connectionId?: string): Promise<void> {
    await this.publish({
      type: 'audio_chunk',
      messageId,
      data,
      mimeType,
      connectionId,
      timestamp: Date.now(),
    });
  }

  /** Publish a message_audio tag event. Non-ephemeral — archived + replayed.
   *  Callers that produce audio without going through publishAudioChunk
   *  (e.g. the client-side TTS endpoint) invoke this directly. Idempotent
   *  on the archiver side. */
  async publishMessageAudio(messageId: string): Promise<void> {
    await this.publish({
      type: 'message_audio',
      messageId,
      timestamp: Date.now(),
    });
  }

  /** Publish input transcription (user speech-to-text) */
  async publishInputTranscription(text: string, messageId?: string, isFinal?: boolean): Promise<void> {
    await this.publish({
      type: 'input_transcription',
      text,
      messageId,
      isFinal,
      timestamp: Date.now(),
    });
  }

  /** Publish output transcription (AI speech-to-text) */
  async publishOutputTranscription(messageId: string, text: string): Promise<void> {
    await this.publish({
      type: 'output_transcription',
      messageId,
      text,
      timestamp: Date.now(),
    });
  }

  /** Signal end of a live turn */
  async publishTurnComplete(messageId?: string, connectionId?: string): Promise<void> {
    await this.publish({
      type: 'turn_complete',
      messageId,
      connectionId,
      timestamp: Date.now(),
    });
  }

  /** Signal barge-in / interruption */
  async publishInterrupted(messageId?: string): Promise<void> {
    await this.publish({
      type: 'interrupted',
      messageId,
      timestamp: Date.now(),
    });
  }

  // ── Ephemeral (non-stored) events ──

  /**
   * Publish an ephemeral event to live pub/sub subscribers only.
   *
   * Ephemeral events are NOT stored in the replay list (conversation:events:{id})
   * and are NOT enqueued for archiving. Use this for transient signals like
   * typing indicators and presence updates that should not appear on reconnect.
   */
  async publishEphemeral(event: Record<string, unknown>): Promise<void> {
    // Publish to the pub/sub channel ONLY — no RPUSH to the events replay list
    await this.redis.publish(
      this.channel,
      JSON.stringify({
        ...event,
        timestamp: Date.now(),
      })
    );
  }

  /**
   * Publish a typing indicator for a user.
   *
   * Ephemeral — not stored in the replay list or archived.
   * Clients that receive this event should show/hide a typing bubble for the user.
   */
  async publishTyping(userId: string, isTyping: boolean): Promise<void> {
    await this.publishEphemeral({
      type: 'typing',
      userId,
      isTyping,
    });
  }

  // -- Internal --

  /** Ephemeral event types that should NOT be stored in replay list or archived */
  private static readonly EPHEMERAL_TYPES = new Set(['audio_chunk', 'agent_presence']);

  private async publish(event: ConversationEvent): Promise<void> {
    const json = JSON.stringify(event);
    const isEphemeral = ConversationPublisher.EPHEMERAL_TYPES.has(event.type);
    if (!isEphemeral && this.redis.options && typeof this.redis.eval === 'function') {
      await appendEvent(this.redis, this.eventsKey, this.channel, json, this.ttl);
      this._enqueueArchive(event).catch(() => {});
      return;
    }
    // Publish to pub/sub for live listeners (always)
    if (isEphemeral) {
      // Presence updates are safe to replay and can also meet a silent socket.
      await waitForDatabase('Redis', () => this.redis.publish(this.channel, json));
      return;
    }
    await this.redis.publish(this.channel, json);
    await this.redis.rpush(this.eventsKey, json);
    await this.redis.expire(this.eventsKey, this.ttl);
    this._enqueueArchive(event).catch(() => {});
  }

  /**
   * Enqueue a conversation archive job.
   *
   * No-op when ARCHIVE_QUEUE_DISABLED=true (for local dev without the
   * webapp archiver running). Attachment events have their base64 payload
   * stripped -- only the reference (fileId/url) is archived.
   */
  private async _enqueueArchive(event: ConversationEvent): Promise<void> {
    if (process.env.ARCHIVE_QUEUE_DISABLED === 'true') return;
    try {
      const seqKey = `archive:seq:conv:${this.conversationId}`;
      const seq = await nextSequence(this.redis, seqKey, this.ttl);
      if (!this.redis.options && seq === 1) await this.redis.expire(seqKey, this.ttl);
      // Strip base64 from attachment events -- archive references only
      let archiveEvent: Record<string, unknown> = event as unknown as Record<string, unknown>;
      if ((event as any).type === 'attachment' && (archiveEvent as any).base64) {
        const { base64: _stripped, ...rest } = archiveEvent;
        archiveEvent = { ...rest, base64Stripped: true };
      }
      const jobData = {
        type: 'conversation',
        conversationId: this.conversationId,
        userId: this.userId,
        seq,
        event: archiveEvent,
        timestamp: Date.now(),
      };
      // Use module-level singleton Queue to avoid per-event connection churn (C-1).
      const prefix = bullmqPrefix();
      const queue = getArchiveQueue('conversation-archive', this.redis, prefix);
      const jobId = createConversationArchiveJobId(this.conversationId, seq);
      await waitForDatabase('Redis', () => queue.add('archive', jobData, {
        // BullMQ keeps completed jobs for a while. The sequence key can expire
        // before those old job IDs are removed, so the job ID must not be just
        // conversationId+seq or fresh archive jobs get deduped away silently.
        jobId,
        removeOnComplete: { age: 3600, count: 500 },
        removeOnFail: { age: 86400 },
      }), true);
    } catch (err) {
      console.warn('[ConversationPublisher] Archive enqueue failed:', err);
    }
  }

  private async persistMessage(params: {
    messageId: string;
    role: string;
    content: string;
    thinking?: string;
    metadata?: Record<string, unknown>;
    /** Optional run tool history to persist on the message. Backstop only —
     *  if the archiver already wrote toolExecutions via tool_event forwards
     *  the in-place $set below just overwrites with the same data (or the
     *  more-complete data if forwarding lapsed). */
    toolExecutions?: unknown[];
    /** Optional graph run trace ({graphId,runId,status,executionPath,
     *  nodeProgress}) to persist on the message. The per-node progress events
     *  are NOT forwarded over the conversation SSE stream, so the webapp can't
     *  build this client-side — without this server-side backstop
     *  `message.graphRun` stays empty and the chat UI's graph-run view hangs
     *  on "Loading…". */
    graphRun?: unknown;
    /**
     * Optional agent id for multi-agent attribution. When present it is
     * stamped onto `messages[].metadata.agentId` so the chat UI can render
     * the correct agent identity after a page reload. Absent for
     * single-agent / non-attributed runs — no field is written in that case
     * so existing messages are never clobbered with an empty string.
     */
    agentId?: string;
  }): Promise<void> {
    try {
      // Use mongoose to persist to the conversation
      // Import dynamically to avoid circular deps and work in both webapp and worker
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mongoose = require('mongoose');

      const db = mongoose.connection.db;
      if (!db) return;

      // Add message to the conversation's messages array
      const { ObjectId } = mongoose.Types;
      const filter = ObjectId.isValid(this.conversationId)
        ? { _id: new ObjectId(this.conversationId) }
        : { conversationId: this.conversationId };

      // Invariant: at most ONE messages[] entry per messageId.
      //
      // Atomic dedup: the filter `'messages.id': { $ne: params.messageId }`
      // means MongoDB will only $push when no entry with this id exists yet.
      // Two concurrent writers with the same messageId will race on this
      // filter -- whichever commits first wins; the other finds a matching
      // entry and its update is a no-op. This replaces the old non-atomic
      // `$pull then $push` pattern which produced duplicates when two
      // writers both raced past the $pull.
      // Merge agentId into the metadata bag for the $push so newly-created
      // messages carry attribution from the start. Using spread preserves any
      // existing metadata fields (runId, runError, etc.).
      const pushMetadata = params.agentId
        ? { ...(params.metadata ?? {}), agentId: params.agentId }
        : params.metadata;

      await mongo(() => db.collection('user_conversations').updateOne(
        { ...filter, 'messages.id': { $ne: params.messageId } },
        {
          $push: {
            messages: {
              id: params.messageId,
              role: params.role,
              content: params.content,
              ...(params.thinking ? { thinking: params.thinking } : {}),
              metadata: pushMetadata,
              ...(Array.isArray(params.toolExecutions) && params.toolExecutions.length > 0
                ? { toolExecutions: params.toolExecutions }
                : {}),
              ...(params.graphRun ? { graphRun: params.graphRun } : {}),
              timestamp: new Date(),
            },
          },
          $set: {
            lastMessageAt: new Date(),
            updatedAt: new Date(),
          },
        }
      ));

      // Always bump lastMessageAt/updatedAt on the conversation doc, even if
      // the push above was a duplicate no-op. Keeps "most recently active"
      // conversations sorted correctly regardless of which writer won.
      await mongo(() => db.collection('user_conversations').updateOne(
        filter,
        { $set: { lastMessageAt: new Date(), updatedAt: new Date() } },
      ));

      // Tools backfill: when toolExecutions is supplied, $set them on the
      // matching message regardless of whether the $push above landed or
      // was a no-op (archiver already wrote the message). This lets the
      // backstop fill in tool history when conv-event forwarding dropped
      // tool_event events mid-run — without overwriting the archiver's
      // tools when they DID flow.
      if (Array.isArray(params.toolExecutions) && params.toolExecutions.length > 0) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.toolExecutions': params.toolExecutions } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] toolExecutions $set failed:', err);
        }
      }

      // graphRun backfill: same in-place $set semantics as toolExecutions, so
      // the completed graph trace lands on the message whether the $push above
      // pushed a new row or no-op'd on an existing one (archiver got there
      // first). This is the ONLY writer of real executionPath/nodeProgress.
      if (params.graphRun) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.graphRun': params.graphRun } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] graphRun $set failed:', err);
        }
      }

      // agentId backfill: in-place $set so attribution lands on the message
      // whether the $push above created a new row or was a no-op (archiver got
      // there first). Only writes when agentId is present — single-agent /
      // non-attributed runs must never clobber an existing agentId with undefined.
      if (params.agentId) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.metadata.agentId': params.agentId } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] agentId $set failed:', err);
        }
      }

      // content backfill: when params.content is non-empty, ensure it lands
      // on the message even if the $push above was a duplicate no-op (e.g.
      // archiver wrote an empty placeholder earlier).
      if (params.content) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.content': params.content } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] content $set failed:', err);
        }
      }

      // runInterruptedReason backfill: in-place $set so interrupt metadata lands.
      if (params.metadata?.runInterruptedReason) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.metadata.runInterruptedReason': params.metadata?.runInterruptedReason } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] runInterruptedReason $set failed:', err);
        }
      }

      // kind backfill: in-place $set so an error/fallback turn is marked
      // whether the $push above created the row or the archiver wrote it
      // first. Only written when present, so a normal turn never gains one.
      const kind = storedMessageKind({ metadata: params.metadata });
      if (kind) {
        try {
          await mongo(() => db.collection('user_conversations').updateOne(
            { ...filter, 'messages.id': params.messageId },
            { $set: { 'messages.$.metadata.kind': kind } },
          ));
        } catch (err) {
          console.error('[ConversationPublisher] kind $set failed:', err);
        }
      }

      // Emit stored event
      await this.publish({
        type: 'message_stored',
        messageId: params.messageId,
        timestamp: Date.now(),
      });
    } catch (err) {
      console.error('[ConversationPublisher] Failed to persist message:', err);
      // Non-fatal -- the message was still published to the stream
    }
  }
}

export function createConversationPublisher(
  options: ConversationPublisherOptions
): ConversationPublisher {
  return new ConversationPublisher(options);
}
