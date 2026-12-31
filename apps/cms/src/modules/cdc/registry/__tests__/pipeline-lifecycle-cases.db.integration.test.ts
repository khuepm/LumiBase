import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cdcPipelines, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../../__tests__/helpers/db-harness';
import { resolveSyncSchedule } from '../../connectors/airbyte';
import { InMemoryMaterializedPostgresAdmin, MaterializedEngineConnector } from '../../connectors/materialized-engine';
import type { CdcConnector, ConnectorConfig } from '../../connectors/types';
import { createCdcRouter } from '../../routes';
import { encrypt } from '../encryption';
import { PipelineRegistry } from '../pipeline-registry';

/**
 * ClickHouse pipeline (Data sync, #1254) cases that cross two parts the
 * existing tests cover separately, with the real registry on Postgres. No
 * ClickHouse, Kafka or Airbyte is contacted. "Req" is
 * `.kiro/specs/clickhouse-cdc/requirements.md`. The database cases skip
 * without DATABASE_URL.
 */

const SITE = 'site_pipeline_cases';
const KEY = 'pipeline-cases-key';
const SOURCE = 'postgresql://user:pass@db.example.com:5432/app';
const SINK = 'clickhouse://user:pass@ch.example.com:8123/app';

const connectorConfig = (connectorSpecificConfig: Record<string, unknown>): ConnectorConfig =>
  ({
    pipelineId: 'pipe_1',
    tenantId: SITE,
    sourceConnection: SOURCE,
    sinkConnection: SINK,
    replicationTables: ['public.orders'],
    connectorSpecificConfig,
  }) as unknown as ConnectorConfig;

it('TC27 the interval and mode chosen in Studio are the ones the Airbyte connector uses (Req 4.3)', () => {
  // `sync_schedule` is the key Studio's pipeline form submits and the API stores.
  const schedule = resolveSyncSchedule(
    connectorConfig({ sync_schedule: { interval_seconds: 3600, sync_mode: 'full_refresh' } }),
  );
  expect(schedule).toMatchObject({ interval_seconds: 3600, sync_mode: 'full_refresh' });
});

describe.skipIf(!hasDbIntegrationUrl)('ClickHouse pipeline lifecycle cases', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('pipeline-lifecycle-cases');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
    });
  });

  async function savePipeline(id: string, key = KEY) {
    await db.insert(cdcPipelines).values({
      id,
      siteId: SITE,
      pipelineName: id,
      connectorType: 'materialized_engine',
      sourceConnection: await encrypt(SOURCE, key),
      sinkConnection: await encrypt(SINK, key),
      replicationTables: ['public.orders'],
      config: { tableSchemas: { 'public.orders': [] } },
    });
  }

  function app(connector: CdcConnector) {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('siteId', SITE);
      c.set('auth', { roles: ['admin'], raw: {} } as never);
      c.set('db', db);
      await next();
    });
    hono.route(
      '/cdc',
      createCdcRouter(() => ({ authorizeSiteAdmin: async () => true, resolveConnector: () => connector })),
    );
    return (path: string, method = 'GET') => hono.request(`/cdc${path}`, { method }, { ENCRYPTION_KEY: KEY } as never);
  }

  it('TC28 starting a saved pipeline provisions it first (Req 1.1, 3.1)', async () => {
    await savePipeline('pipe_1');
    const calls: string[] = [];
    const connector = {
      type: 'materialized_engine',
      provision: async () => {
        calls.push('provision');
        return { success: true, resources: [] };
      },
      start: async () => {
        // What every production connector does for a pipeline it has not provisioned.
        if (!calls.includes('provision')) throw new Error('Pipeline "pipe_1" is not provisioned');
        calls.push('start');
      },
    } as unknown as CdcConnector;
    const response = await app(connector)('/pipelines/pipe_1/start', 'POST');
    expect({ status: response.status, calls }).toEqual({ status: 200, calls: ['provision', 'start'] });
  });

  it('TC29 deleting a pipeline after a restart still drops its replication slot (Req 1.8)', async () => {
    await savePipeline('pipe_1');
    const dropped: string[] = [];
    const slotManager = { dropSlot: async (name: string) => void dropped.push(name) };
    // `admin` stands for a real ClickHouse client; without one the connector
    // counts as simulated and no slot can exist.
    const connector = () => new MaterializedEngineConnector({ admin: new InMemoryMaterializedPostgresAdmin(), slotManager });
    const result = await connector().provision(connectorConfig({ tableSchemas: { 'public.orders': [] } }));
    expect(result.success).toBe(true);

    // A new process, or another replica: it has no memory of the provisioning.
    await new PipelineRegistry({ db, encryptionKey: KEY, connectorResolver: connector }).delete(SITE, 'pipe_1');
    expect(dropped).toHaveLength(1);
  });

  it('TC30 a pipeline that can no longer be decrypted does not hide the others (Req 1.3)', async () => {
    await savePipeline('pipe_ok');
    await savePipeline('pipe_old_key', 'the-key-before-rotation');
    const response = await app({} as CdcConnector)('/pipelines');
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: { pipelines: { id: string; status: string; statusMessage: string | null }[] } };
    expect(data.pipelines.map((row) => row.id).sort()).toEqual(['pipe_ok', 'pipe_old_key']);
    expect(data.pipelines.find((row) => row.id === 'pipe_old_key')).toMatchObject({
      status: 'error',
      statusMessage: expect.stringContaining('ENCRYPTION_KEY'),
    });
  });

  it('refuses to start a sync on a server that has no client for the engine', async () => {
    await savePipeline('pipe_1');
    const response = await app(new MaterializedEngineConnector())('/pipelines/pipe_1/start', 'POST');
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ errors: [{ code: 'CONNECTOR_ERROR' }] });
    const [row] = await db.select().from(cdcPipelines).where(eq(cdcPipelines.id, 'pipe_1'));
    expect(row?.status).not.toBe('active');
  });

  it('reports a failed provisioning and leaves the pipeline out of "active"', async () => {
    await savePipeline('pipe_1');
    const connector = {
      type: 'materialized_engine',
      provision: async () => ({ success: false, resources: [], message: 'slot limit reached' }),
      start: async () => { throw new Error('must not be reached'); },
    } as unknown as CdcConnector;
    const response = await app(connector)('/pipelines/pipe_1/start', 'POST');
    expect(response.status).toBe(502);
    const [row] = await db.select().from(cdcPipelines).where(eq(cdcPipelines.id, 'pipe_1'));
    expect(row).toMatchObject({ status: 'error' });
    expect(row?.statusMessage).toContain('slot limit reached');
  });

  it('keeps a started pipeline whose slot cannot be dropped, and lets a never started one go', async () => {
    const connector = { type: 'materialized_engine', destroy: async () => { throw new Error('source unreachable'); } } as unknown as CdcConnector;
    const registry = new PipelineRegistry({ db, encryptionKey: KEY, connectorResolver: () => connector });
    await savePipeline('pipe_new');
    await registry.delete(SITE, 'pipe_new');
    await savePipeline('pipe_started');
    await db.update(cdcPipelines).set({ status: 'active' }).where(eq(cdcPipelines.id, 'pipe_started'));
    await expect(registry.delete(SITE, 'pipe_started')).rejects.toThrow('source unreachable');
    const left = await db.select({ id: cdcPipelines.id }).from(cdcPipelines).where(eq(cdcPipelines.siteId, SITE));
    expect(left.map((row) => row.id)).toEqual(['pipe_started']);
  });
});
