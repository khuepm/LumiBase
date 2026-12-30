import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { count, eq } from 'drizzle-orm';
import { flowRevisions, flows, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, flowsApp, insertFlow, resetSites } from '../../__tests__/helpers/flows-db';
import { FLOW_REVISIONS_KEPT } from '../../services/flow-management';

/** Flow history and optimistic concurrency (E06, Req 5.5 and 6), on real Postgres. */

const SITES = ['site_frev_a', 'site_frev_b'];
const A = SITES[0]!;
const B = SITES[1]!;
const graph = (id: string) => ({ entry: id, nodes: [{ id, key: 'log', options: {} }] });

describe.skipIf(!hasDbIntegrationUrl)('flow revisions — DB integration', () => {
  let db: Database;
  let api: ReturnType<typeof flowsApp>;
  beforeAll(async () => {
    db = await connectDbIntegration('flow-revisions');
    api = flowsApp(db, A, { userId: 'usr_editor' });
  });
  afterAll(() => dropSites(db, SITES));
  beforeEach(() => resetSites(db, SITES));

  const load = async (id: string) => (await db.select().from(flows).where(eq(flows.id, id)))[0]!;
  const revisionsOf = (id: string) => db.select().from(flowRevisions).where(eq(flowRevisions.flowId, id));

  it('PATCH stores what the flow held before, who changed it, and returns warnings', async () => {
    const flow = await insertFlow(db, A, { name: 'Before', graph: graph('a') });
    const lone = { entry: 'b', nodes: [...graph('b').nodes, ...graph('orphan').nodes] };
    const res = await api('PATCH', `/${flow.id}`, { name: 'After', graph: lone, baseUpdatedAt: flow.updatedAt.toISOString() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ name: 'After', graph: lone });
    expect(res.body.meta.warnings).toEqual([expect.objectContaining({ code: 'UNREACHABLE_NODE', nodeId: 'orphan' })]);
    const [revision, ...rest] = await revisionsOf(flow.id);
    expect(rest).toEqual([]);
    expect(revision).toMatchObject({
      siteId: A, reason: 'update', authorType: 'human', userId: 'usr_editor', approvalId: null,
      snapshot: { name: 'Before', description: null, status: 'active', triggerType: 'manual', triggerOptions: {}, graph: graph('a') },
    });
  });

  it('POST returns warnings and does not refuse for them', async () => {
    const res = await api('POST', '', {
      name: 'New', triggerType: 'manual', status: 'active',
      graph: { entry: 'c', nodes: [{ id: 'c', key: 'condition', options: { path: 'input.x' }, next: null }] },
    });
    expect(res.status).toBe(201);
    expect(res.body.meta.warnings.map((w: { code: string }) => w.code)).toEqual(['CONDITION_UNBRANCHED']);
  });

  it('a stale baseUpdatedAt is refused and writes nothing', async () => {
    const flow = await insertFlow(db, A);
    const base = flow.updatedAt.toISOString();
    expect((await api('PATCH', `/${flow.id}`, { name: 'First', baseUpdatedAt: base })).status).toBe(200);
    const after = await load(flow.id);
    const res = await api('PATCH', `/${flow.id}`, { name: 'Second', baseUpdatedAt: base });
    expect(res.status).toBe(409);
    expect(res.body.errors[0].code).toBe('FLOW_VERSION_CONFLICT');
    expect(await load(flow.id)).toEqual(after);
    expect(await revisionsOf(flow.id)).toHaveLength(1);
  });

  it('of concurrent writers with one base, exactly one wins', async () => {
    const flow = await insertFlow(db, A);
    const base = flow.updatedAt.toISOString();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => api('PATCH', `/${flow.id}`, { name: `w${i}`, baseUpdatedAt: base })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(await revisionsOf(flow.id)).toHaveLength(1);
  });

  it('writes in quick succession are distinct, increasing versions', async () => {
    const flow = await insertFlow(db, A, { updatedAt: new Date(Date.now() + 60_000) });
    const seen = [flow.updatedAt.getTime()];
    for (let i = 0; i < 3; i++) seen.push(Date.parse((await api('PATCH', `/${flow.id}`, { name: `n${i}` })).body.data.updatedAt));
    expect(seen).toEqual([...new Set(seen)].sort((a, b) => a - b));
  });

  it('a refused save (invalid graph, cron or base format) leaves no revision', async () => {
    const flow = await insertFlow(db, A);
    const bad = { entry: 'x', nodes: [{ id: 'x', key: 'log', next: 'missing' }] };
    expect((await api('PATCH', `/${flow.id}`, { graph: bad })).body.errors[0].code).toBe('GRAPH_DANGLING_EDGE');
    expect((await api('PATCH', `/${flow.id}`, { triggerType: 'schedule' })).body.errors[0].code).toBe('CRON_REQUIRED');
    expect((await api('PATCH', `/${flow.id}`, { name: 'x', baseUpdatedAt: 'yesterday' })).status).toBe(400);
    expect(await revisionsOf(flow.id)).toEqual([]);
    expect(await load(flow.id)).toEqual(flow);
  });

  it('revert restores all six fields, and reverting the revert comes back', async () => {
    const flow = await insertFlow(db, A, { name: 'One', description: 'd1', triggerType: 'event', triggerOptions: { collection: 'posts' }, graph: graph('a') });
    const changed = (await api('PATCH', `/${flow.id}`, {
      name: 'Two', description: 'd2', status: 'inactive', triggerType: 'manual', triggerOptions: {}, graph: graph('b'),
    })).body.data;
    const [first] = (await api('GET', `/${flow.id}/revisions`)).body.data;
    const back = await api('POST', `/${flow.id}/revisions/${first.id}/revert`, { baseUpdatedAt: changed.updatedAt });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const fields = (f: Record<string, unknown>) =>
      Object.fromEntries(['name', 'description', 'status', 'triggerType', 'triggerOptions', 'graph'].map((k) => [k, f[k]]));
    expect(fields(back.body.data.flow)).toEqual(fields(flow));
    const again = await api('POST', `/${flow.id}/revisions/${back.body.data.revisionId}/revert`, { baseUpdatedAt: back.body.data.flow.updatedAt });
    expect(fields(again.body.data.flow)).toEqual(fields(changed));
    const list = (await api('GET', `/${flow.id}/revisions`)).body.data;
    expect(list.map((r: { reason: string }) => r.reason)).toEqual(['revert', 'revert', 'update']);
  });

  it('revert needs the current version', async () => {
    const flow = await insertFlow(db, A);
    await api('PATCH', `/${flow.id}`, { name: 'x' });
    const [revision] = await revisionsOf(flow.id);
    expect((await api('POST', `/${flow.id}/revisions/${revision!.id}/revert`, {})).status).toBe(400);
    const stale = await api('POST', `/${flow.id}/revisions/${revision!.id}/revert`, { baseUpdatedAt: flow.updatedAt.toISOString() });
    expect(stale.status).toBe(409);
  });

  it('revert to an active snapshot that no longer validates is refused', async () => {
    const flow = await insertFlow(db, A, { status: 'active', graph: { entry: 'a', nodes: [{ id: 'a', key: 'retired-operation' }] } });
    const now = (await api('PATCH', `/${flow.id}`, { status: 'inactive', graph: graph('b') })).body.data;
    const [revision] = await revisionsOf(flow.id);
    const res = await api('POST', `/${flow.id}/revisions/${revision!.id}/revert`, { baseUpdatedAt: now.updatedAt });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].code).toBe('GRAPH_UNKNOWN_OPERATION');
    expect((await load(flow.id)).status).toBe('inactive');
  });

  it('history never holds the webhook token, and revert keeps the current one', async () => {
    const flow = await insertFlow(db, A, { triggerType: 'webhook', triggerOptions: { token: 'old-token', note: 1 } });
    const now = (await api('PATCH', `/${flow.id}`, { triggerOptions: { token: 'new-token', note: 2 } })).body.data;
    const [revision] = await revisionsOf(flow.id);
    expect(JSON.stringify(revision)).not.toContain('old-token');
    const res = await api('POST', `/${flow.id}/revisions/${revision!.id}/revert`, { baseUpdatedAt: now.updatedAt });
    expect(res.body.data.flow.triggerOptions).toEqual({ token: 'new-token', note: 1 });
  });

  it('the masked token placeholder is refused on every write', async () => {
    const flow = await insertFlow(db, A, { triggerType: 'webhook', triggerOptions: { token: 'secret' } });
    expect((await api('PATCH', `/${flow.id}`, { triggerOptions: { token: '***' } })).status).toBe(400);
    expect((await load(flow.id)).triggerOptions).toEqual({ token: 'secret' });
    const created = await api('POST', '', { name: 'n', triggerType: 'webhook', triggerOptions: { token: '***' }, graph: { nodes: [] } });
    expect(created.status).toBe(400);
  });

  it(`keeps the newest ${FLOW_REVISIONS_KEPT}`, async () => {
    const flow = await insertFlow(db, A);
    const other = await insertFlow(db, A);
    await api('PATCH', `/${other.id}`, { name: 'other' });
    for (let i = 0; i < FLOW_REVISIONS_KEPT + 3; i++) await api('PATCH', `/${flow.id}`, { name: `v${i}` });
    const [kept] = await db.select({ n: count() }).from(flowRevisions).where(eq(flowRevisions.flowId, flow.id));
    expect(kept!.n).toBe(FLOW_REVISIONS_KEPT);
    const list = (await api('GET', `/${flow.id}/revisions`)).body.data;
    expect(list).toHaveLength(FLOW_REVISIONS_KEPT);
    const [newest] = await db.select().from(flowRevisions).where(eq(flowRevisions.id, list[0].id));
    expect(newest!.snapshot).toMatchObject({ name: `v${FLOW_REVISIONS_KEPT + 1}` });
    expect(await revisionsOf(other.id)).toHaveLength(1);
  });

  it('the list carries no snapshot', async () => {
    const flow = await insertFlow(db, A);
    await api('PATCH', `/${flow.id}`, { name: 'x' });
    expect(Object.keys((await api('GET', `/${flow.id}/revisions`)).body.data[0]).sort())
      .toEqual(['approvalId', 'authorType', 'createdAt', 'flowId', 'id', 'reason', 'userId']);
  });

  it('another site can neither patch, list nor revert, and a foreign revision is 404', async () => {
    const flow = await insertFlow(db, A);
    const now = (await api('PATCH', `/${flow.id}`, { name: 'x' })).body.data;
    const [revision] = await revisionsOf(flow.id);
    const base = { baseUpdatedAt: now.updatedAt };
    const foreign = flowsApp(db, B);
    expect((await foreign('PATCH', `/${flow.id}`, { name: 'stolen' })).status).toBe(404);
    expect((await foreign('GET', `/${flow.id}/revisions`)).status).toBe(404);
    expect((await foreign('POST', `/${flow.id}/revisions/${revision!.id}/revert`, base)).status).toBe(404);

    // A revision of another flow, and one of another site behind this site's flow id.
    const sibling = await insertFlow(db, A, { name: 'Sibling' });
    const own = { baseUpdatedAt: sibling.updatedAt.toISOString() };
    const crossed = await api('POST', `/${sibling.id}/revisions/${revision!.id}/revert`, own);
    expect([crossed.status, crossed.body.errors[0].code]).toEqual([404, 'FLOW_REVISION_NOT_FOUND']);
    const [planted] = await db.insert(flowRevisions)
      .values({ siteId: B, flowId: sibling.id, reason: 'update', snapshot: { name: 'planted', status: 'draft', triggerType: 'manual', triggerOptions: {}, graph: graph('z') } })
      .returning();
    expect((await api('POST', `/${sibling.id}/revisions/${planted!.id}/revert`, own)).status).toBe(404);
    expect((await api('GET', `/${sibling.id}/revisions`)).body.data).toEqual([]);
    expect((await load(sibling.id)).name).toBe('Sibling');
    expect((await load(flow.id)).name).toBe('x');
  });

  it('a caller without the admin role gets 403', async () => {
    const flow = await insertFlow(db, A);
    const editor = flowsApp(db, A, { roles: ['editor'] });
    expect((await editor('PATCH', `/${flow.id}`, { name: 'x' })).status).toBe(403);
    expect((await editor('GET', `/${flow.id}/revisions`)).status).toBe(403);
    expect((await editor('POST', `/${flow.id}/revisions/r1/revert`, { baseUpdatedAt: flow.updatedAt.toISOString() })).status).toBe(403);
  });
});
