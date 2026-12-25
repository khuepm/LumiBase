/**
 * Per-site budget for paid rerank calls (security hardening of governed
 * retrieval, ADR-016).
 *
 * `RetrievalService` reranks authorized candidates when a request asks for it.
 * Every rerank call is wrapped with {@link withRerankQuota}: the quota is
 * charged BEFORE the provider is called and the call is refused when a counter
 * is over its limit. A refusal never fails the retrieval: it answers in the
 * engine's order with `degraded: ['rerank-quota']`.
 * `embedding-quota.wiring.test.ts` pins every `.rerank(` call site.
 *
 * Dimensions (platform ceilings from the environment; a site may tighten them
 * in its `aiRerank` setting, never raise them):
 *   AI_SITE_RERANK_REQUESTS_PER_HOUR  provider calls per site per clock hour       (1000)
 *   AI_SITE_RERANK_TOKENS_PER_DAY     estimated billed tokens per site per UTC day (5,000,000)
 *
 * Cost unit: tokens, because that is how the supported reranker bills. Voyage
 * (the only rerank provider `createRerankProvider` builds) charges a rerank
 * request `query tokens × documents + Σ document tokens` and reports it as
 * `usage.total_tokens`. A request count alone would let one call with a long
 * query and many long documents cost hundreds of times a small one; a document
 * count misses the query term that is multiplied by every document. The
 * reservation is that formula over the conservative estimate the embedding
 * budget uses; settlement trues it up with the provider-reported count.
 *
 * Mechanics are the embedding and generation quotas' (`quota-ledger.ts`):
 * atomic `CacheProvider.increment` from the runtime (never a CF binding, never
 * the rate limiter's per-isolate fallback), reserve before the call, settle
 * after. Accounting that is unavailable FAILS CLOSED with
 * `AI_RERANK_QUOTA_UNAVAILABLE`; the provider is not called. A limit of `0`
 * (either dimension) is a kill switch. Every refusal counts in
 * `lumibase_ai_rerank_refusals_total`.
 *
 * Keys are `rq:{siteId}:req:{hour}` / `rq:{siteId}:tok:{day}`, a prefix of
 * their own (`eq:` embedding, `gq:` generation, `dq:` decisions), with the site
 * id in colon-segment 2 so the Cloudflare counter routes each site to its own
 * Durable Object.
 */
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { aiRerankRefusalsTotal } from '../routes/metrics';
import { readBound } from './decision-provider';
import { estimateEmbeddingTokens } from './embedding-quota';
import { checkSiteLimits, DAY_MS, HOUR_MS, parseSiteLimits, secondsUntil, takeQuotaCounters } from './quota-ledger';
import type { RerankResult } from './rerank-service';

/** `lumibase_settings` key holding a site's tighter rerank limits. */
export const RERANK_SETTINGS_KEY = 'aiRerank';

export interface RerankQuota {
  /** Provider calls per site per clock hour. `0` admits none. */
  requestsPerHour: number;
  /** Estimated billed tokens per site per UTC day. `0` admits none. */
  budgetPerDay: number;
}

export const DEFAULT_RERANK_QUOTA: RerankQuota = {
  requestsPerHour: 1_000,
  budgetPerDay: 5_000_000,
};

export interface RerankQuotaEnv {
  AI_SITE_RERANK_REQUESTS_PER_HOUR?: string;
  AI_SITE_RERANK_TOKENS_PER_DAY?: string;
}

/** Platform ceilings from the environment; invalid values fall back to the defaults with a warning. */
export function rerankQuotaFromEnv(env: Record<string, unknown> | undefined): RerankQuota {
  const d = DEFAULT_RERANK_QUOTA;
  const read = (key: keyof RerankQuotaEnv): string | undefined => {
    const value = env?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    requestsPerHour: readBound(
      read('AI_SITE_RERANK_REQUESTS_PER_HOUR'), d.requestsPerHour, 0, 1_000_000, 'AI_SITE_RERANK_REQUESTS_PER_HOUR',
    ),
    budgetPerDay: readBound(
      read('AI_SITE_RERANK_TOKENS_PER_DAY'), d.budgetPerDay, 0, 1_000_000_000, 'AI_SITE_RERANK_TOKENS_PER_DAY',
    ),
  };
}

/** Site fields and the tightest value each can take. */
const SITE_LIMIT_MINIMUMS = {
  requestsPerHour: 0,
  // Not `tokensPerDay`: the settings read API redacts any key containing "token".
  budgetPerDay: 0,
} as const;

export type RerankSiteSettings = Partial<Record<keyof typeof SITE_LIMIT_MINIMUMS, number>>;

/**
 * Each field on its own; a present but unusable field reads as its tightest
 * value, never as "no site limit" (`parseSiteLimits`). The platform ceilings
 * still bound whatever the site writes.
 */
export function parseRerankSettings(value: unknown): RerankSiteSettings {
  return parseSiteLimits(value, SITE_LIMIT_MINIMUMS, 'ai-rerank', RERANK_SETTINGS_KEY);
}

/** Write-time check (`assertSettingWritable`): `null` when acceptable, else the problem. */
export function validateRerankSettings(value: unknown): string | null {
  return checkSiteLimits(value, SITE_LIMIT_MINIMUMS, RERANK_SETTINGS_KEY);
}

export async function readRerankSettings(db: Database, siteId: string): Promise<RerankSiteSettings> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, RERANK_SETTINGS_KEY)))
    .limit(1);
  return row ? parseRerankSettings(row.value) : {};
}

/** A site may tighten the platform ceiling, never raise it. */
export function effectiveRerankQuota(platform: RerankQuota, site: RerankSiteSettings): RerankQuota {
  return {
    requestsPerHour: Math.min(platform.requestsPerHour, site.requestsPerHour ?? Infinity),
    budgetPerDay: Math.min(platform.budgetPerDay, site.budgetPerDay ?? Infinity),
  };
}

export type RerankQuotaCode =
  | 'AI_RERANK_QUOTA_EXCEEDED'
  | 'AI_RERANK_BUDGET_EXCEEDED'
  | 'AI_RERANK_QUOTA_UNAVAILABLE';

/** A refused rerank call. The provider was not called. */
export class RerankQuotaError extends Error {
  readonly code: RerankQuotaCode;
  /** Seconds until the exhausted window resets; absent when waiting cannot help. */
  readonly retryAfterSeconds?: number;

  constructor(code: RerankQuotaCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'RerankQuotaError';
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const unavailable = () => new RerankQuotaError(
  'AI_RERANK_QUOTA_UNAVAILABLE',
  'AI rerank quota accounting is unavailable. Try again later.',
);

export function isRerankQuotaError(err: unknown): err is RerankQuotaError {
  return err instanceof RerankQuotaError;
}

export interface RerankReservation {
  reservedTokens: number;
  /** The provider was called: keep the request, true the tokens up to `charged`. */
  settle(chargedTokens: number): Promise<void>;
}

/** Per-site rerank counters (`rq:{siteId}:…`). */
export class RerankQuotaLedger {
  constructor(
    private readonly cache: CacheProvider,
    private readonly siteId: string,
    private readonly quota: RerankQuota,
    private readonly now: () => number = Date.now,
  ) {}

  async reserve(tokens: number): Promise<RerankReservation> {
    // A zero limit turns reranking off.
    if (this.quota.requestsPerHour === 0 || this.quota.budgetPerDay === 0) {
      throw new RerankQuotaError('AI_RERANK_QUOTA_EXCEEDED', 'AI reranking is disabled for this site (limit 0).');
    }
    if (tokens > this.quota.budgetPerDay) {
      throw new RerankQuotaError(
        'AI_RERANK_BUDGET_EXCEEDED',
        `This rerank call's estimated cost of ${tokens} tokens exceeds the site's daily rerank budget of ${this.quota.budgetPerDay}.`,
      );
    }
    const at = this.now();
    const hour = Math.floor(at / HOUR_MS);
    const day = Math.floor(at / DAY_MS);
    const keys = {
      requests: `rq:${this.siteId}:req:${hour}`,
      tokens: `rq:${this.siteId}:tok:${day}`,
    };
    const hold = await takeQuotaCounters(
      this.cache,
      [
        {
          key: keys.requests,
          by: 1,
          limit: this.quota.requestsPerHour,
          ttlSeconds: HOUR_MS / 1000 + 600,
          exceeded: () => new RerankQuotaError(
            'AI_RERANK_QUOTA_EXCEEDED',
            `This site reached its limit of ${this.quota.requestsPerHour} AI rerank calls per hour.`,
            secondsUntil(at, (hour + 1) * HOUR_MS),
          ),
        },
        {
          key: keys.tokens,
          by: tokens,
          limit: this.quota.budgetPerDay,
          ttlSeconds: DAY_MS / 1000 + 600,
          exceeded: () => new RerankQuotaError(
            'AI_RERANK_BUDGET_EXCEEDED',
            `This site's daily AI rerank budget of ${this.quota.budgetPerDay} estimated tokens is used up.`,
            secondsUntil(at, (day + 1) * DAY_MS),
          ),
        },
      ],
      unavailable,
      'ai-rerank',
    );
    return {
      reservedTokens: tokens,
      settle: (charged) => hold.adjust([[keys.tokens, charged - tokens]]),
    };
  }
}

export interface RerankBudget {
  /** The runtime's atomic counter. Missing → every call is refused (fail closed). */
  cache: CacheProvider | undefined;
  siteId: string;
  /** Effective limits; read lazily so building a reranker never touches the database. */
  quota: () => Promise<RerankQuota>;
  now?: () => number;
}

/** The budget of one site: env ceilings tightened by the site setting. */
export function rerankBudgetFor(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  env: Record<string, unknown> | undefined;
}): RerankBudget {
  let pending: Promise<RerankQuota> | undefined;
  return {
    cache: input.cache,
    siteId: input.siteId,
    quota: () => {
      pending ??= readRerankSettings(input.db, input.siteId)
        .then((site) => effectiveRerankQuota(rerankQuotaFromEnv(input.env), site))
        .catch(() => {
          // A site limit that cannot be read could be tighter than the platform: fail closed.
          pending = undefined;
          throw unavailable();
        });
      return pending;
    },
  };
}

/**
 * Tokens reserved before a rerank call, as the provider bills it: the query is
 * counted once per document, plus every document (`estimateEmbeddingTokens`'s
 * conservative per-character rule).
 */
export function estimateRerankTokens(query: string, documents: readonly string[]): number {
  if (documents.length === 0) return 0;
  return estimateEmbeddingTokens([query]) * documents.length + estimateEmbeddingTokens(documents);
}

export interface BudgetableReranker {
  rerank(query: string, documents: string[], topK?: number): Promise<RerankResult[]>;
  /** Tokens the provider reported for its last call, when it reports any. */
  reportedUsageTokens?(): number | undefined;
}

/**
 * Charges every `rerank` to the site's rerank quota before the provider is
 * called, and settles with the reported usage after. A refusal throws
 * {@link RerankQuotaError}; the inner reranker is never called. An empty call
 * is free and never reaches the provider.
 */
export function withRerankQuota<T extends BudgetableReranker>(reranker: T, budget: RerankBudget): T {
  return {
    ...reranker,
    rerank: async (query: string, documents: string[], topK?: number) => {
      if (documents.length === 0) return [];
      let reservation: RerankReservation;
      try {
        if (!budget.cache) throw unavailable();
        const quota = await budget.quota();
        reservation = await new RerankQuotaLedger(budget.cache, budget.siteId, quota, budget.now)
          .reserve(estimateRerankTokens(query, documents));
      } catch (err) {
        if (err instanceof RerankQuotaError) aiRerankRefusalsTotal.inc({ code: err.code });
        throw err;
      }
      let results: RerankResult[];
      try {
        results = await reranker.rerank(query, documents, topK);
      } catch (err) {
        // The request may have been billed: keep the charge.
        await reservation.settle(reservation.reservedTokens);
        throw err;
      }
      await reservation.settle(reranker.reportedUsageTokens?.() || reservation.reservedTokens);
      return results;
    },
  };
}
