/**
 * Per-site budget for paid document-embedding calls (security hardening of the
 * governed retrieval indexer, #1027).
 *
 * Every item write on a collection with retrievable text enqueues a reconcile
 * that may embed the item's chunks, and every hybrid retrieval request embeds
 * its query. Both wrap the resolved embedder with {@link withEmbeddingQuota}:
 * the indexer (`retrieval-indexer.ts`, document embedding) and
 * `RetrievalService` (query embedding). The quota is charged BEFORE the
 * provider is called and the call is refused when a counter is over its limit.
 * `embedding-quota.wiring.test.ts` pins every embedding call site.
 *
 * Dimensions (platform ceilings from the environment; a site may tighten them
 * in its `aiEmbedding` setting, never raise them):
 *   AI_SITE_EMBEDDING_REQUESTS_PER_HOUR  provider calls per site per clock hour   (2000)
 *   AI_SITE_EMBEDDING_TOKENS_PER_DAY     estimated input tokens per site per UTC day (5,000,000)
 *
 * Mechanics are the generation and decision quotas' (`quota-ledger.ts`):
 * atomic `CacheProvider.increment` from the runtime (never a CF binding, never
 * the rate limiter's per-isolate fallback), reserve before the call, settle
 * after with the provider-reported usage (the estimate where a count is
 * missing). Accounting that is unavailable FAILS CLOSED: the call is refused
 * with `AI_EMBEDDING_QUOTA_UNAVAILABLE` and the provider is not called.
 * A limit of `0` (either dimension) is a kill switch: refused with no
 * `retryAfterSeconds`, so deferred work is dropped rather than re-queued.
 * Every refusal counts in `lumibase_ai_embedding_refusals_total`.
 *
 * Keys are `eq:{siteId}:…`, a prefix of their own (`dq:` decisions, `gq:`
 * generation), with the site id in colon-segment 2 so the Cloudflare counter
 * routes each site to its own Durable Object. Query embedding counts under
 * `eq:{siteId}:qreq:` / `qtok:` with the same limits, apart from indexing, so
 * search traffic cannot starve the index (and vice versa).
 */
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { aiEmbeddingRefusalsTotal } from '../routes/metrics';
import { readBound } from './decision-provider';
import type { EmbedOptions } from './embedding-service';
import { checkSiteLimits, DAY_MS, HOUR_MS, parseSiteLimits, secondsUntil, takeQuotaCounters } from './quota-ledger';

/** `lumibase_settings` key holding a site's tighter embedding limits. */
export const EMBEDDING_SETTINGS_KEY = 'aiEmbedding';

export interface EmbeddingQuota {
  /** Provider calls per site per clock hour. `0` admits none. */
  requestsPerHour: number;
  /** Estimated input tokens per site per UTC day. `0` admits none. */
  budgetPerDay: number;
}

export const DEFAULT_EMBEDDING_QUOTA: EmbeddingQuota = {
  requestsPerHour: 2_000,
  budgetPerDay: 5_000_000,
};

export interface EmbeddingQuotaEnv {
  AI_SITE_EMBEDDING_REQUESTS_PER_HOUR?: string;
  AI_SITE_EMBEDDING_TOKENS_PER_DAY?: string;
}

/** Platform ceilings from the environment; invalid values fall back to the defaults with a warning. */
export function embeddingQuotaFromEnv(env: Record<string, unknown> | undefined): EmbeddingQuota {
  const d = DEFAULT_EMBEDDING_QUOTA;
  const read = (key: keyof EmbeddingQuotaEnv): string | undefined => {
    const value = env?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    requestsPerHour: readBound(
      read('AI_SITE_EMBEDDING_REQUESTS_PER_HOUR'), d.requestsPerHour, 0, 1_000_000, 'AI_SITE_EMBEDDING_REQUESTS_PER_HOUR',
    ),
    budgetPerDay: readBound(
      read('AI_SITE_EMBEDDING_TOKENS_PER_DAY'), d.budgetPerDay, 0, 1_000_000_000, 'AI_SITE_EMBEDDING_TOKENS_PER_DAY',
    ),
  };
}

/** Site fields and the tightest value each can take. */
const SITE_LIMIT_MINIMUMS = {
  requestsPerHour: 0,
  // Not `tokensPerDay`: the settings read API redacts any key containing "token".
  budgetPerDay: 0,
} as const;

export type EmbeddingSiteSettings = Partial<Record<keyof typeof SITE_LIMIT_MINIMUMS, number>>;

/**
 * Each field on its own; a present but unusable field reads as its tightest
 * value, never as "no site limit" (`parseSiteLimits`). The platform ceilings
 * still bound whatever the site writes.
 */
export function parseEmbeddingSettings(value: unknown): EmbeddingSiteSettings {
  return parseSiteLimits(value, SITE_LIMIT_MINIMUMS, 'ai-embedding', EMBEDDING_SETTINGS_KEY);
}

/** Write-time check (`assertSettingWritable`): `null` when acceptable, else the problem. */
export function validateEmbeddingSettings(value: unknown): string | null {
  return checkSiteLimits(value, SITE_LIMIT_MINIMUMS, EMBEDDING_SETTINGS_KEY);
}

export async function readEmbeddingSettings(db: Database, siteId: string): Promise<EmbeddingSiteSettings> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, EMBEDDING_SETTINGS_KEY)))
    .limit(1);
  return row ? parseEmbeddingSettings(row.value) : {};
}

/** A site may tighten the platform ceiling, never raise it. */
export function effectiveEmbeddingQuota(platform: EmbeddingQuota, site: EmbeddingSiteSettings): EmbeddingQuota {
  return {
    requestsPerHour: Math.min(platform.requestsPerHour, site.requestsPerHour ?? Infinity),
    budgetPerDay: Math.min(platform.budgetPerDay, site.budgetPerDay ?? Infinity),
  };
}

export type EmbeddingQuotaCode =
  | 'AI_EMBEDDING_QUOTA_EXCEEDED'
  | 'AI_EMBEDDING_BUDGET_EXCEEDED'
  | 'AI_EMBEDDING_QUOTA_UNAVAILABLE';

/** A refused embedding call. The provider was not called. */
export class EmbeddingQuotaError extends Error {
  readonly code: EmbeddingQuotaCode;
  /**
   * Seconds until the exhausted window resets. Absent when waiting cannot help
   * (the call alone is larger than the whole daily budget).
   */
  readonly retryAfterSeconds?: number;
  /** This one call alone is larger than the daily budget: a smaller call may still fit. */
  readonly tooLarge?: boolean;

  constructor(code: EmbeddingQuotaCode, message: string, retryAfterSeconds?: number, tooLarge?: boolean) {
    super(message);
    this.name = 'EmbeddingQuotaError';
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    if (tooLarge) this.tooLarge = true;
  }
}

/** Seconds a job waits before retrying when the accounting itself is down. */
export const EMBEDDING_QUOTA_UNAVAILABLE_RETRY_SECONDS = 300;

const unavailable = () => new EmbeddingQuotaError(
  'AI_EMBEDDING_QUOTA_UNAVAILABLE',
  'AI embedding quota accounting is unavailable. Try again later.',
  EMBEDDING_QUOTA_UNAVAILABLE_RETRY_SECONDS,
);

export function isEmbeddingQuotaError(err: unknown): err is EmbeddingQuotaError {
  return err instanceof EmbeddingQuotaError;
}

export interface EmbeddingReservation {
  reservedTokens: number;
  /** The provider was never called: return the request and the tokens. */
  release(): Promise<void>;
  /** The provider was called: keep the request, true the tokens up to `charged`. */
  settle(chargedTokens: number): Promise<void>;
}

/** Per-site embedding counters (`eq:{siteId}:…`). */
export class EmbeddingQuotaLedger {
  constructor(
    private readonly cache: CacheProvider,
    private readonly siteId: string,
    private readonly quota: EmbeddingQuota,
    private readonly now: () => number = Date.now,
    /**
     * Query embedding has counters of its own (same limits): a flood of
     * hybrid searches can never spend the budget that keeps the index current.
     */
    private readonly operation: EmbeddingOperation = 'document-embedding',
  ) {}

  async reserve(tokens: number): Promise<EmbeddingReservation> {
    // A zero limit turns embedding off: waiting for the window cannot help.
    if (this.quota.requestsPerHour === 0) {
      throw new EmbeddingQuotaError('AI_EMBEDDING_QUOTA_EXCEEDED', 'AI embedding is disabled for this site (0 calls per hour).');
    }
    if (tokens > this.quota.budgetPerDay) {
      throw new EmbeddingQuotaError(
        'AI_EMBEDDING_BUDGET_EXCEEDED',
        `This embedding call's estimated cost of ${tokens} tokens exceeds the site's daily embedding budget of ${this.quota.budgetPerDay}.`,
        undefined,
        this.quota.budgetPerDay > 0,
      );
    }
    const at = this.now();
    const hour = Math.floor(at / HOUR_MS);
    const day = Math.floor(at / DAY_MS);
    const q = this.operation === 'query-embedding' ? 'q' : '';
    const keys = {
      requests: `eq:${this.siteId}:${q}req:${hour}`,
      tokens: `eq:${this.siteId}:${q}tok:${day}`,
    };
    const hold = await takeQuotaCounters(
      this.cache,
      [
        {
          key: keys.requests,
          by: 1,
          limit: this.quota.requestsPerHour,
          ttlSeconds: HOUR_MS / 1000 + 600,
          exceeded: () => new EmbeddingQuotaError(
            'AI_EMBEDDING_QUOTA_EXCEEDED',
            `This site reached its limit of ${this.quota.requestsPerHour} AI embedding calls per hour.`,
            secondsUntil(at, (hour + 1) * HOUR_MS),
          ),
        },
        {
          key: keys.tokens,
          by: tokens,
          limit: this.quota.budgetPerDay,
          ttlSeconds: DAY_MS / 1000 + 600,
          exceeded: () => new EmbeddingQuotaError(
            'AI_EMBEDDING_BUDGET_EXCEEDED',
            `This site's daily AI embedding budget of ${this.quota.budgetPerDay} estimated tokens is used up.`,
            secondsUntil(at, (day + 1) * DAY_MS),
          ),
        },
      ],
      unavailable,
      'ai-embedding',
    );
    return {
      reservedTokens: tokens,
      release: () => hold.adjust([[keys.requests, -1], [keys.tokens, -tokens]]),
      settle: (charged) => hold.adjust([[keys.tokens, charged - tokens]]),
    };
  }
}

export type EmbeddingOperation = 'document-embedding' | 'query-embedding';

export interface EmbeddingBudget {
  /** The runtime's atomic counter. Missing → every call is refused (fail closed). */
  cache: CacheProvider | undefined;
  siteId: string;
  /** Metric label only: both operations share the site's counters. */
  operation?: EmbeddingOperation;
  /** Effective limits; read lazily so building an embedder never touches the database. */
  quota: () => Promise<EmbeddingQuota>;
  now?: () => number;
}

/** The budget of one site: env ceilings tightened by the site setting. */
export function embeddingBudgetForJob(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  env: Record<string, unknown> | undefined;
  operation?: EmbeddingOperation;
}): EmbeddingBudget {
  let pending: Promise<EmbeddingQuota> | undefined;
  return {
    cache: input.cache,
    siteId: input.siteId,
    operation: input.operation ?? 'document-embedding',
    quota: () => {
      pending ??= readEmbeddingSettings(input.db, input.siteId)
        .then((site) => effectiveEmbeddingQuota(embeddingQuotaFromEnv(input.env), site))
        .catch(() => {
          // A site limit that cannot be read could be tighter than the platform: fail closed.
          pending = undefined;
          throw unavailable();
        });
      return pending;
    },
  };
}

/** ASCII characters per token assumed when reserving (settlement uses the provider's count when it reports one). */
const RESERVE_ASCII_PER_TOKEN = 4;

/**
 * Tokens reserved before an embedding call: ASCII at 4 characters per token,
 * every other character (Vietnamese, CJK, emoji…) as a whole token, plus a
 * small per-input overhead. Conservative for non-Latin text, where a byte
 * count divided by 4 undercounts.
 */
export function estimateEmbeddingTokens(texts: readonly string[]): number {
  let total = 0;
  for (const text of texts) {
    let ascii = 0;
    let other = 0;
    for (const ch of text) {
      if (ch.codePointAt(0)! < 0x80) ascii += 1;
      else other += 1;
    }
    total += Math.ceil(ascii / RESERVE_ASCII_PER_TOKEN) + other + 1;
  }
  return total;
}

export interface BudgetableEmbedder {
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
  /** Tokens the provider reported for its last call, when it reports any. */
  reportedUsageTokens?(): number | undefined;
}

function countRefusal(err: unknown, budget: EmbeddingBudget): never {
  if (err instanceof EmbeddingQuotaError) {
    aiEmbeddingRefusalsTotal.inc({ code: err.code, operation: budget.operation ?? 'document-embedding' });
  }
  throw err;
}

/**
 * Charges every `embed` to the site's embedding quota before the provider is
 * called, and settles with the reported usage after. A refusal throws
 * {@link EmbeddingQuotaError}; the inner embedder is never called. An empty
 * call is free and never reaches the provider.
 */
export function withEmbeddingQuota<T extends BudgetableEmbedder>(embedder: T, budget: EmbeddingBudget): T {
  return {
    ...embedder,
    embed: async (texts: string[], options?: EmbedOptions) => {
      if (texts.length === 0) return [];
      let reservation: EmbeddingReservation;
      try {
        if (!budget.cache) throw unavailable();
        const quota = await budget.quota();
        const ledger = new EmbeddingQuotaLedger(budget.cache, budget.siteId, quota, budget.now, budget.operation);
        reservation = await ledger.reserve(estimateEmbeddingTokens(texts));
      } catch (err) {
        countRefusal(err, budget);
      }
      let vectors: number[][];
      try {
        vectors = await embedder.embed(texts, options);
      } catch (err) {
        // The request may have been billed: keep the charge.
        await reservation.settle(reservation.reservedTokens);
        throw err;
      }
      await reservation.settle(embedder.reportedUsageTokens?.() || reservation.reservedTokens);
      return vectors;
    },
  };
}
