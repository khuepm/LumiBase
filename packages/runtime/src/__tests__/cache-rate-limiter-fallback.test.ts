import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CacheProvider } from '../interfaces/cache';
import {
  CacheBackedRateLimiter,
  rateLimiterFallbackStatus,
  resetRateLimiterFallbackStatus,
} from '../adapters/cache-rate-limiter';
import { MemoryCacheProvider } from '../memory-cache';

/**
 * The per-isolate memory fallback (F4) is visible: every `consume` it answers
 * is counted, so ops can see that limits are not shared across isolates.
 */
describe('CacheBackedRateLimiter fallback status', () => {
  afterEach(() => {
    resetRateLimiterFallbackStatus();
    vi.restoreAllMocks();
  });

  it('counts nothing while the shared counter works', async () => {
    resetRateLimiterFallbackStatus();
    const limiter = new CacheBackedRateLimiter(new MemoryCacheProvider());
    expect(await limiter.consume('k', 5, 60)).not.toHaveProperty('perInstance');
    expect(rateLimiterFallbackStatus()).toEqual({ memoryFallbackCount: 0, lastMemoryFallbackAt: null });
  });

  it('counts each check answered by the memory fallback when increment throws', async () => {
    resetRateLimiterFallbackStatus();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = { increment: async () => { throw new Error('no counter binding'); } } as unknown as CacheProvider;
    const limiter = new CacheBackedRateLimiter(broken);
    const first = await limiter.consume('k', 1, 60);
    const second = await limiter.consume('k', 1, 60);
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    // Allowed or not, the caller can tell that the count is not shared.
    expect([first.perInstance, second.perInstance]).toEqual([true, true]);
    const status = rateLimiterFallbackStatus();
    expect(status.memoryFallbackCount).toBe(2);
    expect(status.lastMemoryFallbackAt).toEqual(expect.any(Number));
  });
});
