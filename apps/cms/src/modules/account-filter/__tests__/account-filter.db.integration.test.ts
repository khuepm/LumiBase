import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryRateLimiter, type MembershipFilterProvider, type RuntimeContext } from '@lumibase/runtime';

import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { cloudflareFilter } from '../../../membership-filter/__tests__/harness';
import { ACCOUNT_CHECK_MAX_EMAILS, adminAccountExistenceRouter } from '../../../routes/admin-account-existence';
import { inviteUserToSite } from '../../email-identity/invite';
import { loadEmailIdentityMode } from '../../email-identity/service';
import { accountFilterKey, MAX_SYNC_AGE_MS } from '../config';
import { checkSiteAccounts, noteSiteMembers } from '../service';
import { sweepAccountFilters } from '../sweep';

/** Account filter (#1183) over real Postgres and the Durable Object store. */

const DOMAIN = 'acctfilter-it.test';
const SITE = 'site_acctfilter_it';
const OTHER = 'site_acctfilter_it_other';
const env = { LUMIBASE_ACCOUNT_FILTER: 'true' };
const HOUR = 60 * 60 * 1000;

describe.skipIf(!hasDbIntegrationUrl)('account filter — DB integration', () => {
  let db: Database;
  let filter: MembershipFilterProvider;
  let runtime: Pick<RuntimeContext, 'membershipFilter'>;
  let clock: { now: number };

  const at = (name: string) => `${name}@${DOMAIN}`;
  const deps = () => ({ db, runtime, env });
  const sweep = () => sweepAccountFilters({ ...deps(), now: () => clock.now });
  const check = (emails: string[], siteId = SITE) => checkSiteAccounts(deps(), siteId, emails, clock.now);

  async function member(name: string, siteId = SITE): Promise<string> {
    const [user] = await db.insert(users).values({ email: at(name), status: 'active' }).returning({ id: users.id });
    await db.insert(userSites).values({ userId: user!.id, siteId });
    return user!.id;
  }

  async function cleanup(): Promise<void> {
    await db.delete(userSites).where(inArray(userSites.siteId, [SITE, OTHER]));
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.execute(sql`DELETE FROM lumibase_audit_log WHERE site_id IN (${SITE}, ${OTHER})`);
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('account-filter');
  });

  afterAll(async () => {
    if (!db) return;
    await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: SITE },
      { organizationId: org, id: OTHER, name: OTHER },
    ]);
    clock = { now: Date.now() };
    filter = cloudflareFilter({ clock }).filter;
    runtime = { membershipFilter: filter };
  });

  it('falls back to the database with no filter, no backend or the feature off', async () => {
    await member('a');
    const expected = { exists: [true, false], source: 'database' };
    expect(await check([at('a'), at('b')])).toEqual(expected);
    await sweep();
    expect((await check([at('a')])).source).toBe('filter');
    expect(await checkSiteAccounts({ ...deps(), env: {} }, SITE, [at('a'), at('b')], clock.now)).toEqual(expected);
    runtime = {};
    expect(await check([at('a'), at('b')])).toEqual(expected);
    runtime = { membershipFilter: { ...stub, isAvailable: async () => false } };
    expect(await check([at('a'), at('b')])).toEqual(expected);
    runtime = { membershipFilter: { ...stub, mightContain: async () => { throw new Error('backend down'); } } };
    expect(await check([at('a'), at('b')])).toEqual(expected);
  });

  it('cold-starts from the database and answers per site, case-insensitively', async () => {
    await member('a');
    await member('elsewhere', OTHER);
    expect(await sweep()).toMatchObject({ failed: 0 });
    expect(await check([at('A'), at('elsewhere'), at('nobody'), at('a')])).toEqual({
      exists: [true, false, false, true],
      source: 'filter',
    });
    expect((await check([at('elsewhere')], OTHER)).exists).toEqual([true]);
  });

  it('answers misses without an account query and refutes false positives', async () => {
    await member('a');
    await sweep();
    const select = vi.spyOn(db, 'select');
    await check([at('nobody-1'), at('nobody-2')]);
    // Only the email identity mode, whatever the batch size.
    expect(select).toHaveBeenCalledTimes(1);
    select.mockRestore();

    await filter.add(accountFilterKey(SITE), [at('phantom')]);
    expect((await check([at('phantom')])).exists).toEqual([false]);
  });

  it('sees a new member at once when the write path reports it', async () => {
    await sweep();
    await member('seed');
    await sweep();
    const invited = await inviteUserToSite(db, { siteId: SITE, email: at('new') });
    if (!invited.ok) throw new Error(invited.code);
    await noteSiteMembers(deps(), SITE, [invited.user.id]);
    expect(await check([at('new')])).toEqual({ exists: [true], source: 'filter' });
  });

  it('the next sweep picks up a member and an email change the write path missed', async () => {
    const id = await member('a');
    await sweep();
    await member('missed');
    await db.update(users).set({ email: at('renamed'), updatedAt: new Date() }).where(eq(users.id, id));
    clock.now += HOUR;
    expect(await sweep()).toMatchObject({ rebuilt: 0, failed: 0 });
    expect(await check([at('missed'), at('renamed'), at('a')])).toEqual({ exists: [true, true, false], source: 'filter' });
  });

  it('does not trust a filter the sweep has stopped maintaining', async () => {
    await member('a');
    await sweep();
    await member('missed');
    clock.now += MAX_SYNC_AGE_MS + 1;
    expect(await check([at('missed')])).toEqual({ exists: [true], source: 'database' });
  });

  it('keeps members that join while a rebuild is scanning', async () => {
    await member('a');
    await sweep();
    clock.now += 25 * HOUR;
    const original = filter.addToRebuild.bind(filter);
    let joined = false;
    vi.spyOn(filter, 'addToRebuild').mockImplementation(async (key, token, keys) => {
      await original(key, token, keys);
      if (!joined && key === accountFilterKey(SITE)) {
        joined = true;
        await noteSiteMembers(deps(), SITE, [await member('joined-mid-rebuild')]);
      }
    });
    expect((await sweep()).rebuilt).toBeGreaterThan(0);
    expect(joined).toBe(true);
    expect(await check([at('joined-mid-rebuild'), at('a')])).toEqual({ exists: [true, true], source: 'filter' });
  });

  it('reports removed members and deleted accounts as absent, and drops both on rebuild', async () => {
    const removed = await member('removed');
    const deleted = await member('deleted');
    await member('stays');
    await sweep();
    await db.delete(userSites).where(and(eq(userSites.siteId, SITE), eq(userSites.userId, removed)));
    await db.update(users).set({ status: 'deleted' }).where(eq(users.id, deleted));
    expect((await check([at('removed'), at('deleted')])).exists).toEqual([false, false]);

    const key = accountFilterKey(SITE);
    expect((await filter.mightContain(key, [at('removed'), at('deleted')]))?.mightContain).toEqual([true, true]);
    clock.now += 25 * HOUR;
    await sweep();
    expect((await filter.mightContain(key, [at('removed'), at('deleted'), at('stays')]))?.mightContain)
      .toEqual([false, false, true]);
  });

  it('still rebuilds a site whose only member was deleted', async () => {
    const id = await member('only');
    await sweep();
    await db.update(users).set({ status: 'deleted', updatedAt: new Date() }).where(eq(users.id, id));
    clock.now += 25 * HOUR;
    await sweep();
    expect(await check([at('only')])).toEqual({ exists: [false], source: 'filter' });
    expect((await filter.mightContain(accountFilterKey(SITE), [at('only')]))?.mightContain).toEqual([false]);
  });

  it('ignores a filter built under another email identity mode until it is rebuilt', async () => {
    await member('a');
    const mode = await loadEmailIdentityMode(db);
    const key = accountFilterKey(SITE);
    const token = (await filter.beginRebuild(
      key,
      { capacity: 1_000, errorRate: 0.01, tag: mode === 'exact' ? 'root' : 'exact' },
      { leaseMs: 1_000 },
    ))!;
    await filter.commitRebuild(key, token);
    // Its keys follow the other mode, so a miss there proves nothing.
    expect(await check([at('a')])).toEqual({ exists: [true], source: 'database' });
    await sweep();
    expect(await check([at('a'), at('nobody')])).toEqual({ exists: [true, false], source: 'filter' });
  });

  describe('POST /check', () => {
    async function call(opts: { userId: string; apiKeyId?: string; emails?: unknown; rateLimiter?: unknown }) {
      const app = new Hono<AppEnv>();
      app.use('*', async (c, next) => {
        c.set('db', db);
        c.set('siteId', SITE);
        c.set('auth', { userId: opts.userId, apiKeyId: opts.apiKeyId, roles: ['admin'] } as never);
        c.set('runtime', { ...runtime, rateLimiter: 'rateLimiter' in opts ? opts.rateLimiter : new MemoryRateLimiter() } as never);
        await next();
      });
      app.route('/', adminAccountExistenceRouter);
      return app.request('/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emails: opts.emails ?? [at('a'), at('b')] }),
      }, env as never);
    }

    class Rollback extends Error {}

    /**
     * Run as the bootstrap admin inside a transaction that is rolled back: the
     * flag is instance-wide, and other suites use this database concurrently.
     */
    async function asBootstrap(id: string, run: () => Promise<void>): Promise<void> {
      const outer = db;
      try {
        await outer.transaction(async (tx) => {
          await tx.update(users).set({ isBootstrap: false }).where(eq(users.isBootstrap, true));
          await tx.update(users).set({ isBootstrap: true }).where(eq(users.id, id));
          db = tx as unknown as Database;
          await run();
          throw new Rollback();
        });
      } catch (err) {
        if (!(err instanceof Rollback)) throw err;
      } finally {
        db = outer;
      }
    }

    it('answers the bootstrap admin and audits counts, not addresses', async () => {
      const id = await member('a');
      await sweep();
      await asBootstrap(id, async () => {
        const res = await call({ userId: id });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          data: [{ email: at('a'), exists: true }, { email: at('b'), exists: false }],
          meta: { source: 'filter' },
        });
        const rows = (await db.execute(sql`
          SELECT metadata FROM lumibase_audit_log
           WHERE site_id = ${SITE} AND event = 'account_existence_checked'`)) as unknown as Array<{ metadata: unknown }>;
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows[0]!.metadata)).not.toContain(DOMAIN);
      });
    });

    it('refuses other admins, API keys, oversized batches and a missing rate limiter', async () => {
      const id = await member('a');
      expect((await call({ userId: id })).status).toBe(403);
      await asBootstrap(id, async () => {
        expect((await call({ userId: id, apiKeyId: 'key_1' })).status).toBe(403);
        expect((await call({ userId: id, rateLimiter: undefined })).status).toBe(503);
        expect((await call({ userId: id, emails: [] })).status).toBe(400);
        const many = Array.from({ length: ACCOUNT_CHECK_MAX_EMAILS + 1 }, (_, i) => at(`u${i}`));
        expect((await call({ userId: id, emails: many })).status).toBe(400);
        const limiter = new MemoryRateLimiter();
        const statuses: number[] = [];
        for (let i = 0; i < 61; i += 1) statuses.push((await call({ userId: id, rateLimiter: limiter })).status);
        expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
        expect(statuses[60]).toBe(429);
      });
    });
  });
});

const stub: MembershipFilterProvider = {
  isAvailable: async () => true,
  add: async () => {},
  mightContain: async () => null,
  info: async () => null,
  beginRebuild: async () => null,
  addToRebuild: async () => {},
  commitRebuild: async () => {},
  abortRebuild: async () => {},
  markSynced: async () => {},
};
