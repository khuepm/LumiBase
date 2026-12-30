import { classifyTokenPrefix } from '@lumibase/contracts';
import { organizationRoleForSite, organizationRoleExpression } from './organization-access';
import { apiKeys, users, userSites, sites, roles, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq, or } from 'drizzle-orm';
import type { AuthPrincipal } from '../env';
import { isPublishablePrefix } from './api-key-publishable';
import { isFrontendAudience } from './auth/token-audience';
import type { MagicContext } from './permission-dsl';
import {
  PermissionService,
  type PermissionBundle,
} from './permission-service';

/**
 * Stable, server-issued identity that can be persisted with an agent run.
 *
 * It intentionally carries no capabilities: those are resolved from the
 * current database state every time the principal acts, is dequeued, or
 * resumes an approval. Accepting a capability snapshot here would make a
 * revoked grant usable until the queued/parked work eventually ran.
 */
export type AuthenticatedPrincipalRef =
  | { type: 'user'; siteId: string; userId: string }
  | { type: 'api_key'; siteId: string; apiKeyId: string }
  | { type: 'dev'; siteId: string; roles: readonly string[] };

export type CapabilityDenialCode =
  | 'PRINCIPAL_SITE_MISMATCH'
  | 'PRINCIPAL_NOT_FOUND'
  | 'PRINCIPAL_INACTIVE'
  | 'PRINCIPAL_NOT_MEMBER'
  | 'API_KEY_REVOKED'
  | 'API_KEY_EXPIRED'
  | 'SITE_NOT_IN_ORGANIZATION'
  | 'AGENT_SCOPE_ADMIN_FORBIDDEN'
  | 'DEV_PRINCIPAL_FORBIDDEN';

/**
 * What kind of credential the principal is presenting (#562, B144).
 *
 * `publishable_api_key` (`lbk_pub_…`) and `frontend_session` (custom JWT with
 * the `frontend` audience) are held by browsers and apps, so they are treated
 * as public. A grant on them can still be useful for reads, but some
 * capabilities (paid AI decisions) must never be usable by them, whatever a
 * role or policy says. Everything else is `standard`.
 *
 * Only the capability resolvers set this value; entry points read it.
 */
export type PrincipalCallerClass = 'standard' | 'publishable_api_key' | 'frontend_session' | 'organization_api_key';

export interface EffectiveCapabilityGrant {
  allowed: true;
  principal: AuthenticatedPrincipalRef;
  /**
   * Caller class derived from the stored API key row. Users and dev principals
   * are `standard` here; the session audience is only known on the request
   * (see {@link callerClassFromAuth}).
   */
  callerClass: Extract<PrincipalCallerClass, 'standard' | 'publishable_api_key' | 'organization_api_key'>;
  /** Coarse harness capabilities. Row/field checks remain in ItemService. */
  capabilities: string[];
  /** Whether this principal may pass the MCP control-plane admin backstop. */
  controlPlaneAdmin: boolean;
  /** Compiled policy evidence used to derive the coarse capability set. */
  bundle: PermissionBundle;
  /** Principal-bound context for request/worker ItemService construction. */
  permissionContext: MagicContext;
}

export interface EffectiveCapabilityDenial {
  allowed: false;
  principal: AuthenticatedPrincipalRef;
  capabilities: [];
  controlPlaneAdmin: false;
  code: CapabilityDenialCode;
  message: string;
}

export type EffectiveCapabilityResolution =
  | EffectiveCapabilityGrant
  | EffectiveCapabilityDenial;

export interface EffectiveCapabilityServiceDeps {
  db: Database;
  authorizationDb?: Database;
  siteId: string;
  cache?: CacheProvider;
  /** Request guards such as policy IP/time conditions use these values. */
  ip?: string | null;
  headers?: Record<string, string>;
  now?: () => Date;
  /** Dev principals are never accepted outside an explicit development runtime. */
  environment?: string;
}

/**
 * Capability tokens that mean "no enumerated limit".
 *
 * `admin` is what {@link capabilitiesFromPermissionBundle} emits for an admin
 * bundle; `*` is the older wildcard still present in agent roles and dev
 * principals. Both are *markers*, not capabilities anyone can grant themselves:
 * they only appear because the resolver put them there.
 */
export const UNLIMITED_CAPABILITY_TOKENS: readonly string[] = ['*', 'admin'];

/**
 * Admin marker of a principal that may never read the control plane.
 *
 * A site API key can hold the Administrator role, and REST still refuses it on
 * every administration route: members, access, API keys, settings, webhooks,
 * extensions, flows and so on belong to a signed-in admin or an organization
 * key (`withStudioAccess`, `withControlPlaneAccessGuard`). Agent transports
 * authorize by capability, so the key must not resolve to the same `admin`
 * marker a person gets. It resolves to this one: everything an admin bundle
 * allows, minus {@link CONTROL_PLANE_READ_CAPABILITIES}.
 *
 * Like `admin`, it is a marker only the resolver emits.
 */
export const DATA_PLANE_ADMIN_CAPABILITY = 'admin:data-plane';

/**
 * Capabilities whose tools return control-plane data without a human approval
 * and without the MCP admin backstop, which covers only dangerous, mutating and
 * `delete*` skills. `data-plane-admin-capability.test.ts` fails when a new tool
 * opens another one.
 */
export const CONTROL_PLANE_READ_CAPABILITIES: ReadonlySet<string> = new Set([
  'access:read',
  'api-keys:read',
  'cdc:manage',
  'config:read',
  'extensions:read',
  'flows:read',
  'forms:read',
  'teams:read',
  'users:read',
]);

/** Whether `capability` is an admin marker, limited to the data plane or not. */
export function isAdminMarker(capability: string): boolean {
  return capability === DATA_PLANE_ADMIN_CAPABILITY || UNLIMITED_CAPABILITY_TOKENS.includes(capability);
}

/** Replace unlimited markers with the data-plane one; other capabilities stay. */
export function limitToDataPlane(capabilities: readonly string[]): string[] {
  return [...new Set(capabilities.map((capability) =>
    UNLIMITED_CAPABILITY_TOKENS.includes(capability) ? DATA_PLANE_ADMIN_CAPABILITY : capability,
  ))];
}

/**
 * Whether a resolved capability set satisfies a required capability.
 *
 * ## Why this is shared rather than inlined
 *
 * Every consumer of the resolver has to agree on what an admin grant looks
 * like, and one of them did not (#481 R3.4). `AISecureHarness.checkCapabilities`
 * accepted `admin` and `*`; `ReviewerService` accepted only `*` and
 * `review:<domain>`. Since the resolver emits `admin` and never mints `*`, a real
 * site administrator was refused at the agent-reviewer route with
 * `Capability "review:items" is required` — the route had no reachable positive
 * path at all. The existing reviewer tests passed `review:items` directly, so they
 * proved the service worked without proving anything could produce that input.
 *
 * Three copies of "what counts as admin" is how that happens. This is the one
 * copy; a new consumer that spells it out again is the bug returning.
 */
export function satisfiesCapability(
  capabilities: readonly string[],
  required: string,
): boolean {
  if (capabilities.some((capability) => UNLIMITED_CAPABILITY_TOKENS.includes(capability))) {
    return true;
  }
  if (capabilities.includes(required)) return true;
  return (
    capabilities.includes(DATA_PLANE_ADMIN_CAPABILITY) &&
    !isAdminMarker(required) &&
    !CONTROL_PLANE_READ_CAPABILITIES.has(required)
  );
}

/**
 * `ai:decide` (#511) rides the existing permission language rather than a new
 * one: a policy grants `create` on this reserved system collection. User
 * collections cannot take the `lumibase_` prefix (schema-service), so a
 * content collection never collides with it.
 */
export const DECISION_PERMISSION_COLLECTION = 'lumibase_ai_decisions';
export const DECISION_CAPABILITY = 'ai:decide';

/**
 * Translation memory and machine translation (`/api/v1/tm`) ride the same
 * permission language (security hardening): reserved pseudo-collections,
 * never an item grant.
 *   `lumibase_translation_memory`  read / create / update / delete entries
 *   `lumibase_machine_translation` create = run a paid translation
 */
export const TM_PERMISSION_COLLECTION = 'lumibase_translation_memory';
export const MT_PERMISSION_COLLECTION = 'lumibase_machine_translation';

/**
 * Deployment permissions (#743) ride the permission language the same way
 * `ai:decide` does: a policy row on the reserved pseudo-collection
 * `lumibase_deploy:<scope>` where `<scope>` is an environment key, a
 * deployment-target id, or `*`.
 *
 *   `create` → `deploy:trigger:<scope>`   (trigger / promote into it)
 *   `update` → `deploy:approve:<scope>`   (decide a pending deploy approval)
 *
 * Exact collection keys only: no wildcard policy row can mint these, and they
 * never mint an item capability.
 */
export const DEPLOY_PERMISSION_COLLECTION_PREFIX = 'lumibase_deploy:';
const DEPLOY_SCOPE_PATTERN = /^(?:\*|[A-Za-z0-9_-]{1,64})$/;
const DEPLOY_CAPABILITY_BY_ACTION: Readonly<Record<string, string>> = {
  create: 'deploy:trigger:',
  update: 'deploy:approve:',
};

/** `deploy:*` capability for a `lumibase_deploy:<scope>` permission row, or null. */
export function deployCapabilityForPermission(collection: string, action: string): string | null {
  if (!collection.startsWith(DEPLOY_PERMISSION_COLLECTION_PREFIX)) return null;
  const scope = collection.slice(DEPLOY_PERMISSION_COLLECTION_PREFIX.length);
  const prefix = DEPLOY_CAPABILITY_BY_ACTION[action];
  if (!prefix || !DEPLOY_SCOPE_PATTERN.test(scope)) return null;
  return `${prefix}${scope}`;
}

const ITEM_CAPABILITIES_BY_ACTION: Readonly<Record<string, readonly string[]>> = {
  read: ['items:read'],
  create: ['items:create', 'items:write'],
  update: ['items:update', 'items:write'],
  delete: ['items:delete', 'items:write'],
};

/**
 * Convert a compiled RBAC bundle into the coarse vocabulary used by tools.
 *
 * Only capabilities backed by the existing permission language are emitted.
 * Unknown actions and control-plane domains are omitted instead of guessed.
 * An admin bundle receives the existing `admin` marker, never a minted `*`.
 */
export function capabilitiesFromPermissionBundle(bundle: PermissionBundle): string[] {
  if (bundle.admin) return ['admin'];

  const capabilities = new Set<string>();
  for (const permission of Object.values(bundle.byKey)) {
    const action = String(permission.action);
    if (permission.collection === 'schema') {
      if (/^schema:(read|create|update|delete|migrate)$/.test(action)) {
        capabilities.add(action);
      }
      continue;
    }
    if (permission.collection === DECISION_PERMISSION_COLLECTION) {
      // Never an item grant: `create` here must not mint items:write.
      if (action === 'create') capabilities.add(DECISION_CAPABILITY);
      continue;
    }
    if (permission.collection === TM_PERMISSION_COLLECTION || permission.collection === MT_PERMISSION_COLLECTION) {
      // Never an item grant: `create` on the memory must not mint items:write.
      continue;
    }
    if (permission.collection.startsWith(DEPLOY_PERMISSION_COLLECTION_PREFIX)) {
      // Never an item grant either (#743).
      const deploy = deployCapabilityForPermission(permission.collection, action);
      if (deploy) capabilities.add(deploy);
      continue;
    }

    for (const capability of ITEM_CAPABILITIES_BY_ACTION[action] ?? []) {
      capabilities.add(capability);
    }
  }

  return [...capabilities].sort();
}

/**
 * Extract a persistable principal reference from trusted auth middleware.
 * Raw request bodies, MCP arguments and prompts must never supply this value.
 */
export function principalRefFromAuth(
  auth: AuthPrincipal | undefined,
  siteId: string,
): AuthenticatedPrincipalRef | null {
  if (!auth) return null;
  if (auth.type === 'api_key' && auth.apiKeyId) {
    return { type: 'api_key', siteId, apiKeyId: auth.apiKeyId };
  }
  if (auth.userId) {
    return { type: 'user', siteId, userId: auth.userId };
  }
  if (auth.raw?.dev === true) {
    return { type: 'dev', siteId, roles: [...(auth.roles ?? [])] };
  }
  return null;
}

/**
 * Caller class of the request's principal, from trusted auth middleware only
 * (#562). Like {@link principalRefFromAuth}, raw request bodies, MCP arguments
 * and prompts must never supply this value.
 *
 * - API key whose stored prefix is publishable (`auth.apiKey.prefix`, set by
 *   `withAuth` from the `api_keys` row) → `publishable_api_key`.
 * - Custom-JWT end-user (`isFrontendUser`) or a verified token whose `aud`
 *   contains `frontend` → `frontend_session`.
 * - Anything else → `standard`.
 */
export function callerClassFromAuth(auth: AuthPrincipal | undefined): PrincipalCallerClass {
  if (auth?.apiKey?.scope === 'organization') return 'organization_api_key';
  if (!auth) return 'standard';
  if (auth.type === 'api_key') {
    return isPublishablePrefix(auth.apiKey?.prefix as string | undefined)
      ? 'publishable_api_key'
      : 'standard';
  }
  if (auth.isFrontendUser === true || isFrontendAudience(auth.raw?.aud)) {
    return 'frontend_session';
  }
  return 'standard';
}

/** Resolve live, tenant-scoped tool capabilities for one authenticated principal. */
export class EffectiveCapabilityService {
  constructor(private readonly deps: EffectiveCapabilityServiceDeps) {}

  async resolve(principal: AuthenticatedPrincipalRef): Promise<EffectiveCapabilityResolution> {
    if (principal.siteId !== this.deps.siteId) {
      return this.deny(
        principal,
        'PRINCIPAL_SITE_MISMATCH',
        'The authenticated principal does not belong to the active site.',
      );
    }

    if (principal.type === 'dev') return this.resolveDev(principal);
    if (principal.type === 'api_key') return this.resolveApiKey(principal);
    return this.resolveUser(principal);
  }

  private async resolveUser(
    principal: Extract<AuthenticatedPrincipalRef, { type: 'user' }>,
  ): Promise<EffectiveCapabilityResolution> {
    const [user] = await this.deps.db
      .select({
        id: users.id,
        status: users.status,
        isBootstrap: users.isBootstrap,
      })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1);

    if (!user) {
      return this.deny(principal, 'PRINCIPAL_NOT_FOUND', 'The authenticated user no longer exists.');
    }
    if (user.status !== 'active') {
      return this.deny(principal, 'PRINCIPAL_INACTIVE', 'The authenticated user is not active.');
    }

    const [membership] = await (this.deps.authorizationDb ?? this.deps.db)
      .select({ roleId: userSites.roleId, organizationRole: organizationRoleExpression(principal.userId, this.deps.siteId) })
      .from(userSites)
      .where(
        and(
          eq(userSites.userId, principal.userId),
          eq(userSites.siteId, this.deps.siteId),
        ),
      )
      .limit(1);

    const organizationAdmin = !user.isBootstrap && (membership ? membership.organizationRole : await organizationRoleForSite(
      this.deps.authorizationDb ?? this.deps.db, principal.userId, this.deps.siteId,
    ));
    const [organizationRole] = organizationAdmin ? await this.deps.db.select({ id: roles.id }).from(roles)
      .where(and(eq(roles.siteId, this.deps.siteId), eq(roles.systemKey, 'administrator'))).limit(1) : [];
    if (!membership && !user.isBootstrap && !organizationRole) {
      return this.deny(
        principal,
        'PRINCIPAL_NOT_MEMBER',
        'The authenticated user is not a member of the active site.',
      );
    }

    const context = this.permissionContext({
      userId: principal.userId,
      roleId: organizationRole?.id ?? membership?.roleId ?? null,
      user: { id: principal.userId },
      apiKey: null,
    });
    const bundle = await this.bundle(context);

    // Bootstrap is the instance recovery principal and withAuth already treats
    // it as admin even when it has no site membership. Keep that contract here.
    const effectiveBundle = user.isBootstrap && !bundle.admin
      ? { ...bundle, admin: true }
      : bundle;

    return this.grant(principal, effectiveBundle, context, effectiveBundle.admin, 'standard');
  }

  private async resolveApiKey(
    principal: Extract<AuthenticatedPrincipalRef, { type: 'api_key' }>,
  ): Promise<EffectiveCapabilityResolution> {
    const [apiKey] = await this.deps.db
      .select({
        id: apiKeys.id,
        prefix: apiKeys.prefix,
        scope: apiKeys.scope,
        agentScope: apiKeys.agentScope,
        organizationId: apiKeys.organizationId,
        revokedAt: apiKeys.revokedAt,
        expiresAt: apiKeys.expiresAt,
      })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, principal.apiKeyId),
          or(eq(apiKeys.siteId, this.deps.siteId), eq(apiKeys.scope, 'organization')),
        ),
      )
      .limit(1);

    // Site mismatch is intentionally indistinguishable from a missing key.
    if (!apiKey) {
      return this.deny(principal, 'PRINCIPAL_NOT_FOUND', 'The authenticated API key no longer exists.');
    }
    if (apiKey.revokedAt) {
      return this.deny(principal, 'API_KEY_REVOKED', 'The authenticated API key has been revoked.');
    }
    if (apiKey.expiresAt && apiKey.expiresAt <= this.now()) {
      return this.deny(principal, 'API_KEY_EXPIRED', 'The authenticated API key has expired.');
    }

    if (apiKey.scope === 'organization') {
      if (classifyTokenPrefix(apiKey.prefix) !== 'organization') {
        return this.deny(principal, 'PRINCIPAL_NOT_FOUND', 'Credential scope and prefix do not match.');
      }
      const [site] = await (this.deps.authorizationDb ?? this.deps.db).select({ organizationId: sites.organizationId })
        .from(sites).where(eq(sites.id, this.deps.siteId)).limit(1);
      if (!site || site.organizationId !== apiKey.organizationId) {
        return this.deny(principal, 'SITE_NOT_IN_ORGANIZATION', 'Site is not in the key organization.');
      }
      const [administrator] = await this.deps.db.select({ id: roles.id }).from(roles)
        .where(and(eq(roles.siteId, this.deps.siteId), eq(roles.systemKey, 'administrator'))).limit(1);
      if (!administrator) return this.deny(principal, 'PRINCIPAL_NOT_FOUND', 'Site administrator role is missing.');
      const context = this.permissionContext({ userId: null, roleId: administrator.id,
        user: null, apiKey: { id: principal.apiKeyId } });
      const bundle = await this.bundle(context);
      return this.grant(principal, bundle, context, true, 'organization_api_key');
    }

    // API-key roles are resolved from api_key_roles by PermissionService; there
    // is no direct request role to forward into the context.
    const roleId: MagicContext['roleId'] = null;
    const context = this.permissionContext({
      userId: null,
      roleId,
      user: null,
      apiKey: { id: principal.apiKeyId },
    });
    const bundle = await this.bundle(context);

    // An agent-scoped key never acts as an administrator (#1116). Read live, so
    // it also stops a queued run, or one waiting for approval, whose key was
    // given an administrator role or policy after the run was submitted.
    if (apiKey.agentScope !== null && bundle.admin) {
      return this.deny(
        principal,
        'AGENT_SCOPE_ADMIN_FORBIDDEN',
        'An agent-scoped API key must not hold administrator access.',
      );
    }

    // API keys can carry an admin policy for data-plane parity, but the current
    // HTTP control-plane backstop deliberately accepts human/dev admins only.
    // The capabilities say the same: an admin bundle on a site key is the
    // data-plane marker, so control-plane reads are refused on every transport.
    // The prefix is derived from the token itself (#562): a publishable key is
    // classified from the stored row, so a queued job that only kept the key id
    // is still recognised.
    return this.grant(
      principal,
      bundle,
      context,
      false,
      isPublishablePrefix(apiKey.prefix) ? 'publishable_api_key' : 'standard',
      limitToDataPlane(capabilitiesFromPermissionBundle(bundle)),
    );
  }

  private resolveDev(
    principal: Extract<AuthenticatedPrincipalRef, { type: 'dev' }>,
  ): EffectiveCapabilityResolution {
    const isDevelopment = this.deps.environment === 'development';
    const isAdmin = principal.roles.includes('admin');
    if (!isDevelopment || !isAdmin) {
      return this.deny(
        principal,
        'DEV_PRINCIPAL_FORBIDDEN',
        'Development principals require the development runtime and admin role.',
      );
    }

    const bundle: PermissionBundle = {
      admin: true,
      appAccess: true,
      tfaRequired: false,
      byKey: {},
      roles: [],
      policies: [],
    };
    // Dev auth has explicit named roles but no persisted site-role id.
    const roleId: MagicContext['roleId'] = null;
    const context = this.permissionContext({
      userId: null,
      roleId,
      user: { roles: [...principal.roles] },
      apiKey: null,
    });
    return this.grant(principal, bundle, context, true, 'standard');
  }

  private permissionContext(
    principal: Pick<MagicContext, 'userId' | 'roleId' | 'user' | 'apiKey'>,
  ): MagicContext {
    return {
      ...principal,
      siteId: this.deps.siteId,
      ip: this.deps.ip ?? null,
      headers: { ...(this.deps.headers ?? {}) },
      now: this.now(),
    };
  }

  private bundle(context: MagicContext): Promise<PermissionBundle> {
    return new PermissionService({
      db: this.deps.db,
      cache: this.deps.cache,
      ctx: context,
    }).bundle();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private grant(
    principal: AuthenticatedPrincipalRef,
    bundle: PermissionBundle,
    permissionContext: MagicContext,
    controlPlaneAdmin: boolean,
    callerClass: EffectiveCapabilityGrant['callerClass'],
    capabilities: string[] = capabilitiesFromPermissionBundle(bundle),
  ): EffectiveCapabilityGrant {
    return {
      allowed: true,
      principal,
      callerClass,
      capabilities,
      controlPlaneAdmin,
      bundle,
      permissionContext,
    };
  }

  private deny(
    principal: AuthenticatedPrincipalRef,
    code: CapabilityDenialCode,
    message: string,
  ): EffectiveCapabilityDenial {
    return {
      allowed: false,
      principal,
      capabilities: [],
      controlPlaneAdmin: false,
      code,
      message,
    };
  }
}
