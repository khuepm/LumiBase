import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import {
  activity,
  agentApprovals,
  agentFreezes,
  agentGoals,
  agentRuns,
  agentToolCalls,
  agentTools,
  aiApprovals,
  settings,
} from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../../env';
import { createFakeDb, type FakeDb, type Row } from '../../services/__tests__/g1-approval-fake-db';
import {
  adminRbac,
  memberRbac,
  withRbacSelect,
  type FakePrincipalRbac,
} from '../../test-utils/rbac-principal-db';

/**
 * G1 (#453) — a human decision on an agent approval must execute/resume the
 * parked action, not merely flip a status column.
 *
 * These tests run the REAL route through the REAL harness. Only the leaf
 * services are stubbed, so the spy sits at the service boundary where the side
 * effect actually happens.
 *
 * That seam matters: an earlier version of this suite mocked `AISecureHarness`
 * itself and passed while the route was answering 409 to every approve — the
 * route claimed the row, and the harness then refused it for not being
 * `pending`. Counting calls on a mocked harness proves nothing about mutations,
 * so every assertion here counts real `SchemaService` invocations.
 */

const T = (table: unknown) => getTableName(table as never);
const AGENT_APPROVALS = T(agentApprovals);
const AI_APPROVALS = T(aiApprovals);

/** The side effect under test: the skill the approval has stored. */
const deleteCollection = vi.fn();
const createCollection = vi.fn(async () => ({ id: 'col_1', name: 'posts' }));

vi.mock('../../services/schema-service', () => ({
  SchemaService: class {
    deleteCollection = deleteCollection;
    createCollection = createCollection;
  },
}));

// The harness touches assorted ItemService methods for provenance/coalescing;
// none of them are what these tests assert on.
vi.mock('../../services/item-service-factory', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/item-service-factory')>(),
  itemServiceForRequest: () => new Proxy({}, { get: () => async () => undefined }),
}));

const { agentRouter } = await import('../agent');

const adminPrincipal: AuthPrincipal = {
  userId: 'usr_admin',
  email: 'admin@example.com',
  roles: ['admin'],
  raw: {},
};

const memberPrincipal: AuthPrincipal = {
  userId: 'usr_member',
  email: 'member@example.com',
  roles: ['member'],
  raw: {},
};

/**
 * Set by a case that needs a specific RBAC shape (e.g. a member who holds write
 * permissions), so the default mapping below stays readable.
 */
let rbacOverride: FakePrincipalRbac | undefined;

/** RBAC state matching the principal driving a request. */
function rbacFor(auth: AuthPrincipal): FakePrincipalRbac {
  if (rbacOverride) return rbacOverride;
  return auth.userId === adminPrincipal.userId ? adminRbac(auth.userId) : memberRbac(auth.userId ?? 'u');
}

function seedFakeDb(agentOverrides: Row = {}, legacyOverrides: Row = {}): FakeDb {
  const fake = createFakeDb({
    [AGENT_APPROVALS]: [{
      id: 'appr_1',
      siteId: 'site_a',
      runId: 'run_1',
      legacyApprovalId: 'legacy_1',
      subjectType: 'tool_call',
      subjectId: 'tc_1',
      kind: 'approval',
      status: 'pending',
      approvalPolicy: 'human',
      requestedByAgent: 'lumibase-copilot',
      // #472: execution re-resolves the REQUESTER's current rights, so a row
      // without provenance is refused. The fixture therefore names one — here the
      // admin principal the suite already models, which keeps these cases about
      // claim/execute semantics rather than about authorization.
      requestedByPrincipal: {
        kind: 'principal',
        ref: { type: 'user', siteId: 'site_a', userId: 'usr_admin' },
      },
      expiresAt: null,
      decidedAt: null,
      decidedBy: null,
      createdAt: new Date(Date.now() - 1000),
      ...agentOverrides,
    }],
    [AI_APPROVALS]: [{
      id: 'legacy_1',
      siteId: 'site_a',
      skillName: 'deleteCollection',
      arguments: { name: 'posts' },
      status: 'pending',
      context: null,
      agentName: 'lumibase-copilot',
      decidedAt: null,
      decidedBy: null,
      createdAt: new Date(Date.now() - 1000),
      ...legacyOverrides,
    }],
    [T(agentRuns)]: [{
      id: 'run_1', siteId: 'site_a', goalId: 'goal_1', status: 'awaiting_approval', metrics: {},
    }],
    [T(agentGoals)]: [{ id: 'goal_1', siteId: 'site_a', parentGoalId: null }],
    [T(agentToolCalls)]: [{ id: 'tc_1', siteId: 'site_a', runId: 'run_1', toolName: 'deleteCollection' }],
    [T(agentFreezes)]: [],
    [T(activity)]: [],
    [T(settings)]: [],
    [T(agentTools)]: [],
  });

  // Tenant scoping is asserted explicitly by its own test below; the stub does
  // not interpret `where`, so it applies the predicate itself.
  fake.tables[AGENT_APPROVALS]!.match = (row) => row['siteId'] === 'site_a';
  fake.tables[AI_APPROVALS]!.match = (row) => row['siteId'] === 'site_a';

  // Mirrors the real compare-and-set guards, so a serialization assertion is
  // meaningful rather than accidentally true.
  fake.tables[AGENT_APPROVALS]!.updateGuards = {
    deciding: ['pending'],
    rejected: ['pending'],
    pending: ['deciding'],
    approved: ['deciding'],
    // A failure that reached a service settles here instead of re-opening.
    failed: ['deciding'],
  };
  fake.tables[AI_APPROVALS]!.updateGuards = {
    approved: ['pending'],
    rejected: ['pending'],
  };
  return fake;
}

function buildApp(fake: FakeDb, auth: AuthPrincipal): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    // An empty worker env is the "no LLM provider configured" case, which is
    // correct for a schema skill.
    (c as never as { env: Record<string, unknown> }).env = {};
    c.set('auth', auth);
    // Since #472 the decide gate resolves capabilities from RBAC instead of
    // reading `auth.roles`, so the principal's admin-ness has to exist in the
    // data. `withRbacSelect` answers only those reads; the approval tables are
    // still answered by this file's own fake.
    c.set('db', withRbacSelect(fake.db, rbacFor(auth)));
    c.set('siteId', 'site_a');
    c.set('runtime', { cache: undefined, queue: undefined, keys: undefined } as never);
    c.set('requestId', 'req_1');
    await next();
  });
  app.route('/agent', agentRouter);
  return app;
}

async function decide(fake: FakeDb, body: Row, auth: AuthPrincipal = adminPrincipal) {
  return buildApp(fake, auth).request('/agent/approvals/appr_1/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  deleteCollection.mockReset();
  deleteCollection.mockResolvedValue({ deleted: true });
});

describe('G1 — reopening a failed approval', () => {
  async function reopen(fake: FakeDb, body: Row, auth: AuthPrincipal = adminPrincipal) {
    return buildApp(fake, auth).request('/agent/approvals/appr_1/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns a failed approval to pending', async () => {
    const fake = seedFakeDb({ status: 'failed' });
    fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

    const res = await reopen(fake, { reason: 'verified the collection still exists' });

    expect(res.status).toBe(200);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
  });

  it('refuses to reopen an approval that is not failed', async () => {
    for (const status of ['pending', 'approved', 'rejected', 'deciding']) {
      const fake = seedFakeDb({ status });
      fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

      const res = await reopen(fake, { reason: 'trying anyway' });

      expect(res.status).toBe(409);
      expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe(status);
    }
  });

  it('refuses to reopen a veto whose staged patch is already live (B131)', async () => {
    const { VetoService } = await import('../../services/veto-service');
    const applied = vi.spyOn(VetoService.prototype, 'isStagingApplied').mockResolvedValueOnce(true);
    const fake = seedFakeDb({ status: 'failed', kind: 'veto' });
    fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

    const res = await reopen(fake, { reason: 'retry the commit' });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('VETO_ALREADY_APPLIED');
    expect(applied).toHaveBeenCalledWith('appr_1');
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('failed');
    applied.mockRestore();
  });

  it('reopens a failed veto whose patch never reached live content', async () => {
    const { VetoService } = await import('../../services/veto-service');
    const applied = vi.spyOn(VetoService.prototype, 'isStagingApplied').mockResolvedValueOnce(false);
    const fake = seedFakeDb({ status: 'failed', kind: 'veto' });
    fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

    const res = await reopen(fake, { reason: 'commit never ran' });

    expect(res.status).toBe(200);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
    applied.mockRestore();
  });

  it('requires the approval capability', async () => {
    const fake = seedFakeDb({ status: 'failed' });
    fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

    const res = await reopen(fake, { reason: 'let me in' }, memberPrincipal);

    expect(res.status).toBe(403);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('failed');
  });

  it('requires a reason — reopening authorizes a possible second side effect', async () => {
    const fake = seedFakeDb({ status: 'failed' });

    expect((await reopen(fake, {})).status).toBe(400);
    expect((await reopen(fake, { reason: '' })).status).toBe(400);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('failed');
  });

  it('does not reopen across tenants', async () => {
    const fake = seedFakeDb({ status: 'failed', siteId: 'site_b' });
    fake.tables[AGENT_APPROVALS]!.updateGuards = { pending: ['failed'] };

    const res = await reopen(fake, { reason: 'wrong tenant' });

    expect(res.status).toBe(404);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('failed');
  });
});

describe('G1 — human approval executes the parked action', () => {
  it('runs the stored action exactly once on approve', async () => {
    const fake = seedFakeDb();

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(200);
    // The real service was called — a mutation, not a status flip.
    expect(deleteCollection).toHaveBeenCalledTimes(1);
    expect(deleteCollection).toHaveBeenCalledWith('posts');
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('approved');
    expect(fake.tables[AI_APPROVALS]!.rows[0]!['status']).toBe('approved');
  });

  it('never runs the action on reject', async () => {
    const fake = seedFakeDb();

    const res = await decide(fake, { decision: 'rejected' });

    expect(res.status).toBe(200);
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('rejected');
  });

  it('never replays an already-decided approval', async () => {
    const fake = seedFakeDb(
      { status: 'approved', decidedAt: new Date() },
      { status: 'approved' },
    );

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(409);
    expect(deleteCollection).not.toHaveBeenCalled();
  });

  it('never runs the action for an expired approval', async () => {
    const fake = seedFakeDb({ expiresAt: new Date(Date.now() - 60_000) });

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(409);
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
  });

  it('never runs the action for another tenant', async () => {
    const fake = seedFakeDb({ siteId: 'site_b' });

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(404);
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
  });

  it('never runs the action without the approval capability', async () => {
    const fake = seedFakeDb();

    const res = await decide(fake, { decision: 'approved' }, memberPrincipal);

    expect(res.status).toBe(403);
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
  });

  /**
   * Being able to perform the action is not being allowed to approve it (#481 B80).
   *
   * Deciding stays admin-only, which is the scope the owner confirmed for this PR:
   * with an admin decider there is no field mask to intersect, so executing under
   * the requester's scope is the whole rule. That argument only holds while
   * non-admins genuinely cannot decide — including the tempting near-miss of a
   * member who holds the write permission the parked action needs. This case pins
   * that, so a later change that widens the gate cannot quietly invalidate the
   * reasoning behind F1.
   */
  it('refuses a member who holds the write permission the action needs', async () => {
    const fake = seedFakeDb();
    const writer: AuthPrincipal = {
      userId: 'usr_writer',
      email: 'writer@example.com',
      roles: ['member'],
      raw: {},
    };
    // Grant exactly what the stored skill would need, minus the right to approve.
    rbacOverride = memberRbac('usr_writer', [
      { collection: 'schema', action: 'schema:delete' },
      { collection: 'posts', action: 'update' },
    ]);
    try {
      const res = await decide(fake, { decision: 'approved' }, writer);

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        errors: [{ code: 'FORBIDDEN' }],
      });
      expect(deleteCollection).not.toHaveBeenCalled();
      expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
    } finally {
      rbacOverride = undefined;
    }
  });

  it('runs the action once under concurrent approves', async () => {
    const fake = seedFakeDb();

    const responses = await Promise.all([
      decide(fake, { decision: 'approved' }),
      decide(fake, { decision: 'approved' }),
    ]);

    // Side-effect count, not final status: exactly one request may mutate.
    expect(deleteCollection).toHaveBeenCalledTimes(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(1);
  });

  it('runs the action once under a concurrent approve and reject', async () => {
    const fake = seedFakeDb();

    const [approve, reject] = await Promise.all([
      decide(fake, { decision: 'approved' }),
      decide(fake, { decision: 'rejected' }),
    ]);

    // Whoever loses must not leave a second mutation behind, and the two
    // records must not disagree about the outcome.
    expect(deleteCollection.mock.calls.length).toBeLessThanOrEqual(1);
    const statuses = [approve.status, reject.status].sort();
    expect(statuses).toEqual([200, 409]);
    const agentStatus = fake.tables[AGENT_APPROVALS]!.rows[0]!['status'];
    expect(['approved', 'rejected']).toContain(agentStatus);
    expect(fake.tables[AI_APPROVALS]!.rows[0]!['status']).toBe(agentStatus);
  });

  it('reports a failing skill instead of a success-shaped response', async () => {
    const fake = seedFakeDb();
    deleteCollection.mockRejectedValue(new Error('SCHEMA_BOOM'));

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(409);
    const payload = (await res.json()) as { errors?: Array<{ message: string }> };
    expect(payload.errors?.[0]?.message).toContain('SCHEMA_BOOM');
    // The skill reached SchemaService before throwing, so the side effect is
    // unknown: the approval stops at `failed` rather than being re-offered for
    // a retry that could repeat a half-applied delete. A human reopens it via
    // POST /agent/approvals/:id/reopen after checking.
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('failed');
    expect(payload.errors?.[0]?.message).toMatch(/approval marked failed/i);
  });

  it('leaves no approval stranded in `deciding` when the skill throws', async () => {
    const fake = seedFakeDb();
    deleteCollection.mockRejectedValue(new Error('boom'));

    await decide(fake, { decision: 'approved' });

    // A stranded `deciding` row disappears from Mission Control's pending
    // inbox, so it must never be the resting state of a failed execution.
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).not.toBe('deciding');
  });
});

describe('human-only approvals (external-action tools)', () => {
  /**
   * The same administrator, presenting an OAuth access token issued to a
   * connector instead of a session. Their capabilities are identical; what
   * differs is that an agent can hold this credential.
   */
  const connectorPrincipal: AuthPrincipal = {
    ...adminPrincipal,
    oauth: { issuer: 'https://idp.example', resource: 'https://cms.example/api/v1/mcp', scopes: ['mcp:admin'] },
  };

  it('a signed-in administrator releases a human_required approval', async () => {
    const fake = seedFakeDb({ approvalPolicy: 'human_required' });

    const res = await decide(fake, { decision: 'approved' });

    expect(res.status).toBe(200);
    expect(deleteCollection).toHaveBeenCalledTimes(1);
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('approved');
  });

  it('the same administrator through a connector token cannot, and the approval stays pending', async () => {
    const fake = seedFakeDb({ approvalPolicy: 'human_required' });

    const res = await decide(fake, { decision: 'approved' }, connectorPrincipal);

    expect(res.status).toBe(403);
    const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe('HUMAN_APPROVAL_REQUIRED');
    expect(body.errors[0]!.message).toContain('HUMAN_APPROVAL_REQUIRED');
    expect(deleteCollection).not.toHaveBeenCalled();
    expect(fake.tables[AGENT_APPROVALS]!.rows[0]!['status']).toBe('pending');
    expect(fake.tables[AI_APPROVALS]!.rows[0]!['status']).toBe('pending');
  });

  it('an ordinary approval is unaffected by who presents the credential', async () => {
    // `deleteCollection` is human-only by name, so the ordinary case needs a
    // dangerous schema skill that is not.
    const fake = seedFakeDb({}, { skillName: 'createCollection', arguments: { name: 'posts' } });
    fake.tables[T(agentToolCalls)]!.rows[0]!['toolName'] = 'createCollection';

    const res = await decide(fake, { decision: 'approved' }, connectorPrincipal);

    expect(res.status).toBe(200);
    expect(createCollection).toHaveBeenCalledTimes(1);
  });
});

describe('tool secrets routes', () => {
  const SECRET = 'route-secret-value-0123456789';

  function request(fake: FakeDb, auth: AuthPrincipal, method: string, path: string, body?: Row) {
    return buildApp(fake, auth).request(`/agent/tool-secrets${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it('refuses a non-administrator and a non-human administrator', async () => {
    const connector: AuthPrincipal = {
      ...adminPrincipal,
      oauth: { issuer: 'https://idp.example', resource: 'https://cms.example/api/v1/mcp', scopes: ['mcp:admin'] },
    };
    const apiKey: AuthPrincipal = { type: 'api_key', apiKeyId: 'key_1', roles: [], raw: {} };
    for (const auth of [memberPrincipal, connector, apiKey]) {
      for (const [method, path, body] of [
        ['GET', '', undefined],
        ['PUT', '/SOME_TOKEN', { value: SECRET }],
        ['DELETE', '/SOME_TOKEN', undefined],
      ] as const) {
        const res = await request(seedFakeDb(), auth, method, path, body);
        expect(res.status, `${method} as ${auth.userId ?? auth.apiKeyId}`).toBe(403);
        expect(await res.text()).not.toContain(SECRET);
      }
    }
  });

  it('refuses a session acting as another user, and still serves an external issuer session', async () => {
    const acting: AuthPrincipal = { ...adminPrincipal, raw: { act: { sub: 'support' } } };
    const external: AuthPrincipal = { ...adminPrincipal, externalIssuer: 'https://idp.invalid' };
    expect((await request(seedFakeDb(), acting, 'PUT', '/SOME_TOKEN', { value: SECRET })).status).toBe(403);
    // 503: past the gate, stopped only by the KeyProvider this fixture lacks.
    expect((await request(seedFakeDb(), external, 'PUT', '/SOME_TOKEN', { value: SECRET })).status).toBe(503);
  });

  it('never echoes a rejected value back in a validation error', async () => {
    const res = await request(seedFakeDb(), adminPrincipal, 'PUT', '/SOME_TOKEN', { value: SECRET, extra: SECRET });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(SECRET);
  });

  it('reports a missing KeyProvider instead of storing anything', async () => {
    const fake = seedFakeDb();
    const res = await request(fake, adminPrincipal, 'PUT', '/SOME_TOKEN', { value: SECRET });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('KEYS_UNAVAILABLE');
    expect(JSON.stringify(fake.writes)).not.toContain(SECRET);
  });
});
