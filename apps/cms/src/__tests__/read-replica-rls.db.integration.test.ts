/**
 * Row-level security on a real streaming standby (#929, ADR-872). Runs the real
 * `withDb` + `withRls` with `LUMIBASE_DB_RLS=enforce` and reads through
 * `c.get('readDb')` WITHOUT a `site_id` filter, so only the database keeps the
 * two sites apart.
 *
 *   docker compose -f docker/docker-compose.replica.yml up -d --wait
 *   DATABASE_URL=postgresql://lumibase:lumibase@localhost:55872/lumibase \
 *   LUMIBASE_TEST_REPLICA_URL=postgresql://lumibase:lumibase@localhost:55873/lumibase \
 *     pnpm -F @lumibase/cms exec vitest --run src/__tests__/read-replica-rls.db.integration.test.ts
 */
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import { items, type Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { withDb } from '../middleware/db';
import { withRls } from '../middleware/rls';
import { ReadReplicaWriteError } from '../services/read-database';
import { probeReplica } from '../services/replica-probe';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl, hasReplicaIntegrationUrl } from './helpers/db-harness';
import { createReplicaTestDatabase, type ReplicaTestDatabase } from './helpers/replica-fixture';
import { seedItemReadFixture, SITE_A, SITE_B } from './helpers/item-read-fixture';

const ENFORCE = { LUMIBASE_ENV: 'test', LUMIBASE_DB_RLS: 'enforce' };

describe.skipIf(!hasDbIntegrationUrl)('RLS on the read replica (#929)', () => {
  describe.skipIf(!hasReplicaIntegrationUrl)('with a streaming standby', () => {
    let db: Database;
    let fx: ReplicaTestDatabase;
    let provider: PostgresDatabaseProvider;

    function build(database = provider) {
      const app = new Hono<AppEnv>();
      app.use('*', async (c, next) => {
        c.set('runtime', { database } as unknown as AppEnv['Variables']['runtime']);
        c.set('siteId', c.req.header('x-site') ?? '');
        await next();
      });
      app.use('*', withDb(), withRls());
      // No site filter on purpose.
      app.get('/sites', async (c) => {
        const rows = await c.get('readDb')!.select({ siteId: items.siteId }).from(items);
        return c.json(rows.map((r) => r.siteId));
      });
      return (site: string) => app.request('/sites', { headers: { 'x-site': site } }, ENFORCE);
    }

    beforeAll(async () => {
      db = await connectDbIntegration('read-replica-rls');
      fx = await createReplicaTestDatabase(dbIntegrationUrl!);
      await seedItemReadFixture(fx.ownerUrl, 5);
      await fx.waitForReplay();
      provider = new PostgresDatabaseProvider(fx.appUrl, fx.sysUrl, { url: fx.onStandby(fx.appUrl), max: 2 });
    }, 180_000);

    afterAll(async () => {
      await provider?.close();
      await fx?.drop();
      if (!db) return;
      await (db as unknown as { $client: postgres.Sql }).$client.end({ timeout: 5 });
    }, 60_000);

    it('reads come from the standby and hold only the request site', async () => {
      const read = build();
      const [row] = await provider.getReadConnection()`SELECT pg_is_in_recovery() AS standby`;
      expect(row?.standby).toBe(true);
      for (const site of [SITE_A, SITE_B]) {
        const res = await read(site);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(Array(5).fill(site));
      }
    });

    it('the scope does not leak between interleaved requests on two pooled connections', async () => {
      const read = build();
      const sites = Array.from({ length: 40 }, (_, i) => (i % 2 ? SITE_A : SITE_B));
      const seen = await Promise.all(sites.map(async (s) => (await (await read(s)).json()) as string[]));
      seen.forEach((rows, i) => expect(rows).toEqual(Array(5).fill(sites[i])));
    });

    it('an unscoped statement on the replica sees nothing', async () => {
      const [row] = await provider.getReadConnection()`SELECT count(*)::int AS n FROM lumibase_items`;
      expect(row?.n).toBe(0);
    });

    it('a write through the replica db fails with a named error, and PostgreSQL refuses it as well (#930)', async () => {
      const app = new Hono<AppEnv>();
      let error: unknown;
      app.use('*', async (c, next) => {
        c.set('runtime', { database: provider } as unknown as AppEnv['Variables']['runtime']);
        c.set('siteId', SITE_A);
        await next();
      });
      app.use('*', withDb(), withRls());
      app.get('/', (c) => {
        try {
          (c.get('readDb') as unknown as Database).delete(items);
        } catch (err) {
          error = err;
        }
        return c.json({});
      });
      expect((await app.request('/', {}, ENFORCE)).status).toBe(200);
      expect(error).toBeInstanceOf(ReadReplicaWriteError);
      await expect(provider.getReadConnection()`DELETE FROM lumibase_items`).rejects.toMatchObject({ code: '25006' });
    });

    it('the probe refuses a replica role that bypasses RLS, which would leak, and accepts the app role', async () => {
      const bypass = new PostgresDatabaseProvider(fx.appUrl, fx.sysUrl, { url: fx.onStandby(fx.sysUrl) });
      const probe = (p: PostgresDatabaseProvider) =>
        probeReplica({ primary: p.getConnection(), replica: p.getReadConnection(), rlsMode: 'enforce', maxLagMs: 5_000 });
      try {
        expect((await probe(bypass)).state).toBe('role-mismatch');
        expect((await probe(provider)).state).toBe('healthy');
      } finally {
        await bypass.close();
      }
    });
  });
});
