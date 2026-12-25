import { describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import {
  DEFAULT_EMBEDDING_QUOTA,
  effectiveEmbeddingQuota,
  embeddingQuotaFromEnv,
  estimateEmbeddingTokens,
  parseEmbeddingSettings,
  withEmbeddingQuota,
  type EmbeddingBudget,
  type EmbeddingQuota,
} from '../embedding-quota';

function budget(quota: EmbeddingQuota, cache: CacheProvider | undefined = new MemoryCacheProvider()): EmbeddingBudget {
  return { cache, siteId: 'site_eq', quota: async () => quota, now: () => Date.UTC(2026, 11, 4, 10, 30) };
}

const embedder = () => {
  const embed = vi.fn(async (texts: string[], _options?: { inputType?: string }) => texts.map(() => [1, 0]));
  return { embed, model: 'm', dimensions: 2 };
};

describe('embedding quota', () => {
  it('reads env ceilings, with defaults and invalid values falling back', () => {
    expect(embeddingQuotaFromEnv({})).toEqual(DEFAULT_EMBEDDING_QUOTA);
    expect(DEFAULT_EMBEDDING_QUOTA).toEqual({ requestsPerHour: 2000, budgetPerDay: 5_000_000 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(embeddingQuotaFromEnv({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '-1', AI_SITE_EMBEDDING_TOKENS_PER_DAY: '42' }))
      .toEqual({ requestsPerHour: 2000, budgetPerDay: 42 });
    warn.mockRestore();
  });

  it('lets a site tighten, never raise, and reads a malformed field as its tightest value', () => {
    const platform = { requestsPerHour: 10, budgetPerDay: 100 };
    expect(effectiveEmbeddingQuota(platform, { requestsPerHour: 5, budgetPerDay: 1_000 })).toEqual({ requestsPerHour: 5, budgetPerDay: 100 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(parseEmbeddingSettings({ requestsPerHour: 'lots' })).toEqual({ requestsPerHour: 0 });
    warn.mockRestore();
  });

  it('charges before the call and refuses over the request limit without calling the provider', async () => {
    const inner = embedder();
    const wrapped = withEmbeddingQuota(inner, budget({ requestsPerHour: 2, budgetPerDay: 1_000 }));
    await wrapped.embed(['a']);
    await wrapped.embed(['b']);
    await expect(wrapped.embed(['c'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED', retryAfterSeconds: 1800 });
    expect(inner.embed).toHaveBeenCalledTimes(2);
  });

  it('refuses over the token budget, and a call larger than the whole day carries no retry', async () => {
    const inner = embedder();
    const wrapped = withEmbeddingQuota(inner, budget({ requestsPerHour: 100, budgetPerDay: 10 }));
    await expect(wrapped.embed(['x'.repeat(400)])).rejects.toMatchObject({ code: 'AI_EMBEDDING_BUDGET_EXCEEDED', retryAfterSeconds: undefined });
    await wrapped.embed(['abcd'.repeat(4)]); // 5 tokens
    await expect(wrapped.embed(['abcd'.repeat(4)])).resolves.toHaveLength(1); // 10
    await expect(wrapped.embed(['a'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_BUDGET_EXCEEDED' });
    expect(inner.embed).toHaveBeenCalledTimes(2);
  });

  it('fails closed without a cache, on a throwing counter and on a garbage counter', async () => {
    const inner = embedder();
    const quota = { requestsPerHour: 100, budgetPerDay: 1_000 };
    await expect(withEmbeddingQuota(inner, { ...budget(quota), cache: undefined }).embed(['a'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_UNAVAILABLE' });
    const throwing = Object.assign(new MemoryCacheProvider(), { increment: async () => { throw new Error('down'); } });
    await expect(withEmbeddingQuota(inner, budget(quota, throwing)).embed(['a'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_UNAVAILABLE' });
    const garbage = Object.assign(new MemoryCacheProvider(), { increment: async () => Number.NaN });
    await expect(withEmbeddingQuota(inner, budget(quota, garbage)).embed(['a'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_UNAVAILABLE' });
    const unreadable: EmbeddingBudget = { ...budget(quota), quota: async () => { throw new Error('db down'); } };
    await expect(withEmbeddingQuota(inner, unreadable).embed(['a'])).rejects.toThrow('db down');
    expect(inner.embed).not.toHaveBeenCalled();
  });

  it('keeps the charge when the provider fails after sending, and an empty call is free', async () => {
    const cache = new MemoryCacheProvider();
    const failing = { model: 'm', dimensions: 2, embed: vi.fn(async (_texts: string[]): Promise<number[][]> => { throw new Error('provider 500'); }) };
    const wrapped = withEmbeddingQuota(failing, budget({ requestsPerHour: 1, budgetPerDay: 1_000 }, cache));
    await expect(wrapped.embed([])).resolves.toEqual([]);
    await expect(wrapped.embed(['a'])).rejects.toThrow('provider 500');
    await expect(wrapped.embed(['a'])).rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED' });
    expect(failing.embed).toHaveBeenCalledTimes(1);
  });

  it('estimates ASCII at 4 characters per token and every other character as a whole token', () => {
    expect(estimateEmbeddingTokens(['abcd', 'é'])).toBe(2 + 2);
    // Vietnamese and CJK: a byte count / 4 would undercount these.
    expect(estimateEmbeddingTokens(['Tiếng Việt'])).toBe(Math.ceil(8 / 4) + 2 + 1);
    expect(estimateEmbeddingTokens(['日本語のテキスト'])).toBe(8 + 1);
  });

  it('treats a zero hourly limit as a kill switch with no retry, like a zero daily budget', async () => {
    const inner = embedder();
    await expect(withEmbeddingQuota(inner, budget({ requestsPerHour: 0, budgetPerDay: 1_000 })).embed(['a']))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED', retryAfterSeconds: undefined });
    await expect(withEmbeddingQuota(inner, budget({ requestsPerHour: 10, budgetPerDay: 0 })).embed(['a']))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_BUDGET_EXCEEDED', retryAfterSeconds: undefined });
    expect(inner.embed).not.toHaveBeenCalled();
  });

  it('settles with the tokens the provider reported, the estimate otherwise', async () => {
    const cache = new MemoryCacheProvider();
    const reporting = { ...embedder(), reportedUsageTokens: () => 7 };
    await withEmbeddingQuota(reporting, budget({ requestsPerHour: 10, budgetPerDay: 1_000 }, cache)).embed(['x'.repeat(400)]);
    const day = Math.floor(Date.UTC(2026, 11, 4, 10, 30) / 86_400_000);
    expect(await cache.increment(`eq:site_eq:tok:${day}`, 0)).toBe(7);
    await withEmbeddingQuota(embedder(), budget({ requestsPerHour: 10, budgetPerDay: 1_000 }, cache)).embed(['x'.repeat(400)]);
    expect(await cache.increment(`eq:site_eq:tok:${day}`, 0)).toBe(7 + 101);
  });

  it('passes the embed options through to the provider', async () => {
    const inner = embedder();
    await withEmbeddingQuota(inner, budget({ requestsPerHour: 10, budgetPerDay: 1_000 })).embed(['q'], { inputType: 'query' });
    expect(inner.embed).toHaveBeenCalledWith(['q'], { inputType: 'query' });
  });

  it('uses its own key prefix, the site id in segment 2', async () => {
    const cache = new MemoryCacheProvider();
    const spy = vi.spyOn(cache, 'increment');
    await withEmbeddingQuota(embedder(), budget({ requestsPerHour: 5, budgetPerDay: 100 }, cache)).embed(['a']);
    const keys = spy.mock.calls.map(([key]) => key);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith('eq:site_eq:'))).toBe(true);
  });
});
