import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseResolver, DatabaseTarget } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { WorkerQueueResources } from '../../cloudflare-queue-common';
import { drainSiteJobs } from '../../cloudflare-queue-common';
import { dbClientOf } from '../../middleware/db';
import {
  backgroundTargets,
  databaseSeamEnabled,
  forEachSweepTarget,
  setDatabaseResolveTimeoutForTests,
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

  it('forEachSweepTarget runs nothing when targets() fails', async () => {
    registerPlatformSeams({ database: resolverWith(() => Promise.reject(new Error('x'))) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const work = vi.fn();
    await forEachSweepTarget(ctx, work);
    expect(work).not.toHaveBeenCalled();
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
