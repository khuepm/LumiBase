import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  agentApprovals,
  agentArtifacts,
  agentGoals,
  agentRoles,
  agentRuns,
  agentToolCalls,
  apiKeys,
  settings,
  type Database,
} from '@lumibase/database';
import { CONTROL_PLANE_PATHS } from '../middleware/control-plane-access-guard';
import { AGENT_SCOPE_DENIED_ROUTES, matchAgentScopedRoute } from '../services/agent-scoped-credential';
import { agentRoutes, contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Every control-plane route against an agent-scoped key with its flag on
 * (#1116). The routes are read from the source, so one that nobody classified
 * fails here.
 */

function unclassified(routes: ReturnType<typeof agentRoutes>): string[] {
  return routes
    .filter(({ method, route, path }) => {
      const allowed = matchAgentScopedRoute(method, path) !== null;
      return allowed === AGENT_SCOPE_DENIED_ROUTES.includes(`${method} ${route}`);
    })
    .map(({ method, route }) => `${method} ${route}`);
}

describe('#1116 agent-scoped route classification', () => {
  const source = readFileSync(resolve(__dirname, '../routes/agent.ts'), 'utf8');

  it('finds every route the router registers', () => {
    // Any registration the reader's pattern does not understand would go unseen.
    const registrations = source.match(/agentRouter\s*\.\s*(?!use\()\w+\s*\(/g) ?? [];
    expect(agentRoutes(source)).toHaveLength(registrations.length);
    expect(registrations.length).toBeGreaterThan(50);
  });

  it('puts each route in exactly one list', () => {
    expect(unclassified(agentRoutes(source)), 'classify these routes in agent-scoped-credential.ts').toEqual([]);
    const known = new Set(agentRoutes(source).map(({ method, route }) => `${method} ${route}`));
    expect(AGENT_SCOPE_DENIED_ROUTES.filter((route) => !known.has(route)), 'routes that no longer exist').toEqual([]);
    expect(new Set(AGENT_SCOPE_DENIED_ROUTES).size).toBe(AGENT_SCOPE_DENIED_ROUTES.length);
  });

  it('notices a route nobody classified', () => {
    expect(unclassified(agentRoutes(`${source}\nagentRouter.get('/__probe', handler);`))).toEqual(['GET /__probe']);
  });
});

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent-scoped route matrix — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let scoped: Caller;
  let plain: Caller;
  let run: string;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-scoped-route-matrix');
    f = contractFixture(db, '1116_matrix');
    await f.reset();
    const { policyId } = await f.posts();
    const key = await f.key({ agentScope: 'orchestra' });
    await f.attachPolicy(key.id, policyId);
    scoped = key;
    plain = await f.key();
    await f.setFlag(true);
    // A failed run of its own: a retry it was let through to would write.
    run = await f.run(await f.goal({ ownerAgent: 'orchestra' }), { status: 'failed', principalAgentScope: 'orchestra' });
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  const state = async () => {
    const tables = [];
    for (const table of [agentGoals, agentRuns, agentToolCalls, agentApprovals, agentArtifacts, agentRoles, apiKeys, settings]) {
      const rows = await db.select().from(table).where(eq(table.siteId, f.siteA));
      // The key's own last-used stamp moves with every request, and its row with it.
      tables.push(rows.map((row) => JSON.stringify(row, (name, value) => (name.startsWith('lastUsed') ? undefined : value))).sort());
    }
    return tables;
  };

  it('refuses every closed agent route and changes nothing', async () => {
    const before = await state();
    const closed = agentRoutes().filter(({ method, path }) => !matchAgentScopedRoute(method, path));
    expect(closed).toHaveLength(AGENT_SCOPE_DENIED_ROUTES.length);
    for (const { method, route } of closed) {
      const path = `/api/v1/agent${route.replace(/:[A-Za-z]+/g, run)}`;
      const res = await f.request(scoped, method, path, method === 'GET' ? undefined : {});
      expect(res, `${method} ${route}`).toMatchObject({ status: 403, body: { errors: [{ code: 'APP_ACCESS_DENIED' }] } });
    }
    expect(await state()).toEqual(before);
  });

  it('refuses every other control-plane prefix', async () => {
    const prefixes = CONTROL_PLANE_PATHS.filter((path) => path !== '/api/v1/agent');
    expect(prefixes.length).toBeGreaterThan(15);
    for (const path of prefixes) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const target of [path, `${path}/x`]) {
          expect((await f.request(scoped, method, target)).status, `${method} ${target}`).toBe(403);
        }
      }
    }
  });

  it('answers /permissions/me like any other site key', async () => {
    expect(await f.request(scoped, 'GET', '/api/v1/permissions/me')).toEqual(await f.request(plain, 'GET', '/api/v1/permissions/me'));
  });
});
