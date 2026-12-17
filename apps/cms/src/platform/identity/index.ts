/**
 * Identity service, exported as `@lumibase/cms/identity`.
 *
 * A thin, versioned facade over the identity code core already has, for a
 * deployment that wraps the CMS and manages a site's end users from its own
 * routes or jobs. It adds no auth behaviour and no user store of its own:
 *
 *   - pools are the rows of `lumibase_identity_pools`, assigned to a site
 *     through `sites.end_user_pool_id`, with the checks of
 *     `routes/admin-identity-pools.ts` (end users stranded, pool in use, the
 *     `identity.enabled` entitlement);
 *   - accounts are `lumibase_users` rows of the site's pool with a membership
 *     of the site, written the way registration writes them;
 *   - sign-out is the `tokenVersion` bump plus refresh-token revocation that a
 *     password change uses, on every database that can hold a session;
 *   - deletion is the self-service deletion (`services/account-deletion.ts`);
 *   - every change writes the existing audit entries and auth events.
 *
 * Scope is one site: the site of the request context the service is created
 * from. A pool or account of another site answers as if it did not exist.
 * Only END USERS of the site's own pool are reachable: an account of the
 * default pool is instance-wide (staff, or end users of sites without a pool)
 * and is never managed from one site's scope.
 *
 * Authorization is the caller's: the service trusts the code that calls it, as
 * it trusts a registered seam. Mount the routes that use it behind your own
 * checks.
 */

import type { Context } from 'hono';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_IDENTITY_POOL_ID, identityPools, policies, rolePolicies, roles, sites, userSites, users, type Database } from '@lumibase/database';
import {
  ENTITLEMENT_DIMENSIONS,
  IDENTITY_SERVICE_VERSION,
  SUSPENSION_SOURCES,
  type AuthEvent,
  type IdentityError,
  type IdentityPoolView,
  type IdentityResult,
  type IdentityService,
  type IdentityUserStatus,
  type IdentityUserView,
  type ProvisionIdentityUserInput,
  type SetInitialPasswordInput,
  type SuspensionSource,
} from '@lumibase/contracts/platform';
import { CreateIdentityPoolSchema, UpdateIdentityPoolSchema, parseIdentityPoolPolicy } from '@lumibase/contracts/schemas';

import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { noteRequestMembers } from '../../modules/account-filter/service';
import { AuditLogger } from '../../modules/audit/logger';
import { isEmailIdentityConflict } from '../../modules/email-identity/service';
import { isUniqueViolation } from '../../modules/members/errors';
import { executeAccountDeletion, findDeletionBlockers, AccountNoLongerActiveError } from '../../services/account-deletion';
import { emitAuthEvent } from '../../services/auth/auth-events';
import { ensureSubscriberRole } from '../../services/auth/frontend-role';
import { normalizeEmail } from '../../modules/login-guard/email-normalize';
import { findUserByEmail, poolColumn, resolvePoolForSite } from '../../services/auth/identity-pool';
import { hashPassword, targetPasswordPolicy } from '../../services/auth/password';
import { checkMigratedPassword, checkNewPassword } from '../../services/auth/password-policy';
import { effectiveSuspensionSource } from '../../services/auth/suspension-source';
import { revokeAllRefreshTokensEverywhere } from '../../services/auth/refresh-token';
import { sessionDatabases } from '../../services/auth/session-databases';
import { userMetadataPatchSchema, writeUserMetadata } from '../../services/auth/user-metadata';
import { bumpPermissionVersion } from '../../services/permission-invalidation';
import { authorizeEntitlement } from '../request';

export { IDENTITY_SERVICE_VERSION, SUSPENSION_SOURCES, identityErrorBody } from '@lumibase/contracts/platform';
// Trusted client-IP forwarding (#1250): in process, and the signed headers a
// remote gateway sends.
export {
  CLIENT_IP_FORWARDING_SECRET_ENV,
  FORWARDED_CLIENT_IP_HEADER,
  FORWARDED_CLIENT_IP_SIGNATURE_HEADER,
  FORWARDED_IP_MAX_SKEW_SECONDS,
  forwardClientIp,
  signForwardedClientIp,
} from '../../modules/login-guard/forwarded-ip';
export type {
  CreateIdentityPoolInput,
  DisableIdentityUserOptions,
  EnableIdentityUserOptions,
  IdentityError,
  IdentityErrorCode,
  IdentityPoolOperations,
  IdentityPoolView,
  IdentityResult,
  IdentityService,
  IdentityUserOperations,
  IdentityUserStatus,
  IdentityUserView,
  ProvisionIdentityUserInput,
  SetInitialPasswordInput,
  SuspensionSource,
  UpdateIdentityPoolInput,
} from '@lumibase/contracts/platform';

export interface IdentityServiceOptions {
  /** Email recorded as the actor of audit entries. Defaults to the request's signed-in principal. */
  actorEmail?: string | null;
}

/** Marks audit entries written through the service. */
const VIA = 'identity-service';

const MEMBER_STATUSES = new Set<IdentityUserStatus>(['active', 'invited', 'suspended', 'deleted']);

/** Longest migrated password, in UTF-8 bytes (the length the other password inputs allow). */
const MAX_PASSWORD_BYTES = 1024;

const SetInitialPasswordSchema = z
  .object({
    password: z
      .string()
      .refine((p) => {
        const bytes = new TextEncoder().encode(p).length;
        return bytes >= 1 && bytes <= MAX_PASSWORD_BYTES;
      }, `must be 1-${MAX_PASSWORD_BYTES} bytes`),
    origin: z.literal('migration'),
  })
  .strict();

/** States in which an account may be given its first password. */
const PASSWORD_SETTABLE_STATUSES = ['active', 'invited'] as const;

const DisableOptionsSchema = z.object({ source: z.enum(SUSPENSION_SOURCES).default('admin') }).strict();
const EnableOptionsSchema = z.object({ source: z.enum(SUSPENSION_SOURCES) }).strict();
const RoleIdSchema = z.string().min(1).max(255);

const ProvisionSchema = z
  .object({
    email: z.string().trim().email().max(320),
    externalId: z.string().trim().min(1).max(255).optional(),
    password: z.string().min(1).max(1024).optional(),
    firstName: z.string().max(200).nullable().optional(),
    lastName: z.string().max(200).nullable().optional(),
    roleId: z.string().min(1).optional(),
    publicMetadata: z.record(z.string(), z.unknown()).optional(),
    privateMetadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

type UserRow = Pick<
  typeof users.$inferSelect,
  | 'id'
  | 'poolId'
  | 'externalId'
  | 'email'
  | 'firstName'
  | 'lastName'
  | 'status'
  | 'suspendedBy'
  | 'emailVerifiedAt'
  | 'passwordHash'
  | 'passwordChangedAt'
  | 'lockedUntil'
  | 'createdAt'
  | 'updatedAt'
>;

const userColumns = {
  id: users.id,
  poolId: users.poolId,
  externalId: users.externalId,
  email: users.email,
  firstName: users.firstName,
  lastName: users.lastName,
  status: users.status,
  suspendedBy: users.suspendedBy,
  emailVerifiedAt: users.emailVerifiedAt,
  passwordHash: users.passwordHash,
  passwordChangedAt: users.passwordChangedAt,
  lockedUntil: users.lockedUntil,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

function fail(code: IdentityError['code'], status: IdentityError['status'], message: string, details?: Record<string, unknown>): { ok: false; error: IdentityError } {
  return { ok: false, error: { code, status, message, ...(details ? { details } : {}) } };
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

function validation(issues: ReadonlyArray<{ message: string; path: PropertyKey[] }>) {
  return fail('VALIDATION', 400, issues.map((i) => `${i.path.map(String).join('.') || 'input'}: ${i.message}`).join('; '), {
    issues: issues.map((i) => ({ message: i.message, path: i.path.map(String) })),
  });
}

const notFound = (what: 'pool' | 'user') =>
  fail('NOT_FOUND', 404, what === 'pool' ? 'Identity pool not found.' : 'User not found.');

function poolView(row: typeof identityPools.$inferSelect): IdentityPoolView {
  return { id: row.id, name: row.name, policy: parseIdentityPoolPolicy(row.policy), createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function userView(row: UserRow, roleId: string | null): IdentityUserView {
  return {
    id: row.id,
    poolId: row.poolId,
    email: row.email,
    firstName: row.firstName ?? null,
    lastName: row.lastName ?? null,
    status: MEMBER_STATUSES.has(row.status as IdentityUserStatus) ? (row.status as IdentityUserStatus) : 'suspended',
    suspendedBy: effectiveSuspensionSource(row),
    emailVerified: row.emailVerifiedAt instanceof Date,
    emailVerifiedAt: row.emailVerifiedAt ?? null,
    hasPassword: row.passwordHash !== null && row.passwordHash !== undefined,
    externalId: row.externalId ?? null,
    roleId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** True when `err` is a foreign-key violation (a row still references the account). */
function isForeignKeyViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    if ((e as Record<string, unknown>).code === '23503') return true;
    e = (e as Record<string, unknown>).cause;
  }
  return false;
}

/** True when `err` is the pool-compatibility refusal of migration 0080. */
function isPoolCompatibilityViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const rec = e as Record<string, unknown>;
    if (rec.code === '23514' && rec.constraint_name === 'user_sites_pool_compatible') return true;
    e = rec.cause;
  }
  return false;
}

/** Members of `siteId` whose account is in `poolId`. */
async function membersInPool(db: Database, siteId: string, poolId: string): Promise<number> {
  const members = await db.select({ userId: userSites.userId }).from(userSites).where(eq(userSites.siteId, siteId));
  if (members.length === 0) return 0;
  const accounts = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, members.map((m) => m.userId)), eq(users.poolId, poolId)));
  return accounts.length;
}

/**
 * Default-pool members of `siteId` without Studio access (no role, or a role
 * without `app_access`): the site's end users, which a pool would strand.
 */
async function defaultPoolEndUsers(db: Database, siteId: string): Promise<number> {
  const members = await db
    .select({ userId: userSites.userId, roleId: userSites.roleId })
    .from(userSites)
    .where(eq(userSites.siteId, siteId));
  if (members.length === 0) return 0;
  const inDefault = new Set(
    (await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, members.map((m) => m.userId)), eq(users.poolId, DEFAULT_IDENTITY_POOL_ID))))
      .map((u) => u.id),
  );
  const roleIds = [...new Set(members.map((m) => m.roleId).filter((r): r is string => typeof r === 'string'))];
  const studio = new Set(
    roleIds.length === 0
      ? []
      : (await db
          .select({ id: roles.id })
          .from(roles)
          .where(and(eq(roles.siteId, siteId), inArray(roles.id, roleIds), eq(roles.appAccess, true))))
          .map((r) => r.id),
  );
  return members.filter((m) => inDefault.has(m.userId) && !(m.roleId && studio.has(m.roleId))).length;
}

/**
 * The identity service for the site of `c`. `c` is the context of a request
 * that went through the CMS middleware chain (runtime, tenant, db), so the
 * site, its database and the runtime adapters are resolved.
 */
export function identityService(c: Context<AppEnv>, options: IdentityServiceOptions = {}): IdentityService {
  const siteId = c.get('siteId');
  if (!siteId) throw new Error('identityService() needs a request with a resolved site.');
  const db = (): Database => c.get('db');
  const systemDb = (): Database => systemDbFor(c);
  const actorEmail = (): string | null => options.actorEmail ?? c.get('auth')?.email ?? null;

  const audit = async (event: string, metadata: Record<string, unknown>, targetEmail?: string): Promise<void> => {
    await new AuditLogger({ db: db(), siteId }).write({
      event,
      actorEmail: actorEmail(),
      ...(targetEmail ? { targetEmail } : {}),
      requestId: c.get('requestId') ?? null,
      metadata: { ...metadata, siteId, via: VIA },
    });
  };
  const emit = (event: AuthEvent): void => emitAuthEvent(c, event, siteId);

  const sitePool = (): Promise<string | null> => resolvePoolForSite(systemDb(), siteId);

  async function readPool(poolId: string): Promise<typeof identityPools.$inferSelect | null> {
    if ((await sitePool()) !== poolId) return null;
    const [row] = await systemDb().select().from(identityPools).where(eq(identityPools.id, poolId)).limit(1);
    return row ?? null;
  }

  /** The account and its role, when it is an end user of this site's pool. */
  async function readUser(userId: string, knownPool?: string | null): Promise<{ row: UserRow; roleId: string | null } | null> {
    const pool = knownPool === undefined ? await sitePool() : knownPool;
    if (!pool) return null;
    const [member] = await db()
      .select({ roleId: userSites.roleId })
      .from(userSites)
      .where(and(eq(userSites.siteId, siteId), eq(userSites.userId, userId)))
      .limit(1);
    if (!member) return null;
    const [row] = await db()
      .select(userColumns)
      .from(users)
      .where(and(eq(users.id, userId), eq(users.poolId, pool)))
      .limit(1);
    return row ? { row, roleId: member.roleId ?? null } : null;
  }

  /**
   * A pool may be assigned to several sites (an instance admin's choice), and
   * then one account can be a member of several of them. A change to such an
   * account (or pool) is a change to the other sites too, which this site's
   * scope does not cover: it is refused, without naming the other sites.
   */
  const shared = () =>
    fail('SHARED_WITH_OTHER_SITES', 409, 'Other sites use this too; it cannot be changed from one site\'s scope.');

  async function memberElsewhere(userId: string): Promise<boolean> {
    const memberships = await systemDb().select({ siteId: userSites.siteId }).from(userSites).where(eq(userSites.userId, userId));
    return memberships.some((m) => m.siteId !== siteId);
  }

  async function poolElsewhere(poolId: string): Promise<boolean> {
    const assigned = await systemDb().select({ id: sites.id }).from(sites).where(eq(sites.endUserPoolId, poolId));
    return assigned.some((a) => a.id !== siteId);
  }

  const alreadySet = () =>
    fail('PASSWORD_ALREADY_SET', 409, 'This account has, or once had, a password; it is never overwritten.');

  /** Why `row` may not be given a first password now, or `null` when it may. */
  function settableState(row: UserRow): { ok: false; error: IdentityError } | null {
    const status = row.status;
    if (!(PASSWORD_SETTABLE_STATUSES as readonly string[]).includes(status)) {
      return fail('INVALID_STATE', 409, 'Only an active or invited account can be given a password.', { status });
    }
    if (row.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
      return fail('INVALID_STATE', 409, 'The account is locked out.', { status: 'locked' });
    }
    return null;
  }

  async function view(userId: string): Promise<IdentityUserView> {
    const found = await readUser(userId);
    if (!found) throw new Error('identity service: account vanished after a write');
    return userView(found.row, found.roleId);
  }

  /**
   * Bump the session generation and revoke refresh tokens on every database
   * holding a session. Pass `sessionDbs` resolved BEFORE any other write of
   * the operation: an unresolvable site database then fails it while nothing
   * has changed (see `session-databases.ts`).
   */
  async function endSessions(userId: string, sessionDbs?: Database[]): Promise<void> {
    sessionDbs ??= await sessionDatabases(c, userId, siteId);
    await db()
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
      .where(eq(users.id, userId));
    for (const sessions of sessionDbs) await revokeAllRefreshTokensEverywhere(sessions, userId);
  }

  async function changeStatus(
    userId: string,
    from: 'active' | 'suspended',
    to: 'active' | 'suspended',
    source: SuspensionSource,
  ): Promise<IdentityResult<IdentityUserView>> {
    const found = await readUser(userId);
    if (!found) return notFound('user');
    const status = found.row.status;
    if (status === 'deleted') return fail('ACCOUNT_DELETED', 409, 'This account was deleted.');
    // Already there: returned as it is. A second suspension keeps the first
    // source, so a later sync cannot turn an administrator's ban into its own.
    if (status === to) return ok(userView(found.row, found.roleId));
    if (status !== from) return fail('INVALID_STATE', 409, `Only an account that is ${from} can become ${to}.`, { status });
    // Lifting: only the source that suspended the account (#1250, item 22).
    const current = effectiveSuspensionSource(found.row);
    if (to === 'active' && current !== source) {
      return fail('SUSPENSION_SOURCE_MISMATCH', 409, 'Another source suspended this account; only it can lift the suspension.', {
        suspendedBy: current,
      });
    }
    if (await memberElsewhere(userId)) return shared();
    // Resolved before the status write: suspended with sessions still alive
    // would never be repaired, since a retry answers ok without revoking.
    const sessionDbs = to === 'suspended' ? await sessionDatabases(c, userId, siteId) : null;
    // Compare-and-set on the source read: a suspension by another source
    // landing between the read and here is not lifted.
    const read = found.row.suspendedBy ?? null;
    const sourceGuard = to === 'active' ? (read === null ? isNull(users.suspendedBy) : eq(users.suspendedBy, read)) : undefined;
    const [updated] = await db()
      .update(users)
      .set({ status: to, suspendedBy: to === 'suspended' ? source : null, updatedAt: new Date() })
      .where(and(eq(users.id, userId), eq(users.poolId, found.row.poolId), eq(users.status, from), sourceGuard))
      .returning({ id: users.id });
    if (!updated) return fail('INVALID_STATE', 409, 'The account changed state concurrently.');
    if (sessionDbs) {
      await endSessions(userId, sessionDbs);
      emit({ type: 'session.revoked', userId, scope: 'all', reason: 'access_lost' });
    }
    await audit('user_status_changed', { userId, previous: from, current: to, source }, found.row.email);
    return ok(await view(userId));
  }

  return {
    version: IDENTITY_SERVICE_VERSION,
    siteId,

    pools: {
      async list() {
        const pool = await sitePool();
        if (!pool) return [];
        const row = await readPool(pool);
        return row ? [poolView(row)] : [];
      },

      async get(poolId) {
        const row = await readPool(poolId);
        return row ? poolView(row) : null;
      },

      async create(input) {
        const parsed = CreateIdentityPoolSchema.safeParse(input);
        if (!parsed.success) return validation(parsed.error.issues);
        const current = await sitePool();
        if (current) {
          return fail('SITE_HAS_POOL', 409, 'This site already has its own identity pool.', { poolId: current });
        }
        const endUsers = await defaultPoolEndUsers(systemDb(), siteId);
        if (endUsers > 0) {
          return fail(
            'SITE_HAS_END_USERS',
            409,
            'This site already has end users in the default identity pool; they cannot be moved to another pool.',
            { members: endUsers },
          );
        }
        const decision = await authorizeEntitlement(c, {
          siteId,
          dimension: ENTITLEMENT_DIMENSIONS.identityEnabled,
          surface: 'rest',
        });
        if (!decision.allowed) {
          return fail('LIMIT_EXCEEDED', 403, 'Identity is not enabled for this organization.', {
            dimension: decision.dimension,
            limit: decision.limit,
            retryable: decision.retryable,
            ...(decision.helpUrl === undefined ? {} : { helpUrl: decision.helpUrl }),
          });
        }
        let row: typeof identityPools.$inferSelect | undefined;
        try {
          row = await systemDb().transaction(async (tx) => {
            const [created] = await tx
              .insert(identityPools)
              .values({ name: parsed.data.name, policy: parsed.data.policy })
              .returning();
            if (!created) throw new Error('identity pool insert returned no row');
            await tx.update(sites).set({ endUserPoolId: created.id, updatedAt: new Date() }).where(eq(sites.id, siteId));
            return created;
          });
        } catch (err) {
          // A default-pool end user joined between the check and the write.
          if (isPoolCompatibilityViolation(err)) {
            return fail('SITE_HAS_END_USERS', 409, 'This site gained end users in the default identity pool.');
          }
          throw err;
        }
        await audit('identity_pool_created', { poolId: row.id, name: row.name, policy: parsed.data.policy });
        await audit('site_identity_pool_changed', { previous: null, current: row.id });
        return ok(poolView(row));
      },

      async update(poolId, input) {
        const parsed = UpdateIdentityPoolSchema.safeParse(input);
        if (!parsed.success) return validation(parsed.error.issues);
        const previous = await readPool(poolId);
        if (!previous) return notFound('pool');
        if (await poolElsewhere(poolId)) return shared();
        const [row] = await systemDb()
          .update(identityPools)
          .set({
            ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
            ...(parsed.data.policy !== undefined ? { policy: parsed.data.policy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(identityPools.id, poolId))
          .returning();
        if (!row) return notFound('pool');
        await audit('identity_pool_updated', {
          poolId,
          previous: { name: previous.name, policy: parseIdentityPoolPolicy(previous.policy) },
          current: { name: row.name, policy: parseIdentityPoolPolicy(row.policy) },
        });
        return ok(poolView(row));
      },

      async detach(poolId) {
        if (!(await readPool(poolId))) return notFound('pool');
        const inUse = (members: number) =>
          fail('POOL_IN_USE', 409, 'This site has end-user members in the pool. Delete them before detaching it.', { members });
        const members = await membersInPool(systemDb(), siteId, poolId);
        if (members > 0) return inUse(members);
        try {
          await systemDb().update(sites).set({ endUserPoolId: null, updatedAt: new Date() }).where(eq(sites.id, siteId));
        } catch (err) {
          if (isPoolCompatibilityViolation(err)) return inUse(await membersInPool(systemDb(), siteId, poolId));
          throw err;
        }
        await audit('site_identity_pool_changed', { previous: poolId, current: null });
        return ok({ siteId, poolId: null });
      },
    },

    users: {
      async provision(input: ProvisionIdentityUserInput) {
        const parsed = ProvisionSchema.safeParse(input);
        if (!parsed.success) return validation(parsed.error.issues);
        const data = parsed.data;
        const metadata =
          data.publicMetadata !== undefined || data.privateMetadata !== undefined
            ? userMetadataPatchSchema.safeParse({
                ...(data.publicMetadata !== undefined ? { publicMetadata: data.publicMetadata } : {}),
                ...(data.privateMetadata !== undefined ? { privateMetadata: data.privateMetadata } : {}),
              })
            : null;
        if (metadata && !metadata.success) return validation(metadata.error.issues);

        const pool = await sitePool();
        if (!pool) return fail('NO_IDENTITY_POOL', 409, 'This site has no identity pool of its own; create one first.');

        let roleId: string;
        if (data.roleId !== undefined) {
          const [role] = await db()
            .select({ id: roles.id, appAccess: roles.appAccess })
            .from(roles)
            .where(and(eq(roles.id, data.roleId), eq(roles.siteId, siteId)))
            .limit(1);
          // Pooled accounts are end users: never a role with Studio access.
          if (!role || role.appAccess) {
            return fail('ROLE_NOT_ALLOWED', 400, 'The role must be one of this site\'s roles without Studio access.');
          }
          roleId = role.id;
        } else {
          roleId = await ensureSubscriberRole(db(), siteId);
        }

        let passwordHash: string | null = null;
        if (data.password !== undefined) {
          const failure = await checkNewPassword(c, data.password, {
            userInputs: [data.email, data.firstName, data.lastName],
            poolId: pool,
          });
          if (failure) return fail('PASSWORD_POLICY', 400, failure.message, { rules: failure.rules });
          passwordHash = await hashPassword(data.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
        }

        // Idempotent on `externalId` (#1250): a replay returns the account
        // the first call created, and applies nothing else.
        const replay = async (): Promise<IdentityResult<IdentityUserView> | null> => {
          if (data.externalId === undefined) return null;
          const [existing] = await db()
            .select({ id: users.id, email: users.email, status: users.status })
            .from(users)
            .where(and(eq(users.poolId, pool), eq(users.externalId, data.externalId)))
            .limit(1);
          if (!existing) return null;
          const idTaken = fail('EXTERNAL_ID_TAKEN', 409, 'Another account of the pool already has this externalId.');
          const found = await readUser(existing.id, pool);
          if (!found) return idTaken;
          if (normalizeEmail(found.row.email) !== normalizeEmail(data.email)) return idTaken;
          if (found.row.status === 'deleted') return fail('ACCOUNT_DELETED', 409, 'This account was deleted.');
          return ok(userView(found.row, found.roleId));
        };
        const replayed = await replay();
        if (replayed) return replayed;

        const taken = () => fail('EMAIL_TAKEN', 409, 'An account with this email already exists in the pool.');
        // A concurrent call with the same externalId may have committed since
        // the replay check: its account is this one, not a conflict.
        if (await findUserByEmail(db(), pool, data.email)) return (await replay()) ?? taken();

        let createdId: string | undefined;
        try {
          createdId = await db().transaction(async (tx) => {
            const [created] = await tx
              .insert(users)
              .values({
                email: data.email,
                externalId: data.externalId ?? null,
                passwordHash,
                firstName: data.firstName ?? null,
                lastName: data.lastName ?? null,
                status: 'active',
                ...poolColumn(pool),
              })
              .returning({ id: users.id });
            if (!created) throw new Error('identity service: user insert returned no row');
            await tx.insert(userSites).values({ userId: created.id, siteId, roleId });
            // In the transaction: a failed metadata write must not leave an
            // account behind that a retry would then find as EMAIL_TAKEN.
            if (metadata?.success) await writeUserMetadata(tx as unknown as Database, siteId, created.id, metadata.data);
            return created.id;
          });
        } catch (err) {
          if (isUniqueViolation(err) || isEmailIdentityConflict(err)) {
            // A concurrent call with the same externalId won the insert.
            const raced = await replay();
            return raced ?? taken();
          }
          throw err;
        }
        await noteRequestMembers(c, [createdId]);
        await audit('user_registered', { userId: createdId, roleId, poolId: pool, selfService: false }, data.email);
        emit({ type: 'user.created', userId: createdId, method: passwordHash ? 'password' : 'invite' });
        return ok(await view(createdId));
      },

      async get(userId) {
        const found = await readUser(userId);
        return found ? userView(found.row, found.roleId) : null;
      },

      async findByEmail(email) {
        const pool = await sitePool();
        if (!pool) return null;
        const row = await findUserByEmail(db(), pool, email);
        if (!row) return null;
        const found = await readUser(row.id, pool);
        return found ? userView(found.row, found.roleId) : null;
      },

      async disable(userId, options) {
        const parsed = DisableOptionsSchema.safeParse(options ?? {});
        if (!parsed.success) return validation(parsed.error.issues);
        return changeStatus(userId, 'active', 'suspended', parsed.data.source);
      },

      async enable(userId, options) {
        const parsed = EnableOptionsSchema.safeParse(options ?? {});
        if (!parsed.success) return validation(parsed.error.issues);
        return changeStatus(userId, 'suspended', 'active', parsed.data.source);
      },

      async changeRole(userId, roleId) {
        const parsedRole = RoleIdSchema.safeParse(roleId);
        if (!parsedRole.success) return validation(parsedRole.error.issues);
        const found = await readUser(userId);
        if (!found) return notFound('user');
        if (found.row.status === 'deleted') return fail('ACCOUNT_DELETED', 409, 'This account was deleted.');
        const [role] = await db()
          .select({ id: roles.id, appAccess: roles.appAccess, adminAccess: roles.adminAccess })
          .from(roles)
          .where(and(eq(roles.id, parsedRole.data), eq(roles.siteId, siteId)))
          .limit(1);
        // Pooled accounts are end users: never a role with Studio access, nor
        // one that bypasses every permission check (`admin_access`), whether
        // the role carries the flag itself or through a policy attached to it
        // (the permission service reads both).
        const attached = role && !role.appAccess && !role.adminAccess
          ? await db().select({ policyId: rolePolicies.policyId }).from(rolePolicies).where(eq(rolePolicies.roleId, role.id))
          : [];
        const elevatedPolicy = attached.length > 0
          ? await db()
            .select({ id: policies.id })
            .from(policies)
            .where(and(
              inArray(policies.id, attached.map((p) => p.policyId)),
              eq(policies.siteId, siteId),
              or(eq(policies.adminAccess, true), eq(policies.appAccess, true)),
            ))
            .limit(1)
          : [];
        if (!role || role.appAccess || role.adminAccess || elevatedPolicy.length > 0) {
          return fail('ROLE_NOT_ALLOWED', 400, 'The role must be one of this site\'s roles without Studio access.');
        }
        const previous = found.roleId;
        if (previous === role.id) return ok(userView(found.row, found.roleId));
        // One transaction: a role change whose old tokens kept working would
        // leave the old role in use until they expire.
        await db().transaction(async (tx) => {
          await tx
            .update(userSites)
            .set({ roleId: role.id })
            .where(and(eq(userSites.siteId, siteId), eq(userSites.userId, userId)));
          // Access tokens name the old role: end them. Refresh tokens stay and
          // renew with the role read again (the `/auth/refresh` re-resolution).
          await tx
            .update(users)
            .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
            .where(and(eq(users.id, userId), eq(users.poolId, found.row.poolId)));
        });
        await bumpPermissionVersion(c, siteId);
        await audit('user_role_changed', { userId, previous, current: role.id }, found.row.email);
        return ok(await view(userId));
      },

      async revokeSessions(userId) {
        const found = await readUser(userId);
        if (!found) return notFound('user');
        if (found.row.status === 'deleted') return fail('ACCOUNT_DELETED', 409, 'This account was deleted.');
        if (await memberElsewhere(userId)) return shared();
        await endSessions(userId);
        await audit('sessions_revoked', { userId, scope: 'all' }, found.row.email);
        emit({ type: 'session.revoked', userId, scope: 'all', reason: 'sign_out' });
        return ok({ userId, revoked: true as const });
      },

      async delete(userId) {
        const found = await readUser(userId);
        if (!found) return notFound('user');
        if (found.row.status === 'deleted') return fail('ACCOUNT_DELETED', 409, 'This account was already deleted.');
        if (await memberElsewhere(userId)) return shared();
        const blockers = await findDeletionBlockers(systemDb(), { id: userId, isBootstrap: false });
        if (blockers.length > 0) {
          return fail('INVALID_STATE', 409, 'The account still administers something and cannot be deleted.', { blockers });
        }
        // Refresh tokens are site data: revoke them on every database first,
        // the deletion itself then revokes what is left on the default one.
        const sessionDbs = await sessionDatabases(c, userId, siteId);
        let result: Awaited<ReturnType<typeof executeAccountDeletion>>;
        try {
          result = await executeAccountDeletion(systemDb(), userId, new Date(), ['active', 'invited', 'suspended']);
        } catch (err) {
          if (err instanceof AccountNoLongerActiveError) return fail('ACCOUNT_DELETED', 409, 'This account was already deleted.');
          throw err;
        }
        for (const sessions of sessionDbs) await revokeAllRefreshTokensEverywhere(sessions, userId);
        await audit(
          'account_deleted',
          {
            userId,
            selfService: false,
            revokedRefreshTokens: result.revokedRefreshTokens,
            removedPasskeys: result.removedPasskeys,
            removedTotp: result.removedTotp,
            removedRecoveryCodes: result.removedRecoveryCodes,
            revokedApiKeys: result.revokedApiKeys,
          },
          found.row.email,
        );
        emit({ type: 'session.revoked', userId, scope: 'all', reason: 'access_lost' });
        return ok({ userId, deleted: true as const });
      },

      async hardDelete(userId) {
        const pool = await sitePool();
        const found = await readUser(userId, pool);
        if (!found || !pool) return notFound('user');
        const wasDeleted = found.row.status === 'deleted';
        if (await memberElsewhere(userId)) return shared();
        const blockers = await findDeletionBlockers(systemDb(), { id: userId, isBootstrap: false });
        if (blockers.length > 0) {
          return fail('INVALID_STATE', 409, 'The account still administers something and cannot be deleted.', { blockers });
        }
        const sessionDbs = await sessionDatabases(c, userId, siteId);
        let result: Awaited<ReturnType<typeof executeAccountDeletion>> | null = null;
        try {
          // One transaction: the credential cleanup of `delete` (API keys the
          // account created must not outlive it with a nulled creator), then
          // the row. A reference that blocks the row rolls back both.
          result = await systemDb().transaction(async (tx) => {
            const cleaned = wasDeleted
              ? null
              : await executeAccountDeletion(tx as unknown as Database, userId, new Date(), ['active', 'invited', 'suspended']);
            const removed = await tx
              .delete(users)
              .where(and(eq(users.id, userId), eq(users.poolId, pool)))
              .returning({ id: users.id });
            if (removed.length === 0) throw new AccountNoLongerActiveError();
            return cleaned;
          });
        } catch (err) {
          if (err instanceof AccountNoLongerActiveError) return notFound('user');
          if (isForeignKeyViolation(err)) {
            return fail('ACCOUNT_REFERENCED', 409, 'Other records still reference this account; delete it instead.');
          }
          throw err;
        }
        for (const sessions of sessionDbs) await revokeAllRefreshTokensEverywhere(sessions, userId);
        await audit(
          'account_deleted',
          {
            userId,
            selfService: false,
            hard: true,
            ...(result
              ? {
                  revokedRefreshTokens: result.revokedRefreshTokens,
                  removedPasskeys: result.removedPasskeys,
                  removedTotp: result.removedTotp,
                  removedRecoveryCodes: result.removedRecoveryCodes,
                  revokedApiKeys: result.revokedApiKeys,
                }
              : {}),
          },
          found.row.email,
        );
        if (!wasDeleted) emit({ type: 'session.revoked', userId, scope: 'all', reason: 'access_lost' });
        return ok({ userId, removed: true as const });
      },

      async setInitialPassword(userId: string, input: SetInitialPasswordInput) {
        const parsed = SetInitialPasswordSchema.safeParse(input);
        // The issues name the field and the rule, never the value.
        if (!parsed.success) return validation(parsed.error.issues);
        const pool = await sitePool();
        const found = await readUser(userId, pool);
        if (!found || !pool) return notFound('user');
        const stateError = settableState(found.row);
        if (stateError) return stateError;
        if (found.row.passwordHash !== null || found.row.passwordChangedAt !== null) return alreadySet();
        if (await memberElsewhere(userId)) return shared();

        const failure = await checkMigratedPassword(c, parsed.data.password, { poolId: pool });
        if (failure) return fail('PASSWORD_POLICY', 400, failure.message, { reason: 'breached', rules: failure.rules });
        const passwordHash = await hashPassword(parsed.data.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));

        const now = new Date();
        // Compare-and-set: the only write, and it can only fill an empty
        // password. `password_changed_at` voids reset links issued before it.
        // No `token_version` bump: the account had no password to sign in with.
        const [written] = await db()
          .update(users)
          .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
          .where(
            and(
              eq(users.id, userId),
              eq(users.poolId, pool),
              isNull(users.passwordHash),
              isNull(users.passwordChangedAt),
              inArray(users.status, [...PASSWORD_SETTABLE_STATUSES]),
            ),
          )
          .returning({ id: users.id });
        if (!written) {
          // Lost a race, or the account changed since the read: say which.
          const again = await readUser(userId, pool);
          if (!again) return notFound('user');
          return settableState(again.row) ?? alreadySet();
        }
        await audit('user.password_set', { userId, origin: parsed.data.origin }, found.row.email);
        return ok({ userId, set: true as const });
      },
    },
  };
}
