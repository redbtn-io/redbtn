/**
 * The agent whose tool is running, for the log an administered computer keeps
 * (`redbtn admin`). The registry sets it around each tool call, and the desktop
 * relay adds it to the frame as `_by`. The hub writes it down and removes it
 * before the frame reaches the computer. It is a label, not a permission.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveField } from '../permissions/persist-denial';
import type { NativeToolContext } from './native-registry';

const current = new AsyncLocalStorage<string | undefined>();

export function asCallingAgent<T>(context: NativeToolContext, run: () => T): T {
  return current.run(resolveField(context, 'graphName') ?? resolveField(context, 'graphId'), run);
}

export function calledBy(): { _by?: { name: string; via: 'agent' } } {
  const name = current.getStore();
  return name ? { _by: { name: name.slice(0, 100), via: 'agent' } } : {};
}
