import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { auditLog, erasureRequests, formSubmissions, settings, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ENVELOPE_SETTINGS_KEY } from '../../../services/crypto/envelope-settings';
import { ErasureService } from '../../../services/erasure-service';
import { runRewrap } from '../../../services/rewrap-worker';
import { sweepRetention } from '../../../services/scheduler-worker';
import { openAnswers } from '../crypto';
import { SubmissionInbox, csvCell } from '../inbox';
import { exportSubmissions, subjectEmail } from '../privacy';
import { A, B, cleanForms, CONTACT, EDITOR, grantEditor, publicApp, seedForms, staffApp, testKeys } from './forms-harness';

/** Personal data in submissions (#923): masking, rights, retention, erasure, SAR, key rotation. */

const K1 = ['k1', Buffer.alloc(32, 7).toString('base64')] as [string, string];
const K2 = ['k2', Buffer.alloc(32, 9).toString('base64')] as [string, string];

describe('CSV cells', () => {
  it('never lets an answer run as a formula, and quotes the rest', () => {
    for (const bad of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', ' =cmd|x', '\r=1']) expect(csvCell(bad).startsWith(`"'`), JSON.stringify(bad)).toBe(true);
    expect(csvCell(-5)).toBe('"-5"');
    expect(csvCell('say "hi", now')).toBe('"say ""hi"", now"');
    expect(csvCell(['a', '=b'])).toBe('"a; =b"');
    expect(csvCell(undefined)).toBe('""');
  });
  it('reads only an email filter as a subject', () => {
    expect(subjectEmail({ email: 'a@b.c' })).toBe('a@b.c');
    for (const f of [{}, { email: 1 }, { email: 'x' }, { email: 'a@b.c', name: 'x' }, { id: '1' }]) expect(subjectEmail(f as Record<string, unknown>)).toBeNull();
  });
});

describe.skipIf(!hasDbIntegrationUrl)('form data rights — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-privacy');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const keys = testKeys();
  const make = async (over: Record<string, unknown> = {}, siteId = A) => {
    const res = await staffApp(db, { siteId, keys })('POST', '/', { ...CONTACT, ...over });
    expect(res.status, res.text).toBe(201);
    return res.json.data as { id: string; key: string };
  };
  const send = async (email: string, over: Record<string, unknown> = {}, siteId = A, ref = 'contact', k = keys) => {
    const res = await publicApp(db, { siteId, keys: k })('POST', `/${ref}/submissions`, { data: { name: 'Ada', email, message: 'Hello' }, ...over });
    expect(res.status, res.text).toBe(201);
    return res.json.data.id as string;
  };
  const rows = (siteId = A) => db.select().from(formSubmissions).where(eq(formSubmissions.siteId, siteId));
  const audits = async (event: string) => (await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), eq(auditLog.event, event)))).map((r) => r.metadata as Record<string, unknown>);

  it('masks personal data until someone with the right reveals it, and records who did', async () => {
    const form = await make();
    const id = await send('ada@example.com');
    const admin = staffApp(db, { keys });
    const masked = await admin('GET', `/${form.id}/submissions`);
    expect(masked.json.data[0]).toMatchObject({ id, masked: true, sensitiveFields: ['email'], data: { name: 'Ada', email: '[masked]' } });
    expect(await audits('form_submissions_revealed')).toHaveLength(0);
    const open = await admin('GET', `/${form.id}/submissions?reveal=true`);
    expect(open.json.data[0]).toMatchObject({ masked: false, data: { email: 'ada@example.com' } });
    expect((await audits('form_submissions_revealed'))[0]).toMatchObject({ formId: form.id, submissionIds: [id], actorId: 'usr_forms_admin' });
  });

  it('separates managing a form from reading, changing and revealing answers', async () => {
    const form = await make();
    const id = await send('ada@example.com');
    const as = (...grants: Array<[string, string]>) =>
      grantEditor(db, grants.map(([collection, action]) => ({ collection, action }))).then(() => staffApp(db, { userId: EDITOR, keys }));
    const manager = await as(['lumibase_forms', 'read'], ['lumibase_forms', 'update']);
    expect((await manager('GET', `/${form.id}/submissions`)).status).toBe(403);
    expect((await manager('GET', `/${form.id}/submissions/export`)).status).toBe(403);
    const reader = await as(['lumibase_form_submissions', 'read']);
    expect((await reader('GET', `/${form.id}/submissions`)).status).toBe(200);
    expect((await reader('GET', `/${form.id}/submissions?reveal=true`)).status).toBe(403);
    expect((await reader('GET', `/${form.id}/submissions/export?reveal=true`)).status).toBe(403);
    expect((await reader('PATCH', `/${form.id}/submissions/${id}`, { status: 'processed' })).status).toBe(403);
    expect((await reader('DELETE', `/${form.id}/submissions/${id}`)).status).toBe(403);
    const full = await as(['lumibase_form_submissions', 'read'], ['lumibase_form_submissions', 'read_decrypted'], ['lumibase_form_submissions', 'update'], ['lumibase_form_submissions', 'delete']);
    expect((await full('GET', `/${form.id}/submissions?reveal=true`)).json.data[0].data.email).toBe('ada@example.com');
    expect((await full('PATCH', `/${form.id}/submissions/${id}`, { status: 'processed' })).status).toBe(200);
    expect((await full('DELETE', `/${form.id}/submissions/${id}`)).status).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  it('pages through submissions stored at the same instant, filtered by status', async () => {
    const form = await make();
    for (let i = 0; i < 5; i += 1) await send(`p${i}@example.com`);
    await send('spam@example.com', { website: 'x' });
    await db.update(formSubmissions).set({ createdAt: new Date('2026-12-01T10:00:00.123Z') }).where(eq(formSubmissions.siteId, A));
    const admin = staffApp(db, { keys });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await admin('GET', `/${form.id}/submissions?status=received&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(page.json.meta.counts).toEqual({ received: 5, spam: 1 });
      seen.push(...page.json.data.map((r: { id: string }) => r.id));
      cursor = page.json.meta.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
    expect((await admin('GET', `/${form.id}/submissions?cursor=junk`)).status).toBe(400);
  });

  it('exports CSV and JSON, masked unless revealed, and records the export', async () => {
    const form = await make();
    await send('ada@example.com', { data: { name: '=HYPERLINK("http://evil")', email: 'ada@example.com', message: 'a,"b"' } });
    const admin = staffApp(db, { keys });
    const csv = await admin('GET', `/${form.id}/submissions/export`);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv.text).not.toContain('ada@example.com');
    const json = await admin('GET', `/${form.id}/submissions/export?format=json&reveal=true`);
    expect(json.json.data[0].data.email).toBe('ada@example.com');
    expect((await audits('form_submissions_exported')).map((a) => a.revealed).sort()).toEqual([false, true]);
  });

  it('shows a damaged row as unreadable and still lists the others', async () => {
    const form = await make();
    const bad = await send('bad@example.com');
    await send('good@example.com');
    const [row] = await db.select().from(formSubmissions).where(eq(formSubmissions.id, bad));
    await db.update(formSubmissions).set({ data: { ...(row!.data as object), email: 'k1:AAAA' } }).where(eq(formSubmissions.id, bad));
    const list = (await staffApp(db, { keys })('GET', `/${form.id}/submissions?reveal=true`)).json.data as Array<{ id: string; unreadable: boolean; data: { email: string } }>;
    expect(list.find((r) => r.id === bad)).toMatchObject({ unreadable: true, data: { email: '[masked]' } });
    expect(list.find((r) => r.id !== bad)).toMatchObject({ unreadable: false, data: { email: 'good@example.com' } });
  });

  it('keeps the submissions of another site and form out of reach', async () => {
    const form = await make();
    const other = await make({ key: 'other' });
    const id = await send('ada@example.com');
    const foreign = staffApp(db, { siteId: B, keys });
    expect((await foreign('GET', `/${form.id}/submissions`)).status).toBe(404);
    expect((await foreign('DELETE', `/${form.id}/submissions/${id}`)).status).toBe(404);
    expect((await staffApp(db, { keys })('DELETE', `/${other.id}/submissions/${id}`)).status).toBe(404);
    expect(await rows()).toHaveLength(1);
  });

  it('deletes submissions past the retention of their form, spam sooner', async () => {
    await make({ settings: { retentionDays: 90 } });
    await make({ key: 'short', settings: { retentionDays: 7 } });
    const ids = {
      keep: await send('a@example.com'),
      old: await send('b@example.com'),
      spam: await send('c@example.com', { website: 'x' }),
      short: await send('d@example.com', {}, A, 'short'),
    };
    const ago = (d: number) => new Date(Date.now() - d * 86_400_000);
    for (const [id, d] of [[ids.keep, 60], [ids.old, 91], [ids.spam, 31], [ids.short, 8]] as const) await db.update(formSubmissions).set({ createdAt: ago(d) }).where(eq(formSubmissions.id, id));
    await sweepRetention({ db, scope: { include: [B] } });
    expect(await rows()).toHaveLength(4);
    expect(await sweepRetention({ db, scope: { include: [A] } })).toBe(3);
    expect((await rows()).map((r) => r.id)).toEqual([ids.keep]);
    expect((await audits('retention_applied')).reduce((n, m) => n + Number(m.recordCount), 0)).toBe(3);
  });

  it('erases a person by email on this site only, and forgets the address', async () => {
    await make();
    await make({}, B);
    await send('Ada@Example.com ');
    await send('ada@example.com', { website: 'x' });
    await send('bob@example.com');
    await send('ada@example.com', {}, B);
    const svc = new ErasureService({ db, siteId: A, userId: 'usr_forms_admin', keys });
    await expect(svc.create({ collection: 'forms:submissions', filter: { name: 'Ada' } })).rejects.toMatchObject({ code: 'INVALID_SCOPE' });
    const req = (await svc.create({ collection: 'forms:submissions', filter: { email: 'ada@example.com' } }))!;
    await svc.confirm(req.id);
    await expect(svc.execute(req.id, 'crypto_shred')).rejects.toMatchObject({ code: 'UNSUPPORTED_ACTION', status: 422 });
    expect(await svc.execute(req.id)).toMatchObject({ status: 'completed', recordCount: 2 });
    expect(await rows()).toHaveLength(1);
    expect(await rows(B)).toHaveLength(1);
    const [stored] = await db.select().from(erasureRequests).where(eq(erasureRequests.id, req.id));
    expect(JSON.stringify(stored)).not.toContain('ada@example.com');
    expect(JSON.stringify(await audits('data_erased'))).not.toContain('ada@example.com');
  });

  it('exports what the site holds on a person, with the consent text they saw', async () => {
    await make({ consent: { text: 'I agree' } });
    await send('ada@example.com', { consent: { version: 1, accepted: true } });
    await send('bob@example.com', { consent: { version: 1, accepted: true } });
    const found = await exportSubmissions({ db, siteId: A, keys }, 'ADA@example.com');
    expect(found.records).toHaveLength(1);
    expect(found.records[0]).toMatchObject({ form: { key: 'contact' }, data: { email: 'ada@example.com' }, consent: { accepted: true, version: 1, text: 'I agree' } });
  });

  it('moves submissions to a new key in both cipher modes, and still finds the person', async () => {
    await make();
    const shared = await send('ada@example.com');
    await db.insert(settings).values({ siteId: A, key: ENVELOPE_SETTINGS_KEY, value: { enabled: true }, scope: 'site' });
    const envelope = await send('ada@example.com');
    const rotated = testKeys('k2', [K1, K2]);
    expect((await exportSubmissions({ db, siteId: A, keys: rotated }, 'ada@example.com')).records).toHaveLength(2);
    expect(await runRewrap({ db, siteId: A, keyProvider: rotated })).toMatchObject({ rewrapped: 2, done: true });
    expect(await runRewrap({ db, siteId: A, keyProvider: rotated })).toMatchObject({ rewrapped: 0, done: true });
    // The old key can now be removed.
    const only = testKeys('k2', [K2]);
    const moved = await db.select().from(formSubmissions).where(inArray(formSubmissions.id, [shared, envelope]));
    expect(moved.map((r) => r.dekWrapped === null).sort()).toEqual([false, true]);
    for (const row of moved) {
      expect(await openAnswers(only, row)).toMatchObject({ email: 'ada@example.com' });
      expect(row.subjectHashes).toHaveLength(1);
      expect(row.subjectHashes[0]).toMatch(/^k2:/);
    }
    expect((await exportSubmissions({ db, siteId: A, keys: only }, 'ada@example.com')).records).toHaveLength(2);
  });

  it('asks for the right on answers before a form change that reaches into them', async () => {
    const form = await make({ settings: { notifyEmails: ['ops@example.com'] } });
    const answers = 'lumibase_form_submissions';
    const manage = ['read', 'create', 'update', 'delete'].map((action) => ({ collection: 'lumibase_forms', action }));
    const as = (...actions: string[]) => grantEditor(db, [...manage, ...actions.map((action) => ({ collection: answers, action }))]).then(() => staffApp(db, { userId: EDITOR, keys }));
    const patch = (app: Awaited<ReturnType<typeof as>>, settings: Record<string, unknown>) => app('PATCH', `/${form.id}`, { settings }).then((r) => r.status);

    const manager = await as();
    expect(await patch(manager, { notifyEmails: ['ops@example.com', 'editor@forms.test'] })).toBe(403);
    expect(await patch(manager, { retentionDays: 1 })).toBe(403);
    expect((await manager('POST', '/', { ...CONTACT, key: 'mine', settings: { notifyEmails: ['editor@forms.test'] } })).status).toBe(403);
    // What Studio sends on an ordinary save: the same recipients, a longer retention.
    expect(await patch(manager, { notifyEmails: ['OPS@example.com'], retentionDays: 400, successMessage: 'Thanks' })).toBe(200);
    await send('ada@example.com');
    expect((await manager('DELETE', `/${form.id}`)).status).toBe(403);
    expect(await rows()).toHaveLength(1);

    expect(await patch(await as('read'), { notifyEmails: ['editor@forms.test'] })).toBe(200);
    const deleter = await as('delete');
    expect(await patch(deleter, { retentionDays: 1 })).toBe(200);
    expect((await deleter('DELETE', `/${form.id}`)).status).toBe(200);
  });

  it('returns only the questions a grant covers', async () => {
    const form = await make();
    await send('ada@example.com');
    const answers = 'lumibase_form_submissions';
    await grantEditor(db, [{ collection: answers, action: 'read', fields: ['name', 'email'] }, { collection: answers, action: 'read_decrypted', fields: ['*', '-email'] }]);
    const reader = staffApp(db, { userId: EDITOR, keys });
    expect((await reader('GET', `/${form.id}/submissions`)).json.data[0].data).toEqual({ name: 'Ada', email: '[masked]' });
    expect((await reader('GET', `/${form.id}/submissions?reveal=true`)).json.data[0].data).toEqual({ name: 'Ada' });
    expect((await reader('GET', `/${form.id}/submissions/export`)).text).not.toContain('Hello');
  });

  it('filters by date, and continues an export that was cut short', async () => {
    const form = await make();
    const ids: string[] = [];
    for (let i = 0; i < 103; i += 1) ids.push(await send(`p${i}@example.com`));
    await db.update(formSubmissions).set({ createdAt: new Date('2026-01-05T10:00:00Z') }).where(eq(formSubmissions.id, ids[0]!));
    const admin = staffApp(db, { keys });
    const old = await admin('GET', `/${form.id}/submissions?from=2026-01-05T00:00:00.000Z&to=2026-01-06T00:00:00.000Z`);
    expect(old.json.data.map((r: { id: string }) => r.id)).toEqual([ids[0]]);
    expect((await admin('GET', `/${form.id}/submissions?to=2026-01-05T10:00:00Z`)).json.data).toHaveLength(0);
    expect((await admin('GET', `/${form.id}/submissions?from=yesterday`)).status).toBe(400);

    const inbox = new SubmissionInbox({ db, siteId: A, keys });
    const definition = form as unknown as Parameters<typeof inbox.export>[0];
    const first = await inbox.export(definition, { reveal: false }, 1);
    expect(first.rows).toHaveLength(100);
    const rest = await inbox.export(definition, { reveal: false, cursor: first.nextCursor! }, 1);
    expect(rest).toMatchObject({ nextCursor: null });
    expect(new Set([...first.rows, ...rest.rows].map((r) => r.id)).size).toBe(103);
  }, 60_000);

  it('lists a damaged row for the person and moves the rows after it to the new key', async () => {
    await make();
    const ids = [await send('ada@example.com'), await send('ada@example.com'), await send('ada@example.com')].sort();
    await db.update(formSubmissions).set({ data: { name: 'Ada', email: 'k1:AAAA' } }).where(eq(formSubmissions.id, ids[0]!));
    const { records } = await exportSubmissions({ db, siteId: A, keys }, 'ada@example.com');
    expect(records.map((r) => r.unreadable)).toEqual([true, false, false]);
    expect(records[0]!.data).toEqual({ name: 'Ada', email: '[masked]' });
    expect(await runRewrap({ db, siteId: A, keyProvider: testKeys('k2', [K1, K2]) })).toMatchObject({ rewrapped: 2, unreadable: 1, done: true });
  });
});
