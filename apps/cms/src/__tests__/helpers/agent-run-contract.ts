import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  agentGoals,
  agentRuns,
  apiKeyPolicies,
  apiKeyRoles,
  apiKeys,
  collections,
  fields,
  items,
  organizations,
  permissions,
  policies,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { withAuth } from '../../middleware/auth';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withTenant } from '../../middleware/tenant';
import { releaseFlagsRouter } from '../../modules/release-flags';
import { agentRouter } from '../../routes/agent';
import { processAgentRunJob, type AgentRunJobPayload } from '../../services/agent-run-worker';
import { PermissionService } from '../../services/permission-service';
import { AGENT_SCOPED_CREDENTIALS_FLAG } from '../../services/agent-scoped-credential';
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
  /** A site API key; with `agentScope`, an agent-scoped one. */
  key(values?: Partial<typeof apiKeys.$inferInsert> & { roleId?: string }): Promise<Caller & { id: string }>;
  /** The role an administrator holds on a site. */
  administratorRole(siteId?: string): string;
  /** Jobs the routes have enqueued and {@link ContractFixture.work} has not run. */
  jobs: AgentRunJobPayload[];
  /** Makes the next enqueue fail. */
  breakQueue(): void;
  /** Whether the deployment has the agent-runs queue. */
  setQueue(available: boolean): void;
  /** Orphans the site's compiled permissions, as the routes that change them do. */
  permissionsChanged(siteId?: string): Promise<void>;
  /** Runs every queued job with the real worker. */
  work(): Promise<void>;
  /**
   * A `posts` collection with one item, and a policy that lets a key read,
   * create, update and delete its `title` but not see its `internal` note.
   */
  posts(siteId?: string): Promise<{ policyId: string; itemId: string }>;
  attachPolicy(keyId: string, policyId: string, siteId?: string): Promise<void>;
  /** Switches the scoped-credential flag for a site the way an administrator does. */
  setFlag(enabled: boolean, siteId?: string): Promise<void>;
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
  // Released on the deployment; each site still has to switch it on.
  const env = { JWT_SECRET: SECRET, LUMIBASE_RELEASE_FLAGS: `${AGENT_SCOPED_CREDENTIALS_FLAG}=on` } as unknown as AppEnv['Bindings'];
  let cache = new MemoryCacheProvider();
  const jobs: AgentRunJobPayload[] = [];
  let queueBroken = false;
  let queueAvailable = true;
  const queue = {
    supportsQueue: () => queueAvailable,
    enqueue: async (_queue: string, _name: string, payload: AgentRunJobPayload) => {
      if (queueBroken) {
        queueBroken = false;
        throw new Error('queue down');
      }
      jobs.push(structuredClone(payload));
      return 'job';
    },
  };
  const administratorRoles = new Map<string, string>();
  let keys = 0;

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('runtime', { cache, queue } as never);
    c.set('requestId', `req_${prefix}`);
    await next();
  });
  app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
  app.route('/api/v1/agent', agentRouter);
  app.route('/api/v1/release-flags', releaseFlagsRouter);

  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [siteA, siteB]));
    await db.delete(organizations).where(eq(organizations.id, org));
    await db.delete(users).where(eq(users.id, adminId));
  };

  const fixture: ContractFixture = {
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
    async key({ roleId, ...values } = {}) {
      keys += 1;
      const siteId = values.siteId ?? siteA;
      const prefix = values.prefix ?? 'lbk_';
      const token = `${prefix}${prefix}_${keys}_${crypto.randomUUID()}`;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const [row] = await db
        .insert(apiKeys)
        .values({ siteId, name: `key ${keys}`, prefix, tokenHash: Buffer.from(digest).toString('hex'), ...values })
        .returning({ id: apiKeys.id });
      if (roleId) await db.insert(apiKeyRoles).values({ siteId, apiKeyId: row!.id, roleId });
      return { token, siteId, id: row!.id };
    },
    jobs,
    breakQueue: () => {
      queueBroken = true;
    },
    setQueue: (available) => {
      queueAvailable = available;
    },
    permissionsChanged: (siteId = siteA) => PermissionService.bumpVersion(cache, siteId),
    async work() {
      for (const job of jobs.splice(0)) {
        await processAgentRunJob({ db, cache, env: { LLM_PROVIDER: 'echo', LUMIBASE_ENV: 'development' } } as never, job);
      }
    },
    async posts(siteId = siteA) {
      const [collection] = await db.insert(collections).values({ siteId, name: 'posts', label: 'Posts' }).returning();
      await db.insert(fields).values(
        ['title', 'internal'].map((name) => ({ siteId, collectionId: collection!.id, name, type: 'string', interface: 'input' })),
      );
      const [item] = await db
        .insert(items)
        .values({ siteId, collectionId: collection!.id, data: { title: 'First', internal: `hidden-${siteId}` } })
        .returning();
      const policyId = `pol_${siteId}`;
      await db.insert(policies).values({ id: policyId, siteId, name: policyId, key: policyId, adminAccess: false, appAccess: false });
      await db.insert(permissions).values(
        ['read', 'create', 'update', 'delete'].map((action) => ({ siteId, policyId, collection: 'posts', action, fields: ['title'] })),
      );
      return { policyId, itemId: item!.id };
    },
    async attachPolicy(keyId, policyId, siteId = siteA) {
      await db.insert(apiKeyPolicies).values({ siteId, apiKeyId: keyId, policyId, priority: 0 });
    },
    administratorRole: (siteId = siteA) => administratorRoles.get(siteId)!,
    async setFlag(enabled, siteId = siteA) {
      const res = await fixture.request(await fixture.admin(siteId), 'PUT', '/api/v1/release-flags/site', {
        flags: { [AGENT_SCOPED_CREDENTIALS_FLAG]: enabled },
      });
      if (res.status !== 200) throw new Error(`could not switch the flag: ${JSON.stringify(res)}`);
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
      jobs.length = 0;
      queueBroken = false;
      await clean();
      await db.insert(organizations).values({ id: org, slug: org, name: org });
      await db.insert(users).values({ id: adminId, email: `${adminId}@example.test`, status: 'active' });
      for (const id of [siteA, siteB]) {
        const site = await provisionSite(db, { id, name: id, organizationId: org });
        administratorRoles.set(id, site.administratorRoleId);
        await db.insert(userSites).values({ userId: adminId, siteId: id, roleId: site.administratorRoleId });
      }
    },
    clean,
  };
  return fixture;
}

/** Every route `routes/agent.ts` declares, read from its source, with `x` for each parameter. */
export function agentRoutes(source = readFileSync(resolve(__dirname, '../../routes/agent.ts'), 'utf8')) {
  return [...source.matchAll(/agentRouter\.(get|post|put|patch|delete|all)\(\s*'([^']+)'/g)].map((match) => ({
    method: match[1] === 'all' ? 'GET' : match[1]!.toUpperCase(),
    route: match[2]!,
    path: `/api/v1/agent${match[2]!.replace(/:[A-Za-z]+/g, 'x')}`,
  }));
}
