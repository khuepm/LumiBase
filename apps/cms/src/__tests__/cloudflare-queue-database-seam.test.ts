import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseResolver, DatabaseRoute, DatabaseTarget } from '@lumibase/contracts/platform';
import { createDb } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { processCloudflareEnvelopeMigrationQueue } from '../cloudflare-envelope-queue';
import type { Bindings } from '../env';
import { dbClientOf } from '../middleware/db';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { runEnvelopeMigration } from '../services/envelope-migration-worker';

/**
 * Workers queue consumers with a database resolver registered: a message is
 * routed by the `siteId` it carries, and the runtime database (`createDb` on
 * the Hyperdrive binding) is never opened.
 */

vi.mock('@lumibase/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lumibase/database')>();
  return { ...actual, createDb: vi.fn(() => ({ marker: 'runtime-db' })) };
});
vi.mock('@lumibase/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lumibase/runtime')>();
  return {
    ...actual,
    createCloudflareRuntime: vi.fn((workerEnv: Record<string, unknown>) => ({
      keys: { marker: 'keys' },
      queue: actual.createCloudflareRuntime(workerEnv).queue,
    })),
  };
});
vi.mock('../services/envelope-migration-worker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/envelope-migration-worker')>();
  return { ...actual, runEnvelopeMigration: vi.fn() };
});

const env = {
  LUMIBASE_ENV: 'production',
  HYPERDRIVE: { connectionString: 'postgres://test.invalid/runtime' } as Hyperdrive,
  ENVELOPE_MIGRATION_QUEUE: { send: vi.fn(), sendBatch: vi.fn() } as unknown as Queue,
} as Bindings;

function fakeTarget(id: string): DatabaseTarget & { sys: { label: string } } {
  const make = (label: string) => Object.assign(() => undefined, { label, options: { parsers: {}, serializers: {} } });
  const app = make(`${id}-app`);
  const sys = make(`${id}-sys`);
  return { id, sys, connection: (role) => (role === 'system' ? sys : app), hasSystemConnection: () => true };
}

const A = fakeTarget('target-a');
const B = fakeTarget('target-b');

function message(body: unknown, id = 'msg_1') {
  return { id, timestamp: new Date(), attempts: 1, ack: vi.fn(), retry: vi.fn(), body } as unknown as Message<unknown> & {
    ack: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
}
function batch(messages: Message<unknown>[]): MessageBatch<unknown> {
  return {
    queue: 'lumibase-encryption-envelope-migration-production',
    messages,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as MessageBatch<unknown>;
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => resetPlatformSeamsForTests());

describe('Workers queue consumers — database resolver registered', () => {
  it("runs each message on the system connection of its site's target, never the runtime db", async () => {
    const resolve = vi.fn(async (_ctx: unknown, tenant: { siteId: string | null }): Promise<DatabaseRoute> => ({
      target: tenant.siteId === 'site_b' ? B : A,
      generation: 1,
      fencing: 'none',
    }));
    const resolver: DatabaseResolver<RuntimeContext> = { resolve, targets: async () => [A, B] };
    registerPlatformSeams({ database: resolver });
    vi.mocked(runEnvelopeMigration).mockResolvedValue({ scanned: 1, migrated: 1, done: true });

    const ma = message({ id: 'j1', jobName: 'migrate', data: { siteId: 'site_a' } }, 'm1');
    const mb = message({ id: 'j2', jobName: 'migrate', data: { siteId: 'site_b' } }, 'm2');
    await processCloudflareEnvelopeMigrationQueue(batch([ma, mb]), env);

    const clients = vi.mocked(runEnvelopeMigration).mock.calls.map(
      ([deps]) => [deps.siteId, (dbClientOf(deps.db) as { label: string }).label],
    );
    expect(clients).toEqual([['site_a', 'target-a-sys'], ['site_b', 'target-b-sys']]);
    expect(resolve.mock.calls.map((c) => c[1])).toEqual([
      { siteId: 'site_a', organizationId: null },
      { siteId: 'site_b', organizationId: null },
    ]);
    expect(createDb).not.toHaveBeenCalled();
    expect(ma.ack).toHaveBeenCalledOnce();
    expect(mb.ack).toHaveBeenCalledOnce();
  });

  it('retries the message when the resolver fails, without opening the runtime db', async () => {
    registerPlatformSeams({
      database: { resolve: () => Promise.reject(new Error('catalog down')), targets: async () => [] },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const m = message({ id: 'j1', jobName: 'migrate', data: { siteId: 'site_a' } });
    await processCloudflareEnvelopeMigrationQueue(batch([m]), env);
    expect(runEnvelopeMigration).not.toHaveBeenCalled();
    expect(createDb).not.toHaveBeenCalled();
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    vi.mocked(console.error).mockRestore();
  });
});
