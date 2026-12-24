import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import { agentGoals, agentRuns, organizations, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { withAuth } from '../../middleware/auth';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withTenant } from '../../middleware/tenant';
import { agentRouter } from '../../routes/agent';
import { provisionSite } from '../../services/site-provisioning';

/**
 * Shared fixture of the agent run contract suites (#1116): two sites of one
 * organization, an administrator of both, and the real authentication and guard
 * chain in the order `index.ts` mounts it, on REAL PostgreSQL.
 */

const SECRET = 'agent-run-contract-test-signing-key';

export interface ContractResponse {
  status: number;
  // Response bodies are asserted on, not typed.
  body: any;
}

export interface Caller {
  token: string;
  siteId: string;
}

export interface ContractFixture {
  siteA: string;
  siteB: string;
  adminId: string;
  app: Hono<AppEnv>;
  env: AppEnv['Bindings'];
  /** The administrator's session on a site. */
  admin(siteId?: string): Promise<Caller>;
  request(caller: Caller, method: string, path: string, body?: unknown): Promise<ContractResponse>;
  goal(values?: Partial<typeof agentGoals.$inferInsert>): Promise<string>;
  run(goalId: string, values?: Partial<typeof agentRuns.$inferInsert>): Promise<string>;
  reset(): Promise<void>;
  clean(): Promise<void>;
}

export function contractFixture(db: Database, prefix: string): ContractFixture {
  const org = `org_${prefix}`;
  const siteA = `site_${prefix}_a`;
  const siteB = `site_${prefix}_b`;
  const adminId = `usr_${prefix}_admin`;
  const env = { JWT_SECRET: SECRET } as unknown as AppEnv['Bindings'];
  let cache = new MemoryCacheProvider();

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('runtime', { cache } as never);
    c.set('requestId', `req_${prefix}`);
    await next();
  });
  app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
  app.route('/api/v1/agent', agentRouter);

  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [siteA, siteB]));
    await db.delete(organizations).where(eq(organizations.id, org));
    await db.delete(users).where(eq(users.id, adminId));
  };

  return {
    siteA,
    siteB,
    adminId,
    app,
    env,
    async admin(siteId = siteA) {
      const token = await new SignJWT({ userId: adminId, siteId, tokenVersion: 0 })
        .setProtectedHeader({ alg: 'HS256' })
        .setAudience('studio')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(SECRET));
      return { token, siteId };
    },
    async request(caller, method, path, body) {
      const res = await app.request(
        path,
        {
          method,
          headers: { authorization: `Bearer ${caller.token}`, 'X-Lumi-Site': caller.siteId, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        env,
      );
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    },
    async goal(values = {}) {
      const [row] = await db.insert(agentGoals).values({ siteId: siteA, title: 'g', ...values }).returning({ id: agentGoals.id });
      return row!.id;
    },
    async run(goalId, values = {}) {
      const [row] = await db
        .insert(agentRuns)
        .values({ siteId: siteA, goalId, status: 'succeeded', ...values })
        .returning({ id: agentRuns.id });
      return row!.id;
    },
    async reset() {
      cache = new MemoryCacheProvider();
      await clean();
      await db.insert(organizations).values({ id: org, slug: org, name: org });
      await db.insert(users).values({ id: adminId, email: `${adminId}@example.test`, status: 'active' });
      for (const id of [siteA, siteB]) {
        const site = await provisionSite(db, { id, name: id, organizationId: org });
        await db.insert(userSites).values({ userId: adminId, siteId: id, roleId: site.administratorRoleId });
      }
    },
    clean,
  };
}
