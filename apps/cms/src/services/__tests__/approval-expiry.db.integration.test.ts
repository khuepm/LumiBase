import { MemoryCacheProvider } from '@lumibase/runtime';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentApprovals, aiApprovals, collections, items, settings, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { agentRouter } from '../../routes/agent';
import { aiRouter } from '../../routes/ai';
import { settingsRouter } from '../../routes/settings';
import { EXPIRY_PROBE, HOUR, ago, ahead, approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { AgentRunService } from '../agent-run-service';
import { CORE_SKILLS } from '../ai-harness';
import { ApprovalPolicyService } from '../approval-policy-service';
import { sweepExpiredApprovals } from '../approval-claim-sweeper';
import type { ApprovalDecider } from '../external-action-audit';

/** Approvals carry a deadline, and nothing decides one that has passed it, swept or not. */
describe.skipIf(!hasDbIntegrationUrl)('approval expiry — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_expiry');
  const ran = vi.fn(async (): Promise<unknown> => ({ ran: true }));
  const HUMAN: ApprovalDecider = { kind: 'human', userId: f.ADMIN };

  beforeAll(async () => {
    db = await connectDbIntegration('approval-expiry');
  });
  beforeEach(async () => {
    ran.mockReset().mockResolvedValue({ ran: true });
    f.registerProbe(ran);
    await f.setup();
  });
  afterEach(() => {
    delete CORE_SKILLS[EXPIRY_PROBE];
  });
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  const approve = (legacyId: string, over = {}) => f.harness(over).executeApproved(legacyId, f.ADMIN, ['admin'], HUMAN);

  async function request(method: string, path: string, body: unknown, handle = db) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', handle);
      c.set('siteId', f.SITE);
      c.set('auth', { userId: f.ADMIN, roles: [], raw: {} });
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.route('/agent', agentRouter);
    app.route('/ai', aiRouter);
    app.route('/settings', settingsRouter);
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, {});
    return { status: res.status, code: ((await res.json()) as { errors?: Array<{ code: string }> }).errors?.[0]?.code };
  }

  /** An approval the routes can execute for real, unlike the probe. */
  async function parkItemUpdate() {
    const [posts] = await db.insert(collections).values({ siteId: f.SITE, name: 'posts', label: 'Posts' }).returning();
    const [item] = await db.insert(items).values({ siteId: f.SITE, collectionId: posts!.id, status: 'published', data: { title: 'a' } }).returning();
    const parked = await f.park({}, 'updateItem', { collection: 'posts', id: item!.id, data: { title: 'b' } });
    return { ...parked, title: async () => (await db.select().from(items).where(eq(items.id, item!.id)))[0]!.data };
  }

  // ── The deadline ─────────────────────────────────────────────────────────

  it.each([
    { label: 'default', stored: undefined, hours: 168 },
    { label: 'site value', stored: { ttlHours: 2 }, hours: 2 },
    { label: 'no deadline', stored: { ttlHours: null }, hours: null },
    { label: 'unusable value', stored: { ttlHours: 'abc' }, hours: 168 },
  ])('is written when the approval is parked: $label', async ({ stored, hours }) => {
    if (stored) await f.setTtl(stored);
    const { agentId } = await f.park();
    const { expiresAt } = await f.approval(agentId);
    if (hours === null) expect(expiresAt).toBeNull();
    else expect(Math.abs(expiresAt!.getTime() - (Date.now() + hours * HOUR))).toBeLessThan(5_000);
  });

  it('parks nothing when the setting cannot be read', async () => {
    const read = vi.spyOn(ApprovalPolicyService.prototype, 'getTtl').mockRejectedValueOnce(new Error('db down'));
    await f.park().catch(() => undefined);
    read.mockRestore();
    expect(await db.select().from(agentApprovals).where(eq(agentApprovals.siteId, f.SITE))).toHaveLength(0);
  });

  it('changing the setting leaves existing approvals alone, and going back loses none', async () => {
    const policy = new ApprovalPolicyService({ db, siteId: f.SITE });
    const set = (ttlHours: number | null) => policy.setTtl({ ttlHours, actorUserId: f.ADMIN });
    await set(24);
    const a = await f.park();
    const deadlineA = (await f.approval(a.agentId)).expiresAt!;
    await set(null);
    const b = await f.park();
    await set(24);
    const c = await f.park();
    expect((await f.approval(a.agentId)).expiresAt).toEqual(deadlineA);
    expect((await f.approval(b.agentId)).expiresAt).toBeNull();
    const deadlineC = (await f.approval(c.agentId)).expiresAt!;
    expect(deadlineC.getTime()).toBeGreaterThanOrEqual(deadlineA.getTime());

    await sweepExpiredApprovals({ db, scope: { include: [f.SITE] }, now: () => new Date(deadlineC.getTime() + 1) });
    expect(await Promise.all([a, b, c].map(async (p) => (await f.approval(p.agentId)).status))).toEqual(['expired', 'pending', 'expired']);
  });

  // ── Deciding after it ────────────────────────────────────────────────────

  it('an overdue approval cannot be decided on any path, even before the sweep', async () => {
    const parked = await parkItemUpdate();
    await f.setDeadline(parked.agentId, ago(1_000));
    const before = await f.approval(parked.agentId);

    expect(await approve(parked.legacyId)).toMatchObject({ status: 'denied', code: 'EXPIRED' });
    expect(await f.harness().rejectApproval(parked.legacyId, f.ADMIN, HUMAN)).toBe(false);
    for (const decision of ['approved', 'rejected']) {
      expect(await request('POST', `/agent/approvals/${parked.agentId}/decide`, { decision }), decision).toEqual({ status: 409, code: 'EXPIRED' });
      expect(await request('POST', `/ai/approvals/${parked.legacyId}/decide`, { decision }), decision).toEqual({ status: 403, code: 'EXPIRED' });
    }
    await db.insert(settings).values({ siteId: f.SITE, key: 'contentOs', value: { agentReview: true } });
    const reviewer = await new AgentRunService(db, f.SITE).ensureRun({ title: 'reviewer' });
    expect(
      await request('POST', `/agent/approvals/${parked.agentId}/agent-decide`, { reviewerRunId: reviewer.runId, decision: 'approved', confidence: 1 }),
    ).toEqual({ status: 409, code: 'EXPIRED' });

    expect(await f.approval(parked.agentId)).toEqual(before);
    expect((await f.legacy(parked.legacyId)).status).toBe('pending');
    expect(await parked.title()).toEqual({ title: 'a' });
  });

  it('the deadline is part of the claim: a check that passed just before it does not help', async () => {
    const parked = await f.park();
    const deadline = (await f.approval(parked.agentId)).expiresAt!;
    // Two reads before the claim see time left; the claim itself does not.
    let reads = 0;
    const now = () => new Date(deadline.getTime() + (++reads <= 2 ? -1 : 1));
    expect(await approve(parked.legacyId, { now })).toMatchObject({ status: 'denied', code: 'EXPIRED' });
    expect(reads).toBeGreaterThan(2);
    expect(ran).not.toHaveBeenCalled();
    expect((await f.approval(parked.agentId)).status).toBe('pending');
  });

  it('an approval taken in time runs to its end past the deadline', async () => {
    const parked = await f.park();
    await f.setDeadline(parked.agentId, ahead(400));
    ran.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(await sweepExpiredApprovals({ db, scope: { include: [f.SITE] } })).toEqual([]);
      return { ran: true };
    });
    expect((await approve(parked.legacyId)).status).toBe('executed');
    expect((await f.approval(parked.agentId)).status).toBe('approved');
  });

  it('an approval without a deadline never expires, whatever its age', async () => {
    const parked = await f.park();
    await db.update(agentApprovals).set({ expiresAt: null, createdAt: ago(400 * 24 * HOUR) }).where(eq(agentApprovals.id, parked.agentId));
    expect(await sweepExpiredApprovals({ db, scope: { include: [f.SITE] } })).toEqual([]);
    expect((await approve(parked.legacyId)).status).toBe('executed');
  });

  // ── Reject and reopen ────────────────────────────────────────────────────

  it('rejecting through /ai closes both records', async () => {
    const parked = await parkItemUpdate();
    expect((await request('POST', `/ai/approvals/${parked.legacyId}/decide`, { decision: 'rejected' })).status).toBe(200);
    expect((await f.approval(parked.agentId)).status).toBe('rejected');
    expect((await f.legacy(parked.legacyId)).status).toBe('rejected');
  });

  it('an overdue approval with no stored action cannot be rejected either', async () => {
    const parked = await f.park();
    await db.update(agentApprovals).set({ legacyApprovalId: null, expiresAt: ago(1_000) }).where(eq(agentApprovals.id, parked.agentId));
    expect(await request('POST', `/agent/approvals/${parked.agentId}/decide`, { decision: 'rejected' })).toEqual({ status: 409, code: 'EXPIRED' });
  });

  it('a plain reject checks the deadline in the statement, not only before it', async () => {
    const parked = await f.park();
    await db.update(agentApprovals).set({ legacyApprovalId: null }).where(eq(agentApprovals.id, parked.agentId));
    // The deadline passes between the route's own check and its write.
    const late = new Proxy(db, {
      get(target, key) {
        if (key === 'update') vi.setSystemTime(ahead(200 * HOUR));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await request('POST', `/agent/approvals/${parked.agentId}/decide`, { decision: 'rejected' }, late)).status).toBe(409);
    } finally {
      vi.useRealTimers();
    }
    expect((await f.approval(parked.agentId)).status).toBe('pending');
  });

  it.each([
    { label: 'the current deadline', stored: { ttlHours: 5 }, hours: 5 },
    { label: 'none when the site has none', stored: { ttlHours: null }, hours: null },
  ])('reopening a failed approval gives it $label', async ({ stored, hours }) => {
    const parked = await f.park();
    await db.update(agentApprovals).set({ status: 'failed', expiresAt: ago(HOUR) }).where(eq(agentApprovals.id, parked.agentId));
    await f.setTtl(stored);
    expect((await request('POST', `/agent/approvals/${parked.agentId}/reopen`, { reason: 'checked' })).status).toBe(200);
    const row = await f.approval(parked.agentId);
    expect(row.status).toBe('pending');
    if (hours === null) expect(row.expiresAt).toBeNull();
    else expect(Math.abs(row.expiresAt!.getTime() - (Date.now() + hours * HOUR))).toBeLessThan(5_000);
  });

  it('reopening leaves the deadline of other kinds alone, and never revives an expired approval', async () => {
    const veto = await f.park();
    const kept = ahead(HOUR);
    await db.update(agentApprovals).set({ kind: 'veto', status: 'failed', expiresAt: kept }).where(eq(agentApprovals.id, veto.agentId));
    expect((await request('POST', `/agent/approvals/${veto.agentId}/reopen`, { reason: 'x' })).status).toBe(200);
    expect((await f.approval(veto.agentId)).expiresAt).toEqual(kept);

    const gone = await f.park();
    await db.update(agentApprovals).set({ status: 'expired' }).where(eq(agentApprovals.id, gone.agentId));
    expect((await request('POST', `/agent/approvals/${gone.agentId}/reopen`, { reason: 'x' })).status).toBe(409);
    expect((await f.approval(gone.agentId)).status).toBe('expired');
  });

  it('new approvals get time-ordered UUIDv7 ids that both decide routes accept; old ids still work', async () => {
    const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const first = await f.park();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await f.park();
    for (const id of [first.agentId, first.legacyId, second.agentId, second.legacyId]) expect(id).toMatch(v7);
    expect(second.agentId > first.agentId).toBe(true);
    expect(second.legacyId > first.legacyId).toBe(true);

    const viaAgent = await parkItemUpdate();
    expect((await request('POST', `/agent/approvals/${viaAgent.agentId}/decide`, { decision: 'approved' })).status).toBe(200);
    expect(await viaAgent.title()).toEqual({ title: 'b' });
    expect((await request('POST', `/ai/approvals/${first.legacyId}/decide`, { decision: 'rejected' })).status).toBe(200);

    await db.update(agentApprovals).set({ id: 'V1StGXR8_Z5jdHi6B-myT' }).where(eq(agentApprovals.id, second.agentId));
    expect((await request('POST', '/agent/approvals/V1StGXR8_Z5jdHi6B-myT/decide', { decision: 'rejected' })).status).toBe(200);
  });

  it('the generic settings route refuses an unusable value', async () => {
    const write = (value: unknown) => request('POST', '/settings', { key: 'agentApprovals', value });
    expect(await write({ ttlHours: 999_999 })).toEqual({ status: 400, code: 'SETTING_INVALID' });
    expect((await write({ ttlHours: 24 })).status).toBeLessThan(300);
    expect((await new ApprovalPolicyService({ db, siteId: f.SITE }).getTtl()).ttlHours).toBe(24);
    expect(await db.select().from(aiApprovals).where(eq(aiApprovals.siteId, f.SITE))).toHaveLength(0);
  });
});
