/**
 * Per-site budget for machine-translation provider calls that are not a
 * language model (security hardening, MT budget).
 *
 * The site's language model is charged to the generation quota
 * (`generation-quota.ts`) like every other model call. DeepL is different: its
 * key (`DEEPL_API_KEY`) is an INSTANCE credential shared by every site, billed
 * per character, and before this budget nothing bounded how much of it one
 * site, one member or one request could spend. One site draining the shared
 * character quota answers `456` to every other site.
 *
 * Every DeepL provider is built by `buildMtProviders` (`machine-translation.ts`)
 * and wrapped with {@link withMtQuota}, which charges this budget BEFORE the
 * provider is called. `mt-quota.wiring.test.ts` pins that no other DeepL call
 * site exists.
 *
 * Dimensions (platform ceilings from the environment; a site may tighten them
 * in its `machineTranslation` setting, never raise them):
 *   MT_SITE_REQUESTS_PER_HOUR       provider calls per site per clock hour              (1000)
 *   MT_SITE_CHARS_PER_DAY           source characters per site per UTC day              (1,000,000)
 *   MT_PRINCIPAL_REQUESTS_PER_HOUR  provider calls per user / API key per site per hour (300)
 *
 * Mechanics are the other quotas' (`quota-ledger.ts`): atomic
 * `CacheProvider.increment` from the runtime (never a CF binding, never the
 * rate limiter's per-isolate fallback). Accounting that is unavailable FAILS
 * CLOSED: `503 MT_QUOTA_UNAVAILABLE`, the provider is not called. A limit of
 * `0` is a kill switch. Background work with no principal (locale jobs, the
 * `translate` Flow operation) is charged to the site dimensions only.
 *
 * Keys are `mq:{siteId}:…` with the site id in colon-segment 2, so the
 * Cloudflare counter routes each site to its own Durable Object.
 */
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { readBound } from './decision-provider';
import { principalRefFromAuth, type AuthenticatedPrincipalRef } from './effective-capability-service';
import { DAY_MS, HOUR_MS, secondsUntil, takeQuotaCounters } from './quota-ledger';
import type { MtProvider } from './translation-memory';

/** `lumibase_settings` key holding a site's tighter MT limits. */
export const MT_SETTINGS_KEY = 'machineTranslation';

export interface MtQuota {
  /** Provider calls per site per clock hour. `0` admits none. */
  requestsPerHour: number;
  /** Source characters per site per UTC day. `0` admits none. */
  charsPerDay: number;
  /** Provider calls per principal per site per clock hour. `0` admits none. */
  principalRequestsPerHour: number;
}

export const DEFAULT_MT_QUOTA: MtQuota = {
  requestsPerHour: 1_000,
  charsPerDay: 1_000_000,
  principalRequestsPerHour: 300,
};

export interface MtQuotaEnv {
  MT_SITE_REQUESTS_PER_HOUR?: string;
  MT_SITE_CHARS_PER_DAY?: string;
  MT_PRINCIPAL_REQUESTS_PER_HOUR?: string;
}

type EnvLike = MtQuotaEnv | Readonly<Record<string, unknown>> | undefined;

const envString = (env: EnvLike, name: keyof MtQuotaEnv): string | undefined => {
  const value = (env as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
};

/** Platform ceilings; invalid values fall back to the defaults with a warning. */
export function mtQuotaFromEnv(env: EnvLike): MtQuota {
  const d = DEFAULT_MT_QUOTA;
  return {
    requestsPerHour: readBound(envString(env, 'MT_SITE_REQUESTS_PER_HOUR'), d.requestsPerHour, 0, 1_000_000, 'MT_SITE_REQUESTS_PER_HOUR'),
    charsPerDay: readBound(envString(env, 'MT_SITE_CHARS_PER_DAY'), d.charsPerDay, 0, 1_000_000_000, 'MT_SITE_CHARS_PER_DAY'),
    principalRequestsPerHour: readBound(
      envString(env, 'MT_PRINCIPAL_REQUESTS_PER_HOUR'), d.principalRequestsPerHour, 0, 1_000_000, 'MT_PRINCIPAL_REQUESTS_PER_HOUR',
    ),
  };
}

const siteSettingsSchema = z.object({
  requestsPerHour: z.number().int().min(0).optional(),
  charsPerDay: z.number().int().min(0).optional(),
  principalRequestsPerHour: z.number().int().min(0).optional(),
});

export type MtSiteSettings = z.infer<typeof siteSettingsSchema>;

/** Malformed reads as "no site limits": the platform ceilings still apply. */
export function parseMtSettings(value: unknown): MtSiteSettings {
  const parsed = siteSettingsSchema.safeParse(value ?? {});
  if (!parsed.success) {
    console.warn(`[mt-quota] ignoring malformed "${MT_SETTINGS_KEY}" setting; platform limits apply`);
    return {};
  }
  return parsed.data;
}

export async function readMtSettings(db: Database, siteId: string): Promise<MtSiteSettings> {
  const [row] = await db
    .select()
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, MT_SETTINGS_KEY)))
    .limit(1);
  return row ? parseMtSettings(row.value) : {};
}

/** A site may tighten the platform ceiling, never raise it. */
export function effectiveMtQuota(platform: MtQuota, site: MtSiteSettings): MtQuota {
  return {
    requestsPerHour: Math.min(platform.requestsPerHour, site.requestsPerHour ?? Infinity),
    charsPerDay: Math.min(platform.charsPerDay, site.charsPerDay ?? Infinity),
    principalRequestsPerHour: Math.min(platform.principalRequestsPerHour, site.principalRequestsPerHour ?? Infinity),
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type MtQuotaCode =
  | 'MT_QUOTA_EXCEEDED'
  | 'MT_PRINCIPAL_QUOTA_EXCEEDED'
  | 'MT_BUDGET_EXCEEDED'
  | 'MT_QUOTA_UNAVAILABLE';

export class MtQuotaError extends Error {
  readonly status: 429 | 503;
  /** Seconds until the exhausted window resets. Absent when waiting cannot help (kill switch, over the whole budget). */
  readonly retryAfterSeconds?: number;

  constructor(readonly code: MtQuotaCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'MtQuotaError';
    this.status = code === 'MT_QUOTA_UNAVAILABLE' ? 503 : 429;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const unavailable = () => new MtQuotaError('MT_QUOTA_UNAVAILABLE', 'Machine translation quota accounting is unavailable. Try again later.');

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type MtPrincipal = AuthenticatedPrincipalRef | null;

function principalKey(principal: AuthenticatedPrincipalRef): string {
  const id = principal.type === 'user' ? principal.userId : principal.type === 'api_key' ? principal.apiKeyId : 'dev';
  return `${principal.type}:${encodeURIComponent(id)}`;
}

export class MtQuotaLedger {
  constructor(
    private readonly cache: CacheProvider,
    private readonly siteId: string,
    private readonly principal: MtPrincipal,
    private readonly quota: MtQuota,
    private readonly now: () => number = Date.now,
  ) {}

  /** Charges one provider call of `chars` source characters, or throws {@link MtQuotaError}. */
  async charge(chars: number): Promise<void> {
    const q = this.quota;
    if (q.requestsPerHour === 0 || q.charsPerDay === 0 || (this.principal && q.principalRequestsPerHour === 0)) {
      throw new MtQuotaError('MT_BUDGET_EXCEEDED', 'Machine translation is switched off for this site.');
    }
    if (chars > q.charsPerDay) {
      throw new MtQuotaError(
        'MT_BUDGET_EXCEEDED',
        `This text of ${chars} characters exceeds the site's daily machine translation budget of ${q.charsPerDay}.`,
      );
    }
    const at = this.now();
    const hour = Math.floor(at / HOUR_MS);
    const day = Math.floor(at / DAY_MS);
    const hourTtl = HOUR_MS / 1000 + 600;
    const nextHour = secondsUntil(at, (hour + 1) * HOUR_MS);
    await takeQuotaCounters(
      this.cache,
      [
        // Principal first: one member over their share must not spend the site's.
        ...(this.principal
          ? [{
              key: `mq:${this.siteId}:preq:${principalKey(this.principal)}:${hour}`,
              by: 1,
              limit: q.principalRequestsPerHour,
              ttlSeconds: hourTtl,
              exceeded: () => new MtQuotaError(
                'MT_PRINCIPAL_QUOTA_EXCEEDED',
                `You reached your limit of ${q.principalRequestsPerHour} machine translations per hour on this site.`,
                nextHour,
              ),
            }]
          : []),
        {
          key: `mq:${this.siteId}:req:${hour}`,
          by: 1,
          limit: q.requestsPerHour,
          ttlSeconds: hourTtl,
          exceeded: () => new MtQuotaError(
            'MT_QUOTA_EXCEEDED',
            `This site reached its limit of ${q.requestsPerHour} machine translations per hour.`,
            nextHour,
          ),
        },
        {
          key: `mq:${this.siteId}:chr:${day}`,
          by: chars,
          limit: q.charsPerDay,
          ttlSeconds: DAY_MS / 1000 + 600,
          exceeded: () => new MtQuotaError(
            'MT_BUDGET_EXCEEDED',
            `This site's daily machine translation budget of ${q.charsPerDay} characters is used up.`,
            secondsUntil(at, (day + 1) * DAY_MS),
          ),
        },
      ],
      unavailable,
      'mt-quota',
    );
    // Nothing to settle: a DeepL call is billed by the characters sent, which
    // is what was charged. A failed call keeps its charge (it may have been billed).
  }
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

export interface MtBudget {
  /** The runtime's atomic counter. Missing → every charged call is refused (fail closed). */
  cache: CacheProvider | undefined;
  siteId: string;
  principal: MtPrincipal;
  quota: () => Promise<MtQuota>;
  now?: () => number;
}

function lazyQuota(db: Database | undefined, siteId: string, env: EnvLike): () => Promise<MtQuota> {
  let pending: Promise<MtQuota> | undefined;
  return () => {
    pending ??= (db ? readMtSettings(db, siteId) : Promise.reject(new Error('no database')))
      .then((site) => effectiveMtQuota(mtQuotaFromEnv(env), site))
      .catch(() => {
        // A site limit that cannot be read could be tighter than the platform: fail closed.
        pending = undefined;
        throw unavailable();
      });
    return pending;
  };
}

/** The budget of an authenticated request: its site, its principal, the runtime cache. */
export function mtBudgetForRequest(c: Context<AppEnv>): MtBudget {
  const siteId = c.get('siteId');
  return {
    cache: c.get('runtime')?.cache,
    siteId,
    principal: principalRefFromAuth(c.get('auth'), siteId),
    quota: lazyQuota(c.get('db'), siteId, c.env as EnvLike),
  };
}

/** The budget of background work. `principal: null` charges the site only. */
export function mtBudgetForJob(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  principal: MtPrincipal;
  env: EnvLike;
}): MtBudget {
  return { cache: input.cache, siteId: input.siteId, principal: input.principal, quota: lazyQuota(input.db, input.siteId, input.env) };
}

/** Wraps a provider so every call is charged to the site's MT budget first. */
export function withMtQuota(provider: MtProvider, budget: MtBudget): MtProvider {
  return {
    name: provider.name,
    translate: async (input) => {
      if (!budget.cache) throw unavailable();
      const quota = await budget.quota();
      await new MtQuotaLedger(budget.cache, budget.siteId, budget.principal, quota, budget.now).charge(input.text.length);
      return provider.translate(input);
    },
  };
}
