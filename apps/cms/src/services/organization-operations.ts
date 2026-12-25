import type { AuthPrincipal } from '../env';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_IDENTITY_POOL_ID, apiKeys, organizationMembers, organizations, sites, users, type Database } from '@lumibase/database';
import { canOrg, classifyTokenPrefix, OrgKeyCreateSchema, OrgMemberUpsertSchema,
  OrgSiteCreateSchema, OrgSiteTransferSchema, type OrgAction, type OrgRole } from '@lumibase/contracts';
import { createPlaintextToken } from './api-key-token';
import { provisionSite } from './site-provisioning';
import { ENTITLEMENT_DIMENSIONS, USAGE_KINDS } from '@lumibase/contracts/platform';
import { recordUsage } from '../platform/usage';
import { NO_QUOTA, type QuotaGate } from '../platform/quota';
import { countSeats, countSites } from '../platform/quota-usage';
import { emailLookup } from '../modules/email-identity/service';
import { isInviteBindable } from '../modules/email-identity/invite';

export type OrganizationActor = { type: 'user'; userId: string } | { type: 'api_key'; apiKeyId: string };
export function organizationActorFromAuth(auth: AuthPrincipal): OrganizationActor {
  if (auth.apiKeyId) return { type: 'api_key', apiKeyId: auth.apiKeyId };
  if (auth.userId) return { type: 'user', userId: auth.userId };
  return organizationFail('ORGANIZATION_FORBIDDEN', 403);
}
export type OrganizationMutation = 'create_site' | 'delete_site' | 'transfer_site' | 'invite_org_member' | 'create_org_key';
export type OrganizationDb = Pick<Database, 'select' | 'insert' | 'update' | 'delete'>;
export class OrganizationError extends Error {
  constructor(readonly code: string, readonly status: 400 | 403 | 404 | 409) { super(code); }
}
export const organizationFail = (code: string, status: 400 | 403 | 404 | 409): never => { throw new OrganizationError(code, status); };
export const ORGANIZATION_MUTATION_ACTIONS: Record<OrganizationMutation, OrgAction> = {
  create_site: 'org:sites:create', delete_site: 'org:sites:delete', transfer_site: 'org:sites:transfer',
  invite_org_member: 'org:members:manage', create_org_key: 'org:keys:manage',
};
export const organizationKeyView = (key: typeof apiKeys.$inferSelect) => ({
  id: key.id, scope: key.scope, organizationId: key.organizationId, name: key.name,
  description: key.description, prefix: key.prefix, createdAt: key.createdAt,
  expiresAt: key.expiresAt, revokedAt: key.revokedAt, lastUsedAt: key.lastUsedAt, rotatedAt: key.rotatedAt,
});
export async function lockOrganization(db: OrganizationDb, id: string) {
  const [row] = await db.select().from(organizations).where(eq(organizations.id, id)).for('update');
  if (!row) organizationFail('NOT_FOUND', 404);
  return row!;
}
export async function ensureAnotherOrganizationOwner(db: OrganizationDb, orgId: string, userId: string) {
  const owners = await db.select({ id: organizationMembers.userId }).from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.role, 'owner')));
  if (!owners.some((m) => m.id !== userId)) organizationFail('LAST_OWNER', 409);
}
/**
 * Insert an organization and its first `owner` membership. The caller owns
 * the transaction; a taken slug surfaces as the unique violation (23505).
 * Shared by `POST /orgs` and instance-plane provisioning (#1108) so the two
 * creation paths cannot drift.
 */
export async function createOrganizationWithOwner(
  db: Pick<Database, 'insert'>, input: { name: string; slug: string }, ownerUserId: string,
) {
  const [created] = await db.insert(organizations).values(input).returning();
  await db.insert(organizationMembers).values({ organizationId: created!.id, userId: ownerUserId, role: 'owner' });
  return created!;
}
/** Authorization DB only: all lookups carry the server-verified identity and org. */
export async function resolveOrganizationActorRole(db: OrganizationDb, orgId: string, actor: OrganizationActor): Promise<OrgRole | null> {
  if (actor.type === 'api_key') {
    const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.id, actor.apiKeyId),
      eq(apiKeys.organizationId, orgId), eq(apiKeys.scope, 'organization'))).limit(1).for('share');
    return key && !key.revokedAt && (!key.expiresAt || key.expiresAt > new Date()) && classifyTokenPrefix(key.prefix) === 'organization' ? 'admin' : null;
  }
  const [row] = await db.select({ role: organizationMembers.role }).from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId)).where(and(
      eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, actor.userId), eq(users.status, 'active'))).limit(1);
  return row?.role ?? null;
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) organizationFail('VALIDATION', 400);
  return parsed.data!;
}
/**
 * Count-dimension checks of an organization mutation (#1113), on `db` — the
 * caller's transaction, after the organization row lock, which already
 * serialises every mutation of the organization. Asked before anything is
 * written; a refusal rejects with `QuotaExceededError`. `existingMember`:
 * whether an invite only changes the role of an existing member (no seat).
 */
export async function checkOrganizationQuota(
  quota: QuotaGate, db: OrganizationDb, orgId: string, operation: OrganizationMutation, existingMember = false,
): Promise<void> {
  if (!quota.active) return;
  if (operation === 'create_site') {
    await quota.checkOn(db as Database, {
      dimension: ENTITLEMENT_DIMENSIONS.sites, siteId: null, organizationId: orgId, count: countSites,
    });
  }
  if (operation === 'invite_org_member' && !existingMember) {
    await quota.checkOn(db as Database, {
      dimension: ENTITLEMENT_DIMENSIONS.seats, siteId: null, organizationId: orgId, count: countSeats,
    });
  }
}
/** The invitee's existing account, if any: by id, or by email in the default pool. */
async function findInvitee(db: OrganizationDb, input: { userId?: string; email?: string }) {
  // #794: identity-aware lookup (case-insensitive; alias-aware under `root` mode).
  // Organization members are staff: default identity pool (#1202).
  const lookup = input.userId
    ? and(eq(users.id, input.userId), eq(users.poolId, DEFAULT_IDENTITY_POOL_ID))
    : (await emailLookup(db, input.email ?? '', DEFAULT_IDENTITY_POOL_ID)).where;
  const [user] = await db.select({ id: users.id }).from(users).where(lookup).limit(1);
  return { lookup, userId: user?.id };
}
/** Whether inviting `args` would add a member rather than change an existing member's role. */
export async function inviteAddsMember(db: OrganizationDb, orgId: string, args: Record<string, unknown>): Promise<boolean> {
  const parsed = OrgMemberUpsertSchema.safeParse(args);
  if (!parsed.success) return true;
  const { userId } = await findInvitee(db, parsed.data);
  if (!userId) return true;
  const [existing] = await db.select({ userId: organizationMembers.userId }).from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId))).limit(1);
  return !existing;
}
/** The caller owns the transaction: an approval and its mutation commit together. */
export async function executeOrganizationMutation(
  db: OrganizationDb, orgId: string, operation: OrganizationMutation,
  args: Record<string, unknown>, actor: OrganizationActor, quota: QuotaGate = NO_QUOTA,
): Promise<{ data: unknown; createdSiteId?: string }> {
  // Acquire both orgs deterministically before transfers. Other operations lock the source.
  const transfer = operation === 'transfer_site' ? parse(OrgSiteTransferSchema,
    { toOrganizationId: args.toOrganizationId }) : null;
  for (const id of [...new Set([orgId, ...(transfer ? [transfer.toOrganizationId] : [])])].sort()) await lockOrganization(db, id);
  const role = await resolveOrganizationActorRole(db, orgId, actor);
  if (!role || !canOrg(role, ORGANIZATION_MUTATION_ACTIONS[operation])) organizationFail('ORGANIZATION_FORBIDDEN', 403);
  if (operation === 'create_site') {
    const input = parse(OrgSiteCreateSchema, args);
    await checkOrganizationQuota(quota, db, orgId, operation);
    const result = await provisionSite(db, { id: input.id ?? input.slug, name: input.name,
      organizationId: orgId, creatorUserId: actor.type === 'user' ? actor.userId : undefined });
    return { data: result.site, createdSiteId: result.site.id };
  }
  if (operation === 'delete_site') {
    const { siteId } = parse(z.strictObject({ siteId: z.string().min(1) }), args);
    const deleted = await db.delete(sites).where(and(eq(sites.organizationId, orgId), eq(sites.id, siteId))).returning({ id: sites.id });
    if (!deleted.length) organizationFail('NOT_FOUND', 404);
    return { data: { success: true } };
  }
  if (operation === 'transfer_site') {
    const input = parse(z.strictObject({ siteId: z.string().min(1), toOrganizationId: z.string().min(1) }), args);
    if (actor.type !== 'user') organizationFail('ORGANIZATION_FORBIDDEN', 403);
    const memberships = await db.select().from(organizationMembers).where(and(
      eq(organizationMembers.userId, (actor as Extract<OrganizationActor, { type: 'user' }>).userId),
      inArray(organizationMembers.organizationId, [orgId, input.toOrganizationId]), eq(organizationMembers.role, 'owner')));
    if (new Set(memberships.map((m) => m.organizationId)).size !== new Set([orgId, input.toOrganizationId]).size) organizationFail('NOT_FOUND', 404);
    // Count dimension `sites` (#1113): the site joins the target organization,
    // asked under both organization locks taken above. Without it, sites made
    // in another organization could be moved past the target's limit.
    if (quota.active && input.toOrganizationId !== orgId) {
      await quota.checkOn(db as Database, {
        dimension: ENTITLEMENT_DIMENSIONS.sites, siteId: null, organizationId: input.toOrganizationId, count: countSites,
      });
    }
    const [moved] = await db.update(sites).set({ organizationId: input.toOrganizationId, updatedAt: new Date() })
      .where(and(eq(sites.id, input.siteId), eq(sites.organizationId, orgId))).returning();
    if (!moved) organizationFail('NOT_FOUND', 404);
    return { data: moved };
  }
  if (operation === 'invite_org_member') {
    const input = parse(OrgMemberUpsertSchema, args);
    const invitee = await findInvitee(db, input);
    const lookup = invitee.lookup;
    let userId = invitee.userId;
    let createdHere = false;
    // A seat is consumed only by a new member, and asked about before any row
    // (not even the invited account) is written.
    if (quota.active) {
      const member = userId
        ? (await db.select({ userId: organizationMembers.userId }).from(organizationMembers)
          .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId))).limit(1))[0]
        : undefined;
      await checkOrganizationQuota(quota, db, orgId, operation, member !== undefined);
    }
    if (!userId && input.email) {
      // #732: two concurrent invites of one new address both miss the lookup;
      // the unique email indexes pick one insert, and the loser re-reads the
      // winner's row instead of surfacing a 23505 as a 500.
      const [created] = await db.insert(users).values({ email: input.email, status: 'invited' })
        .onConflictDoNothing().returning({ id: users.id });
      createdHere = created !== undefined;
      userId = created?.id ?? (await db.select({ id: users.id }).from(users).where(lookup).limit(1))[0]?.id;
    }
    if (!userId) organizationFail('NOT_FOUND', 404);
    // #856: an email match only binds an account whose mailbox is proven.
    if (!input.userId && !createdHere && !(await isInviteBindable(db, userId!))) {
      organizationFail('INVITEE_EMAIL_UNVERIFIED', 409);
    }
    const [existing] = await db.select().from(organizationMembers).where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId!)));
    if (role !== 'owner' && (input.role === 'owner' || existing?.role === 'owner')) organizationFail('ORGANIZATION_FORBIDDEN', 403);
    if (existing?.role === 'owner' && input.role !== 'owner') await ensureAnotherOrganizationOwner(db, orgId, userId!);
    const [saved] = await db.insert(organizationMembers).values({ userId: userId!, organizationId: orgId, role: input.role })
      .onConflictDoUpdate({ target: [organizationMembers.userId, organizationMembers.organizationId], set: { role: input.role } }).returning();
    if (!existing) recordUsage({ kind: USAGE_KINDS.seatChange, quantity: 1, unit: 'count', siteId: null, organizationId: orgId });
    return { data: saved };
  }
  const input = parse(OrgKeyCreateSchema, args);
  if (input.expiresAt && new Date(input.expiresAt) <= new Date()) organizationFail('VALIDATION', 400);
  const token = await createPlaintextToken({ scope: 'organization' });
  const [key] = await db.insert(apiKeys).values({ ...input, expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    scope: 'organization', organizationId: orgId, siteId: null, createdBy: actor.type === 'user' ? actor.userId : null,
    prefix: token.prefix, tokenHash: token.tokenHash }).returning();
  return { data: { ...organizationKeyView(key!), token: token.token } };
}
