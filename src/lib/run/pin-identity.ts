/** @deprecated Identity is bound to the invocation. Kept for alpha deep imports. */
export function pinRunIdentity<T>(state: T): T {
  return state;
}
