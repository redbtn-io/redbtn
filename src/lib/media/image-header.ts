/**
 * What an image file says about itself, read without decoding it: a file of a
 * few kilobytes can unpack to gigabytes, so this comes first.
 */
import { inflateSync } from 'node:zlib';
import type { ImageMime } from './image-prep';

export interface ImageSize {
  width: number;
  height: number;
}

/** Width and height from the header, or null when there is none to read. */
export function imageSize(buf: Buffer, mime: ImageMime): ImageSize | null {
  if (mime === 'image/png') {
    if (buf.length < 33 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (mime === 'image/gif') {
    return buf.length < 13 ? null : { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  return mime === 'image/webp' ? webpSize(buf) : jpegSize(buf);
}

function webpSize(buf: Buffer): ImageSize | null {
  if (buf.length < 30) return null;
  const kind = buf.toString('latin1', 12, 16);
  if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  if (kind !== 'VP8L') return null;
  const bits = buf.readUInt32LE(21);
  return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
}

/** The frame header (SOFn). A thumbnail has its own, inside a segment that is skipped as a whole. */
function jpegSize(buf: Buffer): ImageSize | null {
  let at = 2;
  while (at + 9 <= buf.length) {
    const marker = buf[at + 1];
    if (buf[at] !== 0xff || marker === 0xff || marker === 0) at += 1;
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2; // no length
    else if (marker === 0xd9 || marker === 0xda) return null; // the picture data begins
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(at + 5), width: buf.readUInt16BE(at + 7) };
    } else at += 2 + buf.readUInt16BE(at + 2);
  }
  return null;
}

/**
 * pngjs goes by the last header in the file, and unpacks an interlaced file
 * without any limit. Throws when either would get past the size read above.
 */
export function checkPng(buf: Buffer, { width, height }: ImageSize): void {
  const data: Buffer[] = [];
  for (let at = 33; at + 12 <= buf.length; at += 12 + buf.readUInt32BE(at)) {
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IEND') break;
    if (type === 'IHDR') throw new Error('a second header');
    if (type === 'IDAT') data.push(buf.subarray(at + 8, at + 8 + buf.readUInt32BE(at)));
  }
  const interlaced = buf[28] === 1;
  // At most 8 bytes a pixel, and about two rows for each of the picture's with up to two bytes on top.
  if (interlaced) inflateSync(Buffer.concat(data), { maxOutputLength: width * height * 8 + height * 4 + 64 });
}

/**
 * Does a GIF or WebP stop before its end? A provider answers such a file with
 * an error for the whole request.
 */
export function isCutOff(buf: Buffer, mime: 'image/gif' | 'image/webp'): boolean {
  if (mime === 'image/webp') return buf.length < 8 + buf.readUInt32LE(4);

  const colours = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let at = 13 + colours(buf[10]);
  let frames = 0;
  while (at < buf.length) {
    if (buf[at] === 0x21) at += 2; // an extension
    else if (buf[at] === 0x2c) {
      at += 11 + colours(buf[at + 9]);
      frames++;
    } else break; // the end mark, or something decoders skip as well
    // Blocks of data, each with its length in front, up to an empty one.
    let length: number;
    do {
      if (at >= buf.length) return true;
      length = buf[at];
      at += 1 + length;
    } while (length);
  }
  return frames === 0;
}
