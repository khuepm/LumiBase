/**
 * Per-site budget for paid document-embedding calls (security hardening of the
 * governed retrieval indexer, #1027).
 *
 * Every item write on a collection with retrievable text enqueues a reconcile
 * that may embed the item's chunks. The indexer (`retrieval-indexer.ts`) wraps
 * the resolved document embedder with {@link withEmbeddingQuota}, which charges
 * this quota BEFORE the provider is called and refuses the call when a counter
 * is over its limit. `embedding-quota.wiring.test.ts` pins that the indexer is
 * the only document-embedding call site and that it is budgeted.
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
 *
 * Keys are `eq:{siteId}:…`, a prefix of their own (`dq:` decisions, `gq:`
 * generation), with the site id in colon-segment 2 so the Cloudflare counter
 * routes each site to its own Durable Object.
 */
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { readBound } from './decision-provider';
import { DAY_MS, HOUR_MS, secondsUntil, takeQuotaCounters } from './quota-ledger';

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

const siteSettingsSchema = z.object({
  requestsPerHour: z.number().int().min(0).optional(),
  // Not `tokensPerDay`: the settings read API redacts any key containing "token".
  budgetPerDay: z.number().int().min(0).optional(),
});

export type EmbeddingSiteSettings = z.infer<typeof siteSettingsSchema>;

/** Malformed reads as "no site limits": the platform ceilings still apply. */
export function parseEmbeddingSettings(value: unknown): EmbeddingSiteSettings {
  const parsed = siteSettingsSchema.safeParse(value ?? {});
  if (!parsed.success) {
    console.warn(`[ai-embedding] ignoring malformed "${EMBEDDING_SETTINGS_KEY}" setting; platform limits apply`);
    return {};
  }
  return parsed.data;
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

  constructor(code: EmbeddingQuotaCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'EmbeddingQuotaError';
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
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
  ) {}

  async reserve(tokens: number): Promise<EmbeddingReservation> {
    if (tokens > this.quota.budgetPerDay) {
      throw new EmbeddingQuotaError(
        'AI_EMBEDDING_BUDGET_EXCEEDED',
        `This embedding call's estimated cost of ${tokens} tokens exceeds the site's daily embedding budget of ${this.quota.budgetPerDay}.`,
      );
    }
    const at = this.now();
    const hour = Math.floor(at / HOUR_MS);
    const day = Math.floor(at / DAY_MS);
    const keys = {
      requests: `eq:${this.siteId}:req:${hour}`,
      tokens: `eq:${this.siteId}:tok:${day}`,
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

export interface EmbeddingBudget {
  /** The runtime's atomic counter. Missing → every call is refused (fail closed). */
  cache: CacheProvider | undefined;
  siteId: string;
  /** Effective limits; read lazily so building an embedder never touches the database. */
  quota: () => Promise<EmbeddingQuota>;
  now?: () => number;
}

/** The budget of background indexing for one site: env ceilings tightened by the site setting. */
export function embeddingBudgetForJob(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  env: Record<string, unknown> | undefined;
}): EmbeddingBudget {
  let pending: Promise<EmbeddingQuota> | undefined;
  return {
    cache: input.cache,
    siteId: input.siteId,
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

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/** Bytes per token assumed when reserving (settlement uses the provider's count when it reports one). */
const RESERVE_BYTES_PER_TOKEN = 4;

/** Tokens reserved before an embedding call: every input text plus a small per-input overhead. */
export function estimateEmbeddingTokens(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + Math.ceil(utf8Bytes(text) / RESERVE_BYTES_PER_TOKEN) + 1, 0);
}

export interface BudgetableEmbedder {
  embed(texts: string[]): Promise<number[][]>;
  /** Tokens the provider reported for its last call, when it reports any. */
  lastUsageTokens?(): number | undefined;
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
    embed: async (texts: string[]) => {
      if (texts.length === 0) return [];
      if (!budget.cache) throw unavailable();
      const quota = await budget.quota();
      const ledger = new EmbeddingQuotaLedger(budget.cache, budget.siteId, quota, budget.now);
      const reservation = await ledger.reserve(estimateEmbeddingTokens(texts));
      let vectors: number[][];
      try {
        vectors = await embedder.embed(texts);
      } catch (err) {
        // The request may have been billed: keep the charge.
        await reservation.settle(reservation.reservedTokens);
        throw err;
      }
      await reservation.settle(embedder.lastUsageTokens?.() || reservation.reservedTokens);
      return vectors;
    },
  };
}
