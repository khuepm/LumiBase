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
 *   MT_PRINCIPAL_CHARS_PERCENT      share of the site's daily characters one user / API key
 *                                   may use per UTC day, in percent                        (50)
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
  /**
   * Percent of `charsPerDay` one principal may use per UTC day (round 2).
   * Requests alone let one member spend the whole site's characters in 300
   * large calls. `0` admits none; `100` is no per-principal share. Default
   * 50 (round 3): at 25 a single-editor site could never translate an item
   * of more than a quarter of its daily characters.
   */
  principalCharsPercent: number;
}

export const DEFAULT_MT_QUOTA: MtQuota = {
  requestsPerHour: 1_000,
  charsPerDay: 1_000_000,
  principalRequestsPerHour: 300,
  principalCharsPercent: 50,
};

export interface MtQuotaEnv {
  MT_SITE_REQUESTS_PER_HOUR?: string;
  MT_SITE_CHARS_PER_DAY?: string;
  MT_PRINCIPAL_REQUESTS_PER_HOUR?: string;
  MT_PRINCIPAL_CHARS_PERCENT?: string;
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
    principalCharsPercent: readBound(
      envString(env, 'MT_PRINCIPAL_CHARS_PERCENT'), d.principalCharsPercent, 0, 100, 'MT_PRINCIPAL_CHARS_PERCENT',
    ),
  };
}

const SITE_SETTING_FIELDS = ['requestsPerHour', 'charsPerDay', 'principalRequestsPerHour', 'principalCharsPercent'] as const;

const validSettingField = (raw: unknown): raw is number => typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;

export type MtSiteSettings = Partial<MtQuota>;

/**
 * Each field is read on its own (security hardening, MT budget). One bad
 * field used to drop the whole setting, so `{ requestsPerHour: 0,
 * charsPerDay: "lots" }` lost the `0` kill switch. A present but invalid
 * field (`"0"`, `-5`, `1.5`, `"lots"`) now reads as its TIGHTEST value, `0`
 * (round 2): a site that meant to switch translation off with the string
 * `"0"` is switched off, not given the platform ceiling. A malformed setting
 * as a whole (not an object) switches every dimension off for the same
 * reason. Writers refuse such values up front ({@link validateMtSettings}).
 */
export function parseMtSettings(value: unknown): MtSiteSettings {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    console.warn(`[mt-quota] malformed "${MT_SETTINGS_KEY}" setting; machine translation is switched off for the site until it is fixed`);
    return Object.fromEntries(SITE_SETTING_FIELDS.map((field) => [field, 0])) as MtSiteSettings;
  }
  const record = value as Record<string, unknown>;
  const out: MtSiteSettings = {};
  for (const field of SITE_SETTING_FIELDS) {
    const raw = record[field];
    if (raw === undefined || raw === null) continue;
    if (validSettingField(raw)) {
      out[field] = raw;
    } else {
      console.warn(`[mt-quota] invalid "${MT_SETTINGS_KEY}.${field}" reads as 0 (switched off) until it is fixed`);
      out[field] = 0;
    }
  }
  return out;
}

/**
 * Write-time check of the `machineTranslation` setting (`assertSettingWritable`):
 * `null` when valid, else the problem. Every present field must be a
 * non-negative integer; unknown fields are refused so a typo is not silently
 * ignored. `principalCharsPercent` is at most 100.
 */
export function validateMtSettings(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `"${MT_SETTINGS_KEY}" must be an object of limits (${SITE_SETTING_FIELDS.join(', ')}).`;
  }
  for (const [field, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!(SITE_SETTING_FIELDS as readonly string[]).includes(field)) {
      return `"${MT_SETTINGS_KEY}.${field}" is not a machine translation limit (${SITE_SETTING_FIELDS.join(', ')}).`;
    }
    if (raw === null) continue;
    if (!validSettingField(raw)) return `"${MT_SETTINGS_KEY}.${field}" must be a non-negative integer.`;
    if (field === 'principalCharsPercent' && raw > 100) return `"${MT_SETTINGS_KEY}.principalCharsPercent" is a percentage (0–100).`;
  }
  return null;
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
    principalCharsPercent: Math.min(platform.principalCharsPercent, site.principalCharsPercent ?? Infinity),
  };
}

/**
 * A share of a limit that is never 0 while the limit is not (round 2): with
 * `floor`, a site limit of 1 gave background work a share of 0, which was
 * reported as "switched off".
 */
export function shareOf(limit: number, fraction: number): number {
  if (limit <= 0 || fraction <= 0) return 0;
  return Math.max(1, Math.floor(limit * fraction));
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type MtQuotaCode =
  | 'MT_QUOTA_EXCEEDED'
  | 'MT_PRINCIPAL_QUOTA_EXCEEDED'
  | 'MT_BUDGET_EXCEEDED'
  | 'MT_QUOTA_UNAVAILABLE';

/**
 * Why a call was refused, for callers that must tell "wait" from "never":
 *   window       a window is used up; `retryAfterSeconds` says when it resets
 *   switched_off a limit is 0 (kill switch); waiting does not help
 *   too_large    this work alone is larger than a whole window; waiting does not help
 *   unavailable  the accounting could not be reached
 */
export type MtQuotaReason = 'window' | 'switched_off' | 'too_large' | 'unavailable';

export class MtQuotaError extends Error {
  readonly status: 429 | 503;
  /** Seconds until the exhausted window resets. Absent when waiting cannot help (kill switch, over the whole budget). */
  readonly retryAfterSeconds?: number;
  readonly reason: MtQuotaReason;

  constructor(readonly code: MtQuotaCode, message: string, retryAfterSeconds?: number, reason?: MtQuotaReason) {
    super(message);
    this.name = 'MtQuotaError';
    this.status = code === 'MT_QUOTA_UNAVAILABLE' ? 503 : 429;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    this.reason = reason ?? (code === 'MT_QUOTA_UNAVAILABLE' ? 'unavailable' : retryAfterSeconds !== undefined ? 'window' : 'too_large');
  }
}

const unavailable = () => new MtQuotaError('MT_QUOTA_UNAVAILABLE', 'Machine translation quota accounting is unavailable. Try again later.');

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/**
 * Who a call is charged to:
 *   a principal      a request's user or API key (site + principal dimensions)
 *   'unattributed'   a request whose principal has no id (e.g. a Cloudflare
 *                    Access session): one shared principal bucket, never none
 *   null             background work (locale jobs, the `translate` Flow
 *                    operation): the site dimensions plus the background share
 */
export type MtPrincipal = AuthenticatedPrincipalRef | 'unattributed' | null;

/**
 * Share of the site's hourly calls and daily characters that background work
 * may use. A locale job used to be able to take the whole hourly DeepL budget
 * and leave editors with `429` until the hour turned.
 */
export const MT_BACKGROUND_SHARE = 0.5;

function principalKey(principal: AuthenticatedPrincipalRef | 'unattributed'): string {
  if (principal === 'unattributed') return 'unattributed';
  const id = principal.type === 'user' ? principal.userId : principal.type === 'api_key' ? principal.apiKeyId : 'dev';
  return `${principal.type}:${encodeURIComponent(id)}`;
}

/** Counters a reservation took; `release` gives back what was not used. Never throws. */
export interface MtReservation {
  release(unused: { requests: number; chars: number }): Promise<void>;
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
    await this.reserve(1, chars);
    // Nothing to settle: a DeepL call is billed by the characters sent, which
    // is what was charged. A failed call keeps its charge (it may have been billed).
  }

  /**
   * Takes `requests` provider calls and `chars` characters at once, all or
   * nothing (security hardening, MT budget). A job that needs more than a
   * whole window of the site (or of the background share) is refused as
   * `too_large` without touching a counter; one over a principal's daily
   * share, or that does not fit what is left of a window, is refused with
   * `retryAfterSeconds` and nothing stays taken.
   */
  async reserve(requests: number, chars: number): Promise<MtReservation> {
    const q = this.quota;
    const background = this.principal === null;
    const bgRequests = shareOf(q.requestsPerHour, MT_BACKGROUND_SHARE);
    const bgChars = shareOf(q.charsPerDay, MT_BACKGROUND_SHARE);
    const principalChars = shareOf(q.charsPerDay, q.principalCharsPercent / 100);
    if (
      q.requestsPerHour === 0 || q.charsPerDay === 0
      || (this.principal && (q.principalRequestsPerHour === 0 || principalChars === 0))
      || (background && (bgRequests === 0 || bgChars === 0))
    ) {
      throw new MtQuotaError('MT_BUDGET_EXCEEDED', 'Machine translation is switched off for this site.', undefined, 'switched_off');
    }
    // Larger than the whole budget it draws on: waiting never helps.
    const charLimit = background ? bgChars : q.charsPerDay;
    if (chars > charLimit) {
      throw new MtQuotaError(
        'MT_BUDGET_EXCEEDED',
        `This translation of ${chars} characters exceeds the daily machine translation budget of ${charLimit}${background ? ' for background work' : ''} on this site.`,
        undefined,
        'too_large',
      );
    }
    const at = this.now();
    const day = Math.floor(at / DAY_MS);
    const nextDay = secondsUntil(at, (day + 1) * DAY_MS);
    // Within the site budget but larger than one principal's whole daily share:
    // waiting never helps, so no Retry-After. A 429 with its own message (split
    // the job, or an operator raises `MT_PRINCIPAL_CHARS_PERCENT` /
    // `principalCharsPercent`); nothing is taken. A job that fits the share but
    // not today's remainder is refused below, with Retry-After.
    if (this.principal && chars > principalChars) {
      throw new MtQuotaError(
        'MT_PRINCIPAL_QUOTA_EXCEEDED',
        `This translation of ${chars} characters is larger than your whole daily share of ${principalChars} machine translation characters on this site, so it can never fit: split it into smaller parts, or ask an administrator to raise the share (MT_PRINCIPAL_CHARS_PERCENT, or principalCharsPercent in the site's machineTranslation setting).`,
        undefined,
        'too_large',
      );
    }
    const requestLimit = Math.min(q.requestsPerHour, this.principal ? q.principalRequestsPerHour : bgRequests);
    if (requests > requestLimit) {
      throw new MtQuotaError(
        'MT_BUDGET_EXCEEDED',
        `This translation needs ${requests} provider calls; at most ${requestLimit} are allowed per hour.`,
        undefined,
        'too_large',
      );
    }
    const hour = Math.floor(at / HOUR_MS);
    const hourTtl = HOUR_MS / 1000 + 600;
    const dayTtl = DAY_MS / 1000 + 600;
    const nextHour = secondsUntil(at, (hour + 1) * HOUR_MS);
    const keys = {
      preq: this.principal ? `mq:${this.siteId}:preq:${principalKey(this.principal)}:${hour}` : null,
      // At 100% the share is the site's own limit: no second counter.
      pchr: this.principal && principalChars < q.charsPerDay ? `mq:${this.siteId}:pchr:${principalKey(this.principal)}:${day}` : null,
      bgreq: background ? `mq:${this.siteId}:bgreq:${hour}` : null,
      bgchr: background ? `mq:${this.siteId}:bgchr:${day}` : null,
      req: `mq:${this.siteId}:req:${hour}`,
      chr: `mq:${this.siteId}:chr:${day}`,
    };
    const hold = await takeQuotaCounters(
      this.cache,
      [
        // Principal first: one member over their share must not spend the site's.
        ...(keys.preq
          ? [{
              key: keys.preq,
              by: requests,
              limit: q.principalRequestsPerHour,
              ttlSeconds: hourTtl,
              exceeded: () => new MtQuotaError(
                'MT_PRINCIPAL_QUOTA_EXCEEDED',
                `You reached your limit of ${q.principalRequestsPerHour} machine translations per hour on this site.`,
                nextHour,
              ),
            }]
          : []),
        ...(keys.pchr
          ? [{
              key: keys.pchr,
              by: chars,
              limit: principalChars,
              ttlSeconds: dayTtl,
              exceeded: () => new MtQuotaError(
                'MT_PRINCIPAL_QUOTA_EXCEEDED',
                `You used your share of ${principalChars} machine translation characters today on this site.`,
                nextDay,
              ),
            }]
          : []),
        // Background share before the site: a job over its share leaves the rest to editors.
        ...(keys.bgreq && keys.bgchr
          ? [
              {
                key: keys.bgreq,
                by: requests,
                limit: bgRequests,
                ttlSeconds: hourTtl,
                exceeded: () => new MtQuotaError(
                  'MT_QUOTA_EXCEEDED',
                  `Background work reached its share of ${bgRequests} machine translations per hour on this site.`,
                  nextHour,
                ),
              },
              {
                key: keys.bgchr,
                by: chars,
                limit: bgChars,
                ttlSeconds: dayTtl,
                exceeded: () => new MtQuotaError(
                  'MT_BUDGET_EXCEEDED',
                  `Background work used its share of ${bgChars} machine translation characters today on this site.`,
                  nextDay,
                ),
              },
            ]
          : []),
        {
          key: keys.req,
          by: requests,
          limit: q.requestsPerHour,
          ttlSeconds: hourTtl,
          exceeded: () => new MtQuotaError(
            'MT_QUOTA_EXCEEDED',
            `This site reached its limit of ${q.requestsPerHour} machine translations per hour.`,
            nextHour,
          ),
        },
        {
          key: keys.chr,
          by: chars,
          limit: q.charsPerDay,
          ttlSeconds: dayTtl,
          exceeded: () => new MtQuotaError(
            'MT_BUDGET_EXCEEDED',
            `This site's daily machine translation budget of ${q.charsPerDay} characters is used up.`,
            nextDay,
          ),
        },
      ],
      unavailable,
      'mt-quota',
    );
    return {
      release: async (unused) => {
        const r = Math.max(0, Math.min(requests, unused.requests));
        const c = Math.max(0, Math.min(chars, unused.chars));
        const changes: Array<readonly [string, number]> = [];
        for (const key of [keys.preq, keys.bgreq, keys.req]) if (key) changes.push([key, -r]);
        for (const key of [keys.pchr, keys.bgchr, keys.chr]) if (key) changes.push([key, -c]);
        await hold.adjust(changes);
      },
    };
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
    // A request is never background work: without a principal id it shares one bucket.
    principal: principalRefFromAuth(c.get('auth'), siteId) ?? 'unattributed',
    quota: lazyQuota(c.get('db'), siteId, c.env as EnvLike),
  };
}

/** The budget of background work. `principal: null` charges the site and the background share. */
export function mtBudgetForJob(input: {
  db: Database;
  siteId: string;
  cache: CacheProvider | undefined;
  principal: MtPrincipal;
  env: EnvLike;
}): MtBudget {
  return { cache: input.cache, siteId: input.siteId, principal: input.principal, quota: lazyQuota(input.db, input.siteId, input.env) };
}

/**
 * Wraps a provider so every call is charged to the site's MT budget first.
 *
 * `reserve` pre-pays a whole job in one atomic step (security hardening, MT
 * budget): the calls it covers draw on that credit instead of the counters,
 * so a job that does not fit is refused before its first paid call, at no
 * cost, instead of on call 301 after paying for 300. `releaseUnused` gives
 * back whatever credit a job did not use (a call that was made keeps its
 * charge: it may have been billed).
 */
export function withMtQuota(provider: MtProvider, budget: MtBudget): MtProvider {
  const credit = { requests: 0, chars: 0 };
  let reservation: MtReservation | null = null;
  const ledger = async (): Promise<MtQuotaLedger> => {
    if (!budget.cache) throw unavailable();
    const quota = await budget.quota();
    return new MtQuotaLedger(budget.cache, budget.siteId, budget.principal, quota, budget.now);
  };
  const spend = async (chars: number): Promise<void> => {
    if (credit.requests >= 1 && credit.chars >= chars) {
      credit.requests -= 1;
      credit.chars -= chars;
      return;
    }
    await (await ledger()).charge(chars);
  };
  const releaseUnused = async (): Promise<void> => {
    const held = reservation;
    reservation = null;
    const unused = { ...credit };
    credit.requests = 0;
    credit.chars = 0;
    if (held && (unused.requests > 0 || unused.chars > 0)) await held.release(unused);
  };
  const wrapped: MtProvider = {
    name: provider.name,
    ...(provider.model ? { model: provider.model } : {}),
    translate: async (input) => {
      await spend(input.text.length);
      return provider.translate(input);
    },
    reserve: async (work) => {
      await releaseUnused();
      if (work.requests <= 0) return;
      reservation = await (await ledger()).reserve(work.requests, work.chars);
      credit.requests = work.requests;
      credit.chars = work.chars;
    },
    releaseUnused,
  };
  const batch = provider.translateBatch?.bind(provider);
  if (batch) {
    wrapped.translateBatch = async (input) => {
      await spend(input.texts.reduce((sum, text) => sum + text.length, 0));
      return batch(input);
    };
  }
  return wrapped;
}
