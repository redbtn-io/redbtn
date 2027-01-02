/** Only model requests get a display string. State and resume records carry the instant. */
export interface MessageTimes {
  enabled?: boolean;
  roles?: ('user' | 'assistant')[];
  format?: '12h' | '24h';
  defaultTimeZone?: string;
}

export function accountTimeZone(person: Record<string, any> | null): string | undefined {
  return [person?.settings?.timeZone, person?.settings?.timezone, person?.timeZone, person?.timezone]
    .find(zone => typeof zone === 'string' && zone.trim());
}

/** Never parse a local date in the worker's time zone. */
export function storedTime(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+$/.test(text)) value = Number(text);
    else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.test(text)) value = Date.parse(text);
    else return;
  }
  const ms = value instanceof Date ? value.getTime() : value;
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? ms : undefined;
}

export function sentTime(value: unknown): { sentAtMs?: number } {
  const sentAtMs = storedTime(value);
  return sentAtMs === undefined ? {} : { sentAtMs };
}

function formatter(zones: unknown[], h24: boolean): Intl.DateTimeFormat {
  for (const zone of zones) {
    if (typeof zone !== 'string' || !zone.trim()) continue;
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: zone.trim(), weekday: 'short', month: 'short', day: 'numeric',
        hour: h24 ? '2-digit' : 'numeric', minute: '2-digit', hourCycle: h24 ? 'h23' : 'h12',
      });
    } catch { /* Try the configured fallback, then UTC. */ }
  }
  throw new Error('UTC is unavailable');
}

type Fields = Record<string, any>;

type Step = { messageTimes?: MessageTimes | string };

export function messageTimeSettings(config: Step, state: Fields): MessageTimes | undefined {
  const step = config.messageTimes;
  const key = typeof step === 'string' && step.match(/^\{\{parameters\.(\w+)\}\}$/)?.[1];
  let override = key ? state.parameters?.[key] : step;
  // A JSON field can arrive as its text.
  if (typeof override === 'string') {
    try { override = JSON.parse(override); } catch { override = undefined; }
  }
  const settings: MessageTimes = { ...state.graphConfig?.messageTimes, ...override };
  const roles = settings.roles ?? ['user'];
  if (settings.enabled !== true || !Array.isArray(roles) || !roles.some(r => r === 'user' || r === 'assistant')) return;
  return { ...settings, roles };
}

export function timesFor(config: Step, state: Fields) {
  const settings = messageTimeSettings(config, state);
  if (!settings?.roles) return;
  const roles = settings.roles;
  const date = formatter([state.data?.timeZone, settings.defaultTimeZone, 'UTC'], settings.format === '24h');
  return (role: string, content: any, value: unknown) => {
    if ((role !== 'user' && role !== 'assistant') || !roles.includes(role)) return content;
    const ms = storedTime(value);
    if (ms === undefined) return content;
    const p = Object.fromEntries(date.formatToParts(ms).map(part => [part.type, part.value]));
    const label = `[${p.weekday}, ${p.month} ${p.day}, ${p.hour}:${p.minute}${p.dayPeriod ? ' ' + p.dayPeriod : ''}]`;
    if (typeof content === 'string') return content.startsWith(label) ? content : `${label} ${content}`;
    if (!Array.isArray(content)) return content;
    const first = content[0];
    if (first?.type === 'text' && typeof first.text === 'string' && first.text.startsWith(label)) return content;
    return [{ type: 'text', text: label }, ...content];
  };
}

/** A scalar prompt only represents a sent message if it is the actual input.
 * Never borrow its time for a generated task, summary or retry. */
export function scalarTime(prompt: string, state: Fields): number | undefined {
  const data = state.data;
  const last = Array.isArray(data?.messages) ? data.messages.at(-1) : undefined;
  if (last?.role === 'user' && last.content === prompt) {
    const time = storedTime(last.sentAtMs ?? last.timestamp);
    if (time !== undefined) return time;
  }
  if (prompt === data?.input?.message || prompt === data?.query?.message) return storedTime(data?.input?.messageTimestamp);
  return undefined;
}

export function messageRole(message: Fields): string {
  const type = message.role ?? message.type ?? message._getType?.();
  return type === 'human' ? 'user' : type === 'ai' ? 'assistant' : type;
}

/** Drop transport metadata before normalization joins adjacent turns. */
export function modelMessage(message: Fields, times: ReturnType<typeof timesFor>): Fields {
  if (!times && message.sentAtMs === undefined) return message;
  const { sentAtMs, ...copy } = message;
  if (!times) return copy;
  const role = messageRole(message);
  const content = times(role, message.content, sentAtMs ?? message.timestamp);
  // LangChain keeps a second copy of the original content in lc_kwargs.
  // Use its public fields so the provider has just one version of the text.
  if (message.lc_kwargs) {
    const { name, id, additional_kwargs } = message;
    return { role, content, name, id, additional_kwargs };
  }
  delete copy.timestamp;
  return { ...copy, role, content };
}
