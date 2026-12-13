import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { organizationMembers, organizations, roles, userRoles, userSites, users, type Database } from '@lumibase/database';

import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { setupRouter, __resetSetupRateLimitForTests } from '../routes';
import { organizationRoleForSite } from '../../../services/organization-access';
import {
  ensureAnotherOrganizationOwner,
  executeOrganizationMutation,
  resolveOrganizationActorRole,
} from '../../../services/organization-operations';
import { DEFAULT_SITE_ID } from '../site-constants';

/**
 * #1042 — an Owner invited during setup becomes an owner of the organization
 * setup creates, with the bootstrap admin's site bindings, and that access
 * takes effect only once the account is active.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

function buildApp(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('requestId', 'req_setup_owner_invite');
    await next();
  });
  app.route('/api/v1/setup', setupRouter);
  return app;
}

async function runSetup(db: Database, invites: Array<{ email: string; role: string }>): Promise<Response> {
  return buildApp(db).request(
    '/api/v1/setup/complete',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.8' },
      body: JSON.stringify({
        account: { email: 'admin@example.com', password: 'CorrectHorseBatteryStaple!42', firstName: 'Ada', lastName: 'Admin' },
        adminPath: '/lumi-owner-k3p',
        invites,
      }),
    },
    { LUMIBASE_ADMIN_REQUIRE_MFA: 'false' } as unknown as AppEnv['Bindings'],
  );
}

async function userIdFor(db: Database, email: string): Promise<string> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (!row) throw new Error(`no user ${email}`);
  return row.id;
}

describe.skipIf(!hasDbIntegrationUrl)('setup — Owner invites (Postgres)', () => {
  let db: Database;

  // Leave lumibase_organizations alone: migration 0024 seeds the `default` org
  // once, setup reuses it, and later suites in this shared database need it.
  // Memberships still go, through the cascade from lumibase_users.
  const reset = async (): Promise<void> => {
    await db.execute(
      sql`TRUNCATE TABLE lumibase_admin_backup_codes, lumibase_audit_log, lumibase_system_state, lumibase_users, lumibase_sites RESTART IDENTITY CASCADE`,
    );
  };

  beforeAll(async () => {
    db = await connectDbIntegration('setup-owner-invite');
  });
  afterAll(async () => {
    if (db) await reset().catch(() => undefined);
  });
  beforeEach(async () => {
    __resetSetupRateLimitForTests();
    await reset();
  });

  it('grants an invited Owner the bootstrap admin access once the account is active', async () => {
    const res = await runSetup(db, [
      { email: 'co-owner@example.com', role: 'owner' },
      { email: 'site-admin@example.com', role: 'admin' },
    ]);
    expect(res.status).toBe(201);

    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, 'default'));
    const bootstrapId = await userIdFor(db, 'admin@example.com');
    const ownerId = await userIdFor(db, 'co-owner@example.com');
    const adminId = await userIdFor(db, 'site-admin@example.com');

    const [invitee] = await db.select({ status: users.status, isBootstrap: users.isBootstrap }).from(users)
      .where(eq(users.id, ownerId));
    expect(invitee).toEqual({ status: 'invited', isBootstrap: false });

    const owners = await db.select({ userId: organizationMembers.userId }).from(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, org!.id), eq(organizationMembers.role, 'owner')));
    expect(owners.map((o) => o.userId).sort()).toEqual([bootstrapId, ownerId].sort());

    const [administrator] = await db.select({ id: roles.id }).from(roles)
      .where(and(eq(roles.siteId, DEFAULT_SITE_ID), eq(roles.systemKey, 'administrator')));
    const siteRole = async (userId: string) =>
      (await db.select({ roleId: userSites.roleId }).from(userSites).where(eq(userSites.userId, userId)))[0]?.roleId;
    const extraRole = async (userId: string) =>
      (await db.select({ roleId: userRoles.roleId }).from(userRoles).where(eq(userRoles.userId, userId)))[0]?.roleId;
    expect(await siteRole(ownerId)).toBe(administrator!.id);
    expect(await extraRole(ownerId)).toBe(administrator!.id);
    expect(await siteRole(adminId)).toBe(administrator!.id);
    expect(await extraRole(adminId)).toBeUndefined();

    // Pending: the membership row exists but acts for nothing.
    expect(await resolveOrganizationActorRole(db, org!.id, { type: 'user', userId: ownerId })).toBeNull();

    await db.update(users).set({ status: 'active' }).where(eq(users.id, ownerId));
    expect(await resolveOrganizationActorRole(db, org!.id, { type: 'user', userId: ownerId })).toBe('owner');
    expect(await organizationRoleForSite(db, ownerId, DEFAULT_SITE_ID)).toBe('owner');
    // An Admin invite stays a site role: no organization membership.
    expect(await organizationRoleForSite(db, adminId, DEFAULT_SITE_ID)).toBeNull();
  });

  it('keeps the LAST_OWNER guard: owners can be demoted only while another owner remains', async () => {
    expect((await runSetup(db, [{ email: 'co-owner@example.com', role: 'owner' }])).status).toBe(201);
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, 'default'));
    const bootstrapId = await userIdFor(db, 'admin@example.com');
    const ownerId = await userIdFor(db, 'co-owner@example.com');
    await db.update(users).set({ status: 'active' }).where(eq(users.id, ownerId));

    await expect(ensureAnotherOrganizationOwner(db, org!.id, bootstrapId)).resolves.toBeUndefined();

    // The invited Owner demotes the bootstrap admin; now the invitee is the last owner.
    await db.transaction(async (tx) => {
      await executeOrganizationMutation(tx, org!.id, 'invite_org_member',
        { userId: bootstrapId, role: 'admin' }, { type: 'user', userId: ownerId });
    });
    await expect(ensureAnotherOrganizationOwner(db, org!.id, ownerId)).rejects.toMatchObject({ code: 'LAST_OWNER' });
    await expect(db.transaction(async (tx) => {
      await executeOrganizationMutation(tx, org!.id, 'invite_org_member',
        { userId: ownerId, role: 'admin' }, { type: 'user', userId: ownerId });
    })).rejects.toMatchObject({ code: 'LAST_OWNER' });
  });
});
