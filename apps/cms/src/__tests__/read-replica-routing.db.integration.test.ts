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
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import { dbReadsTotal } from '../routes/metrics';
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
    const start = async (env: Record<string, string>, urls: { primary: string; read: string }) => {
      await provider?.close();
      provider = new PostgresDatabaseProvider(urls.primary, fx.sysUrl, { url: standby.rewrite(urls.read) });
      app = createFixtureApp(provider, env);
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

    it('PATCH then GET: the writer sees the write, another principal may see the replica', async () => {
      await ready();
      await fx.pauseReplay();
      const before = await title(READER);
      await rename(WRITER, 'after the write');
      expect(await title(WRITER)).toBe('after the write');
      expect(await title(READER)).toBe(before);
      expect(await counts()).toEqual({ 'replica:healthy': 2, 'primary:recent_write': 1 });

      // The administrator can ask for the primary.
      expect(await title(READER, undefined, { 'x-lumibase-read-primary': '1' })).toBe('after the write');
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

    it('a new item is never reported missing to somebody else', async () => {
      await ready();
      await fx.pauseReplay();
      const created = await app.request(LIST, { user: WRITER, method: 'POST', body: { data: { title: 'brand new' } } });
      const { data } = (await created.json()) as { data: { id: string } };
      expect(await title(READER, `${LIST}/${data.id}`)).toBe('brand new');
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
      const down = await health();
      expect(down).toMatchObject({ status: 'degraded', readReplica: { state: 'unreachable', lagMs: null } });
      expect(JSON.stringify(down)).not.toMatch(/127\.0\.0\.1|localhost|postgres/);
      expect((await app.request('/health/ready', {})).status).toBe(200);
    });

    it('works the same with LUMIBASE_DB_RLS=off on a role that bypasses RLS', async () => {
      await start({ LUMIBASE_DB_RLS: 'off' }, { primary: fx.sysUrl, read: fx.onStandby(fx.sysUrl) });
      await ready();
      await title(READER);
      expect(await counts()).toEqual({ 'replica:healthy': 1 });
    });
  });
});
