/**
 * Turn hub-stored image attachments into pixels a model can read.
 *
 * Chat attachments reach a run as refs like
 * `{ attachmentId, kind: 'image', url: '/api/v1/attachments/att_...' }`.
 * The url is RELATIVE to the hub and the route needs auth, so handing it to
 * a provider as an `image_url` part gives the model nothing to fetch: every
 * chat screenshot sent to an Op / chat graph was silently dropped.
 *
 * Here each such image is fetched from the hub with the worker's
 * INTERNAL_SERVICE_KEY, on behalf of the run's user (`x-on-behalf-of-user`:
 * the hub applies that user's attachment access check), prepared with the
 * same limits as tool-result images (lib/media/image-prep) and returned as a
 * `data:` url. Absolute http(s) and data: urls pass through unchanged. An
 * image that cannot be loaded is dropped with a warning; it never fails the
 * step.
 */
import { createHash } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { isImageAttachment as isImage, type AttachmentRef } from '../../../conversation/attachments';
import { DEFAULT_MAX_DIMENSION, prepareImageForModel, type PreparedImage } from '../../../media/image-prep';

const HUB_ATTACHMENT_PATH = /^\/api\/v1\/attachments\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/;
/** Refuse bigger downloads before decoding (a 4K PNG screenshot is ~10 MB). */
export const MAX_DOWNLOAD_BYTES = 25_000_000;
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Prepared pictures by the hash of the downloaded bytes. A chat sends the same
 * pictures again on every turn, and scaling a 12-megapixel photo down takes
 * over a second of CPU. Only this step is remembered: the hub is asked, and
 * checks the user's access, every time.
 */
const prepared = new LRUCache<string, PreparedImage>({ maxSize: 64_000_000, sizeCalculation: (img) => img.data.length });

function prepare(buf: Buffer, maxDimension = DEFAULT_MAX_DIMENSION): PreparedImage {
  const key = `${maxDimension}:${createHash('sha256').update(buf).digest('hex')}`;
  let img = prepared.get(key);
  if (!img) prepared.set(key, (img = prepareImageForModel(buf, { maxDimension })));
  return img;
}

/**
 * Pictures that could not be loaded or decoded a few minutes ago, by user and
 * id. Every step of a run would download them again, only to drop them again.
 */
const failed = new LRUCache<string, true>({ max: 10_000, ttl: 5 * 60_000 });

/** For tests. */
export function forgetFailedPictures(): void {
  failed.clear();
}

export interface ResolveImageAttachmentsOptions {
  /** The run's user; the hub only serves attachments this user may read. */
  userId?: string;
  /** Longest side in pixels after scaling down. */
  maxDimension?: number;
  /** Also try what failed a moment ago: somebody asked for exactly this picture. */
  retryFailed?: boolean;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  serviceKey?: string;
}

/** The hub attachment id behind a ref, or null when the url is already fetchable. */
export function hubAttachmentId(a: AttachmentRef): string | null {
  const url = typeof a.url === 'string' ? a.url.trim() : '';
  if (/^(https?:|data:)/i.test(url)) return null;
  const m = url.match(HUB_ATTACHMENT_PATH);
  if (m) return m[1];
  if (!url && typeof a.attachmentId === 'string' && /^[A-Za-z0-9_-]+$/.test(a.attachmentId)) return a.attachmentId;
  return null;
}

export async function resolveImageAttachments(
  attachments: AttachmentRef[],
  opts: ResolveImageAttachmentsOptions = {},
): Promise<AttachmentRef[]> {
  if (!attachments.some((a) => isImage(a) && hubAttachmentId(a))) return attachments;

  const fetchFn = opts.fetchFn ?? fetch;
  const baseUrl = (opts.baseUrl || process.env.WEBAPP_URL || process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const serviceKey = opts.serviceKey ?? process.env.INTERNAL_SERVICE_KEY ?? '';

  const download = async (id: string): Promise<Buffer> => {
    if (!serviceKey) throw new Error('INTERNAL_SERVICE_KEY is not set');
    const headers: Record<string, string> = { 'x-internal-key': serviceKey };
    if (opts.userId) headers['x-on-behalf-of-user'] = String(opts.userId);
    const res = await fetchFn(`${baseUrl}/api/v1/attachments/${encodeURIComponent(id)}`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`hub returned HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error(`${declared} bytes is over the ${MAX_DOWNLOAD_BYTES}-byte limit`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) throw new Error(`${buf.length} bytes is over the ${MAX_DOWNLOAD_BYTES}-byte limit`);
    return buf;
  };

  // All downloads at the same time, and only then the CPU work, so that
  // scaling one picture cannot run another one's download into its timeout.
  const ids = attachments.map((a) => (isImage(a) ? hubAttachmentId(a) : null));
  const memory = (id: string) => `${opts.userId ?? ''}:${id}`;
  const loaded = await Promise.all(ids.map((id) => {
    if (!id) return null;
    if (!opts.retryFailed && failed.has(memory(id))) return new Error('failed a few minutes ago, not tried again yet');
    return download(id).catch((err: Error) => err);
  }));

  const out: AttachmentRef[] = [];
  for (const [i, a] of attachments.entries()) {
    const id = ids[i];
    const got = loaded[i];
    if (!id) {
      out.push(a);
      continue;
    }
    try {
      if (!Buffer.isBuffer(got)) throw got;
      const img = prepare(got, opts.maxDimension);
      failed.delete(memory(id));
      out.push({ ...a, attachmentId: a.attachmentId ?? id, mimeType: img.mimeType, size: img.bytes, url: `data:${img.mimeType};base64,${img.data}` });
      console.log(
        `[NeuronExecutor] image attachment ${id} loaded from the hub (${got.length} bytes -> ${img.bytes}${img.resized ? ', resized' : ''})`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!failed.has(memory(id))) failed.set(memory(id), true);
      console.warn(`[NeuronExecutor] image attachment ${id} dropped: ${msg}`);
    }
    // Let the worker's other runs breathe between two pictures.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return out;
}
