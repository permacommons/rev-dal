import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Identifies the builder call a statement belongs to, so log lines from one
 * call can be grouped even when concurrent calls interleave.
 * @internal
 */
export interface QueryCallContext {
  /** Short ID, unique enough to correlate lines within one process. */
  readonly id: string;
  /** Model and method, e.g. `notifications.chronologicalFeed`. */
  readonly label: string;
}

const storage = new AsyncLocalStorage<QueryCallContext>();
let lastId = 0;

/**
 * Return the call the current statement belongs to, if any.
 * @internal
 */
export function currentQueryCall(): QueryCallContext | undefined {
  return storage.getStore();
}

/**
 * Run `execute` as one labeled call. Every statement sent while it runs,
 * including batch relation loads and internal checks, carries the call's ID
 * and label. A call made while another is running belongs to the outer call.
 * @internal
 */
export function withQueryCall<T>(label: string, execute: () => T): T {
  if (storage.getStore()) return execute();
  lastId = lastId >= Number.MAX_SAFE_INTEGER ? 1 : lastId + 1;
  return storage.run({ id: `#${lastId.toString(36)}`, label }, execute);
}

/**
 * Prefix for log lines of statements sent within a labeled call.
 * @internal
 */
export function queryCallPrefix(): string {
  const call = storage.getStore();
  return call ? `[${call.label} ${call.id}] ` : '';
}
