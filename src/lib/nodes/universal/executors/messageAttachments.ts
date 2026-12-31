/**
 * The files of a conversation's messages, as the model gets them.
 *
 * Messages in run state name their files (`attachments`, references only).
 * Right before a model call `placeAttachments` puts each picture into the
 * message it came with, and one line of text in the place of every other file.
 * It returns new messages: pixels never enter run state.
 *
 * # Which pictures go along, and the prompt cache
 *
 * Providers cache a request by its beginning, so a picture that turns into a
 * line makes everything after it be read anew. With a plain "the last N
 * pictures" that would happen on every new picture once a chat has N of them.
 * Here pictures only go when a limit is passed, and then the oldest go until
 * half of it is left: the beginning stays the same for the next N/2 pictures.
 * The choice is replayed from the messages alone (`recentPictures`), so the
 * next turn comes to the same one without anything being stored. Only pictures
 * that a provider refused are remembered (earlierPictures.ts).
 */
import { createHash } from 'node:crypto';
import { attachmentLine, isImageAttachment, rememberShownFile, withAttachmentLines, type AttachmentRef } from '../../../conversation/attachments';
import { isToolRefShape, toolRefKey } from '../../../tools/tool-resolver';
import type { NeuronStepConfig } from '../types';
import { DEFAULT_MAX_IMAGE_BYTES } from '../../../media/image-prep';
import { MAX_DOWNLOAD_BYTES, hubAttachmentId, resolveImageAttachments } from './attachmentImages';
import type { EarlierPictures } from './earlierPictures';
import { resolveAttachmentSource } from './multimodalMessage';

/** Pictures that go along at most: an album of ten still fits. */
export const DEFAULT_HISTORY_IMAGES = 10;
/** Their total size at most, after scaling down. Base64 adds a third, and a whole request may be capped at 20 MB. */
export const DEFAULT_HISTORY_IMAGE_BYTES = 8_000_000;

export interface PlaceAttachmentsOptions {
  /** Files of the message that started the run, as they came in. */
  current: AttachmentRef[];
  /** Loaded pictures: at first those among `current`, which are always sent. What is loaded later is added. */
  loaded: AttachmentRef[];
  /** Limits for all pictures of the messages; 0 = no picture of an earlier message. */
  maxImages: number;
  maxBytes: number;
  /** Whose access counts when a picture is loaded. Without one, none is. */
  userId?: string | null;
  /** The agent's tool that opens a picture by its attachment id. */
  openWith?: string;
  /** Knows which pictures of earlier messages the model refused, and gets to know the ones that go along now. */
  earlier?: EarlierPictures;
}

const filesOf = (m: any): AttachmentRef[] =>
  Array.isArray(m?.attachments) ? m.attachments.filter((a: unknown) => a && typeof a === 'object') : [];
const fileKey = (a: AttachmentRef): string | undefined => a.attachmentId || hubAttachmentId(a) || a.url;
// A LangChain message instance has no `role`.
export const isUserMessage = (m: any): boolean => m?.role === 'user' || (!m?.role && m?.type === 'human');

/** The step's tool that opens a picture by its attachment id, if it has one. */
export function pictureTool(config: Pick<NeuronStepConfig, 'tools'>): string | undefined {
  const tools: unknown[] = Array.isArray(config.tools) ? config.tools : [];
  return tools.some((ref) => isToolRefShape(ref) && toolRefKey(ref) === 'native:view_image') ? 'view_image' : undefined;
}

/**
 * Can that tool open this file? The formats of lib/media/image-prep; a GIF or
 * WebP only as it is, because it cannot be scaled down. An iPhone's HEIC cannot
 * be decoded at all.
 */
function canOpen(a: AttachmentRef): boolean {
  const named = /^image\/([\w.+-]+)$/i.exec(a.mimeType ?? '') ?? /\.(\w+)\s*$/.exec(a.filename ?? '');
  const format = named?.[1].toLowerCase() ?? '';
  if (/^(gif|webp)$/.test(format)) return (a.size ?? 0) <= DEFAULT_MAX_IMAGE_BYTES;
  return /^(png|jpe?g)$/.test(format) && (a.size ?? 0) <= MAX_DOWNLOAD_BYTES;
}

/**
 * The pictures still within `limit`, given those of each message, oldest
 * message first. The newest message with pictures keeps all of its own unless
 * they alone are over the limit.
 */
export function recentPictures<T>(messages: T[][], limit: number, weight: (picture: T) => number): Set<T> {
  const kept: T[] = [];
  let total = 0;
  const dropOldest = () => { total -= weight(kept.shift() as T); };
  for (const pictures of messages) {
    for (const picture of pictures) {
      kept.push(picture);
      total += weight(picture);
    }
    if (total <= limit) continue;
    while (kept.length > pictures.length && total > limit / 2) dropOldest();
    while (kept.length && total > limit) dropOldest();
  }
  return new Set(kept);
}

/**
 * The run's own files belong to the last user message, unless a message
 * already names them. Also returns under which key each of them is found.
 */
function withCurrent(messages: any[], current: AttachmentRef[]): { placed: any[]; own: Set<string | undefined> } {
  const last = messages.map(isUserMessage).lastIndexOf(true);
  const inLast = filesOf(messages[last]);
  const named = new Set(messages.flatMap(filesOf).map(fileKey));
  const own = new Set<string | undefined>();
  const missing = current.filter((a) => {
    // A trigger may name a file only by its foreign url; the stored message has the same one with an id.
    const stored = a.attachmentId ? undefined : inLast.find((b) => b.filename && b.filename === a.filename);
    own.add(fileKey(stored ?? a));
    return !stored && !named.has(fileKey(a));
  });
  if (!missing.length) return { placed: messages, own };
  if (last === -1) return { placed: [...messages, { role: 'user', content: '', attachments: missing }], own };
  return { placed: messages.map((m, i) => (i === last ? { ...m, attachments: [...inLast, ...missing] } : m)), own };
}

/**
 * Pictures first, then the message's own content, then a line for every file
 * that is not shown. `lost`: pictures `openWith` would not get to see either.
 */
function render(messages: any[], shown: Map<AttachmentRef, unknown>, openWith?: string, lost: Set<AttachmentRef> = new Set()): any[] {
  const line = (a: AttachmentRef) => attachmentLine(a, canOpen(a) && !lost.has(a) ? openWith : undefined);
  return messages.map((m) => {
    if (!Array.isArray(m?.attachments)) return m;
    const { attachments: _attachments, ...message } = m;
    const files = filesOf(m);
    const pictures = files.filter((a) => shown.has(a)).map((a) => shown.get(a));
    const others = files.filter((a) => !shown.has(a));
    if (Array.isArray(message.content)) {
      const lines = others.map((a) => ({ type: 'text', text: line(a) }));
      return { ...message, content: [...pictures, ...message.content, ...lines] };
    }
    const text = withAttachmentLines(String(message.content ?? ''), others, line);
    if (!pictures.length) return { ...message, content: text };
    return { ...message, content: text ? [...pictures, { type: 'text', text }] : pictures };
  });
}

/** For a prompt that is only text (the CLI providers, `multimodal: false`): a line for every file. */
export function attachmentsAsText<T>(messages: T, config: NeuronStepConfig, state: any): T {
  if (!Array.isArray(messages)) return messages;
  return render(withCurrent(messages, resolveAttachmentSource(state)).placed, new Map(), pictureTool(config)) as T;
}

/** Messages as a chat model gets them: pictures within the limits as pixels, every other file as a line. */
export async function placeAttachments(messages: any[], options: PlaceAttachmentsOptions): Promise<any[]> {
  const { placed, own } = withCurrent(messages, options.current);
  const { shown, lost } = await choosePictures(placed.filter(isUserMessage).map(filesOf), own, options);
  return render(placed, shown, options.openWith, lost);
}

/**
 * The pictures of messages that were saved without their pixels, by the same
 * rules and within the same limits as those of the history. `files`: those of
 * each message, oldest message first. The answer has a content part for every
 * picture that goes along.
 */
export async function picturesOf(files: AttachmentRef[][], options: PlaceAttachmentsOptions): Promise<Map<AttachmentRef, unknown>> {
  return (await choosePictures(files, new Set(options.current.map(fileKey)), options)).shown;
}

async function choosePictures(
  files: AttachmentRef[][], own: Set<string | undefined>, options: PlaceAttachmentsOptions,
): Promise<{ shown: Map<AttachmentRef, unknown>; lost: Set<AttachmentRef> }> {
  const perMessage = files.map((list) => list.filter(isImageAttachment)).filter((pictures) => pictures.length);
  const all = perMessage.flat();
  const pixels = new Map(options.loaded.filter((a) => isImageAttachment(a) && a.url).map((a) => [fileKey(a), a]));

  const near = recentPictures(perMessage, options.maxBytes > 0 ? options.maxImages : 0, () => 1);
  // What the model refused, and everything before it: older pictures would only come back in its place.
  const refused = new Set(all.slice(0, all.map((a) => !!options.earlier?.wasRefused(fileKey(a))).lastIndexOf(true) + 1));
  const isOwn = (a: AttachmentRef) => own.has(fileKey(a));
  const goes = (a: AttachmentRef) => isOwn(a) || (near.has(a) && !refused.has(a));
  // By id from the hub, never by a foreign url: such a link may have expired and would fail the model call.
  const tried = new Set([...options.current.map(fileKey), ...pixels.keys()]);
  const wanted = new Set(
    all
      .filter((a) => goes(a) && !tried.has(fileKey(a)))
      .map((a) => hubAttachmentId({ attachmentId: a.attachmentId })),
  );
  wanted.delete(null);
  if (wanted.size && options.userId) {
    const refs = [...wanted].map((id) => ({ attachmentId: id as string, kind: 'image' as const }));
    for (const a of await resolveImageAttachments(refs, { userId: options.userId })) {
      pixels.set(fileKey(a), a);
      options.loaded.push(a);
    }
  }

  // The size is known only now. Replayed from the first picture that is near,
  // which stays the same one until the number limit moves it.
  const loaded = perMessage.map((list) => list.filter((a) => near.has(a) && pixels.has(fileKey(a))));
  const light = recentPictures(loaded, options.maxBytes, (a) => pixels.get(fileKey(a))?.size ?? 0);
  const shown = new Map<AttachmentRef, unknown>();
  for (const a of all) {
    const url = pixels.get(fileKey(a))?.url;
    if (!url || !goes(a) || !(light.has(a) || isOwn(a))) continue;
    const part = { type: 'image_url', image_url: { url } };
    shown.set(a, part);
    rememberShownFile(part, a, attachmentLine(a, canOpen(a) ? options.openWith : undefined));
    if (!isOwn(a)) options.earlier?.add(part, fileKey(a), attachmentLine(a));
  }
  const lost = new Set(all.filter((a) => refused.has(a) || (goes(a) && !pixels.has(fileKey(a)))));
  return { shown, lost };
}

/**
 * Which message of the person this is, the same in every run: its text, or
 * without one the names of its files. A stored message of a group also begins
 * with the sender's name, and one that has just come in does not.
 */
export function messageKey(message: any): string {
  const { name, content } = message ?? {};
  let text = (typeof content === 'string' ? content : JSON.stringify(content ?? '')).trim();
  if (typeof name === 'string' && name && text.startsWith(`${name}:`)) text = text.slice(name.length + 1).trim();
  const words = text || filesOf(message).map((a) => a.filename || fileKey(a)).join('\n');
  return createHash('sha256').update(words).digest('hex').slice(0, 16);
}
