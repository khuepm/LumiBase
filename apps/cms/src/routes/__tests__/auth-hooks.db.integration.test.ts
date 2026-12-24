import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import {
  cdcChangeEvents,
  flowRuns,
  flows,
  organizations,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import type { AuthHooks } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { withTenant } from '../../middleware/tenant';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import { hashPassword } from '../../services/auth/password';
import { readPublicMetadata, readUserMetadata, writeUserMetadata } from '../../services/auth/user-metadata';
import { processFlowEventJob, type FlowEventJob } from '../../services/flow-dispatch';
import { provisionSite } from '../../services/site-provisioning';
import { authRouter } from '../auth';

/**
 * Auth hooks, auth events and user metadata on Postgres, through the real
 * `authRouter`. Skips without DATABASE_URL.
 */
const ORG = 'org_auth_hooks';
const SITE = 'site_auth_hooks';
const OTHER = 'site_auth_hooks_other';
const USER = 'user_auth_hooks';
const EMAIL = 'member@corp-hooks.test';
const NEW_EMAIL = 'newcomer@corp-hooks.test';
const PASSWORD = 'Auth-Hooks-Password-1!';
const SECRET = 'auth-hooks-integration-signing-test-only';

describe.skipIf(!hasDbIntegrationUrl)('auth hooks and events (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let jobs: Array<{ queue: string; data: FlowEventJob }>;

  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.email, [EMAIL, NEW_EMAIL]));
  };
  const post = (path: string, body: unknown) =>
    Promise.resolve(
      app.request(
        `/api/v1/auth/${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE, 'cf-connecting-ip': '192.0.2.44' },
          body: JSON.stringify(body),
        },
        { JWT_SECRET: SECRET } as AppEnv['Bindings'],
      ),
    );
  const hooks = (authHooks: AuthHooks<RuntimeContext>) => {
    resetPlatformSeamsForTests();
    registerPlatformSeams({ authHooks });
  };
  const login = async () => {
    const res = await post('login', { email: EMAIL, password: PASSWORD });
    return { status: res.status, body: (await res.json()) as { data: { token: string; refreshToken: string } } };
  };

  beforeAll(async () => {
    db = await connectDbIntegration('auth-hooks');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', {
        cache: new MemoryCacheProvider(),
        rateLimiter: new MemoryRateLimiter(),
        queue: {
          enqueue: async (queue: string, _name: string, data: FlowEventJob) => {
            jobs.push({ queue, data });
            return 'job';
          },
        },
      } as never);
      await next();
    });
    app.use('*', withTenant());
    app.route('/api/v1/auth', authRouter);
  });

  beforeEach(async () => {
    jobs = [];
    resetPlatformSeamsForTests();
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Auth hooks' });
    await provisionSite(db, { id: SITE, name: 'Auth hooks site', organizationId: ORG });
    await provisionSite(db, { id: OTHER, name: 'Auth hooks other', organizationId: ORG });
    await db.insert(users).values({ id: USER, email: EMAIL, passwordHash: await hashPassword(PASSWORD), status: 'active' });
    await db.insert(userSites).values({ userId: USER, siteId: SITE });
    await db
      .insert(settings)
      .values({ siteId: SITE, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 } });
  });
  afterEach(resetPlatformSeamsForTests);
  afterAll(async () => {
    if (db) await clean();
  });

  it('a flow runs on user.created, and the feed records it without the address', async () => {
    const [flow] = await db
      .insert(flows)
      .values({
        siteId: SITE,
        name: 'Welcome',
        status: 'active',
        triggerType: 'event',
        triggerOptions: { authEvent: 'user.created' },
        graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', options: { message: 'hi' } }] },
      } as never)
      .returning({ id: flows.id });

    expect((await post('register', { email: NEW_EMAIL, password: PASSWORD })).status).toBe(202);
    await vi.waitFor(() => expect(jobs.filter((j) => j.queue === 'flow-events')).toHaveLength(1), { timeout: 5_000 });
    const job = jobs.find((j) => j.queue === 'flow-events')!.data;
    expect(job).toMatchObject({ siteId: SITE, flowId: flow!.id, input: { event: { type: 'user.created', method: 'password' } } });

    await processFlowEventJob(db, job, undefined, { cache: new MemoryCacheProvider() });
    const runs = await db.select().from(flowRuns).where(eq(flowRuns.flowId, flow!.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('success');

    const rows = await db
      .select()
      .from(cdcChangeEvents)
      .where(and(eq(cdcChangeEvents.siteId, SITE), eq(cdcChangeEvents.collection, 'auth:user.created')));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(NEW_EMAIL);
  });

  it('a sign-up hook refuses by domain, the same way for a taken address', async () => {
    hooks({
      beforeSignUp: {
        onFailure: 'deny',
        run: async () => ({ allowed: false, code: 'DOMAIN_NOT_ALLOWED', message: 'Not this domain.' }),
      },
    });
    const fresh = await post('register', { email: NEW_EMAIL, password: PASSWORD });
    const taken = await post('register', { email: EMAIL, password: PASSWORD });
    expect([fresh.status, taken.status]).toEqual([403, 403]);
    expect(await fresh.json()).toEqual(await taken.json());
    expect(await db.select({ id: users.id }).from(users).where(eq(users.email, NEW_EMAIL))).toEqual([]);
  });

  it('claims come from metadata at sign-in and again at refresh; a refused refresh keeps the session', async () => {
    await writeUserMetadata(db, SITE, USER, { publicMetadata: { plan: 'free' }, privateMetadata: { risk: 1 } });
    let refuse = false;
    hooks({
      beforeTokenIssue: {
        onFailure: 'deny',
        run: async (_ctx, input) => {
          if (refuse) throw new Error('policy store down');
          return { allowed: true, claims: { plan: (await input.loadMetadata()).public.plan, sid: 'forged' } };
        },
      },
    });
    const first = await login();
    expect(first.status).toBe(200);
    const signedIn = decodeJwt(first.body.data.token);
    expect(signedIn.plan).toBe('free');
    expect(signedIn.sid).not.toBe('forged');

    await writeUserMetadata(db, SITE, USER, { publicMetadata: { plan: 'gold' } });
    refuse = true;
    expect((await post('refresh', { refreshToken: first.body.data.refreshToken })).status).toBe(503);
    refuse = false;
    const renewed = await post('refresh', { refreshToken: first.body.data.refreshToken });
    expect(renewed.status).toBe(200);
    const claims = decodeJwt(((await renewed.json()) as { data: { token: string } }).data.token);
    expect(claims).toMatchObject({ plan: 'gold', sid: signedIn.sid });
  });

  it('metadata is per site, the halves are written apart, and the public read never returns the private one', async () => {
    await writeUserMetadata(db, SITE, USER, { publicMetadata: { a: 1 }, privateMetadata: { secret: 'x' } });
    await writeUserMetadata(db, SITE, USER, { publicMetadata: { a: 2 } });
    expect(await readUserMetadata(db, SITE, USER)).toEqual({ public: { a: 2 }, private: { secret: 'x' } });
    expect(await readPublicMetadata(db, SITE, USER)).toEqual({ a: 2 });
    expect(await readUserMetadata(db, OTHER, USER)).toEqual({ public: {}, private: {} });
  });

  it('a failed sign-in is reported only to a site the account belongs to', async () => {
    const failures = () =>
      db
        .select({ id: cdcChangeEvents.id })
        .from(cdcChangeEvents)
        .where(and(eq(cdcChangeEvents.siteId, SITE), eq(cdcChangeEvents.collection, 'auth:user.login_failed')));
    expect((await post('login', { email: EMAIL, password: 'wrong-password' })).status).toBe(401);
    await vi.waitFor(async () => expect(await failures()).toHaveLength(1), { timeout: 5_000 });

    await db.delete(userSites).where(and(eq(userSites.userId, USER), eq(userSites.siteId, SITE)));
    expect((await post('login', { email: EMAIL, password: 'wrong-password' })).status).toBe(401);
    await new Promise((r) => setTimeout(r, 300));
    expect(await failures()).toHaveLength(1);
  });
});
