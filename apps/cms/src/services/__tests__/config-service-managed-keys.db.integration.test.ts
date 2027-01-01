import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { roles, settings, sites, userSites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { settingsRouter } from '../../routes/settings';
import { AISecureHarness } from '../ai-harness';
import { ConfigExportService } from '../config-export-service';
import { ConfigImportService } from '../config-import-service';
import { ConfigService } from '../config-service';
import { DeploymentEnvironmentStore, DEFAULT_ENVIRONMENTS } from '../deployment/environments';
import { EffectiveCapabilityService } from '../effective-capability-service';

/**
 * The agent settings writer refuses keys the feature catalog manages, while
 * every human path to the same keys keeps working
 * (`.kiro/specs/feature-lifecycle` Req 8). Real Postgres, real harness.
 */

const SITE = 'site_managed_keys_it';
const ADMIN = 'usr_managed_keys_admin';
const MANAGED = ['release.flags', 'contentOs', 'aiDecisions'];

describe.skipIf(!hasDbIntegrationUrl)('ConfigService — catalog-managed keys', () => {
  let db: Database;

  const stored = async (key: string) =>
    (await db.select({ value: settings.value }).from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, key))))[0]?.value;

  async function cleanup() {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, ADMIN));
  }

  beforeAll(async () => { db = await connectDbIntegration('config-service-managed-keys'); });
  afterAll(async () => { if (db) await cleanup(); });
  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({ id: SITE, name: 'Managed keys', organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')` });
    await db.insert(users).values({ id: ADMIN, email: 'managed-keys@example.test' });
    await db.insert(roles).values({ id: 'role_managed_keys', siteId: SITE, name: 'Administrator', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: 'role_managed_keys' });
    await db.insert(settings).values(MANAGED.map((key) => ({ siteId: SITE, key, value: { original: true } })));
  });

  it.each(MANAGED)('refuses to write or delete %s, without being told which keys are managed', async (key) => {
    const service = new ConfigService({ db, siteId: SITE });
    await expect(service.upsertSetting({ key, value: { agentReview: true } })).rejects.toMatchObject({ code: 'SETTING_MANAGED', status: 403 });
    await expect(service.deleteSetting(key)).rejects.toMatchObject({ code: 'SETTING_MANAGED' });
    expect(await stored(key)).toEqual({ original: true });
  });

  it('adds the caller’s managed keys to the built-in ones, never replaces them', async () => {
    const service = new ConfigService({ db, siteId: SITE, managedKeys: new Set(['greeter']) });
    await expect(service.upsertSetting({ key: 'greeter', value: {} })).rejects.toMatchObject({ code: 'SETTING_MANAGED' });
    await expect(service.upsertSetting({ key: 'contentOs', value: {} })).rejects.toMatchObject({ code: 'SETTING_MANAGED' });
  });

  it('still writes and deletes other keys, and lists managed ones', async () => {
    const service = new ConfigService({ db, siteId: SITE });
    await service.upsertSetting({ key: 'branding', value: { color: 'red' } });
    expect(await stored('branding')).toEqual({ color: 'red' });
    await service.deleteSetting('branding');
    expect(await stored('branding')).toBeUndefined();
    expect((await service.listSettings()).map((row) => row.key)).toEqual(expect.arrayContaining(MANAGED));
  });

  it('an approved upsertSetting cannot switch on agent review', async () => {
    const ref = { type: 'user' as const, siteId: SITE, userId: ADMIN };
    const grant = await new EffectiveCapabilityService({ db, siteId: SITE }).resolve(ref);
    if (!grant.allowed) throw new Error('fixture principal must resolve');
    const harness = new AISecureHarness({
      db, siteId: SITE, configService: new ConfigService({ db, siteId: SITE }), enableAgentHarnessAudit: true,
    } as unknown as ConstructorParameters<typeof AISecureHarness>[0]);
    const attempt = async (skill: string, args: Record<string, unknown>) => {
      const parked = await harness.execute(skill, args, grant.capabilities, 'managed key', {
        requestedByPrincipal: { kind: 'principal', ref } as never,
      });
      if (parked.status !== 'pending_approval') return parked;
      return harness.executeApproved(parked.approvalId!, ADMIN, grant.capabilities, { kind: 'human', userId: ADMIN });
    };

    const upsert = await attempt('upsertSetting', { key: 'contentOs', value: { agentReview: true } });
    expect(upsert).toMatchObject({ status: 'denied' });
    expect(upsert.message).toMatch(/managed by the feature catalog/);
    expect(await attempt('deleteSetting', { key: 'contentOs' })).toMatchObject({ status: 'denied' });
    expect(await stored('contentOs')).toEqual({ original: true });

    // Control: the same path does write a key the catalog does not manage.
    expect(await attempt('upsertSetting', { key: 'branding', value: { color: 'red' } })).toMatchObject({ status: 'executed' });
    expect(await stored('branding')).toEqual({ color: 'red' });
  });

  describe('paths that must keep working', () => {
    it('an admin saves contentOs and aiDecisions through POST /settings', async () => {
      const app = new Hono<AppEnv>();
      app.use('*', async (c, next) => {
        c.set('siteId', SITE);
        c.set('auth', { userId: ADMIN, roles: ['admin'], raw: { dev: true } } as never);
        c.set('db', db);
        c.set('runtime', {} as never);
        await next();
      });
      app.route('/settings', settingsRouter);
      for (const [key, value] of [['contentOs', { mcp: true, agentReview: true }], ['aiDecisions', { enabled: true }]] as const) {
        const res = await app.request('/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, value }) });
        expect(res.status).toBe(200);
        expect(await stored(key)).toEqual(value);
      }
    });

    it('config import applies contentOs', async () => {
      const manifest = await new ConfigExportService({ db, siteId: SITE }).export();
      manifest.settings = manifest.settings.map((s) => (s.key === 'contentOs' ? { ...s, value: { mcp: true } } : s));
      expect((await new ConfigImportService({ db, siteId: SITE }).apply(manifest, 'merge')).valid).toBe(true);
      expect(await stored('contentOs')).toEqual({ mcp: true });
    });

    it('the deployment environment store writes its own key', async () => {
      const environments = DEFAULT_ENVIRONMENTS.map((env) => ({ ...env, targetIds: [...env.targetIds] }));
      const store = new DeploymentEnvironmentStore({ db, siteId: SITE });
      await store.write(environments);
      expect(await store.read()).toEqual(environments);
      expect(await db.select({ key: settings.key }).from(settings).where(and(eq(settings.siteId, SITE), inArray(settings.key, MANAGED)))).toHaveLength(3);
    });
  });
});
