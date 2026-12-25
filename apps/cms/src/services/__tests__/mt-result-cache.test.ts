import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { buildMtProviders } from '../machine-translation';
import { MT_RESULT_CACHE_CONCURRENCY, mtResultCache } from '../mt-result-cache';
import type { LLMProvider } from '../llm-provider';

/**
 * Paid-result cache (round 3): the key carries everything that changes the
 * answer, and one item's reads and writes run concurrently, bounded.
 */
const base = { siteId: 'site_a', provider: 'llm', from: 'en', to: 'vi', glossary: [], styleGuide: null };

describe('mtResultCache key', () => {
  it('a different language model is a different key: one model never serves another model’s answer', async () => {
    const cache = new MemoryCacheProvider();
    await mtResultCache({ ...base, cache, model: 'openai/gpt-4o-mini' }).set('Hello', 'plain', 'Xin chào (gpt)');
    expect(await mtResultCache({ ...base, cache, model: 'openai/gpt-4o-mini' }).get('Hello', 'plain')).toBe('Xin chào (gpt)');
    expect(await mtResultCache({ ...base, cache, model: 'anthropic/claude-sonnet' }).get('Hello', 'plain')).toBeNull();
    expect(await mtResultCache({ ...base, cache, model: 'openai/gpt-4o' }).get('Hello', 'plain')).toBeNull();
  });

  it('the llm provider carries the configured model, which the caches key on', () => {
    const llm: LLMProvider = { chat: async () => ({ content: 'x' }) as never };
    const providers = buildMtProviders({ env: {}, llm, llmModel: 'anthropic/claude-sonnet', mtBudget: null });
    expect(providers.get('llm')?.model).toBe('anthropic/claude-sonnet');
  });
});

describe('mtResultCache getMany / setMany', () => {
  /** A cache whose every operation waits a tick, counting how many run at once. */
  function slowCache() {
    const inner = new MemoryCacheProvider();
    const stats = { inFlight: 0, maxInFlight: 0, ops: 0 };
    const track = async <T>(op: () => Promise<T>): Promise<T> => {
      stats.ops += 1;
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await op();
      } finally {
        stats.inFlight -= 1;
      }
    };
    const cache = Object.create(inner) as CacheProvider;
    cache.get = <T>(key: string) => track(() => inner.get<T>(key));
    cache.set = (key, value, options) => track(() => inner.set(key, value, options));
    return { cache, stats };
  }

  it('reads and writes one item’s texts concurrently, never more than the bound at once, in order', async () => {
    const { cache, stats } = slowCache();
    const paid = mtResultCache({ ...base, cache, model: 'm' });
    const texts = Array.from({ length: 40 }, (_, i) => ({ text: `text ${i}`, format: 'plain' as const }));
    await paid.setMany(texts.filter((_, i) => i % 2 === 0).map((t) => ({ ...t, translated: `vi ${t.text}` })));
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(MT_RESULT_CACHE_CONCURRENCY);
    stats.maxInFlight = 0;
    const got = await paid.getMany(texts);
    expect(got).toEqual(texts.map((t, i) => (i % 2 === 0 ? `vi ${t.text}` : null)));
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(MT_RESULT_CACHE_CONCURRENCY);
    // Concurrency does not change the number of cache operations (Workers count each one).
    expect(stats.ops).toBe(20 + 40);
  });

  it('a failing cache is a miss and a dropped write, never a failed translation', async () => {
    const broken = Object.create(new MemoryCacheProvider()) as CacheProvider;
    broken.get = async () => { throw new Error('down'); };
    broken.set = async () => { throw new Error('down'); };
    const paid = mtResultCache({ ...base, cache: broken, model: 'm' });
    await expect(paid.setMany([{ text: 'a', format: 'plain', translated: 'b' }])).resolves.toBeUndefined();
    await expect(paid.getMany([{ text: 'a', format: 'plain' }])).resolves.toEqual([null]);
  });
});
