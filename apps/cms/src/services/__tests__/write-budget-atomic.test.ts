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

describe('agent write ceilings (pure)', () => {
  it('a caller can only tighten the ceiling; invalid values mean the ceiling, never unlimited', async () => {
    const { resolveWriteBudget } = await import('../load-guard-service');
    const ceilings = { perScope: 600, perSite: 1_200 };
    for (const value of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '50', null]) {
      expect(resolveWriteBudget({ maxWritesPerMinute: value }, ceilings)).toEqual({ perScope: 600, perSite: 1_200, declared: false });
    }
    expect(resolveWriteBudget(undefined, ceilings).perScope).toBe(600);
    expect(resolveWriteBudget({ maxWritesPerMinute: 10_000_000 }, ceilings).perScope).toBe(600);
    expect(resolveWriteBudget({ maxWritesPerMinute: 60 }, ceilings)).toEqual({ perScope: 60, perSite: 1_200, declared: true });
  });

  it('reads the ceilings from the environment, falling back on invalid values', async () => {
    const { writeBudgetCeilingsFromEnv } = await import('../load-guard-service');
    expect(writeBudgetCeilingsFromEnv(undefined)).toEqual({ perScope: 600, perSite: 1_200 });
    expect(writeBudgetCeilingsFromEnv({ AGENT_MAX_WRITES_PER_MINUTE: '30', AGENT_SITE_MAX_WRITES_PER_MINUTE: '90' })).toEqual({ perScope: 30, perSite: 90 });
    expect(writeBudgetCeilingsFromEnv({ AGENT_MAX_WRITES_PER_MINUTE: '0', AGENT_SITE_MAX_WRITES_PER_MINUTE: 'x' })).toEqual({ perScope: 600, perSite: 1_200 });
  });

  it('a write denied by the site counter does not consume the scope counter', async () => {
    const { consumeWriteBudgets } = await import('../load-guard-service');
    const cache = new MemoryCacheProvider();
    const now = 1_700_000_000_000;
    const checks = [{ scope: 'intent', limit: 10 }, { scope: '*site*', limit: 2 }];
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await consumeWriteBudgets(cache, 's', checks, now)).allowed);
    expect(results).toEqual([true, true, false, false]);
    // Only the two admitted writes were charged to the intent.
    expect((await consumeWriteBudget(cache, 's', 'intent', 3, now)).allowed).toBe(true);
    expect((await consumeWriteBudget(cache, 's', 'intent', 3, now)).allowed).toBe(false);
  });

  it('counts every fail-closed denial on a metric', async () => {
    const { register } = await import('../../routes/metrics');
    const read = async (reason: string) => {
      const metric = (await register.getMetricsAsJSON()).find((m) => m.name === 'lumibase_agent_write_budget_unavailable_total');
      const values = (metric?.values ?? []) as Array<{ value: number; labels: Record<string, string> }>;
      return values.find((v) => v.labels['reason'] === reason)?.value ?? 0;
    };
    const before = await Promise.all(['no_counter', 'counter_error', 'counter_invalid'].map(read));
    await consumeWriteBudget(undefined, 's', 'i', 5);
    await consumeWriteBudget({ increment: async () => { throw new Error('down'); } } as unknown as CacheProvider, 's', 'i', 5);
    await consumeWriteBudget({ increment: async () => Number.NaN } as unknown as CacheProvider, 's', 'i', 5);
    const after = await Promise.all(['no_counter', 'counter_error', 'counter_invalid'].map(read));
    expect(after.map((v, i) => v - before[i]!)).toEqual([1, 1, 1]);
  });
});
