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
 *   2. Fuzzy candidates are chosen PER TEXT (round 2, A-B1), in one
 *      site-scoped LATERAL query per chunk of texts: only rows whose length
 *      can reach the threshold, closest length first, then oldest, then id
 *      (deterministic; a burst of new rows loses ties to established ones).
 *      Each text may load at most {@link TM_FUZZY_ROWS_PER_TEXT} rows and an
 *      equal share of {@link TM_FUZZY_SCAN_CHARS}; a text whose candidates
 *      did not all fit reports `limited`, so flooding the memory can make a
 *      lookup incomplete but never silently. Target texts are not loaded.
 *      This is a cut-off, not a similarity search: when more rows than a
 *      text's candidate limit sit closer in length than its near match, the
 *      match is missed (reported `limited`). On short UI strings that starts
 *      above about 5,000 entries; recall at 20,000 and 50,000 entries is
 *      measured in `tm-fuzzy-recall.db.integration.test.ts`. An indexed
 *      similarity search (pg_trgm) is the follow-up.
 *      Machine-translation rows (`source = 'mt'`) are never fuzzy
 *      candidates: an unreviewed provider answer served for a NEAR match
 *      returns "$10 per month" for "$90 per month".
 *   3. `bestMatch` ranks those candidates by a cheap upper bound and spends
 *      edit distance best-first within the cell budget (per text and per
 *      request); past it only exact matches count and the lookup reports
 *      `limited`.
 *   4. Writes stop at a per-site row cap (`TM_MAX_ENTRIES_PER_SITE`).
 *
 * No migration: the existing `tm_site_pair_idx` (site, source, target) narrows
 * every query to one site's pair, and the row cap bounds what is left.
 */
import { translationMemory, type Database } from '@lumibase/database';
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { readBound } from './decision-provider';
import {
  TM_FUZZY_MAX_CHARS,
  bestMatch,
  codePointLength,
  lengthCeiling,
  effectiveTmThreshold,
  newTmWorkBudget,
  type TmEntry,
  type TmLookup,
  type TmMatch,
  type TmWorkBudget,
} from './translation-memory';

/** Fuzzy candidate rows one text loads at most. */
export const TM_FUZZY_ROWS_PER_TEXT = 5_000;
/**
 * Candidate characters one request may rank, summed over its texts (each
 * text an equal share). Ranking is O(length) per candidate, so this bounds
 * that CPU (16M character steps is tens of milliseconds) and, because rows
 * shared by several texts are sent once, the rows loaded too.
 */
export const TM_FUZZY_SCAN_CHARS = 16_000_000;
/** Texts per fuzzy-candidate query. */
const FUZZY_CHUNK = 50;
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

/**
 * Candidate lengths (code points) that can still reach `threshold` against a
 * text of `len` code points (round 3): the same formula and rounding as
 * `similarity` ({@link lengthCeiling}), so a match of exactly the threshold
 * at the edge of the window is loaded. `ceil(len · t)` dropped 41 of 55
 * characters at 75, which `similarity` rounds up to 75.
 */
export function tmLengthWindow(len: number, threshold: number): { lo: number; hi: number } {
  let lo = Math.max(1, Math.floor((len * (threshold - 0.5)) / 100));
  while (lo > 1 && lengthCeiling(lo - 1, len) >= threshold) lo -= 1;
  while (lo < len && lengthCeiling(lo, len) < threshold) lo += 1;
  let hi = Math.max(len, Math.ceil((len * 100) / (threshold - 0.5)));
  while (hi > len && lengthCeiling(len, hi) < threshold) hi -= 1;
  while (lengthCeiling(len, hi + 1) >= threshold) hi += 1;
  return { lo, hi: Math.min(TM_FUZZY_MAX_CHARS, hi) };
}

/** An `int[]` column as numbers: an array from postgres-js, the `{1,2}` literal from other drivers. */
function pgIntArray(value: Array<number | string> | string): number[] {
  const list = Array.isArray(value) ? value : value.replace(/[{}]/g, '').split(',').filter(Boolean);
  return list.map(Number);
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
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
  const toEntry = (r: { id: string; sourceText: string; targetText: string; quality: number; context: string | null; source: string }): TmEntry => ({
    id: r.id, sourceText: r.sourceText, targetText: r.targetText, quality: r.quality, context: r.context, source: r.source,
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
        source: translationMemory.source,
      })
      .from(translationMemory)
      .where(and(pair, inArray(translationMemory.sourceText, chunk)))
      .orderBy(translationMemory.sourceText, desc(translationMemory.quality), desc(translationMemory.updatedAt), translationMemory.id);
    for (const row of rows) if (!exact.has(row.sourceText)) exact.set(row.sourceText, toEntry(row));
  }

  // 2. Fuzzy candidates per text: lengths that can reach the threshold, closest first, bounded, no target text.
  // Lengths in code points on both sides, as SQL `char_length` counts them (round 3).
  const fuzzyTexts = texts.filter((text) => !exact.has(text) && codePointLength(text) <= TM_FUZZY_MAX_CHARS);
  const share = fuzzyTexts.length > 0 ? Math.floor(TM_FUZZY_SCAN_CHARS / fuzzyTexts.length) : 0;
  const plans = fuzzyTexts.map((text) => {
    const len = codePointLength(text);
    const { lo, hi } = tmLengthWindow(len, threshold);
    return { text, len, lo, hi, rows: Math.min(TM_FUZZY_ROWS_PER_TEXT, Math.floor(share / Math.max(1, hi))) };
  });
  const candidateRows = new Map<string, TmEntry>();
  const candidatesOf = new Map<string, string[]>();
  for (let i = 0; i < plans.length; i += FUZZY_CHUNK) {
    const chunk = plans.slice(i, i + FUZZY_CHUNK).filter((plan) => plan.lo <= plan.hi);
    for (const plan of plans.slice(i, i + FUZZY_CHUNK)) if (plan.rows < 1) budget.limited = true;
    const runnable = chunk.filter((plan) => plan.rows >= 1);
    if (runnable.length === 0) continue;
    const values = sql.join(
      runnable.map((plan, k) => sql`(${k}::int, ${plan.len}::int, ${plan.lo}::int, ${plan.hi}::int, ${plan.rows + 1}::int)`),
      sql`, `,
    );
    // One row past the limit tells "complete" from "cut short". A row that is
    // a candidate of several texts is sent once, with the texts it serves.
    const rows = rowsOf<{ id: string; source_text: string; quality: number; context: string | null; source: string; ks: Array<number | string> | string }>(
      await db.execute(sql`
        SELECT t.id, t.source_text, t.quality, t.context, t.source, array_agg(q.k ORDER BY q.k) AS ks
          FROM (VALUES ${values}) AS q(k, len, lo, hi, lim)
          CROSS JOIN LATERAL (
            SELECT tm.id, tm.source_text, tm.quality, tm.context, tm.source,
                   abs(char_length(tm.source_text) - q.len) AS gap, tm.created_at
              FROM ${translationMemory} tm
             WHERE tm.site_id = ${input.siteId}
               AND tm.source_lang = ${input.from}
               AND tm.target_lang = ${input.to}
               AND tm.source <> 'mt'
               AND char_length(tm.source_text) BETWEEN q.lo AND q.hi
             ORDER BY gap, tm.created_at, tm.id
             LIMIT q.lim
          ) t
         GROUP BY t.id, t.source_text, t.quality, t.context, t.source, t.created_at
         ORDER BY t.created_at, t.id`),
    );
    const perText = new Map<number, string[]>();
    for (const row of rows) {
      candidateRows.set(row.id, { id: row.id, sourceText: row.source_text, targetText: '', quality: Number(row.quality), context: row.context, source: row.source });
      for (const k of pgIntArray(row.ks)) {
        const ids = perText.get(k) ?? [];
        ids.push(row.id);
        perText.set(k, ids);
      }
    }
    runnable.forEach((plan, k) => {
      const ids = perText.get(k) ?? [];
      // The extra row is kept (one more candidate is harmless); the text is incomplete.
      if (ids.length > plan.rows) budget.limited = true;
      candidatesOf.set(plan.text, ids);
    });
  }

  // 3. Bounded comparisons; targets fetched for the winners only.
  const fuzzy = new Map<string, { id: string; score: number; quality: number; context: string | null; sourceText: string; source?: string }>();
  for (const text of fuzzyTexts) {
    const ids = candidatesOf.get(text);
    if (!ids || ids.length === 0) continue;
    const hit = bestMatch(text, ids.map((id) => candidateRows.get(id)!), threshold, budget);
    if (hit) fuzzy.set(text, { id: hit.entry.id, score: hit.score, quality: hit.entry.quality, context: hit.entry.context ?? null, sourceText: hit.entry.sourceText, ...(hit.entry.source ? { source: hit.entry.source } : {}) });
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
    result.set(text, { entry: { id: hit.id, sourceText: hit.sourceText, targetText, quality: hit.quality, context: hit.context, ...(hit.source ? { source: hit.source } : {}) }, score: hit.score });
  }
  return {
    threshold,
    get limited() {
      return budget.limited;
    },
    match: (text) => result.get(text) ?? null,
  };
}

/** Whether the site's memory has room for one more entry. */
export async function tmHasRoom(db: Database, siteId: string, cap: number): Promise<boolean> {
  const [current] = await db.select({ n: count() }).from(translationMemory).where(eq(translationMemory.siteId, siteId));
  return Number(current?.n ?? 0) < cap;
}
