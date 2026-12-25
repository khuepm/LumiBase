import {
  apiKeyPolicies,
  apiKeyRoles,
  apiKeys,
  permissions as permissionsTable,
  policies,
  rolePolicies,
  roles,
  scopeSite,
  userPolicies,
  userRoles,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { PolicyRule } from '@lumibase/contracts';
import type { CacheProvider } from '@lumibase/runtime';
import {
  createSwrCache,
  withProcessCache,
  type ProcessCacheStore,
  type SwrCache,
} from '@lumibase/runtime';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { isIP } from 'node:net';
import { policyBindingsOfRoles } from './role-flag-policy';
import { resolveRoleAncestry, type RoleNode } from './role-inheritance';
import {
  applyFieldMask,
  compileWhere,
  evaluate,
  maskItemData,
  resolveMagic,
  type ItemsTable,
  type MagicContext,
} from './permission-dsl';

/**
 * PermissionService — resolves the effective permission set for the active
 * principal and exposes the helpers ItemService (and other routers) need to
 * enforce row + field level access.
 *
 * Lifecycle per request:
 *   1. Build with the request's `MagicContext` (user/site/ip/headers).
 *   2. Call `bundle()` once; this returns the cached compiled bundle and is
 *      reused for every subsequent `canAccess` / `whereFor` / `applyPresets`
 *      call within the request.
 *   3. Mutations to roles/policies/permission rows/principal bindings bump
 *      the site-wide cache version via `PermissionService.bumpVersion` —
 *      routes call the `bumpPermissionVersion(c)` helper in
 *      `services/permission-invalidation.ts` after the write commits.
 *
 * The compiled bundle is also returned by `GET /permissions/me`.
 */

export type PermissionAction =
  | 'create'
  | 'read'
  | 'update'
  | 'delete'
  | 'share'
  | 'read_decrypted'
  | 'configure'
  | 'install'
  | 'enable'
  | 'grant_capability'
  | 'execute'
  | 'schema:read'
  | 'schema:create'
  | 'schema:update'
  | 'schema:delete'
  | 'schema:migrate';

export interface CompiledPermission {
  collection: string;
  action: PermissionAction;
  /** Composed row rule across all matching policy rows (`_or`-joined). */
  rule: PolicyRule | null;
  /** Field whitelist after merging, before excludes are applied. */
  fields: string[];
  /** Languages writable in translatable fields (#1164 LM12); `null` = every language. */
  locales?: string[] | null;
  /** Server-side presets (raw, magic vars resolved at write time). */
  presets: Record<string, unknown>;
  /** Per-action validation overrides. */
  validation: Record<string, unknown>;
  /**
   * Policies that contributed to this compiled permission. `inheritedFrom`
   * names the ancestor role(s) a policy came through when the principal does
   * not hold it directly (role inheritance, ADR-357).
   */
  sources: Array<{ policyId: string; policyName: string; inheritedFrom?: string[] }>;
}

export interface PermissionBundle {
  /** True if an active, directly held policy carries `admin_access` (#358). */
  admin: boolean;
  /** True if the principal can sign in to Studio via at least one active policy. */
  appAccess: boolean;
  /** True if at least one active policy requires a TFA-verified session. */
  tfaRequired: boolean;
  /** Quick lookup keyed `${collection}::${action}`. */
  byKey: Record<string, CompiledPermission>;
  /** Roles assigned to the active principal for this site. */
  roles: Array<{ id: string; name: string; adminAccess: boolean; appAccess: boolean }>;
  /**
   * Ancestors of those roles reached through `roles.parentId` (ADR-357). They
   * contribute permission rows only: never `adminAccess` / `appAccess`. Absent
   * when the principal inherits nothing.
   */
  inheritedRoles?: Array<{ id: string; name: string; depth: number; via: string }>;
  /**
   * Active policy ids after IP/time guard filtering. `inheritedFrom` is set on
   * a policy the principal holds only through an ancestor role.
   */
  policies: Array<{ id: string; name: string; key: string | null; inheritedFrom?: string[] }>;
}

export interface PermissionServiceDeps {
  db: Database;
  cache?: CacheProvider;
  ctx: MagicContext;
}

const CACHE_TTL_SECONDS = 60;

/**
 * In-process layer in front of the shared bundle cache (#391).
 *
 * Compiled bundles are read on nearly every authenticated request, and each
 * read below this layer costs a network round-trip (Redis at millisecond
 * scale, Workers KV higher). Holding the decoded bundle in the isolate that
 * built it removes one of the two hops `bundle()` makes.
 *
 * Deliberately applied to the **bundle** and not to the version pointer. The
 * bundle key carries `v{n}`, so its value is immutable — a permission change
 * bumps the pointer, which produces a different key, and the stale entry is
 * never read again. Caching the pointer instead would delay revocation by the
 * TTL and break the guarantee Req 2 exists to provide (Property P9: revoke →
 * next request denied, without waiting out a TTL). One network read per
 * request is the price of that guarantee, and it is worth paying.
 *
 * The bound matters on both runtimes: a Docker process is long-lived, and a
 * Workers isolate is reused across requests from *different tenants*.
 */
const PROCESS_CACHE_MAX_ENTRIES = 256;
const PROCESS_CACHE_TTL_MS = 5_000;

/**
 * Module-level, deliberately.
 *
 * A `PermissionService` is built per request, so a store owned by the
 * instance would be created and discarded within that request and never
 * return a hit — a cache that looks wired and does nothing. Sharing it across
 * instances is what makes this a process cache at all.
 *
 * Safe to share because every key carries both `siteId` and the version
 * segment: two tenants cannot collide, and a stale entry cannot be addressed
 * once the version moves.
 */
const processBundleStore: ProcessCacheStore<CachedPermissionBundle> = new Map();

/** Test seam: drop process-cached bundles between cases. */
export function __resetPermissionProcessCacheForTests(): void {
  processBundleStore.clear();
}

/**
 * Site-wide cache version pointer (high-load-cache-readiness Req 2; design
 * §5.1). Bundles are stored under `perm:{site}:v{n}:{principal}`; bumping the
 * pointer orphans every cached bundle for the site in ONE write — no
 * list-by-prefix needed (Workers KV has none). Orphaned entries age out via
 * the 60s entry TTL, which doubles as the safety net when a bump write fails
 * or is still propagating through KV's eventual-consistency window.
 */
/**
 * Cached form of a bundle. `contextBound` marks a principal whose bundle
 * depends on the request itself: one of its candidate policies has an IP
 * guard or a validity window, so the compiled result changes with `ctx.ip`
 * and `ctx.now`. Such an entry is never served as is; it only records that
 * the principal must be compiled per request (#583 F2). The marker never
 * leaves this service.
 */
type CachedPermissionBundle = PermissionBundle & { contextBound?: true };

const versionKey = (siteId: string) => `perm-ver:${siteId}`;

const cacheKey = (siteId: string, version: number, principal: string) =>
  `perm:${siteId}:v${version}:${principal}`;

async function readPermissionVersion(cache: CacheProvider, siteId: string): Promise<number> {
  try {
    const raw = await cache.get<number | string>(versionKey(siteId));
    const value = Number(raw);
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
  } catch {
    return 1;
  }
}

/**
 * Apply a compiled permission's field whitelist to a loaded item (mutates and
 * returns `item`). The one masking rule for every read surface: REST reads go
 * through {@link PermissionService.maskItem}, which delegates here, and the
 * realtime fan-out (#353) calls it with a stored permission group instead of a
 * request's bundle. `null` permission = no mask (callers gate access first).
 */
export function maskItemForPermission<T extends { data?: Record<string, unknown> }>(
  perm: Pick<CompiledPermission, 'fields'> | null,
  item: T,
  knownFields: string[],
): T {
  if (!perm) return item;
  if (perm.fields.length === 1 && perm.fields[0] === '*') return item;
  const allowed = applyFieldMask(knownFields, perm.fields);
  return maskItemData(item, allowed);
}

export class PermissionService {
  private compiled: PermissionBundle | null = null;
  private bundleSwr: SwrCache<CachedPermissionBundle> | null = null;
  /** Last bundle compiled by this instance, i.e. for this request's ctx. */
  private lastCompiled: CachedPermissionBundle | null = null;

  constructor(private readonly deps: PermissionServiceDeps) {}

  private getBundleSwr(): SwrCache<CachedPermissionBundle> | null {
    if (!this.deps.cache) return null;
    if (!this.bundleSwr) {
      this.bundleSwr = withProcessCache(
        createSwrCache({
          cache: this.deps.cache,
          softTtl: 30,
          hardTtl: CACHE_TTL_SECONDS,
          compute: async () => {
            const compiled = await this.compile();
            this.lastCompiled = compiled;
            return compiled;
          },
        }),
        {
          store: processBundleStore,
          maxEntries: PROCESS_CACHE_MAX_ENTRIES,
          ttlMs: PROCESS_CACHE_TTL_MS,
          onLookup: (result) => {
            void import('../routes/metrics').then((m) =>
              m.cacheOperationsTotal.inc({ op: 'get', result, backend: 'process' }),
            );
          },
        },
      );
    }
    return this.bundleSwr;
  }

  /**
   * Principal part of the cache key ("anon" when there is no identity).
   *
   * It names every identity input `compile()` reads: the API key, the user
   * and the direct role. Keying on the role alone when a user is present let
   * two members of the same role share one bundle, including policies granted
   * to one user directly, and let a share link or the public role read a
   * member's bundle (#583 F1). `EffectiveCapabilityService` passes both the
   * user and the membership role, so every governed AI call took that path.
   */
  private get principalKey(): string {
    const parts: string[] = [];
    const apiKeyId = this.deps.ctx.apiKey?.id;
    if (typeof apiKeyId === 'string' && apiKeyId.length > 0) parts.push(`api_key:${apiKeyId}`);
    if (this.deps.ctx.userId) parts.push(`user:${this.deps.ctx.userId}`);
    if (this.deps.ctx.roleId) parts.push(`role:${this.deps.ctx.roleId}`);
    return parts.length > 0 ? parts.join('|') : 'anon';
  }

  /**
   * The magic context rules are evaluated under. Hydrated (`user`, `roles`,
   * `policies`) once {@link bundle} has resolved, so read it afterwards.
   */
  get magicContext(): MagicContext {
    return this.deps.ctx;
  }

  /** Resolve and memoise the bundle for the request's principal. */
  async bundle(): Promise<PermissionBundle> {
    if (this.compiled) return this.compiled;

    const cache = this.deps.cache;
    const swr = this.getBundleSwr();
    if (cache && swr) {
      const version = await readPermissionVersion(cache, this.deps.ctx.siteId);
      const key = cacheKey(this.deps.ctx.siteId, version, this.principalKey);
      this.lastCompiled = null;
      let cached = await swr.get(key);
      // An IP- or time-guarded bundle was compiled for another request's ip
      // and clock; compile it for this one (#583 F2).
      if (cached.contextBound) cached = this.lastCompiled ?? (await this.compile());
      this.compiled = publicBundle(cached);
      await this.hydrateMagicContext(this.compiled);
      return this.compiled;
    }

    this.compiled = publicBundle(await this.compile());
    return this.compiled;
  }

  /**
   * Invalidate every cached bundle for the site by bumping the version
   * pointer. Call after ANY mutation that can change effective permissions:
   * roles, policies, permission rows, role/policy bindings, memberships,
   * API-key state. Best-effort by design — a cache outage must never fail
   * the mutation; the 60s entry TTL bounds staleness in that case.
   */
  static async bumpVersion(
    cache: CacheProvider | null | undefined,
    siteId: string,
  ): Promise<void> {
    if (!cache || !siteId) return;
    try {
      const current = await readPermissionVersion(cache, siteId);
      await cache.set(versionKey(siteId), String(current + 1));
    } catch (error) {
      console.warn('[permission-service] version bump failed; relying on TTL expiry', error);
    }
  }

  /** Per-action lookup. Returns null when access is not granted. */
  async canAccess(collection: string, action: PermissionAction): Promise<CompiledPermission | null> {
    const bundle = await this.bundle();
    await this.hydrateMagicContext(bundle);
    if (bundle.admin) {
      return {
        collection,
        action,
        rule: null,
        fields: ['*'],
        presets: {},
        validation: {},
        sources: [{ policyId: 'admin', policyName: 'Admin bypass' }],
      };
    }
    return bundle.byKey[`${collection}::${action}`] ?? null;
  }

  /** Compile the permission row's rule into a SQL WHERE-injection clause. */
  /** Row rule as SQL over `t` (default the items table; an alias inside a subquery). */
  whereFor(perm: CompiledPermission | null, t?: ItemsTable): SQL | undefined {
    if (!perm) return sql`false`;
    return compileWhere(perm.rule ?? undefined, this.deps.ctx, t);
  }

  /** Apply the field whitelist to a fully-loaded item. */
  maskItem<T extends { data?: Record<string, unknown> }>(
    perm: CompiledPermission | null,
    item: T,
    knownFields: string[],
  ): T {
    return maskItemForPermission(perm, item, knownFields);
  }

  /**
   * The site's current permission version (the pointer `bumpVersion` moves).
   * `1` when no cache is wired or the pointer was never written.
   */
  static async currentVersion(cache: CacheProvider | null | undefined, siteId: string): Promise<number> {
    if (!cache || !siteId) return 1;
    return readPermissionVersion(cache, siteId);
  }

  /** Substitute magic vars inside a presets object before persisting. */
  applyPresets(
    perm: CompiledPermission | null,
    incoming: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!perm || !Object.keys(perm.presets).length) return incoming;
    const next = { ...incoming };
    for (const [k, v] of Object.entries(perm.presets)) {
      next[k] = resolveMagic(v, this.deps.ctx);
    }
    return next;
  }

  /** Verify an item snapshot satisfies the permission rule. */
  matches(perm: CompiledPermission | null, item: Record<string, unknown>): boolean {
    if (!perm) return false;
    return evaluate(perm.rule ?? undefined, item, this.deps.ctx);
  }

  // ---------- internals ----------

  private async compile(): Promise<CachedPermissionBundle> {
    const { db, ctx } = this.deps;

    const userRow = ctx.userId
      ? (await db.select().from(users).where(eq(users.id, ctx.userId)).limit(1))[0]
      : undefined;
    ctx.user = userRow ? userMagicSnapshot(userRow) : null;

    const ctxApiKeyId = typeof ctx.apiKey?.id === 'string' ? ctx.apiKey.id : null;
    const apiKeyRow = ctxApiKeyId
      ? (await db
          .select()
          .from(apiKeys)
          .where(and(eq(apiKeys.id, ctxApiKeyId), eq(apiKeys.siteId, ctx.siteId)))
          .limit(1))[0]
      : undefined;
    ctx.apiKey = apiKeyRow ? apiKeyMagicSnapshot(apiKeyRow) : ctx.apiKey ?? null;

    const primaryRoleRows = ctx.userId
      ? await db
          .select({
            id: roles.id,
            name: roles.name,
            adminAccess: roles.adminAccess,
            appAccess: roles.appAccess,
            parentId: roles.parentId,
          })
          .from(userSites)
          .innerJoin(roles, eq(roles.id, userSites.roleId))
          .where(
            and(
              scopeSite(roles.siteId, ctx.siteId),
              eq(userSites.userId, ctx.userId),
              eq(userSites.siteId, ctx.siteId),
            ),
          )
      : [];
    const secondaryRoleRows = ctx.userId
      ? await db
          .select({
            id: roles.id,
            name: roles.name,
            adminAccess: roles.adminAccess,
            appAccess: roles.appAccess,
            parentId: roles.parentId,
          })
          .from(userRoles)
          .innerJoin(roles, eq(roles.id, userRoles.roleId))
          .where(
            and(
              scopeSite(roles.siteId, ctx.siteId),
              eq(userRoles.userId, ctx.userId),
              eq(userRoles.siteId, ctx.siteId),
            ),
          )
      : [];
    const apiKeyRoleRows = ctxApiKeyId
      ? await db
          .select({
            id: roles.id,
            name: roles.name,
            adminAccess: roles.adminAccess,
            appAccess: roles.appAccess,
            parentId: roles.parentId,
          })
          .from(apiKeyRoles)
          .innerJoin(roles, eq(roles.id, apiKeyRoles.roleId))
          .where(
            and(
              scopeSite(roles.siteId, ctx.siteId),
              eq(apiKeyRoles.apiKeyId, ctxApiKeyId),
              eq(apiKeyRoles.siteId, ctx.siteId),
            ),
          )
      : [];
    const directRoleRows = ctx.roleId
      ? await db
          .select({
            id: roles.id,
            name: roles.name,
            adminAccess: roles.adminAccess,
            appAccess: roles.appAccess,
            parentId: roles.parentId,
          })
          .from(roles)
          .where(and(scopeSite(roles.siteId, ctx.siteId), eq(roles.id, ctx.roleId)))
      : [];

    const roleRowsWithParent = uniqueRoles([...primaryRoleRows, ...secondaryRoleRows, ...apiKeyRoleRows, ...directRoleRows]);
    const roleRows = roleRowsWithParent.map(({ parentId: _parent, ...role }) => role);
    const roleIds = roleRows.map((r) => r.id);

    // Role inheritance (ADR-357). Only walked when a held role has a parent,
    // so a site without a role tree pays no extra query.
    const inheritedRoles = roleRowsWithParent.some((r) => r.parentId)
      ? await this.resolveInheritedRoles(roleIds)
      : [];
    const inheritedRoleIds = inheritedRoles.map((r) => r.id);
    const inheritedBundle = inheritedRoles.length ? { inheritedRoles } : {};

    // Collect policy ids from role bindings + direct user/API-key policies.
    // Directly held roles: bindings plus each role's managed flag policy (#358).
    const rolePolicyRows = await policyBindingsOfRoles(db, ctx.siteId, roleIds);
    const inheritedPolicyRows = inheritedRoleIds.length
      ? await db
          .select({
            roleId: rolePolicies.roleId,
            policyId: rolePolicies.policyId,
            priority: rolePolicies.priority,
          })
          .from(rolePolicies)
          .where(inArray(rolePolicies.roleId, inheritedRoleIds))
      : [];
    const userPolicyRows = ctx.userId
      ? await db
          .select({ policyId: userPolicies.policyId, priority: userPolicies.priority })
          .from(userPolicies)
          .where(
            and(
              eq(userPolicies.userId, ctx.userId),
              eq(userPolicies.siteId, ctx.siteId),
            ),
          )
      : [];
    const apiKeyPolicyRows = ctxApiKeyId
      ? await db
          .select({ policyId: apiKeyPolicies.policyId, priority: apiKeyPolicies.priority })
          .from(apiKeyPolicies)
          .where(
            and(
              eq(apiKeyPolicies.apiKeyId, ctxApiKeyId),
              eq(apiKeyPolicies.siteId, ctx.siteId),
            ),
          )
      : [];

    const directPolicyOrder = [...rolePolicyRows, ...userPolicyRows, ...apiKeyPolicyRows].sort(
      (a, b) => a.priority - b.priority,
    );
    const directPolicyIds = new Set(directPolicyOrder.map((p) => p.policyId));

    // A policy the principal holds only through an ancestor. It contributes
    // permission rows and restrictions, never an elevation flag. A policy held
    // both ways keeps its direct standing.
    const depthOf = new Map(inheritedRoles.map((r) => [r.id, r.depth]));
    const inheritedFrom = new Map<string, string[]>();
    const inheritedOrder = inheritedPolicyRows
      .filter((row) => !directPolicyIds.has(row.policyId))
      // Farthest ancestor first, so a nearer role's presets win the merge and
      // the principal's own policies win over every ancestor.
      .sort(
        (a, b) =>
          (depthOf.get(b.roleId) ?? 0) - (depthOf.get(a.roleId) ?? 0) || a.priority - b.priority,
      );
    for (const row of inheritedOrder) {
      const via = inheritedFrom.get(row.policyId) ?? [];
      if (!via.includes(row.roleId)) via.push(row.roleId);
      inheritedFrom.set(row.policyId, via);
    }

    const policyIds = Array.from(
      new Set([...inheritedOrder.map((p) => p.policyId), ...directPolicyOrder.map((p) => p.policyId)]),
    );
    const policyRank = new Map(policyIds.map((id, index) => [id, index]));

    if (!policyIds.length) {
      ctx.roles = roleRows.map((r) => r.id);
      ctx.policies = [];
      // No policy, no elevation: a role's flags live on its managed policy
      // (#358), so a principal without any policy is neither admin nor staff.
      return {
        admin: false,
        appAccess: false,
        tfaRequired: false,
        byKey: {},
        roles: roleRows,
        ...inheritedBundle,
        policies: [],
      };
    }

    // Filter out time-bound / IP-locked policies that don't match the request.
    const policyMeta = await db
      .select()
      .from(policies)
      .where(and(scopeSite(policies.siteId, ctx.siteId), inArray(policies.id, policyIds)));
    const activePolicies = policyMeta
      .filter((p) => isPolicyActive(p, ctx))
      .sort((a, b) => (policyRank.get(a.id) ?? 0) - (policyRank.get(b.id) ?? 0));
    // Any guarded candidate makes the result depend on ip/now, including one
    // that is inactive for this request.
    const bound = policyMeta.some(isPolicyContextBound) ? { contextBound: true as const } : {};
    const allowedPolicyIds = activePolicies.map((p) => p.id);
    const activePolicyNames = new Map(activePolicies.map((p) => [p.id, p.name]));
    const activePolicyBundle = activePolicies.map((p) => {
      const via = inheritedFrom.get(p.id);
      return { id: p.id, name: p.name, key: p.key, ...(via ? { inheritedFrom: via } : {}) };
    });
    ctx.roles = roleRows.map((r) => r.id);
    ctx.policies = allowedPolicyIds;

    // The ONE place elevation is decided (#358): the active policies the
    // principal holds directly. `roles.admin_access` / `roles.app_access` are
    // not read here. The trigger `lumibase_roles_flag_policy_sync` mirrors
    // them onto the role's managed policy, which arrives through
    // `role_policies` like any other, so there is no second source to OR in.
    // An inherited policy's flag is ignored (ADR-357).
    const { admin, appAccess } = effectiveElevation(
      activePolicies.filter((p) => !inheritedFrom.has(p.id)),
    );
    // A restriction, so it applies from every active policy, inherited or not.
    const tfaRequired = activePolicies.some((p) => p.enforceTfa);

    if (admin) {
      return { admin: true, appAccess, tfaRequired, byKey: {}, roles: roleRows, ...inheritedBundle, policies: activePolicyBundle, ...bound };
    }

    if (!allowedPolicyIds.length) {
      return { admin: false, appAccess, tfaRequired, byKey: {}, roles: roleRows, ...inheritedBundle, policies: [], ...bound };
    }

    const permRows = (
      await db
        .select()
        .from(permissionsTable)
        .where(
          and(
            scopeSite(permissionsTable.siteId, ctx.siteId),
            inArray(permissionsTable.policyId, allowedPolicyIds),
          ),
        )
    )
      // Merge in policy order (ancestors first, then by priority) so "later
      // policies override earlier ones" holds for presets and validation.
      .map((row, index) => ({ row, index }))
      .sort(
        (a, b) =>
          (policyRank.get(a.row.policyId) ?? 0) - (policyRank.get(b.row.policyId) ?? 0) ||
          a.index - b.index,
      )
      .map(({ row }) => row);

    // Group by (collection, action) and OR-merge rules + union fields/presets.
    const byKey: Record<string, CompiledPermission> = {};
    for (const row of permRows) {
      const key = `${row.collection}::${row.action}`;
      const via = inheritedFrom.get(row.policyId);
      const incoming: CompiledPermission = {
        collection: row.collection,
        action: row.action as PermissionAction,
        rule: (row.permissions as PolicyRule) ?? null,
        fields: (row.fields as string[]) ?? ['*'],
        locales: Array.isArray(row.locales) ? (row.locales as string[]) : null,
        presets: (row.presets as Record<string, unknown>) ?? {},
        validation: (row.validation as Record<string, unknown>) ?? {},
        sources: [{
          policyId: row.policyId,
          policyName: activePolicyNames.get(row.policyId) ?? row.policyId,
          ...(via ? { inheritedFrom: via } : {}),
        }],
      };
      const existing = byKey[key];
      byKey[key] = existing ? mergePermission(existing, incoming) : incoming;
    }

    return { admin: false, appAccess, tfaRequired, byKey, roles: roleRows, ...inheritedBundle, policies: activePolicyBundle, ...bound };
  }

  /**
   * Ancestors of the held roles, through `roles.parentId`.
   *
   * Loads the site's role graph once and walks it in memory (bounded, no query
   * loop). Scoped to the site, so a `parent_id` naming another site's role is
   * never followed. A refused chain (cycle, too deep, public role) inherits
   * nothing and is logged: silently granting part of a malformed tree would be
   * the unsafe reading.
   */
  private async resolveInheritedRoles(
    roleIds: string[],
  ): Promise<NonNullable<PermissionBundle['inheritedRoles']>> {
    const { db, ctx } = this.deps;
    const rows = await db
      .select({
        id: roles.id,
        name: roles.name,
        parentId: roles.parentId,
        systemKey: roles.systemKey,
      })
      .from(roles)
      .where(scopeSite(roles.siteId, ctx.siteId));
    const nodes = new Map<string, RoleNode>(
      rows.map((r) => [r.id, { id: r.id, parentId: r.parentId ?? null, systemKey: r.systemKey }]),
    );
    const names = new Map(rows.map((r) => [r.id, r.name]));
    const ancestry = resolveRoleAncestry(roleIds, nodes);
    for (const broken of ancestry.broken) {
      console.warn(
        `[permission-service] role ${broken.roleId} in site ${ctx.siteId} inherits nothing: ${broken.reason}`,
      );
    }
    return ancestry.inherited.map((r) => ({
      id: r.id,
      name: names.get(r.id) ?? r.id,
      depth: r.depth,
      via: r.via,
    }));
  }

  private async hydrateMagicContext(bundle: PermissionBundle): Promise<void> {
    this.deps.ctx.roles = bundle.roles.map((r) => r.id);
    this.deps.ctx.policies = (bundle.policies ?? []).map((p) => p.id);
    if (!this.deps.ctx.apiKey) this.deps.ctx.apiKey = null;
    if (this.deps.ctx.user || !this.deps.ctx.userId) return;
    const [userRow] = await this.deps.db
      .select()
      .from(users)
      .where(eq(users.id, this.deps.ctx.userId))
      .limit(1);
    this.deps.ctx.user = userRow ? userMagicSnapshot(userRow) : null;
  }
}

function userMagicSnapshot(row: typeof users.$inferSelect): Record<string, unknown> {
  return {
    id: row.id,
    externalId: row.externalId,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    status: row.status,
    preferences: row.preferences,
    tfa: row.tfa,
    isBootstrap: row.isBootstrap,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt?.toISOString() ?? null,
    updatedAt: row.updatedAt?.toISOString() ?? null,
  };
}

function apiKeyMagicSnapshot(row: typeof apiKeys.$inferSelect): Record<string, unknown> {
  return {
    id: row.id,
    siteId: row.siteId,
    name: row.name,
    prefix: row.prefix,
    description: row.description,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    rotatedAt: row.rotatedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    metadata: row.metadata,
    createdAt: row.createdAt?.toISOString() ?? null,
  };
}

interface PolicyGuard {
  validFrom?: string;
  validUntil?: string;
  ipAllow?: string[];
  ipDeny?: string[];
}

interface PolicyGuardRow {
  validFrom?: Date | string | null;
  validUntil?: Date | string | null;
  ipAllow?: unknown;
  ipDeny?: unknown;
  rules?: unknown;
}

/**
 * Effective elevation flags of a set of ACTIVE, directly held policies.
 *
 * The single definition of "admin" and "Studio access" (#358). Exported for
 * the property test that pins it; callers outside this file read
 * `bundle.admin` / `bundle.appAccess`.
 */
export function effectiveElevation(
  activeDirectPolicies: ReadonlyArray<{ adminAccess: boolean; appAccess: boolean }>,
): { admin: boolean; appAccess: boolean } {
  return {
    admin: activeDirectPolicies.some((p) => p.adminAccess),
    appAccess: activeDirectPolicies.some((p) => p.appAccess),
  };
}

/** Strips the cache-only marker so it never reaches callers or responses. */
function publicBundle(bundle: CachedPermissionBundle): PermissionBundle {
  if (!bundle.contextBound) return bundle;
  const { contextBound: _bound, ...rest } = bundle;
  return rest;
}

/** True when a policy's activity depends on the request ip or clock. */
function isPolicyContextBound(policy: PolicyGuardRow): boolean {
  const rules = (policy.rules as PolicyGuard | null | undefined) ?? {};
  if (policy.validFrom ?? rules.validFrom) return true;
  if (policy.validUntil ?? rules.validUntil) return true;
  const { ipAllow, ipDeny } = resolvePolicyIpGuards(policy.ipAllow, policy.ipDeny, rules);
  return Boolean(ipAllow?.length || ipDeny?.length);
}

function isPolicyActive(policy: PolicyGuardRow, ctx: MagicContext): boolean {
  const rules = (policy.rules as PolicyGuard | null | undefined) ?? {};
  const validFrom = policy.validFrom ?? rules.validFrom;
  const validUntil = policy.validUntil ?? rules.validUntil;
  const { ipAllow, ipDeny } = resolvePolicyIpGuards(policy.ipAllow, policy.ipDeny, rules);

  if (!rules) return true;
  const now = ctx.now ?? new Date();
  if (validFrom && new Date(validFrom) > now) return false;
  if (validUntil && new Date(validUntil) < now) return false;
  return isIpAllowedByGuard(ctx.ip, ipAllow, ipDeny);
}

export function resolvePolicyIpGuards(
  policyIpAllow: unknown,
  policyIpDeny: unknown,
  rules: PolicyGuard = {},
): { ipAllow?: string[]; ipDeny?: string[] } {
  return {
    ipAllow: nonEmptyStringArray(policyIpAllow) ?? stringArray(rules.ipAllow),
    ipDeny: nonEmptyStringArray(policyIpDeny) ?? stringArray(rules.ipDeny),
  };
}

function nonEmptyStringArray(value: unknown): string[] | undefined {
  const values = stringArray(value);
  return values?.length ? values : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string');
}

export function isIpAllowedByGuard(
  ip: string | null | undefined,
  allow?: string[],
  deny?: string[],
): boolean {
  if (ip && deny?.some((entry) => ipMatchesGuard(ip, entry))) return false;
  if (allow?.length) {
    if (!ip) return false;
    return allow.some((entry) => ipMatchesGuard(ip, entry));
  }
  return true;
}

function ipMatchesGuard(ip: string, guard: string): boolean {
  const normalizedGuard = guard.trim();
  if (!normalizedGuard) return false;
  if (!normalizedGuard.includes('/')) return normalizeIp(ip) === normalizeIp(normalizedGuard);
  return ipMatchesCidr(ip, normalizedGuard);
}

function ipMatchesCidr(ip: string, cidr: string): boolean {
  const [networkRaw, prefixRaw] = cidr.split('/');
  if (!networkRaw || !prefixRaw) return false;
  const network = parseIp(networkRaw);
  const subject = parseIp(ip);
  if (!network || !subject || network.version !== subject.version) return false;

  const prefix = Number(prefixRaw);
  const maxPrefix = network.version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return false;

  if (prefix === 0) return true;
  const hostBits = BigInt(maxPrefix - prefix);
  const mask = ((1n << BigInt(maxPrefix)) - 1n) << hostBits & ((1n << BigInt(maxPrefix)) - 1n);
  return (network.value & mask) === (subject.value & mask);
}

function normalizeIp(ip: string): string | null {
  const parsed = parseIp(ip);
  return parsed ? `${parsed.version}:${parsed.value.toString(16)}` : null;
}

function parseIp(ip: string): { version: 4 | 6; value: bigint } | null {
  const version = isIP(ip);
  if (version === 4) return parseIpv4(ip);
  if (version === 6) return parseIpv6(ip);
  return null;
}

function parseIpv4(ip: string): { version: 4; value: bigint } | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8n) + BigInt(octet);
  }
  return { version: 4, value };
}

function parseIpv6(ip: string): { version: 6; value: bigint } | null {
  const normalized = ip.includes('.') ? expandIpv4Tail(ip) : ip;
  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = splitIpv6Half(halves[0] ?? '');
  const right = splitIpv6Half(halves[1] ?? '');
  if (!left || !right) return null;

  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0) return null;
  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) + BigInt(parseInt(group, 16));
  }
  return { version: 6, value };
}

function splitIpv6Half(value: string): string[] | null {
  if (!value) return [];
  const groups = value.split(':');
  return groups.some((group) => group.length === 0) ? null : groups;
}

function expandIpv4Tail(ip: string): string {
  const lastColon = ip.lastIndexOf(':');
  if (lastColon === -1) return ip;
  const tail = parseIpv4(ip.slice(lastColon + 1));
  if (!tail) return ip;
  const high = Number((tail.value >> 16n) & 0xffffn).toString(16);
  const low = Number(tail.value & 0xffffn).toString(16);
  return `${ip.slice(0, lastColon)}:${high}:${low}`;
}

function uniqueRoles<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/** OR-merge two permissions on the same (collection, action). */
function mergePermission(a: CompiledPermission, b: CompiledPermission): CompiledPermission {
  let rule: PolicyRule | null;
  if (!a.rule && !b.rule) rule = null;
  else if (!a.rule) rule = b.rule;
  else if (!b.rule) rule = a.rule;
  else rule = { _or: [a.rule, b.rule] } as PolicyRule;

  const fields = mergeFieldLists(a.fields, b.fields);
  return {
    collection: a.collection,
    action: a.action,
    rule,
    fields,
    // Grants add up: a row without a language limit lifts the limit of the others.
    locales: !a.locales || !b.locales ? null : [...new Set([...a.locales, ...b.locales])],
    presets: { ...a.presets, ...b.presets },
    validation: { ...a.validation, ...b.validation },
    sources: mergePermissionSources(a.sources, b.sources),
  };
}

function mergeFieldLists(a: string[], b: string[]): string[] {
  if (a.includes('*') || b.includes('*')) return ['*'];
  const set = new Set(a);
  for (const x of b) set.add(x);
  return Array.from(set);
}

function mergePermissionSources(
  a: CompiledPermission['sources'],
  b: CompiledPermission['sources'],
): CompiledPermission['sources'] {
  const seen = new Set<string>();
  const out: CompiledPermission['sources'] = [];
  for (const source of [...a, ...b]) {
    if (seen.has(source.policyId)) continue;
    seen.add(source.policyId);
    out.push(source);
  }
  return out;
}
