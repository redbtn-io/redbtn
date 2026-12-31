/**
 * Files of a stored conversation message.
 *
 * Run state, tool results and events carry only the reference to a file
 * (`storedAttachments`). The neuron step turns the reference of a picture into
 * pixels (executors/messageAttachments.ts); every file the model does not get
 * is one line of text at its place (`attachmentLine`), so a message that is
 * only a file is never an empty message.
 */

/** Reference to a file: the persisted shape and the one triggers deliver (every field optional). */
export interface AttachmentRef {
  attachmentId?: string;
  kind?: 'image' | 'video' | 'audio' | 'document' | 'file';
  mimeType?: string;
  url?: string;
  filename?: string;
  size?: number;
}

export function isImageAttachment(a: AttachmentRef): boolean {
  return a?.kind === 'image' || (a?.mimeType ?? '').startsWith('image/');
}

/**
 * The files of a stored message as references, `undefined` when it has none.
 * Only these fields: a stored entry may also hold a signed url or inline data,
 * and neither belongs in run state.
 */
export function storedAttachments(message: { attachments?: unknown }): AttachmentRef[] | undefined {
  if (!Array.isArray(message?.attachments)) return undefined;
  const refs = message.attachments
    .filter((a) => a && typeof a === 'object')
    .map(({ attachmentId, kind, mimeType, filename, size }: AttachmentRef) => ({ attachmentId, kind, mimeType, filename, size }));
  return refs.length ? refs : undefined;
}

/**
 * The line that stands for a file the model does not get. A picture says that it
 * is missing; of any other file the message may already hold the text.
 * `openWith`: the agent's tool that opens this picture.
 */
export function attachmentLine(a: AttachmentRef, openWith?: string): string {
  const image = isImageAttachment(a);
  const name = String(a.filename ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const parts = [`Attached ${image ? 'image' : a.kind || 'file'}${name ? ` "${name}"` : ''}`];
  if (a.attachmentId) parts.push(`attachmentId ${a.attachmentId}`);
  if (image) parts.push(`not shown here${openWith && a.attachmentId ? `; ${openWith} opens it` : ''}`);
  return `[${parts.join(', ')}]`;
}

/** A message's text with one line for each of `files`. */
export function withAttachmentLines(text: string, files: AttachmentRef[] = [], line: (a: AttachmentRef) => string = (a) => attachmentLine(a)): string {
  if (!files.length) return text;
  return [...(text.trim() ? [text] : []), ...files.map(line)].join('\n');
}

/** Which file a picture in a message's content shows, and the line that can stand for it. */
export interface ShownFile { file: AttachmentRef; line: string }
const shownFiles = new WeakMap<object, ShownFile>();

/**
 * Remember which stored file a picture sent to a model is. Kept beside the
 * content part, never in it: a provider refuses fields it does not know.
 * A file without an id cannot be loaded again, so it is not remembered.
 */
export function rememberShownFile(part: object, file: AttachmentRef, line: string): void {
  if (!file.attachmentId) return;
  const { attachmentId, kind, mimeType, filename, size } = file;
  shownFiles.set(part, { file: { attachmentId, kind, mimeType, filename, size }, line });
}

export function shownFile(part: unknown): ShownFile | undefined {
  return part && typeof part === 'object' ? shownFiles.get(part) : undefined;
}
