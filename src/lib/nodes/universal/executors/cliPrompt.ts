import { promptsFor } from '../../../config/prompts';
import { messageRole, messageTimeSettings, scalarTime, timesFor } from '../../../conversation/message-times';
import { getNestedProperty, renderTemplate } from '../templateRenderer';
import type { NeuronStepConfig } from '../types';
import { attachmentsAsText } from './messageAttachments';

/** Text CLIs take a single prompt. Keep each adapter's original part separator. */
export function cliPrompt(config: NeuronStepConfig, state: any, separator = '\n', raw = config.userPrompt): string {
  const match = typeof raw === 'string' && raw.match(/^\{\{state\.([\w.]+)\}\}$/);
  const messages = match ? attachmentsAsText(getNestedProperty(state, match[1]), config, state) : undefined;
  const times = timesFor(config, state);
  if (!Array.isArray(messages)) {
    const text = renderTemplate(raw, state);
    return times ? times('user', text, scalarTime(text, state)) : text;
  }
  return messages.map((message: any) => {
    const role = times ? messageRole(message ?? {}) || 'user'
      : message?.role || (separator && message?._getType?.()) || 'user';
    const content = message?.content;
    const text = Array.isArray(content)
      ? content.map((p: any) => typeof p === 'string' ? p : p?.type === 'text' ? p.text ?? '' : '').filter(Boolean).join(separator)
      : String(content ?? '');
    const rendered = times ? times(role, text, message?.sentAtMs ?? message?.timestamp) : text;
    return `${role}: ${rendered}`;
  }).join('\n\n');
}

export function cliSystem(parts: string[], config: NeuronStepConfig, state: any): string {
  if (messageTimeSettings(config, state)) parts.push(promptsFor(state, config).memory.messageTimeInstruction);
  return parts.join('\n\n');
}
