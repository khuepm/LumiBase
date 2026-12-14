import { describe, expect, it } from 'vitest';
import { createCloudflareRuntime, hasMembershipFilter, MembershipRebuildLostError } from '@lumibase/runtime';
import { membershipFilterContract } from './contract';
import { cloudflareFilter } from './harness';

membershipFilterContract('Durable Object', () => cloudflareFilter().filter);
membershipFilterContract('Durable Object, sharded', () => cloudflareFilter({ maxShardBits: 40_000 }).filter);

const spec = { capacity: 1_000, errorRate: 0.01, tag: 'exact' };

describe('MembershipFilter Durable Object', () => {
  it('keeps sealed bits and later additions across an eviction', async () => {
    const { filter, evict } = cloudflareFilter();
    const token = (await filter.beginRebuild('k', spec, { leaseMs: 1 }))!;
    await filter.addToRebuild('k', token, ['a']);
    await filter.commitRebuild('k', token);
    evict();
    await filter.add('k', ['b']);
    evict();
    expect((await filter.mightContain('k', ['a', 'b', 'c']))?.mightContain).toEqual([true, true, false]);
  });

  it('refuses to commit a rebuild whose bits an eviction lost', async () => {
    const { filter, evict } = cloudflareFilter();
    const token = (await filter.beginRebuild('k', spec, { leaseMs: 1 }))!;
    await filter.addToRebuild('k', token, ['a']);
    evict();
    await expect(filter.addToRebuild('k', token, ['b'])).rejects.toBeInstanceOf(MembershipRebuildLostError);
    await expect(filter.commitRebuild('k', token)).rejects.toBeInstanceOf(MembershipRebuildLostError);
    expect(await filter.mightContain('k', ['a'])).toBeNull();
  });

  it('answers null when stored chunks are missing', async () => {
    const { filter, evict, storage } = cloudflareFilter();
    const token = (await filter.beginRebuild('k', spec, { leaseMs: 1 }))!;
    await filter.addToRebuild('k', token, ['a']);
    await filter.commitRebuild('k', token);
    storage.get(`k#${token}#0`)!.exec('DELETE FROM chunks');
    evict();
    expect(await filter.mightContain('k', ['a'])).toBeNull();
    expect(await filter.info('k')).toBeNull();
  });

  it('frees the storage of replaced generations', async () => {
    const { filter, storage } = cloudflareFilter();
    for (let i = 0; i < 3; i += 1) {
      const token = (await filter.beginRebuild('k', spec, { leaseMs: 1_000 }))!;
      await filter.commitRebuild('k', token);
    }
    expect([...storage.keys()].filter((name) => name.includes('#'))).toHaveLength(1);
  });

  it('is absent from the runtime when the binding is missing', () => {
    expect(hasMembershipFilter(createCloudflareRuntime({}))).toBe(false);
    const namespace = { idFromName: (name: string) => name, get: () => ({ fetch: async () => new Response() }) };
    expect(hasMembershipFilter(createCloudflareRuntime({ MEMBERSHIP_FILTER: namespace }))).toBe(true);
  });
});
