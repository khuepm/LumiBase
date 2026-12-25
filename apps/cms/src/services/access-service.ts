import { screenAgentScope } from './agent-scoped-credential';
import {
  apiKeys,
  policies,
  roles,
  scopeSite,
  teamMembers,
  teams,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { SUSPENSION_SOURCE_MISMATCH, effectiveSuspensionSource } from './auth/suspension-source';
import { writeApiKeyAudit, type ApiKeyAuditActor } from './api-key-audit';
import { API_KEY_REVOKED_MESSAGE, apiKeyExpiry, createPlaintextToken } from './api-key-token';
import { isPublishablePrefix } from './api-key-publishable';
import { PermissionService } from './permission-service';
import { removeSiteMembership } from './site-membership-removal';
import { inviteRefusalMessage, inviteUserToSite } from '../modules/email-identity/invite';
import {
  POOLED_ACCOUNT_STUDIO_ROLE,
  POOLED_ACCOUNT_STUDIO_ROLE_MESSAGE,
  pooledStudioRoleConflict,
} from './auth/identity-pool';

/**
 * Thin, tenant-scoped service over RBAC + identity tables, used by the governed
 * AI harness so role/policy/api-key/user/team skills go through the same audit +
 * autonomy gating as any other dangerous tool. Route handlers keep their own
 * (richer) conflict-report / audit logic; this surface is intentionally minimal
 * — create/list/delete + membership — to keep agent-driven changes auditable.
 */
export interface AccessServiceDeps {
  db: Database;
  siteId: string;
  /** Called after a new membership has committed (account filter, #1183). */
  onMember?: (userId: string) => Promise<void>;
  /**
   * Cross-site reads (`systemDbFor(c)`): lets an invite bind a pending
   * placeholder that reaches nothing beyond this site. Without it such a
   * placeholder is treated like any existing account (consent required).
   */
  systemDb?: Database;
  /** Acting principal, recorded as createdBy/rotatedBy/revokedBy on API keys. */
  userId?: string | null;
  /**
   * Runtime cache — when provided, permission-affecting mutations bump the
   * site's permission-cache version (high-load-cache-readiness Req 2).
   */
  cache?: CacheProvider;
  /** Whether the site may issue agent-scoped keys (#1116). Without it `agentScope` is refused. */
  agentScopesEnabled?: () => Promise<boolean>;
  /** The request behind an API key change, for its audit row. The row is written without it too. */
  actor?: ApiKeyAuditActor;
}

export interface RoleInput {
  name: string;
  key?: string;
  description?: string;
  icon?: string;
  parentId?: string | null;
  adminAccess?: boolean;
  appAccess?: boolean;
}

export interface PolicyInput {
  name: string;
  key?: string;
  description?: string;
  icon?: string;
  adminAccess?: boolean;
  appAccess?: boolean;
  rules?: Record<string, unknown>;
}

/** Projects an API key row without ever exposing the token hash. */
function publicApiKey(row: typeof apiKeys.$inferSelect) {
  const { tokenHash: _tokenHash, ...rest } = row;
  return rest;
}

export class AccessService {
  constructor(private readonly deps: AccessServiceDeps) {}

  /** Best-effort permission-cache invalidation after a mutating skill. */
  private bumpPermissions(): Promise<void> {
    return PermissionService.bumpVersion(this.deps.cache, this.deps.siteId);
  }

  // ── Roles ───────────────────────────────────────────────────────────────
  listRoles() {
    return this.deps.db.select().from(roles).where(scopeSite(roles.siteId, this.deps.siteId));
  }

  async createRole(input: RoleInput) {
    const [row] = await this.deps.db
      .insert(roles)
      .values({ ...input, siteId: this.deps.siteId })
      .returning();
    await this.bumpPermissions();
    return row;
  }

  async deleteRole(id: string) {
    await this.deps.db
      .delete(roles)
      .where(and(scopeSite(roles.siteId, this.deps.siteId), eq(roles.id, id)));
    await this.bumpPermissions();
    return { deleted: true, id };
  }

  // ── Policies ─────────────────────────────────────────────────────────────
  listPolicies() {
    return this.deps.db.select().from(policies).where(scopeSite(policies.siteId, this.deps.siteId));
  }

  async createPolicy(input: PolicyInput) {
    const [row] = await this.deps.db
      .insert(policies)
      .values({ ...input, siteId: this.deps.siteId, rules: input.rules ?? {} })
      .returning();
    await this.bumpPermissions();
    return row;
  }

  async deletePolicy(id: string) {
    await this.deps.db
      .delete(policies)
      .where(and(scopeSite(policies.siteId, this.deps.siteId), eq(policies.id, id)));
    await this.bumpPermissions();
    return { deleted: true, id };
  }

  // ── API keys ─────────────────────────────────────────────────────────────
  async listApiKeys() {
    const rows = await this.deps.db
      .select()
      .from(apiKeys)
      .where(scopeSite(apiKeys.siteId, this.deps.siteId));
    return rows.map(publicApiKey);
  }

  async createApiKey(input: {
    name: string;
    description?: string;
    expiresAt?: string | null;
    metadata?: Record<string, unknown>;
    agentScope?: string;
  }) {
    const agentScope = await screenAgentScope(input, this.deps.agentScopesEnabled ?? (async () => false));
    const token = await createPlaintextToken();
    const [row] = await this.deps.db
      .insert(apiKeys)
      .values({
        siteId: this.deps.siteId,
        name: input.name,
        description: input.description,
        prefix: token.prefix,
        tokenHash: token.tokenHash,
        createdBy: this.deps.userId ?? null,
        // Omitted → default lifetime; explicit null → never expires (#994).
        expiresAt: apiKeyExpiry(input.expiresAt === '' ? undefined : input.expiresAt),
        metadata: input.metadata ?? {},
        agentScope,
      })
      .returning();
    if (!row) throw new Error('API_KEY_CREATE_FAILED');
    await this.auditApiKey('api_key_created', row);
    // The plaintext token is returned exactly once, mirroring the REST route.
    return { ...publicApiKey(row), token: token.token };
  }

  async rotateApiKey(id: string, expiresAt?: string | null) {
    const [before] = await this.deps.db
      .select({ prefix: apiKeys.prefix, revokedAt: apiKeys.revokedAt })
      .from(apiKeys)
      .where(and(scopeSite(apiKeys.siteId, this.deps.siteId), eq(apiKeys.id, id)))
      .limit(1);
    if (!before) throw new Error('API_KEY_NOT_FOUND');
    if (before.revokedAt) throw new Error(`API_KEY_REVOKED: ${API_KEY_REVOKED_MESSAGE}`);
    // The prefix is what marks a key as publishable, so the new token keeps the
    // kind of the old one, like the REST route.
    const token = await createPlaintextToken({ publishable: isPublishablePrefix(before.prefix) });
    const [row] = await this.deps.db
      .update(apiKeys)
      .set({
        prefix: token.prefix,
        tokenHash: token.tokenHash,
        rotatedAt: new Date(),
        rotatedBy: this.deps.userId ?? null,
        ...(expiresAt !== undefined ? { expiresAt: expiresAt ? new Date(expiresAt) : null } : {}),
      })
      .where(and(scopeSite(apiKeys.siteId, this.deps.siteId), eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .returning();
    if (!row) throw new Error('API_KEY_NOT_FOUND');
    await this.auditApiKey('api_key_rotated', row, { previousPrefix: before.prefix, newPrefix: row.prefix });
    await this.bumpPermissions();
    return { ...publicApiKey(row), token: token.token };
  }

  async revokeApiKey(id: string) {
    const [row] = await this.deps.db
      .update(apiKeys)
      .set({ revokedAt: new Date(), revokedBy: this.deps.userId ?? null })
      .where(and(scopeSite(apiKeys.siteId, this.deps.siteId), eq(apiKeys.id, id)))
      .returning();
    if (!row) throw new Error('API_KEY_NOT_FOUND');
    await this.auditApiKey('api_key_revoked', row);
    await this.bumpPermissions();
    return publicApiKey(row);
  }

  private auditApiKey(
    event: Parameters<typeof writeApiKeyAudit>[2],
    row: typeof apiKeys.$inferSelect,
    extra: Record<string, unknown> = {},
  ) {
    return writeApiKeyAudit(this.deps.db, this.deps.siteId, event, row, this.deps.actor ?? {}, { ...extra, via: 'agent' });
  }

  // ── Users ────────────────────────────────────────────────────────────────
  listUsers() {
    return this.deps.db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        status: users.status,
        roleId: userSites.roleId,
        joinedAt: userSites.joinedAt,
      })
      .from(users)
      .innerJoin(userSites, eq(users.id, userSites.userId))
      .where(eq(userSites.siteId, this.deps.siteId));
  }

  /** Create-or-find a user by email and bind them to the site (no email sent). */
  async inviteUser(input: { email: string; roleId?: string }) {
    const invited = await inviteUserToSite(this.deps.db, { siteId: this.deps.siteId, ...input, systemDb: this.deps.systemDb });
    if (!invited.ok) {
      throw new Error(`${invited.code}: ${inviteRefusalMessage(invited.code)}`);
    }
    // An existing account joins only by accepting an emailed link, which this
    // path cannot send (it has no Studio origin). Nothing was bound.
    if (!invited.bound) {
      throw new Error(
        'CONSENT_REQUIRED: An account with this email already exists. Invite it from the Users page so its owner can accept the invitation.',
      );
    }
    await this.deps.onMember?.(invited.user.id);
    if (input.roleId) await this.bumpPermissions();
    return invited.user;
  }

  async updateUser(id: string, patch: { roleId?: string | null; status?: string }) {
    // Only a member of this site (multi-tenancy): an id from another site is
    // not found, as on `PATCH /users/:id`.
    const [membership] = await this.deps.db
      .select({ userId: userSites.userId })
      .from(userSites)
      .where(and(eq(userSites.siteId, this.deps.siteId), eq(userSites.userId, id)))
      .limit(1);
    if (!membership) throw new Error('NOT_FOUND: User is not a member of this site.');
    // #1250 item 22: this path acts for an administrator, so it lifts only an
    // administrator's suspension (`PATCH /users/:id` rules). Checked before
    // any write, so a refusal changes nothing.
    let liftsSuspension = false;
    if (patch.status !== undefined) {
      const [current] = await this.deps.db
        .select({ status: users.status, suspendedBy: users.suspendedBy })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      if (!current || current.status === 'deleted') throw new Error('ACCOUNT_DELETED: This account was deleted.');
      if (current.status === 'suspended' && patch.status !== 'suspended') {
        if (effectiveSuspensionSource(current) !== 'admin') {
          throw new Error(`${SUSPENSION_SOURCE_MISMATCH}: Another source suspended this account; only it can lift the suspension.`);
        }
        liftsSuspension = true;
      }
    }
    // #1202: an account outside the default pool never gets a Studio role.
    if (await pooledStudioRoleConflict(this.deps.db, id, this.deps.siteId, patch.roleId)) {
      throw new Error(`${POOLED_ACCOUNT_STUDIO_ROLE}: ${POOLED_ACCOUNT_STUDIO_ROLE_MESSAGE}`);
    }
    if (patch.roleId !== undefined) {
      await this.deps.db
        .update(userSites)
        .set({ roleId: patch.roleId })
        .where(and(eq(userSites.siteId, this.deps.siteId), eq(userSites.userId, id)));
      await this.bumpPermissions();
    }
    if (patch.status !== undefined) {
      const [updated] = await this.deps.db
        .update(users)
        .set({
          status: patch.status,
          // Source of a suspension made here; cleared when one is lifted. An
          // unchanged suspension keeps the source it has.
          ...(patch.status === 'suspended'
            ? { suspendedBy: sql`CASE WHEN ${users.status} = 'suspended' THEN coalesce(${users.suspendedBy}, 'admin') ELSE 'admin' END` }
            : {}),
          ...(liftsSuspension ? { suspendedBy: null } : {}),
          updatedAt: new Date(),
        })
        .where(and(
          eq(users.id, id),
          ne(users.status, 'deleted'),
          // Compare-and-set: a suspension by another source landing since the
          // check above is not lifted.
          ...(liftsSuspension ? [or(isNull(users.suspendedBy), eq(users.suspendedBy, 'admin'))] : []),
        ))
        .returning({ id: users.id });
      if (!updated) {
        throw new Error(liftsSuspension
          ? `${SUSPENSION_SOURCE_MISMATCH}: This account was suspended again by another source.`
          : 'ACCOUNT_DELETED: This account was deleted.');
      }
    }
    return { id };
  }

  async removeUser(id: string) {
    await removeSiteMembership(this.deps.db, this.deps.siteId, id, this.deps.userId ?? null);
    await this.bumpPermissions();
    return { deleted: true, id };
  }

  // ── Teams ────────────────────────────────────────────────────────────────
  listTeams() {
    return this.deps.db.select().from(teams).where(eq(teams.siteId, this.deps.siteId));
  }

  async createTeam(input: { name: string; description?: string | null }) {
    const [row] = await this.deps.db
      .insert(teams)
      .values({ siteId: this.deps.siteId, name: input.name, description: input.description })
      .returning();
    return row;
  }

  async deleteTeam(id: string) {
    await this.deps.db.delete(teams).where(and(eq(teams.siteId, this.deps.siteId), eq(teams.id, id)));
    return { deleted: true, id };
  }

  async addTeamMember(teamId: string, userId: string) {
    const [row] = await this.deps.db
      .insert(teamMembers)
      .values({ teamId, userId })
      .onConflictDoNothing()
      .returning();
    return row ?? { teamId, userId };
  }

  async removeTeamMember(teamId: string, userId: string) {
    await this.deps.db
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    return { deleted: true, teamId, userId };
  }
}
