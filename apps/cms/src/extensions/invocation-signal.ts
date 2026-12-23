import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The abort signal of the extension call that is running (an MCP tool call).
 *
 * An extension's `ctx` is built once per load and shared by every call, so a
 * per-call deadline cannot be handed to `ctx.fetch` as an argument. The signal
 * travels with the async context instead (AsyncLocalStorage — Node, and
 * `nodejs_compat` on Workers, as in `platform/usage.ts`): when the caller gives
 * up, `ctx.fetch` requests started by that call are aborted, not left running.
 */
const storage = new AsyncLocalStorage<AbortSignal>();

export function runWithInvocationSignal<T>(signal: AbortSignal, work: () => T): T {
  return storage.run(signal, work);
}

export function currentInvocationSignal(): AbortSignal | undefined {
  return storage.getStore();
}

/** `signal` combined with the running call's signal (either aborts the request). */
export function withInvocationSignal(signal: AbortSignal | null | undefined): AbortSignal | undefined {
  const current = currentInvocationSignal();
  if (!current) return signal ?? undefined;
  if (!signal) return current;
  return AbortSignal.any([signal, current]);
}
