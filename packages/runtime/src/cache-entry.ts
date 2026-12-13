import {
  isNegativeCacheEnvelope,
  NEGATIVE_CACHE_ENVELOPE,
  type CacheEntry,
} from './interfaces/cache';

/**
 * Classify a raw JSON-parsed cache value into a {@link CacheEntry}.
 * Shared by Redis/KV/memory adapters so the envelope contract stays in one place.
 */
export function classifyCacheValue<T>(raw: unknown): CacheEntry<T> {
  if (raw === null || raw === undefined) return { state: 'miss' };
  if (isNegativeCacheEnvelope(raw)) return { state: 'negative' };
  return { state: 'hit', value: raw as T };
}

/**
 * Decode a stored cache value. `set` takes a string and many callers store a
 * plain one (a site id, a token, `'locked'`), so a value that is not JSON is
 * the string itself, not a read error. Before this every such value was
 * reported `unavailable` and never hit.
 */
export function decodeCacheWire(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** Serialise the tombstone envelope for `CacheProvider.set`. */
export function negativeCacheWireValue(): string {
  return JSON.stringify(NEGATIVE_CACHE_ENVELOPE);
}
