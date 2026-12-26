import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { describe, expect, it, vi } from 'vitest';
import {
  createBudgetedLLMProvider,
  createConfiguredBudgetedLLM,
  GenerationQuotaError,
  GenerationQuotaLedger,
  withGenerationQuota,
  type GenerationBudget,
  type GenerationQuota,
} from '../generation-quota';
import { hasConfiguredLLMProvider, LLMContextLimitError, type LLMProvider } from '../llm-provider';

/**
 * Ledger-level guarantees of the AI generation quota (F3) that the route-level
 * DB integration test does not pin: tenant isolation of the counters, no
 * overshoot under a truly parallel burst, and a call that never left the
 * process being returned in full.
 */
const QUOTA: GenerationQuota = { requestsPerHour: 5, maxConcurrent: 1_000, budgetPerDay: 1_000_000, principalRequestsPerHour: 1_000 };
const NOW = Date.UTC(2026, 11, 4, 10, 30);
const user = (userId: string, siteId = 'site_a') => ({ type: 'user' as const, siteId, userId });

/** A counter that yields between read and write: a non-atomic store would overshoot. */
class YieldingAtomicCounter extends MemoryCacheProvider {
  override async increment(key: string, by = 1, opts?: { ttl?: number }): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    return super.increment(key, by, opts);
  }
}

const ledger = (cache: CacheProvider, siteId: string, quota: GenerationQuota = QUOTA, userId = 'usr_a') =>
  new GenerationQuotaLedger(cache, siteId, user(userId, siteId), quota, () => NOW);

describe('GenerationQuotaLedger', () => {
  it('counters are scoped by site: one site at its limit does not refuse another', async () => {
    const cache = new MemoryCacheProvider();
    for (let i = 0; i < QUOTA.requestsPerHour; i++) await ledger(cache, 'site_a').reserve(10);
    await expect(ledger(cache, 'site_a').reserve(10)).rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    // Same principal id, other tenant: its own counters, fully available.
    await expect(ledger(cache, 'site_b').reserve(10)).resolves.toBeDefined();
    await expect(ledger(cache, 'site_b').precheck()).resolves.toBeUndefined();
  });

  it('a parallel burst never admits more than the limit (atomic reserve, no read-then-write race)', async () => {
    const cache = new YieldingAtomicCounter();
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) => ledger(cache, 'site_burst', QUOTA, `usr_${i % 4}`).reserve(10)),
    );
    const admitted = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(admitted).toHaveLength(QUOTA.requestsPerHour);
    expect(refused.every((r) => r.reason instanceof GenerationQuotaError)).toBe(true);
    // Refusals rolled back what they took: the counters hold exactly the admitted calls.
    const hour = Math.floor(NOW / 3_600_000);
    expect(await cache.increment(`gq:site_burst:req:${hour}`, 0)).toBe(QUOTA.requestsPerHour);
    expect(await cache.increment(`gq:site_burst:tok:${Math.floor(NOW / 86_400_000)}`, 0)).toBe(QUOTA.requestsPerHour * 10);
  });

  it('a parallel burst never exceeds the concurrency limit', async () => {
    const cache = new YieldingAtomicCounter();
    const quota = { ...QUOTA, requestsPerHour: 1_000, maxConcurrent: 3 };
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => ledger(cache, 'site_conc', quota).reserve(1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused.every((r) => (r.reason as GenerationQuotaError).code === 'AI_GENERATION_CONCURRENCY_LIMITED')).toBe(true);
  });
});

describe('withGenerationQuota', () => {
  const budget = (cache: CacheProvider, siteId: string): GenerationBudget => ({
    cache, siteId, principal: user('usr_a', siteId), quota: async () => QUOTA, now: () => NOW,
  });

  it('a call refused before it is sent (context limit) is returned in full: request, slot and tokens', async () => {
    const cache = new MemoryCacheProvider();
    const refused: LLMProvider = { chat: () => Promise.reject(new LLMContextLimitError()) };
    const wrapped = withGenerationQuota(refused, budget(cache, 'site_release'));
    for (let i = 0; i < QUOTA.requestsPerHour + 2; i++) {
      await expect(wrapped.chat([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(LLMContextLimitError);
    }
    const hour = Math.floor(NOW / 3_600_000);
    expect(await cache.increment(`gq:site_release:req:${hour}`, 0)).toBe(0);
    expect(await cache.increment(`gq:site_release:tok:${Math.floor(NOW / 86_400_000)}`, 0)).toBe(0);
  });

  it('a provider failure after send keeps the request and the reserved tokens charged', async () => {
    const cache = new MemoryCacheProvider();
    const failing: LLMProvider = { chat: () => Promise.reject(new Error('upstream 500')) };
    const wrapped = withGenerationQuota(failing, budget(cache, 'site_fail'));
    await expect(wrapped.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('upstream 500');
    const hour = Math.floor(NOW / 3_600_000);
    expect(await cache.increment(`gq:site_fail:req:${hour}`, 0)).toBe(1);
    expect(await cache.increment(`gq:site_fail:tok:${Math.floor(NOW / 86_400_000)}`, 0)).toBeGreaterThan(0);
  });
});

describe('createBudgetedLLMProvider: no real provider escapes the quota', () => {
  // Every provider `createRawLLMProvider` can build. If `hasConfiguredLLMProvider`
  // drifts from that switch, a paid provider would be returned unwrapped.
  const REAL: Array<Record<string, string>> = [
    { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' },
    { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' },
    { LLM_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'k' },
    { LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' },
    { LLM_PROVIDER: 'nvidia', NVIDIA_API_KEY: 'k' },
    { LLM_PROVIDER: 'vertex', VERTEX_ACCESS_TOKEN: 'k', VERTEX_PROJECT_ID: 'p' },
    { LLM_PROVIDER: 'workers-ai', WORKERS_AI_ACCOUNT_ID: 'a', WORKERS_AI_API_TOKEN: 'k' },
  ];
  const noCounter: GenerationBudget = {
    cache: undefined, siteId: 'site_x', principal: null, quota: async () => QUOTA, now: () => NOW,
  };

  it.each(REAL)('$LLM_PROVIDER is wrapped: no counter → refused before any network call', async (env) => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      expect(hasConfiguredLLMProvider(env)).toBe(true);
      await expect(createBudgetedLLMProvider(env, noCounter).chat([{ role: 'user', content: 'hi' }]))
        .rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
      await expect(createConfiguredBudgetedLLM(env, noCounter)!.provider.chat([{ role: 'user', content: 'hi' }]))
        .rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const ECHO: Array<Record<string, string>> = [{}, { LLM_PROVIDER: 'echo' }];
  it.each(ECHO)(
    'echo stub %o is free and not refused',
    async (env: Record<string, string>) => {
      expect(hasConfiguredLLMProvider(env)).toBe(false);
      await expect(createBudgetedLLMProvider(env, noCounter).chat([{ role: 'user', content: 'hi' }])).resolves.toBeDefined();
    },
  );

  // Calls no model either, so it is not charged: it refuses for its own reason.
  it.each([{ LLM_PROVIDER: 'openai' }, { LLM_PROVIDER: 'unknown', OPENAI_API_KEY: 'k' }] as Array<Record<string, string>>)(
    'a provider that cannot run %o refuses without touching the quota',
    async (env) => {
      expect(hasConfiguredLLMProvider(env)).toBe(false);
      await expect(createBudgetedLLMProvider(env, noCounter).chat([{ role: 'user', content: 'hi' }]))
        .rejects.toMatchObject({ code: 'LLM_NOT_CONFIGURED' });
    },
  );
});
