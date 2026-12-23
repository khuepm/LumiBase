import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { WriteRateLimiter, consumeWriteBudget } from '../load-guard-service';

/**
 * The agent write budget (`maxWritesPerMinute`) on the runtime's atomic
 * counter (security hardening, agent budgets). The in-memory limiter it
 * replaces on the harness path counted per isolate / per process.
 */
describe('agent write budget', () => {
  it('the in-memory limiter admits the limit once PER ISOLATE (the defect)', () => {
    const isolates = [new WriteRateLimiter(), new WriteRateLimiter(), new WriteRateLimiter()];
    let admitted = 0;
    for (let i = 0; i < 30; i++) if (isolates[i % 3]!.tryConsume('s:intent', 5).allowed) admitted += 1;
    expect(admitted).toBe(15);
  });

  it('the shared counter admits the limit once across isolates', async () => {
    const cache = new MemoryCacheProvider();
    const now = 1_700_000_000_000;
    let admitted = 0;
    for (let i = 0; i < 30; i++) if ((await consumeWriteBudget(cache, 's', 'intent', 5, now)).allowed) admitted += 1;
    expect(admitted).toBe(5);
    // Next minute: admitted again.
    expect((await consumeWriteBudget(cache, 's', 'intent', 5, now + 60_000)).allowed).toBe(true);
  });

  it('holds under a concurrent burst', async () => {
    const cache = new MemoryCacheProvider();
    const now = 1_700_000_000_000;
    const results = await Promise.all(Array.from({ length: 50 }, () => consumeWriteBudget(cache, 's', 'intent', 7, now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(7);
  });

  it('isolates sites and scopes', async () => {
    const cache = new MemoryCacheProvider();
    const now = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) await consumeWriteBudget(cache, 'a', 'intent', 2, now);
    expect((await consumeWriteBudget(cache, 'b', 'intent', 2, now)).allowed).toBe(true);
    expect((await consumeWriteBudget(cache, 'a', 'other', 2, now)).allowed).toBe(true);
  });

  it('fails closed without a working counter', async () => {
    expect((await consumeWriteBudget(undefined, 's', 'i', 5)).allowed).toBe(false);
    const broken = { increment: async () => { throw new Error('down'); } } as unknown as CacheProvider;
    expect((await consumeWriteBudget(broken, 's', 'i', 5)).allowed).toBe(false);
    const garbage = { increment: async () => Number.NaN } as unknown as CacheProvider;
    expect((await consumeWriteBudget(garbage, 's', 'i', 5)).allowed).toBe(false);
  });
});
