import { auditLog, featureChanges, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { FeatureChangeService } from '../../modules/feature-catalog/change-service';
import { settingsRouter } from '../settings';

/** `POST`/`DELETE /settings` on keys the feature catalog manages: gates only a person may loosen, and the history. */

const SITE = 'site_settings_features';

describe.skipIf(!hasDbIntegrationUrl)('/settings on feature keys', () => {
  let db: Database, userId = '';
  const person = (): AuthPrincipal => ({ type: 'user', userId, roles: ['admin'], raw: { dev: true } });
  const apiKey = (): AuthPrincipal => ({ type: 'api_key', apiKeyId: 'k', roles: ['admin'], raw: { dev: true } });

  async function call(auth: AuthPrincipal, method: string, path: string, body?: unknown) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', auth);
      c.set('runtime', { cache: new MemoryCacheProvider(), runtime: 'docker' } as never);
      await next();
    });
    app.route('/settings', settingsRouter);
    const res = await app.request(`/settings${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, {});
    const json = (await res.json()) as { errors?: { code: string }[] };
    return [res.status, json.errors?.[0]?.code];
  }
  const post = (auth: AuthPrincipal, key: string, value: unknown) => call(auth, 'POST', '', { key, value });
  const store = (key: string, value: Record<string, unknown>) => db.insert(settings).values({ siteId: SITE, key, value });
  const stored = async (key: string) => (await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, key))))[0]?.value;
  const history = async () =>
    (await db.select().from(featureChanges).where(eq(featureChanges.siteId, SITE)).orderBy(asc(featureChanges.id))).map((r) => [r.featureKey, r.source, r.targets]);

  beforeAll(async () => {
    db = await connectDbIntegration('settings-feature-keys');
    await db.insert(sites).values({ id: SITE, name: SITE, organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')` as never }).onConflictDoNothing();
    userId = (await db.insert(users).values({ email: 'settings-features@example.test', status: 'active' }).returning({ id: users.id }))[0]!.id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, userId));
  });
  beforeEach(async () => {
    await db.delete(settings).where(eq(settings.siteId, SITE));
    await db.delete(featureChanges).where(eq(featureChanges.siteId, SITE));
  });

  it('a person changes them as before, and each feature gets a history row', async () => {
    expect(await post(person(), 'contentOs', { agentReview: true, agentReviewMinConfidence: 0.7, mcp: true, note: 'kept' })).toEqual([200, undefined]);
    expect(await stored('contentOs')).toEqual({ agentReview: true, agentReviewMinConfidence: 0.7, mcp: true, note: 'kept' });
    const rows = await history();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      ['content-os-mcp', 'settings_api', [{ type: 'flag', key: 'content-os.mcp', before: null, after: true }]],
      ['content-os-agent-review', 'settings_api', [
        { type: 'flag', key: 'content-os.agent-review', before: null, after: true },
        { type: 'config', id: 'minConfidence', settingsKey: 'contentOs', field: 'agentReviewMinConfidence', after: 0.7 },
      ]],
    ]));
    // The same object again changes nothing.
    expect(await post(person(), 'contentOs', { agentReview: true, agentReviewMinConfidence: 0.7, mcp: true })).toEqual([200, undefined]);
    expect(await history()).toHaveLength(2);

    expect(await call(person(), 'DELETE', '/contentOs')).toEqual([200, undefined]);
    expect(await stored('contentOs')).toBeUndefined();
    expect((await history()).slice(2).map(([key]) => key).sort()).toEqual(['content-os-agent-review', 'content-os-mcp']);
    expect(await call(person(), 'DELETE', '/contentOs')).toEqual([404, 'NOT_FOUND']);
    expect(await history()).toHaveLength(4);
  });

  it('an API key cannot switch on a gate only a person may loosen', async () => {
    await store('contentOs', { mcp: true });
    expect(await post(apiKey(), 'contentOs', { mcp: true, agentReview: true })).toEqual([403, 'HUMAN_REQUIRED']);
    expect(await stored('contentOs')).toEqual({ mcp: true });
    expect(await post(apiKey(), 'release.flags', { 'feature-lifecycle.agent-writes': true })).toEqual([403, 'HUMAN_REQUIRED']);
    expect(await stored('release.flags')).toBeUndefined();
    expect(await history()).toEqual([]);
  });

  it('but may write the rest of the object, and switch a gate off', async () => {
    await store('contentOs', { agentReview: true });
    expect(await post(apiKey(), 'contentOs', { agentReview: true, mcp: true })).toEqual([200, undefined]);
    expect(await post(apiKey(), 'contentOs', { mcp: true })).toEqual([200, undefined]);
    expect(await stored('contentOs')).toEqual({ mcp: true });
    expect((await history()).map(([key]) => key)).toEqual(['content-os-mcp', 'content-os-agent-review']);
  });

  it('the approval deadline is written only by an administrator signed in to LumiBase', async () => {
    const external = { ...person(), externalIssuer: 'https://idp.example.test' } as AuthPrincipal;
    for (const auth of [apiKey(), external]) {
      expect(await post(auth, 'agentApprovals', { ttlHours: null })).toEqual([403, 'HUMAN_REQUIRED']);
      expect(await call(auth, 'DELETE', '/agentApprovals')).toEqual([403, 'HUMAN_REQUIRED']);
    }
    expect(await stored('agentApprovals')).toBeUndefined();
    expect(await post(person(), 'agentApprovals', { ttlHours: 24 })).toEqual([200, undefined]);
    expect(await call(person(), 'DELETE', '/agentApprovals')).toEqual([200, undefined]);
  });

  it('the audit row of a change tells a session from an external issuer', async () => {
    const external = { ...person(), externalIssuer: 'https://idp.example.test' } as AuthPrincipal;
    const rows = async () => (await db.select().from(auditLog).where(and(eq(auditLog.siteId, SITE), eq(auditLog.event, 'feature.change_applied'))).orderBy(asc(auditLog.timestamp))).map((r) => r.metadata);
    await db.delete(auditLog).where(eq(auditLog.siteId, SITE));
    expect(await post(external, 'contentOs', { agentReview: true })).toEqual([200, undefined]);
    expect(await rows()).toEqual([expect.objectContaining({ featureKey: 'content-os-agent-review', source: 'settings_api', externalIssuer: true })]);
    await post(person(), 'contentOs', {});
    expect((await rows())[1]).not.toHaveProperty('externalIssuer');
  });

  it('leaves every other key alone', async () => {
    const guarded = vi.spyOn(FeatureChangeService.prototype, 'writeSettingsObject');
    expect(await post(apiKey(), 'theme', { a: 1 })).toEqual([200, undefined]);
    expect(await call(apiKey(), 'DELETE', '/theme')).toEqual([200, undefined]);
    expect(guarded).not.toHaveBeenCalled();
    guarded.mockRestore();
    expect(await history()).toEqual([]);
  });
});
