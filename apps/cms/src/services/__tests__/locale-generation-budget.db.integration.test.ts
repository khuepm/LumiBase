import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, items, localeGenerationJobs, sites, translationSuggestions, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { MtProvider } from '../translation-memory';
import { MtQuotaError } from '../mt-quota';
import { createLocaleJob, driveLocaleJob, getLocaleJob, runLocaleJobTick, type LocaleJobDeps } from '../locale-generation-service';

/**
 * Locale generator spend (security hardening, MT budget), REAL PostgreSQL.
 * The provider is an in-memory fake that counts calls per site.
 *
 *  - A value that already has a suggestion (pending or rejected) is not paid
 *    for again by a later job: the insert would be dropped anyway.
 *  - A budget refusal pauses the job without moving its cursor and without a
 *    tight loop; the next tick resumes it.
 *  - The minute tick shares its time between sites instead of giving the
 *    oldest job all of it.
 */

const A = 'site_locbud_a';
const B = 'site_locbud_b';

describe.skipIf(!hasDbIntegrationUrl)('locale generator budget — DB integration', () => {
  let db: Database;
  let calls: Record<string, number>;
  let refuse: boolean;
  let delayMs: number;

  const provider = (siteId: string): MtProvider => ({
    name: 'fake',
    translate: async ({ text, to }) => {
      if (refuse) throw new MtQuotaError('MT_QUOTA_EXCEEDED', 'budget used up', 60);
      calls[siteId] = (calls[siteId] ?? 0) + 1;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return `${to}:${text}`;
    },
  });
  const deps = (): LocaleJobDeps => ({
    db,
    providers: new Map(),
    providersForSite: async (siteId) => new Map([['fake', provider(siteId)]]),
    defaultProvider: 'fake',
    config: { chunkSize: 2, leaseMs: 60_000, maxCollections: 5 },
  });

  async function seed(siteId: string, count: number) {
    const [posts] = await db.insert(collections).values({ siteId, name: 'posts' }).returning();
    await db.insert(fields).values({ siteId, collectionId: posts!.id, name: 'title', type: 'json', interface: 'translatable-text', translatable: true });
    await db.insert(items).values(
      Array.from({ length: count }, (_, i) => ({
        id: `${siteId}_p${String(i).padStart(4, '0')}`,
        siteId,
        collectionId: posts!.id,
        data: { title: { en: `Title ${i}` } },
      })),
    );
  }

  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${A}, ${B})`);
  beforeAll(async () => {
    db = await connectDbIntegration('locale-generation-budget');
  });
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    calls = {};
    refuse = false;
    delayMs = 0;
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: A, name: 'Budget A' },
      { organizationId: org, id: B, name: 'Budget B' },
    ]);
  });

  const newJob = (siteId: string) => createLocaleJob(db, siteId, { locale: 'ja', sourceLocale: 'en', collections: ['posts'], includeUi: false }, null);

  it('does not pay again for values that already have a suggestion', async () => {
    await seed(A, 6);
    const first = await newJob(A);
    expect(await driveLocaleJob(deps(), first.id, 10_000)).toBe('done');
    expect(calls[A]).toBe(6);
    // A reviewer rejects one; nobody approves the rest. Running the job again
    // used to translate all six again and drop every result on the unique index.
    await db.update(translationSuggestions).set({ status: 'rejected' }).where(eq(translationSuggestions.itemId, `${A}_p0000`));
    const second = await newJob(A);
    expect(await driveLocaleJob(deps(), second.id, 10_000)).toBe('done');
    expect(calls[A]).toBe(6);
    expect((await getLocaleJob(db, A, second.id)).counters).toMatchObject({ suggestions: 0, fromMt: 0, skipped: 6 });
  });

  it('positive control: a value added after the first job is translated by the next one', async () => {
    await seed(A, 2);
    const first = await newJob(A);
    await driveLocaleJob(deps(), first.id, 10_000);
    const [posts] = await db.select({ id: collections.id }).from(collections).where(eq(collections.siteId, A));
    await db.insert(items).values({ id: `${A}_p9999`, siteId: A, collectionId: posts!.id, data: { title: { en: 'New' } } });
    const second = await newJob(A);
    await driveLocaleJob(deps(), second.id, 10_000);
    expect(calls[A]).toBe(3);
  });

  it('a budget refusal pauses the job: one refused call, cursor kept, resumed later', async () => {
    await seed(A, 4);
    const job = await newJob(A);
    refuse = true;
    let refusedCalls = 0;
    const counting: LocaleJobDeps = {
      ...deps(),
      providersForSite: async () => new Map([['fake', {
        name: 'fake',
        translate: async (input) => {
          if (refuse) refusedCalls += 1;
          return provider(A).translate(input);
        },
      } satisfies MtProvider]]),
    };
    const started = Date.now();
    const outcome = await driveLocaleJob(counting, job.id, 3_000);
    // No tight loop against a refusing budget for the whole drive budget.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(outcome).toBe('deferred');
    expect(refusedCalls).toBe(1);
    const paused = await getLocaleJob(db, A, job.id);
    expect(paused.status).toBe('running');
    expect(paused.cursor).toMatchObject({ phase: 'items', collectionIndex: 0, afterId: null });
    expect(paused.counters.failed).toBe(0);

    // The budget resets; the tick picks the job up and finishes all four.
    refuse = false;
    await db.update(localeGenerationJobs).set({ leaseUntil: null }).where(eq(localeGenerationJobs.id, job.id));
    await runLocaleJobTick(counting, { budgetMs: 10_000 });
    const done = await getLocaleJob(db, A, job.id);
    expect(done.status).toBe('succeeded');
    expect(done.counters.suggestions).toBe(4);
  });

  it('the tick shares its time between sites instead of giving the oldest job all of it', async () => {
    await seed(A, 400);
    await seed(B, 2);
    const big = await newJob(A);
    // B's job is newer: oldest-first used to spend the whole tick on A.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const small = await newJob(B);
    delayMs = 5;
    await runLocaleJobTick(deps(), { budgetMs: 1_000 });
    expect((await getLocaleJob(db, B, small.id)).status).toBe('succeeded');
    expect(calls[B]).toBe(2);
    // A still progressed, and is not finished in one tick.
    expect(calls[A]).toBeGreaterThan(0);
    expect((await getLocaleJob(db, A, big.id)).status).not.toBe('succeeded');
  });
});
