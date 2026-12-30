import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { flowMailSends, flowRevisions, flowRuns, flows, settings, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, flowsApp, insertFlow, resetSites } from '../../__tests__/helpers/flows-db';
import { featureDescriptor } from '../../modules/flows/feature.descriptor';
import type { FeatureCheckContext } from '../../modules/feature-catalog/types';
import { RELEASE_FLAGS } from '../../modules/release-flags/registry';
import { rememberReleaseEnv } from '../../modules/release-flags/gate';
import { forgetEnvironmentSite } from '../../services/environments/isolation';
import { runFlow, type FlowGraph } from '../../services/flow-service';

/** `GET /flows/doctor` and `POST /flows/:id/upgrade` (E06, Req 3, 8) on real Postgres. */

const SITES = ['site_fdoc_a', 'site_fdoc_b'];
const A = SITES[0]!;
const B = SITES[1]!;
const MAIL_ENV = { LUMIBASE_SMTP_URL: 'smtp://localhost:1', LUMIBASE_MAIL_FROM: 'cms@site.example' };
const HOURS = 3_600_000;

/** The graph of design §1.2: the editor drew NO → B and stored it as `onError`. */
const legacyGraph = (path = 'input.ok') => ({
  entry: 'c',
  nodes: [
    { id: 'c', key: 'condition', options: { path, op: 'eq', value: true }, next: 'A', onError: 'B' },
    { id: 'A', key: 'transform', options: { set: { went: 'A' } } },
    { id: 'B', key: 'transform', options: { set: { went: 'B' } } },
  ],
});

describe.skipIf(!hasDbIntegrationUrl)('flows doctor and upgrade — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('flow-doctor');
  });
  afterAll(async () => {
    rememberReleaseEnv(null);
    await dropSites(db, SITES);
  });
  beforeEach(async () => {
    await resetSites(db, SITES);
    SITES.forEach(forgetEnvironmentSite);
    rememberReleaseEnv({});
  });

  const doctor = async (siteId = A, env: Record<string, unknown> = MAIL_ENV, runtime: Record<string, unknown> = { cache: new MemoryCacheProvider() }) => {
    const { status, body } = await flowsApp(db, siteId, { env, runtime })('GET', '/doctor');
    expect(status, JSON.stringify(body)).toBe(200);
    const check = (id: string) => (body.data.checks as Array<{ id: string }>).find((c) => c.id === id) as Record<string, unknown>;
    return { report: body.data, check };
  };
  const enableMail = async () => {
    rememberReleaseEnv({ LUMIBASE_RELEASE_FLAGS: 'flows.mail=on' });
    await db.insert(settings).values({ siteId: A, key: 'release.flags', value: { 'flows.mail': true } });
  };

  it('a healthy site: everything passes, mail is off and that is not a failure', async () => {
    await insertFlow(db, A);
    const { report } = await doctor();
    expect(report.ok).toBe(true);
    expect(report.upgrade).toEqual({ flows: [], truncated: false });
    expect(Object.fromEntries(report.checks.map((c: { id: string; status: string }) => [c.id, c.status]))).toEqual({
      'mail.flag': 'off', 'mail.environment': 'pass', 'mail.transport': 'pass', 'mail.from': 'pass', 'mail.quota': 'pass',
      'mail.policy': 'pass', 'schema.tables': 'pass', 'mail.unfinished': 'pass', 'mail.legacyNodes': 'pass',
      'upgrade.conditions': 'pass', 'runs.stale': 'pass',
    });
  });

  it('says who can switch mail on', async () => {
    expect((await doctor()).check('mail.flag')).toMatchObject({ code: 'FLOW_MAIL_DISABLED', detail: { released: false, changeableBy: 'operator' } });
    rememberReleaseEnv({ LUMIBASE_RELEASE_FLAGS: 'flows.mail=on' });
    expect((await doctor()).check('mail.flag')).toMatchObject({ status: 'off', detail: { released: true, siteEnabled: false, changeableBy: 'site-admin' } });
    await enableMail();
    expect((await doctor()).check('mail.flag')).toMatchObject({ status: 'pass', detail: { siteEnabled: true } });
  });

  it('a missing transport or cache warns while mail is off and fails once it is on', async () => {
    const off = await doctor(A, {}, {});
    expect(off.report.ok).toBe(true);
    expect(off.check('mail.transport')).toMatchObject({ status: 'warn', code: 'FLOW_MAIL_NOT_CONFIGURED' });
    expect(off.check('mail.from')).toMatchObject({ status: 'warn', code: 'FLOW_MAIL_FROM_DEFAULT' });
    await enableMail();
    const on = await doctor(A, {}, {});
    expect(on.report.ok).toBe(false);
    expect(on.check('mail.transport').status).toBe('fail');
    expect(on.check('mail.quota')).toMatchObject({ status: 'fail', code: 'FLOW_MAIL_QUOTA_UNAVAILABLE' });
  });

  it('reports policy, environment, old mail steps, stuck runs and unconfirmed mail, without site data', async () => {
    await db.insert(settings).values([
      { siteId: A, key: 'flowsMail', value: { recipientsPerDay: 'many', allowedRecipients: ['ops@out.example'] } },
      { siteId: A, key: 'environment.origin', value: { originSiteId: B } },
    ]);
    const mail = { entry: 'm', nodes: [{ id: 'm', key: 'mail', options: { to: 'x@y.example', subject: 's' } }] };
    const flow = await insertFlow(db, A, { graph: mail });
    await insertFlow(db, A, { graph: mail, status: 'draft' });
    const old = new Date(Date.now() - 5 * HOURS);
    await db.insert(flowRuns).values([
      { siteId: A, flowId: flow.id, status: 'running', startedAt: old, createdAt: old },
      { siteId: A, flowId: flow.id, status: 'running', startedAt: new Date() },
      { siteId: A, flowId: flow.id, status: 'pending', createdAt: old },
    ]);
    const send = { siteId: A, flowId: flow.id, nodeId: 'm', recipientCount: 1, recipientsHash: 'h' };
    await db.insert(flowMailSends).values([{ ...send, runId: 'r1', createdAt: old }, { ...send, runId: 'r2' }, { ...send, runId: 'r3', status: 'sent', createdAt: old }]);

    const { report, check } = await doctor();
    expect(check('mail.policy')).toMatchObject({ status: 'warn', code: 'FLOW_MAIL_POLICY_INVALID', detail: { allowedRecipients: 1, recipientsPerDay: 0 } });
    expect(check('mail.environment')).toMatchObject({ status: 'warn', code: 'FLOW_MAIL_ENVIRONMENT' });
    expect(check('mail.legacyNodes')).toMatchObject({ status: 'warn', detail: { flows: 1, nodes: 1 } });
    expect(check('runs.stale')).toMatchObject({ status: 'warn', detail: { running: 1, pending: 1 } });
    expect(check('mail.unfinished')).toMatchObject({ status: 'warn', detail: { sending: 1 } });
    expect(JSON.stringify(report)).not.toContain('@');

    // The other site sees none of it.
    expect((await doctor(B)).report).toMatchObject({ ok: true, upgrade: { flows: [] } });
    expect((await doctor(B)).report.checks.filter((c: { status: string }) => c.status === 'warn')).toEqual([]);
  });

  it('describes a legacy condition and what each choice would do', async () => {
    const flow = await insertFlow(db, A, { name: 'Old', graph: legacyGraph() });
    await insertFlow(db, B, { graph: legacyGraph() });
    const { report, check } = await doctor();
    expect(check('upgrade.conditions')).toMatchObject({ status: 'warn', detail: { flows: 1, nodes: 1 } });
    expect(report.upgrade.flows).toEqual([
      expect.objectContaining({ id: flow.id, name: 'Old', status: 'active', updatedAt: flow.updatedAt.toISOString() }),
    ]);
    expect(report.upgrade.flows[0].findings[0]).toMatchObject({
      code: 'CONDITION_LEGACY_NO_EDGE', nodeId: 'c', pathValid: true, today: { onTrue: 'A', onFalse: 'A', onThrow: 'B' },
    });
    expect(Object.keys(report.upgrade.flows[0].findings[0].actions).sort()).toEqual(['end-on-false', 'error-edge', 'no-branch']);
  });

  const went = async (graph: unknown, ok: boolean) => {
    const { steps } = await runFlow(graph as FlowGraph, { ok }, { db, siteId: A });
    return ['A', 'B'].filter((id) => steps[id] !== undefined).join('');
  };
  const stored = async (id: string) => (await db.select().from(flows).where(eq(flows.id, id)))[0]!;

  it('runs a flow nobody upgraded exactly as before (D7)', async () => {
    const flow = await insertFlow(db, A, { graph: legacyGraph() });
    await doctor();
    expect((await stored(flow.id)).graph).toEqual(legacyGraph());
    expect([await went(flow.graph, true), await went(flow.graph, false)]).toEqual(['A', 'A']);
  });

  it('applies the stated choice, keeps the state before, and the false branch then runs', async () => {
    const flow = await insertFlow(db, A, { graph: legacyGraph() });
    const api = flowsApp(db, A, { userId: undefined });
    const base = { baseUpdatedAt: flow.updatedAt.toISOString() };
    const res = await api('POST', `/${flow.id}/upgrade`, { ...base, choices: [{ nodeId: 'c', action: 'no-branch' }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { graph } = await stored(flow.id);
    expect([await went(graph, true), await went(graph, false)]).toEqual(['A', 'B']);
    const [revision] = await db.select().from(flowRevisions).where(eq(flowRevisions.id, res.body.data.revisionId));
    expect(revision).toMatchObject({ flowId: flow.id, reason: 'upgrade', snapshot: { graph: legacyGraph() } });
    // A second writer with the old version changes nothing.
    const late = await api('POST', `/${flow.id}/upgrade`, { ...base, choices: [{ nodeId: 'c', action: 'error-edge' }] });
    expect([late.status, late.body.errors[0].code]).toEqual([409, 'FLOW_VERSION_CONFLICT']);
  });

  it('refuses a choice that does not apply, a missing version and another site, and writes nothing', async () => {
    const flow = await insertFlow(db, A, { graph: legacyGraph('env.secret') });
    const api = flowsApp(db, A);
    const baseUpdatedAt = flow.updatedAt.toISOString();
    const choices = [{ nodeId: 'c', action: 'no-branch' }];
    const wrong = await api('POST', `/${flow.id}/upgrade`, { baseUpdatedAt, choices });
    expect([wrong.status, wrong.body.errors[0]]).toEqual([400, expect.objectContaining({ code: 'FLOW_UPGRADE_CHOICE_INVALID', nodeId: 'c' })]);
    expect((await api('POST', `/${flow.id}/upgrade`, { choices })).status).toBe(400);
    expect((await api('POST', `/${flow.id}/upgrade`, { baseUpdatedAt, choices: [] })).status).toBe(400);
    expect((await flowsApp(db, B)('POST', `/${flow.id}/upgrade`, { baseUpdatedAt, choices: [{ nodeId: 'c', action: 'error-edge' }] })).status).toBe(404);
    expect((await stored(flow.id)).graph).toEqual(legacyGraph('env.secret'));
    expect(await db.select().from(flowRevisions).where(and(eq(flowRevisions.siteId, A), eq(flowRevisions.flowId, flow.id)))).toEqual([]);
  });

  it('is for admins', async () => {
    const flow = await insertFlow(db, A, { graph: legacyGraph() });
    const api = flowsApp(db, A, { roles: ['editor'] });
    expect((await api('GET', '/doctor')).status).toBe(403);
    expect((await api('POST', `/${flow.id}/upgrade`, { baseUpdatedAt: flow.updatedAt.toISOString(), choices: [{ nodeId: 'c', action: 'no-branch' }] })).status).toBe(403);
  });

  describe('feature descriptor', () => {
    const findings = async (phase: 'preflight' | 'verify', on: boolean, provided = true) => {
      const ctx = {
        siteId: A, db, phase, flags: new Map(), config: {}, proposed: { 'flows.mail': on },
        hasEnv: () => provided, hasProvider: async () => provided, now: new Date(),
      } as unknown as FeatureCheckContext;
      const out: string[] = [];
      for (const check of featureDescriptor.checks.filter((c) => c.phases.includes(phase))) {
        const outcome = await check.run(ctx);
        if (outcome.status !== 'pass') out.push(`${outcome.status}:${outcome.code}`);
      }
      return out;
    };

    it('names a declared flag and shares the codes of the doctor', async () => {
      for (const flag of featureDescriptor.subFlags ?? []) expect(RELEASE_FLAGS.has(flag)).toBe(true);
      expect(await findings('preflight', true)).toEqual([]);
      expect(await findings('verify', true)).toEqual([]);
      await insertFlow(db, A, { graph: { entry: 'm', nodes: [{ id: 'm', key: 'mail', options: { to: 'a' } }] } });
      await insertFlow(db, B, { graph: legacyGraph() });
      expect(await findings('preflight', true, false)).toEqual(['warn:FLOW_MAIL_TRANSPORT_UNCONFIRMED', 'fail:FLOW_MAIL_QUOTA_UNAVAILABLE', 'warn:MAIL_LEGACY_NODE']);
      expect(await findings('preflight', false, false)).toEqual(['warn:MAIL_LEGACY_NODE']);
      await insertFlow(db, A, { graph: legacyGraph() });
      expect(await findings('verify', true)).toEqual(['warn:MAIL_LEGACY_NODE', 'warn:CONDITION_LEGACY']);
    });
  });
});
