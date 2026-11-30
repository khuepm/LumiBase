import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseResolver, DatabaseTarget, TargetLease } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { WorkerQueueResources } from '../../cloudflare-queue-common';
import { drainSiteJobs } from '../../cloudflare-queue-common';
import { dbClientOf } from '../../middleware/db';
import {
  acquireTargetLease,
  backgroundTargets,
  databaseSeamEnabled,
  forEachSweepTarget,
  targetRequiresFencing,
  setDatabaseResolveTimeoutForTests,
  SweepIncomplete,
  validateDatabaseRoute,
} from '../database';
import { platform, registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import type { CmsSeamContext } from '../types';

/**
 * Database resolver seam — registration, background targets (scheduled
 * sweeps) and per-message routing of queue consumers.
 */

const ctx: CmsSeamContext = { runtime: {} as RuntimeContext, requestId: null };

function target(id: string): DatabaseTarget & { conn: { label: string } } {
  const conn = Object.assign(() => undefined, { label: id, options: { parsers: {}, serializers: {} } });
  return { id, conn, connection: () => conn, hasSystemConnection: () => false };
}

function resolverWith(targets: DatabaseResolver<RuntimeContext>['targets']): DatabaseResolver<RuntimeContext> {
  return { resolve: () => Promise.reject(new Error('unused')), targets };
}

afterEach(() => {
  resetPlatformSeamsForTests();
  setDatabaseResolveTimeoutForTests();
  vi.restoreAllMocks();
});

describe('registration', () => {
  it('is off by default, and the placeholder refuses rather than routes', async () => {
    expect(databaseSeamEnabled()).toBe(false);
    await expect(platform().database.resolve(ctx, { siteId: 's', organizationId: null }, null)).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
    });
    expect(await platform().database.targets(ctx)).toEqual([]);
  });

  it('refuses a resolver without resolve/targets, or with a non-function guard, at boot', () => {
    expect(() => registerPlatformSeams({ database: {} as DatabaseResolver<RuntimeContext> })).toThrow(/resolve\(\)/);
    resetPlatformSeamsForTests();
    expect(() =>
      registerPlatformSeams({ database: { resolve: async () => null } as unknown as DatabaseResolver<RuntimeContext> }),
    ).toThrow(/targets\(\)/);
    resetPlatformSeamsForTests();
    expect(() =>
      registerPlatformSeams({
        database: { ...resolverWith(async () => []), guardWrite: 'yes' } as unknown as DatabaseResolver<RuntimeContext>,
      }),
    ).toThrow(/guardWrite/);
    resetPlatformSeamsForTests();
    expect(() =>
      registerPlatformSeams({
        database: { ...resolverWith(async () => []), leaseTarget: {} } as unknown as DatabaseResolver<RuntimeContext>,
      }),
    ).toThrow(/leaseTarget/);
    expect(databaseSeamEnabled()).toBe(false);
  });

  it('validateDatabaseRoute accepts a well-formed route and nothing else', () => {
    const t = target('a');
    expect(validateDatabaseRoute({ target: t, generation: null, fencing: 'none' }).target).toBe(t);
    for (const bad of [null, undefined, 1, {}, { target: t }, { target: t, generation: 1 }, { target: { id: '' }, generation: 1, fencing: 'none' }]) {
      expect(() => validateDatabaseRoute(bad)).toThrow();
    }
  });
});

describe('backgroundTargets (scheduled work)', () => {
  it('keeps valid targets only, deduplicated by id (first wins)', async () => {
    const a = target('a');
    const a2 = target('a');
    const b = target('b');
    registerPlatformSeams({ database: resolverWith(async () => [a, a2, { id: 'broken' } as unknown as DatabaseTarget, b]) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await backgroundTargets(ctx)).toEqual([a, b]);
  });

  it.each([
    ['an empty list', () => Promise.resolve([])],
    ['a throw', () => Promise.reject(new Error('catalog down'))],
    ['a non-array', () => Promise.resolve(null as unknown as DatabaseTarget[])],
  ])('%s → no target (never the runtime database)', async (_name, targets) => {
    registerPlatformSeams({ database: resolverWith(targets) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await backgroundTargets(ctx)).toEqual([]);
  });

  it('a targets() that never answers times out → no target', async () => {
    setDatabaseResolveTimeoutForTests(20);
    registerPlatformSeams({ database: resolverWith(() => new Promise(() => undefined)) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await backgroundTargets(ctx)).toEqual([]);
  });

  it('forEachSweepTarget runs once per target on its system connection and survives a failing target', async () => {
    const a = target('a');
    const b = target('b');
    registerPlatformSeams({ database: resolverWith(async () => [a, b, a]) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    await forEachSweepTarget(ctx, (db, t) => {
      seen.push(`${t.id}:${(dbClientOf(db) as { label: string }).label}`);
      if (t.id === 'a') throw new Error('sweep failed');
    });
    expect(seen).toEqual(['a:a', 'b:b']);
  });

  it('forEachSweepTarget with failOnError visits every target, then rejects naming the failed ones', async () => {
    const a = target('a');
    const b = target('b');
    registerPlatformSeams({ database: resolverWith(async () => [a, b]) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    const run = forEachSweepTarget(
      ctx,
      (_db, t) => {
        seen.push(t.id);
        if (t.id === 'a') throw new Error('sweep failed');
      },
      { failOnError: true },
    );
    await expect(run).rejects.toBeInstanceOf(SweepIncomplete);
    await expect(run).rejects.toMatchObject({ failedTargets: ['a'] });
    expect(seen).toEqual(['a', 'b']);
  });

  it('forEachSweepTarget with failOnError rejects when targets() fails, and resolves when all succeed', async () => {
    registerPlatformSeams({ database: resolverWith(() => Promise.reject(new Error('x'))) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(forEachSweepTarget(ctx, vi.fn(), { failOnError: true })).rejects.toBeInstanceOf(SweepIncomplete);
    resetPlatformSeamsForTests();
    registerPlatformSeams({ database: resolverWith(async () => [target('a')]) });
    await expect(forEachSweepTarget(ctx, vi.fn(), { failOnError: true })).resolves.toBeUndefined();
  });

  it('forEachSweepTarget runs nothing when targets() fails', async () => {
    registerPlatformSeams({ database: resolverWith(() => Promise.reject(new Error('x'))) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const work = vi.fn();
    await forEachSweepTarget(ctx, work);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('scheduled sweeps and fencing (target leases)', () => {
  function fenced(id: string, fencing?: 'required' | 'none'): DatabaseTarget & { conn: { label: string } } {
    const t = target(id);
    return fencing ? { ...t, fencing } : t;
  }
  const guard = async () => undefined;

  it('a target with an invalid fencing value is malformed and skipped', async () => {
    const ok = target('ok');
    const bad = { ...target('bad'), fencing: 'maybe' } as unknown as DatabaseTarget;
    registerPlatformSeams({ database: resolverWith(async () => [bad, ok]) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await backgroundTargets(ctx)).toEqual([ok]);
  });

  it('targetRequiresFencing: the target says so, or else the resolver fences requests', () => {
    registerPlatformSeams({ database: resolverWith(async () => []) });
    expect(targetRequiresFencing(fenced('a'))).toBe(false);
    expect(targetRequiresFencing(fenced('a', 'required'))).toBe(true);
    resetPlatformSeamsForTests();
    registerPlatformSeams({ database: { ...resolverWith(async () => []), guardWrite: guard } });
    expect(targetRequiresFencing(fenced('a'))).toBe(true);
    expect(targetRequiresFencing(fenced('a', 'none'))).toBe(false);
  });

  it('refuses to sweep a fenced target when the resolver has no leaseTarget, and still sweeps the others', async () => {
    const strict = fenced('strict', 'required');
    const open = fenced('open', 'none');
    registerPlatformSeams({ database: resolverWith(async () => [strict, open]) });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    await forEachSweepTarget(ctx, (_db, t) => {
      seen.push(t.id);
    });
    expect(seen).toEqual(['open']);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('scheduled work failed on a database target'),
      expect.objectContaining({ target: 'strict' }),
    );
  });

  it('a resolver with guards but no leaseTarget gets no unguarded sweep on targets that do not opt out', async () => {
    const a = fenced('a');
    registerPlatformSeams({ database: { ...resolverWith(async () => [a]), guardWrite: guard, guardRead: guard } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const work = vi.fn();
    await forEachSweepTarget(ctx, work);
    expect(work).not.toHaveBeenCalled();
  });

  it('holds the lease for the whole sweep on each target and releases it after, even when the work fails', async () => {
    const a = fenced('a', 'required');
    const b = fenced('b', 'required');
    const events: string[] = [];
    const leaseTarget = vi.fn(async (_ctx: unknown, t: DatabaseTarget) => {
      events.push(`lease:${t.id}`);
      return {
        release: async () => {
          events.push(`release:${t.id}`);
        },
      };
    });
    registerPlatformSeams({ database: { ...resolverWith(async () => [a, b]), leaseTarget } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await forEachSweepTarget(ctx, async (_db, t) => {
      await Promise.resolve();
      events.push(`work:${t.id}`);
      if (t.id === 'a') throw new Error('sweep failed');
    });
    expect(events).toEqual(['lease:a', 'work:a', 'release:a', 'lease:b', 'work:b', 'release:b']);
    expect(leaseTarget.mock.calls.map(([c]) => c)).toEqual([ctx, ctx]);
  });

  it('a refused lease (cutover under way) skips that target only', async () => {
    const a = fenced('a', 'required');
    const b = fenced('b', 'required');
    const leaseTarget = async (_ctx: unknown, t: DatabaseTarget) => {
      if (t.id === 'a') throw new Error('target a is draining');
      return { release: async () => undefined };
    };
    registerPlatformSeams({ database: { ...resolverWith(async () => [a, b]), leaseTarget } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    await forEachSweepTarget(ctx, (_db, t) => {
      seen.push(t.id);
    });
    expect(seen).toEqual(['b']);
  });

  it('a lease without release, or one that times out, skips the target; a late lease is released', async () => {
    const a = fenced('a', 'required');
    const work = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    registerPlatformSeams({
      database: { ...resolverWith(async () => [a]), leaseTarget: async () => ({}) as unknown as TargetLease },
    });
    await forEachSweepTarget(ctx, work);
    expect(work).not.toHaveBeenCalled();

    resetPlatformSeamsForTests();
    setDatabaseResolveTimeoutForTests(20);
    const lateRelease = vi.fn(async () => undefined);
    registerPlatformSeams({
      database: {
        ...resolverWith(async () => [a]),
        leaseTarget: () => new Promise((resolve) => setTimeout(() => resolve({ release: lateRelease }), 60)),
      },
    });
    await forEachSweepTarget(ctx, work);
    expect(work).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lateRelease).toHaveBeenCalledTimes(1));
  });

  it('acquireTargetLease needs nothing for an unfenced target without leaseTarget', async () => {
    registerPlatformSeams({ database: resolverWith(async () => []) });
    await expect(acquireTargetLease(ctx, fenced('a', 'none'))).resolves.toBeNull();
    await expect(acquireTargetLease(ctx, fenced('a', 'required'))).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
  });
});

describe('drainSiteJobs (Workers queue consumers)', () => {
  function message(body: unknown, id: string) {
    return { id, body, ack: vi.fn(), retry: vi.fn() } as unknown as Message<unknown> & {
      ack: ReturnType<typeof vi.fn>;
      retry: ReturnType<typeof vi.fn>;
    };
  }
  const batch = { queue: 'q' } as MessageBatch<unknown>;
  const parse = (body: unknown) => body as { id: string; jobName: string; data: { siteId: string } };

  it('without a resolver: registers the batch db once', async () => {
    const shared = { marker: 'shared' } as unknown as WorkerQueueResources['db'] & object;
    const resources = { db: shared, dbForSite: vi.fn(), runtime: {}, workerEnv: {} } as unknown as WorkerQueueResources;
    const register = vi.fn();
    const handle = vi.fn(async () => undefined);
    const m1 = message({ id: '1', jobName: 'j', data: { siteId: 'a' } }, 'm1');
    const m2 = message({ id: '2', jobName: 'j', data: { siteId: 'b' } }, 'm2');
    await drainSiteJobs(batch, [m1, m2], resources, register, handle, parse, 't');
    expect(register.mock.calls).toEqual([[shared]]);
    expect(resources.dbForSite).not.toHaveBeenCalled();
    expect(m1.ack).toHaveBeenCalled();
    expect(m2.ack).toHaveBeenCalled();
  });

  it("with a resolver: registers each message's site db before handling it; a routing failure retries", async () => {
    const dbForSite = vi.fn(async (siteId: string) => {
      if (siteId === 'down') throw new Error('unavailable');
      return { site: siteId } as never;
    });
    const resources = { db: null, dbForSite, runtime: {}, workerEnv: {} } as unknown as WorkerQueueResources;
    const order: string[] = [];
    const register = vi.fn((db: unknown) => void order.push(`register:${(db as { site: string }).site}`));
    const handle = vi.fn(async (job: { data: { siteId: string } }) => void order.push(`handle:${job.data.siteId}`));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ma = message({ id: '1', jobName: 'j', data: { siteId: 'a' } }, 'm1');
    const mdown = message({ id: '2', jobName: 'j', data: { siteId: 'down' } }, 'm2');
    const mb = message({ id: '3', jobName: 'j', data: { siteId: 'b' } }, 'm3');
    await drainSiteJobs(batch, [ma, mdown, mb], resources, register, handle, parse, 't');
    expect(order).toEqual(['register:a', 'handle:a', 'register:b', 'handle:b']);
    expect(mdown.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(mdown.ack).not.toHaveBeenCalled();
    expect(ma.ack).toHaveBeenCalled();
    expect(mb.ack).toHaveBeenCalled();
  });
});
