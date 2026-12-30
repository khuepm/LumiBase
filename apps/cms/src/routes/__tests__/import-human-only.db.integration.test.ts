import { settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { withoutLoosenings } from '../../modules/release-flags/human-only';
import { RELEASE_FLAGS, type ReleaseFlagDefinition } from '../../modules/release-flags/registry';
import { siteReleaseCacheKey } from '../../modules/release-flags/service';
import { adminRouter } from '../admin';
import { configRouter } from '../config';

/** Config import and backup restore apply everything except a flag only a person may switch on. */

const SITE = 'site_import_human_only';
const WARNING = 'SETTING_HUMAN_ONLY_FIELD';

describe.skipIf(!hasDbIntegrationUrl)('import and restore of flags only a person may switch on', () => {
  let db: Database, cache: MemoryCacheProvider;
  const person: AuthPrincipal = { type: 'user', userId: 'usr_import_person', roles: ['admin'], raw: { dev: true } };
  // Restore takes organization keys only.
  const apiKey: AuthPrincipal = { type: 'api_key', apiKeyId: 'k', apiKey: { scope: 'organization' } as never, roles: ['admin'], raw: { dev: true } };

  async function send(auth: AuthPrincipal, path: string, body: string) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', auth);
      c.set('runtime', { cache, runtime: 'docker' } as never);
      await next();
    });
    app.route('/config', configRouter);
    app.route('/admin', adminRouter);
    const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, {});
    const json = (await res.json()) as any;
    expect([res.status, json.errors]).toEqual([200, undefined]);
    return ((json.data.warnings ?? []) as { code: string; message: string }[]).map((w) => w.code);
  }
  const rows = (value: Record<string, unknown>) => Object.entries(value).map(([key, v]) => ({ key, value: v, scope: 'site' }));
  const WAYS = {
    'config import': (auth: AuthPrincipal, value: Record<string, unknown>) =>
      send(auth, '/config/import?dryRun=false&mode=merge', JSON.stringify({ version: 'lumibase.config@v1', collections: [], fields: [], relations: [], webhooks: [], settings: rows(value) })),
    'backup restore': (auth: AuthPrincipal, value: Record<string, unknown>) =>
      send(auth, '/admin/restore', rows(value).map((data) => JSON.stringify({ type: 'settings', data })).join('\n')),
  };
  const stored = async (key: string) => (await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, key))))[0]?.value;

  beforeAll(async () => {
    db = await connectDbIntegration('import-human-only');
    await db.insert(sites).values({ id: SITE, name: SITE, organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')` as never }).onConflictDoNothing();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE));
  });
  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    await db.delete(settings).where(eq(settings.siteId, SITE));
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { agentReview: false, vetoWindow: true } });
  });

  describe.each(Object.entries(WAYS))('%s', (_name, load) => {
    it('by an API key keeps those flags and applies the rest', async () => {
      const codes = await load(apiKey, {
        contentOs: { agentReview: true, vetoWindow: true, mcp: true },
        'release.flags': { 'feature-lifecycle.agent-writes': true, other: true },
      });
      expect(codes.length).toBeGreaterThan(0);
      expect(new Set(codes)).toEqual(new Set([WARNING]));
      expect(await stored('contentOs')).toEqual({ agentReview: false, vetoWindow: true, mcp: true });
      expect(await stored('release.flags')).toEqual({ other: true });
    });

    it('by an API key keeps the approval deadline', async () => {
      expect(await load(apiKey, { agentApprovals: { ttlHours: null }, theme: { a: 1 } })).toEqual([WARNING]);
      expect(await stored('agentApprovals')).toBeUndefined();
      expect(await stored('theme')).toEqual({ a: 1 });
      expect(await load(person, { agentApprovals: { ttlHours: 24 } })).toEqual([]);
      expect(await load(apiKey, { agentApprovals: { ttlHours: null } })).toEqual([WARNING]);
      expect(await stored('agentApprovals')).toEqual({ ttlHours: 24 });
    });

    it('by a person of an external issuer keeps the approval deadline and applies the rest', async () => {
      const external: AuthPrincipal = { ...person, externalIssuer: 'https://idp.example' } as AuthPrincipal;
      await db.insert(settings).values({ siteId: SITE, key: 'agentApprovals', value: { ttlHours: 24 } });
      const codes = await load(external, { agentApprovals: { ttlHours: null }, contentOs: { agentReview: true }, theme: { a: 1 } });
      expect(codes).toEqual([WARNING]);
      expect(await stored('agentApprovals')).toEqual({ ttlHours: 24 });
      // These two only ask for a person, as before.
      expect(await stored('contentOs')).toEqual({ agentReview: true });
      expect(await stored('theme')).toEqual({ a: 1 });
    });

    it('by somebody impersonating a person keeps the approval deadline', async () => {
      const impersonated: AuthPrincipal = { ...person, raw: { ...person.raw, act: { sub: 'usr_operator' } } } as AuthPrincipal;
      expect(await load(impersonated, { agentApprovals: { ttlHours: null } })).toEqual([WARNING]);
      expect(await stored('agentApprovals')).toBeUndefined();
    });

    it('by an API key may switch them off', async () => {
      expect(await load(apiKey, { contentOs: { agentReview: false, vetoWindow: false } })).toEqual([]);
      expect(await stored('contentOs')).toEqual({ agentReview: false, vetoWindow: false });
    });

    it('by a person switches them on, and the site sees it at once', async () => {
      await cache.set(siteReleaseCacheKey(SITE), '{}');
      expect(await load(person, { contentOs: { agentReview: true } })).toEqual([]);
      expect(await stored('contentOs')).toEqual({ agentReview: true });
      expect(await cache.get(siteReleaseCacheKey(SITE))).toBeNull();
    });
  });

  it('a full replace by an API key does not delete the approval deadline', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'agentApprovals', value: { ttlHours: 24 } });
    const body = JSON.stringify({ version: 'lumibase.config@v1', collections: [], fields: [], relations: [], webhooks: [], settings: [] });
    expect(await send(apiKey, '/config/import?mode=replace-all&allowDestructive=true', body)).toEqual([]);
    expect(await stored('agentApprovals')).toEqual({ ttlHours: 24 });
    expect(await stored('contentOs')).toBeUndefined();
  });

  it('a dry run warns about what would be kept', async () => {
    const body = JSON.stringify({ version: 'lumibase.config@v1', collections: [], fields: [], relations: [], webhooks: [], settings: rows({ contentOs: { agentReview: true } }) });
    expect(await send(apiKey, '/config/import?dryRun=true&mode=merge', body)).toEqual([WARNING]);
    expect(await stored('contentOs')).toEqual({ agentReview: false, vetoWindow: true });
  });
});

describe('withoutLoosenings', () => {
  it('does not bring to life a stored `true` that its malformed object kept off', () => {
    const base = [...RELEASE_FLAGS.values()].find((def) => def.siteSetting?.key === 'aiDecisions')!;
    const def: ReleaseFlagDefinition = { ...base, humanOnly: true };
    const { field } = def.siteSetting!;
    const malformed = { [field]: true, [field === 'enabled' ? 'rollout' : 'enabled']: 'not valid' };
    const result = withoutLoosenings('aiDecisions', malformed, { [field]: true }, new Map([[def.key, def]]));
    if (result.kept.length > 0) expect(result.value).toEqual({ [field]: false });
    else throw new Error('the stored object was not malformed');
  });
});
