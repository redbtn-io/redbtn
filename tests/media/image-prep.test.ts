import { afterEach, describe, test, expect, vi } from 'vitest';
import * as zlib from 'node:zlib';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import {
  prepareImageForModel,
  sniffImageMime,
  downscaleRgba,
  ImagePrepError,
} from '../../src/lib/media/image-prep';
import { describeToolResultImages } from '../../src/lib/media/describe-image';

function png(w: number, h: number, rgba: [number, number, number, number] = [10, 200, 30, 255]): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) p.data.set(rgba, i * 4);
  return PNG.sync.write(p);
}

describe('image-prep', () => {
  test('sniffs by magic bytes, not by name', () => {
    expect(sniffImageMime(png(2, 2))).toBe('image/png');
    const j = Buffer.from(jpeg.encode({ data: new Uint8Array(4 * 4 * 4).fill(128), width: 4, height: 4 }, 80).data);
    expect(sniffImageMime(j)).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageMime(Buffer.from('hello world'))).toBeNull();
  });

  test('a small image passes through byte-for-byte', () => {
    const b = png(100, 50);
    const out = prepareImageForModel(b);
    expect(out.resized).toBe(false);
    expect(out.mimeType).toBe('image/png');
    expect(Buffer.from(out.data, 'base64').equals(b)).toBe(true);
    expect([out.width, out.height]).toEqual([100, 50]);
  });

  test('a phone screenshot is downscaled to 1568 on the long side, as JPEG', () => {
    const out = prepareImageForModel(png(1170, 2532));
    expect(out.resized).toBe(true);
    expect(out.mimeType).toBe('image/jpeg');
    expect(out.height).toBe(1568);
    expect(out.width).toBe(Math.round(1170 * (1568 / 2532)));
    expect([out.originalWidth, out.originalHeight]).toEqual([1170, 2532]);
    const decoded = jpeg.decode(Buffer.from(out.data, 'base64'), { useTArray: true });
    expect([decoded.width, decoded.height]).toEqual([out.width, out.height]);
    // colour survives the round trip
    expect(Math.abs(decoded.data[0] - 10)).toBeLessThan(12);
    expect(Math.abs(decoded.data[1] - 200)).toBeLessThan(12);
  });

  test('an over-budget image is re-encoded until it fits', () => {
    // Noise does not compress, so this PNG is ~2.5 MB at a size that needs no resize.
    const p = new PNG({ width: 800, height: 800 });
    let seed = 7;
    for (let i = 0; i < p.data.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      p.data[i] = i % 4 === 3 ? 255 : seed & 0xff;
    }
    const noisy = PNG.sync.write(p);
    expect(noisy.length).toBeGreaterThan(20_000);
    const out = prepareImageForModel(noisy, { maxBytes: 200_000 });
    expect(out.bytes).toBeLessThanOrEqual(200_000);
    expect(out.resized).toBe(true);
  });

  test('transparent pixels are flattened onto white', () => {
    const small = downscaleRgba({ data: new Uint8Array([0, 0, 0, 0]), width: 1, height: 1 }, 1, 1);
    expect(Array.from(small.data)).toEqual([255, 255, 255, 255]);
  });

  test('rejects non-images and oversized gif/webp', () => {
    expect(() => prepareImageForModel(Buffer.from('not an image'))).toThrow(ImagePrepError);
    const bigGif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(3_000_000)]);
    expect(() => prepareImageForModel(bigGif)).toThrow(/convert it to PNG/);
  });
});

/** One chunk of a PNG file. */
function chunk(type: string, data = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function header(w: number, h: number, interlaced = false): Buffer {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(w, 0);
  d.writeUInt32BE(h, 4);
  d.set([8, 6, 0, 0, interlaced ? 1 : 0], 8);
  return chunk('IHDR', d);
}
const pngFile = (...chunks: Buffer[]) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks, chunk('IEND')]);
/** A JPEG up to its frame header: an APP1 segment with a small picture in it, then the real size. */
function jpegFile(w: number, h: number): Buffer {
  const frame = (fw: number, fh: number) => [0xff, 0xc0, 0, 11, 8, fh >> 8, fh & 255, fw >> 8, fw & 255, 1, 1, 0x11, 0];
  const thumb = [0xff, 0xd8, ...frame(160, 120)];
  return Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 2 + thumb.length, ...thumb, ...frame(w, h), 0xff, 0xda, 0, 2, 0xff, 0xd9]);
}

// Whole one-pixel files, as encoders write them.
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const WEBP_LOSSLESS = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
const WEBP_ANIMATED = Buffer.from('UklGRlIAAABXRUJQVlA4WAoAAAASAAAAAAAAAAAAQU5JTQYAAAD/////AABBTk1GJgAAAAAAAAAAAAAAAAAAAGQAAABWUDhMDQAAAC8AAAAQBxAREYiI/gcA', 'base64');
function gifOf(w: number, h: number): Buffer {
  const b = Buffer.from(GIF);
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
}
function webpOf(kind: Buffer, w: number, h: number): Buffer {
  const b = Buffer.from(kind);
  if (kind === WEBP) { b.writeUInt16LE(w, 26); b.writeUInt16LE(h, 28); }
  if (kind === WEBP_LOSSLESS) b.writeUInt32LE((((h - 1) << 14) | (w - 1)) >>> 0, 21);
  if (kind === WEBP_ANIMATED) { b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3); }
  return b;
}
const code = (buf: Buffer): string | undefined => {
  try { prepareImageForModel(buf); return undefined; } catch (err) { return (err as ImagePrepError).code; }
};

describe('the size is read before anything is decoded', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test.each([
    ['PNG', pngFile(header(12_000, 12_000), chunk('IDAT', zlib.deflateSync(Buffer.alloc(100))))],
    ['JPEG', jpegFile(12_000, 9_000)],
    ['GIF', gifOf(12_000, 9_000)],
    ['WebP', webpOf(WEBP, 12_000, 9_000)],
    ['WebP, lossless', webpOf(WEBP_LOSSLESS, 12_000, 9_000)],
    ['WebP, animated', webpOf(WEBP_ANIMATED, 12_000, 9_000)],
  ])('%s over 50 megapixels is refused, not decoded', (_name, file) => {
    const decode = vi.spyOn(PNG.sync, 'read');
    expect(() => prepareImageForModel(file)).toThrow(/megapixel/);
    expect(code(file)).toBe('TOO_LARGE');
    expect(decode).not.toHaveBeenCalled();
  });

  test('the photo of a 50-megapixel phone is not over the limit', () => {
    vi.spyOn(PNG.sync, 'read').mockImplementation(() => { throw new Error('decoded'); });
    expect(() => prepareImageForModel(pngFile(header(8192, 6144)))).toThrow(/: decoded$/);
  });

  test('a PNG cannot hide its size behind a first, small header', () => {
    const file = pngFile(header(4, 4), header(20_000, 20_000), chunk('IDAT', zlib.deflateSync(Buffer.alloc(80))));
    const decode = vi.spyOn(PNG.sync, 'read').mockImplementation(() => { throw new Error('decoded'); });
    expect(() => prepareImageForModel(file)).toThrow(/second header/);
    expect(decode).not.toHaveBeenCalled();
  });

  test('an interlaced PNG that unpacks to more than its header says is refused', () => {
    const file = pngFile(header(10, 10, true), chunk('IDAT', zlib.deflateSync(Buffer.alloc(50_000_000))));
    const decode = vi.spyOn(PNG.sync, 'read').mockImplementation(() => { throw new Error('decoded'); });
    expect(code(file)).toBe('DECODE_FAILED');
    expect(decode).not.toHaveBeenCalled();
  });

  test('an ordinary interlaced PNG still works', () => {
    // 1x1: one pass, one row (filter byte + RGBA).
    const file = pngFile(header(1, 1, true), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 9, 9, 9, 255]))));
    expect(prepareImageForModel(file)).toMatchObject({ width: 1, height: 1, resized: false });
  });
});

describe('GIF and WebP go to the provider as they are, so they are checked', () => {
  const FILES: Array<[string, Buffer]> = [['GIF', GIF], ['WebP', WEBP], ['lossless WebP', WEBP_LOSSLESS], ['animated WebP', WEBP_ANIMATED]];

  test.each(FILES)('a whole %s goes through byte for byte', (_name, file) => {
    expect(prepareImageForModel(file).data).toBe(file.toString('base64'));
  });

  test.each(FILES)('a cut-off %s is refused', (_name, file) => {
    for (const end of [file.length - 2, Math.floor(file.length / 2), 14]) expect(code(file.subarray(0, end))).toBe('DECODE_FAILED');
  });

  test('a GIF without its last byte is whole: decoders take it', () => {
    expect(code(GIF.subarray(0, -1))).toBeUndefined();
  });

  test('a side no provider takes is refused, with the way out', () => {
    expect(code(gifOf(8001, 10))).toBe('TOO_LARGE');
    expect(code(webpOf(WEBP, 10, 8001))).toBe('TOO_LARGE');
    expect(() => prepareImageForModel(gifOf(8001, 10))).toThrow(/convert it to PNG/);
    expect(code(gifOf(8000, 10))).toBeUndefined();
    expect(code(gifOf(0, 10))).toBe('DECODE_FAILED');
  });
});

describe('describeToolResultImages', () => {
  const result = { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'facts' }] };

  test('replace: pixels swapped for the description', async () => {
    const out = await describeToolResultImages(result, 'replace', async () => 'a green card that says PELICAN-42');
    expect(out.content.map((b: { type: string }) => b.type)).toEqual(['text', 'text']);
    expect(out.content[0].text).toContain('PELICAN-42');
  });

  test('append keeps the image; a failing describer becomes an honest note', async () => {
    const out = await describeToolResultImages(result, 'append', async () => { throw new Error('quota'); });
    expect(out.content[0].type).toBe('image');
    expect(out.content[1].text).toMatch(/could not describe it \(quota\)/);
  });

  test('no image: returned unchanged', async () => {
    const plain = { content: [{ type: 'text', text: 'x' }] };
    expect(await describeToolResultImages(plain, 'replace', async () => 'never')).toBe(plain);
  });
});

describe('stripImageDataForRecord', () => {
  test('replaces image base64 with a marker, leaves text alone, does not mutate', async () => {
    const { stripImageDataForRecord } = await import('../../src/lib/media/image-prep');
    const r = { content: [{ type: 'image', data: 'A'.repeat(4000), mimeType: 'image/jpeg' }, { type: 'text', text: 'facts' }] };
    const out = stripImageDataForRecord(r);
    expect(out.content[0]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: '<omitted: 3000 bytes>' });
    expect(out.content[1]).toBe(r.content[1]);
    expect(r.content[0].data).toHaveLength(4000);
    const plain = { content: [{ type: 'text', text: 'x' }] };
    expect(stripImageDataForRecord(plain)).toBe(plain);
  });
});
