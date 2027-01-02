import mongoose from 'mongoose';
import { MODEL_CONFIG_COLLECTION } from './model-config';
import defaults from './prompts.defaults.json';
import { fillSlots } from '../utils/node-helpers';

export const SHIPPED_PROMPTS = defaults;
export type Prompts = typeof defaults;
export type PromptOverrides = { [K in keyof Prompts]?: Partial<Prompts[K]> };

let current = defaults;
let loadedAt = 0;
let pending: Promise<Prompts> | undefined;

/** Only known fields of the right type. Whitespace in templates is significant. */
export function mergePrompts(base: Prompts, ...layers: (PromptOverrides | undefined)[]): Prompts {
  const result = { ...base };
  for (const section of Object.keys(base) as (keyof Prompts)[]) {
    const fields: Record<string, string | number | boolean> = { ...base[section] };
    for (const layer of layers) {
      const patch = layer?.[section] as Record<string, unknown> | undefined;
      if (!patch) continue;
      for (const key of Object.keys(fields)) {
        const value = patch[key];
        if (typeof value !== typeof fields[key]) continue;
        // The lane clocks also set how often progress is written. A second is the least.
        const least = key === 'retries' ? 0 : key === 'idleMs' || key === 'graceMs' ? 1000 : 1;
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= least) fields[key] = value;
        if (typeof value === 'boolean' || (typeof value === 'string' && value.trim())) fields[key] = value;
      }
    }
    Object.assign(result, { [section]: fields });
  }
  return result;
}

/** Same engineConfig collection and refresh interval as models. Retain last good values on failure. */
export async function loadPrompts(): Promise<Prompts> {
  if (loadedAt && Date.now() - loadedAt < 60_000) return current;
  if (pending) return pending;
  const db = mongoose.connection?.readyState === 1 && mongoose.connection.db;
  if (!db) return current;
  pending = Promise.resolve()
    .then(() => db.collection<PromptOverrides & { _id: string }>(MODEL_CONFIG_COLLECTION)
      .findOne({ _id: 'prompts' }, { maxTimeMS: 2000 }))
    .then(doc => current = mergePrompts(defaults, doc ?? undefined))
    .catch(error => {
      console.warn('[prompts] retaining last settings', error);
      return current;
    })
    .finally(() => { loadedAt = Date.now(); pending = undefined; });
  return pending;
}

export function promptsFor(state?: { graphConfig?: { prompts?: PromptOverrides } }, step?: { prompts?: PromptOverrides }): Prompts {
  if (!state?.graphConfig?.prompts && !step?.prompts) return current;
  return mergePrompts(current, state?.graphConfig?.prompts, step?.prompts);
}

export function checkInText(lane: Prompts['lane']): string {
  return fillSlots(lane.prompt, { minutes: lane.idleMs / 60_000 });
}
