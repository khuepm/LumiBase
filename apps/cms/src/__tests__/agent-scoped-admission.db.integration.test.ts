import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentGoals, apiKeys, type Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { CONTROL_PLANE_PATHS } from '../middleware/control-plane-access-guard';
import { agentRouter } from '../routes/agent';
import { AGENT_SCOPED_ROUTES, matchAgentScopedRoute, type AgentScopedRoute } from '../services/agent-scoped-credential';
import { agentRoutes, contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Where an agent-scoped API key gets in (#1116): real authentication, real
 * guards and real flag store, on REAL PostgreSQL.
 */

/** A read route opened for the duration of a test, so that only the condition under test can refuse. */
const PROBE = { method: 'GET', path: '/api/v1/agent/tools' } as const;
const table = AGENT_SCOPED_ROUTES as AgentScopedRoute[];

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent-scoped key admission — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let scoped: Caller & { id: string };
  let plain: Caller;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-scoped-admission');
    f = contractFixture(db, '1116_admit');
    table.push({ method: PROBE.method, pattern: /^\/api\/v1\/agent\/tools$/, op: 'test' });
  });
  beforeEach(async () => {
    await f.reset();
    scoped = await f.key({ agentScope: 'orchestra' });
    plain = await f.key();
  });
  afterAll(async () => {
    table.pop();
    if (db) await f.clean();
  });

  const probe = (caller: Caller) => f.request(caller, PROBE.method, PROBE.path);

  it('treats a scoped key exactly like any other site key while the flag is off', async () => {
    const requests = [
      ...CONTROL_PLANE_PATHS.flatMap((path) => ['GET', 'POST'].map((method) => ({ method, path }))),
      ...agentRoutes(),
      { method: 'GET', path: '/api/v1/permissions/me' },
    ];
    expect(requests.length).toBeGreaterThan(80);
    for (const { method, path } of requests) {
      const expected = await f.request(plain, method, path);
      expect(await f.request(scoped, method, path), `${method} ${path}`).toEqual(expected);
      if (path.startsWith('/api/v1/agent')) expect(expected.body.errors[0].code).toBe('APP_ACCESS_DENIED');
    }
  });

  it('admits it on a listed route once the site switches the flag on, and refuses again once it is off', async () => {
    expect((await probe(scoped)).status).toBe(403);
    await f.setFlag(true);
    expect((await probe(scoped)).status).toBe(200);
    expect(await probe(plain)).toMatchObject({ status: 403, body: { errors: [{ code: 'APP_ACCESS_DENIED' }] } });
    await f.setFlag(false);
    expect((await probe(scoped)).status).toBe(403);
  });

  it('is switched per site', async () => {
    await f.setFlag(true, f.siteB);
    const onB = await f.key({ agentScope: 'orchestra', siteId: f.siteB });
    expect((await probe(onB)).status).toBe(200);
    expect((await probe(scoped)).status).toBe(403);
    // The key of A does not authenticate on B at all.
    expect((await probe({ ...scoped, siteId: f.siteB })).status).toBe(401);
  });

  it('keeps every unlisted route closed with the flag on', async () => {
    await f.setFlag(true);
    const unlisted = agentRoutes().filter(({ method, path }) => !matchAgentScopedRoute(method, path));
    expect(unlisted.length).toBeGreaterThan(40);
    for (const { method, path } of unlisted) {
      expect(await f.request(scoped, method, path), `${method} ${path}`).toEqual(await f.request(plain, method, path));
    }
    for (const path of ['/api/v1/agent/tools/', '/api/v1/agent//tools', '/api/v1/agent/tools%2F', '/api/v1/agent/tools%2Fx', '/api/v1/agent/x/%2e%2e/tools%00']) {
      expect((await f.request(scoped, 'GET', path)).status, path).toBe(403);
    }
    // An encoded letter is decoded before the guards and the router alike: the same route.
    expect((await f.request(scoped, 'GET', '/api/v1/agent/%74ools')).status).toBe(200);
  });

  it('refuses a scoped key that holds an administrator role', async () => {
    await f.setFlag(true);
    const admin = await f.key({ agentScope: 'orchestra', roleId: f.administratorRole() });
    expect(await probe(admin)).toMatchObject({ status: 403, body: { errors: [{ code: 'APP_ACCESS_DENIED' }] } });
  });

  it('ignores a scope that is only in the metadata', async () => {
    await f.setFlag(true);
    const forged = await f.key({ metadata: { agentScope: 'orchestra', agent_scope: 'orchestra' } });
    expect((await probe(forged)).status).toBe(403);
  });

  it('answers 401 for a revoked and for an expired key', async () => {
    await f.setFlag(true);
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, scoped.id));
    expect((await probe(scoped)).status).toBe(401);
    const expired = await f.key({ agentScope: 'orchestra', expiresAt: new Date(Date.now() - 1000) });
    expect((await probe(expired)).status).toBe(401);
  });

  it('stops in the router when no guard stands in front of it', async () => {
    const bare = new Hono<AppEnv>();
    bare.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', f.siteA);
      c.set('runtime', {} as never);
      c.set('access', { admin: true } as never);
      c.set('auth', {
        type: 'api_key',
        apiKeyId: scoped.id,
        roles: [],
        raw: {},
        apiKey: { scope: 'site', prefix: 'lbk_', agentScope: 'orchestra' },
      });
      await next();
    });
    bare.route('/api/v1/agent', agentRouter);
    const before = await db.$count(agentGoals);
    for (const { method, path } of agentRoutes()) {
      const res = await bare.request(path, { method }, {});
      expect({ status: res.status, body: await res.json() }, `${method} ${path}`).toMatchObject({
        status: 403,
        body: { errors: [{ code: 'AGENT_SCOPE_FORBIDDEN' }] },
      });
    }
    expect(await db.$count(agentGoals)).toBe(before);
  });
});
