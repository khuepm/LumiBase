import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { sites, translationMemory, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { matchTranslationMemory } from '../services/translation-memory-store';
import { newTmWorkBudget, similarity, TM_FUZZY_CELL_BUDGET } from '../services/translation-memory';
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

  /**
   * Above the candidate limit (round 3). Selection is closest length first,
   * at most 5,000 rows per text (fewer when a request has many texts: each
   * text gets an equal share of the scan budget), so on a large memory of
   * short strings a near match can sit outside a text's candidates. That
   * recall is pinned here as measured, not implied, together with the
   * property that matters: a miss is never silent, the lookup reports
   * `limited`. Ids are fixed so the tie order (length, then age, then id)
   * and therefore the numbers are the same on every run.
   */
  const seedFixed = async (sources: readonly string[]) => {
    const rows = sources.map((sourceText, i) => ({
      id: `tmr_${String(i).padStart(6, '0')}`, siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText, targetText: `t:${sourceText}`,
    }));
    for (let i = 0; i < rows.length; i += 5_000) await db.insert(translationMemory).values(rows.slice(i, i + 5_000));
  };
  const nearMisses = (sources: readonly string[], count: number, seed: number) => {
    const next = rng(seed);
    return Array.from({ length: count }, () => mutate(sources[Math.floor(next() * sources.length)]!, 'appended-word', next));
  };

  // [memory size, texts, single-lookup floor (found/eligible), one-request floor (found/eligible)]
  const ceilings = [
    [20_000, 100, [42, 83], [27, 83]],
    [50_000, 50, [6, 40], [6, 40]],
  ] as const;
  for (const [size, count, single, batched] of ceilings) {
    it(`${size} entries (above the candidate limit): measured recall, and every miss reports limited`, async () => {
      const sources = uiStrings(size, size + 11);
      await seedFixed(sources);
      const entries = tmEntries(sources);
      const queries = nearMisses(sources, count, size);
      const references = queries.map((query) => fullScanBest(query, entries, THRESHOLD));
      const eligible = references.filter((r) => r >= THRESHOLD).length;

      // One text per request: `limited` is that text's own report.
      let found = 0;
      const silent: string[] = [];
      for (const [i, query] of queries.entries()) {
        if (references[i]! < THRESHOLD) continue;
        const memory = await lookup([query]);
        if (memory.match(query)?.score === references[i]) found += 1;
        else if (!memory.limited) silent.push(query);
      }
      // All texts in one request: they share the scan budget, so each gets fewer candidates.
      const together = await lookup(queries);
      const foundTogether = queries.filter((query, i) => references[i]! >= THRESHOLD && together.match(query)?.score === references[i]).length;
      console.info(`[tm-recall-db] ${JSON.stringify({ size, texts: count, eligible, single: found, oneRequest: foundTogether, limited: together.limited })}`);

      expect(eligible).toBe(single[1]);
      expect(found).toBeGreaterThanOrEqual(single[0]);
      expect(foundTogether).toBeGreaterThanOrEqual(batched[0]);
      expect(silent).toEqual([]);
      if (foundTogether < eligible) expect(together.limited).toBe(true);
    }, 120_000);
  }

  it('5,000 entries, one request of 500 texts: the per-text share shrinks, recall is measured, the miss is reported', async () => {
    const sources = uiStrings(5_000, 5_011);
    await seedFixed(sources);
    const entries = tmEntries(sources);
    const queries = nearMisses(sources, 500, 5_000);
    const references = queries.map((query) => fullScanBest(query, entries, THRESHOLD));
    const memory = await lookup(queries);
    const eligible = references.filter((r) => r >= THRESHOLD).length;
    const found = queries.filter((query, i) => references[i]! >= THRESHOLD && memory.match(query)?.score === references[i]).length;
    console.info(`[tm-recall-db] ${JSON.stringify({ size: 5_000, texts: 500, eligible, oneRequest: found, limited: memory.limited })}`);
    expect(eligible).toBe(351);
    expect(found).toBeGreaterThanOrEqual(95);
    expect(memory.limited).toBe(true);
  }, 120_000);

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

  it('the length window counts code points, as char_length does: an emoji-heavy near match is found (round 3)', async () => {
    const entry = `${'\u{1F389}'.repeat(10)} Party`;
    await seed([entry]);
    const query = `${'\u{1F389}'.repeat(11)} Party`;
    expect(similarity(query, entry)).toBeGreaterThanOrEqual(THRESHOLD);
    expect((await lookup([query])).match(query)?.entry.sourceText).toBe(entry);
  });

  it('the length window rounds like similarity: a match of exactly the threshold at the edge is loaded (round 3)', async () => {
    // 41 of 55 characters: 74.5% rounds to 75, which similarity accepts.
    const entry = 'Save all selected changes to this folder.';
    await seed([entry]);
    const query = `${entry} Try again now`;
    expect([entry.length, query.length]).toEqual([41, 55]);
    expect(similarity(query, entry)).toBe(THRESHOLD);
    expect((await lookup([query])).match(query)?.score).toBe(THRESHOLD);
  });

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
