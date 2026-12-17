import type { Context } from 'hono';
import { isTenantMode, type TenantMode, type TenantRef, type TenantState } from '@lumibase/contracts/platform';
import { sites, type Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { siteOrganizationId } from '../services/domains/site-organization-cache';
import { activeTenantState } from './defaults';
import { isPlatformSeamRegistered, platform } from './registry';
import { siteScopeWhere, type SiteScope } from './site-scope';
import { backgroundSeamContext, reportSeamFailure, seamContextFor, tenantRefFor } from './request';
import type { CmsSeamContext } from './types';

/**
 * Tenant state: what each mode means, and how the CMS asks for it.
 *
 * The guard (`platform().tenantState`) only names a mode. Everything a mode
 * implies lives here, in two pure tables — one for requests, one for background
 * work — so every surface applies the same rule and one matrix test covers it.
 *
 *  - With no guard registered, no helper here performs I/O or allocates.
 *  - A guard that throws, answers with something that is not a state, or does
 *    not answer within `TENANT_STATE_TIMEOUT_MS`, is logged and treated as
 *    `active`. Restricting a tenant is the guard's call,
 *    never a side effect of its failure.
 */

type AppContext = Context<AppEnv>;

// ─── Requests on the authenticated API ───────────────────────────────────────

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Sign-in, token refresh, sign-out, password reset. Served in every mode. */
const AUTH_PREFIX = '/api/v1/auth';
/**
 * Under {@link AUTH_PREFIX}, but they add someone to the site rather than sign
 * an existing account in: self-registration creates a subscriber account and
 * its membership, a site invite creates a membership. Not exempt — refused
 * like any other write while the site is not `active`.
 */
const AUTH_SITE_WRITES: ReadonlySet<string> = new Set([
  '/api/v1/auth/register',
  '/api/v1/auth/site-invite',
]);
/** The caller's own account. Served, writes included, while `read_only`. */
const ME_PREFIX = '/api/v1/me';
/** The caller's own data export. Served in every mode. */
const DATA_EXPORT_PREFIX = '/api/v1/me/data-export';
/**
 * Realtime tickets. A `POST` that only mints a short-lived ticket for live
 * preview and collaboration — read-shaped — so served while `read_only`.
 */
const READ_SHAPED_POSTS: ReadonlySet<string> = new Set([
  '/api/v1/realtime/ticket',
  '/api/v1/realtime/audience-ticket',
]);

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Drop trailing `/` characters in linear time. `path.replace(/\/+$/, '')` is
 * quadratic on a long slash run followed by another character (CodeQL
 * js/polynomial-redos), and the path is request input.
 */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Whether a request on the authenticated `/api/v1` chain is served in `mode`.
 *
 * The rule is the HTTP method, on every surface: `read_only` serves safe
 * methods and refuses the rest. GraphQL and MCP are not special-cased — a
 * GraphQL query sent with `GET` is served, any `POST` to `/graphql` or `/mcp`
 * is refused, because the body is what would tell a read from a write and this
 * check runs before the body is read.
 */
export function modeAllowsApiRequest(mode: TenantMode, method: string, path: string): boolean {
  if (mode === 'active') return true;
  const exemptAuth = under(path, AUTH_PREFIX) && !AUTH_SITE_WRITES.has(trimTrailingSlashes(path));
  if (exemptAuth || under(path, DATA_EXPORT_PREFIX)) return true;
  if (mode === 'suspended') return false;
  return SAFE_METHODS.has(method.toUpperCase()) || under(path, ME_PREFIX) || READ_SHAPED_POSTS.has(path);
}

/** Whether public delivery is served in `mode`. Only `suspended` hides the site. */
export function modeAllowsDelivery(mode: TenantMode): boolean {
  return mode !== 'suspended';
}

/**
 * What a public (pre-auth) surface does for the site in its path.
 *
 *  - `read`: serves the site's content or records a visit to it (delivery,
 *    share links, the video source, pageview and experiment beacons).
 *  - `maintain`: an inbound callback about work the site already started
 *    (deployment status, video processing).
 *  - `write`: changes the site's content or acts on its behalf (chat agent,
 *    git and commerce webhooks).
 */
export type PublicSurfaceKind = 'read' | 'maintain' | 'write';

/**
 * Whether a public surface of `kind` is served in `mode`. `read_only` serves
 * reads and maintenance and refuses writes; `suspended` serves nothing and is
 * answered as if the site did not exist.
 */
export function modeAllowsPublic(mode: TenantMode, kind: PublicSurfaceKind): boolean {
  if (mode === 'active') return true;
  if (mode === 'suspended') return false;
  return kind !== 'write';
}

// ─── Background work ──────────────────────────────────────────────────────────

/**
 * What a queue consumer or a scheduled sweep is about to do for a site.
 *
 *  - `write`: creates or changes the site's content or acts on its behalf
 *    (agent runs, flows, scheduled publishing, imports, retention).
 *  - `maintain`: brings derived state in line with content that already exists
 *    (search index, revalidation, change-feed delivery, file pipeline).
 */
export type SiteWorkKind = 'write' | 'maintain';

/**
 * Whether background work of `kind` runs for a site in `mode`. `read_only`
 * keeps maintenance going so what is still being served stays consistent;
 * `suspended` stops everything.
 */
export function modeAllowsWork(mode: TenantMode, kind: SiteWorkKind): boolean {
  if (mode === 'active') return true;
  if (mode === 'suspended') return false;
  return kind === 'maintain';
}

// ─── Asking the guard ─────────────────────────────────────────────────────────

/** Characters a `reasonCode` may carry; anything else is dropped, not echoed. */
const REASON_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function normalise(answer: unknown): TenantState {
  if (!answer || typeof answer !== 'object' || !isTenantMode((answer as { mode?: unknown }).mode)) {
    throw new TypeError('TenantStateGuard.getState returned a malformed state');
  }
  const { mode, reasonCode } = answer as TenantState;
  if (mode === 'active') return activeTenantState();
  return typeof reasonCode === 'string' && REASON_CODE.test(reasonCode) ? { mode, reasonCode } : { mode };
}

/**
 * How long the CMS waits for `getState`. A guard that has not answered by then
 * is treated like one that threw: logged and read as `active`, so a stalled
 * state store cannot stall every request and every queue consumer with it.
 */
export const TENANT_STATE_TIMEOUT_MS = 3_000;

async function ask(ctx: CmsSeamContext, tenant: TenantRef): Promise<TenantState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = platform().tenantState.getState(ctx, tenant);
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`TenantStateGuard.getState did not answer within ${TENANT_STATE_TIMEOUT_MS} ms`)),
        TENANT_STATE_TIMEOUT_MS,
      );
    });
    return normalise(await Promise.race([answer, late]));
  } catch (err) {
    reportSeamFailure('tenantState', 'getState', ctx.requestId, err);
    return activeTenantState();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const ACTIVE_ANSWER: Promise<TenantState> = Promise.resolve(activeTenantState());

/**
 * The state of this request's tenant, asked once per request and kept on the
 * context (`tenantState`). Never rejects.
 *
 * A request with neither a site nor a verified organization (an
 * organization-plane route before its own guard ran) has nothing to ask about
 * and reads `active`.
 *
 * @param siteId where the site comes from when `withTenant` did not set it —
 *   the delivery routes carry it in the URL.
 */
export function tenantStateFor(c: AppContext, siteId?: string | null): Promise<TenantState> {
  if (!isPlatformSeamRegistered('tenantState')) return ACTIVE_ANSWER;
  const resolvedSiteId = siteId ?? c.get('siteId') ?? null;
  const memo = c.get('tenantState');
  if (resolvedSiteId && memo && memo.siteId === resolvedSiteId) return memo.state;
  const state = tenantRefFor(c, resolvedSiteId).then((tenant) =>
    tenant.siteId || tenant.organizationId ? ask(seamContextFor(c), tenant) : activeTenantState(),
  );
  // Organization-plane answers are not kept: the organization is verified per
  // route, so an answer asked before that would be about no organization.
  if (resolvedSiteId) c.set('tenantState', { siteId: resolvedSiteId, state });
  return state;
}

/**
 * The state of one organization, for an organization-plane call that names
 * the organization itself rather than through the request's site — an
 * `org:*` MCP tool. The caller verifies membership first. Never rejects.
 */
export function organizationTenantState(c: AppContext, organizationId: string): Promise<TenantState> {
  if (!isPlatformSeamRegistered('tenantState')) return ACTIVE_ANSWER;
  return ask(seamContextFor(c), { siteId: null, organizationId });
}

/** The state of `siteId`, for work outside a request. Never rejects. */
export async function backgroundTenantState(input: {
  runtime: RuntimeContext;
  db: Database;
  siteId: string;
}): Promise<TenantState> {
  if (!isPlatformSeamRegistered('tenantState')) return activeTenantState();
  let organizationId: string | null = null;
  try {
    organizationId = await siteOrganizationId(input.db, input.runtime.cache, input.siteId);
  } catch {
    organizationId = null;
  }
  return ask(backgroundSeamContext(input.runtime), { siteId: input.siteId, organizationId });
}

/**
 * What a queue consumer or a sweep holds to check a site before working for
 * it. Built by the entry points (`serve.ts`, the Worker queue and cron
 * handlers) and passed down as a dependency; a consumer given none is ungated.
 */
export interface SiteWorkGate {
  /** Whether work of `kind` may run for `siteId` right now. Never rejects. */
  allows(siteId: string, kind: SiteWorkKind): Promise<boolean>;
}

const ALLOWED: Promise<boolean> = Promise.resolve(true);
const UNGATED: SiteWorkGate = Object.freeze({ allows: () => ALLOWED });

/**
 * The gate for one process or one invocation. With no guard registered this is
 * a shared constant that allows everything without a lookup.
 */
export function siteWorkGate(input: { runtime: RuntimeContext; db: Database }): SiteWorkGate {
  if (!isPlatformSeamRegistered('tenantState')) return UNGATED;
  return {
    allows: async (siteId, kind) =>
      modeAllowsWork((await backgroundTenantState({ ...input, siteId })).mode, kind),
  };
}

/**
 * A view of `gate` that asks about each site and kind once, for one bounded
 * unit of work — a Worker queue batch or one scheduled invocation. Not for a
 * gate that lives as long as a process: a mode change would never be seen.
 */
export function memoisedSiteWorkGate(gate: SiteWorkGate): SiteWorkGate {
  if (gate === UNGATED) return gate;
  const asked = new Map<string, Promise<boolean>>();
  return {
    allows: (siteId, kind) => {
      const key = `${kind}:${siteId}`;
      let answer = asked.get(key);
      if (!answer) {
        answer = gate.allows(siteId, kind);
        asked.set(key, answer);
      }
      return answer;
    },
  };
}

/**
 * A per-pass view of a gate for sweeps that walk rows of many sites: each site
 * is asked about once per pass, however many of its rows the pass touches.
 * Without a gate every site is allowed.
 */
export function sitePass(
  gate: SiteWorkGate | undefined,
  kind: SiteWorkKind,
): (siteId: string) => Promise<boolean> {
  if (!gate || gate === UNGATED) return () => ALLOWED;
  const asked = new Map<string, Promise<boolean>>();
  return (siteId) => {
    let answer = asked.get(siteId);
    if (!answer) {
      answer = gate.allows(siteId, kind);
      asked.set(siteId, answer);
    }
    return answer;
  };
}

/** How many times a bounded sweep re-reads its batch after setting sites aside. */
const BATCH_ROUNDS = 4;

/**
 * A bounded batch of due rows for a sweep, without the rows of sites that are
 * not accepting `kind` work.
 *
 * A sweep that reads "the first N due rows" cannot simply drop the rows of a
 * closed site: they stay due, so they would fill the same N slots on every
 * pass and starve every other site. `read` therefore takes the site ids to
 * leave out and is asked again, a few times at most, until a batch holds no
 * closed site. Without a gate `read` runs once, with nothing to leave out.
 */
export async function batchForOpenSites<T extends { siteId: string }>(
  gate: SiteWorkGate | undefined,
  kind: SiteWorkKind,
  read: (excludedSiteIds: readonly string[]) => Promise<T[]>,
): Promise<T[]> {
  if (!gate || gate === UNGATED) return read([]);
  const open = sitePass(gate, kind);
  const closed = new Set<string>();
  let rows: T[] = [];
  for (let round = 0; round < BATCH_ROUNDS; round += 1) {
    rows = await read([...closed]);
    const before = closed.size;
    for (const siteId of new Set(rows.map((row) => row.siteId))) {
      if (!(await open(siteId))) closed.add(siteId);
    }
    if (closed.size === before) return rows;
  }
  return rows.filter((row) => !closed.has(row.siteId));
}

/**
 * `scope` without the sites that are not accepting `kind` work, for a tick
 * that already honours a {@link SiteScope} (#1110) but picks its rows inside
 * its own modules — newsletters, sequences, ActivityPub, environment forks.
 * Narrowing the scope keeps every one of those queries unchanged.
 *
 * Without a gate this returns `scope` itself, without a lookup. With one, the
 * candidate sites are the `include` list when there is one, else the rows of
 * `controlDb`'s site table inside `scope` (one query per pass), and each is
 * asked about once.
 */
export async function openSiteScope(
  gate: SiteWorkGate | undefined,
  kind: SiteWorkKind,
  controlDb: Database,
  scope: SiteScope | undefined,
): Promise<SiteScope | undefined> {
  if (!gate || gate === UNGATED) return scope;
  const candidates = scope && 'include' in scope
    ? [...scope.include]
    : (await controlDb.select({ id: sites.id }).from(sites).where(siteScopeWhere(sites.id, scope))).map((row) => row.id);
  const open = sitePass(gate, kind);
  const closed: string[] = [];
  for (const siteId of candidates) {
    if (!(await open(siteId))) closed.push(siteId);
  }
  if (closed.length === 0) return scope;
  if (scope && 'include' in scope) return { include: scope.include.filter((siteId) => !closed.includes(siteId)) };
  return { exclude: [...(scope?.exclude ?? []), ...closed] };
}

/**
 * Whether a queued job for `siteId` runs. A job that does not run is dropped —
 * the consumer returns normally, so the queue acknowledges it and does not
 * retry — and one line is logged, without the job body.
 */
export async function queuedJobAllowed(
  gate: SiteWorkGate | undefined,
  queue: string,
  siteId: string,
  kind: SiteWorkKind,
): Promise<boolean> {
  if (!gate || gate === UNGATED) return true;
  if (await gate.allows(siteId, kind)) return true;
  console.warn('[lumibase-cms] queued job skipped: the site is not accepting this work', { queue, siteId, kind });
  return false;
}
