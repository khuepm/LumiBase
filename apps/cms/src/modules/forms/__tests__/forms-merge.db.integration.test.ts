import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { cdcChangeEvents, collections, formDefinitions, settings, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../../env';
import { ConfigExportService } from '../../../services/config-export-service';
import { ConfigImportService } from '../../../services/config-import-service';
import { createCdcFeedRouter } from '../../cdc/change-feed/routes';
import { routeSubmission } from '../routing';
import { A, B, cleanForms, CONTACT, context, publicApp, seedForms, staffApp, testKeys } from './forms-harness';

/** Where forms meet features that reached `main` after the epic branch was cut (E07). */

describe.skipIf(!hasDbIntegrationUrl)('forms and the features they were merged with — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-merge');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });
  const keys = testKeys();

  it('streams a form event only to a reader that names the form (#355)', async () => {
    await db.insert(settings).values({ siteId: A, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site' });
    await staffApp(db, { keys })('POST', '/', CONTACT);
    const sent = await publicApp(db, { keys })('POST', '/contact/submissions', { data: { name: 'Ada', email: 'ada@example.com' } });
    await routeSubmission({ db, emailService: null }, A, sent.json.data.id);
    // Past the feed's safety lag, whichever worker wrote the event.
    const past = { occurredAt: new Date(Date.now() - 60_000) };
    await expect.poll(async () => (await db.update(cdcChangeEvents).set(past).where(eq(cdcChangeEvents.siteId, A)).returning()).length).toBeGreaterThan(0);

    const app = new Hono<AppEnv>();
    app.use('*', context(db, { keys }));
    app.route('/', createCdcFeedRouter(() => ({ authorizeFeedRead: async () => null, stream: { maxSeconds: 0 } })));
    const stream = async (query: string) => (await app.request(`/stream${query}`)).text();
    const everything = await stream('');
    expect(everything).toContain('event: end');
    expect(everything).not.toContain('form.submission.created');
    expect(everything).not.toContain('form:contact');
    const named = await stream('?collections=form:contact');
    expect(named).toContain('form.submission.created');
    expect(named).not.toContain('ada@example.com');
  });

  it('never touches forms through a schema-scoped import (#348)', async () => {
    await staffApp(db, { keys })('POST', '/', CONTACT);
    const manifest = await new ConfigExportService({ db, siteId: A, forms: true }).export();
    manifest.collections.push({ name: 'pages', label: 'Pages' });
    const target = new ConfigImportService({ db, siteId: B, forms: true, formCapabilities: { encryption: true, challenge: false } });
    const plan = await target.dryRun(manifest, 'replace-all', { scope: 'schema' });
    expect(plan.diff?.forms?.entries).toEqual([]);
    expect(plan.diff?.collections.create).toBe(1);
    expect((await target.apply(manifest, 'replace-all', { scope: 'schema', allowDestructive: true })).valid).toBe(true);
    expect(await db.select().from(collections).where(and(eq(collections.siteId, B), eq(collections.name, 'pages')))).toHaveLength(1);
    expect(await db.select().from(formDefinitions).where(eq(formDefinitions.siteId, B))).toHaveLength(0);

    // Nor does it delete the forms a repo file says nothing about, or says are gone.
    const source = new ConfigImportService({ db, siteId: A, forms: true });
    await source.apply({ ...manifest, forms: [] }, 'replace-all', { scope: 'schema', allowDestructive: true });
    expect(await db.select().from(formDefinitions).where(eq(formDefinitions.siteId, A))).toHaveLength(1);
  });
});
