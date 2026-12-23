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
 *     source text, its format, the pair's glossary and the style guide:
 *     `mtc:{siteId}:{provider}:{from}:{to}:{sha256}`. A glossary or style
 *     guide change is a different key, so a stale answer is never served.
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
 */
import type { CacheProvider } from '@lumibase/runtime';
import { sha256Hex } from './api-key-token';
import type { GlossaryHit, MtTextFormat } from './translation-memory';

/** How long a paid translation is reused: one day, the window of the daily character budget. */
export const MT_RESULT_CACHE_TTL_SECONDS = 86_400;

export interface MtResultCache {
  /** The cached translation of `text`, or null. Never throws. */
  get(text: string, format: MtTextFormat): Promise<string | null>;
  /** Remembers a paid translation. Never throws. */
  set(text: string, format: MtTextFormat, translated: string): Promise<void>;
}

const NO_CACHE: MtResultCache = { get: async () => null, set: async () => undefined };

const segment = (value: string) => encodeURIComponent(value);

export function mtResultCache(input: {
  cache: CacheProvider | undefined;
  siteId: string;
  provider: string;
  from: string;
  to: string;
  glossary?: readonly GlossaryHit[];
  styleGuide?: string | null;
}): MtResultCache {
  const { cache } = input;
  if (!cache) return NO_CACHE;
  // The glossary as a set: its order in the database does not change the answer.
  const glossary = [...(input.glossary ?? [])]
    .map((g) => [g.term, g.translation, g.rule] as const)
    .sort((a, b) => (a.join('\u0000') < b.join('\u0000') ? -1 : 1));
  const prefix = `mtc:${input.siteId}:${segment(input.provider)}:${segment(input.from)}:${segment(input.to)}:`;
  const key = async (text: string, format: MtTextFormat) =>
    prefix + (await sha256Hex(JSON.stringify([1, format, text, glossary, input.styleGuide ?? null])));

  return {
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
  };
}
