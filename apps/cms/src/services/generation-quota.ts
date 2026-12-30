/**
 * Per-site budget for paid generation calls (security hardening F3).
 *
 * The decision path (`runGovernedDecision`) has its own quota
 * (`DecisionQuotaLedger`). Every other model call — the Copilot turn
 * (`POST /ai/chat` and its async worker), the harness generation skills
 * (`aiContentAssist`, `describeImage`, `generateSeedData`, … from Copilot, MCP
 * and agent runs), intent compile and the constitution compiler / LLM judge —
 * goes through a provider built by {@link createBudgetedLLMProvider} or
 * {@link createConfiguredBudgetedLLM}, which charges this quota before the
 * provider is called. `generation-quota.wiring.test.ts` pins that no other
 * model call site exists.
 *
 * Dimensions (platform ceilings from the environment; a site may tighten them
 * in its `aiGeneration` setting, never raise them):
 *   AI_SITE_REQUESTS_PER_HOUR       admitted calls per site per clock hour   (300)
 *   AI_SITE_MAX_CONCURRENT          calls in flight per site                 (4)
 *   AI_SITE_TOKENS_PER_DAY          estimated in+out tokens per site per UTC day (5,000,000)
 *   AI_PRINCIPAL_REQUESTS_PER_HOUR  calls per user / API key per site per clock hour (120)
 *
 * Mechanics are the decision quota's (`quota-ledger.ts`): atomic
 * `CacheProvider.increment` from the runtime (never a CF binding, never the
 * rate limiter's per-isolate fallback), reserve before the call, settle after
 * with the provider-reported usage (the estimate where a count is missing).
 * Accounting that is unavailable FAILS CLOSED: the call is refused with
 * `503 AI_GENERATION_QUOTA_UNAVAILABLE` and the provider is not called.
 *
 * No provider configured (the `EchoProvider` stub, or a refusal) is free: no charge and
 * no refusal. Background work with no principal (reconciler agent runs) is
 * charged to the site dimensions only.
 */
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { readBound } from './decision-provider';
import { principalRefFromAuth, type AuthenticatedPrincipalRef } from './effective-capability-service';
import {
  chatToolCatalogueTokens,
  COPILOT_SYSTEM_PROMPT,
  createConfiguredLLMProvider,
  createLLMProvider,
  DEFAULT_CHAT_MAX_OUTPUT_TOKENS,
  estimateAttachmentTokens,
  hasConfiguredLLMProvider,
  LLMAttachmentsUnsupportedError,
  LLMContextLimitError,
  type ConfiguredLLM,
  type LLMChatOptions,
  type LLMMessage,
  type LLMProvider,
  type LLMProviderEnv,
  type LLMResponse,
} from './llm-provider';
import { checkSiteLimits, DAY_MS, HOUR_MS, parseSiteLimits, secondsUntil, takeQuotaCounters } from './quota-ledger';
import { SkillError } from './skill-error';

/** `lumibase_settings` key holding a site's tighter generation limits. */
export const GENERATION_SETTINGS_KEY = 'aiGeneration';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface GenerationQuota {
  /** Admitted generation calls per site per clock hour. `0` admits none. */
  requestsPerHour: number;
  /** Generation calls in flight per site. At least 1. */
  maxConcurrent: number;
  /** Estimated input + output tokens per site per UTC day. `0` admits none. */
  budgetPerDay: number;
  /** Admitted calls per principal (user / API key) per site per clock hour. `0` admits none. */
  principalRequestsPerHour: number;
}

export const DEFAULT_GENERATION_QUOTA: GenerationQuota = {
  requestsPerHour: 300,
  maxConcurrent: 4,
  budgetPerDay: 5_000_000,
  principalRequestsPerHour: 120,
};

export interface GenerationQuotaEnv {
  AI_SITE_REQUESTS_PER_HOUR?: string;
  AI_SITE_MAX_CONCURRENT?: string;
  AI_SITE_TOKENS_PER_DAY?: string;
  AI_PRINCIPAL_REQUESTS_PER_HOUR?: string;
}

/**
 * Platform ceilings from the environment; invalid values fall back to the
 * defaults with a warning. Same ranges as the decision quota's variables:
 * requests and tokens accept `0` (admit nothing), concurrency is at least 1.
 */
export function generationQuotaFromEnv(env: GenerationQuotaEnv | Readonly<Record<string, string | undefined>> | undefined): GenerationQuota {
  const d = DEFAULT_GENERATION_QUOTA;
  const e: GenerationQuotaEnv = env ?? {};
  return {
    requestsPerHour: readBound(e.AI_SITE_REQUESTS_PER_HOUR, d.requestsPerHour, 0, 1_000_000, 'AI_SITE_REQUESTS_PER_HOUR'),
    maxConcurrent: readBound(e.AI_SITE_MAX_CONCURRENT, d.maxConcurrent, 1, 1_000, 'AI_SITE_MAX_CONCURRENT'),
    budgetPerDay: readBound(e.AI_SITE_TOKENS_PER_DAY, d.budgetPerDay, 0, 1_000_000_000, 'AI_SITE_TOKENS_PER_DAY'),
    principalRequestsPerHour: readBound(
      e.AI_PRINCIPAL_REQUESTS_PER_HOUR, d.principalRequestsPerHour, 0, 1_000_000, 'AI_PRINCIPAL_REQUESTS_PER_HOUR',
    ),
  };
}

/** Site fields and the tightest value each can take. */
const SITE_LIMIT_MINIMUMS = {
  requestsPerHour: 0,
  maxConcurrent: 1,
  // Not `tokensPerDay`: the settings read API redacts any key containing "token".
  budgetPerDay: 0,
  principalRequestsPerHour: 0,
} as const;

export type GenerationSiteSettings = Partial<Record<keyof typeof SITE_LIMIT_MINIMUMS, number>>;

/**
 * Each field on its own; a present but unusable field reads as its tightest
 * value, never as "no site limit" (`parseSiteLimits`). The platform ceilings
 * still bound whatever the site writes.
 */
export function parseGenerationSettings(value: unknown): GenerationSiteSettings {
  return parseSiteLimits(value, SITE_LIMIT_MINIMUMS, 'ai-generation', GENERATION_SETTINGS_KEY);
}

/** Write-time check (`assertSettingWritable`): `null` when acceptable, else the problem. */
export function validateGenerationSettings(value: unknown): string | null {
  return checkSiteLimits(value, SITE_LIMIT_MINIMUMS, GENERATION_SETTINGS_KEY);
}

export async function readGenerationSettings(db: Database, siteId: string): Promise<GenerationSiteSettings> {
  const [row] = await db
    .select()
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, GENERATION_SETTINGS_KEY)))
    .limit(1);
  return row ? parseGenerationSettings(row.value) : {};
}

/** A site may tighten the platform ceiling, never raise it. */
export function effectiveGenerationQuota(platform: GenerationQuota, site: GenerationSiteSettings): GenerationQuota {
  return {
    requestsPerHour: Math.min(platform.requestsPerHour, site.requestsPerHour ?? Infinity),
    maxConcurrent: Math.min(platform.maxConcurrent, site.maxConcurrent ?? Infinity),
    budgetPerDay: Math.min(platform.budgetPerDay, site.budgetPerDay ?? Infinity),
    principalRequestsPerHour: Math.min(platform.principalRequestsPerHour, site.principalRequestsPerHour ?? Infinity),
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type GenerationQuotaCode =
  | 'AI_GENERATION_QUOTA_EXCEEDED'
  | 'AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED'
  | 'AI_GENERATION_CONCURRENCY_LIMITED'
  | 'AI_GENERATION_BUDGET_EXCEEDED'
  | 'AI_GENERATION_QUOTA_UNAVAILABLE';

/**
 * A refused generation call. A `SkillError`, so a harness skill that hits it
 * reports the code on its result (MCP tool result, agent run) unchanged.
 */
export class GenerationQuotaError extends SkillError {
  declare readonly code: GenerationQuotaCode;
  readonly status: 429 | 503;
  /** Seconds until the exhausted window resets, for `Retry-After`. */
  readonly retryAfterSeconds?: number;

  constructor(code: GenerationQuotaCode, message: string, retryAfterSeconds?: number) {
    super(code, message, retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined);
    this.name = 'GenerationQuotaError';
    this.status = code === 'AI_GENERATION_QUOTA_UNAVAILABLE' ? 503 : 429;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The HTTP answer for a refused generation call: `{ errors }` + `Retry-After`. */
export function generationQuotaResponse(c: Context<AppEnv>, err: GenerationQuotaError): Response {
  if (err.retryAfterSeconds !== undefined) c.header('Retry-After', String(err.retryAfterSeconds));
  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      errors: [{
        code: err.code,
        message: err.message,
        ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      }],
    },
    err.status,
  );
}

const unavailable = () =>
  new GenerationQuotaError('AI_GENERATION_QUOTA_UNAVAILABLE', 'AI generation quota accounting is unavailable. Try again later.');

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/**
 * How long a concurrency slot key lives before it rotates (see `DecisionQuotaLedger`).
 * A slot leaked by a crashed isolate frees itself at the next rotation. The
 * trade-off: a call that started in the previous slot is not counted in the
 * next one, so right after a rotation the calls in flight can briefly reach
 * about twice `maxConcurrent`. That still bounds spend; the hourly and daily
 * dimensions are not affected.
 */
export const GENERATION_SLOT_WINDOW_MS = 300_000;

export interface GenerationReservation {
  reservedTokens: number;
  /** The provider was never called: return the request, the slot and the tokens. */
  release(): Promise<void>;
  /** The provider was called: keep the request, free the slot, true the tokens up to `charged`. */
  settle(chargedTokens: number): Promise<void>;
}

/** Who a call is charged to besides the site. `null`: background work, site dimensions only. */
export type GenerationPrincipal = AuthenticatedPrincipalRef | null;

function principalKey(principal: AuthenticatedPrincipalRef): string {
  const id = principal.type === 'user' ? principal.userId : principal.type === 'api_key' ? principal.apiKeyId : 'dev';
  return `${principal.type}:${encodeURIComponent(id)}`;
}

/**
 * Per-site generation counters. Keys are `gq:{siteId}:…` — a different prefix
 * from the decision quota's `dq:`, so the two never share a counter, and the
 * site id stays colon-segment 2 (the Cloudflare counter routes each site to
 * its own Durable Object).
 */
export class GenerationQuotaLedger {
  constructor(
    private readonly cache: CacheProvider,
    private readonly siteId: string,
    private readonly principal: GenerationPrincipal,
    private readonly quota: GenerationQuota,
    private readonly now: () => number = Date.now,
    private readonly slotWindowMs: number = GENERATION_SLOT_WINDOW_MS,
  ) {}

  private keys(at: number) {
    const hour = Math.floor(at / HOUR_MS);
    const day = Math.floor(at / DAY_MS);
    const slot = Math.floor(at / this.slotWindowMs);
    return {
      hour,
      day,
      principal: this.principal ? `gq:${this.siteId}:preq:${principalKey(this.principal)}:${hour}` : null,
      requests: `gq:${this.siteId}:req:${hour}`,
      running: `gq:${this.siteId}:run:${slot}`,
      tokens: `gq:${this.siteId}:tok:${day}`,
    };
  }

  async reserve(tokens: number): Promise<GenerationReservation> {
    // Larger than the whole daily budget can never pass: no `Retry-After`.
    if (tokens > this.quota.budgetPerDay) {
      throw new GenerationQuotaError(
        'AI_GENERATION_BUDGET_EXCEEDED',
        `This call's estimated cost of ${tokens} tokens exceeds the site's daily AI generation budget of ${this.quota.budgetPerDay}.`,
      );
    }
    const at = this.now();
    const keys = this.keys(at);
    const hourTtl = HOUR_MS / 1000 + 600;
    const nextHour = secondsUntil(at, (keys.hour + 1) * HOUR_MS);
    const hold = await takeQuotaCounters(
      this.cache,
      [
        // Principal first: one member over their share must not spend the site's.
        ...(keys.principal
          ? [{
              key: keys.principal,
              by: 1,
              limit: this.quota.principalRequestsPerHour,
              ttlSeconds: hourTtl,
              exceeded: () => new GenerationQuotaError(
                'AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED',
                `You reached your limit of ${this.quota.principalRequestsPerHour} AI generation calls per hour on this site.`,
                nextHour,
              ),
            }]
          : []),
        {
          key: keys.requests,
          by: 1,
          limit: this.quota.requestsPerHour,
          ttlSeconds: hourTtl,
          exceeded: () => new GenerationQuotaError(
            'AI_GENERATION_QUOTA_EXCEEDED',
            `This site reached its limit of ${this.quota.requestsPerHour} AI generation calls per hour.`,
            nextHour,
          ),
        },
        {
          key: keys.running,
          by: 1,
          limit: this.quota.maxConcurrent,
          ttlSeconds: Math.ceil((this.slotWindowMs * 2) / 1000),
          exceeded: () => new GenerationQuotaError(
            'AI_GENERATION_CONCURRENCY_LIMITED',
            `This site already has ${this.quota.maxConcurrent} AI generation calls in flight.`,
            1,
          ),
        },
        {
          key: keys.tokens,
          by: tokens,
          limit: this.quota.budgetPerDay,
          ttlSeconds: DAY_MS / 1000 + 600,
          exceeded: () => new GenerationQuotaError(
            'AI_GENERATION_BUDGET_EXCEEDED',
            `This site's daily AI generation budget of ${this.quota.budgetPerDay} estimated tokens is used up.`,
            secondsUntil(at, (keys.day + 1) * DAY_MS),
          ),
        },
      ],
      unavailable,
      'ai-generation',
    );
    const requestKeys: Array<[string, number]> = [[keys.requests, -1]];
    if (keys.principal) requestKeys.push([keys.principal, -1]);
    return {
      reservedTokens: tokens,
      release: () => hold.adjust([...requestKeys, [keys.running, -1], [keys.tokens, -tokens]]),
      settle: (charged) => hold.adjust([[keys.running, -1], [keys.tokens, charged - tokens]]),
    };
  }

  /**
   * Read-only pre-check, for a caller that writes something (the Copilot user
   * turn) before the call it is about to make. Refuses when an hourly or daily
   * counter is already at its limit; it reserves nothing, so the real
   * reservation at call time still decides. Unavailable counters fail closed.
   */
  async precheck(): Promise<void> {
    const at = this.now();
    const keys = this.keys(at);
    const read = async (key: string, ttl: number): Promise<number> => {
      let value: number;
      try {
        value = await this.cache.increment(key, 0, { ttl });
      } catch {
        throw unavailable();
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) throw unavailable();
      return value;
    };
    const hourTtl = HOUR_MS / 1000 + 600;
    const nextHour = secondsUntil(at, (keys.hour + 1) * HOUR_MS);
    if (keys.principal && (await read(keys.principal, hourTtl)) >= this.quota.principalRequestsPerHour) {
      throw new GenerationQuotaError(
        'AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED',
        `You reached your limit of ${this.quota.principalRequestsPerHour} AI generation calls per hour on this site.`,
        nextHour,
      );
    }
    if ((await read(keys.requests, hourTtl)) >= this.quota.requestsPerHour) {
      throw new GenerationQuotaError(
        'AI_GENERATION_QUOTA_EXCEEDED',
        `This site reached its limit of ${this.quota.requestsPerHour} AI generation calls per hour.`,
        nextHour,
      );
    }
    if ((await read(keys.tokens, DAY_MS / 1000 + 600)) >= this.quota.budgetPerDay) {
      throw new GenerationQuotaError(
        'AI_GENERATION_BUDGET_EXCEEDED',
        `This site's daily AI generation budget of ${this.quota.budgetPerDay} estimated tokens is used up.`,
        secondsUntil(at, (keys.day + 1) * DAY_MS),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Budget (who is charged, where the counters live)
// ---------------------------------------------------------------------------

export interface GenerationBudget {
  /** The runtime's atomic counter. Missing → every charged call is refused (fail closed). */
  cache: CacheProvider | undefined;
  siteId: string;
  principal: GenerationPrincipal;
  /** Effective limits; read lazily so building a provider never touches the database. */
  quota: () => Promise<GenerationQuota>;
  now?: () => number;
}

/** Memoized effective quota: platform env ceilings, tightened by the site setting. */
function lazyQuota(db: Database, siteId: string, env: Parameters<typeof generationQuotaFromEnv>[0]): () => Promise<GenerationQuota> {
  let pending: Promise<GenerationQuota> | undefined;
  return () => {
    pending ??= readGenerationSettings(db, siteId)
      .then((site) => effectiveGenerationQuota(generationQuotaFromEnv(env), site))
      .catch(() => {
        // A site limit that cannot be read could be tighter than the platform: fail closed.
        pending = undefined;
        throw unavailable();
      });
    return pending;
  };
}

/** The budget of an authenticated request: its site, its principal, the runtime cache. */
export function generationBudgetForRequest(c: Context<AppEnv>): GenerationBudget {
  const siteId = c.get('siteId');
  return {
    cache: c.get('runtime')?.cache,
    siteId,
    principal: principalRefFromAuth(c.get('auth'), siteId),
    quota: lazyQuota(c.get('db'), siteId, c.env as GenerationQuotaEnv | undefined),
  };
}

/** The budget of background work (queue workers). `principal: null` charges the site only. */
export function generationBudgetForJob(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  principal: GenerationPrincipal;
  env: Parameters<typeof generationQuotaFromEnv>[0];
}): GenerationBudget {
  return {
    cache: input.cache,
    siteId: input.siteId,
    principal: input.principal,
    quota: lazyQuota(input.db, input.siteId, input.env),
  };
}

// ---------------------------------------------------------------------------
// Estimate
// ---------------------------------------------------------------------------

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/** Bytes per token assumed for prompt text when reserving (settlement uses the real count). */
const RESERVE_BYTES_PER_TOKEN = 4;

/**
 * Tokens reserved before the call: the text of every message and the system
 * slot, attachments by their own estimate, the tool catalogue when tools are
 * offered, and the output cap. An estimate for admission; the provider's
 * reported usage replaces it at settlement.
 */
export function estimateGenerationTokens(messages: readonly LLMMessage[], options: LLMChatOptions = {}): {
  input: number;
  output: number;
} {
  const text = messages.reduce((sum, m) => sum + utf8Bytes(m.content) + 16, 0)
    + utf8Bytes(options.systemPrompt ?? COPILOT_SYSTEM_PROMPT);
  const attachments = messages.reduce(
    (sum, m) => sum + (m.attachments ?? []).reduce((acc, a) => acc + estimateAttachmentTokens(a), 0),
    0,
  );
  const tools = options.tools === false ? 0 : chatToolCatalogueTokens();
  return {
    input: Math.ceil(text / RESERVE_BYTES_PER_TOKEN) + attachments + tools,
    output: options.maxOutputTokens ?? DEFAULT_CHAT_MAX_OUTPUT_TOKENS,
  };
}

function chargedTokens(response: LLMResponse, estimate: { input: number; output: number }): number {
  const usage = response.usage;
  return (usage?.inputTokens ?? estimate.input) + (usage?.outputTokens ?? estimate.output);
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

/** Errors thrown before the provider sends anything: the reservation is returned. */
function failedBeforeSend(err: unknown): boolean {
  return err instanceof LLMContextLimitError || err instanceof LLMAttachmentsUnsupportedError;
}

async function ledgerFor(budget: GenerationBudget): Promise<GenerationQuotaLedger> {
  if (!budget.cache) throw unavailable();
  const quota = await budget.quota();
  return new GenerationQuotaLedger(budget.cache, budget.siteId, budget.principal, quota, budget.now);
}

/**
 * Wraps a provider so every `chat` is reserved against the site's generation
 * quota first, and settled with the reported usage after. A refusal throws
 * {@link GenerationQuotaError} and the inner provider is never called.
 */
export function withGenerationQuota(provider: LLMProvider, budget: GenerationBudget): LLMProvider {
  return {
    chat: async (messages, options) => {
      const estimate = estimateGenerationTokens(messages, options ?? {});
      const ledger = await ledgerFor(budget);
      const reservation = await ledger.reserve(estimate.input + estimate.output);
      let response: LLMResponse;
      try {
        response = await provider.chat(messages, options);
      } catch (err) {
        if (failedBeforeSend(err)) await reservation.release();
        else await reservation.settle(reservation.reservedTokens);
        throw err;
      }
      await reservation.settle(chargedTokens(response, estimate));
      return response;
    },
  };
}

/**
 * Pre-check for a caller that stores something before it calls the provider
 * (the Copilot user turn). No-op when no provider is configured.
 */
export async function precheckGenerationQuota(env: LLMProviderEnv, budget: GenerationBudget): Promise<void> {
  if (!hasConfiguredLLMProvider(env)) return;
  await (await ledgerFor(budget)).precheck();
}

/**
 * The Copilot provider (`createLLMProvider`) with the generation quota. With no
 * provider configured it is the `EchoProvider`, which calls no model and is
 * neither charged nor refused.
 */
export function createBudgetedLLMProvider(env: LLMProviderEnv, budget: GenerationBudget): LLMProvider {
  const provider = createLLMProvider(env);
  return hasConfiguredLLMProvider(env) ? withGenerationQuota(provider, budget) : provider;
}

/**
 * The generation-skill provider (`createConfiguredLLMProvider`) with the
 * generation quota; `null` when no provider is configured, as before.
 */
export function createConfiguredBudgetedLLM(env: LLMProviderEnv, budget: GenerationBudget): ConfiguredLLM | null {
  const configured = createConfiguredLLMProvider(env);
  return configured ? { ...configured, provider: withGenerationQuota(configured.provider, budget) } : null;
}
