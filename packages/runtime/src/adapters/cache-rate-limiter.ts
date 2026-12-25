import type { CacheProvider } from '../interfaces/cache';
import type { RateLimiterProvider, RateLimitConsumeResult } from '../interfaces/rate-limiter';
import { MemoryRateLimiter } from '../memory-rate-limiter';

let warnedMemoryFallback = false;
let memoryFallbackCount = 0;
let memoryFallbackLastAt: number | null = null;

/**
 * Read-only view of the per-isolate fallback, for ops surfaces (the CMS
 * exposes it as `lumibase_rate_limiter_memory_fallback_total`). While the
 * fallback is in use, rate-limit budgets are per isolate / per process, not
 * shared, so a limit is close to no limit across many isolates.
 */
export interface RateLimiterFallbackStatus {
  /** `consume` calls answered by the memory fallback in this isolate. */
  memoryFallbackCount: number;
  /** Epoch ms of the most recent fallback, `null` if never. */
  lastMemoryFallbackAt: number | null;
}

export function rateLimiterFallbackStatus(): RateLimiterFallbackStatus {
  return { memoryFallbackCount, lastMemoryFallbackAt: memoryFallbackLastAt };
}

/** Test hook: forget the fallback history of this isolate. */
export function resetRateLimiterFallbackStatus(): void {
  memoryFallbackCount = 0;
  memoryFallbackLastAt = null;
}

/**
 * Rate limiter backed by {@link CacheProvider.increment}. Falls back to an
 * in-memory limiter (warn once) when increment is unavailable — typical on
 * Cloudflare when the PageviewCounter DO binding is absent.
 */
export class CacheBackedRateLimiter implements RateLimiterProvider {
  private readonly memoryFallback: MemoryRateLimiter;

  constructor(
    private readonly cache: CacheProvider,
    memoryFallback?: MemoryRateLimiter,
  ) {
    this.memoryFallback = memoryFallback ?? new MemoryRateLimiter();
  }

  async consume(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitConsumeResult> {
    const window = Math.max(1, windowSeconds);
    try {
      const count = await this.cache.increment(key, 1, { ttl: window });
      const resetAt = Math.ceil(Date.now() / 1000) + window;
      const allowed = count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        resetAt,
      };
    } catch {
      memoryFallbackCount += 1;
      memoryFallbackLastAt = Date.now();
      if (!warnedMemoryFallback) {
        warnedMemoryFallback = true;
        console.warn(
          '[rate-limiter] Cache increment unavailable — using per-isolate in-memory fallback. ' +
            'Multi-instance budgets are not shared until Redis or a CF counter binding is wired.',
        );
      }
      return { ...(await this.memoryFallback.consume(key, limit, window)), perInstance: true };
    }
  }
}
