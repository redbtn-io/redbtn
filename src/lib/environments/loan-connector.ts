import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoanTarget } from '../permissions/environment-loans';

// Propagate the verified connector through the existing exec and file tools.
// In particular a reconfigured row must never trigger SSH secret resolution.
export const loanConnector = new AsyncLocalStorage<{ target: LoanTarget; loanId: string; signal: AbortSignal }>();

export function verifyLoanConnector(row: Record<string, unknown>, userId: string) {
  const binding = loanConnector.getStore();
  if (!binding) return;
  binding.signal.throwIfAborted();
  const { target } = binding;
  if (userId !== target.userId || row.userId !== userId || row.environmentId !== target.environmentId ||
      row.kind !== target.kind || row.installId !== target.installId || row.archivedAt || row.mergedInto) {
    throw new Error('The lent connector has changed. Start a new run to use it.');
  }
}
