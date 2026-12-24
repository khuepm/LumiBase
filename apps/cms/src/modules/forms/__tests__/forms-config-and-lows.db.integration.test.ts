import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { auditLog, collections, formDefinitions, formSubmissions, type Database } from '@lumibase/database';
import type { ConfigManifest } from '@lumibase/contracts/schemas';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../../env';
import { configRouter } from '../../../routes/config';
import { ConfigImportService } from '../../../services/config-import-service';
import { SchemaService } from '../../../services/schema-service';
import { A, cleanForms, CONTACT, context, EDITOR, grantEditor, publicApp, RELEASED, seedForms, setFormsFlag, staffApp, testKeys } from './forms-harness';

/** Forms in Config-as-Code follow the flag (R8.2), and the smaller findings of the review (R5.7–R5.9, R8.4). */
describe.skipIf(!hasDbIntegrationUrl)('forms config and hygiene — DB integration', () => {
  let db: Database;
  const keys = testKeys();
  beforeAll(async () => {
    db = await connectDbIntegration('forms-config');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const admin = () => staffApp(db, { keys });
  const make = async (over: Record<string, unknown> = {}) => (await admin()('POST', '/', { ...CONTACT, ...over })).json.data as { id: string };
  const names = async () => (await db.select().from(formDefinitions).where(eq(formDefinitions.siteId, A))).map((f) => f.name);

  async function config(path: string, body?: unknown) {
    const app = new Hono<AppEnv>();
    app.use('*', context(db, { keys, storedFlag: true }));
    app.route('/config', configRouter);
    const res = await app.request(`/config${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ...RELEASED });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await res.json()) as { data: any };
  }

  it('leaves the forms out of an export, and an import changes none, while the flag is off', async () => {
    await make();
    const manifest = (await config('/export')).data as ConfigManifest;
    expect(manifest.forms).toHaveLength(1);
    // The site's flag choices are a setting, so a manifest carries them too; this test keeps them out.
    const settings = manifest.settings.filter((s) => s.key !== 'release.flags');
    const changed = { ...manifest, settings, forms: [{ ...manifest.forms![0]!, name: 'Changed' }, { ...manifest.forms![0]!, key: 'new-one' }] };

    await setFormsFlag(db, A, false);
    const off = (await config('/export')).data;
    expect('forms' in off).toBe(false);
    expect((await config('/export?scope=forms')).data.forms).toBeUndefined();
    for (const forms of [changed.forms, []]) {
      const plan = (await config('/import?dryRun=true&mode=replace-all', { ...changed, forms })).data;
      expect(plan).toMatchObject({ valid: true, warnings: [{ code: 'FORMS_DISABLED', key: 'forms' }] });
      expect(plan.diff.forms?.entries ?? []).toEqual([]);
      const applied = (await config('/import?mode=replace-all&allowDestructive=true', { ...changed, forms })).data;
      expect(applied).toMatchObject({ valid: true, warnings: [{ code: 'FORMS_DISABLED' }] });
      expect(await names()).toEqual(['Contact us']);
    }

    await setFormsFlag(db, A, true);
    const applied = (await config('/import', changed)).data;
    expect(applied.warnings).toBeUndefined();
    expect((await names()).sort()).toEqual(['Changed', 'Contact us']);
  });

  it('a caller that does not say whether forms are on imports none', async () => {
    const manifest = { version: 'lumibase.config@v1', collections: [], fields: [], relations: [], settings: [], webhooks: [], forms: [{ key: 'x', name: 'X', settings: {} }] };
    const result = await new ConfigImportService({ db, siteId: A, formCapabilities: { encryption: true, challenge: true } }).apply(manifest);
    expect(result.warnings).toMatchObject([{ code: 'FORMS_DISABLED' }]);
    expect(await names()).toEqual([]);
  });

  it('records who changed the status of a submission', async () => {
    const form = await make();
    const id = (await publicApp(db, { keys })('POST', '/contact/submissions', { data: { name: 'Ada', email: 'a@example.com' } })).json.data.id as string;
    expect((await admin()('PATCH', `/${form.id}/submissions/${id}`, { status: 'processed' })).status).toBe(200);
    expect((await admin()('PATCH', `/${form.id}/submissions/nope`, { status: 'processed' })).status).toBe(404);
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, 'form_submission_status_changed')));
    expect(rows.map((r) => r.metadata)).toMatchObject([{ formId: form.id, submissionId: id, status: 'processed', actorId: 'usr_forms_admin' }]);
  });

  it('shows what the mail server answered to site admins only', async () => {
    const form = await make();
    await db.insert(formSubmissions).values({ siteId: A, formId: form.id, data: { name: 'Ada' }, notifyStatus: 'failed', notifyError: 'mx1.internal refused' } as typeof formSubmissions.$inferInsert);
    await grantEditor(db, [{ collection: 'lumibase_form_submissions', action: 'read' }]);
    const editor = staffApp(db, { keys, userId: EDITOR });
    for (const path of [`/${form.id}/submissions`, `/${form.id}/submissions/export?format=json`]) {
      const seen = await editor('GET', path);
      expect(seen.json.data[0].notify, path).toEqual({ status: 'failed', attempts: 0, error: null });
      expect((await admin()('GET', path)).json.data[0].notify.error, path).toBe('mx1.internal refused');
    }
  });

  it('does not add its fields to a form_embed collection the site made itself', async () => {
    const schema = new SchemaService({ db, siteId: A });
    await schema.createCollection({ name: 'form_embed', label: 'Mine' });
    await schema.createField('form_embed', { name: 'title', type: 'string', interface: 'input' });
    const refused = await admin()('POST', '/block/install');
    expect(refused.status).toBe(409);
    expect(refused.json.errors?.[0]?.code).toBe('COLLECTION_EXISTS');
    expect((await schema.getCompiled('form_embed'))?.fields.map((f) => f.name)).not.toContain('form');

    // Its own, with an edited note, is still its own; one that stopped half-way is completed.
    await schema.deleteCollection('form_embed');
    expect((await admin()('POST', '/block/install')).status).toBe(201);
    await db.update(collections).set({ note: 'edited' }).where(and(eq(collections.siteId, A), eq(collections.name, 'form_embed')));
    expect((await admin()('POST', '/block/install')).json.data).toEqual({ created: false, addedFields: [] });
  });
});
