import { Hono } from 'hono';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cdcChangeEvents, settings, sites, type Database } from '@lumibase/database';
import { EventEnvelopeSchema } from '@lumibase/contracts';
import type { AppEnv } from '../../env';
import { settingsRouter } from '../settings';
import { ConfigService } from '../../services/config-service';
import { buildEnvelope } from '../../modules/cdc/change-feed/dispatcher';
import {
  publishSettingEvent,
  SETTINGS_EVENT_COLLECTION,
} from '../../modules/cdc/change-feed/settings-events';
import { DrizzleCdcEventStore, FeedReader } from '../../modules/cdc/change-feed/feed-reader';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * Settings writes reach the Change Feed as `settings.*` events (#355), and the
 * stored outbox row never holds a secret. Runs the real settings router and
 * the real outbox against Postgres. Skips without DATABASE_URL (runs in CI).
 */

const SITE = 'site_settings_feed_it';
const OTHER = 'site_settings_feed_other';
const SECRET = 'hmac-super-secret-value';

describe.skipIf(!hasDbIntegrationUrl)('settings.* Change Feed events', () => {
  let db: Database;
  const pending: Promise<unknown>[] = [];

  function app() {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('siteId', SITE);
      // Dev-admin shortcut of requireSiteAdmin.
      c.set('auth', { userId: 'u_admin', roles: ['admin'], raw: { dev: true } } as never);
      c.set('db', db);
      c.set('runtime', {} as never);
      await next();
    });
    hono.route('/settings', settingsRouter);
    // Collects the detached publish so the test can wait for it.
    const executionCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined };
    return {
      request: (path: string, init?: RequestInit) => hono.request(path, init, {}, executionCtx as never),
    };
  }

  const post = (body: unknown) =>
    app().request('/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  async function settle() {
    await Promise.all(pending.splice(0));
  }

  async function events(siteId = SITE) {
    return db
      .select()
      .from(cdcChangeEvents)
      .where(eq(cdcChangeEvents.siteId, siteId))
      .orderBy(asc(cdcChangeEvents.occurredAt), asc(cdcChangeEvents.id));
  }

  async function enableFeed(siteId = SITE) {
    await db.insert(settings).values({ siteId, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site' });
  }

  beforeAll(async () => {
    db = await connectDbIntegration('settings-feed-events');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(sites).where(eq(sites.id, OTHER)).catch(() => undefined);
  });

  beforeEach(async () => {
    pending.length = 0;
    for (const id of [SITE, OTHER]) {
      await db.delete(sites).where(eq(sites.id, id));
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
    }
  });

  it('writes nothing while the feed is off for the site', async () => {
    expect((await post({ key: 'theme', value: { mode: 'dark' } })).status).toBe(200);
    await settle();
    expect(await events()).toEqual([]);
  });

  it('emits settings.create, then settings.update, then settings.delete for one key', async () => {
    await enableFeed();
    expect((await post({ key: 'theme', value: { mode: 'dark' } })).status).toBe(200);
    await settle();
    expect((await post({ key: 'theme', value: { mode: 'light', accent: 'teal' } })).status).toBe(200);
    await settle();
    expect((await app().request('/settings/theme', { method: 'DELETE' })).status).toBe(200);
    await settle();

    const rows = await events();
    expect(rows.map((r) => [r.resource, r.collection, r.itemId, r.operation])).toEqual([
      ['setting', SETTINGS_EVENT_COLLECTION, 'theme', 'create'],
      ['setting', SETTINGS_EVENT_COLLECTION, 'theme', 'update'],
      ['setting', SETTINGS_EVENT_COLLECTION, 'theme', 'delete'],
    ]);
    expect(rows[0]!.payload).toEqual({ key: 'theme', scope: 'site', value: { mode: 'dark' } });
    expect(rows[1]!.payload).toEqual({ key: 'theme', scope: 'site', value: { mode: 'light', accent: 'teal' } });
    expect(rows[1]!.changedFields).toEqual(['mode', 'accent']);
    expect(rows[2]!.payload).toBeNull();
    expect(rows[0]!.actorType).toBe('user');
    expect(rows[0]!.actorId).toBe('u_admin');
    expect(rows[0]!.source).toBe('api');

    const envelopes = rows.map((r) => buildEnvelope(r as never, 'snapshot'));
    expect(envelopes.map((e) => e.type)).toEqual(['settings.create', 'settings.update', 'settings.delete']);
    for (const envelope of envelopes) expect(() => EventEnvelopeSchema.parse(envelope)).not.toThrow();
  });

  it('never stores a secret: the setting keeps it, the outbox row does not', async () => {
    await enableFeed();
    const value = {
      enabled: true,
      secret: SECRET,
      nested: { apiKey: `${SECRET}-2`, label: 'ok' },
      upstream: `https://svc:${SECRET}@example.test/hook`,
    };
    expect((await post({ key: 'media.signedTransform', value })).status).toBe(200);
    await settle();

    const [stored] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(eq(settings.siteId, SITE), eq(settings.key, 'media.signedTransform')));
    expect((stored!.value as Record<string, unknown>)['secret']).toBe(SECRET);

    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain(SECRET);
    expect(rows[0]!.payload).toEqual({
      key: 'media.signedTransform',
      scope: 'site',
      value: { enabled: true, secret: '[redacted]', nested: { apiKey: '[redacted]', label: 'ok' }, upstream: '[redacted]' },
    });
  });

  it('is readable through the feed reader: by default and by naming the settings collection', async () => {
    await enableFeed();
    await post({ key: 'theme', value: { mode: 'dark' } });
    await settle();
    const reader = new FeedReader({
      store: new DrizzleCdcEventStore(db),
      siteId: SITE,
      retentionDays: 7,
      // Past the 2 s safety lag.
      now: () => new Date(Date.now() + 10_000),
    });
    expect((await reader.read(null, {}, 10)).events.map((e) => e.itemId)).toEqual(['theme']);
    expect((await reader.read(null, { collections: [SETTINGS_EVENT_COLLECTION] }, 10)).events).toHaveLength(1);
    expect((await reader.read(null, { collections: ['settings'] }, 10)).events).toEqual([]);
  });

  it('records writes made in a row in the order they were made (#1317)', async () => {
    await enableFeed();
    // No settle() between the writes: the response itself must wait for the event.
    for (let i = 0; i < 15; i += 1) expect((await post({ key: 'theme', value: { i } })).status).toBe(200);
    expect((await app().request('/settings/theme', { method: 'DELETE' })).status).toBe(200);

    const rows = await events();
    expect(rows.map((r) => (r.payload as { value: { i: number } } | null)?.value.i ?? r.operation)).toEqual([
      ...Array.from({ length: 15 }, (_, i) => i),
      'delete',
    ]);
  });

  it('stays inside the site: another site sees no event', async () => {
    await enableFeed();
    await enableFeed(OTHER);
    await post({ key: 'theme', value: { mode: 'dark' } });
    await settle();
    expect(await events(OTHER)).toEqual([]);
    expect(await events()).toHaveLength(1);
  });

  it('ConfigService (agent skills) reports create, update and delete through onSettingChange', async () => {
    await enableFeed();
    const config = new ConfigService({
      db,
      siteId: SITE,
      onSettingChange: (change) => publishSettingEvent({ db, siteId: SITE, actor: { type: 'agent', id: 'run_1' } }, change),
    });
    // The service awaits the hook, so consecutive writes keep their order (#1317).
    await config.upsertSetting({ key: 'banner', value: { text: 'hi', token: SECRET } });
    await config.upsertSetting({ key: 'banner', value: { text: 'bye' } });
    await config.deleteSetting('banner');
    await config.deleteSetting('banner'); // already gone: no event

    const rows = await events();
    expect(rows.map((r) => r.operation)).toEqual(['create', 'update', 'delete']);
    expect(rows.every((r) => r.actorType === 'agent' && r.source === 'agent')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });
});
