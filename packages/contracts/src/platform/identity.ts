/**
 * Identity service (#1241) — the shapes of `@lumibase/cms/identity`.
 *
 * The other seams point outward: the CMS calls an implementation a deployment
 * registered. This one points inward: a deployment that wraps the CMS calls a
 * stable facade over the identity code core already has (identity pools, the
 * frontend realm, sessions, auth events, audit), instead of importing CMS
 * internals that change between releases.
 *
 * Versioned: {@link IDENTITY_SERVICE_VERSION} changes whenever a name or a
 * signature of the surface changes. A change that only adds an optional field
 * keeps the number; anything a host could fail to compile or behave
 * differently on bumps it.
 *
 * Scope: every call is confined to ONE site — the site of the request the
 * service was created for. A pool or an account that does not belong to that
 * site answers exactly as one that does not exist (`null` or `NOT_FOUND`).
 * Only end users of the site's own identity pool are reachable; staff and
 * accounts of the default pool never are, because they are instance-wide.
 */

import type { IdentityPoolPolicy } from '../schemas/identity-pool';

/** Version of the identity service surface. */
export const IDENTITY_SERVICE_VERSION = 3;

/** An identity pool as the service returns it. Never the default pool. */
export interface IdentityPoolView {
  id: string;
  name: string;
  policy: IdentityPoolPolicy;
  createdAt: Date;
  updatedAt: Date;
}

/** Account states an end user can be in. `deleted` is terminal. */
export type IdentityUserStatus = 'active' | 'invited' | 'suspended' | 'deleted';

/**
 * Who suspended an account (#1250, item 22). A suspension is lifted only by
 * the source that made it: a directory sync re-activating a user it had
 * deactivated cannot lift an administrator's ban.
 *
 *   - `admin`: an administrator (Studio, admin API, or a host acting for one).
 *   - `directory_sync`: a directory provider (SCIM or a host's own sync).
 *   - `anomaly`: an automatic suspension on suspicious activity.
 */
export const SUSPENSION_SOURCES = ['admin', 'directory_sync', 'anomaly'] as const;
export type SuspensionSource = (typeof SUSPENSION_SOURCES)[number];

/** An end-user account as the service returns it. Never a credential. */
export interface IdentityUserView {
  id: string;
  poolId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  status: IdentityUserStatus;
  /** Source of the current suspension; `null` unless `status` is `suspended`. */
  suspendedBy: SuspensionSource | null;
  /**
   * Whether the account proved it receives mail at `email` (verification
   * link, accepted invite, completed reset, sign-in link or code, or a social
   * provider asserting it). What an OIDC provider on top emits as
   * `email_verified`. `false` for accounts never proven, including every
   * account from before the signal existed.
   */
  emailVerified: boolean;
  /** When the address was proven; `null` when `emailVerified` is false. */
  emailVerifiedAt: Date | null;
  /** Whether the account can sign in with a password. */
  hasPassword: boolean;
  /** Identifier the host keys the account on (unique per pool); `null` when none was given. */
  externalId: string | null;
  /** Role of the account's membership on the site. */
  roleId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateIdentityPoolInput {
  name: string;
  policy?: IdentityPoolPolicy;
}

export interface UpdateIdentityPoolInput {
  name?: string;
  policy?: IdentityPoolPolicy;
}

export interface ProvisionIdentityUserInput {
  email: string;
  /**
   * The host's own identifier for the account, unique per identity pool. When
   * given, `provision` is idempotent on it: an account of this site with the
   * same `externalId` and the same email is returned as it is (nothing else
   * in the input is applied); the same `externalId` with another email, or on
   * an account this site cannot reach, is `EXTERNAL_ID_TAKEN`.
   */
  externalId?: string;
  /** Checked against the instance policy tightened by the pool's. Omit for a passwordless account. */
  password?: string;
  firstName?: string | null;
  lastName?: string | null;
  /** A role of the site without Studio access. Defaults to the site's Subscriber role. */
  roleId?: string;
  /** Per-site metadata (8 KiB each), as `PATCH /users/:id/metadata` stores it. */
  publicMetadata?: Record<string, unknown>;
  privateMetadata?: Record<string, unknown>;
}

/** Every refusal code the service answers with. */
export const IDENTITY_ERROR_CODES = [
  'VALIDATION',
  'NOT_FOUND',
  'NO_IDENTITY_POOL',
  'SITE_HAS_POOL',
  'SITE_HAS_END_USERS',
  'POOL_IN_USE',
  'LIMIT_EXCEEDED',
  'PASSWORD_POLICY',
  'EMAIL_TAKEN',
  'ROLE_NOT_ALLOWED',
  'ACCOUNT_DELETED',
  'ACCOUNT_REFERENCED',
  'SHARED_WITH_OTHER_SITES',
  'INVALID_STATE',
  'PASSWORD_ALREADY_SET',
  'EXTERNAL_ID_TAKEN',
  'SUSPENSION_SOURCE_MISMATCH',
] as const;

export type IdentityErrorCode = (typeof IDENTITY_ERROR_CODES)[number];

/** One refusal. `status` is the HTTP status a host route should answer with. */
export interface IdentityError {
  code: IdentityErrorCode;
  message: string;
  status: 400 | 403 | 404 | 409;
  /** Extra fields of the code (`members` for the pool conflicts, `dimension`/`limit` for `LIMIT_EXCEEDED`). */
  details?: Record<string, unknown>;
}

export type IdentityResult<T> = { ok: true; data: T } | { ok: false; error: IdentityError };

/** Error body of a refusal in the CMS response format: `{ errors: [...] }`. */
export function identityErrorBody(error: IdentityError): { errors: [Record<string, unknown>] } {
  return { errors: [{ code: error.code, message: error.message, ...(error.details ?? {}) }] };
}

/** Options of {@link IdentityUserOperations.disable}. */
export interface DisableIdentityUserOptions {
  /** Who suspends the account. Defaults to `admin`. */
  source?: SuspensionSource;
}

/** Options of {@link IdentityUserOperations.enable}. */
export interface EnableIdentityUserOptions {
  /** The source whose suspension is lifted. Required: it must be the one that suspended the account. */
  source: SuspensionSource;
}

/** Input of {@link IdentityUserOperations.setInitialPassword}. */
export interface SetInitialPasswordInput {
  /** Plaintext, 1–1024 bytes (UTF-8). Hashed at the instance's target policy; never stored or logged as is. */
  password: string;
  /** Why the password is set. Only `migration` exists: the account's password from the provider it comes from. */
  origin: 'migration';
}

export interface IdentityPoolOperations {
  /** The site's own pools (today at most one). */
  list(): Promise<IdentityPoolView[]>;
  /** The pool, when it is the site's; otherwise `null`. */
  get(poolId: string): Promise<IdentityPoolView | null>;
  /**
   * Create a pool and make it the site's end-user pool. Refused while the site
   * already has one (`SITE_HAS_POOL`) or has end users in the default pool
   * (`SITE_HAS_END_USERS`); asks the `identity.enabled` entitlement first.
   */
  create(input: CreateIdentityPoolInput): Promise<IdentityResult<IdentityPoolView>>;
  update(poolId: string, input: UpdateIdentityPoolInput): Promise<IdentityResult<IdentityPoolView>>;
  /**
   * Stop using the pool on this site: its end users go back to the default
   * pool's rules. Refused with `POOL_IN_USE` while the site still has members
   * in the pool. The pool row stays (accounts reference it).
   */
  detach(poolId: string): Promise<IdentityResult<{ siteId: string; poolId: null }>>;
}

/**
 * A pool can be assigned to several sites, so one account can be a member of
 * several of them. `disable`, `enable`, `revokeSessions`, `delete` and
 * `hardDelete` of such an account, and `pools.update` of a pool another site
 * also uses, are refused with `SHARED_WITH_OTHER_SITES` (409), nothing
 * changed: they would change the other sites too.
 */
export interface IdentityUserOperations {
  /** Create an active end user in the site's pool, with or without a password. */
  provision(input: ProvisionIdentityUserInput): Promise<IdentityResult<IdentityUserView>>;
  get(userId: string): Promise<IdentityUserView | null>;
  /** Lookup by email within the site's pool, under the instance email identity mode. */
  findByEmail(email: string): Promise<IdentityUserView | null>;
  /**
   * `active` → `suspended`, recording `options.source` (default `admin`) as
   * `suspendedBy`, and every session ends. An account already suspended is
   * returned as it is, its source unchanged.
   */
  disable(userId: string, options?: DisableIdentityUserOptions): Promise<IdentityResult<IdentityUserView>>;
  /**
   * `suspended` → `active`, lifting the suspension made by `options.source`.
   * A suspension made by another source is refused with
   * `SUSPENSION_SOURCE_MISMATCH` (409, `details.suspendedBy`), nothing
   * changed. An account already active is returned as it is.
   */
  enable(userId: string, options: EnableIdentityUserOptions): Promise<IdentityResult<IdentityUserView>>;
  /**
   * Change the role of the account's membership on this site (#1250,
   * item 23). The role must be one of the site's roles without Studio access
   * (`ROLE_NOT_ALLOWED` otherwise), as at provisioning. The account's access
   * tokens stop working (`token_version` bump), so none keeps the old role;
   * refresh tokens stay and renew with the new one. Audited
   * (`user_role_changed`). Setting the role it already has changes nothing.
   * A deleted account is `ACCOUNT_DELETED`.
   */
  changeRole(userId: string, roleId: string): Promise<IdentityResult<IdentityUserView>>;
  /** End every session: outstanding access tokens and every refresh token. */
  revokeSessions(userId: string): Promise<IdentityResult<{ userId: string; revoked: true }>>;
  /** The self-service deletion: soft delete, every credential destroyed. Terminal. */
  delete(userId: string): Promise<IdentityResult<{ userId: string; deleted: true }>>;
  /**
   * Remove the account row itself (memberships, metadata and credentials go
   * with it), after the same cleanup as {@link delete}, in one transaction.
   * Also accepts an account already deleted. Refused with
   * `ACCOUNT_REFERENCED`, and nothing changes, while rows that keep a
   * reference to the account (content it authored, files it uploaded) exist.
   */
  hardDelete(userId: string): Promise<IdentityResult<{ userId: string; removed: true }>>;
  /**
   * Give an account that has never had a password its first one — the hash
   * migration from another provider. Compare-and-set: it writes only while
   * the account has no password hash and has never changed its password, so
   * it never overwrites one, however it is called. In-process only (no HTTP
   * route exists for it).
   *
   *   - `PASSWORD_ALREADY_SET` (409): the account has, or once had, a password.
   *   - `NOT_FOUND` (404): no such end user of this site.
   *   - `INVALID_STATE` (409): the account is not `active` or `invited`, or is
   *     locked out.
   *   - `PASSWORD_POLICY` (400): the password is in a known breach (when the
   *     pool's policy checks breaches; `details.reason: 'breached'`). The
   *     strength rules are not applied to a migrated password.
   *   - `SHARED_WITH_OTHER_SITES` (409): see above.
   *
   * Sessions are left alone (no `token_version` bump): the account had no
   * password to sign in with. Reset links issued before the call stop working.
   */
  setInitialPassword(userId: string, input: SetInitialPasswordInput): Promise<IdentityResult<{ userId: string; set: true }>>;
}

/** The service for one site. */
export interface IdentityService {
  readonly version: typeof IDENTITY_SERVICE_VERSION;
  readonly siteId: string;
  readonly pools: IdentityPoolOperations;
  readonly users: IdentityUserOperations;
}
