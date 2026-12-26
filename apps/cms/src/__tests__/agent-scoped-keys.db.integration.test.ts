import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { agentApprovals, agentGoals, apiKeys, auditLog, policies, roles, type Database } from '@lumibase/database';
import { runContractSchema } from '@lumibase/contracts';
import { apiKeysRouter } from '../routes/api-keys';
import { AccessService } from '../services/access-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Issuing agent-scoped API keys, and `GET /agent/run-contract` (#1116), on REAL PostgreSQL. */

const KEYS = '/api/v1/api-keys';
const CONTRACT = '/api/v1/agent/run-contract';

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent-scoped keys — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let admin: Caller;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-scoped-keys');
    f = contractFixture(db, '1116_keys');
    f.app.route(KEYS, apiKeysRouter);
  });
  beforeEach(async () => {
    await f.reset();
    admin = await f.admin();
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  const create = (body: Record<string, unknown>) => f.request(admin, 'POST', KEYS, { name: 'orchestrator', ...body });
  const post = (path: string, body: unknown) => f.request(admin, 'POST', `${KEYS}${path}`, body);
  const rows = () => db.select().from(apiKeys).where(eq(apiKeys.siteId, f.siteA));
  const asCaller = (token: string): Caller => ({ token, siteId: f.siteA });

  it('does not know the field while the feature is off', async () => {
    for (const agentScope of ['orchestra', 'NOT VALID', 5]) {
      const res = await create({ agentScope });
      expect(res).toMatchObject({ status: 400, body: { errors: [{ code: 'VALIDATION', message: 'Unrecognized key: "agentScope"' }] } });
    }
    expect(await rows()).toEqual([]);
    expect((await create({})).status).toBe(201);
  });

  it('issues a key that works, says so, and writes who did it', async () => {
    await f.setFlag(true);
    const res = await create({ agentScope: 'orchestra' });
    expect(res).toMatchObject({ status: 201, body: { data: { agentScope: 'orchestra', publishable: false } } });
    const key = asCaller(res.body.data.token);
    expect((await f.request(key, 'GET', '/api/v1/agent/runs')).status).toBe(200);
    expect((await f.request(admin, 'GET', KEYS)).body.data).toMatchObject([{ agentScope: 'orchestra' }]);
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.siteId, f.siteA), eq(auditLog.event, 'api_key_created')));
    expect(audit!.metadata).toMatchObject({ agentScope: 'orchestra' });
    // It is no credential for managing keys, its own included.
    expect((await f.request(key, 'POST', KEYS, { name: 'more' })).status).toBe(403);
  });

  it('takes the scope from its field only', async () => {
    await f.setFlag(true);
    const res = await create({ metadata: { agentScope: 'evil', agent_scope: 'evil' } });
    expect(res.body.data.agentScope).toBeNull();
    expect((await f.request(asCaller(res.body.data.token), 'GET', '/api/v1/agent/runs')).status).toBe(403);
  });

  it.each([
    [{ agentScope: 'Ab' }],
    [{ agentScope: 'a' }],
    [{ agentScope: 'ext:x' }],
    [{ agentScope: 'x'.repeat(49) }],
    [{ agentScope: 'orchestra\n' }],
    [{ agentScope: '' }],
    [{ agentScope: 7 }],
    [{ agentScope: 'orchestra', publishable: true }],
  ])('refuses %j', async (body) => {
    await f.setFlag(true);
    expect(await create(body)).toMatchObject({ status: 400, body: { errors: [{ code: 'AGENT_SCOPE_INVALID' }] } });
    expect(await rows()).toEqual([]);
  });

  it('refuses administrator access, as a role and as a policy', async () => {
    await f.setFlag(true);
    const { id } = (await create({ agentScope: 'orchestra' })).body.data;
    const plain = (await create({})).body.data.id;
    const adminPolicy = 'pol_1116_admin';
    await db.insert(policies).values([
      { id: adminPolicy, siteId: f.siteA, name: 'All', key: adminPolicy, adminAccess: true, appAccess: true },
      { id: 'pol_1116_app', siteId: f.siteA, name: 'App', key: 'pol_1116_app', adminAccess: false, appAccess: true },
    ]);
    await db.insert(roles).values({ id: 'role_1116_flagged', siteId: f.siteA, name: 'Flagged', key: 'flagged', adminAccess: true });
    const refused = { status: 409, body: { errors: [{ code: 'AGENT_SCOPE_ADMIN_ROLE' }] } };
    expect(await post(`/${id}/roles`, { roleId: f.administratorRole(), overrideWarnings: true })).toMatchObject(refused);
    expect(await post(`/${id}/roles`, { roleId: 'role_1116_flagged', overrideWarnings: true })).toMatchObject(refused);
    expect(await post(`/${id}/policies`, { policyId: adminPolicy, overrideWarnings: true })).toMatchObject(refused);
    expect((await f.request(admin, 'GET', `${KEYS}/${id}`)).body.data).toMatchObject({ roles: [], policies: [] });
    // Less than an administrator is fine, and other keys are as before.
    expect((await post(`/${id}/policies`, { policyId: 'pol_1116_app', overrideWarnings: true })).status).toBeLessThan(300);
    expect((await post(`/${plain}/policies`, { policyId: adminPolicy, overrideWarnings: true })).status).toBeLessThan(300);
  });

  it('keeps the scope when the key is rotated', async () => {
    await f.setFlag(true);
    const { id, token } = (await create({ agentScope: 'orchestra' })).body.data;
    const rotated = (await post(`/${id}/rotate`, { agentScope: 'other' })).body.data;
    expect(rotated.agentScope).toBe('orchestra');
    expect((await f.request(asCaller(token), 'GET', CONTRACT)).status).toBe(401);
    expect((await f.request(asCaller(rotated.token), 'GET', CONTRACT)).status).toBe(200);
    const viaSkill = await new AccessService({ db, siteId: f.siteA }).rotateApiKey(id);
    expect(viaSkill.agentScope).toBe('orchestra');
  });

  it('answers nothing any more once it was rotated and then revoked', async () => {
    await f.setFlag(true);
    const { id } = (await create({ agentScope: 'orchestra' })).body.data;
    const { token } = (await post(`/${id}/rotate`, {})).body.data;
    expect((await f.request(asCaller(token), 'GET', CONTRACT)).status).toBe(200);
    expect((await post(`/${id}/revoke`, {})).status).toBe(200);
    expect((await f.request(asCaller(token), 'GET', CONTRACT)).status).toBe(401);
    expect((await post(`/${id}/rotate`, {})).status).toBe(409);
    expect((await f.request(asCaller(token), 'GET', CONTRACT)).status).toBe(401);
  });

  describe('the createApiKey skill', () => {
    async function proposeSkill(skillName: string, args: Record<string, unknown>, caller = admin) {
      const res = await f.request(caller, 'POST', '/api/v1/agent/goals', {
        title: 'key',
        execution: 'async',
        task: { skillName, arguments: args },
      });
      await f.work();
      const [approval] = await db.select().from(agentApprovals).where(eq(agentApprovals.runId, res.body.data.runId));
      return approval;
    }
    const propose = (agentScope: string) => proposeSkill('createApiKey', { name: 'proposed', agentScope });
    const approve = (id: string) => f.request(admin, 'POST', `/api/v1/agent/approvals/${id}/decide`, { decision: 'approved' });

    it('proposes, and a person issues', async () => {
      await f.setFlag(true);
      const approval = await propose('orchestra');
      expect(approval).toMatchObject({ status: 'pending' });
      expect(await rows()).toEqual([]);
      expect((await approve(approval!.id)).status).toBe(200);
      expect(await rows()).toMatchObject([{ name: 'proposed', agentScope: 'orchestra' }]);
    });

    it('writes the same audit row as REST for creating, rotating and revoking, without the token', async () => {
      await f.setFlag(true);
      expect((await approve((await propose('orchestra'))!.id)).status).toBe(200);
      const [created] = await rows();
      expect((await approve((await proposeSkill('rotateApiKey', { id: created!.id }))!.id)).status).toBe(200);
      const [rotated] = await rows();
      expect(rotated).toMatchObject({ id: created!.id, agentScope: 'orchestra' });
      expect(rotated!.tokenHash).not.toBe(created!.tokenHash);
      expect((await approve((await proposeSkill('revokeApiKey', { id: created!.id }))!.id)).status).toBe(200);

      const audit = async (event: string) => {
        const found = await db.select().from(auditLog).where(and(eq(auditLog.siteId, f.siteA), eq(auditLog.event, event)));
        expect(found, event).toHaveLength(1);
        expect(JSON.stringify(found)).not.toContain(created!.tokenHash);
        expect(JSON.stringify(found)).not.toContain(rotated!.tokenHash);
        return found[0]!;
      };
      const key = { apiKeyId: created!.id, apiKeyName: 'proposed', siteId: f.siteA, agentScope: 'orchestra', via: 'agent' };
      const first = await audit('api_key_created');
      expect(first.metadata).toMatchObject({ ...key, prefix: created!.prefix });
      expect(first.actorEmail).toBeTruthy();
      expect((await audit('api_key_rotated')).metadata).toMatchObject({ ...key, previousPrefix: created!.prefix, newPrefix: rotated!.prefix });
      expect((await audit('api_key_revoked')).metadata).toMatchObject({ ...key, prefix: rotated!.prefix });

      // Same fields as a key issued over REST, apart from the organization of the caller.
      await create({ agentScope: 'orchestra' });
      const events = await db.select().from(auditLog).where(and(eq(auditLog.siteId, f.siteA), eq(auditLog.event, 'api_key_created')));
      const fields = events.map((row) => Object.keys(row.metadata as object).filter((name) => name !== 'organizationId').sort());
      expect(fields[1]).toEqual(fields[0]);
    });

    it('is out of reach of a scoped key, for its own key too', async () => {
      await f.setFlag(true);
      const issued = (await create({ agentScope: 'orchestra' })).body.data;
      const self = asCaller(issued.token);
      const before = await rows();
      for (const [skill, args] of [
        ['rotateApiKey', { id: issued.id }],
        ['revokeApiKey', { id: issued.id }],
        ['createApiKey', { name: 'wider' }],
      ] as const) {
        expect(await proposeSkill(skill, args, self), skill).toBeUndefined();
        const rest = skill === 'createApiKey' ? KEYS : `${KEYS}/${issued.id}/${skill === 'rotateApiKey' ? 'rotate' : 'revoke'}`;
        expect((await f.request(self, 'POST', rest, args)).status, rest).toBe(403);
      }
      const still = await rows();
      expect(still.map(({ tokenHash, agentScope, revokedAt }) => ({ tokenHash, agentScope, revokedAt }))).toEqual(
        before.map(({ tokenHash, agentScope, revokedAt }) => ({ tokenHash, agentScope, revokedAt })),
      );
    });

    it('issues nothing when the feature is off by the time it is approved', async () => {
      const approval = await propose('orchestra');
      const res = await approve(approval!.id);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await rows()).toEqual([]);
    });

    it('refuses the field wherever nobody says the feature is on', async () => {
      const input = { name: 'x', agentScope: 'orchestra' };
      await expect(new AccessService({ db, siteId: f.siteA }).createApiKey(input)).rejects.toThrow('VALIDATION');
      const on = new AccessService({ db, siteId: f.siteA, agentScopesEnabled: async () => true });
      await expect(on.createApiKey({ ...input, agentScope: 'NO' })).rejects.toThrow('AGENT_SCOPE_INVALID');
      expect(await rows()).toEqual([]);
      expect(await on.createApiKey(input)).toMatchObject({ agentScope: 'orchestra' });
    });
  });

  describe('GET /agent/run-contract', () => {
    const contract = async (caller: Caller) => {
      const res = await f.request(caller, 'GET', CONTRACT);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return runContractSchema.parse(res.body.data);
    };

    it('tells an administrator what is missing, and a key who it is', async () => {
      expect(await contract(admin)).toMatchObject({
        principal: { kind: 'admin' },
        scopedCredentials: { flag: 'agent-runs.scoped-credentials', enabled: false },
        checks: [
          { id: 'migration', ok: true },
          { id: 'queue', ok: true },
          { id: 'scoped-credentials-flag', ok: false, code: 'FLAG_DISABLED' },
        ],
      });
      await f.setFlag(true);
      const key = await f.key({ agentScope: 'orchestra' });
      expect(await contract(key)).toMatchObject({
        principal: { kind: 'agent', agentScope: 'orchestra', agentName: 'ext:orchestra' },
        limits: { scopedMaxActiveRuns: 20, pageMax: 200 },
        resultSchemaVersions: [1],
      });
      expect((await contract(key)).checks.every((check) => check.ok)).toBe(true);
      expect((await f.request(await f.key(), 'GET', CONTRACT)).status).toBe(403);
    });

    it('reports a deployment without the agent queue, and writes nothing', async () => {
      const before = await db.$count(agentGoals, eq(agentGoals.siteId, f.siteA));
      f.setQueue(false);
      try {
        expect((await contract(admin)).checks[1]).toEqual({ id: 'queue', ok: false, code: 'ASYNC_UNAVAILABLE' });
      } finally {
        f.setQueue(true);
      }
      expect(await db.$count(agentGoals, eq(agentGoals.siteId, f.siteA))).toBe(before);
    });
  });
});

describe('#1116 an agent scope is fixed when the key is created', () => {
  it('is never part of an UPDATE', () => {
    const root = resolve(__dirname, '..');
    const offenders: string[] = [];
    for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.ts') || entry.includes('__tests__')) continue;
      const source = readFileSync(join(root, entry), 'utf8');
      for (const [, set] of source.matchAll(/\.update\(apiKeys\)\s*\.set\(([\s\S]*?)\)\s*\.where/g)) {
        if (/agentScope|agent_scope/.test(set!)) offenders.push(entry);
      }
      if (/update\s+"?lumibase_api_keys[\s\S]{0,300}agent_scope/i.test(source)) offenders.push(entry);
    }
    expect(offenders).toEqual([]);
  });
});
