import { describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { DeepLProvider, MT_BATCH_MAX_TEXTS, planMtBatches } from '../machine-translation';
import { SettingWriteError, assertSettingWritable } from '../settings-write-guard';
import { DEFAULT_MT_QUOTA, MtQuotaError, MtQuotaLedger, effectiveMtQuota, mtBudgetForRequest, mtQuotaFromEnv, parseMtSettings, withMtQuota, type MtBudget, type MtQuota } from '../mt-quota';
import { rng } from './tm-fuzzy-recall.fixture';
import { TM_FUZZY_CELL_BUDGET, TM_FUZZY_TEXT_CELL_BUDGET, bestMatch, newTmWorkBudget, similarity, type MtProvider, type TmEntry } from '../translation-memory';

/**
 * Review follow-ups on the machine-translation budget (security hardening):
 * site settings parsed per field, bounded fuzzy matching, whole-job
 * reservation, batching, and the background share. Pure units; no provider is
 * reached (every fetch is a stub).
 */

describe('parseMtSettings (A6)', () => {
  it('keeps a valid 0 kill switch when another field is invalid', () => {
    const site = parseMtSettings({ requestsPerHour: 0, charsPerDay: 'lots' });
    expect(site.requestsPerHour).toBe(0);
    expect(effectiveMtQuota(DEFAULT_MT_QUOTA, site).requestsPerHour).toBe(0);
  });

  it('a present but invalid field reads as its tightest value, 0, and never loosens a limit (round 2)', () => {
    const site = parseMtSettings({ requestsPerHour: -5, charsPerDay: 1.5, principalRequestsPerHour: 7 });
    expect(site).toEqual({ requestsPerHour: 0, charsPerDay: 0, principalRequestsPerHour: 7 });
    const quota = effectiveMtQuota({ requestsPerHour: 10, charsPerDay: 100, principalRequestsPerHour: 50, principalCharsPercent: 25 }, site);
    expect(quota).toEqual({ requestsPerHour: 0, charsPerDay: 0, principalRequestsPerHour: 7, principalCharsPercent: 25 });
    // The string "0" meant "off": it is off, not the platform ceiling.
    expect(parseMtSettings({ requestsPerHour: '0' })).toEqual({ requestsPerHour: 0 });
    // A malformed setting as a whole switches every dimension off.
    expect(Object.values(parseMtSettings('nope'))).toEqual([0, 0, 0, 0]);
    expect(parseMtSettings(null)).toEqual({});
    // Positive control: valid fields are kept as written.
    expect(parseMtSettings({ requestsPerHour: 5, principalCharsPercent: 10 })).toEqual({ requestsPerHour: 5, principalCharsPercent: 10 });
  });

  it('is refused at write time (assertSettingWritable)', () => {
    expect(() => assertSettingWritable('machineTranslation', { requestsPerHour: '0' })).toThrow(SettingWriteError);
    expect(() => assertSettingWritable('machineTranslation', { charsPerDay: -1 })).toThrow(SettingWriteError);
    expect(() => assertSettingWritable('machineTranslation', { requestPerHour: 5 })).toThrow(/not a machine translation limit/);
    expect(() => assertSettingWritable('machineTranslation', { principalCharsPercent: 101 })).toThrow(SettingWriteError);
    expect(() => assertSettingWritable('machineTranslation', 'off')).toThrow(SettingWriteError);
    // Positive control.
    expect(() => assertSettingWritable('machineTranslation', { requestsPerHour: 0, charsPerDay: 5_000, principalCharsPercent: 100 })).not.toThrow();
    expect(() => assertSettingWritable('machineTranslation', undefined, { deleting: true })).not.toThrow();
  });
});

describe('shares of small limits (round 2)', () => {
  it('a site limit of 1 still gives background work a share of 1, not "switched off"', async () => {
    const cache = new MemoryCacheProvider();
    const quota: MtQuota = { requestsPerHour: 1, charsPerDay: 1_000, principalRequestsPerHour: 1, principalCharsPercent: 25 };
    const job = new MtQuotaLedger(cache, 'site_small', null, quota);
    await expect(job.charge(10)).resolves.toBeUndefined();
    const refused = await job.charge(10).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(MtQuotaError);
    expect((refused as MtQuotaError).reason).toBe('window');
    // A limit of 0 is still the kill switch.
    const off = await new MtQuotaLedger(cache, 'site_off', null, { ...quota, requestsPerHour: 0 }).charge(1).catch((e: unknown) => e);
    expect((off as MtQuotaError).reason).toBe('switched_off');
  });
});

describe('bounded fuzzy matching (A2)', () => {
  const entry = (sourceText: string, i = 0): TmEntry => ({ id: `e${i}`, sourceText, targetText: `t${i}`, quality: 100 });

  it('a threshold of 0 no longer matches unrelated text', () => {
    expect(bestMatch('abcdefgh', [entry('zyxwvuts')], 0)).toBeNull();
  });

  it('stays within the cell budget, counted rather than timed', () => {
    // Unreachable candidates: the O(length) bound drops them without edit distance.
    const far = newTmWorkBudget();
    const unrelated = Array.from({ length: 300 }, (_, i) => entry(`${'x'.repeat(1_990)}${String(i).padStart(10, '0')}`, i));
    expect(bestMatch('q'.repeat(1_999), unrelated, 0, far)).toBeNull();
    expect(far.comparisons).toBe(0);
    expect(far.cellsUsed).toBe(0);

    // Reachable candidates that all could win (anagrams of the query: every
    // bound is 100): one text spends at most its share of cells, the request
    // at most the whole budget, and the result says a match may be missing.
    const next = rng(42);
    const query = Array.from({ length: 1_000 }, () => 'abcd'[Math.floor(next() * 4)]).join('');
    const shuffle = (text: string) => {
      const chars = [...text];
      for (let i = chars.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [chars[i], chars[j]] = [chars[j]!, chars[i]!];
      }
      return chars.join('');
    };
    const anagrams = Array.from({ length: 300 }, (_, i) => entry(shuffle(query), i));
    const budget = newTmWorkBudget();
    bestMatch(query.slice(1), anagrams, 50, budget);
    expect(budget.limited).toBe(true);
    expect(budget.cellsUsed).toBeLessThanOrEqual(TM_FUZZY_TEXT_CELL_BUDGET);
    expect(budget.comparisons).toBeLessThanOrEqual(Math.floor(TM_FUZZY_TEXT_CELL_BUDGET / (999 * 1_000)));
    for (let i = 0; i < 10; i++) bestMatch(query.slice(i + 2), anagrams, 50, budget);
    expect(budget.cellsUsed).toBeLessThanOrEqual(TM_FUZZY_CELL_BUDGET);
  });

  it('counts code points, as PostgreSQL char_length does (round 3)', () => {
    // UTF-16 counted the emoji twice: one appended letter scored 80, so the
    // matcher accepted what the store's code-point length window never loads.
    expect(similarity('\u{1F600}\u{1F600}a', '\u{1F600}\u{1F600}')).toBe(67);
    expect(similarity('\u{1F389}'.repeat(11), '\u{1F389}'.repeat(10))).toBe(91);
    expect(bestMatch('\u{1F600}\u{1F600}a', [entry('\u{1F600}\u{1F600}')], 75)).toBeNull();
    // Two different emoji share their high surrogate: one code point apart, not half a match.
    expect(similarity('\u{1F600}', '\u{1F601}')).toBe(0);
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

  it('defaults a principal to half of the site\'s daily characters (round 3)', () => {
    expect(DEFAULT_MT_QUOTA.principalCharsPercent).toBe(50);
    expect(mtQuotaFromEnv({}).principalCharsPercent).toBe(50);
  });

  it('a job larger than the whole principal share is a 429 WITHOUT Retry-After (waiting never helps), and takes nothing (final review)', async () => {
    const cache = new MemoryCacheProvider();
    // A single-editor site: 1,000 characters a day, the editor's share 500.
    const quota: MtQuota = { ...DEFAULT_MT_QUOTA, charsPerDay: 1_000, principalCharsPercent: 50 };
    const { calls, inner } = counting();
    const provider = withMtQuota(inner, budget(cache, quota));
    const error = (await provider.reserve!({ requests: 1, chars: 600 }).catch((e: unknown) => e)) as MtQuotaError;
    expect(error).toBeInstanceOf(MtQuotaError);
    expect(error.code).toBe('MT_PRINCIPAL_QUOTA_EXCEEDED');
    expect(error.status).toBe(429);
    expect(error.reason).toBe('too_large');
    expect(error.retryAfterSeconds).toBeUndefined();
    expect(error.message).toMatch(/split|in parts/i);
    expect(error.message).toMatch(/MT_PRINCIPAL_CHARS_PERCENT/);
    expect(calls).toHaveLength(0);
    // Nothing was taken: the whole share is still there.
    await expect(provider.reserve!({ requests: 1, chars: 500 })).resolves.toBeUndefined();
  });

  it('a job that fits the share but not today\'s remainder gets Retry-After until the next UTC day (final review)', async () => {
    const cache = new MemoryCacheProvider();
    const quota: MtQuota = { ...DEFAULT_MT_QUOTA, charsPerDay: 1_000, principalCharsPercent: 50 };
    const provider = withMtQuota(counting().inner, budget(cache, quota));
    await provider.translate({ text: 'x'.repeat(300), from: 'en', to: 'vi' });
    const error = (await provider.reserve!({ requests: 1, chars: 300 }).catch((e: unknown) => e)) as MtQuotaError;
    expect(error.code).toBe('MT_PRINCIPAL_QUOTA_EXCEEDED');
    expect(error.reason).toBe('window');
    // Until the next UTC day (the clock is 10:30 UTC).
    expect(error.retryAfterSeconds).toBe(13.5 * 3_600);
  });

  it('too_large only when the job exceeds the whole site budget (round 3)', async () => {
    const quota: MtQuota = { ...DEFAULT_MT_QUOTA, charsPerDay: 1_000, principalCharsPercent: 50 };
    const provider = withMtQuota(counting().inner, budget(new MemoryCacheProvider(), quota));
    const error = (await provider.reserve!({ requests: 1, chars: 1_001 }).catch((e: unknown) => e)) as MtQuotaError;
    expect(error.code).toBe('MT_BUDGET_EXCEEDED');
    expect(error.reason).toBe('too_large');
    expect(error.retryAfterSeconds).toBeUndefined();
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
