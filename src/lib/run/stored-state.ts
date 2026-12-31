import { isPlainObject } from '../nodes/universal/scopePruning';

/** Copy graph values for publishing or replay without changing the live step's input. */
export function forStoredRun<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=_-]+/gi, '[image omitted on resume]') as T;
  }
  if (Array.isArray(value)) return value.map(forStoredRun) as T;
  if (!isPlainObject(value)) return value;
  const image = value.kind === 'image' || value.type === 'image';
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== '_secrets' && !(image && (key === 'data' || key === 'base64')))
    .map(([key, child]) => [key, forStoredRun(child)])) as T;
}
