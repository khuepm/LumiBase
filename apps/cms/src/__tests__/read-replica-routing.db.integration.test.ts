/**
 * Item reads through the real app with a real streaming standby (#928). Run as
 * described in `read-replica-rls.db.integration.test.ts`.
 *
 * Replay on the standby is paused to make the two databases differ, so which
 * one answered is visible in the data and not only in the log.
 */
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import { dbReadsTotal } from '../routes/metrics';
import { REVALIDATION_DISPATCH_QUEUE } from '../services/content-invalidation';
import { lastReplicaStatus, resetReadRouting } from '../services/read-routing';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl, hasReplicaIntegrationUrl } from './helpers/db-harness';
import { COLLECTION, createFixtureApp, itemId, READER, seedItemReadFixture, SITE_A, SITE_B, WRITER, type FixtureApp } from './helpers/item-read-fixture';
import { startLatencyProxy, type LatencyProxy } from './helpers/latency-proxy';
import { createReplicaTestDatabase, type ReplicaTestDatabase } from './helpers/replica-fixture';

const LIST = `/api/v1/items/${COLLECTION}`;
const ID = itemId(SITE_A, 0);

/** `connection:reason` → reads counted since the last reset. */
async function counts(): Promise<Record<string, number>> {
  const { values } = await dbReadsTotal.get();
  return Object.fromEntries(values.filter((v) => v.value > 0).map((v) => [`${v.labels.connection}:${v.labels.reason}`, v.value]));
}

describe.skipIf(!hasDbIntegrationUrl)('item reads with a read replica (#928)', () => {
  describe.skipIf(!hasReplicaIntegrationUrl)('with a streaming standby', () => {
    let db: Database;
    let fx: ReplicaTestDatabase;
    let standby: LatencyProxy;
    let provider: PostgresDatabaseProvider;
    let app: FixtureApp;

    const title = async (user: string | undefined, path = `${LIST}/${ID}`, headers?: Record<string, string>) => {
      const res = await app.request(path, { user, headers });
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: { data: { title: string } } }).data.data.title;
    };
    const rename = async (user: string, value: string) =>
      expect((await app.request(`${LIST}/${ID}`, { user, method: 'PATCH', body: { data: { title: value } } })).status).toBe(200);
    /** Read until the background probe has found the replica healthy. */
    const ready = async () => {
      await vi.waitFor(async () => {
        await title(READER);
        expect(lastReplicaStatus()?.state).toBe('healthy');
      }, 15_000);
      dbReadsTotal.reset();
    };
    const start = async (
      env: Record<string, string>,
      urls: { primary: string; read: string },
      overrides: Partial<RuntimeContext> = {},
    ) => {
      await provider?.close();
      provider = new PostgresDatabaseProvider(urls.primary, fx.sysUrl, { url: standby.rewrite(urls.read) });
      app = createFixtureApp(provider, env, overrides);
      resetReadRouting();
    };

    beforeAll(async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      db = await connectDbIntegration('read-replica-routing');
      fx = await createReplicaTestDatabase(dbIntegrationUrl!);
      await seedItemReadFixture(fx.ownerUrl, 5);
      await fx.waitForReplay();
      standby = await startLatencyProxy(fx.onStandby(fx.sysUrl), 0);
    }, 180_000);

    beforeEach(async () => {
      await start({ LUMIBASE_DB_RLS: 'enforce' }, { primary: fx.appUrl, read: fx.onStandby(fx.appUrl) });
    });
    afterEach(async () => {
      standby.restore();
      await fx.resumeReplay();
      await fx.waitForReplay();
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      await provider?.close();
      await standby?.close();
      await fx?.drop();
      if (!db) return;
      await (db as unknown as { $client: postgres.Sql }).$client.end({ timeout: 5 });
    }, 60_000);

    it('PATCH then GET: everybody reads the write from the primary, in that site and collection only', async () => {
      await ready();
      // The administrator can ask for the primary at any time.
      await title(READER, undefined, { 'x-lumibase-read-primary': '1' });
      expect(await counts()).toEqual({ 'primary:override': 1 });
      dbReadsTotal.reset();

      await fx.pauseReplay();
      expect(await title(READER)).not.toBe('after the write');
      await rename(WRITER, 'after the write');
      expect(await title(WRITER)).toBe('after the write');
      expect(await title(READER)).toBe('after the write');
      // The other site was not written: its reads stay on the replica.
      expect((await app.request(LIST, { user: READER, site: SITE_B })).status).toBe(200);
      expect(await counts()).toEqual({ 'replica:healthy': 2, 'primary:collection_write': 2 });
    });

    it('a page rebuilt on revalidation right after a publish gets the new content, list and detail', async () => {
      // The frontend: told to revalidate, it reads the list and the item again at once, as itself.
      const rebuilt: { list?: string[]; detail?: string } = {};
      const queue = {
        enqueue: async (name: string) => {
          if (name === REVALIDATION_DISPATCH_QUEUE) {
            const list = await app.request(LIST, { user: READER });
            rebuilt.list = ((await list.json()) as { data: Array<{ data: { title: string } }> }).data.map((row) => row.data.title);
            rebuilt.detail = await title(READER);
          }
          return 'job';
        },
      };
      await start(
        { LUMIBASE_DB_RLS: 'enforce' },
        { primary: fx.appUrl, read: fx.onStandby(fx.appUrl) },
        { queue } as unknown as Partial<RuntimeContext>,
      );
      await ready();
      await fx.pauseReplay();
      await rename(WRITER, 'published just now');
      expect(rebuilt.detail).toBe('published just now');
      expect(rebuilt.list).toContain('published just now');
      expect(await counts()).toEqual({ 'primary:collection_write': 2 });
    });

    it('a list on the replica holds the request site only, and its total', async () => {
      await ready();
      for (const site of [SITE_A, SITE_B]) {
        const res = await app.request(LIST, { user: READER, site });
        const body = (await res.json()) as { data: Array<{ id: string }>; meta: { total: number } };
        expect(body.meta.total).toBe(5);
        expect(body.data.every((row) => row.id.startsWith(site))).toBe(true);
      }
      expect(await counts()).toEqual({ 'replica:healthy': 2 });
    });

    it('a new item is readable by somebody else at once', async () => {
      await ready();
      await fx.pauseReplay();
      const created = await app.request(LIST, { user: WRITER, method: 'POST', body: { data: { title: 'brand new' } } });
      const { data } = (await created.json()) as { data: { id: string } };
      expect(await title(READER, `${LIST}/${data.id}`)).toBe('brand new');
      expect(await counts()).toEqual({ 'primary:collection_write': 1 });
    });

    it('an item the replica does not have is looked up on the primary', async () => {
      await ready();
      await fx.pauseReplay();
      // Written past the item service, so nothing marks the collection.
      const owner = postgres(fx.ownerUrl, { max: 1, prepare: false, onnotice: () => {} });
      try {
        await owner`
          INSERT INTO lumibase_items (id, site_id, collection_id, status, data)
          VALUES ('replica_unmarked', ${SITE_A}, ${`col_${SITE_A}`}, 'published', ${owner.json({ title: 'not replayed yet' })})`;
      } finally {
        await owner.end({ timeout: 5 });
      }
      expect(await title(READER, `${LIST}/replica_unmarked`)).toBe('not replayed yet');
      expect(await counts()).toEqual({ 'primary:not_found': 1 });
    });

    it('a replica that goes away does not fail a read', async () => {
      await ready();
      standby.cut();
      expect(await title(READER)).toBeTruthy();
      expect(await title(READER)).toBeTruthy();
      expect(await counts()).toEqual({ 'primary:fallback': 1, 'primary:replica_unhealthy': 1 });
      standby.restore();
      await ready();
      await title(READER);
      expect(await counts()).toEqual({ 'replica:healthy': 1 });
    });

    it('a replica that is too far behind is not used', async () => {
      await start({ LUMIBASE_DB_RLS: 'enforce', LUMIBASE_DB_READ_MAX_LAG_MS: '300' }, { primary: fx.appUrl, read: fx.onStandby(fx.appUrl) });
      await ready();
      await fx.pauseReplay();
      await rename(WRITER, 'not replayed');
      await vi.waitFor(async () => {
        await title(READER);
        expect(lastReplicaStatus()?.state).toBe('lagging');
      }, 15_000);
      expect(await title(READER)).toBe('not replayed');
    });

    it('/health reports the replica; readiness does not depend on it (#931)', async () => {
      await ready();
      const health = async () => (await (await app.request('/health', {})).json()) as Record<string, unknown>;
      expect(await health()).toMatchObject({ status: 'healthy', readReplica: { state: 'healthy' } });
      standby.cut();
      // `/health` is public, so it reuses a result for 5 s instead of measuring
      // per call. The outage must show once that result is too old: 5 s plus
      // one check and its repeat (1.2 s each).
      const cutAt = Date.now();
      const down = await vi.waitFor(
        async () => {
          const body = await health();
          expect(body).toMatchObject({ status: 'degraded', readReplica: { state: 'unreachable', lagMs: null } });
          return body;
        },
        { timeout: 12_000, interval: 250 },
      );
      expect(Date.now() - cutAt).toBeLessThan(5_000 + 2 * 1_200 + 1_500);
      expect(JSON.stringify(down)).not.toMatch(/127\.0\.0\.1|localhost|postgres/);
      expect((await app.request('/health/ready', {})).status).toBe(200);
    }, 30_000);

    it('works the same with LUMIBASE_DB_RLS=off on a role that bypasses RLS', async () => {
      await start({ LUMIBASE_DB_RLS: 'off' }, { primary: fx.sysUrl, read: fx.onStandby(fx.sysUrl) });
      await ready();
      await title(READER);
      expect(await counts()).toEqual({ 'replica:healthy': 1 });
    });
  });
});
