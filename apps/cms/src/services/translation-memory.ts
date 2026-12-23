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

export interface TmEntry {
  id: string;
  sourceText: string;
  targetText: string;
  quality: number;
  context?: string | null;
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

/** Levenshtein-based similarity 0–100. Used as a cheap fuzzy match score. */
export function similarity(a: string, b: string): number {
  if (a === b) return 100;
  if (!a || !b) return 0;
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
/** Most candidates one text is compared with by edit distance, closest length first. */
export const TM_FUZZY_MAX_COMPARISONS = 25;
/**
 * Edit-distance cells (length × length) one request may compute in total.
 * One 2,000 × 2,000 comparison is 4M cells (about 20 ms on one core), so this
 * is a few of those: past it only exact matches count, and the result says so.
 */
export const TM_FUZZY_CELL_BUDGET = 16_000_000;

export function effectiveTmThreshold(threshold: number | undefined, fallback = 75): number {
  const value = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : fallback;
  return Math.min(100, Math.max(TM_MIN_THRESHOLD, value));
}

/** The work a matcher may still do. Shared by every lookup of one request. */
export interface TmWorkBudget {
  cells: number;
  /** Set once a lookup skipped a comparison for lack of budget. */
  limited: boolean;
}

export const newTmWorkBudget = (cells = TM_FUZZY_CELL_BUDGET): TmWorkBudget => ({ cells, limited: false });

export type TmMatch = { entry: TmEntry; score: number };

/** A prepared translation memory: answers one text at a time. */
export interface TmLookup {
  match(text: string): TmMatch | null;
}

/**
 * Pick the best TM match (>= threshold) given a candidate set. Bounded work:
 * an exact match wins without edit distance; otherwise at most
 * {@link TM_FUZZY_MAX_COMPARISONS} candidates of the closest lengths are
 * compared, within `budget`.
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
  if (query.length === 0 || query.length > TM_FUZZY_MAX_CHARS) return null;

  // Edit distance is at least the length difference, so similarity is at
  // most shorter/longer: skip what can never reach the threshold.
  const reachable: TmEntry[] = [];
  for (const entry of candidates) {
    const length = entry.sourceText.length;
    if (length === 0 || length > TM_FUZZY_MAX_CHARS) continue;
    const ceiling = Math.round((Math.min(query.length, length) / Math.max(query.length, length)) * 100);
    if (ceiling >= floor) reachable.push(entry);
  }
  reachable.sort((a, b) => Math.abs(a.sourceText.length - query.length) - Math.abs(b.sourceText.length - query.length));
  if (reachable.length > TM_FUZZY_MAX_COMPARISONS) budget.limited = true;

  let best: TmMatch | null = null;
  for (const entry of reachable.slice(0, TM_FUZZY_MAX_COMPARISONS)) {
    const length = entry.sourceText.length;
    const ceiling = Math.round((Math.min(query.length, length) / Math.max(query.length, length)) * 100);
    if (best && ceiling <= best.score) continue;
    const cells = query.length * length;
    if (cells > budget.cells) {
      budget.limited = true;
      continue;
    }
    budget.cells -= cells;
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
  }): Promise<{ text: string; source: 'tm' | 'mt'; provider?: string; tmScore?: number }> {
    const tmHit = isLookup(input.tm) ? input.tm.match(input.text) : bestMatch(input.text, input.tm, this.opts.tmThreshold ?? 75);
    if (tmHit) {
      return { text: tmHit.entry.targetText, source: 'tm', tmScore: tmHit.score };
    }

    const providerName = input.provider ?? this.opts.defaultProvider ?? [...this.providers.keys()][0];
    const provider = providerName ? this.providers.get(providerName) : undefined;
    if (!provider) {
      throw new MtProviderUnavailableError(providerName ?? null);
    }

    const translated = await provider.translate({
      text: input.text,
      from: input.from,
      to: input.to,
      glossary: input.glossary,
      format: input.format,
      styleGuide: input.styleGuide,
    });

    return { text: translated, source: 'mt', provider: providerName };
  }
}
