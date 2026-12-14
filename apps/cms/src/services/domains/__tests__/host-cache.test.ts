import { describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { hostKey, putHostMapping, resolveHostSite } from '../host-cache';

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
