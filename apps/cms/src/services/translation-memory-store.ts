/**
 * Translation memory reads and writes with a bounded cost per request
 * (security hardening, TM work bound).
 *
 * Every caller used to load the whole memory of a language pair and compare
 * the text with every row by edit distance. A site with a few thousand long
 * rows made one request compute for seconds, synchronously, on the shared
 * event loop. Now:
 *
 *   1. Exact matches come from SQL equality, for every text of the request
 *      in one query, site-scoped. They need no edit distance at all.
 *   2. Fuzzy candidates come from one site-scoped query that only takes rows
 *      whose length can reach the threshold, no longer than
 *      `TM_FUZZY_MAX_CHARS`, at most {@link TM_MAX_FUZZY_ROWS} rows, and
 *      without their (unbounded) target text.
 *   3. Comparisons are capped per text (`TM_FUZZY_MAX_COMPARISONS`) and in
 *      total per request (`TM_FUZZY_CELL_BUDGET`); past that only exact
 *      matches count and the lookup reports `limited`.
 *   4. Writes stop at a per-site row cap (`TM_MAX_ENTRIES_PER_SITE`).
 *
 * No migration: the existing `tm_site_pair_idx` (site, source, target) narrows
 * every query to one site's pair, and the row cap bounds what is left.
 */
import { translationMemory, type Database } from '@lumibase/database';
import { and, count, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { readBound } from './decision-provider';
import {
  TM_FUZZY_MAX_CHARS,
  bestMatch,
  effectiveTmThreshold,
  newTmWorkBudget,
  type TmEntry,
  type TmLookup,
  type TmMatch,
  type TmWorkBudget,
} from './translation-memory';

/** Fuzzy candidate rows one request loads at most. */
export const TM_MAX_FUZZY_ROWS = 1_000;
/** Default rows a site's translation memory may hold. */
export const TM_DEFAULT_MAX_ENTRIES_PER_SITE = 50_000;
/** Texts per exact-match query. */
const EXACT_CHUNK = 100;

export function tmEntryCapFromEnv(env: Readonly<Record<string, unknown>> | undefined): number {
  const raw = env?.['TM_MAX_ENTRIES_PER_SITE'];
  return readBound(typeof raw === 'string' ? raw : undefined, TM_DEFAULT_MAX_ENTRIES_PER_SITE, 0, 10_000_000, 'TM_MAX_ENTRIES_PER_SITE');
}

export interface TmMatches extends TmLookup {
  /** A comparison was skipped for the work bound: a fuzzy match may have been missed. */
  readonly limited: boolean;
  readonly threshold: number;
}

/** Merges `[lo, hi]` ranges that touch or overlap. */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges.filter(([lo, hi]) => lo <= hi).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [lo, hi] of sorted) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}

/**
 * Matches every text of one request against the site's memory for the pair,
 * within the work bound. Call once per request (or locale chunk) with all of
 * its texts; `match` is then synchronous and free.
 */
export async function matchTranslationMemory(
  db: Database,
  input: { siteId: string; from: string; to: string; texts: readonly string[]; threshold?: number; budget?: TmWorkBudget },
): Promise<TmMatches> {
  const threshold = effectiveTmThreshold(input.threshold);
  const budget = input.budget ?? newTmWorkBudget();
  const texts = [...new Set(input.texts.filter((text) => text.length > 0))];
  const pair = and(
    eq(translationMemory.siteId, input.siteId),
    eq(translationMemory.sourceLang, input.from),
    eq(translationMemory.targetLang, input.to),
  );
  const toEntry = (r: { id: string; sourceText: string; targetText: string; quality: number; context: string | null }): TmEntry => ({
    id: r.id, sourceText: r.sourceText, targetText: r.targetText, quality: r.quality, context: r.context,
  });

  // 1. Exact matches: SQL equality, best quality then newest first.
  const exact = new Map<string, TmEntry>();
  for (let i = 0; i < texts.length; i += EXACT_CHUNK) {
    const chunk = texts.slice(i, i + EXACT_CHUNK);
    // One row per text (DISTINCT ON), so duplicates of one text cannot crowd out another.
    const rows = await db
      .selectDistinctOn([translationMemory.sourceText], {
        id: translationMemory.id,
        sourceText: translationMemory.sourceText,
        targetText: translationMemory.targetText,
        quality: translationMemory.quality,
        context: translationMemory.context,
      })
      .from(translationMemory)
      .where(and(pair, inArray(translationMemory.sourceText, chunk)))
      .orderBy(translationMemory.sourceText, desc(translationMemory.quality), desc(translationMemory.updatedAt));
    for (const row of rows) if (!exact.has(row.sourceText)) exact.set(row.sourceText, toEntry(row));
  }

  // 2. Fuzzy candidates: only lengths that can reach the threshold, bounded rows, no target text.
  const fuzzyTexts = texts.filter((text) => !exact.has(text) && text.length <= TM_FUZZY_MAX_CHARS);
  const ratio = threshold / 100;
  const ranges = mergeRanges(
    fuzzyTexts.map((text): [number, number] => [Math.ceil(text.length * ratio), Math.min(TM_FUZZY_MAX_CHARS, Math.floor(text.length / ratio))]),
  );
  let candidates: Array<Omit<TmEntry, 'targetText'>> = [];
  if (ranges.length > 0) {
    const lengthOk: SQL[] = ranges.map(([lo, hi]) => sql`char_length(${translationMemory.sourceText}) between ${lo} and ${hi}`);
    const rows = await db
      .select({
        id: translationMemory.id,
        sourceText: translationMemory.sourceText,
        quality: translationMemory.quality,
        context: translationMemory.context,
      })
      .from(translationMemory)
      .where(and(pair, or(...lengthOk)))
      .orderBy(desc(translationMemory.quality), desc(translationMemory.updatedAt))
      .limit(TM_MAX_FUZZY_ROWS + 1);
    if (rows.length > TM_MAX_FUZZY_ROWS) budget.limited = true;
    candidates = rows.slice(0, TM_MAX_FUZZY_ROWS);
  }

  // 3. Bounded comparisons; targets fetched for the winners only.
  const fuzzy = new Map<string, { id: string; score: number; quality: number; context: string | null; sourceText: string }>();
  const asEntries = candidates.map((c) => ({ ...c, targetText: '' }));
  for (const text of fuzzyTexts) {
    const hit = bestMatch(text, asEntries, threshold, budget);
    if (hit) fuzzy.set(text, { id: hit.entry.id, score: hit.score, quality: hit.entry.quality, context: hit.entry.context ?? null, sourceText: hit.entry.sourceText });
  }
  const targets = new Map<string, string>();
  const ids = [...new Set([...fuzzy.values()].map((hit) => hit.id))];
  for (let i = 0; i < ids.length; i += EXACT_CHUNK) {
    const rows = await db
      .select({ id: translationMemory.id, targetText: translationMemory.targetText })
      .from(translationMemory)
      .where(and(eq(translationMemory.siteId, input.siteId), inArray(translationMemory.id, ids.slice(i, i + EXACT_CHUNK))));
    for (const row of rows) targets.set(row.id, row.targetText);
  }

  const result = new Map<string, TmMatch>();
  for (const [text, entry] of exact) result.set(text, { entry, score: 100 });
  for (const [text, hit] of fuzzy) {
    const targetText = targets.get(hit.id);
    if (targetText === undefined) continue; // deleted meanwhile
    result.set(text, { entry: { id: hit.id, sourceText: hit.sourceText, targetText, quality: hit.quality, context: hit.context }, score: hit.score });
  }
  return {
    threshold,
    get limited() {
      return budget.limited;
    },
    match: (text) => result.get(text) ?? null,
  };
}

export type TmInsert = Omit<typeof translationMemory.$inferInsert, 'siteId' | 'id' | 'createdAt' | 'updatedAt' | 'hits'>;

/**
 * Inserts entries up to the site's row cap. Returns how many were written
 * and how many the cap dropped (never silently: callers report it). The cap
 * is checked before the insert, so concurrent writers can overshoot it by at
 * most one batch each.
 */
export async function insertTmEntries(
  db: Database,
  siteId: string,
  rows: readonly TmInsert[],
  cap: number,
): Promise<{ inserted: number; dropped: number }> {
  if (rows.length === 0) return { inserted: 0, dropped: 0 };
  const [current] = await db.select({ n: count() }).from(translationMemory).where(eq(translationMemory.siteId, siteId));
  const room = Math.max(0, cap - Number(current?.n ?? 0));
  const take = rows.slice(0, room);
  if (take.length > 0) await db.insert(translationMemory).values(take.map((row) => ({ ...row, siteId })));
  return { inserted: take.length, dropped: rows.length - take.length };
}

/** Whether the site's memory has room for one more entry. */
export async function tmHasRoom(db: Database, siteId: string, cap: number): Promise<boolean> {
  const [current] = await db.select({ n: count() }).from(translationMemory).where(eq(translationMemory.siteId, siteId));
  return Number(current?.n ?? 0) < cap;
}
