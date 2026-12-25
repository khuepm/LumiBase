/**
 * Translation Memory service — POST-GA1.
 *
 * Provides:
 *   - lookup(query): find TM matches above a fuzzy threshold.
 *   - learn(pair):   record a new (source, target) pair.
 *   - translate(text, opts): MT pipeline — TM → glossary → MT provider fallback.
 *
 * MT providers are pluggable. The default registry includes:
 *   - `deepl`       (DeepL API, requires DEEPL_API_KEY env var)
 *   - `openai`      (OpenAI Chat Completions, requires OPENAI_API_KEY)
 *   - `workers-ai`  (Cloudflare Workers AI binding `AI`)
 *
 * For testability the providers are passed in at construction time and the
 * service is a thin orchestration layer.
 */

import type { MtResultCache } from './mt-result-cache';

export interface TmEntry {
  id: string;
  sourceText: string;
  targetText: string;
  quality: number;
  context?: string | null;
  /** `human` | `mt` | `imported`, when known: Studio shows where a suggestion came from. */
  source?: string;
}

export type MtTextFormat = 'plain' | 'markdown' | 'html';

export interface MtTranslateInput {
  text: string;
  from: string;
  to: string;
  glossary?: GlossaryHit[];
  /** How the text is written, so its structure survives. Default `plain`. */
  format?: MtTextFormat;
  /** The site's style guide, for providers that take instructions. */
  styleGuide?: string | null;
}

export type MtBatchInput = Omit<MtTranslateInput, 'text'> & { texts: string[] };

export interface MtProvider {
  /** Name used in the `translation_memory.provider` column. */
  name: string;
  /**
   * The model behind the answers, when the provider can be configured with
   * different ones (`llm`: `{LLM_PROVIDER}/{model}`). Part of the paid-result
   * cache key (`mt-result-cache.ts`), so a model change is never served the
   * previous model's answer.
   */
  readonly model?: string;
  /** Translate `text` from `from` → `to` (BCP-47 language tags). */
  translate(input: MtTranslateInput): Promise<string>;
  /** Several texts in ONE provider request, answers in the same order. Optional. */
  translateBatch?(input: MtBatchInput): Promise<string[]>;
  /**
   * Pre-pays a whole job (`requests` provider calls, `chars` characters) before
   * its first call, or throws the budget's refusal. Only budgeted providers
   * have it (`withMtQuota`).
   */
  reserve?(work: { requests: number; chars: number }): Promise<void>;
  /** Gives back what the last `reserve` took and no call used. Never throws. */
  releaseUnused?(): Promise<void>;
}

export interface GlossaryHit {
  term: string;
  translation: string;
  rule: 'do-not-translate' | 'prefer' | 'forbidden';
}

/**
 * Longest text compared by edit distance. Edit distance is O(n·m) in time, so
 * an unbounded text made one request do quadratic work (15,000 characters took
 * seconds of CPU and about 2 GB). Beyond this length only an exact match counts.
 */
export const TM_FUZZY_MAX_CHARS = 2_000;

const SURROGATE = /[\uD800-\uDFFF]/;

/**
 * The text as code points (round 3): itself when it has no surrogate pair,
 * else one element per code point. Every length and edit distance here counts
 * code points, as PostgreSQL `char_length` does, so the store's length window
 * and the score agree on emoji and other astral characters.
 */
function codePoints(text: string): string | string[] {
  return SURROGATE.test(text) ? Array.from(text) : text;
}

/** Length in code points (PostgreSQL `char_length`). */
export function codePointLength(text: string): number {
  return codePoints(text).length;
}

/**
 * The highest {@link similarity} two texts of these lengths can have: the edit
 * distance is at least the length difference. Same formula and rounding as
 * `similarity`, so a length window built on it never drops a reachable match.
 */
export function lengthCeiling(la: number, lb: number): number {
  const maxLen = Math.max(la, lb);
  if (maxLen === 0) return 100;
  return Math.round((1 - Math.abs(la - lb) / maxLen) * 100);
}

/** Levenshtein-based similarity 0–100 over code points. Used as a cheap fuzzy match score. */
export function similarity(textA: string, textB: string): number {
  if (textA === textB) return 100;
  if (!textA || !textB) return 0;
  const a = codePoints(textA);
  const b = codePoints(textB);
  if (a.length > TM_FUZZY_MAX_CHARS || b.length > TM_FUZZY_MAX_CHARS) return 0;

  const la = a.length;
  const lb = b.length;
  // Two rows instead of the full matrix: O(m) memory.
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  let curr = new Array<number>(lb + 1).fill(0);
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }

  const distance = prev[lb]!;
  const maxLen = Math.max(la, lb);
  return Math.round((1 - distance / maxLen) * 100);
}

/**
 * Lowest fuzzy threshold honoured (security hardening, TM work bound). A
 * threshold of 0 matched everything, which defeated the length prune and made
 * every candidate a full edit-distance computation; below 50% the "match" is
 * not a translation of the text anyway. Lower requests are raised to this.
 */
export const TM_MIN_THRESHOLD = 50;
/**
 * Edit-distance cells (length × length) one request may compute in total.
 * One 2,000 × 2,000 comparison is 4M cells (about 20 ms on one core), so this
 * is a few of those: past it only exact matches count, and the result says so.
 */
export const TM_FUZZY_CELL_BUDGET = 16_000_000;
/**
 * Cells ONE text may use of the request budget (security hardening round 2),
 * so a single text cannot leave every other text of the request without a
 * fuzzy match. One full 2,000 × 2,000 comparison fits.
 */
export const TM_FUZZY_TEXT_CELL_BUDGET = 4_000_000;

export function effectiveTmThreshold(threshold: number | undefined, fallback = 75): number {
  const value = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : fallback;
  return Math.min(100, Math.max(TM_MIN_THRESHOLD, value));
}

/** The work a matcher may still do. Shared by every lookup of one request. */
export interface TmWorkBudget {
  /** Edit-distance cells still allowed. */
  cells: number;
  /** Set once a lookup skipped a comparison for lack of budget. */
  limited: boolean;
  /** Edit-distance cells computed so far (observability and tests). */
  cellsUsed: number;
  /** Edit-distance comparisons made so far. */
  comparisons: number;
}

export const newTmWorkBudget = (cells = TM_FUZZY_CELL_BUDGET): TmWorkBudget => ({ cells, limited: false, cellsUsed: 0, comparisons: 0 });

export type TmMatch = { entry: TmEntry; score: number };

/** A prepared translation memory: answers one text at a time. */
export interface TmLookup {
  match(text: string): TmMatch | null;
}

/** Per-code-point counts of the current query (BMP in the array, astral in the map); reset after every use. */
const queryCounts = new Int32Array(65_536);
const queryAstral = new Map<number, number>();

/** Adds `by` to the count of every code point of `text`; returns how many of those counts were positive before, and the length in code points. */
function countCodePoints(text: string, by: 1 | -1): { shared: number; length: number } {
  let shared = 0;
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    length += 1;
    if (code <= 0xffff) {
      if (queryCounts[code]! > 0) shared += 1;
      queryCounts[code]! += by;
    } else {
      const n = queryAstral.get(code) ?? 0;
      if (n > 0) shared += 1;
      queryAstral.set(code, n + by);
    }
  }
  return { shared, length };
}

/**
 * Upper bound on {@link similarity} for every candidate, in O(length) each,
 * and each candidate's length in code points.
 *
 * With `m` the size of the multiset intersection of the two strings' code
 * points, every alignment pairs at most `m` equal code points, so the edit
 * distance is at least `max(la, lb) - m` and the similarity at most
 * `m / max(la, lb)`. It also covers the length bound (`m <= min(la, lb)`).
 */
function similarityCeilings(query: string, candidates: readonly TmEntry[]): { ceilings: Int16Array; lengths: Int32Array; queryLength: number } {
  const ceilings = new Int16Array(candidates.length);
  const lengths = new Int32Array(candidates.length);
  const queryLength = countCodePoints(query, 1).length;
  for (let k = 0; k < candidates.length; k++) {
    const text = candidates[k]!.sourceText;
    // At least half as many code points as code units: too long without counting them.
    if (text.length === 0 || text.length > 2 * TM_FUZZY_MAX_CHARS) {
      ceilings[k] = -1;
      lengths[k] = text.length;
      continue;
    }
    // Takes the candidate's code points from the query's counts, then puts them back.
    const { shared, length } = countCodePoints(text, -1);
    countCodePoints(text, 1);
    lengths[k] = length;
    ceilings[k] = length === 0 || length > TM_FUZZY_MAX_CHARS ? -1 : Math.round((shared / Math.max(queryLength, length)) * 100);
  }
  for (let i = 0; i < query.length; i++) {
    const code = query.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    else queryCounts[code] = 0;
  }
  queryAstral.clear();
  return { ceilings, lengths, queryLength };
}

/**
 * Pick the best TM match (>= threshold) given a candidate set, with bounded
 * work (security hardening round 2, A-B1):
 *
 *   1. An exact match wins without edit distance.
 *   2. Every candidate gets a cheap O(length) upper bound on its similarity
 *      ({@link similarityCeilings}); those below the threshold are dropped.
 *   3. Edit distance runs in descending bound order (ties: closest length,
 *      then candidate order, so the result is deterministic) and stops as
 *      soon as no remaining candidate can beat the best score found. That is
 *      the full scan's answer, unless the cell budget (per text and per
 *      request) runs out first; then `budget.limited` says a match may have
 *      been missed.
 */
export function bestMatch(
  query: string,
  candidates: TmEntry[],
  threshold = 75,
  budget: TmWorkBudget = newTmWorkBudget(),
): TmMatch | null {
  const floor = effectiveTmThreshold(threshold);
  let exact: TmEntry | null = null;
  for (const entry of candidates) {
    if (entry.sourceText === query && (!exact || entry.quality > exact.quality)) exact = entry;
  }
  if (exact) return { entry: exact, score: 100 };
  if (query.length === 0 || codePointLength(query) > TM_FUZZY_MAX_CHARS) return null;

  const { ceilings, lengths, queryLength } = similarityCeilings(query, candidates);
  const order: number[] = [];
  for (let k = 0; k < candidates.length; k++) if (ceilings[k]! >= floor) order.push(k);
  const gap = (k: number) => Math.abs(lengths[k]! - queryLength);
  order.sort((a, b) => ceilings[b]! - ceilings[a]! || gap(a) - gap(b) || a - b);

  let best: TmMatch | null = null;
  let textCells = TM_FUZZY_TEXT_CELL_BUDGET;
  for (const k of order) {
    // Sorted by bound: nothing after this can score higher than `best`.
    if (best && ceilings[k]! <= best.score) break;
    const entry = candidates[k]!;
    const cells = queryLength * lengths[k]!;
    if (cells > budget.cells || cells > textCells) {
      budget.limited = true;
      break;
    }
    budget.cells -= cells;
    textCells -= cells;
    budget.cellsUsed += cells;
    budget.comparisons += 1;
    const score = similarity(query, entry.sourceText);
    if (score >= floor && (!best || score > best.score)) best = { entry, score };
  }
  return best;
}

/** A plain candidate list as a {@link TmLookup} (tests, small in-memory sets). */
export function tmLookupFromEntries(entries: TmEntry[], threshold = 75, budget: TmWorkBudget = newTmWorkBudget()): TmLookup {
  return { match: (text) => bestMatch(text, entries, threshold, budget) };
}

const isLookup = (tm: TmEntry[] | TmLookup): tm is TmLookup => !Array.isArray(tm);

// ---------------------------------------------------------------------------
// Service orchestrator
// ---------------------------------------------------------------------------

/** The named provider, or any provider at all, is not configured for this call. */
export class MtProviderUnavailableError extends Error {
  readonly code = 'MT_NOT_CONFIGURED';
  constructor(readonly provider: string | null) {
    super(
      provider
        ? `Translation provider "${provider}" is not configured.`
        : 'No translation provider is configured. Configure an AI provider for this site, or set DEEPL_API_KEY on the instance.',
    );
    this.name = 'MtProviderUnavailableError';
  }
}

export class TranslationMemoryService {
  constructor(
    private providers: Map<string, MtProvider>,
    private opts: { defaultProvider?: string; tmThreshold?: number } = {},
  ) {}

  /**
   * Translate `text`.
   * 1. Apply glossary substitution placeholders (do-not-translate).
   * 2. Look up TM; if score >= threshold, return TM hit.
   * 3. Otherwise call the chosen MT provider.
   */
  async translate(input: {
    text: string;
    from: string;
    to: string;
    /** Candidate entries, or a prepared lookup (`translation-memory-store.ts`). */
    tm: TmEntry[] | TmLookup;
    glossary?: GlossaryHit[];
    provider?: string;
    format?: MtTextFormat;
    styleGuide?: string | null;
    /** Exact-match cache of paid answers for the chosen provider (`mt-result-cache.ts`). */
    resultCache?: (provider: string) => MtResultCache;
  }): Promise<{ text: string; source: 'tm' | 'mt'; provider?: string; tmScore?: number; cached?: boolean }> {
    const tmHit = isLookup(input.tm) ? input.tm.match(input.text) : bestMatch(input.text, input.tm, this.opts.tmThreshold ?? 75);
    if (tmHit) {
      return { text: tmHit.entry.targetText, source: 'tm', tmScore: tmHit.score };
    }

    const providerName = input.provider ?? this.opts.defaultProvider ?? [...this.providers.keys()][0];
    const provider = providerName ? this.providers.get(providerName) : undefined;
    if (!provider) {
      throw new MtProviderUnavailableError(providerName ?? null);
    }

    const paid = input.resultCache?.(providerName!);
    const format = input.format ?? 'plain';
    const cached = paid ? await paid.get(input.text, format) : null;
    if (cached !== null) return { text: cached, source: 'mt', provider: providerName, cached: true };

    const translated = await provider.translate({
      text: input.text,
      from: input.from,
      to: input.to,
      glossary: input.glossary,
      format: input.format,
      styleGuide: input.styleGuide,
    });
    await paid?.set(input.text, format, translated);

    return { text: translated, source: 'mt', provider: providerName };
  }
}
