/**
 * Shared helpers for compact model-facing API responses (Step 3).
 *
 * Fixed graph and automation steps (`isModelCaller(context) === false`) always
 * receive the full un-compacted response unless they explicitly pass
 * `full: false`. Model callers (`isModelCaller(context) === true`) receive
 * compact summaries by default and can pass `full: true` for the complete
 * record.
 *
 * @module lib/tools/native/_compact-api
 */

import type { NativeToolContext } from '../native-registry';
import { isModelCaller } from '../caller-trust';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/**
 * Decide whether the caller should receive the full payload (`true`) or the
 * compact summary (`false`).
 */
export function wantFullResponse(
  args: { full?: unknown } | null | undefined,
  context: NativeToolContext | null | undefined,
): boolean {
  if (typeof args?.full === 'boolean') return args.full;
  return !isModelCaller(context);
}

/**
 * Collapse whitespace and cap a text field to `maxChars`. Returns `undefined`
 * for empty or non-string values so callers can omit empty keys from JSON.
 */
export function shortText(val: unknown, maxChars: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const normalized = val.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Summarize an error value (string or `{ message, code, ... }`) without losing
 * its core signal.
 */
export function shortError(val: unknown, maxChars = 300): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') return shortText(val, maxChars);
  if (typeof val === 'object') {
    const obj = val as AnyObject;
    const out: AnyObject = {};
    if (obj.code !== undefined) out.code = obj.code;
    if (typeof obj.message === 'string') out.message = shortText(obj.message, maxChars);
    if (typeof obj.error === 'string' && !out.message) out.error = shortText(obj.error, maxChars);
    if (Object.keys(out).length > 0) return out;
    try {
      const s = JSON.stringify(val);
      return s.length <= maxChars ? val : `${s.slice(0, maxChars - 1)}…`;
    } catch {
      return String(val).slice(0, maxChars);
    }
  }
  return val;
}

/**
 * Keep a value as-is when its JSON representation fits in `maxChars`; otherwise
 * return a truncated preview string so one huge blob cannot blow the budget.
 */
export function previewValue(val: unknown, maxChars: number): { value: unknown; truncated: boolean } {
  if (val === undefined || val === null) return { value: val, truncated: false };
  if (typeof val === 'string') {
    if (val.length <= maxChars) return { value: val, truncated: false };
    return { value: `${val.slice(0, maxChars - 1)}…`, truncated: true };
  }
  try {
    const raw = JSON.stringify(val);
    if (raw.length <= maxChars) return { value: val, truncated: false };
    return { value: `${raw.slice(0, maxChars - 1)}…`, truncated: true };
  } catch {
    return { value: String(val).slice(0, maxChars), truncated: true };
  }
}

/** Shared schema entry for the `full` opt-in parameter. */
export const FULL_PARAM_SCHEMA = {
  type: 'boolean',
  description: 'Return full raw records instead of compact summaries (default false for models, true for fixed graph steps).',
} as const;
