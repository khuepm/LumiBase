import { describe, expect, it } from 'vitest';
import { MembershipRebuildLostError, type MembershipFilterProvider } from '@lumibase/runtime';

const LEASE = { leaseMs: 60_000 };
const spec = { capacity: 10_000, errorRate: 0.01, tag: 'exact' };
const emails = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.com`);

async function build(filter: MembershipFilterProvider, key: string, members: string[], over: Partial<typeof spec> = {}) {
  const token = (await filter.beginRebuild(key, { ...spec, ...over }, LEASE))!;
  await filter.addToRebuild(key, token, members);
  await filter.commitRebuild(key, token);
  return token;
}

/** Behaviour both adapters must share (#1183). `create` returns an adapter on an empty or shared backend. */
export function membershipFilterContract(name: string, create: () => MembershipFilterProvider): void {
  let n = 0;
  const freshKey = () => `contract:${Date.now()}:${(n += 1)}`;

  describe(`membership filter contract: ${name}`, () => {
    it('answers null, never false, when no filter is live', async () => {
      const filter = create();
      const key = freshKey();
      expect(await filter.isAvailable()).toBe(true);
      expect(await filter.mightContain(key, ['a@example.com'])).toBeNull();
      expect(await filter.info(key)).toBeNull();
      await filter.add(key, ['a@example.com']);
      expect(await filter.mightContain(key, ['a@example.com'])).toBeNull();
      // A first rebuild is not visible until it is committed.
      await filter.beginRebuild(key, spec, LEASE);
      expect(await filter.mightContain(key, ['a@example.com'])).toBeNull();
    });

    it('has no false negatives and keeps request order', async () => {
      const filter = create();
      const key = freshKey();
      const members = emails('m', 5_000);
      await build(filter, key, members);
      const added = emails('later', 500);
      await filter.add(key, added);
      const check = await filter.mightContain(key, [...members, ...added]);
      expect(check?.tag).toBe('exact');
      expect(check?.mightContain.every(Boolean)).toBe(true);

      const mixed = await filter.mightContain(key, ['nobody-1@x.test', 'm7@example.com', 'nobody-2@x.test']);
      expect(mixed?.mightContain[1]).toBe(true);
      expect(mixed?.mightContain).toHaveLength(3);
    });

    it('stays within the target false-positive rate at capacity', async () => {
      const filter = create();
      const key = freshKey();
      const capacity = 20_000;
      await build(filter, key, emails('m', capacity), { capacity });
      const probes = emails('absent', 20_000);
      const check = await filter.mightContain(key, probes);
      const rate = check!.mightContain.filter(Boolean).length / probes.length;
      // 1% target; the standard error at 20k probes is 0.07 points.
      expect(rate).toBeLessThan(0.0125);
      const info = await filter.info(key);
      expect(info).toMatchObject({ capacity, errorRate: 0.01, tag: 'exact' });
      expect(info!.fillRatio).toBeGreaterThan(0.45);
      expect(info!.fillRatio).toBeLessThan(0.55);
    });

    it('never drops members past capacity', async () => {
      const filter = create();
      const key = freshKey();
      const members = emails('m', 3_000);
      await build(filter, key, members, { capacity: 1_000 });
      expect((await filter.mightContain(key, members))?.mightContain.every(Boolean)).toBe(true);
    });

    it('keeps members added concurrently with a rebuild, and drops removed ones', async () => {
      const filter = create();
      const key = freshKey();
      await build(filter, key, ['removed@example.com', 'kept@example.com']);
      const token = (await filter.beginRebuild(key, spec, LEASE))!;
      const during = emails('during', 400);
      await Promise.all([
        filter.addToRebuild(key, token, ['kept@example.com']),
        ...during.map((member) => filter.add(key, [member])),
      ]);
      // The old filter serves until the swap and sees the additions too.
      expect((await filter.mightContain(key, [...during, 'removed@example.com']))?.mightContain.every(Boolean)).toBe(true);
      const late = emails('late', 200);
      await Promise.all([filter.commitRebuild(key, token), ...late.map((member) => filter.add(key, [member]))]);
      const after = await filter.mightContain(key, [...during, ...late, 'kept@example.com']);
      expect(after?.mightContain.every(Boolean)).toBe(true);
      expect((await filter.mightContain(key, ['removed@example.com']))?.mightContain).toEqual([false]);
    });

    it('grants one rebuild per lease and refuses a superseded token', async () => {
      const filter = create();
      const key = freshKey();
      const first = (await filter.beginRebuild(key, spec, LEASE))!;
      expect(await filter.beginRebuild(key, spec, LEASE)).toBeNull();
      const second = (await filter.beginRebuild(key, spec, { leaseMs: 0 }))!;
      await expect(filter.addToRebuild(key, first, ['a'])).rejects.toBeInstanceOf(MembershipRebuildLostError);
      await expect(filter.commitRebuild(key, first)).rejects.toBeInstanceOf(MembershipRebuildLostError);
      await filter.abortRebuild(key, first);
      await filter.commitRebuild(key, second);
      expect((await filter.mightContain(key, ['a']))?.mightContain).toEqual([false]);
    });

    it('an aborted rebuild leaves the live filter serving', async () => {
      const filter = create();
      const key = freshKey();
      await build(filter, key, ['a']);
      const token = (await filter.beginRebuild(key, spec, LEASE))!;
      await filter.abortRebuild(key, token);
      await expect(filter.commitRebuild(key, token)).rejects.toBeInstanceOf(MembershipRebuildLostError);
      expect((await filter.mightContain(key, ['a']))?.mightContain).toEqual([true]);
    });

    it('tracks when it was synced', async () => {
      const filter = create();
      const key = freshKey();
      await build(filter, key, ['a']);
      await filter.markSynced(key, 1234);
      expect((await filter.mightContain(key, ['a']))?.syncedAt).toBe(1234);
      expect((await filter.info(key))?.syncedAt).toBe(1234);
    });
  });
}
