import { expect, it } from 'vitest';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { StreamBacklog } from '../../src/lib/run/stream-backlog';

it('delivers over 100 MiB of live text and retains bounded run and segment tails', async () => {
  const publisher = new RunPublisher({ redis: {} as any, runId: 'long', userId: 'u' });
  const output = { content: '', thinking: '' };
  let live = 0, conversation = 0;
  Object.assign(publisher, {
    initialized: true, state: { output }, convMessageId: 'msg', currentSegmentKind: 'content',
    publish: async (event: any) => { live += event.content.length; },
    convPublisher: {
      streamContent: async (_run: string, _message: string, chunk: string) => { conversation += chunk.length; },
      streamThinking: async () => {},
    },
  });
  const block = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 105; i++) await publisher.chunk(block);
  await publisher.chunk('last');
  expect(live).toBe(105 * block.length + 4);
  expect(conversation).toBe(live);
  for (const text of [output.content, (publisher as any).currentSegmentContent]) {
    expect(text.length).toBeLessThanOrEqual(16 * block.length);
    expect(text.endsWith('last')).toBe(true);
  }
  (publisher as any).currentSegmentKind = 'thinking';
  for (let i = 0; i < 20; i++) await publisher.thinkingChunk(block);
  expect(output.thinking.length).toBeLessThanOrEqual(16 * block.length);
});

it('makes the producer wait for slow archive writes', async () => {
  const backlog = new StreamBacklog();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  for (let i = 0; i < 31; i++) await backlog.track(blocked, 'one');
  let finished = false;
  const wait = backlog.track(blocked, 'two').then(() => { finished = true; });
  await Promise.resolve();
  expect(finished).toBe(false);
  release();
  await wait;
  expect(finished).toBe(true);
});
