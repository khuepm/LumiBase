import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { cdcChangeEvents, flows, formConsentVersions, formDefinitions, formSubmissions, settings, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { adminSarRouter } from '../../../routes/admin-sar';
import type { EmailService } from '../../../services/email/email-service';
import { ErasureService } from '../../../services/erasure-service';
import { runRewrap } from '../../../services/rewrap-worker';
import { sweepRetention } from '../../../services/scheduler-worker';
import { rememberReleaseEnv } from '../../release-flags/gate';
import { siteReleaseCacheKey } from '../../release-flags/service';
import { formsRoutingEnabled } from '../flag';
import { sweepFormRouting, type RoutingDeps } from '../routing';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { A, ADMIN, B, cleanForms, CONTACT, publicApp, RELEASED, seedForms, setFormsFlag, staffApp, testKeys } from './forms-harness';

/** Switching forms off stops what it sends, never what a person is owed (E07 R3, R4). */

const K1 = ['k1', Buffer.alloc(32, 7).toString('base64')] as [string, string];
const K2 = ['k2', Buffer.alloc(32, 9).toString('base64')] as [string, string];

describe.skipIf(!hasDbIntegrationUrl)('forms switched off — DB integration', () => {
  let db: Database;
  const keys = testKeys();
  beforeAll(async () => {
    db = await connectDbIntegration('forms-flag-data-rights');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    rememberReleaseEnv(null);
    if (db) await cleanForms(db);
  });

  const make = async (over: Record<string, unknown> = {}, siteId = A) => {
    const res = await staffApp(db, { siteId, keys })('POST', '/', { ...CONTACT, ...over });
    expect(res.status, res.text).toBe(201);
    return res.json.data as { id: string };
  };
  const send = async (email: string, siteId = A) => {
    const res = await publicApp(db, { siteId, keys })('POST', '/contact/submissions', { data: { name: 'Ada', email }, consent: { version: 1, accepted: true } });
    expect(res.status, res.text).toBe(201);
    return res.json.data.id as string;
  };
  const consent = { consent: { text: 'I agree', required: false } };
  const ids = async (siteId = A) => (await db.select({ id: formSubmissions.id }).from(formSubmissions).where(eq(formSubmissions.siteId, siteId))).map((r) => r.id).sort();

  const OFF: Array<[string, Record<string, string>, boolean]> = [
    ['not released', { LUMIBASE_RELEASE_FLAGS: '' }, true],
    ['switched off by the site', RELEASED, false],
  ];

  describe.each(OFF)('%s', (_name, env, choice) => {
    const switchOff = async () => {
      await setFormsFlag(db, A, choice);
      rememberReleaseEnv(env);
      expect(await formsRoutingEnabled({ db }, A)).toBe(false);
    };

    it('🔒 submissions are still deleted when their time is up, routed or not', async () => {
      await make({ settings: { retentionDays: 7 }, ...consent });
      const old = await send('old@example.com');
      const fresh = await send('fresh@example.com');
      await db.update(formSubmissions).set({ createdAt: new Date(Date.now() - 8 * 86_400_000), dispatchedAt: null }).where(eq(formSubmissions.id, old));
      await switchOff();
      expect(await sweepRetention({ db, scope: { include: [A] } })).toBe(1);
      expect(await ids()).toEqual([fresh]);
    });

    it('🔒 a person can still be erased', async () => {
      await make(consent);
      await send('ada@example.com');
      const other = await send('bob@example.com');
      await switchOff();
      const svc = new ErasureService({ db, siteId: A, userId: ADMIN, keys });
      const request = (await svc.create({ collection: 'forms:submissions', filter: { email: 'ada@example.com' } }))!;
      await svc.confirm(request.id);
      expect(await svc.execute(request.id)).toMatchObject({ status: 'completed', recordCount: 1 });
      expect(await ids()).toEqual([other]);
    });

    it('🔒 a person still gets what the site holds on them', async () => {
      await make(consent);
      const id = await send('ada@example.com');
      await send('bob@example.com');
      await switchOff();
      const app = new Hono<AppEnv>();
      app.use('*', async (c, next) => {
        c.set('siteId', A);
        c.set('db', db);
        c.set('runtime', { keys } as unknown as AppEnv['Variables']['runtime']);
        c.set('auth', { type: 'user', userId: ADMIN, email: 'admin@forms.test', roles: ['admin'], raw: {} } as unknown as AppEnv['Variables']['auth']);
        await next();
      });
      app.route('/sar', adminSarRouter);
      const res = await app.request('/sar/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { collection: 'forms:submissions', filter: { email: 'ada@example.com' } } }) }, env);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { records: unknown[] } }).data.records).toMatchObject([{ id, data: { email: 'ada@example.com' } }]);
    });

    it('🔒 submissions still move to a new key', async () => {
      await make(consent);
      await send('ada@example.com');
      await switchOff();
      expect(await runRewrap({ db, siteId: A, keyProvider: testKeys('k2', [K1, K2]) })).toMatchObject({ rewrapped: 1, done: true });
    });
  });

  it('keeps every form, consent text and answer for when it is switched on again', async () => {
    const form = await make(consent);
    const id = await send('ada@example.com');
    const snapshot = async () => [
      await db.select().from(formDefinitions).where(eq(formDefinitions.siteId, A)),
      await db.select().from(formConsentVersions).where(eq(formConsentVersions.siteId, A)),
      (await db.select().from(formSubmissions).where(eq(formSubmissions.siteId, A))).map(({ id: i, data, subjectHashes }) => ({ i, data, subjectHashes })),
    ];
    const before = await snapshot();
    const site = staffApp(db, { keys, storedFlag: true });
    await setFormsFlag(db, A, false);
    expect((await site('GET', `/${form.id}`)).status).toBe(404);
    await sweepRetention({ db, scope: { include: [A] } });
    expect(await snapshot()).toEqual(before);
    await setFormsFlag(db, A, true);
    const open = staffApp(db, { keys, storedFlag: true });
    expect((await open('GET', `/${form.id}/submissions?reveal=true`)).json.data).toMatchObject([{ id, data: { email: 'ada@example.com' }, consent: { accepted: true, version: 1 } }]);
  });

  describe('routing', () => {
    const OFF_SITES = [1, 2, 3, 4, 5].map((n) => `site_forms_off_${n}`);
    const PER_SITE = 120;
    const clean = () => db.delete(sites).where(inArray(sites.id, OFF_SITES));
    afterAll(async () => {
      if (db) await clean();
    });

    /** `n` submissions waiting to be routed, older than every other row. */
    const waiting = async (siteId: string, formId: string, n: number, minutesAgo: number) => {
      await db.insert(formSubmissions).values(
        Array.from({ length: n }, (_, i) => ({ id: `${siteId}_${i}`, siteId, formId, data: { name: 'Ada' }, notifyStatus: 'pending', routeAfter: new Date(Date.now() - minutesAgo * 60_000 + i) })),
      );
    };
    const untouched = (siteIds: string[]) =>
      db
        .select({ id: formSubmissions.id, routeAfter: formSubmissions.routeAfter, dispatchedAt: formSubmissions.dispatchedAt, notifyStatus: formSubmissions.notifyStatus, notifyAttempts: formSubmissions.notifyAttempts })
        .from(formSubmissions)
        .where(inArray(formSubmissions.siteId, siteIds))
        .orderBy(formSubmissions.id);

    it('🔒 sends nothing for a site that is off, and does not let it hold up the others', async () => {
      await clean();
      const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
      const notify = { settings: { notifyEmails: ['ops@example.com'] } };
      for (const siteId of OFF_SITES) {
        await db.insert(sites).values({ id: siteId, name: siteId, organizationId: org });
        const [form] = await db
          .insert(formDefinitions)
          .values({ id: `${siteId}_form`, siteId, key: 'contact', name: 'Contact', status: 'active', fields: [], settings: { notifyEmails: ['off@example.com'] } } as unknown as typeof formDefinitions.$inferInsert)
          .returning({ id: formDefinitions.id });
        await db.insert(settings).values({ siteId, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site' });
        // The address these forms write to is on the site's allow-list, as an admin would put it there.
        await db.insert(settings).values({ siteId, key: 'flowsMail', value: { allowedRecipients: ['off@example.com'] }, scope: 'site' });
        await db.insert(flows).values({ siteId, name: 'all', triggerType: 'event', status: 'active', triggerOptions: { formSubmission: '*' }, graph: { nodes: [], edges: [] } } as typeof flows.$inferInsert);
        await waiting(siteId, form!.id, PER_SITE, 60);
      }
      const form = await make(notify, B);
      await setFormsFlag(db, B, true);
      await waiting(B, form.id, 5, 1);
      rememberReleaseEnv(RELEASED);

      const mails: string[] = [];
      const enqueue = vi.fn(async (..._args: unknown[]) => undefined);
      const deps: RoutingDeps = {
        db,
        emailService: { send: async (m: { to: string[] }) => (mails.push(...m.to), { ok: true }) } as unknown as EmailService,
        queue: { enqueue, process: () => undefined } as never,
        cache: new MemoryCacheProvider(),
        scope: { include: [B, ...OFF_SITES] },
      };
      const before = await untouched(OFF_SITES);
      expect(before).toHaveLength(OFF_SITES.length * PER_SITE);

      expect(await sweepFormRouting(deps)).toBe(5);
      expect(mails).toEqual(Array(5).fill('ops@example.com'));
      expect((await untouched([B])).every((r) => r.dispatchedAt !== null && r.notifyStatus === 'sent')).toBe(true);
      expect(await untouched(OFF_SITES)).toEqual(before);
      expect(enqueue).not.toHaveBeenCalled();
      expect(await db.select().from(cdcChangeEvents).where(inArray(cdcChangeEvents.siteId, OFF_SITES))).toEqual([]);

      // On again: the next pass picks its rows up, and only its rows.
      await setFormsFlag(db, OFF_SITES[2]!, true);
      // The route that stores the choice drops this entry; the test writes the row itself.
      await deps.cache!.delete(siteReleaseCacheKey(OFF_SITES[2]!));
      expect(await sweepFormRouting(deps, { limit: 10 })).toBe(10);
      expect(mails.slice(5)).toEqual(Array(10).fill('off@example.com'));
      expect(await untouched(OFF_SITES.filter((_, i) => i !== 2))).toEqual(before.filter((r) => !r.id.startsWith(`${OFF_SITES[2]}_`)));
    }, 60_000);

    it('counts a flag that cannot be read as off', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      rememberReleaseEnv(RELEASED);
      expect(await formsRoutingEnabled({ db }, A)).toBe(true);
      const failing = new Proxy(db, {
        get: (target, key) => (key === 'select' ? () => { throw new Error('database down'); } : Reflect.get(target, key) as unknown),
      });
      expect(await formsRoutingEnabled({ db: failing, systemDb: db }, A)).toBe(false);
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });
  });
});
