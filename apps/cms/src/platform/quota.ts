import type { Context } from 'hono';
import { sql } from 'drizzle-orm';
import {
  entitlementDenialBody,
  type AuthorizeDecision,
  type EntitlementDenial,
  type EntitlementDenialBody,
  type EntitlementSurface,
  type EntitlementWarning,
  type TenantRef,
} from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { systemDbFor, systemDbForSite } from '../middleware/db';
import { allowedDecision } from './defaults';
import { isPlatformSeamRegistered, platform } from './registry';
import { reportSeamFailure, seamContextFor, tenantRefFor } from './request';
import type { CmsSeamContext } from './types';

/**
 * Count dimensions (#1113): sites, seats, hostnames, stored bytes and agent
 * runs an organization holds.
 *
 * A request dimension (`api.requests`) is asked once per request by
 * `withEntitlement`. A count dimension is asked at the service layer,
 * immediately before the write that consumes it, through a {@link QuotaGate}:
 *
 *  - With no entitlement resolver registered the gate is {@link NO_QUOTA}:
 *    `admit` runs the write on the caller's own database handle and nothing
 *    else — no lookup, no lock, no count, no transaction.
 *  - With one registered, `admit` opens a transaction on the system database,
 *    takes a transaction-scoped advisory lock for the organization and the
 *    dimension, counts what the organization holds on that transaction, asks
 *    the resolver with `current`, and runs the write on the same transaction.
 *    Two concurrent creations at `limit - 1` are serialised by the lock, so
 *    the second one counts the first and is refused.
 *
 * Everything runs on one connection: a waiter never holds a second one, so a
 * small pool cannot deadlock on the lock.
 *
 * A refusal is `403` with the shared `LIMIT_EXCEEDED` body, plus `current` and
 * the resolver's optional `upgradeUrl`. An allowed decision may carry a
 * warning (the soft limit), relayed in `X-Lumi-Entitlement-Warning` and never
 * a refusal. A resolver that throws, or does not answer within
 * {@link QUOTA_AUTHORIZE_TIMEOUT_MS}, is logged and the write proceeds.
 */

/** What a count dimension needs to be asked about one write. */
export interface QuotaCheck {
  dimension: string;
  /** How much the write consumes. Defaults to 1. */
  amount?: number;
  /** The site the write is for; `null` on the organization plane. */
  siteId: string | null;
  /**
   * The owning organization when the caller already knows it (organization
   * routes). Otherwise the gate resolves it from `siteId` through the cached
   * site → organization lookup.
   */
  organizationId?: string | null;
  /**
   * What the organization holds now, read on `db` (the gate's transaction).
   * Called only when a resolver is registered.
   */
  count: (db: Database, tenant: TenantRef) => Promise<number>;
}

/** Thrown by a gate that refuses. Every surface turns it into the same body. */
export class QuotaExceededError extends Error {
  readonly status = 403 as const;
  constructor(readonly denial: EntitlementDenial) {
    super(`Limit exceeded for ${denial.dimension}.`);
    this.name = 'QuotaExceededError';
  }

  body(): EntitlementDenialBody {
    return entitlementDenialBody(this.denial);
  }
}

export function isQuotaExceededError(err: unknown): err is QuotaExceededError {
  return err instanceof QuotaExceededError;
}

export interface QuotaGate {
  /** `false` when no resolver is registered: `admit` only runs the write. */
  readonly active: boolean;
  /**
   * Check the dimension and run `write` under its lock. `write` receives the
   * transaction to write on, or `null` when the gate is inactive — then the
   * caller writes on its own handle, exactly as without a gate.
   */
  admit<T>(check: QuotaCheck, write: (tx: Database | null) => Promise<T>): Promise<T>;
  /**
   * Check the dimension on `db`, a transaction the caller holds with its own
   * lock that already serialises the dimension (the organization row lock of
   * organization mutations). Rejects with {@link QuotaExceededError}.
   */
  checkOn(db: Database, check: QuotaCheck): Promise<void>;
}

const RESOLVED: Promise<void> = Promise.resolve();

/** The gate with no resolver registered. One shared constant. */
export const NO_QUOTA: QuotaGate = Object.freeze({
  active: false,
  admit: <T>(_check: QuotaCheck, write: (tx: Database | null) => Promise<T>) => write(null),
  checkOn: () => RESOLVED,
});

export interface QuotaGateDeps {
  ctx: CmsSeamContext;
  surface: EntitlementSurface;
  /**
   * The system database `admit` opens its transaction on: the one that serves
   * `siteId` (with a database resolver, the site's own database — the write is
   * site data and must land there), the default one on the organization plane.
   */
  systemDb: (siteId: string | null) => Database | Promise<Database>;
  /** The owning organization of a site, when the check does not carry it. */
  organizationOf: (siteId: string) => Promise<string | null>;
  /** Receives a soft-limit warning. */
  onWarning?: (warning: EntitlementWarning) => void;
}

/** Advisory lock key: one per organization (or lone site) and dimension. */
function lockKey(tenant: TenantRef, dimension: string): string {
  return `lumibase:quota:${tenant.organizationId ? `org:${tenant.organizationId}` : `site:${tenant.siteId ?? ''}`}:${dimension}`;
}

async function lockDimension(db: Database, tenant: TenantRef, dimension: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(tenant, dimension)}, 0))`);
}

/**
 * How long a count-dimension `authorize` may take. It is asked while the
 * dimension's advisory lock and a pooled connection are held, so a resolver
 * that hangs would stall every creation of that dimension for the
 * organization, each waiter holding a connection. Past this bound the answer
 * is abandoned and the write proceeds (fail open, logged), like a resolver
 * that throws.
 */
export const QUOTA_AUTHORIZE_TIMEOUT_MS = 3_000;

function withAuthorizeTimeout<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`EntitlementResolver.authorize did not answer within ${QUOTA_AUTHORIZE_TIMEOUT_MS} ms`)),
      QUOTA_AUTHORIZE_TIMEOUT_MS,
    );
  });
  return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}

async function authorizeCount(
  ctx: CmsSeamContext,
  surface: EntitlementSurface,
  tenant: TenantRef,
  check: QuotaCheck,
  current: number,
): Promise<AuthorizeDecision> {
  try {
    const decision = await withAuthorizeTimeout(Promise.resolve(platform().entitlements.authorize(ctx, {
      tenant,
      dimension: check.dimension,
      amount: check.amount ?? 1,
      surface,
      current,
    })));
    if (!decision || typeof decision !== 'object' || typeof decision.allowed !== 'boolean') {
      throw new TypeError('EntitlementResolver.authorize returned a malformed decision');
    }
    return decision;
  } catch (err) {
    reportSeamFailure('entitlements', 'authorize', ctx.requestId, err);
    return allowedDecision();
  }
}

/** A gate for `deps`; {@link NO_QUOTA} when no resolver is registered. */
export function quotaGate(deps: QuotaGateDeps): QuotaGate {
  if (!isPlatformSeamRegistered('entitlements')) return NO_QUOTA;

  const tenantOf = async (check: QuotaCheck): Promise<TenantRef> => {
    if (check.organizationId !== undefined) return { siteId: check.siteId, organizationId: check.organizationId };
    let organizationId: string | null = null;
    try {
      organizationId = check.siteId ? await deps.organizationOf(check.siteId) : null;
    } catch {
      organizationId = null;
    }
    return { siteId: check.siteId, organizationId };
  };

  const decide = async (db: Database, tenant: TenantRef, check: QuotaCheck): Promise<void> => {
    const current = await check.count(db, tenant);
    const decision = await authorizeCount(deps.ctx, deps.surface, tenant, check, current);
    if (!decision.allowed) {
      throw new QuotaExceededError({
        ...decision,
        current: typeof decision.current === 'number' ? decision.current : current,
      });
    }
    if (decision.warning) deps.onWarning?.(decision.warning);
  };

  return {
    active: true,
    async admit(check, write) {
      const tenant = await tenantOf(check);
      const systemDb = await deps.systemDb(check.siteId);
      return systemDb.transaction(async (tx) => {
        const db = tx as unknown as Database;
        await lockDimension(db, tenant, check.dimension);
        await decide(db, tenant, check);
        return write(db);
      });
    },
    async checkOn(db, check) {
      await decide(db, await tenantOf(check), check);
    },
  };
}

type AppContext = Context<AppEnv>;

/**
 * The gate for this request. Warnings are kept on the context and sent by
 * {@link withEntitlementWarnings}.
 */
export function quotaGateFor(c: AppContext, surface: EntitlementSurface): QuotaGate {
  if (!isPlatformSeamRegistered('entitlements')) return NO_QUOTA;
  return quotaGate({
    ctx: seamContextFor(c),
    surface,
    systemDb: (siteId) => (siteId ? systemDbForSite(c, siteId) : systemDbFor(c)),
    organizationOf: async (siteId) => (await tenantRefFor(c, siteId)).organizationId,
    onWarning: (warning) => {
      const warnings = c.get('entitlementWarnings') ?? [];
      c.set('entitlementWarnings', [...warnings, warning]);
    },
  });
}

/** The refusal response for a {@link QuotaExceededError}. */
export function quotaExceededResponse(c: AppContext, err: QuotaExceededError): Response {
  return c.json(err.body(), 403);
}
