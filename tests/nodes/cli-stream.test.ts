import { Readable } from 'stream';
import { describe, it, expect } from 'vitest';
import {
  createLineReader,
  createPublishQueue,
  shortenJsonLine,
} from '../../src/lib/nodes/universal/executors/cli-stream';

const MIB = 1024 * 1024;

function read(chunks: string[], max?: number) {
  const lines: Array<{ line: string; shortened: boolean }> = [];
  const reader = createLineReader((line, shortened) => lines.push({ line, shortened }), max);
  for (const chunk of chunks) reader.push(chunk);
  reader.end();
  return lines;
}

const slices = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

describe('createLineReader', () => {
  it('splits lines across chunks and gives the last one without a newline', () => {
    expect(read(['a\nb', 'c\n', '\nd']).map((l) => l.line)).toEqual(['a', 'bc', 'd']);
  });

  it('shortens an oversized line to valid JSON and keeps what follows its long strings', () => {
    const line = JSON.stringify({
      type: 'item.completed',
      item: { output: `START${'x'.repeat(12 * MIB)}END`, type: 'command_execution', command: 'ls' },
    });
    const [first, second] = read(slices(`${line}\n{"n":1}\n`, 65_537));
    expect(first.shortened).toBe(true);
    expect(first.line.length).toBeLessThan(2 * MIB);
    const parsed = JSON.parse(first.line);
    expect(parsed.item.type).toBe('command_execution');
    expect(parsed.item.command).toBe('ls');
    expect(parsed.item.output.startsWith('START')).toBe(true);
    expect(parsed.item.output.endsWith('END')).toBe(true);
    expect(parsed.item.output).toContain('characters shortened');
    expect(second).toEqual({ line: '{"n":1}', shortened: false });
  });

  it('never cuts an escape sequence, wherever the chunks fall', () => {
    const line = JSON.stringify({ text: '"\\\n\u0001é'.repeat(400_000), type: 'done' });
    for (const size of [7, 4093]) {
      const [out] = read(slices(line, size), 1000);
      expect(JSON.parse(out.line).type).toBe('done');
    }
  });

  it('bounds lines made of very many values or very deep nesting', () => {
    const many = JSON.stringify({
      type: 'item.completed',
      item: {
        changes: Array.from({ length: 300_000 }, (_, i) => ({ path: `/tmp/file-${i}`, kind: 'add' })),
        type: 'file_change',
      },
    });
    const parsed = JSON.parse(shortenJsonLine(many));
    expect(parsed.item.type).toBe('file_change');
    expect(parsed.item.changes[0].path).toBe('/tmp/file-0');
    expect(shortenJsonLine(many).length).toBeLessThan(5 * MIB);

    const deep = `{"a":${'['.repeat(100_000)}1${']'.repeat(100_000)},"type":"ok"}`;
    expect(JSON.parse(shortenJsonLine(deep)).type).toBe('ok');
    expect(shortenJsonLine(deep).length).toBeLessThan(200);
  });

  it('keeps only the beginning of an oversized line that is not JSON', () => {
    const [out] = read(['banner '.repeat(10_000)], 100);
    expect(out.line.length).toBeLessThanOrEqual(256);
  });
});

describe('createPublishQueue', () => {
  it('pauses the source while text waits, and resumes it', async () => {
    const source = new Readable({ read() {} });
    source.on('data', () => undefined);
    const queue = createPublishQueue(source, () => undefined, 1000);
    const seen: number[] = [];
    queue.push(5000, () => seen.push(1));
    expect(source.isPaused()).toBe(true);
    queue.push(1, () => { throw new Error('publish failed'); });
    await queue.done();
    expect(seen).toEqual([1]);
    expect(source.isPaused()).toBe(false);
    queue.release();
    queue.push(5000, () => undefined);
    expect(source.isPaused()).toBe(false);
  });
});
