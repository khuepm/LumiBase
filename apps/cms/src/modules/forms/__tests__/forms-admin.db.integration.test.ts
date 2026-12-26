import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditLog, formConsentVersions, formDefinitions, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ConfigExportService } from '../../../services/config-export-service';
import { ConfigImportService } from '../../../services/config-import-service';
import { A, B, cleanForms, CONTACT, EDITOR, grantEditor, seedForms, staffApp, testKeys } from './forms-harness';

/** Form definitions (#920) on real PostgreSQL: CRUD, rights, consent versions, Config-as-Code. */
describe.skipIf(!hasDbIntegrationUrl)('forms admin — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-admin');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const admin = (siteId = A) => staffApp(db, { siteId, keys: testKeys() });

  it('creates, reads, patches and deletes a form, and records each change', async () => {
    const app = admin();
    const made = await app('POST', '/', { ...CONTACT, settings: { successMessage: 'Thanks', notifyEmails: ['admin@forms.test'] } });
    expect(made.status).toBe(201);
    const id = made.json.data.id as string;
    expect(made.json.data.settings).toMatchObject({ successMessage: 'Thanks', retentionDays: 365, spamAction: 'store' });
    expect((await app('POST', '/', CONTACT)).json.errors?.[0]?.code).toBe('KEY_TAKEN');

    const patched = await app('PATCH', `/${id}`, { settings: { retentionDays: 30 } });
    expect(patched.json.data).toMatchObject({ name: 'Contact us', status: 'active', settings: { retentionDays: 30, successMessage: 'Thanks', notifyEmails: ['admin@forms.test'] } });
    expect(patched.json.data.fields).toHaveLength(3);
    expect((await app('GET', '/')).json.data).toHaveLength(1);

    expect((await app('DELETE', `/${id}`)).status).toBe(200);
    expect((await app('GET', `/${id}`)).status).toBe(404);
    const events = (await db.select({ e: auditLog.event }).from(auditLog).where(eq(auditLog.siteId, A))).map((r) => r.e);
    expect(events).toEqual(expect.arrayContaining(['form_created', 'form_updated', 'form_deleted']));
  });

  it('answers 400 with field paths for a bad definition', async () => {
    const res = await admin()('POST', '/', { key: 'x', name: 'X', fields: [{ name: 'Bad Name', label: 'x', type: 'string', interface: 'input' }] });
    expect(res.status).toBe(400);
    expect(res.json.errors?.[0]?.field).toBe('fields.0.name');
  });

  it('keeps every consent text and adds a version only when it changed', async () => {
    const app = admin();
    const { id } = (await app('POST', '/', { ...CONTACT, consent: { text: 'I agree' } })).json.data;
    expect((await app('PATCH', `/${id}`, { consent: { text: 'I agree' } })).json.data.consent.version).toBe(1);
    expect((await app('PATCH', `/${id}`, { consent: { text: 'I agree to more' } })).json.data.consent.version).toBe(2);
    expect((await app('PATCH', `/${id}`, { consent: null })).json.data.consent).toBeNull();
    expect((await app('PATCH', `/${id}`, { consent: { text: 'Third' } })).json.data.consent.version).toBe(3);
    const rows = await db.select().from(formConsentVersions).where(eq(formConsentVersions.formId, id)).orderBy(formConsentVersions.version);
    expect(rows.map((r) => r.text)).toEqual(['I agree', 'I agree to more', 'Third']);
  });

  it('does not open a form the deployment cannot run safely', async () => {
    const bare = staffApp(db);
    expect((await bare('POST', '/', CONTACT)).json.errors?.[0]?.code).toBe('ENCRYPTION_UNAVAILABLE');
    const draft = await bare('POST', '/', { ...CONTACT, status: 'draft' });
    expect(draft.status).toBe(201);
    expect((await bare('PATCH', `/${draft.json.data.id}`, { status: 'active' })).status).toBe(422);
    expect((await admin()('PATCH', `/${draft.json.data.id}`, { status: 'active', settings: { requireChallenge: true } })).json.errors?.[0]?.code).toBe('CHALLENGE_NOT_CONFIGURED');
    expect((await admin()('POST', '/', { key: 'empty', name: 'Empty', status: 'active' })).json.errors?.[0]?.code).toBe('FORM_EMPTY');
  });

  it('keeps sites apart', async () => {
    const { id } = (await admin()('POST', '/', CONTACT)).json.data;
    const other = admin(B);
    expect((await other('GET', '/')).json.data).toEqual([]);
    for (const [m, b] of [['GET'], ['PATCH', { name: 'x' }], ['DELETE']] as const) expect((await other(m, `/${id}`, b)).status).toBe(404);
    expect((await other('POST', '/', CONTACT)).status).toBe(201);
  });

  it('gives staff exactly the form rights they were granted', async () => {
    const app = admin();
    const contact = (await app('POST', '/', CONTACT)).json.data;
    const survey = (await app('POST', '/', { ...CONTACT, key: 'survey', name: 'Survey' })).json.data;
    const editor = staffApp(db, { userId: EDITOR, keys: testKeys() });
    await grantEditor(db, []);
    expect((await editor('GET', '/')).status).toBe(403);
    expect((await staffApp(db, { userId: null })('GET', '/')).status).toBe(403);

    await grantEditor(db, [
      { collection: 'lumibase_forms', action: 'read' },
      { collection: 'lumibase_forms', action: 'update', permissions: { key: { _eq: 'survey' } } },
    ]);
    const fresh = staffApp(db, { userId: EDITOR, keys: testKeys() });
    const all = await fresh('GET', '/');
    expect(all.text).toContain('survey');
    expect(all.json.data).toHaveLength(2);
    expect((await fresh('PATCH', `/${contact.id}`, { name: 'x' })).status).toBe(404);
    expect((await fresh('PATCH', `/${survey.id}`, { name: 'Renamed' })).status).toBe(200);
    expect((await fresh('PATCH', `/${survey.id}`, { key: 'other' })).status).toBe(403);
    expect((await fresh('DELETE', `/${survey.id}`)).status).toBe(403);
  });

  describe('Config-as-Code', () => {
    const caps = { encryption: true, challenge: false };

    it('round-trips a form to another site without its recipients', async () => {
      await admin()('POST', '/', { ...CONTACT, consent: { text: 'I agree' }, settings: { notifyEmails: ['editor@forms.test'] } });
      const manifest = await new ConfigExportService({ db, siteId: A }).export({ scope: 'forms' });
      expect(JSON.stringify(manifest)).not.toContain('editor@forms.test');
      const target = new ConfigImportService({ db, siteId: B, formCapabilities: caps });
      expect((await target.apply(manifest)).applied).toEqual({ created: 1, updated: 0, deleted: 0 });
      expect((await target.dryRun(manifest, 'replace-all')).diff?.clean).toBe(true);
      const [form] = (await admin(B)('GET', '/')).json.data;
      expect(form).toMatchObject({ key: 'contact', status: 'active', consent: { text: 'I agree', version: 1 } });
    });

    it('keeps the recipients of this instance on import', async () => {
      const { id } = (await admin()('POST', '/', { ...CONTACT, settings: { notifyEmails: ['ops@example.com'] } })).json.data;
      const manifest = await new ConfigExportService({ db, siteId: A }).export({ scope: 'forms' });
      manifest.forms![0]!.name = 'Renamed';
      await new ConfigImportService({ db, siteId: A, formCapabilities: caps }).apply(manifest);
      expect((await admin()('GET', `/${id}`)).json.data).toMatchObject({ name: 'Renamed', settings: { notifyEmails: ['ops@example.com'] } });
    });

    it('touches no form when the manifest has no forms, and asks before deleting one', async () => {
      await admin()('POST', '/', CONTACT);
      const svc = new ConfigImportService({ db, siteId: A, formCapabilities: caps });
      const full = await new ConfigExportService({ db, siteId: A }).export();
      const { forms: _forms, ...legacy } = full;
      await svc.apply(legacy, 'replace-all', { allowDestructive: true });
      const count = async () => (await db.select().from(formDefinitions).where(and(eq(formDefinitions.siteId, A), eq(formDefinitions.key, 'contact')))).length;
      expect(await count()).toBe(1);
      const none = { ...full, forms: [] };
      expect((await svc.apply(none, 'merge')).applied?.deleted).toBe(0);
      expect((await svc.apply(none, 'replace-all')).errors[0]?.code).toBe('DESTRUCTIVE_BLOCKED');
      expect((await svc.apply(none, 'replace-all', { allowDestructive: true })).applied?.deleted).toBe(1);
      expect(await count()).toBe(0);
    });

    it('a schema-scoped import neither changes nor deletes a form', async () => {
      await admin()('POST', '/', CONTACT);
      const svc = new ConfigImportService({ db, siteId: A, formCapabilities: caps });
      const full = await new ConfigExportService({ db, siteId: A }).export();
      const renamed = { ...full, forms: [{ ...full.forms![0]!, name: 'Renamed' }] };
      expect((await svc.dryRun(renamed, 'replace-all', { scope: 'schema' })).diff?.forms?.entries ?? []).toEqual([]);
      await svc.apply(renamed, 'replace-all', { scope: 'schema', allowDestructive: true });
      await svc.apply({ ...full, forms: [] }, 'replace-all', { scope: 'schema', allowDestructive: true });
      const rows = await db.select().from(formDefinitions).where(and(eq(formDefinitions.siteId, A), eq(formDefinitions.key, 'contact')));
      expect(rows.map((r) => r.name)).toEqual([CONTACT.name]);
    });

    it('refuses an active form this deployment cannot run, before writing', async () => {
      await admin()('POST', '/', CONTACT);
      const manifest = await new ConfigExportService({ db, siteId: A }).export({ scope: 'forms' });
      const result = await new ConfigImportService({ db, siteId: B }).apply(manifest);
      expect(result).toMatchObject({ valid: false, errors: [{ code: 'ENCRYPTION_UNAVAILABLE', path: 'forms[0]' }] });
    });
  });
});
