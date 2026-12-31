/**
 * desktop-request — internal request/reply helper for the "computer use" tools.
 *
 * Where `alert_desktop` is fire-and-forget, computer-use needs a full
 * REQUEST → REPLY round-trip: a graph asks the desktop to take a screenshot /
 * click / type, and must wait for the desktop's `computer_result` before the
 * agent can decide the next move.
 *
 * # Transport contract (must match the webapp desktop-gateway + redAgent)
 *
 *   Request channel `desktop:cmd:{userId}:{installId}`
 *     The tool PUBLISHes the full protocol message
 *       { "kind":"computer", "id":"<uuid>", "request": <ComputerAction> }
 *     here. The gateway socket for that installId relays it verbatim down that
 *     desktop connection.
 *
 *   Reply channel `desktop:reply:{id}`  (keyed by the request's `id`)
 *     When the desktop sends a `computer_result` (or `exec_result`/`ack`) up
 *     the socket, the gateway PUBLISHes that message JSON here. This helper,
 *     subscribed to `desktop:reply:{id}` BEFORE it publishes the command,
 *     receives the first such message and resolves.
 *
 * # Targeting
 *
 * Callers must resolve an Environment `environmentId` to the desktop
 * connector's `installId` before calling this helper. The helper refuses to
 * publish without an installId, so computer-use/exec/settings cannot silently
 * fall back to user-wide broadcast.
 *
 * # Fail-safe
 *
 * EVERYTHING is wrapped so a transport failure NEVER throws into the run:
 *   - no desktop connected            → immediate `{ ok:false, error:{ code:'computer_failed' } }`
 *     (presence is checked via SCAN first, so we don't burn the full timeout)
 *   - timeout                         → `{ ok:false, error:{ code:'computer_failed', message:'timed out' } }`
 *   - any other error                 → `{ ok:false, error:{ code:'computer_failed', message } }`
 * Both Redis connections (publisher + dedicated subscriber) are torn down in a
 * `finally`.
 *
 * Environment:
 *   REDIS_URL — Redis connection (default redis://localhost:6379)
 */

import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { calledBy } from '../calling-agent';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export type WindowTarget = string | { id: string | number };
export type ClickRegion = { x: number; y: number; w: number; h: number };
export type NormalizedRegion = { nx: number; ny: number; nw: number; nh: number };

export type BatchStep =
  | { op: 'click'; x?: number; y?: number; nx?: number; ny?: number; display?: number; window?: WindowTarget; bringToFront?: boolean; button?: 'left' | 'right' | 'middle'; double?: boolean; smooth?: boolean; speed?: 'normal' | 'fast' | 'instant'; region?: ClickRegion | NormalizedRegion; screenshot?: boolean; size?: { w: number; h: number }; label?: string }
  | { op: 'click_text'; text?: string; regex?: string; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; occurrence?: number | 'first' | 'last'; button?: 'left' | 'right' | 'middle'; double?: boolean; offset?: { x: number; y: number }; display?: number; screenshot?: boolean; size?: { w: number; h: number }; label?: string }
  | { op: 'key'; keys: string[]; durationMs?: number; opMode?: 'tap' | 'down' | 'up'; opKind?: 'tap' | 'down' | 'up'; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; label?: string }
  | { op: 'type'; text: string; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; label?: string }
  | { op: 'move'; x?: number; y?: number; nx?: number; ny?: number; display?: number; window?: WindowTarget; bringToFront?: boolean; dx?: number; dy?: number; relative?: boolean; transport?: 'injected' | 'virtual-hid'; smooth?: boolean; speed?: 'normal' | 'fast' | 'instant'; region?: ClickRegion | NormalizedRegion; label?: string }
  | { op: 'hover'; x: number; y: number; nx?: number; ny?: number; display?: number; window?: WindowTarget; bringToFront?: boolean; dwellMs?: number; wiggle?: boolean; screenshot?: boolean; region?: ClickRegion | NormalizedRegion; size?: { w: number; h: number }; label?: string }
  | { op: 'drag'; from?: { x?: number; y?: number; nx?: number; ny?: number }; to: { x?: number; y?: number; nx?: number; ny?: number }; display?: number; window?: WindowTarget; bringToFront?: boolean; button?: 'left' | 'right' | 'middle'; durationMs?: number; smooth?: boolean; region?: ClickRegion | NormalizedRegion; screenshot?: boolean; size?: { w: number; h: number }; label?: string }
  | { op: 'scroll'; dx?: number; dy?: number; x?: number; y?: number; nx?: number; ny?: number; display?: number; window?: WindowTarget; bringToFront?: boolean; region?: ClickRegion | NormalizedRegion; label?: string }
  | { op: 'wait'; ms?: number; durationMs?: number; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; label?: string }
  | { op: 'wait_for'; text?: string; regex?: string; template?: string; image?: string; gone?: boolean; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; display?: number; timeoutMs?: number; intervalMs?: number; threshold?: number; label?: string }
  | { op: 'assert_text'; text?: string; regex?: string; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; display?: number; label?: string }
  | { op: 'screenshot'; region?: ClickRegion | NormalizedRegion; window?: WindowTarget; bringToFront?: boolean; around?: { x: number; y: number } | 'cursor'; size?: { w: number; h: number }; display?: number; format?: 'png' | 'jpeg'; label?: string };

/**
 * Computer-use action — discriminated union mirroring redAgent
 * `src/shared/protocol.ts` `ComputerAction` EXACTLY.
 */
export type ComputerAction =
  /**
    Capture the screen.
   *  - default: DOWNSCALED to the click space (~1366px long edge) — good
   *    grounding, but small text is unreadable.
   *  - `region` (CLICK SPACE coords): native-resolution crop of that area —
   *    the "zoom in" path. The desktop clamps the rect to the display.
   *  - `around`: crop centered on `{x, y}` in click space or `'cursor'`, with optional `size: {w, h}` (defaults to 400x200).
   *  - `fullRes`: whole screen at native resolution (large; escape hatch).
   */
  | {
      action: 'screenshot';
      display?: number;
      window?: WindowTarget;
      bringToFront?: boolean;
      format?: 'png' | 'jpeg';
      region?: ClickRegion | NormalizedRegion;
      fullRes?: boolean;
      around?: { x: number; y: number } | 'cursor';
      size?: { w: number; h: number };
    }
  | {
      action: 'mouse';
      op: 'move' | 'click' | 'down' | 'up' | 'scroll' | 'hover' | 'drag';
      x?: number;
      y?: number;
      display?: number;
      window?: WindowTarget;
      bringToFront?: boolean;
      nx?: number;
      ny?: number;
      button?: 'left' | 'right' | 'middle';
      double?: boolean;
      dx?: number;
      dy?: number;
      relative?: boolean;
      transport?: 'injected' | 'virtual-hid';
      smooth?: boolean;
      speed?: 'normal' | 'fast' | 'instant';
      durationMs?: number;
      dwellMs?: number;
      wiggle?: boolean;
      region?: ClickRegion | NormalizedRegion;
      screenshot?: boolean;
      size?: { w: number; h: number };
      to?: { x?: number; y?: number; nx?: number; ny?: number };
      from?: { x?: number; y?: number; nx?: number; ny?: number };
    }
  | {
      action: 'keyboard';
      op: 'type' | 'tap' | 'down' | 'up';
      text?: string;
      keys?: string[];
      durationMs?: number;
      opMode?: 'tap' | 'down' | 'up';
      window?: WindowTarget;
      bringToFront?: boolean;
    }
  | {
      action: 'ocr';
      op: 'read' | 'find' | 'click';
      text?: string;
      regex?: string;
      region?: ClickRegion | NormalizedRegion;
      window?: WindowTarget;
      bringToFront?: boolean;
      occurrence?: number | 'first' | 'last' | 'all';
      caseSensitive?: boolean;
      fuzzy?: boolean | number;
      button?: 'left' | 'right' | 'middle';
      double?: boolean;
      offset?: { x: number; y: number };
      display?: number;
      screenshot?: boolean;
      size?: { w: number; h: number };
      imagePath?: string;
      imageBase64?: string;
      scale?: number;
    }
  | {
      action: 'wait_for';
      text?: string;
      regex?: string;
      template?: string;
      image?: string;
      gone?: boolean;
      region?: ClickRegion | NormalizedRegion;
      window?: WindowTarget;
      bringToFront?: boolean;
      display?: number;
      timeoutMs?: number;
      intervalMs?: number;
      threshold?: number;
    }
  | {
      action: 'find_image';
      template: string;
      region?: ClickRegion | NormalizedRegion;
      window?: WindowTarget;
      bringToFront?: boolean;
      display?: number;
      threshold?: number;
      maxResults?: number;
      scales?: number[];
      imagePath?: string;
      imageBase64?: string;
    }
  | {
      action: 'batch';
      steps: BatchStep[];
      window?: WindowTarget;
      bringToFront?: boolean;
      display?: number;
      stopOnFail?: boolean;
      stopOnError?: boolean;
      abortOnError?: boolean;
      maxDurationMs?: number;
      durationCapMs?: number;
    }
  | { action: 'list_windows' }
  | { action: 'screen_info' };

/**
 * Result of a computer-use action — mirrors redAgent
 * `ComputerResultMessage`. On any transport-level failure we synthesize a
 * value of this same shape with `ok:false` so callers have ONE result type.
 */
export interface ComputerResultMessage {
  kind: 'computer_result';
  id: string;
  ok: boolean;
  image?: {
    format: 'png' | 'jpeg';
    base64: string;
    width: number;
    height: number;
    display?: { index: number; id: number; x: number; y: number };
    sourceWidth?: number;
    sourceHeight?: number;
    clickSpace?: { w: number; h: number };
    captureMode?: 'window' | 'display-crop';
    windowRect?: { x: number; y: number; width: number; height: number };
  };
  screen?: {
    displays: Array<{
      id: number;
      width: number;
      height: number;
      x: number;
      y: number;
      scaleFactor: number;
      primary: boolean;
    }>;
  };
  windows?: Array<{
    id: string | number;
    title: string;
    bounds: { x: number; y: number; width: number; height: number };
    display?: number;
    focused?: boolean;
    minimized?: boolean;
  }>;
  ocr?: {
    text?: string;
    lines?: Array<{
      text: string;
      conf?: number;
      box: { x: number; y: number; w: number; h: number };
      words?: Array<{ text: string; conf?: number; box: { x: number; y: number; w: number; h: number } }>;
    }>;
    words?: Array<{ text: string; conf?: number; box: { x: number; y: number; w: number; h: number } }>;
    matches?: Array<{
      text: string;
      box: { x: number; y: number; w: number; h: number };
      center: { x: number; y: number };
    }>;
    clickSpace?: { w: number; h: number };
    ms?: number;
    display?: { index: number; id: number };
  };
  matches?: Array<{
    box: { x: number; y: number; w: number; h: number };
    center: { x: number; y: number };
    score: number;
  }>;
  clickSpace?: { w: number; h: number };
  captureMode?: 'window' | 'display-crop';
  windowRect?: { x: number; y: number; width: number; height: number };
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface RequestDesktopArgs {
  userId: string;
  request: ComputerAction;
  /** Reject (resolve to ok:false) after this many ms. Default 30000. */
  timeoutMs?: number;
  installId: string;
}

const CMD_CHANNEL_PREFIX = 'desktop:cmd:';
const REPLY_CHANNEL_PREFIX = 'desktop:reply:';
const STREAM_CHANNEL_PREFIX = 'desktop:stream:';

// Connected desktops reply in well under a second; this bounds the wait when
// NO desktop is connected (the round-trip timeout is our presence detector).
const DEFAULT_TIMEOUT_MS = 12_000;

/**
 * Normalize whatever landed on the id-keyed reply channel into a
 * `ComputerResultMessage`.
 *
 * Exported so the shape the tools receive can be pinned by a test: `result` was
 * missing from this list, and it is the field carrying the connector's account
 * of what it actually did (dryRun, op, typed, text, keys, unknownKeys,
 * foregroundWindow, and the mouse `diag`). Dropping it here meant no tool above
 * could report input evidence even after the connector started sending it — a
 * dry-run no-op and a real keystroke both arrived as a bare `{ok:true}`.
 */
export function normalizeComputerReply(id: string, parsed: AnyObject): ComputerResultMessage {
  return {
    kind: 'computer_result',
    id,
    ok: parsed.ok === true,
    ...(parsed.image ? { image: parsed.image } : {}),
    ...(parsed.screen ? { screen: parsed.screen } : {}),
    ...(parsed.windows ? { windows: parsed.windows } : {}),
    ...(parsed.ocr ? { ocr: parsed.ocr } : {}),
    ...(parsed.matches ? { matches: parsed.matches } : {}),
    ...(parsed.clickSpace ? { clickSpace: parsed.clickSpace } : {}),
    ...(parsed.result ? { result: parsed.result } : {}),
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

/** Build a fail-safe `computer_result` carrying a `computer_failed` error. */
function failResult(id: string, message: string): ComputerResultMessage {
  return {
    kind: 'computer_result',
    id,
    ok: false,
    error: { code: 'computer_failed', message },
  };
}

/**
 * Send a computer-use request to the user's desktop(s) and await the first
 * reply, or fail safe.
 *
 * Returns a `ComputerResultMessage` ALWAYS — never throws. On the unhappy path
 * it returns `{ ok:false, error:{ code:'computer_failed', ... } }`.
 */
export async function requestDesktop(args: RequestDesktopArgs): Promise<ComputerResultMessage> {
  const id = randomUUID();
  const timeoutMs =
    typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
      ? args.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const userId = (args.userId || '').trim();
  if (!userId) return failResult(id, 'No userId available; cannot target any desktop.');
  const installId = (args.installId || '').trim();
  if (!installId) return failResult(id, 'No installId available; targeting a specific desktop is required.');

  const cmdChannel = `${CMD_CHANNEL_PREFIX}${userId}:${installId}`;
  const replyChannel = `${REPLY_CHANNEL_PREFIX}${id}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pub: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sub: any = null;

  try {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

    // Publisher / commands connection. A subscriber-mode connection can't run
    // normal commands (SCAN/PUBLISH), so we keep a SECOND dedicated subscriber
    // connection below — same split the gateway + entity-stream code uses.
    pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });

    // Dedicated subscriber. `maxRetriesPerRequest: null` mirrors the gateway's
    // subscriber connection (BullMQ/ioredis subscriber-mode requirement).
    sub = new Redis(redisUrl, { maxRetriesPerRequest: null });

    const result = await new Promise<ComputerResultMessage>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (value: ComputerResultMessage): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };

      // First reply on the id-keyed channel wins.
      sub.on('message', (_channel: string, payload: string) => {
        let parsed: AnyObject | null = null;
        try {
          parsed = JSON.parse(payload) as AnyObject;
        } catch {
          return; // ignore malformed
        }
        if (!parsed || typeof parsed !== 'object') return;
        // The gateway publishes the raw upstream message (computer_result /
        // exec_result / ack). For computer-use we expect computer_result, but
        // accept whatever lands on this id-keyed channel — it's unique to this
        // request — and normalize to a ComputerResultMessage.
        finish(normalizeComputerReply(id, parsed));
      });

      // SUBSCRIBE FIRST, then publish — so we can't miss a fast reply.
      sub
        .subscribe(replyChannel)
        .then(() => {
          const message = JSON.stringify({ kind: 'computer', id, request: args.request, ...calledBy() });
          return pub.publish(cmdChannel, message);
        })
        .catch((err: unknown) => {
          const m = err instanceof Error ? err.message : String(err);
          finish(failResult(id, `transport error: ${m}`));
        });

      timer = setTimeout(() => {
        finish(
          failResult(
            id,
            `No desktop responded within ${timeoutMs}ms (is redAgent running and computer-use enabled?)`,
          ),
        );
      }, timeoutMs);
    });

    return result;
  } catch (err: unknown) {
    const m = err instanceof Error ? err.message : String(err);
    return failResult(id, m);
  } finally {
    if (sub) {
      try {
        await sub.unsubscribe();
      } catch {
        /* ignore */
      }
      try {
        await sub.quit();
      } catch {
        /* ignore */
      }
    }
    if (pub) {
      try {
        await pub.quit();
      } catch {
        /* ignore */
      }
    }
  }
}


/** The connector's answer to `exec_status`: what became of a request it was sent. */
export type ExecStatus = 'running' | 'done' | 'unknown';

/** An open round trip, handed to `onOpen`. It can ask about or cancel the request, never send it again. */
export interface RelayLink {
  /** When the request was sent, or null while it still waits for a hub: it cannot have run. */
  deliveredAt(): number | null;
  /** False when no hub was listening: nobody got the frame. */
  send(kind: 'exec_status' | 'exec_cancel'): Promise<boolean>;
  /** Stop waiting. A request nobody received yet is not sent any more, a command that was sent is cancelled. */
  close(): void;
}

export interface RequestDesktopRawArgs {
  userId: string;
  kind: string;
  payload?: AnyObject;
  timeoutMs?: number;
  installId: string;
  id?: string;
  onChunk?: (chunk: { stream: 'stdout' | 'stderr'; chunk: string; seq: number }) => void;
  abortSignal?: AbortSignal;
  /**
   * Publish again until a hub listens, for this long. Other callers omit
   * this and retain the original one-shot PUBLISH.
   */
  deliveryWaitMs?: number;
  onOpen?: (link: RelayLink) => void;
  /** The request goes out now; called again when no hub had taken it. */
  onSent?: () => void;
  onStatus?: (status: ExecStatus) => void;
  /** Asked when the timeout has passed; true keeps the answer channel open a little longer. */
  keepWaiting?: () => boolean | Promise<boolean>;
}

/** Pause between two looks at something we wait for: a hub to listen, or `keepWaiting`. */
const WAIT_STEP_MS = 1_000;

/**
 * The status in an `exec_status` answer, or null for any other frame. It comes
 * back under the request's own id, so it must never be taken for the result.
 */
function readExecStatus(parsed: AnyObject): ExecStatus | null {
  const status = parsed.status ?? parsed.state ?? parsed.result?.status;
  return status === 'running' || status === 'done' || status === 'unknown' ? status : null;
}

/**
 * Generic desktop round-trip for non-computer message kinds (exec, settings).
 * Publishes { kind, id, ...payload } to desktop:cmd:{userId}:{installId} and resolves with
 * the FULL parsed reply object (passthrough — exec_result carries `result`,
 * settings_result carries `settings`). Fail-safe: never throws; returns
 * { ok:false, error:{ code:'desktop_failed', message } } on any failure.
 *
 * Only the initial dispatch can publish the request. Recovery uses its id.
 *
 * `error.mayHaveRun: true` marks a command or a workspace file operation that was
 * sent and never answered: nobody can say whether it ran, so nothing may repeat
 * it on its own.
 */
export async function requestDesktopRaw(args: RequestDesktopRawArgs): Promise<AnyObject> {
  const id = args.id || randomUUID();
  const timeoutMs =
    typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
      ? args.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const userId = (args.userId || '').trim();
  if (!userId)
    return { ok: false, error: { code: 'desktop_failed', message: 'No userId available; cannot target any desktop.' } };
  const installId = (args.installId || '').trim();
  if (!installId)
    return { ok: false, error: { code: 'desktop_failed', message: 'No installId available; targeting a specific desktop is required.' } };

  const cmdChannel = `${CMD_CHANNEL_PREFIX}${userId}:${installId}`;
  const replyChannel = `${REPLY_CHANNEL_PREFIX}${id}`;
  const streamChannel = `${STREAM_CHANNEL_PREFIX}${id}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pub: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sub: any = null;
  let abortListener: (() => void) | null = null;
  /** The last use of `pub`: it may outlive the wait for the answer. */
  let cancelling: Promise<void> = Promise.resolve();
  try {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    // No automatic resend: after a dropped Redis connection ioredis would publish
    // an unconfirmed command a second time, and it would run twice.
    pub = new Redis(redisUrl, { maxRetriesPerRequest: 3, autoResendUnfulfilledCommands: false });
    sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const result = await new Promise<AnyObject>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let deliveredAt: number | null = null;
      // Per request, since n starts over on the next command. Replays can
      // arrive out of order, so a high-water mark would discard unseen parts.
      const seenParts = new Set<string>();
      const finish = (value: AnyObject, answered = false): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (deliveredAt !== null && !answered && (args.kind === 'exec' || args.deliveryWaitMs)) {
          value.error.mayHaveRun = true;
          value.error.message += `. The ${args.kind} request may have run: check before you run it again`;
          if (args.kind === 'exec' && args.deliveryWaitMs) {
            // Nobody waits for it any more. Its own time limit ends it, if nothing else does.
            const over = deliveredAt + timeoutMs;
            cancelling = cancel(() => Date.now() < over);
          }
        }
        if (abortListener && args.abortSignal) {
          args.abortSignal.removeEventListener('abort', abortListener);
        }
        resolve(value);
      };
      sub.on('message', (channel: string, payload: string) => {
        let parsed: AnyObject | null = null;
        try {
          parsed = JSON.parse(payload) as AnyObject;
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;
        if (settled || (parsed.id !== undefined && parsed.id !== id)) return;
        if (channel === streamChannel) {
          if (args.onChunk && parsed.kind === 'exec_chunk') {
            if (typeof parsed.n === 'number') {
              const part = `${parsed.stream}:${parsed.n}`;
              if (seenParts.has(part)) return;
              seenParts.add(part);
            }
            args.onChunk({
              stream: parsed.stream === 'stderr' ? 'stderr' : 'stdout',
              chunk: typeof parsed.chunk === 'string' ? parsed.chunk : '',
              seq: typeof parsed.seq === 'number' ? parsed.seq : 0,
            });
          }
          return;
        }
        if (args.kind === 'exec' && parsed.kind === 'ack') {
          return;
        }
        const kind = parsed.kind ?? parsed.type;
        if (kind === 'exec_status' || kind === 'exec_status_result') {
          const status = readExecStatus(parsed);
          if (status) args.onStatus?.(status);
          return;
        }
        const isCancelled =
          parsed.error?.code === 'command_cancelled' ||
          parsed.error?.message === 'Command killed by interrupt' ||
          parsed.result?.exitCode === 130;
        const ok = !isCancelled && parsed.ok === true;
        // An older hub says this when it is stopped. It is not the machine's answer.
        finish({ ...parsed, ok }, parsed.error?.code !== 'connector_disconnected');
      });

      /** False when no hub listened: nobody got the frame. */
      const publish = async (message: string): Promise<boolean> => (await pub.publish(cmdChannel, message)) !== 0;
      const send = (frame: AnyObject): Promise<boolean> => publish(JSON.stringify(frame));
      /** Cancel the command as soon as somebody hears it: while the hub is away nobody does. */
      const cancel = async (wanted: () => boolean): Promise<void> => {
        while (!(await send({ kind: 'exec_cancel', id }).catch(() => false))) {
          await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
          if (!wanted()) return;
        }
      };
      const cancelled = {
        ok: false,
        error: { code: 'command_cancelled', message: 'Command killed by interrupt' },
        result: { exitCode: 130, failed: true },
      };

      const giveUp = async (): Promise<void> => {
        const wait = await args.keepWaiting?.();
        if (settled) return;
        if (wait) {
          timer = setTimeout(giveUp, WAIT_STEP_MS);
          return;
        }
        finish({
          ok: false,
          error: { code: 'desktop_failed', message: `No desktop responded within ${timeoutMs}ms (is its connector running?)` },
        });
      };

      const transportError = (err: unknown): void => {
        const m = err instanceof Error ? err.message : String(err);
        finish({ ok: false, error: { code: 'desktop_failed', message: `transport error: ${m}` } });
      };

      // Bound subscription setup too. One timer belongs either to the wait
      // for a subscriber or to the reply, never to both.
      timer = setTimeout(giveUp, timeoutMs);
      const channels = args.onChunk ? [replyChannel, streamChannel] : [replyChannel];
      sub.subscribe(...channels).then(() => {
        if (settled) return;
        if (args.abortSignal?.aborted) return finish(cancelled);
        if (args.abortSignal) {
          abortListener = () => {
            if (deliveredAt === null) return finish(cancelled);
            void cancel(() => !settled);
          };
          args.abortSignal.addEventListener('abort', abortListener, { once: true });
        }
        args.onOpen?.({
          deliveredAt: () => deliveredAt,
          send: (kind) => send({ kind, id }),
          close: () => finish({ ok: false, error: { code: 'desktop_failed', message: 'No longer waited for' } }),
        });
        if (settled) return;
        const request = { kind: args.kind, id, ...(args.payload || {}), ...calledBy() };
        if (!args.deliveryWaitMs) {
          deliveredAt = Date.now();
          args.onSent?.();
          return send(request).then((heard) => {
            if (!heard) deliveredAt = null;
          });
        }

        const message = JSON.stringify(request);
        const deadline = Date.now() + args.deliveryWaitMs;
        const dispatch = async (): Promise<void> => {
          if (settled) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(giveUp, timeoutMs);
          deliveredAt = Date.now(); // uncertain until Redis answers
          args.onSent?.();
          // Nobody listened, so nobody has it: the only case in which it may be
          // published again. Several may listen (two connectors on one machine, a
          // hub that hangs): the claim of the hub decides which one runs it.
          if ((await publish(message)) || settled) return;
          deliveredAt = null;
          if (args.abortSignal?.aborted) return finish(cancelled);
          if (Date.now() >= deadline) {
            return finish({
              ok: false,
              error: {
                code: 'ENV_OFFLINE',
                message: `No hub took the ${args.kind} request within ${args.deliveryWaitMs}ms, so it was not run`,
              },
            });
          }
          clearTimeout(timer);
          timer = setTimeout(() => dispatch().catch(transportError), WAIT_STEP_MS);
        };
        return dispatch();
      }).catch(transportError);
    });
    return result;
  } catch (err: unknown) {
    const m = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: 'desktop_failed', message: m } };
  } finally {
    if (abortListener && args.abortSignal) {
      args.abortSignal.removeEventListener('abort', abortListener);
    }
    // These are dedicated connections. Never queue an unsubscribe or quit
    // behind a stalled Redis operation after the relay has already settled.
    sub?.disconnect?.();
    void cancelling.then(() => pub?.disconnect?.());
  }
}

module.exports = { requestDesktop, requestDesktopRaw, normalizeComputerReply };
module.exports.requestDesktop = requestDesktop;
module.exports.requestDesktopRaw = requestDesktopRaw;
module.exports.normalizeComputerReply = normalizeComputerReply;
