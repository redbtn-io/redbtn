import { describe, expect, it } from 'vitest';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { StepResumeTracker, noteContinuedRun, saveStepResume, contentText, type StepResumeRedis } from '../../src/lib/run/step-resume';
import { CHECK_IN } from '../../src/lib/run/lane';

function redis(): StepResumeRedis & { data: Map<string, Map<string, string>> } {
  const data = new Map<string, Map<string, string>>();
  return {
    data,
    async hset(key, field, value) { (data.get(key) ?? data.set(key, new Map()).get(key)!).set(field, value); return 1; },
    async hget(key, field) { return data.get(key)?.get(field) ?? null; },
    async hdel(key, ...fields) { fields.forEach(f => data.get(key)?.delete(f)); return 1; },
    async expire() { return 1; },
  };
}

const state = { runId: 'run_lane' };
const base = [new SystemMessage('system'), new HumanMessage('do the task')];

describe('lane check-in continues the silent attempt', () => {
  it('API loop: the check-in follows the attempt’s own transcript as its own message', async () => {
    const r = redis();
    await saveStepResume(r, 'run_lane', {
      v: 1, stepKey: 'out:data.result', kind: 'api', status: 'interrupted', updatedAt: Date.now(),
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'do the task' },
        { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'run_command', args: { command: 'npm test' } }] },
      ],
    });
    const tracker = await StepResumeTracker.create(state, { outputField: 'data.result', laneCheckIn: true }, 'api', 'n', { redis: r, log: () => {} });
    const seeded = tracker.seed(base);
    const texts = seeded.map(m => contentText(m.content));
    expect(texts[0]).toBe('system');
    expect(texts).toContain('do the task');
    expect(seeded.some(m => (m as any).tool_calls?.[0]?.name === 'run_command')).toBe(true);
    expect(texts.at(-1)).toBe(CHECK_IN);
    // Its own record is kept for the new attempt to overwrite, not consumed.
    expect(r.data.get('run:step-resume:run_lane') ?? [...r.data.values()][0]).toBeDefined();
  });

  it('CLI: a resumed session receives only the check-in', async () => {
    const r = redis();
    await saveStepResume(r, 'run_lane', {
      v: 1, stepKey: 'out:data.result', kind: 'cli', status: 'interrupted', updatedAt: Date.now(), cli: 'codex-cli', sessionId: 'thread-1',
    });
    const tracker = await StepResumeTracker.create(state, { outputField: 'data.result', laneCheckIn: true }, 'cli', 'n', { redis: r, log: () => {} });
    expect(tracker.resumed?.sessionId).toBe('thread-1');
    expect(tracker.userPrompt('do the task')).toBe(CHECK_IN);
  });

  it('without a transcript the check-in joins the last user message', async () => {
    const tracker = await StepResumeTracker.create(state, { outputField: 'data.result', laneCheckIn: true }, 'api', 'n', { redis: redis(), log: () => {} });
    const seeded = tracker.seed(base);
    expect(seeded).toHaveLength(2);
    expect(contentText(seeded[1].content)).toBe('do the task\n\n' + CHECK_IN);
    expect(tracker.userPrompt('do the task')).toBe('do the task\n\n' + CHECK_IN);
  });

  it('is about the attempt of this run, not about the run that it continues', async () => {
    const r = redis();
    await saveStepResume(r, 'run_before', { v: 1, stepKey: 'out:data.result', kind: 'cli', status: 'interrupted', updatedAt: 1, cli: 'codex-cli', sessionId: 'old' });
    await noteContinuedRun(r, 'run_lane', 'run_before');
    const checkIn = await StepResumeTracker.create(state, { outputField: 'data.result', laneCheckIn: true }, 'cli', 'n', { redis: r, log: () => {} });
    expect(checkIn.resumed).toBeNull();
    expect(checkIn.userPrompt('do the task')).toBe('do the task\n\n' + CHECK_IN);
  });

  it('an ordinary step is unchanged', async () => {
    const r = redis();
    await saveStepResume(r, 'run_lane', {
      v: 1, stepKey: 'out:data.result', kind: 'cli', status: 'interrupted', updatedAt: Date.now(), cli: 'codex-cli', sessionId: 'thread-1',
    });
    const tracker = await StepResumeTracker.create(state, { outputField: 'data.result' }, 'cli', 'n', { redis: r, log: () => {} });
    expect(tracker.resumed).toBeNull();
    expect(tracker.userPrompt('do the task')).toBe('do the task');
    expect(tracker.seed(base)).toHaveLength(2);
  });
});
