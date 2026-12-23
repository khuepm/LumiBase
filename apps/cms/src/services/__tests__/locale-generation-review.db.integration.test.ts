import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, items, localeGenerationJobs, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { MtProvider } from '../translation-memory';
import { DEFAULT_MT_QUOTA, MtQuotaError, withMtQuota } from '../mt-quota';
import { cancelLocaleJob, createLocaleJob, driveLocaleJob, getLocaleJob, runLocaleJobTick, type LocaleJobDeps } from '../locale-generation-service';

/**
 * Locale generator review follow-ups (security hardening, MT budget), REAL
 * PostgreSQL, in-memory providers:
 *
 *  A4  the tick picks one job per site before the batch limit, so a site with
 *      many jobs cannot keep every other site out.
 *  A5  a value that can never fit the budget is one failed value, not a
 *      failed job; over-long values are not sent at all.
 *  and: a paused job is cancelled at once; a paused chunk counts what it
 *       stored; unavailable accounting backs off.
 */

const A = 'site_locrev_a';
const B = 'site_locrev_b';

describe.skipIf(!hasDbIntegrationUrl)('locale generator review — DB integration', () => {
  let db: Database;
  let calls: Record<string, number>;

  const counting = (siteId: string): MtProvider => ({
    name: 'fake',
    translate: async ({ text, to }) => {
      calls[siteId] = (calls[siteId] ?? 0) + 1;
      return `${to}:${text}`;
    },
  });
  const deps = (overrides: Partial<LocaleJobDeps> = {}): LocaleJobDeps => ({
    db,
    providers: new Map(),
    providersForSite: async (siteId) => new Map([['fake', counting(siteId)]]),
    defaultProvider: 'fake',
    config: { chunkSize: 10, leaseMs: 60_000, maxCollections: 5 },
    ...overrides,
  });

  async function seed(siteId: string, titles: string[]) {
    const [posts] = await db.insert(collections).values({ siteId, name: 'posts' }).returning();
    await db.insert(fields).values({ siteId, collectionId: posts!.id, name: 'title', type: 'json', interface: 'translatable-text', translatable: true });
    if (titles.length > 0) {
      await db.insert(items).values(
        titles.map((title, i) => ({ id: `${siteId}_p${String(i).padStart(4, '0')}`, siteId, collectionId: posts!.id, data: { title: { en: title } } })),
      );
    }
  }
  const newJob = (siteId: string, locale = 'ja') =>
    createLocaleJob(db, siteId, { locale, sourceLocale: 'en', collections: ['posts'], includeUi: false }, null);

  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${A}, ${B})`);
  beforeAll(async () => {
    db = await connectDbIntegration('locale-generation-review');
  });
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    calls = {};
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: A, name: 'Review A' },
      { organizationId: org, id: B, name: 'Review B' },
    ]);
  });

  it('A4: a site with many due jobs takes one slot; another site is still served', async () => {
    await seed(A, ['a']);
    await seed(B, ['b']);
    // 22 locales: more due jobs on A than the tick batch (20), all older than B's.
    const locales = Array.from({ length: 22 }, (_, i) => `a${String.fromCharCode(97 + i)}`);
    for (const locale of locales) await newJob(A, locale);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const small = await newJob(B);
    await runLocaleJobTick(deps(), { budgetMs: 5_000 });
    expect((await getLocaleJob(db, B, small.id)).status).toBe('succeeded');
    // One A job ran in this tick, not the whole batch.
    expect(calls[A]).toBe(1);
  });

  it('round 2: one site whose job throws does not abort the tick for the others', async () => {
    await seed(A, ['a']);
    await seed(B, ['b']);
    await newJob(A);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const other = await newJob(B);
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      const tick = await runLocaleJobTick(deps({
        providersForSite: async (siteId) => {
          if (siteId === A) throw new Error('provider resolution exploded');
          return new Map([['fake', counting(siteId)]]);
        },
      }), { budgetMs: 5_000 });
      expect(tick.resumed).toBe(1);
    } finally {
      console.error = original;
    }
    expect((await getLocaleJob(db, B, other.id)).status).toBe('succeeded');
    expect(errors.length).toBeGreaterThan(0);
  });

  it('A5: a value that can never fit the budget fails alone; the job goes on', async () => {
    await seed(A, ['short one', 'x'.repeat(80), 'short two']);
    const job = await newJob(A);
    const cache = new MemoryCacheProvider();
    // Background share of 100 characters a day is 50: the 80-character value never fits.
    const budgeted = withMtQuota(counting(A), {
      cache, siteId: A, principal: null, quota: async () => ({ ...DEFAULT_MT_QUOTA, charsPerDay: 100 }),
    });
    const outcome = await driveLocaleJob(deps({ providersForSite: async () => new Map([['fake', budgeted]]) }), job.id, 10_000);
    expect(outcome).toBe('done');
    const done = await getLocaleJob(db, A, job.id);
    expect(done.status).toBe('succeeded');
    expect(done.counters).toMatchObject({ suggestions: 2, failed: 1 });
    expect(calls[A]).toBe(2);
  });

  it('A5: a value longer than one call may send is not sent', async () => {
    await seed(A, ['ok', 'y'.repeat(25_000)]);
    const job = await newJob(A);
    await driveLocaleJob(deps(), job.id, 10_000);
    const done = await getLocaleJob(db, A, job.id);
    expect(done.status).toBe('succeeded');
    expect(done.counters).toMatchObject({ suggestions: 1, failed: 1 });
    expect(calls[A]).toBe(1);
  });

  it('a paused chunk counts what it stored when it reruns, instead of skipping it', async () => {
    await seed(A, ['t0', 't1', 't2', 't3']);
    const job = await newJob(A);
    let n = 0;
    let refuseFrom = 3;
    const flaky: MtProvider = {
      name: 'fake',
      translate: async (input) => {
        n += 1;
        if (n >= refuseFrom) throw new MtQuotaError('MT_QUOTA_EXCEEDED', 'budget used up', 60);
        return counting(A).translate(input);
      },
    };
    const flakyDeps = deps({ providersForSite: async () => new Map([['fake', flaky]]) });
    expect(await driveLocaleJob(flakyDeps, job.id, 10_000)).toBe('deferred');
    refuseFrom = Infinity;
    await db.update(localeGenerationJobs).set({ leaseUntil: null }).where(eq(localeGenerationJobs.id, job.id));
    expect(await driveLocaleJob(flakyDeps, job.id, 10_000)).toBe('done');
    const done = await getLocaleJob(db, A, job.id);
    expect(done.counters).toMatchObject({ items: 4, suggestions: 4, fromMt: 4, skipped: 0, failed: 0 });
  });

  it('a paused job is cancelled at once, not when its lease runs out', async () => {
    await seed(A, ['t0']);
    const job = await newJob(A);
    const refusing: MtProvider = { name: 'fake', translate: async () => { throw new MtQuotaError('MT_QUOTA_EXCEEDED', 'used up', 3_000); } };
    expect(await driveLocaleJob(deps({ providersForSite: async () => new Map([['fake', refusing]]) }), job.id, 5_000)).toBe('deferred');
    const cancelled = await cancelLocaleJob(db, A, job.id);
    expect(cancelled.status).toBe('cancelled');
    expect((await getLocaleJob(db, A, job.id)).status).toBe('cancelled');
  });

  it('unavailable accounting backs off instead of retrying every minute', async () => {
    await seed(A, ['t0']);
    const job = await newJob(A);
    const down: MtProvider = { name: 'fake', translate: async () => { throw new MtQuotaError('MT_QUOTA_UNAVAILABLE', 'down'); } };
    const downDeps = deps({ providersForSite: async () => new Map([['fake', down]]) });
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      await db.update(localeGenerationJobs).set({ leaseUntil: null }).where(eq(localeGenerationJobs.id, job.id));
      const startedAt = Date.now();
      expect(await driveLocaleJob(downDeps, job.id, 5_000)).toBe('deferred');
      const [row] = await db.select({ leaseUntil: localeGenerationJobs.leaseUntil }).from(localeGenerationJobs).where(eq(localeGenerationJobs.id, job.id));
      waits.push(Math.round((row!.leaseUntil!.getTime() - startedAt) / 60_000));
    }
    expect(waits).toEqual([1, 2, 4]);
    // Progress resets the backoff.
    await db.update(localeGenerationJobs).set({ leaseUntil: null }).where(eq(localeGenerationJobs.id, job.id));
    await driveLocaleJob(deps(), job.id, 5_000);
    expect((await getLocaleJob(db, A, job.id)).cursor.deferrals).toBeUndefined();
  });
});
