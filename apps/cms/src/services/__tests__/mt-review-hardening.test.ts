import { describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { DeepLProvider, MT_BATCH_MAX_TEXTS, planMtBatches } from '../machine-translation';
import { DEFAULT_MT_QUOTA, MtQuotaError, MtQuotaLedger, effectiveMtQuota, mtBudgetForRequest, parseMtSettings, withMtQuota, type MtBudget, type MtQuota } from '../mt-quota';
import { TM_FUZZY_MAX_COMPARISONS, bestMatch, newTmWorkBudget, type MtProvider, type TmEntry } from '../translation-memory';

/**
 * Review follow-ups on the machine-translation budget (security hardening):
 * site settings parsed per field, bounded fuzzy matching, whole-job
 * reservation, batching, and the background share. Pure units; no provider is
 * reached (every fetch is a stub).
 */

describe('parseMtSettings (A6)', () => {
  it('keeps a valid 0 kill switch when another field is invalid', () => {
    const site = parseMtSettings({ requestsPerHour: 0, charsPerDay: 'lots' });
    expect(site).toEqual({ requestsPerHour: 0 });
    expect(effectiveMtQuota(DEFAULT_MT_QUOTA, site).requestsPerHour).toBe(0);
  });

  it('ignores each invalid field on its own, and an invalid field never loosens a limit', () => {
    const site = parseMtSettings({ requestsPerHour: -5, charsPerDay: 1.5, principalRequestsPerHour: 7 });
    expect(site).toEqual({ principalRequestsPerHour: 7 });
    const quota = effectiveMtQuota({ requestsPerHour: 10, charsPerDay: 100, principalRequestsPerHour: 50 }, site);
    expect(quota).toEqual({ requestsPerHour: 10, charsPerDay: 100, principalRequestsPerHour: 7 });
    expect(parseMtSettings('nope')).toEqual({});
    expect(parseMtSettings(null)).toEqual({});
  });
});

describe('bounded fuzzy matching (A2)', () => {
  const entry = (sourceText: string, i = 0): TmEntry => ({ id: `e${i}`, sourceText, targetText: `t${i}`, quality: 100 });

  it('a threshold of 0 no longer matches unrelated text', () => {
    expect(bestMatch('abcdefgh', [entry('zyxwvuts')], 0)).toBeNull();
  });

  it('compares at most a fixed number of candidates and stays within the cell budget', () => {
    const query = 'q'.repeat(1_999);
    // Every candidate has a reachable length, so the length prune keeps them all.
    const candidates = Array.from({ length: 300 }, (_, i) => entry(`${'x'.repeat(1_990)}${String(i).padStart(10, '0')}`, i));
    const budget = newTmWorkBudget();
    const started = performance.now();
    expect(bestMatch(query, candidates, 0, budget)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(budget.limited).toBe(true);
    expect(TM_FUZZY_MAX_COMPARISONS).toBeLessThan(candidates.length);
  });

  it('positive control: an exact match wins without edit distance; a close one still matches', () => {
    const long = 'a'.repeat(6_000);
    expect(bestMatch(long, [entry('b'), entry(long, 1)], 75)?.entry.id).toBe('e1');
    expect(bestMatch('Hello world!', [entry('Hello world')], 75)?.score).toBeGreaterThanOrEqual(75);
  });
});

describe('DeepL batching (A3)', () => {
  it('sends several texts in one request and keeps their order', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { text: string[] };
      return new Response(JSON.stringify({ translations: body.text.map((text) => ({ text: `vi:${text}` })) }), { status: 200 });
    });
    const out = await new DeepLProvider('k', fetchImpl as never).translateBatch({ texts: ['a', 'b', 'c'], from: 'en', to: 'vi' });
    expect(out).toEqual(['vi:a', 'vi:b', 'vi:c']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer with fewer translations than texts', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ translations: [{ text: 'only one' }] }), { status: 200 }));
    await expect(new DeepLProvider('k', fetchImpl as never).translateBatch({ texts: ['a', 'b'], from: 'en', to: 'vi' })).rejects.toThrow('DeepL returned no translation.');
  });

  it('plans batches of at most the provider limit', () => {
    const texts = Array.from({ length: 120 }, (_, i) => `t${i}`);
    expect(planMtBatches(texts, true).map((b) => b.length)).toEqual([MT_BATCH_MAX_TEXTS, MT_BATCH_MAX_TEXTS, 20]);
    expect(planMtBatches(texts, false)).toHaveLength(120);
  });
});

describe('whole-job reservation (A3)', () => {
  const principal = { type: 'user' as const, siteId: 's1', userId: 'u1' };
  const budget = (cache: MemoryCacheProvider, quota: MtQuota, who: MtBudget['principal'] = principal): MtBudget => ({
    cache, siteId: 's1', principal: who, quota: async () => quota, now: () => Date.UTC(2026, 0, 1, 10, 30),
  });
  const counting = () => {
    const calls: string[] = [];
    const inner: MtProvider = { name: 'deepl', translate: async ({ text }) => { calls.push(text); return `vi:${text}`; } };
    return { calls, inner };
  };

  it('refuses a job larger than the whole window before any call, without Retry-After', async () => {
    const { calls, inner } = counting();
    const provider = withMtQuota(inner, budget(new MemoryCacheProvider(), { ...DEFAULT_MT_QUOTA, principalRequestsPerHour: 300 }));
    const error = await provider.reserve!({ requests: 301, chars: 301 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MtQuotaError);
    expect((error as MtQuotaError).reason).toBe('too_large');
    expect((error as MtQuotaError).retryAfterSeconds).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('refuses a job that does not fit what is left, with Retry-After, and takes nothing', async () => {
    const cache = new MemoryCacheProvider();
    const quota = { ...DEFAULT_MT_QUOTA, principalRequestsPerHour: 10 };
    const { calls, inner } = counting();
    const provider = withMtQuota(inner, budget(cache, quota));
    for (let i = 0; i < 8; i++) await provider.translate({ text: `x${i}`, from: 'en', to: 'vi' });
    const error = (await provider.reserve!({ requests: 3, chars: 3 }).catch((e: unknown) => e)) as MtQuotaError;
    expect(error.code).toBe('MT_PRINCIPAL_QUOTA_EXCEEDED');
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    // Nothing stayed taken: the two calls left are still there.
    await provider.reserve!({ requests: 2, chars: 2 });
    expect(calls).toHaveLength(8);
  });

  it('calls covered by a reservation are not charged again, and unused credit is given back', async () => {
    const cache = new MemoryCacheProvider();
    const quota = { ...DEFAULT_MT_QUOTA, requestsPerHour: 5 };
    const { calls, inner } = counting();
    const provider = withMtQuota(inner, budget(cache, quota));
    await provider.reserve!({ requests: 5, chars: 10 });
    for (let i = 0; i < 3; i++) await provider.translate({ text: `y${i}`, from: 'en', to: 'vi' });
    await provider.releaseUnused!();
    // 3 used, 2 given back: two more calls fit, the next does not.
    await provider.translate({ text: 'z1', from: 'en', to: 'vi' });
    await provider.translate({ text: 'z2', from: 'en', to: 'vi' });
    await expect(provider.translate({ text: 'z3', from: 'en', to: 'vi' })).rejects.toMatchObject({ code: 'MT_QUOTA_EXCEEDED' });
    expect(calls).toHaveLength(5);
  });
});

describe('background share and unattributed requests (follow-ups)', () => {
  const at = () => Date.UTC(2026, 0, 1, 10, 30);

  it('background work uses at most half the site hour, leaving the rest to editors', async () => {
    const cache = new MemoryCacheProvider();
    const quota = { ...DEFAULT_MT_QUOTA, requestsPerHour: 4 };
    const job = new MtQuotaLedger(cache, 's1', null, quota, at);
    await job.charge(1);
    await job.charge(1);
    await expect(job.charge(1)).rejects.toMatchObject({ code: 'MT_QUOTA_EXCEEDED' });
    const editor = new MtQuotaLedger(cache, 's1', { type: 'user', siteId: 's1', userId: 'u1' }, quota, at);
    await editor.charge(1);
    await editor.charge(1);
    await expect(editor.charge(1)).rejects.toMatchObject({ code: 'MT_QUOTA_EXCEEDED' });
  });

  it('a request without a principal id still has a per-principal bucket', async () => {
    // e.g. a Cloudflare Access session: authenticated, but no user or key id.
    const vars: Record<string, unknown> = { siteId: 's1', auth: { siteId: 's1', roles: [] }, runtime: { cache: new MemoryCacheProvider() } };
    const c = { get: (key: string) => vars[key], env: { MT_PRINCIPAL_REQUESTS_PER_HOUR: '1' } } as unknown as Context<AppEnv>;
    const budget = { ...mtBudgetForRequest(c), quota: async () => ({ ...DEFAULT_MT_QUOTA, principalRequestsPerHour: 1 }), now: at };
    expect(budget.principal).toBe('unattributed');
    const provider = withMtQuota({ name: 'deepl', translate: async ({ text }) => text }, budget);
    await provider.translate({ text: 'a', from: 'en', to: 'vi' });
    await expect(provider.translate({ text: 'b', from: 'en', to: 'vi' })).rejects.toMatchObject({ code: 'MT_PRINCIPAL_QUOTA_EXCEEDED' });
  });
});
