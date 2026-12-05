/**
 * Atomic multi-counter reservation shared by the per-site quotas: the AI
 * decision quota (`DecisionQuotaLedger`, #511) and the AI generation quota
 * (`GenerationQuotaLedger`, `generation-quota.ts`).
 *
 * Every counter is taken with the runtime's atomic `CacheProvider.increment`
 * (Redis INCRBY on Docker, the per-site Durable Object on Cloudflare, memory in
 * tests), checked on the post-increment value and rolled back when it is
 * exceeded, so concurrent callers cannot overshoot through a read-then-write
 * race. It never goes through the runtime rate limiter, whose Cloudflare
 * adapter can silently degrade to a per-isolate memory window.
 *
 * Fail closed: a counter that throws, or answers anything but a finite number,
 * refuses the reservation with the caller's `unavailable` error.
 */
import type { CacheProvider } from '@lumibase/runtime';

export interface QuotaCounterSpec {
  key: string;
  /** Amount to add (1 for a request or a slot, the estimate for tokens). */
  by: number;
  /** Refused when the post-increment value is above this. */
  limit: number;
  /** Seconds the key lives; must outlive its window and any late settlement. */
  ttlSeconds: number;
  /** The refusal to throw when the limit is exceeded. */
  exceeded: () => Error;
}

export interface QuotaHold {
  /** Applies best-effort adjustments (release / settle). Never throws. */
  adjust(changes: ReadonlyArray<readonly [string, number]>): Promise<void>;
}

/**
 * Takes every counter in order. On the first exceeded limit, or an unusable
 * counter, the counters already taken are rolled back and the matching error
 * is thrown; nothing stays reserved.
 */
export async function takeQuotaCounters(
  cache: CacheProvider,
  specs: readonly QuotaCounterSpec[],
  unavailable: () => Error,
  label: string,
): Promise<QuotaHold> {
  const ttl = new Map(specs.map((spec) => [spec.key, spec.ttlSeconds]));
  const taken: Array<[string, number]> = [];
  const undo = async () => {
    // Best effort: a failed rollback over-counts (denies sooner), never under-counts.
    await Promise.allSettled(taken.map(([key, by]) => cache.increment(key, -by, { ttl: ttl.get(key) })));
  };

  for (const spec of specs) {
    let value: number;
    try {
      value = await cache.increment(spec.key, spec.by, { ttl: spec.ttlSeconds });
    } catch {
      await undo();
      throw unavailable();
    }
    // `undefined > limit` and `NaN > limit` are false, so a garbage counter
    // would admit the request. Fail closed. The bad key is not rolled back:
    // whether it applied is unknown, and undoing it could under-count.
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      await undo();
      throw unavailable();
    }
    taken.push([spec.key, spec.by]);
    if (value > spec.limit) {
      await undo();
      throw spec.exceeded();
    }
  }

  return {
    adjust: async (changes) => {
      const results = await Promise.allSettled(
        changes
          .filter(([, by]) => by !== 0)
          .map(([key, by]) => cache.increment(key, by, { ttl: ttl.get(key) })),
      );
      if (results.some((result) => result.status === 'rejected')) {
        console.warn(`[${label}] quota settlement failed; counters may over-count until the window resets`);
      }
    },
  };
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export function secondsUntil(now: number, at: number): number {
  return Math.max(1, Math.ceil((at - now) / 1000));
}
