import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { sites, translationMemory, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { matchTranslationMemory } from '../services/translation-memory-store';
import { newTmWorkBudget, TM_FUZZY_CELL_BUDGET } from '../services/translation-memory';
import { fullScanBest, mutate, rng, tmEntries, uiStrings } from '../services/__tests__/tm-fuzzy-recall.fixture';

/**
 * Fuzzy candidate selection against REAL PostgreSQL (security hardening
 * round 2, A-B1). Round 1 preselected 1,000 rows by `quality desc,
 * updatedAt desc` over the merged length range of every text of the
 * request, without an id tiebreak: a near match outside those 1,000 was never
 * compared, the choice was nondeterministic, and anyone who could create
 * entries could push older entries out by writing new ones.
 */
const SITE = 'tmrecall_site';
const THRESHOLD = 75;

describe.skipIf(!hasDbIntegrationUrl)('translation memory fuzzy recall (real PostgreSQL)', () => {
  let db: Database;

  const seed = async (sources: readonly string[], extra: Partial<typeof translationMemory.$inferInsert> = {}) => {
    const rows = sources.map((sourceText) => ({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText, targetText: `t:${sourceText}`, ...extra }));
    for (let i = 0; i < rows.length; i += 1_000) await db.insert(translationMemory).values(rows.slice(i, i + 1_000));
  };
  const lookup = (texts: string[], budget = newTmWorkBudget()) =>
    matchTranslationMemory(db, { siteId: SITE, from: 'en', to: 'vi', texts, threshold: THRESHOLD, budget });

  beforeAll(async () => {
    db = await connectDbIntegration('tm-fuzzy-recall');
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE, defaultLanguage: 'en' });
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE));
  });
  beforeEach(async () => {
    await db.delete(translationMemory).where(eq(translationMemory.siteId, SITE));
  });

  for (const size of [300, 1_000, 5_000]) {
    it(`${size} entries: one request of 100 near-miss texts finds what a full scan finds`, async () => {
      const sources = uiStrings(size, size + 11);
      await seed(sources);
      const entries = tmEntries(sources);
      const next = rng(size);
      const queries = Array.from({ length: 100 }, (_, i) =>
        mutate(sources[Math.floor(next() * sources.length)]!, i % 2 === 0 ? 'appended-word' : 'typo', next));
      const budget = newTmWorkBudget();
      const memory = await lookup(queries, budget);
      let eligible = 0;
      let found = 0;
      for (const query of queries) {
        const reference = fullScanBest(query, entries, THRESHOLD);
        if (reference < THRESHOLD) continue;
        eligible += 1;
        if (memory.match(query)?.score === reference) found += 1;
      }
      console.info(`[tm-recall-db] ${JSON.stringify({ size, eligible, found, recall: found / eligible, limited: memory.limited, cells: budget.cellsUsed, comparisons: budget.comparisons })}`);
      expect(eligible).toBeGreaterThan(60);
      expect(found).toBe(eligible);
      expect(memory.limited).toBe(false);
      expect(budget.cellsUsed).toBeLessThanOrEqual(TM_FUZZY_CELL_BUDGET);
    }, 120_000);
  }

  it('newer, higher-quality rows cannot push an older near match out, and the choice is deterministic', async () => {
    await seed(['Save all selected changes']);
    // 1,500 newer rows at quality 100 in the same length range, none similar.
    const flood = Array.from({ length: 1_500 }, (_, i) => `zzzz qqqq ${String(i).padStart(6, '0')} jjjjjjjjj`);
    await seed(flood, { quality: 100 });
    const query = 'Save all selected changes now';
    const first = await lookup([query]);
    expect(first.match(query)?.entry.targetText).toBe('t:Save all selected changes');
    const again = await lookup([query]);
    expect(again.match(query)?.entry.id).toBe(first.match(query)?.entry.id);
  }, 60_000);

  it('a flood closer in length than the near match makes the lookup report limited, never a silent miss', async () => {
    await seed(['Save all selected changes']);
    const query = 'Save all selected changes now';
    // 5,001 rows with exactly the query's length (closer than the real entry).
    const flood = Array.from({ length: 5_001 }, (_, i) => `qqqq wwww eeee ${String(i).padStart(14, '0')}`.slice(0, query.length));
    await seed(flood);
    const memory = await lookup([query]);
    expect(memory.limited).toBe(true);
  }, 60_000);

  it('a provider translation (source mt) is never a fuzzy candidate; an exact match still is', async () => {
    await seed(['Price: $10 per month'], { source: 'mt', provider: 'deepl', quality: 70 });
    const near = await lookup(['Price: $90 per month']);
    expect(near.match('Price: $90 per month')).toBeNull();
    const exact = await lookup(['Price: $10 per month']);
    expect(exact.match('Price: $10 per month')?.score).toBe(100);
    // Positive control: the same row written by a person is a fuzzy candidate.
    await seed(['Price: $20 per month'], { source: 'human' });
    expect((await lookup(['Price: $90 per month'])).match('Price: $90 per month')?.entry.sourceText).toBe('Price: $20 per month');
  });
});
