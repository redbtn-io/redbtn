import { describe, expect, it } from 'vitest';
import { accountTimeZone, modelMessage, storedTime, timesFor } from '../../src/lib/conversation/message-times';
import { cliPrompt, cliSystem } from '../../src/lib/nodes/universal/executors/cliPrompt';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { sanitizeInputMessages } from '../../src/functions/run';
import { readFileSync } from 'node:fs';
import { renderTemplate } from '../../src/lib/nodes/universal/templateRenderer';
import { resolveParameters } from '../../src/lib/models/Node';
import { Graph } from '../../src/lib/models/Graph';

const instant = '2027-01-01T19:20:00.000Z';
const messageTimes = { enabled: true, defaultTimeZone: 'America/New_York' };
const config = { userPrompt: '{{state.data.messages}}', outputField: 'data.out', neuronId: 'n' };
const graphConfig = { messageTimes };

describe('message times', () => {
  it('round trips through graph config and honors account settings, step overrides and explicit UTC fallback', () => {
    expect(new Graph({ config: graphConfig }).toObject().config.messageTimes).toEqual(messageTimes);
    const timeZone = accountTimeZone({ settings: { timeZone: 'Asia/Tokyo' } });
    const state = { graphConfig, data: { timeZone } };
    expect(timesFor({}, state)!('user', 'hi', instant)).toBe('[Sat, Jan 2, 4:20 AM] hi');
    expect(timesFor({ messageTimes: { enabled: false } }, state)).toBeUndefined();
    expect(timesFor({}, { graphConfig, data: { timeZone: 'bad' } })!('user', 'hi', instant)).toBe('[Fri, Jan 1, 2:20 PM] hi');
    expect(timesFor({ messageTimes: { defaultTimeZone: 'bad' } }, { graphConfig })!('user', 'hi', instant)).toBe('[Fri, Jan 1, 7:20 PM] hi');
  });

  it('takes a step setting that arrives as JSON text', () => {
    const step = { messageTimes: '{{parameters.messageTimes}}' };
    const state = (value: unknown) => ({ graphConfig, parameters: { messageTimes: value } });
    expect(timesFor(step, state('{"enabled":false}'))).toBeUndefined();
    expect(timesFor(step, state('{"format":"24h"}'))!('user', 'hi', instant)).toBe('[Fri, Jan 1, 14:20] hi');
    expect(timesFor(step, state('no JSON'))!('user', 'hi', instant)).toBe('[Fri, Jan 1, 2:20 PM] hi');
  });

  it('uses the offset on each side of the DST jump and renders midnight as 00', () => {
    const stamp = timesFor({ messageTimes: { format: '24h', roles: ['assistant'] } }, { graphConfig })!;
    expect(stamp('assistant', 'a', '2027-03-14T05:00:00Z')).toBe('[Sun, Mar 14, 00:00] a');
    expect(stamp('assistant', 'b', '2027-03-14T06:59:00Z')).toBe('[Sun, Mar 14, 01:59] b');
    expect(stamp('assistant', 'c', '2027-03-14T07:00:00Z')).toBe('[Sun, Mar 14, 03:00] c');
    for (const role of ['user', 'tool', 'system']) expect(stamp(role, 'x', instant)).toBe('x');
  });

  it('never interprets a wall clock, a missing time or an invalid date as an instant', () => {
    for (const value of [undefined, null, NaN, '', 0, '0', '2027-01-01T19:20:00', 'yesterday', true, 1e30, new Date(NaN)]) {
      expect(storedTime(value)).toBeUndefined();
    }
  });

  it('is idempotent with strings and parts, even when the time is supplied again', () => {
    const stamp = timesFor({}, { graphConfig });
    for (const content of ['hi', [{ type: 'media', data: 'AA==' }]]) {
      const source = { role: 'user', content, timestamp: instant };
      const once = modelMessage(source, stamp);
      expect(modelMessage({ ...once, timestamp: instant }, stamp)).toEqual(once);
      expect(JSON.stringify(source)).not.toContain('[Fri,');
    }
  });

  it('carries the receipt instant with sanitized input and uses it for CLI text and message arrays', () => {
    const messages = sanitizeInputMessages([{ role: 'user', content: 'hi', timestamp: instant, extra: 'drop' }]);
    expect(messages).toEqual(sanitizeInputMessages([], 'hi', Date.parse(instant)));
    expect(sanitizeInputMessages([], '', instant)).toEqual([{ ...messages[0], content: '' }]);
    const state = { graphConfig, data: { messages, query: { message: 'hi' } } };
    expect(cliPrompt(config, state)).toBe('user: [Fri, Jan 1, 2:20 PM] hi');
    expect(cliPrompt({ ...config, userPrompt: '{{state.data.query.message}}' }, state)).toBe('[Fri, Jan 1, 2:20 PM] hi');
    expect(cliSystem(['sys'], config, state)).toContain('Do not copy');
    expect(cliPrompt(config, { data: state.data })).toBe('user: hi');
    expect(cliSystem(['sys'], config, { data: state.data })).toBe('sys');
    expect(cliPrompt({ ...config, userPrompt: 'Summarize' }, state)).toBe('Summarize');
  });

  it('resolves the exposed node parameter and keeps transport metadata out of embedded transcripts', () => {
    const node = JSON.parse(readFileSync('data/nodes/respond.json', 'utf8'));
    const data = { messages: sanitizeInputMessages([], 'hi', instant) };
    const parameters = resolveParameters(node.parameters, { messageTimes });
    expect(cliPrompt(node.steps[0].config, { parameters, data })).toBe('user: [Fri, Jan 1, 2:20 PM] hi');
    expect(renderTemplate('Conversation {{state.data.messages}}', { data })).toBe('Conversation [{"role":"user","content":"hi"}]');
  });

  it('keeps audio on an incoming message, both scalar and prebuilt', async () => {
    for (const userPrompt of [config.userPrompt, '{{state.data.input.message}}']) {
      const sent: any[] = [];
      const state = {
        graphConfig, userId: 'u', data: {
          input: { message: 'hi', audioData: 'AA==', messageTimestamp: instant },
          messages: [{ role: 'user', content: 'hi', timestamp: instant }],
        },
        neuronRegistry: {
          getConfig: async () => ({ provider: 'google', model: 'gemini-2.5-flash' }),
          getModel: async () => ({}),
          callNeuron: async (_id: string, _user: string, list: unknown[]) => { sent.push(...list); return [{ content: 'Hello' }]; },
        },
      };
      await executeNeuron({ ...config, userPrompt, audioInput: true }, state);
      expect(sent[1].content).toEqual([
        { type: 'text', text: '[Fri, Jan 1, 2:20 PM]' },
        { type: 'media', mimeType: 'audio/wav', data: 'AA==' }, { type: 'text', text: 'hi' },
      ]);
      expect(JSON.stringify(state.data)).not.toContain('[Fri,');
    }
  });
});
