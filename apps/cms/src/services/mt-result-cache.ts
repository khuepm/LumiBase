/**
 * Exact-match cache of paid provider translations (security hardening
 * round 2, A-B2).
 *
 * Round 1 wrote every provider translation into the translation memory so a
 * retry would not pay twice. That was wrong three ways: a fuzzy match then
 * served "$10 per month" for "$90 per month"; a principal with only the MT
 * grant planted memory entries without `lumibase_translation_memory:create`;
 * and machine rows filled `TM_MAX_ENTRIES_PER_SITE`, after which people's
 * translations were no longer learned. Provider output no longer goes into
 * the memory. It goes here instead:
 *
 *   - Keyed by site, provider, language pair and a SHA-256 of the exact
 *     source text, its format, the pair's glossary, the style guide and the
 *     provider's model (round 3: the site's `llm` is whatever model it is
 *     configured with, and a model change must not serve the old model's
 *     answer): `mtc:{siteId}:{provider}:{from}:{to}:{sha256}`. A glossary,
 *     style guide or model change is a different key, so a stale answer is
 *     never served. Nothing else reaches the provider: the instructions are
 *     built from these inputs alone, and DeepL takes no formality or model
 *     option here.
 *   - Exact match only: never a fuzzy candidate, never counted in the
 *     memory's row cap, never listed or editable as memory.
 *   - Bounded by a TTL ({@link MT_RESULT_CACHE_TTL_SECONDS}) on the runtime
 *     `CacheProvider` (Redis `SETEX` on Docker, KV `expirationTtl` on
 *     Cloudflare). What one site can hold is at most what it paid for in one
 *     TTL, which the site's daily MT character budget already bounds.
 *   - Best effort: a cache that cannot be read is a miss and a write that
 *     fails is dropped; neither fails the translation.
 *
 * Used by `translate-item`, `/tm/translate` and the `translate` Flow
 * operation, so a retry or a repeat over unchanged text does not pay again.
 *
 * `getMany` / `setMany` run one item's operations concurrently, at most
 * {@link MT_RESULT_CACHE_CONCURRENCY} at once (round 3): a 500-text item made
 * up to 1,000 sequential round trips. Concurrency shortens the wait, not the
 * count: every key is still one cache operation (on Workers, one KV
 * operation of the invocation's budget). `CacheProvider` has no multi-get.
 */
import type { CacheProvider } from '@lumibase/runtime';
import { sha256Hex } from './api-key-token';
import type { GlossaryHit, MtTextFormat } from './translation-memory';

/** How long a paid translation is reused: one day, the window of the daily character budget. */
export const MT_RESULT_CACHE_TTL_SECONDS = 86_400;

/** Cache operations of one call in flight at once (Workers allow six open connections per invocation). */
export const MT_RESULT_CACHE_CONCURRENCY = 6;

export interface MtResultCache {
  /** The cached translation of `text`, or null. Never throws. */
  get(text: string, format: MtTextFormat): Promise<string | null>;
  /** Remembers a paid translation. Never throws. */
  set(text: string, format: MtTextFormat, translated: string): Promise<void>;
  /** {@link get} for several texts, concurrently and bounded; answers in order. Never throws. */
  getMany(texts: ReadonlyArray<{ text: string; format: MtTextFormat }>): Promise<Array<string | null>>;
  /** {@link set} for several texts, concurrently and bounded. Never throws. */
  setMany(entries: ReadonlyArray<{ text: string; format: MtTextFormat; translated: string }>): Promise<void>;
}

/** `run` over every item, at most {@link MT_RESULT_CACHE_CONCURRENCY} at once; results in input order. */
async function bounded<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await run(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MT_RESULT_CACHE_CONCURRENCY, items.length) }, worker));
  return out;
}

const NO_CACHE: MtResultCache = {
  get: async () => null,
  set: async () => undefined,
  getMany: async (texts) => texts.map(() => null),
  setMany: async () => undefined,
};

const segment = (value: string) => encodeURIComponent(value);

export function mtResultCache(input: {
  cache: CacheProvider | undefined;
  siteId: string;
  provider: string;
  from: string;
  to: string;
  glossary?: readonly GlossaryHit[];
  styleGuide?: string | null;
  /** The provider's model (`MtProvider.model`), when its answer depends on one. */
  model?: string | null;
}): MtResultCache {
  const { cache } = input;
  if (!cache) return NO_CACHE;
  // The glossary as a set: its order in the database does not change the answer.
  const glossary = [...(input.glossary ?? [])]
    .map((g) => [g.term, g.translation, g.rule] as const)
    .sort((a, b) => (a.join('\u0000') < b.join('\u0000') ? -1 : 1));
  const prefix = `mtc:${input.siteId}:${segment(input.provider)}:${segment(input.from)}:${segment(input.to)}:`;
  const key = async (text: string, format: MtTextFormat) =>
    prefix + (await sha256Hex(JSON.stringify([2, format, text, glossary, input.styleGuide ?? null, input.model ?? null])));

  const api: MtResultCache = {
    async get(text, format) {
      try {
        const raw = await cache.get<unknown>(await key(text, format));
        const value = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
        const translated = (value as { t?: unknown } | null)?.t;
        return typeof translated === 'string' ? translated : null;
      } catch {
        return null;
      }
    },
    async set(text, format, translated) {
      try {
        await cache.set(await key(text, format), JSON.stringify({ t: translated }), { ttl: MT_RESULT_CACHE_TTL_SECONDS });
      } catch {
        console.warn('[mt-result-cache] could not cache a provider translation; a retry pays for it again');
      }
    },
    getMany: (texts) => bounded(texts, ({ text, format }) => api.get(text, format)),
    async setMany(entries) {
      await bounded(entries, ({ text, format, translated }) => api.set(text, format, translated));
    },
  };
  return api;
}
