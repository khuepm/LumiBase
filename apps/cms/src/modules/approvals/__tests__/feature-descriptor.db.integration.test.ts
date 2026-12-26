import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { agentApprovals, agentGoals, agentRuns, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { ApprovalPolicyService } from '../../../services/approval-policy-service';
import { featureCatalogRouter } from '../../feature-catalog';
import { featureDescriptor } from '../feature.descriptor';

/** The `approvals` feature as the catalog answers it (E01 Req 1.7, E02). */

const A = 'site_appr_feature_a', B = 'site_appr_feature_b';
const FEATURE = '/system/feature-catalog/features/approvals';
const MINUTE = 60_000;
type Json = { data: any; errors?: { code: string; meta?: any }[] };

describe('the approvals feature descriptor', () => {
  // @covers feature-lifecycle 1.7
  it('says where the deadline is changed, and does not offer to change it itself', () => {
    expect(featureDescriptor.config).toEqual([]);
    for (const place of ['Mission Control', 'PUT /api/v1/agent/approvals/policy', 'setApprovalTtl']) {
      expect(featureDescriptor.description).toContain(place);
    }
  });

  it('has no switch, and a docs page with a runbook in both languages', () => {
    expect(featureDescriptor.flag).toBeUndefined();
    expect(featureDescriptor.subFlags).toBeUndefined();
    for (const locale of ['en', 'vi']) {
      const page = readFileSync(resolve(__dirname, '../../../../../../docs', locale, featureDescriptor.docs), 'utf8');
      expect(page, locale).toContain('`setApprovalTtl`');
      expect(page, locale).toMatch(/^#### (Agent runbook|Runbook cho agent)/m);
    }
  });
});

describe.skipIf(!hasDbIntegrationUrl)('the approvals feature on a site', () => {
  let db: Database, userId = '';
  const person = (): AuthPrincipal => ({ type: 'user', userId, roles: ['admin'], raw: { dev: true } });

  async function call(auth: AuthPrincipal, method: string, path: string, body?: unknown) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', A);
      c.set('auth', auth);
      c.set('runtime', { cache: new MemoryCacheProvider(), runtime: 'docker' } as never);
      await next();
    });
    app.route('/system/feature-catalog', featureCatalogRouter);
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, {});
    return { status: res.status, body: (await res.json()) as Json };
  }
  const verify = async () => (await call(person(), 'GET', `${FEATURE}/verify`)).body.data.findings as Record<string, unknown>[];
  const park = async (siteId: string, overdueMinutes: number) => {
    const [goal] = await db.insert(agentGoals).values({ siteId, title: 'g' }).returning();
    const [run] = await db.insert(agentRuns).values({ siteId, goalId: goal!.id, agentName: 'a', status: 'awaiting_approval' }).returning();
    await db.insert(agentApprovals).values({
      siteId, runId: run!.id, subjectType: 'tool_call', subjectId: 't', expiresAt: new Date(Date.now() - overdueMinutes * MINUTE),
    });
  };

  beforeAll(async () => {
    db = await connectDbIntegration('approvals-feature');
    const organizationId = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')` as never;
    await db.insert(sites).values([A, B].map((id) => ({ id, name: id, organizationId }))).onConflictDoNothing();
    userId = (await db.insert(users).values({ email: 'approvals-feature@example.test', status: 'active' }).returning({ id: users.id }))[0]!.id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    await db.delete(users).where(eq(users.id, userId));
  });
  beforeEach(async () => {
    for (const table of [agentApprovals, settings]) await db.delete(table).where(inArray(table.siteId, [A, B]));
  });

  it('is listed as always on, without problems', async () => {
    const { body } = await call(person(), 'GET', FEATURE);
    expect(body.data).toMatchObject({ key: 'approvals', enabled: true, config: [] });
    expect(await verify()).toEqual([]);
  });

  it('reports an expiry sweep that does not run, for this site only', async () => {
    await park(A, 14);
    await park(B, 16);
    expect(await verify()).toEqual([]);
    await park(A, 16);
    await park(A, 60);
    const [finding, ...rest] = await verify();
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      check: 'expirySweep', code: 'APPROVAL_SWEEP_OVERDUE', severity: 'warning', data: { count: 2 }, remediation: { actor: 'operator' },
    });
    const policy = await new ApprovalPolicyService({ db, siteId: A }).describe({ humanOnlySkills: [] });
    expect(policy.findings).toEqual([{ code: finding!.code, message: finding!.message, count: 2 }]);
  });

  it('reports a stored deadline that is ignored', async () => {
    await db.insert(settings).values({ siteId: A, key: 'agentApprovals', value: { ttlHours: 'soon' } });
    expect(await verify()).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: 'deadlineReadable', code: 'APPROVAL_TTL_STORED_INVALID', severity: 'warning', remediation: expect.objectContaining({ actor: 'site_admin' }) }),
    ]));
  });

  it('does not change the deadline', async () => {
    const res = await call(person(), 'POST', `${FEATURE}/changes`, { reason: 'test', config: { ttlHours: null } });
    expect([res.status, res.body.errors?.[0]?.code]).toEqual([409, 'PREFLIGHT_FAILED']);
    expect(res.body.errors![0]!.meta.findings).toMatchObject([{ code: 'UNKNOWN_TARGET', target: 'ttlHours' }]);
    expect(await db.select().from(settings).where(eq(settings.siteId, A))).toEqual([]);
  });
});
