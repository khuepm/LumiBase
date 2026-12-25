import type { Database } from '@lumibase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { SiteDoctorError } from '../errors';
import { defineDoctorSources, DOCTOR_SOURCES } from '../sources/registry';
import type { DoctorSourceDefinition, SourceFinding } from '../sources/types';
import { breakSite, cleanSites, doctorFor, dropDoctorSites, insertDrifts, insertIntent, store, switchOn } from './doctor-harness';

const A = 'site_doctor_rep_a';

describe.skipIf(!hasDbIntegrationUrl)('SiteDoctorService.report', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('site-doctor-report');
  });
  beforeEach(async () => cleanSites(db, [A]));
  afterAll(async () => dropDoctorSites(db, [A]));

  const codes = (findings: readonly { code: string }[]) => findings.map((f) => f.code);
  const withSource = (over: Partial<DoctorSourceDefinition>) =>
    defineDoctorSources([...DOCTOR_SOURCES.sources, { id: 'module:thing', audience: 'site', codes: {}, collect: async () => [], ...over }]);
  const bad = (over: Partial<SourceFinding> = {}): SourceFinding => ({ code: 'THING_BAD', severity: 'warning', message: 'm', check: 'thing', ...over });
  const THING = { THING_BAD: { nextStep: { actor: 'operator', hint: 'spec hint' }, dataKeys: ['count'] } } as const;

  it('an empty site without providers: what is missing, nothing about flows or forms', async () => {
    const report = await doctorFor(db, A).report();
    expect(report).toMatchObject({ ok: true, complete: true, alerts: { enabled: false, open: 0, lastSweepAt: null }, slo: { rows: [], threshold: 90, truncated: false } });
    expect(codes(report.findings)).toEqual(expect.arrayContaining(['LLM_ECHO_ONLY', 'EMAIL_TRANSPORT_MISSING']));
    expect(report.findings.filter((f) => f.source === 'flows' || f.source === 'forms' || f.source === 'intents')).toEqual([]);
    expect(report.capabilities.map((c) => c.capability).sort()).toEqual(['cache', 'email', 'llm', 'queue', 'search', 'storage']);
  });

  it('a broken site: findings of every source, each with a next step, in a stable order with stable ids', async () => {
    await breakSite(db, A);
    const env = await switchOn(db, A, 'forms', 'flows.mail');
    const doctor = doctorFor(db, A, { env });
    const report = await doctor.report();
    expect(report.ok).toBe(false);
    expect(new Set(report.findings.map((f) => f.source.split(':')[0]))).toEqual(new Set(['feature', 'flows', 'intents', 'platform']));
    expect(report.findings.every((f) => f.nextStep.hint !== '')).toBe(true);
    const order = report.findings.map((f) => ['blocker', 'warning', 'info'].indexOf(f.severity));
    expect(order).toEqual([...order].sort());
    const ids = report.findings.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect((await doctor.report()).findings.map((f) => f.id)).toEqual(ids);
    expect(JSON.stringify(report.findings)).not.toContain('canary');
  });

  it('reports what the catalog and a doctor both see once, with the catalog\'s words', async () => {
    await breakSite(db, A);
    const env = await switchOn(db, A, 'forms', 'flows.mail');
    const { findings } = await doctorFor(db, A, { env, runtime: undefined }).report();
    for (const code of ['MAIL_LEGACY_NODE', 'CONDITION_LEGACY', 'FLOW_MAIL_QUOTA_UNAVAILABLE', 'CHALLENGE_NOT_CONFIGURED', 'EMAIL_NOT_CONFIGURED', 'ENCRYPTION_UNAVAILABLE', 'FORMS_ROUTING_BACKLOG']) {
      const same = findings.filter((f) => f.code === code);
      expect(same.map((f) => f.source), code).toEqual([expect.stringMatching(/^feature:/)]);
    }
    expect(findings.find((f) => f.code === 'CONDITION_LEGACY')).toMatchObject({
      id: 'flows:CONDITION_LEGACY', data: { flows: 1, nodes: 1 }, nextStep: { actor: 'agent', skill: 'updateFlow', hint: expect.stringContaining('checkFlows') },
    });
  });

  it('leaves out how the deployment sends mail while no flow may send any', async () => {
    const mail = (findings: readonly { source: string; check: string }[]) => findings.filter((f) => f.source === 'flows').map((f) => f.check);
    expect(mail((await doctorFor(db, A).report()).findings)).toEqual([]);
    const env = await switchOn(db, A, 'flows.mail');
    expect(mail((await doctorFor(db, A, { env }).report()).findings)).toEqual(expect.arrayContaining(['flows.mail.transport', 'flows.mail.from']));
  });

  it('intents: breached, unknown and stopped ones', async () => {
    const semantic = { rules: [{ type: 'semantic' }] };
    const low = await insertIntent(db, A);
    await insertDrifts(db, A, low, { open: 1, resolved: 1 });
    const stopped = await insertIntent(db, A, { status: 'error' });
    await insertDrifts(db, A, stopped, { open: 1 });
    const paused = await insertIntent(db, A, { status: 'paused' });
    await insertDrifts(db, A, paused, { open: 1 });
    await insertIntent(db, A, semantic);
    await insertIntent(db, A, semantic);
    const partial = await insertIntent(db, A);
    await insertDrifts(db, A, partial, { resolved: 1, unevaluated: 1 });
    const found = (await doctorFor(db, A).report()).findings.filter((f) => f.source === 'intents');
    expect(found.map((f) => [f.id, f.severity, f.data]).sort()).toEqual([
      [`intents:INTENT_IN_ERROR:${stopped}`, 'warning', { intentId: stopped }],
      [`intents:INTENT_SLO_BREACHED:${low}`, 'warning', { intentId: low, health: 50, threshold: 90, open: 1 }],
      [`intents:INTENT_SLO_BREACHED:${stopped}`, 'warning', { intentId: stopped, health: 0, threshold: 90, open: 1 }],
      ['intents:INTENT_SLO_PARTIAL', 'info', { count: 1 }],
      ['intents:INTENT_SLO_UNKNOWN', 'info', { count: 2 }],
    ].sort());
    await store(db, A, 'siteDoctor', { sloThreshold: 40, mutedCodes: ['INTENT_IN_ERROR'] });
    const after = (await doctorFor(db, A).report()).findings.filter((f) => f.source === 'intents' && f.severity === 'warning');
    expect(after.map((f) => [f.id, f.muted]).sort()).toEqual([
      [`intents:INTENT_IN_ERROR:${stopped}`, true], [`intents:INTENT_SLO_BREACHED:${stopped}`, undefined],
    ]);
  });

  it.each(DOCTOR_SOURCES.sources.map((s) => s.id))('a failing %s source is one finding; the others still count', async (id) => {
    const env = await switchOn(db, A, 'forms');
    const broken = defineDoctorSources(DOCTOR_SOURCES.sources.map((s) => (s.id === id ? { ...s, collect: async () => { throw new Error('secret host db.internal'); } } : s)));
    const { report, incompleteAreas } = await doctorFor(db, A, { env, registry: broken }).inspect();
    expect(report).toMatchObject({ ok: false, complete: false });
    expect(report.findings.filter((f) => f.code === 'CHECK_ERROR')).toMatchObject([{ id: `${id}:CHECK_ERROR:${id}.collect`, severity: 'warning', source: id, data: { reason: 'error' } }]);
    expect(report.findings.length).toBeGreaterThan(1);
    expect(JSON.stringify(report)).not.toContain('db.internal');
    expect(incompleteAreas.has(id)).toBe(true);
    // Nobody looked at any feature when the catalog failed.
    expect(incompleteAreas.has('content-os-mcp')).toBe(id === 'catalog');
    expect(report).not.toHaveProperty('incompleteAreas');
  });

  it('a source that hangs, writes or reports too much', async () => {
    const run = (over: Partial<DoctorSourceDefinition>) => doctorFor(db, A, { registry: withSource({ codes: THING, ...over }) }).inspect();
    const mine = (r: Awaited<ReturnType<typeof run>>) => r.report.findings.filter((f) => f.source === 'module:thing');
    const hung = await run({ limitMs: 100, collect: () => new Promise(() => {}) });
    expect(mine(hung)).toMatchObject([{ code: 'CHECK_ERROR', data: { reason: 'timeout' } }]);
    const wrote = await run({ collect: async (ctx) => { await store(ctx.db, A, 'written', {}); return []; } });
    expect(mine(wrote)).toMatchObject([{ code: 'CHECK_ERROR', data: { reason: 'error' } }]);
    const many = await run({ collect: async () => Array.from({ length: 51 }, (_, i) => bad({ target: `t${i}` })) });
    expect(mine(many)).toHaveLength(51);
    expect(mine(many).filter((f) => f.code === 'CHECK_ERROR')).toMatchObject([{ data: { reason: 'truncated' } }]);
    expect([many.report.complete, [...many.incompleteAreas]]).toEqual([false, ['module:thing']]);
    const off = await run({ applies: async () => false, collect: async () => [bad()] });
    expect([mine(off), off.report.complete]).toEqual([[], true]);
  });

  it('lets out only the data a code declares, and nothing of a code nobody declared', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = withSource({
      codes: THING,
      collect: async () => [
        bad({ data: { count: 2, title: 'canary' }, remediation: { actor: 'site_admin', hint: 'own hint' } }),
        bad({ code: 'NOBODY_KNOWS', data: { title: 'canary' }, remediation: { actor: 'agent', hint: 'canary' } }),
      ],
    });
    const { findings } = await doctorFor(db, A, { registry }).report();
    expect(findings.filter((f) => f.source === 'module:thing')).toEqual([
      { id: 'module:thing:NOBODY_KNOWS', source: 'module:thing', code: 'NOBODY_KNOWS', severity: 'warning', message: 'm', check: 'thing', nextStep: { actor: 'operator', hint: 'Report this finding code to the maintainers.' } },
      { id: 'module:thing:THING_BAD', source: 'module:thing', code: 'THING_BAD', severity: 'warning', message: 'm', check: 'thing', data: { count: 2 }, nextStep: { actor: 'site_admin', hint: 'own hint' } },
    ]);
    expect(warn).toHaveBeenCalledWith('[site-doctor] unknown finding code', { source: 'module:thing', code: 'NOBODY_KNOWS' });
    warn.mockRestore();
  });

  it('never runs an operator source for a site', async () => {
    const collect = vi.fn(async () => [bad({ code: 'OP_CANARY' })]);
    const report = await doctorFor(db, A, { registry: withSource({ audience: 'operator', collect }) }).report();
    expect(collect).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain('OP_CANARY');
  });

  it('refuses instead of reporting nothing when the database of the site is gone', async () => {
    const dead = { transaction: async () => { throw new Error('connect ECONNREFUSED db.internal'); } } as unknown as Database;
    const failure = await doctorFor(dead, A, { systemDb: db }).report().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(SiteDoctorError);
    expect(failure).toMatchObject({ code: 'SITE_DOCTOR_UNAVAILABLE', status: 503 });
    expect(String(failure)).not.toContain('db.internal');
  });
});
