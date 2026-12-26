import { describe, expect, it } from 'vitest';
import { WatermarkCache } from '../modules/cdc/change-feed/feed-reader';

/**
 * The per-process watermark cache of the Change Feed reader: one `pg_locks`
 * lookup per site per TTL, finished lookups only.
 */
describe('Change Feed watermark cache', () => {
  function harness(ttlMs = 1_000) {
    let nowMs = 1_000_000;
    let lookups = 0;
    const cache = new WatermarkCache(ttlMs, () => nowMs);
    const lookUp = async () => {
      lookups += 1;
      return new Date(nowMs);
    };
    return {
      cache,
      lookUp,
      lookups: () => lookups,
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it('reuses a site\'s watermark within the TTL and looks it up again after', async () => {
    const { cache, lookUp, lookups, advance } = harness();
    const first = await cache.get('site_a', lookUp);
    advance(999);
    expect(await cache.get('site_a', lookUp)).toEqual(first);
    expect(lookups()).toBe(1);

    advance(1);
    expect((await cache.get('site_a', lookUp)).getTime()).toBe(first.getTime() + 1_000);
    expect(lookups()).toBe(2);
  });

  it('keeps one watermark per site', async () => {
    const { cache, lookUp, lookups } = harness();
    await cache.get('site_a', lookUp);
    await cache.get('site_b', lookUp);
    await cache.get('site_a', lookUp);
    expect(lookups()).toBe(2);
  });

  it('never hands a pending lookup to another caller', async () => {
    const { cache } = harness();
    let release!: (value: Date) => void;
    const pending = new Promise<Date>((resolve) => (release = resolve));
    let secondLookups = 0;

    const first = cache.get('site_a', () => pending);
    const second = await cache.get('site_a', async () => {
      secondLookups += 1;
      return new Date(5);
    });
    expect(secondLookups).toBe(1); // did not wait for the first caller's promise
    expect(second).toEqual(new Date(5));
    release(new Date(1));
    expect(await first).toEqual(new Date(1));
    // The older result did not replace the newer one.
    expect(await cache.get('site_a', async () => new Date(9))).toEqual(new Date(5));
  });

  it('does not store a failed lookup', async () => {
    const { cache, lookUp, lookups } = harness();
    await expect(cache.get('site_a', async () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    await cache.get('site_a', lookUp);
    expect(lookups()).toBe(1);
  });

  it('with a TTL of 0 looks up every time', async () => {
    const { cache, lookUp, lookups } = harness(0);
    await cache.get('site_a', lookUp);
    await cache.get('site_a', lookUp);
    expect(lookups()).toBe(2);
  });
});
