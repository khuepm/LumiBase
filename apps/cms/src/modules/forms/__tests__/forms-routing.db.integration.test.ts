import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { cdcChangeEvents, emailSuppressions, flows, formSubmissions, settings, type Database } from '@lumibase/database';
import { cdcEventType, EventEnvelopeSchema, encodeCdcCursor } from '@lumibase/contracts/schemas';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { EmailService } from '../../../services/email/email-service';
import { forgetEnvironmentSite } from '../../../services/environments/isolation';
import { DrizzleCdcEventStore } from '../../cdc/change-feed/feed-reader';
import { NOTIFY_MAX_ATTEMPTS, renderNotification, routeSubmission, sweepFormRouting, type RoutingDeps } from '../routing';
import { A, B, cleanForms, CONTACT, seedForms, staffApp, publicApp, testKeys } from './forms-harness';

/** Routing a stored submission (#922): feed, flows, email, retries, spam. */

describe('notification email', () => {
  it('escapes answers, keeps them out of the headers and hides personal data', () => {
    const mail = renderNotification(
      { name: 'Contact\r\nBcc: x@evil.example', fields: CONTACT.fields as never },
      { id: 's1', createdAt: new Date(0), data: { name: '<img src=x onerror=1>', email: 'k1:cipher', message: 'a\nb' }, sensitiveFields: ['email'] },
    );
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).toContain('&lt;img');
    expect(mail.html).not.toContain('<img');
    expect(mail.text + mail.html).not.toContain('cipher');
    expect(mail.text).toContain('Email: [masked]');
  });

  it('names the event the same way for every form', () => {
    expect(cdcEventType('form', 'create', 'form:contact')).toBe('form.submission.created');
    const envelope = { id: 'e', type: 'form.submission.created', schemaVersion: 1, siteId: 's', collection: 'form:contact', itemId: 'x', operation: 'create', occurredAt: new Date(0).toISOString(), actor: { type: 'system' }, source: 'system', cursor: encodeCdcCursor({ occurredAtMs: 0, eventId: 'e' }) };
    expect(EventEnvelopeSchema.safeParse(envelope).success).toBe(true);
  });
});

describe.skipIf(!hasDbIntegrationUrl)('form routing — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('forms-routing');
  });
  beforeEach(async () => seedForms(db));
  afterAll(async () => {
    if (db) await cleanForms(db);
  });

  const keys = testKeys();
  const OFF = { LUMIBASE_MAIL_ENABLED: 'false' };
  const make = async (over: Record<string, unknown> = {}) => (await staffApp(db, { keys })('POST', '/', { ...CONTACT, ...over })).json.data as { id: string };
  /** Store a submission without the detached routing of the request. */
  const store = async (over: Record<string, unknown> = {}, ref = 'contact') => {
    const res = await publicApp(db, { keys, env: OFF })('POST', `/${ref}/submissions`, { data: { name: 'Ada', email: 'ada@example.com', message: 'Hi' }, website: 'hold', ...over });
    const id = res.json.data.id as string;
    await db.update(formSubmissions).set({ status: 'received', notifyStatus: 'pending', flags: [] }).where(eq(formSubmissions.id, id));
    return id;
  };
  const row = async (id: string) => (await db.select().from(formSubmissions).where(eq(formSubmissions.id, id)))[0]!;
  const mailer = (send: (m: { to: readonly string[] }) => Promise<unknown>) => ({ send }) as unknown as EmailService;
  /** A cache of its own for each call, unless the test keeps one across tries. */
  const deps = (over: Partial<RoutingDeps> = {}): RoutingDeps => ({ db, emailService: mailer(async () => ({ ok: true })), cache: new MemoryCacheProvider(), ...over });
  const feed = () => db.insert(settings).values({ siteId: A, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site' });

  it('writes one masked feed event that only a consumer naming the form receives', async () => {
    await feed();
    await make();
    const id = await store();
    expect(await routeSubmission(deps(), A, id)).toBe(true);
    const [event] = await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A));
    expect(event).toMatchObject({ resource: 'form', collection: 'form:contact', itemId: id, operation: 'create' });
    expect(event!.payload).toMatchObject({ formKey: 'contact', data: { name: 'Ada', email: '[masked]' } });
    const reader = new DrizzleCdcEventStore(db);
    const later = new Date(Date.now() + 60_000);
    expect(await reader.listAfter(A, null, {}, 10, later)).toHaveLength(0);
    expect(await reader.listAfter(A, null, { collections: ['form:contact'] }, 10, later)).toHaveLength(1);
  });

  it('keeps a submission for another try when a flow job could not be enqueued', async () => {
    await make();
    await db.insert(flows).values({ siteId: A, name: 'all', triggerType: 'event', status: 'active', triggerOptions: { formSubmission: '*' }, graph: { nodes: [], edges: [] } } as typeof flows.$inferInsert);
    const id = await store();
    const enqueue = vi.fn(async (..._args: unknown[]): Promise<void> => {
      throw new Error('queue down');
    });
    const queue = { enqueue, process: () => undefined } as never;
    await expect(routeSubmission(deps({ queue }), A, id)).rejects.toThrow('queue down');
    expect((await row(id)).dispatchedAt).toBeNull();
    enqueue.mockImplementation(async () => undefined);
    const later = () => new Date(Date.now() + 6 * 60_000);
    expect(await routeSubmission(deps({ queue, now: later }), A, id)).toBe(true);
    expect((await row(id)).dispatchedAt).not.toBeNull();
  });

  it('starts the flows that listen for this form, with masked answers', async () => {
    await make();
    const flow = (name: string, triggerOptions: Record<string, unknown>) =>
      db.insert(flows).values({ siteId: A, name, triggerType: 'event', status: 'active', triggerOptions, graph: { nodes: [], edges: [] } } as typeof flows.$inferInsert).returning({ id: flows.id }).then((r) => r[0]!.id);
    const one = await flow('contact', { formSubmission: 'contact' });
    const all = await flow('all', { formSubmission: '*' });
    await flow('other', { formSubmission: ['survey'] });
    await flow('items', {});
    const enqueue = vi.fn(async (..._args: unknown[]) => undefined);
    await routeSubmission(deps({ queue: { enqueue, process: () => undefined } as never }), A, await store());
    const jobs = enqueue.mock.calls.filter((c) => c[0] === 'flow-events').map((c) => c[2] as { flowId: string; input: { event: { data: unknown } } });
    expect(jobs.map((j) => j.flowId).sort()).toEqual([one, all].sort());
    expect(JSON.stringify(jobs)).not.toContain('ada@example.com');
    expect(jobs[0]!.input.event).toMatchObject({ type: 'form.submission.created', form: { key: 'contact' } });
  });

  it('emails the recipients staff chose, without the suppressed ones, once', async () => {
    await make({ settings: { notifyEmails: ['ops@example.com', 'editor@forms.test'] } });
    await db.insert(emailSuppressions).values({ siteId: A, emailLower: 'editor@forms.test' } as typeof emailSuppressions.$inferInsert);
    const send = vi.fn(async (_m: { to: readonly string[] }) => ({ ok: true }));
    const id = await store();
    const results = await Promise.all([1, 2, 3].map(() => routeSubmission(deps({ emailService: mailer(send) }), A, id)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].to).toEqual(['ops@example.com']);
    expect(await row(id)).toMatchObject({ notifyStatus: 'sent', notifyAttempts: 1 });
    expect(await sweepFormRouting(deps({ now: () => new Date(Date.now() + 3_600_000) }))).toBe(0);
  });

  it('retries a failed email with a growing delay, then shows the failure', async () => {
    await make({ settings: { notifyEmails: ['ops@example.com'] } });
    const id = await store();
    let clock = Date.now() + 1_000;
    const d = deps({ emailService: mailer(async () => ({ ok: false, error: 'mailbox full' })), now: () => new Date(clock) });
    for (let i = 1; i <= NOTIFY_MAX_ATTEMPTS; i += 1) {
      expect(await sweepFormRouting(d)).toBe(1);
      expect(await row(id)).toMatchObject({ notifyAttempts: i, notifyError: 'mailbox full', notifyStatus: i < NOTIFY_MAX_ATTEMPTS ? 'pending' : 'failed' });
      expect(await sweepFormRouting(d)).toBe(0);
      clock += 3 * 3_600_000;
    }
    expect(await sweepFormRouting(d)).toBe(0);
    expect((await row(id)).dispatchedAt).not.toBeNull();
  });

  it('says so when the deployment has no email', async () => {
    await make({ settings: { notifyEmails: ['ops@example.com'] } });
    const id = await store();
    await routeSubmission(deps({ emailService: null }), A, id);
    expect(await row(id)).toMatchObject({ notifyStatus: 'failed', notifyError: expect.stringContaining('not configured') });
  });

  it('picks up a submission whose worker died, after the lease', async () => {
    await make();
    const id = await store();
    await db.update(formSubmissions).set({ routeAfter: new Date(Date.now() + 5 * 60_000) }).where(eq(formSubmissions.id, id));
    expect(await sweepFormRouting(deps())).toBe(0);
    expect(await sweepFormRouting(deps({ now: () => new Date(Date.now() + 6 * 60_000) }))).toBe(1);
    expect((await row(id)).dispatchedAt).not.toBeNull();
  });

  it('leaves the submissions of a site that is not accepting writes, and routes them once it is', async () => {
    await make();
    const id = await store();
    const allows = vi.fn(async (siteId: string) => siteId !== A);
    expect(await sweepFormRouting(deps({ tenantGate: { allows } }))).toBe(0);
    expect(allows).toHaveBeenCalledWith(A, 'write');
    expect((await row(id)).dispatchedAt).toBeNull();
    expect(await sweepFormRouting(deps())).toBe(1);
    expect((await row(id)).dispatchedAt).not.toBeNull();
  });

  it('never routes spam, until staff say it is not spam', async () => {
    await feed();
    const form = await make({ settings: { notifyEmails: ['ops@example.com'] } });
    const res = await publicApp(db, { keys, env: OFF })('POST', '/contact/submissions', { data: { name: 'A', email: 'a@example.com' }, website: 'x' });
    const id = res.json.data.id as string;
    expect(await sweepFormRouting(deps({ now: () => new Date(Date.now() + 60_000) }))).toBe(0);
    expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(0);
    const staff = staffApp(db, { keys, env: OFF });
    expect((await staff('PATCH', `/${form.id}/submissions/${id}`, { status: 'received' })).status).toBe(200);
    await vi.waitFor(async () => expect((await row(id)).notifyStatus).toBe('failed')); // email is off in this app
    expect(await db.select().from(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, A))).toHaveLength(1);
  });

  it('routes from the request itself, and stays inside the sites of its pass', async () => {
    await make();
    const res = await publicApp(db, { keys, env: OFF })('POST', '/contact/submissions', { data: { name: 'A', email: 'a@example.com' } });
    await vi.waitFor(async () => expect((await row(res.json.data.id)).dispatchedAt).not.toBeNull());
    await store();
    expect(await sweepFormRouting(deps({ scope: { include: [B] } }))).toBe(0);
    expect(await sweepFormRouting(deps({ scope: { include: [A] } }))).toBe(1);
  });

  it('a new submission is due on the clock of the process that routes it', async () => {
    await make();
    const res = await publicApp(db, { keys, env: OFF })('POST', '/contact/submissions', { data: { name: 'A', email: 'a@example.com' }, website: 'hold' });
    // The database default carries microseconds, so it can be later than the "now" of the claim.
    const [due] = await db.select({ exact: sql<boolean>`${formSubmissions.routeAfter} = date_trunc('milliseconds', ${formSubmissions.routeAfter})` }).from(formSubmissions).where(eq(formSubmissions.id, res.json.data.id));
    expect(due!.exact).toBe(true);
  });

  it('sends nothing out of a content environment', async () => {
    await make({ settings: { notifyEmails: ['ops@example.com'] } });
    const id = await store();
    await db.insert(settings).values({ siteId: A, key: 'environment.origin', value: { originSiteId: 'origin' }, scope: 'site' });
    forgetEnvironmentSite();
    const send = vi.fn(async () => ({ ok: true }));
    await routeSubmission(deps({ emailService: mailer(send) }), A, id);
    expect(send).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ notifyStatus: 'none' });
    forgetEnvironmentSite();
  });
});
