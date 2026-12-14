/**
 * Windowed "first + every checkpoint" counter for refusal audit rows (#564).
 *
 * Shared by the decision refusal audit (`decision-refusal-audit.ts`) and the
 * chat-agent signature-rejection audit (`modules/chat-agent/routes.ts`): both
 * record refusals that can be triggered by cheap or unauthenticated requests,
 * so one audit row per refusal would let anyone turn requests into writes on
 * the shared database.
 *
 * The counter is atomic (`CacheProvider.increment`: Redis INCRBY, the per-site
 * Durable Object, memory), so exactly one request per key and window sees `1`
 * and writes the row (`'first'`). Later requests write again only at 10, 100,
 * 1000, … (`'checkpoint'`), so rows per key and window are at most
 * `1 + floor(log10(n))`. The first row of a window carries the exact count of
 * the window before (`previousWindowCount`; the key lives 2W + 60 s for that).
 *
 * Failure policy: never drop security evidence. No cache, a window of 0, a
 * counter that throws or answers a non-integer → `'unbounded'` (write the
 * row). Only a confirmed non-checkpoint count is `'suppressed'`.
 */
import type { CacheProvider } from '@lumibase/runtime';

/** 10, 100, 1000, … */
export function isRefusalCheckpoint(n: number): boolean {
  if (!Number.isSafeInteger(n) || n < 10) return false;
  let rest = n;
  while (rest % 10 === 0) rest /= 10;
  return rest === 1;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export interface BoundedRefusalCount {
  dedup: 'first' | 'checkpoint' | 'suppressed' | 'unbounded';
  /** Refusals in this window so far, this one included; `1` when unbounded. */
  count: number;
  /** ISO start of the window; `null` when the refusal was not counted. */
  windowStart: string | null;
  /** Exact count of the previous window, on the first refusal of a window only. */
  previousWindowCount?: number;
}

export interface BoundedRefusalCounterInput {
  cache: CacheProvider | undefined;
  windowSeconds: number;
  /**
   * Counter key for a window number. Must not start with `pv` (the pageview
   * drain takes `LIKE 'pv%'`) and must keep the site id as colon-segment 2
   * (Cloudflare routes the counter to that site's Durable Object).
   */
  key: (window: number) => string;
  now?: () => number;
}

/** Counts one refusal. Never throws. */
export async function countBoundedRefusal(input: BoundedRefusalCounterInput): Promise<BoundedRefusalCount> {
  const unbounded: BoundedRefusalCount = { dedup: 'unbounded', count: 1, windowStart: null };
  const { cache, windowSeconds } = input;
  if (!cache || windowSeconds <= 0) return unbounded;
  try {
    const nowMs = (input.now ?? Date.now)();
    const window = Math.floor(nowMs / (windowSeconds * 1000));
    const ttl = 2 * windowSeconds + 60;
    const n: unknown = await cache.increment(input.key(window), 1, { ttl });
    if (!isCount(n)) return unbounded;
    const windowStart = new Date(window * windowSeconds * 1000).toISOString();
    if (n === 1) {
      const result: BoundedRefusalCount = { dedup: 'first', count: 1, windowStart };
      try {
        const previous: unknown = await cache.increment(input.key(window - 1), 0, { ttl });
        if (isCount(previous)) result.previousWindowCount = previous;
      } catch {
        // The row is still written; only the carry-over is missing.
      }
      return result;
    }
    if (isRefusalCheckpoint(n)) return { dedup: 'checkpoint', count: n, windowStart };
    return { dedup: 'suppressed', count: n, windowStart };
  } catch {
    return unbounded;
  }
}
