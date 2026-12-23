import { describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import {
  DEFAULT_RERANK_QUOTA,
  RerankQuotaError,
  effectiveRerankQuota,
  estimateRerankTokens,
  parseRerankSettings,
  rerankQuotaFromEnv,
  withRerankQuota,
  type RerankQuota,
} from '../rerank-quota';

const SITE = 'site_rq_unit';
const budget = (quota: RerankQuota, cache: CacheProvider | null = new MemoryCacheProvider()) =>
  ({ cache: cache ?? undefined, siteId: SITE, quota: async () => quota });

describe('rerank quota', () => {
  it('reads platform ceilings from env and ignores invalid values', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(rerankQuotaFromEnv({})).toEqual(DEFAULT_RERANK_QUOTA);
    expect(rerankQuotaFromEnv({ AI_SITE_RERANK_REQUESTS_PER_HOUR: '0', AI_SITE_RERANK_TOKENS_PER_DAY: '42' }))
      .toEqual({ requestsPerHour: 0, budgetPerDay: 42 });
    expect(rerankQuotaFromEnv({ AI_SITE_RERANK_REQUESTS_PER_HOUR: '-1' }).requestsPerHour).toBe(DEFAULT_RERANK_QUOTA.requestsPerHour);
    warn.mockRestore();
  });

  it('lets a site tighten, never raise, and reads a malformed field as its tightest value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const platform = { requestsPerHour: 10, budgetPerDay: 100 };
    expect(effectiveRerankQuota(platform, { requestsPerHour: 2, budgetPerDay: 1_000 })).toEqual({ requestsPerHour: 2, budgetPerDay: 100 });
    expect(parseRerankSettings({ requestsPerHour: 'lots' })).toEqual({ requestsPerHour: 0 });
    warn.mockRestore();
  });

  it('estimates the billed shape: query once per document, plus every document', () => {
    expect(estimateRerankTokens('abcd', [])).toBe(0);
    // query = 1 + 1 overhead = 2 tokens; each 8-char doc = 2 + 1 = 3 tokens.
    expect(estimateRerankTokens('abcd', ['abcdefgh', 'abcdefgh', 'abcdefgh'])).toBe(2 * 3 + 3 * 3);
    // Non-ASCII counts as a whole token per character.
    expect(estimateRerankTokens('ă', ['ơư'])).toBe(2 + 3);
  });

  it('never calls the provider when refused, and settles with reported usage when allowed', async () => {
    const cache = new MemoryCacheProvider();
    const inner = vi.fn(async (_q: string, docs: string[]) => docs.map((_, index) => ({ index, score: 1 })));
    let reported: number | undefined = 3;
    const reranker = withRerankQuota({ rerank: inner, reportedUsageTokens: () => reported }, budget({ requestsPerHour: 1, budgetPerDay: 1_000 }, cache));
    expect(await reranker.rerank('q', [])).toEqual([]);
    await reranker.rerank('query', ['a', 'b']);
    const day = Math.floor(Date.now() / 86_400_000);
    expect(await cache.get<number>(`rq:${SITE}:tok:${day}`)).toBe(3);
    reported = undefined;
    await expect(reranker.rerank('query', ['a', 'b'])).rejects.toMatchObject({ code: 'AI_RERANK_QUOTA_EXCEEDED' });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('keeps the reservation when the provider fails (the call may be billed)', async () => {
    const cache = new MemoryCacheProvider();
    const reranker = withRerankQuota({ rerank: async (_q: string, _docs: string[]): Promise<Array<{ index: number; score: number }>> => { throw new Error('provider 500'); } }, budget({ requestsPerHour: 5, budgetPerDay: 1_000 }, cache));
    await expect(reranker.rerank('q', ['doc'])).rejects.toThrow('provider 500');
    const day = Math.floor(Date.now() / 86_400_000);
    expect(await cache.get<number>(`rq:${SITE}:tok:${day}`)).toBe(estimateRerankTokens('q', ['doc']));
  });

  it('fails closed without a counter, with a garbage counter, and when the limits cannot be read', async () => {
    const inner = vi.fn(async (_q: string, _docs: string[]): Promise<Array<{ index: number; score: number }>> => []);
    const garbage = { increment: async () => Number.NaN } as unknown as CacheProvider;
    for (const b of [
      budget(DEFAULT_RERANK_QUOTA, null),
      budget(DEFAULT_RERANK_QUOTA, garbage),
      { cache: new MemoryCacheProvider(), siteId: SITE, quota: async () => { throw new RerankQuotaError('AI_RERANK_QUOTA_UNAVAILABLE', 'x'); } },
    ]) {
      await expect(withRerankQuota({ rerank: inner }, b).rerank('q', ['d'])).rejects.toMatchObject({ code: 'AI_RERANK_QUOTA_UNAVAILABLE' });
    }
    expect(inner).not.toHaveBeenCalled();
  });

  it('a zero limit in either dimension is a kill switch', async () => {
    const inner = vi.fn(async (_q: string, _docs: string[]): Promise<Array<{ index: number; score: number }>> => []);
    for (const quota of [{ requestsPerHour: 0, budgetPerDay: 1_000 }, { requestsPerHour: 10, budgetPerDay: 0 }]) {
      const err = await withRerankQuota({ rerank: inner }, budget(quota)).rerank('q', ['d']).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'AI_RERANK_QUOTA_EXCEEDED' });
      expect((err as RerankQuotaError).retryAfterSeconds).toBeUndefined();
    }
    expect(inner).not.toHaveBeenCalled();
  });
});
