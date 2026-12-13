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
import { and, eq } from 'drizzle-orm';
import { apiKeyExpiry, createPlaintextToken } from './api-key-token';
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

  async createApiKey(input: { name: string; description?: string; expiresAt?: string | null; metadata?: Record<string, unknown> }) {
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
      })
      .returning();
    // The plaintext token is returned exactly once, mirroring the REST route.
    return { ...(row ? publicApiKey(row) : {}), token: token.token };
  }

  async rotateApiKey(id: string, expiresAt?: string | null) {
    const token = await createPlaintextToken();
    const [row] = await this.deps.db
      .update(apiKeys)
      .set({
        prefix: token.prefix,
        tokenHash: token.tokenHash,
        rotatedAt: new Date(),
        rotatedBy: this.deps.userId ?? null,
        revokedAt: null,
        revokedBy: null,
        ...(expiresAt !== undefined ? { expiresAt: expiresAt ? new Date(expiresAt) : null } : {}),
      })
      .where(and(scopeSite(apiKeys.siteId, this.deps.siteId), eq(apiKeys.id, id)))
      .returning();
    if (!row) throw new Error('API_KEY_NOT_FOUND');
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
    await this.bumpPermissions();
    return publicApiKey(row);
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
      await this.deps.db.update(users).set({ status: patch.status, updatedAt: new Date() }).where(eq(users.id, id));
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
