import { describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { deleteHostMapping, hostKey, putHostMapping, resolveHostSite } from '../host-cache';

describe('resolveHostSite', () => {
  it('answers from the cache without a lookup', async () => {
    const cache = new MemoryCacheProvider();
    await putHostMapping(cache, 'acme.lumibase.dev', 'acme');
    const lookup = vi.fn(async () => 'other');
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', lookup)).toBe('acme');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refills an expired mapping from the database', async () => {
    const cache = new MemoryCacheProvider();
    const lookup = vi.fn(async () => 'wordai');
    expect(await resolveHostSite(cache, 'WordAI.lumibase.dev', lookup)).toBe('wordai');
    expect(lookup).toHaveBeenCalledWith('wordai.lumibase.dev');
    expect(await cache.get(hostKey('wordai.lumibase.dev'))).toBe('wordai');
    // The next request is a cache hit.
    expect(await resolveHostSite(cache, 'wordai.lumibase.dev', lookup)).toBe('wordai');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('remembers an unknown host as unknown', async () => {
    const cache = new MemoryCacheProvider();
    const lookup = vi.fn(async () => null);
    expect(await resolveHostSite(cache, 'api.lumibase.dev', lookup)).toBeNull();
    expect(await resolveHostSite(cache, 'api.lumibase.dev', lookup)).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('a failed lookup is unknown and not cached', async () => {
    const cache = new MemoryCacheProvider();
    const lookup = vi.fn(async (): Promise<string | null> => { throw new Error('db down'); });
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', lookup)).toBeNull();
    lookup.mockResolvedValueOnce('acme');
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', lookup)).toBe('acme');
  });

  it('still answers from the database when the cache is down', async () => {
    const cache = {
      getEntry: async () => ({ state: 'unavailable' as const }),
      increment: vi.fn(async () => 0),
      set: vi.fn(),
      setNegative: vi.fn(),
    } as unknown as CacheProvider;
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', async () => 'acme')).toBe('acme');
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('writes the mapping without an expiry', async () => {
    const cache = new MemoryCacheProvider();
    const set = vi.spyOn(cache, 'set');
    await putHostMapping(cache, 'acme.lumibase.dev', 'acme');
    expect(set).toHaveBeenCalledWith(hostKey('acme.lumibase.dev'), 'acme');
  });

  it('skips the lookup, and caches nothing, when the lookup budget is spent', async () => {
    const cache = new MemoryCacheProvider();
    const lookup = vi.fn(async () => 'acme');
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', lookup, async () => false)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect((await cache.getEntry(hostKey('acme.lumibase.dev'))).state).toBe('miss');
    // A cached mapping needs no budget.
    await putHostMapping(cache, 'acme.lumibase.dev', 'acme');
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', lookup, async () => false)).toBe('acme');
  });
});

/**
 * A refill races a domain change: the lookup read the database before the
 * change, and its cache write lands after it. The write must not survive.
 */
describe('resolveHostSite — a refill never outlives a concurrent change', () => {
  function deferredLookup() {
    let release!: (siteId: string | null) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      lookupStarted = resolveStarted;
    });
    const lookup = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          release = resolve;
          lookupStarted();
        }),
    );
    return { lookup, started, release: (v: string | null) => release(v) };
  }

  it('a domain deleted during the lookup stays deleted', async () => {
    const cache = new MemoryCacheProvider();
    const { lookup, started, release } = deferredLookup();
    const pending = resolveHostSite(cache, 'acme.lumibase.dev', lookup);
    await started;
    // The domain is deleted (row + mapping) while the lookup is in flight…
    await deleteHostMapping(cache, 'acme.lumibase.dev');
    // …and the lookup answers with what it read before.
    release('site-old');
    expect(await pending).toBe('site-old');
    expect(await cache.get(hostKey('acme.lumibase.dev'))).toBeNull();
    // The next request reads the database again.
    const next = vi.fn(async () => null);
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', next)).toBeNull();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('a domain moved to another site during the lookup keeps the new site', async () => {
    const cache = new MemoryCacheProvider();
    const { lookup, started, release } = deferredLookup();
    const pending = resolveHostSite(cache, 'acme.lumibase.dev', lookup);
    await started;
    await deleteHostMapping(cache, 'acme.lumibase.dev');
    await putHostMapping(cache, 'acme.lumibase.dev', 'site-new');
    release('site-old');
    await pending;
    const stored = await cache.get(hostKey('acme.lumibase.dev'));
    // Never the old site. The new mapping may have been taken back with the
    // stale write; then the next lookup refills it from the database.
    expect(stored === null || stored === 'site-new').toBe(true);
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', async () => 'site-new')).toBe('site-new');
  });

  it('a host added during an "unknown" lookup is not remembered as unknown', async () => {
    const cache = new MemoryCacheProvider();
    const { lookup, started, release } = deferredLookup();
    const pending = resolveHostSite(cache, 'acme.lumibase.dev', lookup);
    await started;
    await putHostMapping(cache, 'acme.lumibase.dev', 'acme');
    release(null);
    await pending;
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', async () => 'acme')).toBe('acme');
  });

  it('caches nothing when the generation counter is unavailable', async () => {
    const inner = new MemoryCacheProvider();
    const cache = Object.assign(Object.create(inner) as CacheProvider, {
      increment: async () => {
        throw new Error('counter down');
      },
    });
    expect(await resolveHostSite(cache, 'acme.lumibase.dev', async () => 'acme')).toBe('acme');
    expect(await inner.get(hostKey('acme.lumibase.dev'))).toBeNull();
  });
});
