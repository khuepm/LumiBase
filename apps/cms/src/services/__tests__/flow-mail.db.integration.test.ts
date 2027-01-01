import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import {
  auditLog, emailLayouts, emailSuppressions, emailTemplates, flowMailSends, flowRevisions, flowRuns, settings, userSites, users, type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, flowsApp, insertFlow, resetSites } from '../../__tests__/helpers/flows-db';
import { rememberReleaseEnv } from '../../modules/release-flags/gate';
import { saveSiteReleaseValues } from '../../modules/release-flags/service';
import { EmailService } from '../email/email-service';
import type { EmailMessage } from '../email/transport';
import { forgetEnvironmentSite } from '../environments/isolation';
import { FLOW_MAIL_MESSAGE_MAX_BYTES, FLOW_MAIL_PLACEHOLDERS_MAX, FLOW_MAIL_VARIABLE_MAX } from '../flow-mail';
import { processFlowEventJob } from '../flow-dispatch';
import { createPendingRun, processFlowRunJob } from '../flow-run-service';
import { runFlow, type FlowNode } from '../flow-service';

/**
 * The `mail` flow node (E06, B243) against real Postgres and a fake transport.
 * Every refusal is checked by what reached the transport, not only by its code.
 */

const SITES = ['site_fmail_a', 'site_fmail_b'];
const A = SITES[0]!;
const B = SITES[1]!;
const DOMAIN = 'fmail.example';
const at = (name: string) => `${name}@${DOMAIN}`;

describe.skipIf(!hasDbIntegrationUrl)('flow mail node — DB integration', () => {
  let db: Database;
  let sent: EmailMessage[];
  let failWith: string | null;
  let cache: MemoryCacheProvider;
  let flowId: string;
  let runNo = 0;

  const email = () =>
    new EmailService(
      {
        kind: 'smtp',
        send: async (message: EmailMessage) => {
          sent.push(message);
          return failWith ? { ok: false as const, error: failWith, retryable: true } : { ok: true as const };
        },
      },
      { from: 'cms@site.example' },
    );

  beforeAll(async () => {
    db = await connectDbIntegration('flow-mail');
  });
  afterAll(async () => {
    rememberReleaseEnv(null);
    await dropSites(db, SITES);
    await db?.delete(users).where(like(users.email, `%@${DOMAIN}`));
  });

  const setting = (siteId: string, key: string, value: unknown) =>
    db.insert(settings).values({ siteId, key, value }).onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
  const enable = (siteId: string, on = true) => setting(siteId, 'release.flags', { 'flows.mail': on });
  const addUser = async (siteId: string, name: string, values: Partial<typeof users.$inferInsert> = {}) => {
    const [user] = await db.insert(users).values({ email: at(name), ...values }).returning();
    await db.insert(userSites).values({ siteId, userId: user!.id });
  };

  beforeEach(async () => {
    await resetSites(db, SITES);
    await db.delete(users).where(like(users.email, `%@${DOMAIN}`));
    for (const site of SITES) forgetEnvironmentSite(site);
    rememberReleaseEnv({ LUMIBASE_RELEASE_FLAGS: 'flows.mail=on' });
    sent = [];
    failWith = null;
    cache = new MemoryCacheProvider();
    await enable(A);
    await enable(B);
    await addUser(A, 'ann');
    await addUser(B, 'bob');
    flowId = (await insertFlow(db, A)).id;
  });

  const INLINE = { to: at('ann'), subject: 'Hello', text: 'Body' };
  /** Runs one mail node followed by a marker node, as a run of site A. */
  const run = async (options: Record<string, unknown>, opts: { input?: Record<string, unknown>; env?: Record<string, unknown>; node?: Partial<FlowNode> } = {}) => {
    const graph = {
      entry: 'm',
      nodes: [{ id: 'm', key: 'mail', options, next: 'after', ...opts.node }, { id: 'after', key: 'transform', options: { set: { reached: true } } }],
    };
    const result = await runFlow(graph, opts.input ?? {}, {
      db, siteId: A, flowId, runId: `run_${++runNo}`, cache, email: email(), ...opts.env,
    });
    return { result, out: result.steps['m'] as Record<string, unknown>, error: result.error ?? '' };
  };
  const refused = async (code: string, options: Record<string, unknown>, opts?: Parameters<typeof run>[1]) => {
    const before = sent.length;
    const { result, error } = await run(options, opts);
    expect(result.status, JSON.stringify(result)).toBe('error');
    expect(error).toMatch(new RegExp(`^${code}: `));
    expect(error).not.toContain('@');
    expect(sent.length).toBe(before);
  };
  const ledger = (siteId = A) => db.select().from(flowMailSends).where(eq(flowMailSends.siteId, siteId));
  const audits = (siteId = A) => db.select().from(auditLog).where(eq(auditLog.siteId, siteId));

  describe('switch', () => {
    it('on, off, on: off is inert and the run goes on; ledger and policy stay', async () => {
      await setting(A, 'flowsMail', { maxRecipientsPerSend: 3 });
      expect((await run(INLINE)).out).toEqual({ sent: true, queued: true, recipients: 1, suppressed: 0 });
      await enable(A, false);
      cache = new MemoryCacheProvider();
      const off = await run({ to: 'whoever', subject: 'legacy' });
      expect(off.result.status).toBe('success');
      expect(off.out).toEqual({ sent: false, queued: false, skipped: true, code: 'FLOW_MAIL_DISABLED' });
      expect(off.result.steps['after']).toMatchObject({ reached: true });
      expect(sent).toHaveLength(1);
      expect(await ledger()).toHaveLength(1);
      await enable(A);
      cache = new MemoryCacheProvider();
      expect((await run(INLINE)).out).toMatchObject({ sent: true });
      const [policy] = await db.select().from(settings).where(eq(settings.key, 'flowsMail'));
      expect(policy!.value).toEqual({ maxRecipientsPerSend: 3 });
    });

    // @covers flows-reliability 8.7
    it('on, off, on: the revisions of the flow stay and can still be reverted to', async () => {
      const api = flowsApp(db, A, { userId: 'usr_editor' });
      const revisions = () => db.select().from(flowRevisions).where(eq(flowRevisions.siteId, A)).orderBy(flowRevisions.createdAt);
      expect((await api('PATCH', `/${flowId}`, { name: 'Second' })).status).toBe(200);
      expect((await run(INLINE)).out).toMatchObject({ sent: true });
      const revisionsBefore = await revisions();
      expect(revisionsBefore).toHaveLength(1);

      // Switched the way the site admin's route does it.
      await saveSiteReleaseValues(db, cache, A, { 'flows.mail': false });
      expect((await run(INLINE)).out).toMatchObject({ skipped: true, code: 'FLOW_MAIL_DISABLED' });
      expect(await revisions()).toEqual(revisionsBefore);

      await saveSiteReleaseValues(db, cache, A, { 'flows.mail': true });
      expect((await run(INLINE)).out).toMatchObject({ sent: true });
      expect(await revisions()).toEqual(revisionsBefore);
      const current = (await api('GET', `/${flowId}`)).body.data;
      const reverted = await api('POST', `/${flowId}/revisions/${revisionsBefore[0]!.id}/revert`, { baseUpdatedAt: current.updatedAt });
      expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
      expect((await api('GET', `/${flowId}`)).body.data.name).toBe('Flow');
    });

    it('needs both the release and the site; an unreadable flag is off', async () => {
      rememberReleaseEnv({});
      expect((await run(INLINE)).out).toMatchObject({ code: 'FLOW_MAIL_DISABLED' });
      rememberReleaseEnv({ LUMIBASE_RELEASE_FLAGS: 'flows.mail=on' });
      const broken = { select: () => { throw new Error('down'); } };
      expect((await run(INLINE, { env: { db: broken, cache: new MemoryCacheProvider() } })).out).toMatchObject({ code: 'FLOW_MAIL_DISABLED' });
      expect(sent).toEqual([]);
    });

    it('a Content Environment sends nothing until its notifications are switched on', async () => {
      await setting(A, 'environment.origin', { originSiteId: B });
      forgetEnvironmentSite(A);
      const inert = await run(INLINE);
      expect(inert.result.status).toBe('success');
      expect(inert.out).toMatchObject({ sent: false, skipped: true, code: 'FLOW_MAIL_ENVIRONMENT' });
      expect(sent).toEqual([]);
      await setting(A, 'environments.sideEffects.notifications', true);
      expect((await run(INLINE)).out).toMatchObject({ sent: true });
    });

    it('without a transport, or outside a recorded run, it fails and says so', async () => {
      await refused('FLOW_MAIL_NOT_CONFIGURED', INLINE, { env: { email: null } });
      await refused('FLOW_MAIL_NOT_CONFIGURED', INLINE, { env: { runId: undefined } });
    });
  });

  describe('options', () => {
    it.each([
      ['a node of the old editor', { to: at('ann'), subject: 'x' }, 'FLOW_MAIL_BODY_REQUIRED'],
      ['two body sources', { ...INLINE, templateKey: 't' }, 'FLOW_MAIL_OPTIONS_INVALID'],
      ['no subject', { to: at('ann'), text: 'x' }, 'FLOW_MAIL_OPTIONS_INVALID'],
      ['a bcc', { ...INLINE, bcc: at('ann') }, 'FLOW_MAIL_OPTIONS_INVALID'],
      ['a header', { ...INLINE, headers: { 'X-A': 'b' } }, 'FLOW_MAIL_OPTIONS_INVALID'],
      ['a from', { ...INLINE, from: at('ceo') }, 'FLOW_MAIL_OPTIONS_INVALID'],
      ['a partial reference', { ...INLINE, to: `{{input.name}}@${DOMAIN}` }, 'FLOW_MAIL_OPTIONS_INVALID'],
    ])('refuses %s', async (_name, options, code) => {
      await refused(code, options, { input: { name: 'ann' } });
      expect(await ledger()).toEqual([]);
    });
  });

  describe('recipients', () => {
    it('accepts constants and whole references, once per address', async () => {
      await setting(A, 'flowsMail', { allowedRecipients: ['ops@out.example', '@partner.example'] });
      const { out } = await run(
        { ...INLINE, to: [at('ann').toUpperCase(), '{{ input.list }}', '{{steps.previous.nope}}'].slice(0, 2) },
        { input: { list: ['ops@out.example', 'any@partner.example', at('ann')] } },
      );
      expect(out).toMatchObject({ recipients: 3 });
      expect([...sent[0]!.to].sort()).toEqual([at('ann'), 'any@partner.example', 'ops@out.example'].sort());
      expect(sent[0]).toMatchObject({ from: 'cms@site.example', cc: undefined, replyTo: undefined });
      expect(sent[0]!.headers).toBeUndefined();
    });

    it('one address outside the list refuses the whole send', async () => {
      await refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to: [at('ann'), 'stranger@else.example'] });
      await refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to: '{{input.body.email}}' }, { input: { body: { email: 'victim@else.example' } } });
    });

    it('a user of another site is not a user of this one', () =>
      refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to: at('bob') }));

    it.each([
      ['invited', { status: 'invited' }],
      ['suspended', { status: 'suspended' }],
      ['anonymous', { isAnonymous: true }],
    ])('an %s account does not make its address allowed', async (name, values) => {
      await addUser(A, name, values);
      await refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to: at(name) });
    });

    it('an @domain entry matches that domain exactly', async () => {
      await setting(A, 'flowsMail', { allowedRecipients: ['@ok.example'] });
      for (const to of ['a@evil-ok.example', 'a@sub.ok.example', 'a@ok.example.evil.test']) {
        await refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to });
      }
    });

    it.each([
      ['a header break', 'a@x.example\r\nBcc: v@ok.example'],
      ['a trailing line break', 'a@ok.example\r\n'],
      ['a list', 'v@x.example,a@ok.example'],
      ['a list with a semicolon', 'v@x.example;a@ok.example'],
      ['a display name', '"A" <v@x.example>, a@ok.example'],
      ['a missing value', undefined],
      ['an object', { toString: 'a@ok.example' }],
    ])('refuses %s even on an allowed domain', async (_name, value) => {
      await setting(A, 'flowsMail', { allowedRecipients: ['@ok.example'] });
      await refused('FLOW_MAIL_RECIPIENT_INVALID', { ...INLINE, to: '{{input.to}}' }, { input: { to: value } });
    });

    // @covers flows-reliability 4.6
    it('takes an address of 254 characters and refuses one of 255', async () => {
      await setting(A, 'flowsMail', { allowedRecipients: ['@ok.example', `@${'d'.repeat(60)}.${'d'.repeat(60)}.${'d'.repeat(60)}.example`] });
      const domain = `${'d'.repeat(60)}.${'d'.repeat(60)}.${'d'.repeat(60)}.example`;
      const address = (length: number) => `${'a'.repeat(length - domain.length - 1)}@${domain}`;
      expect([address(254).length, address(255).length]).toEqual([254, 255]);
      expect((await run({ ...INLINE, to: address(254) })).out).toMatchObject({ sent: true, recipients: 1 });
      expect(sent[0]!.to).toEqual([address(254)]);
      await refused('FLOW_MAIL_RECIPIENT_INVALID', { ...INLINE, to: '{{input.to}}' }, { input: { to: address(255) } });
    });

    it('caps the recipients of one send', async () => {
      await setting(A, 'flowsMail', { allowedRecipients: ['@ok.example'], maxRecipientsPerSend: 2 });
      await refused('FLOW_MAIL_TOO_MANY_RECIPIENTS', { ...INLINE, to: ['a@ok.example', 'b@ok.example', 'c@ok.example'] });
    });

    it('skips suppressed addresses, and sends nothing when none is left', async () => {
      await addUser(A, 'cat');
      await db.insert(emailSuppressions).values([{ siteId: A, emailLower: at('cat') }, { siteId: B, emailLower: at('ann') }]);
      expect((await run({ ...INLINE, to: [at('ann'), at('cat')] })).out).toEqual({ sent: true, queued: true, recipients: 1, suppressed: 1 });
      expect(sent[0]!.to).toEqual([at('ann')]);
      const none = await run({ ...INLINE, to: at('cat') });
      expect(none.result.status).toBe('success');
      expect(none.out).toEqual({ sent: false, queued: false, skipped: true, code: 'FLOW_MAIL_ALL_SUPPRESSED' });
      expect(sent).toHaveLength(1);
    });
  });

  describe('content', () => {
    const HOSTILE = '<script>x</script>';
    const template = (siteId: string, values: Partial<typeof emailTemplates.$inferInsert> = {}) =>
      db.insert(emailTemplates).values({ siteId, key: 'notice', name: 'n', subject: 'S {{title}}', bodyHtml: '<p>{{title}}</p>', ...values });
    const vars = { title: { path: 'input.title' } };

    it('escapes run data, inline and in a template with a layout', async () => {
      await run({ to: at('ann'), subject: 'x', html: '<b>{{title}}</b>', variables: vars }, { input: { title: HOSTILE } });
      const [layout] = await db.insert(emailLayouts).values({ siteId: A, key: 'l', name: 'l', html: '<main>{{{content}}}</main><i>{{title}}</i>' }).returning();
      await template(A, { layoutId: layout!.id });
      await run({ to: at('ann'), templateKey: 'notice', variables: vars }, { input: { title: HOSTILE } });
      expect(sent[0]!.html).toBe('<b>&lt;script&gt;x&lt;/script&gt;</b>');
      expect(sent[1]!.html).toBe('<main><p>&lt;script&gt;x&lt;/script&gt;</p></main><i>&lt;script&gt;x&lt;/script&gt;</i>');
    });

    it('run data that looks like a template is text, also inside a layout', async () => {
      const [layout] = await db.insert(emailLayouts).values({ siteId: A, key: 'l', name: 'l', html: '<main>{{content}}</main>' }).returning();
      await template(A, { layoutId: layout!.id, bodyHtml: '{{title}}{{other}}' });
      const input = { title: '{{{ other }}}', other: HOSTILE };
      await run({ to: at('ann'), templateKey: 'notice', variables: { ...vars, other: { path: 'input.other' } } }, { input });
      expect(sent[0]!.html).not.toContain('<script>');
      expect(sent[0]!.html).toContain('{{{ other }}}');
    });

    it('refuses {{{ }}} for run data in every part; a constant of the author may use it', async () => {
      const raw = { ...INLINE, text: undefined, html: '{{{ title }}}', variables: vars };
      await refused('FLOW_MAIL_RAW_VARIABLE_REFUSED', { ...raw }, { input: { title: HOSTILE } });
      await refused('FLOW_MAIL_RAW_VARIABLE_REFUSED', { ...INLINE, subject: '{{{title}}}', variables: vars });
      const [layout] = await db.insert(emailLayouts).values({ siteId: A, key: 'l', name: 'l', html: '{{content}}{{{title}}}' }).returning();
      await template(A, { layoutId: layout!.id });
      await refused('FLOW_MAIL_RAW_VARIABLE_REFUSED', { to: at('ann'), templateKey: 'notice', variables: vars });
      expect((await run({ ...raw, variables: { title: '<b>ok</b>' } })).out).toMatchObject({ sent: true });
      expect(sent[0]!.html).toBe('<b>ok</b>');
    });

    it('bounds what one mail can grow to, and names what to change', async () => {
      // 40,000 placeholders over a 200,000-character value: more than one string can hold.
      const big = { ...INLINE, text: undefined, html: '{{t}}'.repeat(40_000), variables: { t: { path: 'input.title' } } };
      const started = Date.now();
      await refused('FLOW_MAIL_VARIABLE_TOO_LONG', big, { input: { title: 'x'.repeat(200_000) } });
      await refused('FLOW_MAIL_TOO_MANY_PLACEHOLDERS', big, { input: { title: 'x' } });
      expect(Date.now() - started).toBeLessThan(5_000);

      // Each within its own cap, too large together: 1,000 uses of a 10,000-character value.
      const within = { ...INLINE, text: undefined, html: '{{title}}'.repeat(FLOW_MAIL_PLACEHOLDERS_MAX), variables: vars };
      await refused('FLOW_MAIL_TOO_LARGE', within, { input: { title: 'x'.repeat(FLOW_MAIL_VARIABLE_MAX) } });
      // Bytes, not characters: this is under the limit counted in characters.
      await refused('FLOW_MAIL_TOO_LARGE', { ...within, html: '{{title}}'.repeat(30) }, { input: { title: '\u20ac'.repeat(FLOW_MAIL_VARIABLE_MAX) } });
      // A value the author typed is held to the same length as one read from the run.
      await refused('FLOW_MAIL_OPTIONS_INVALID', { ...INLINE, text: '{{title}}', variables: { title: 'x'.repeat(FLOW_MAIL_VARIABLE_MAX + 1) } });
      // A stored template and its layout count as well.
      const [layout] = await db.insert(emailLayouts).values({ siteId: A, key: 'l', name: 'l', html: '{{content}}'.repeat(40) }).returning();
      await template(A, { layoutId: layout!.id, bodyHtml: '{{title}}'.repeat(5) });
      await refused('FLOW_MAIL_TOO_LARGE', { to: at('ann'), templateKey: 'notice', variables: vars }, { input: { title: 'x'.repeat(FLOW_MAIL_VARIABLE_MAX) } });

      // Refused before the claim and the budget: no ledger row, nothing counted.
      expect(await ledger()).toEqual([]);
      // What fits is sent, at the size it was given.
      const fits = { ...within, html: '{{title}}'.repeat(20) };
      expect((await run(fits, { input: { title: 'x'.repeat(FLOW_MAIL_VARIABLE_MAX) } })).out).toMatchObject({ sent: true });
      expect(sent[0]!.html).toHaveLength(20 * FLOW_MAIL_VARIABLE_MAX);
      expect(new TextEncoder().encode([sent[0]!.html, sent[0]!.text, sent[0]!.subject].join('')).length).toBeLessThanOrEqual(FLOW_MAIL_MESSAGE_MAX_BYTES);
    });

    it('reads input and steps only, never env or a prototype', async () => {
      const paths = ['env.siteId', 'input.__proto__.x', 'input.constructor.name', 'input.toString', 'input.object'];
      const names = paths.map((_, i) => `v${i}`);
      await run({
        ...INLINE,
        text: `[${names.map((n) => `{{${n}}}`).join('')}{{constructor}}{{__proto__}}{{toString}}]`,
        variables: Object.fromEntries(paths.map((path, i) => [names[i], { path }])),
      }, { input: { object: { a: 1 } } });
      expect(sent[0]!.text).toBe('[]');
    });

    it('a line break in the subject cannot add a header', async () => {
      await run({ ...INLINE, subject: 'Hi {{title}}', variables: vars }, { input: { title: 'x\r\nBcc: v@else.example\u2028y' } });
      expect(sent[0]!.subject).toBe('Hi x Bcc: v@else.example y');
      await run({ ...INLINE, subject: '{{title}}', variables: vars }, { input: { title: 'x'.repeat(400) } });
      expect(sent[1]!.subject).toHaveLength(255);
    });

    it('uses only enabled templates and layouts of this site', async () => {
      await template(B);
      await refused('FLOW_MAIL_TEMPLATE_NOT_FOUND', { to: at('ann'), templateKey: 'notice' });
      const [foreign] = await db.insert(emailLayouts).values({ siteId: B, key: 'l', name: 'l', html: 'FOREIGN {{content}}' }).returning();
      await template(A, { layoutId: foreign!.id });
      await run({ to: at('ann'), templateKey: 'notice' });
      expect(sent[0]!.html).not.toContain('FOREIGN');
      await db.update(emailTemplates).set({ enabled: false }).where(eq(emailTemplates.siteId, A));
      await refused('FLOW_MAIL_TEMPLATE_DISABLED', { to: at('ann'), templateKey: 'notice' });
    });
  });

  describe('once, counted and audited', () => {
    it('the same run and node send once; another node is another mail', async () => {
      const env = { runId: 'run_same' };
      expect((await run(INLINE, { env })).out).toMatchObject({ sent: true });
      const again = await run(INLINE, { env });
      expect(again.out).toEqual({ sent: false, queued: false, duplicate: true, code: 'FLOW_MAIL_DUPLICATE' });
      expect(again.result.status).toBe('success');
      expect(sent).toHaveLength(1);
      expect(await ledger()).toHaveLength(1);
    });

    it('concurrent deliveries of one run send once', async () => {
      await Promise.all(Array.from({ length: 5 }, () => run(INLINE, { env: { runId: 'run_race' } })));
      expect(sent).toHaveLength(1);
    });

    it('end to end: redelivered event and manual jobs send one mail each', async () => {
      const graph = { entry: 'm', nodes: [{ id: 'm', key: 'mail', options: INLINE }] };
      const flow = await insertFlow(db, A, { triggerType: 'event', graph });
      const job = { siteId: A, flowId: flow.id, input: {}, dispatchId: 'd1' };
      for (let i = 0; i < 2; i++) await processFlowEventJob(db, job, undefined, { cache, email: email() });
      expect(sent).toHaveLength(1);
      const manual = await createPendingRun(db, { siteId: A, flowId: flow.id, input: {} });
      const runJob = { kind: 'flow' as const, siteId: A, runId: manual.id, flowId: flow.id, input: {} };
      for (let i = 0; i < 2; i++) await processFlowRunJob(db, runJob, undefined, {}, cache, email());
      expect(sent).toHaveLength(2);
      const runs = await db.select().from(flowRuns).where(eq(flowRuns.flowId, flow.id));
      expect(runs.map((r) => r.status)).toEqual(['success', 'success']);
      expect(JSON.stringify(runs)).not.toContain('@');
      expect((await ledger()).map((r) => [r.flowId, r.status])).toEqual([[flow.id, 'sent'], [flow.id, 'sent']]);
    });

    it('stops at the hourly limit of a flow and the daily limit of a site, per site', async () => {
      await setting(A, 'flowsMail', { perFlowRecipientsPerHour: 2 });
      for (let i = 0; i < 2; i++) await run(INLINE);
      await refused('FLOW_MAIL_BUDGET_EXCEEDED', INLINE);
      expect((await run(INLINE, { env: { flowId: 'other_flow' } })).out).toMatchObject({ sent: true });
      await setting(A, 'flowsMail', { recipientsPerDay: 3 });
      await refused('FLOW_MAIL_BUDGET_EXCEEDED', INLINE, { env: { flowId: 'third_flow' } });
      await setting(B, 'flowsMail', { recipientsPerDay: 1, perFlowRecipientsPerHour: 1 });
      expect((await run({ ...INLINE, to: at('bob') }, { env: { siteId: B } })).out).toMatchObject({ sent: true });
      expect((await ledger()).filter((r) => r.status === 'refused').map((r) => r.error)).toEqual(['FLOW_MAIL_BUDGET_EXCEEDED', 'FLOW_MAIL_BUDGET_EXCEEDED']);
    });

    it('the deployment limit holds whatever the site stored', async () => {
      await setting(A, 'flowsMail', { perFlowRecipientsPerHour: 99 });
      const env = { processEnv: { FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR: '1' } };
      expect((await run(INLINE, { env })).out).toMatchObject({ sent: true });
      await refused('FLOW_MAIL_BUDGET_EXCEEDED', INLINE, { env });
    });

    it('a duplicate takes nothing from the budget', async () => {
      await setting(A, 'flowsMail', { perFlowRecipientsPerHour: 2 });
      for (let i = 0; i < 3; i++) await run(INLINE, { env: { runId: 'run_dup' } });
      expect((await run(INLINE)).out).toMatchObject({ sent: true });
    });

    it('sends nothing when recipients cannot be counted', async () => {
      await refused('FLOW_MAIL_QUOTA_UNAVAILABLE', INLINE, { env: { cache: undefined } });
      const down = Object.assign(new MemoryCacheProvider(), { increment: async () => { throw new Error('redis down'); } });
      await refused('FLOW_MAIL_QUOTA_UNAVAILABLE', INLINE, { env: { cache: down } });
    });

    it('a failed delivery is recorded without the provider text, not refunded and not retried', async () => {
      await setting(A, 'flowsMail', { perFlowRecipientsPerHour: 1 });
      failWith = `550 no such user ${at('ann')}`;
      const env = { runId: 'run_fail' };
      const failed = await run(INLINE, { env });
      expect(failed.error).toMatch(/^FLOW_MAIL_DELIVERY_FAILED: /);
      expect((await run(INLINE, { env })).out).toMatchObject({ duplicate: true });
      expect(sent).toHaveLength(1);
      const rows = await ledger();
      expect(rows).toEqual([expect.objectContaining({ status: 'failed', error: 'FLOW_MAIL_DELIVERY_FAILED {"transport":"smtp","retryable":true}' })]);
      const events = await audits();
      expect(events.map((e) => e.event)).toEqual(['flow_mail_failed']);
      for (const trace of [failed.result, rows, events]) {
        // Not a bare "550": the traces hold timestamps, whose milliseconds can be 550.
        expect(JSON.stringify(trace)).not.toMatch(/@|no such user/);
      }
      failWith = null;
      await refused('FLOW_MAIL_BUDGET_EXCEEDED', INLINE);
    });

    it('a database error does not put an address into the run', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const broken = new Proxy(db, {
        get: (target, key) => (key === 'insert' ? () => { throw new Error(`params: ${at('ann')}`); } : Reflect.get(target, key)),
      });
      await refused('FLOW_MAIL_UNAVAILABLE', INLINE, { env: { db: broken } });
      expect(JSON.stringify(log.mock.calls.filter((c) => String(c[0]).includes('flow-mail')))).not.toContain('@');
      log.mockRestore();
    });

    it('audits what happened with counts and ids, never an address or the text', async () => {
      const ok = await run({ ...INLINE, subject: 'Secret subject' }, { env: { runId: 'run_ok' } });
      await refused('FLOW_MAIL_RECIPIENT_NOT_ALLOWED', { ...INLINE, to: at('bob') });
      const events = await audits();
      expect(events.map((e) => e.event).sort()).toEqual(['flow_mail_refused', 'flow_mail_sent']);
      expect(events.find((e) => e.event === 'flow_mail_sent')!.metadata)
        .toEqual({ flowId, runId: 'run_ok', nodeId: 'm', recipients: 1, suppressed: 0, templateKey: null });
      for (const trace of [ok.result, events, await ledger()]) expect(JSON.stringify(trace)).not.toMatch(/@|Secret/);
      expect(events.every((e) => e.actorEmail === null && e.targetEmail === null)).toBe(true);
    });

    it('a webhook run can count recipients: the trigger passes the cache', async () => {
      const flow = await insertFlow(db, A, {
        triggerType: 'webhook', triggerOptions: { token: 'tok' }, graph: { entry: 'm', nodes: [{ id: 'm', key: 'mail', options: INLINE }] },
      });
      const spy = vi.spyOn(EmailService, 'fromEnv').mockReturnValue(email());
      const api = flowsApp(db, A, { runtime: { cache } });
      const res = await api('POST', `/${flow.id}/trigger`, {}, { 'x-flow-token': 'tok' });
      spy.mockRestore();
      expect(res.body.data?.status, JSON.stringify(res.body)).toBe('success');
      expect(sent).toHaveLength(1);
    });
  });

  it('keeps both sites apart in the ledger', async () => {
    await run(INLINE, { env: { runId: 'run_x' } });
    await run({ ...INLINE, to: at('bob') }, { env: { runId: 'run_x', siteId: B } });
    expect(sent).toHaveLength(2);
    expect(await db.select().from(flowMailSends).where(inArray(flowMailSends.siteId, SITES))).toHaveLength(2);
  });
});
