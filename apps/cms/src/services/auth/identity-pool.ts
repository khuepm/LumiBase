/**
 * Identity pools (#1202) — the one place that decides which pool an account
 * lookup reads.
 *
 * An account belongs to exactly one pool; email, canonical email, `external_id`
 * and `(issuer, subject)` are unique per pool. A site with
 * `sites.end_user_pool_id` set has two populations: staff (default pool, realm
 * `studio`) and end users (the site's pool, realm `frontend`). So the realm is
 * resolved BEFORE the account: every lookup by email, external id or
 * `(issuer, subject)` takes the pool explicitly.
 *
 * A site without its own pool keeps the pre-#1202 behaviour exactly: the
 * lookup reads the default pool and the audience is derived from the role.
 */

import { and, eq, inArray, type SQL } from 'drizzle-orm';
import {
  DEFAULT_IDENTITY_POOL_ID,
  identityPools,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import {
  AuthRealmSchema,
  mergeTtlSeconds,
  parseIdentityPoolPolicy,
  type AuthRealm,
  type IdentityPoolPolicy,
} from '@lumibase/contracts';

import type { Context } from 'hono';
import { normalizeEmail } from '../../modules/login-guard/email-normalize';
import { emailLookup } from '../../modules/email-identity/service';
import { ttlToSeconds } from './token-audience';

export { DEFAULT_IDENTITY_POOL_ID };
export type { AuthRealm };

type SelectDb = Pick<Database, 'select'>;

/** The pool a request reads accounts from, and the realm it resolved to. */
export interface RealmPool {
  /** Pool every account lookup of this request is confined to. */
  readonly poolId: string;
  /** True when the site has its own end-user pool. */
  readonly pooled: boolean;
  /**
   * Realm of the request on a pooled site (`frontend` when none was named);
   * null on a site without a pool, where the audience comes from the role.
   */
  readonly realm: AuthRealm | null;
}

/** The default-pool resolution: what every site without a pool gets. */
export const DEFAULT_REALM_POOL: RealmPool = Object.freeze({
  poolId: DEFAULT_IDENTITY_POOL_ID,
  pooled: false,
  realm: null,
});

/** True when the account lives outside the default pool (an end user of a pooled site). */
export function isPooledAccount(user: { readonly poolId?: string | null } | null | undefined): boolean {
  return Boolean(user?.poolId) && user?.poolId !== DEFAULT_IDENTITY_POOL_ID;
}

/** Pool of an account row; rows read without the column count as the default pool. */
export function accountPoolId(user: { readonly poolId?: string | null } | null | undefined): string {
  return user?.poolId || DEFAULT_IDENTITY_POOL_ID;
}

/**
 * The site's own end-user pool, or null when its end users are in the default
 * pool. Throws on a read failure: a pooled site must never fall back to the
 * default pool silently.
 */
export async function resolvePoolForSite(db: SelectDb, siteId: string | undefined | null): Promise<string | null> {
  if (!siteId) return null;
  const [row] = await db
    .select({ endUserPoolId: sites.endUserPoolId })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  const pool = row?.endUserPoolId;
  return typeof pool === 'string' && pool.length > 0 && pool !== DEFAULT_IDENTITY_POOL_ID ? pool : null;
}

/**
 * Pool for a public auth request on `siteId` naming `realm` (or none).
 *
 *   - Site without a pool: the default pool; `realm` is ignored (today's
 *     behaviour, audience from the role).
 *   - Site with pool P: `studio` → default pool (staff); `frontend` or no
 *     realm → P.
 */
export async function resolveRealmPool(
  db: SelectDb,
  siteId: string | undefined | null,
  realm?: AuthRealm | null,
): Promise<RealmPool> {
  const sitePool = await resolvePoolForSite(db, siteId);
  if (!sitePool) return DEFAULT_REALM_POOL;
  const resolved: AuthRealm = realm ?? 'frontend';
  return {
    poolId: resolved === 'studio' ? DEFAULT_IDENTITY_POOL_ID : sitePool,
    pooled: true,
    realm: resolved,
  };
}

/** Realm named by a parsed JSON body; undefined when absent or not a realm. */
export function realmFromBody(body: unknown): AuthRealm | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const parsed = AuthRealmSchema.safeParse((body as { realm?: unknown }).realm);
  return parsed.success ? parsed.data : undefined;
}

/** `WHERE` fragment confining a `users` query to one pool. */
export function poolCondition(poolId: string): SQL {
  return eq(users.poolId, poolId);
}

/**
 * The account `email` resolves to in `poolId`, under the instance email
 * identity mode (#794). Every email lookup goes through this or
 * {@link emailLookup} with an explicit pool.
 */
export async function findUserByEmail(
  db: SelectDb,
  poolId: string,
  email: string,
): Promise<typeof users.$inferSelect | undefined> {
  const { where } = await emailLookup(db, normalizeEmail(email), poolId);
  const [row] = await db.select().from(users).where(where).limit(1);
  return row;
}

/** Stored policy overrides of a pool; `{}` for the default pool or an unknown id. */
export async function loadPoolPolicy(db: SelectDb, poolId: string | null | undefined): Promise<IdentityPoolPolicy> {
  if (!poolId || poolId === DEFAULT_IDENTITY_POOL_ID) return {};
  const [row] = await db
    .select({ policy: identityPools.policy })
    .from(identityPools)
    .where(eq(identityPools.id, poolId))
    .limit(1);
  return parseIdentityPoolPolicy(row?.policy);
}

/**
 * Login-attempt counter key (`login_attempts.email_lower`) for an address in a
 * pool. The default pool keeps the bare address, so a single-pool instance
 * counts exactly as before; another pool's failures are counted under a
 * pool-qualified key and never lock the same address in another pool.
 */
export function poolAttemptKey(poolId: string, emailLower: string): string {
  if (!emailLower || poolId === DEFAULT_IDENTITY_POOL_ID) return emailLower;
  return `pool:${poolId}:${emailLower}`;
}

/**
 * Pool claim carried by single-purpose tokens (verification, reset, MFA
 * challenge, login links). Absent for the default pool, so tokens issued for
 * a single-pool instance are byte-for-byte what they were.
 */
export function poolClaim(poolId: string): { poolId?: string } {
  return poolId === DEFAULT_IDENTITY_POOL_ID ? {} : { poolId };
}

/** True when a token's pool claim (absent = default pool) matches the account's pool. */
export function tokenPoolMatches(claimPoolId: string | null | undefined, user: { readonly poolId?: string | null }): boolean {
  return (claimPoolId || DEFAULT_IDENTITY_POOL_ID) === accountPoolId(user);
}

/** A pool's session lifetime caps, seconds (absent = the instance lifetime). */
export interface PoolSessionLimits {
  readonly accessTtlSeconds?: number;
  readonly refreshTtlSeconds?: number;
}

/** Session caps for accounts of `poolId`; none for the default pool. */
export async function poolSessionLimits(db: SelectDb, poolId: string | null | undefined): Promise<PoolSessionLimits> {
  const session = (await loadPoolPolicy(db, poolId)).session;
  return {
    ...(session?.accessTtlSeconds !== undefined ? { accessTtlSeconds: session.accessTtlSeconds } : {}),
    ...(session?.refreshTtlSeconds !== undefined ? { refreshTtlSeconds: session.refreshTtlSeconds } : {}),
  };
}

/** `ttl` (a `jose` duration), shortened to `capSeconds` when that is stricter. */
export function capTtl(ttl: string, capSeconds: number | undefined): string {
  if (capSeconds === undefined) return ttl;
  return mergeTtlSeconds(ttlToSeconds(ttl), capSeconds) < ttlToSeconds(ttl) ? `${capSeconds}s` : ttl;
}

/** `{ poolId }` for an insert into `users` outside the default pool; `{}` otherwise (column default). */
export function poolColumn(poolId: string): { poolId?: string } {
  return poolId === DEFAULT_IDENTITY_POOL_ID ? {} : { poolId };
}

/**
 * When a public request on a pooled site names a realm, the realm must
 * resolve to `poolId` (the pool a single-purpose token is bound to). No realm,
 * or a site without a pool, always passes: the token's own binding decides.
 */
export async function realmAllowsPool(
  db: SelectDb,
  siteId: string | undefined | null,
  realm: AuthRealm | undefined,
  poolId: string,
): Promise<boolean> {
  if (!realm) return true;
  const resolved = await resolveRealmPool(db, siteId, realm);
  return !resolved.pooled || resolved.poolId === poolId;
}

/**
 * Pool an admin-created account for `siteId` with `roleId` belongs to (#1202):
 * the site's end-user pool when the site has one and the role has no Studio
 * access; otherwise the default pool (staff always live there). No role is
 * read as a staff invite, as `POST /users/invite` has always been.
 */
export async function poolForSiteRole(db: SelectDb, siteId: string, roleId: string | null | undefined): Promise<string> {
  const sitePool = await resolvePoolForSite(db, siteId);
  if (!sitePool || !roleId) return DEFAULT_IDENTITY_POOL_ID;
  const [role] = await db
    .select({ appAccess: roles.appAccess })
    .from(roles)
    .where(and(eq(roles.id, roleId), eq(roles.siteId, siteId)))
    .limit(1);
  return role && !role.appAccess ? sitePool : DEFAULT_IDENTITY_POOL_ID;
}

/**
 * Error code answered when a write would give an account outside the default
 * pool a role with Studio access (#1202: pooled accounts are never staff).
 */
export const POOLED_ACCOUNT_STUDIO_ROLE = 'POOLED_ACCOUNT_STUDIO_ROLE';

/** User-facing message for {@link POOLED_ACCOUNT_STUDIO_ROLE}. */
export const POOLED_ACCOUNT_STUDIO_ROLE_MESSAGE =
  'This account is an end user of a site with its own identity pool and cannot hold a role with Studio access. Invite the person as staff instead.';

/** True when the role grants Studio access on the site (`roles.app_access`). */
async function isStudioRole(db: SelectDb, siteId: string, roleId: string): Promise<boolean> {
  const [role] = await db
    .select({ appAccess: roles.appAccess })
    .from(roles)
    .where(and(eq(roles.id, roleId), eq(roles.siteId, siteId)))
    .limit(1);
  return Boolean(role?.appAccess);
}

/**
 * True when giving `userId` the role `roleId` on `siteId` would hand a pooled
 * account (outside the default pool) a Studio-capable membership. Every path
 * that creates or changes a membership role for an existing account checks
 * this first (#1202). Tokens of pooled accounts are frontend-only regardless
 * (`resolveTokenRealm`); this keeps the membership itself honest.
 */
export async function pooledStudioRoleConflict(
  db: SelectDb,
  userId: string,
  siteId: string,
  roleId: string | null | undefined,
): Promise<boolean> {
  if (!roleId) return false;
  const [user] = await db.select({ poolId: users.poolId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!isPooledAccount(user)) return false;
  return isStudioRole(db, siteId, roleId);
}

/**
 * True when a role of `siteId` is held by at least one pooled account, so it
 * must not be given Studio access (#1202).
 */
export async function roleHasPooledMembers(db: SelectDb, siteId: string, roleId: string): Promise<boolean> {
  const members = await db
    .select({ userId: userSites.userId })
    .from(userSites)
    .where(and(eq(userSites.siteId, siteId), eq(userSites.roleId, roleId)));
  if (members.length === 0) return false;
  const accounts = await db
    .select({ poolId: users.poolId })
    .from(users)
    .where(inArray(users.id, members.map((m) => m.userId)));
  return accounts.some((account) => isPooledAccount(account));
}

/**
 * True when any pooled account holds a Studio-capable role (`app_access`) on
 * `siteId` — the post-condition a bulk write (access import) checks before it
 * commits (#1202).
 */
export async function siteHasPooledStudioMember(db: SelectDb, siteId: string): Promise<boolean> {
  const studioRoles = await db
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.siteId, siteId), eq(roles.appAccess, true)));
  if (studioRoles.length === 0) return false;
  const members = await db
    .select({ userId: userSites.userId })
    .from(userSites)
    .where(and(eq(userSites.siteId, siteId), inArray(userSites.roleId, studioRoles.map((r) => r.id))));
  if (members.length === 0) return false;
  const accounts = await db
    .select({ poolId: users.poolId })
    .from(users)
    .where(inArray(users.id, members.map((m) => m.userId)));
  return accounts.some((account) => isPooledAccount(account));
}

/** The 409 every admin path answers when it refuses {@link POOLED_ACCOUNT_STUDIO_ROLE}. */
export function pooledStudioRoleResponse(c: Context): Response {
  return c.json({ errors: [{ code: POOLED_ACCOUNT_STUDIO_ROLE, message: POOLED_ACCOUNT_STUDIO_ROLE_MESSAGE }] }, 409);
}
