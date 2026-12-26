/**
 * Seeds one organization, two sites and an `articles` collection, and drives
 * the REAL CMS app (`src/index.ts`: tenant, auth, membership, rate limit, RLS)
 * over a given database provider (#872). Used by the read-replica integration
 * tests and by `scripts/bench-read-replica.ts`.
 *
 * Tokens are ordinary HS256 studio sessions, not the development bypass:
 * development mode opens a new connection per request, which would measure and
 * test the wrong thing.
 */
import { SignJWT } from 'jose';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { MemoryCacheProvider, MemoryRateLimiter, type RuntimeContext } from '@lumibase/runtime';
import { collections, fields, items, organizations, schema, sites, systemState, userSites, users, type Database } from '@lumibase/database';
import app from '../../index';
import { setRuntimeFactory } from '../../middleware/runtime';
import { provisionSite } from '../../services/site-provisioning';

export const SITE_A = 'replica_site_a';
export const SITE_B = 'replica_site_b';
export const COLLECTION = 'articles';
export const WRITER = 'replica_writer';
export const READER = 'replica_reader';
const ORG = 'replica_org';
const SECRET = 'read-replica-fixture-signing-key-0123456789';

/** Seed through an owner connection on the primary. Expects an empty, migrated database. */
export async function seedItemReadFixture(ownerUrl: string, itemCount: number): Promise<void> {
  const client = postgres(ownerUrl, { max: 2, prepare: false, onnotice: () => {} });
  try {
    const db = drizzle(client, { schema }) as unknown as Database;
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Replica fixture' });
    await db.insert(systemState).values({ id: 'singleton', state: 'initialized', adminPath: '/replica-admin', initializedAt: new Date() } as never).onConflictDoNothing();
    await db.insert(users).values([WRITER, READER].map((id) => ({ id, email: `${id}@example.test`, status: 'active', isBootstrap: id === WRITER })));
    for (const siteId of [SITE_A, SITE_B]) {
      const { administratorRoleId } = await provisionSite(db, { id: siteId, name: siteId, organizationId: ORG });
      await db.insert(userSites).values([WRITER, READER].map((userId) => ({ userId, siteId, roleId: administratorRoleId })));
      const collectionId = `col_${siteId}`;
      await db.insert(collections).values({ id: collectionId, siteId, name: COLLECTION, label: 'Articles', pluralLabel: 'Articles' } as never);
      await db.insert(fields).values({ id: `fld_${siteId}`, siteId, collectionId, name: 'title', type: 'string', interface: 'input' } as never);
      const rows = Array.from({ length: itemCount }, (_, i) => ({
        id: itemId(siteId, i),
        siteId,
        collectionId,
        status: 'published',
        data: { title: `${siteId} article ${i}` },
      }));
      for (let i = 0; i < rows.length; i += 500) await db.insert(items).values(rows.slice(i, i + 500));
    }
  } finally {
    await client.end({ timeout: 5 });
  }
}

export const itemId = (siteId: string, i: number) => `${siteId}_${i}`;

export interface FixtureApp {
  env: Record<string, string>;
  token(userId: string, siteId?: string): Promise<string>;
  request(path: string, init: { user?: string; site?: string; method?: string; body?: unknown; headers?: Record<string, string> }): Promise<Response>;
}

/** Mount the real app on `database`. Only one fixture app may be live per process. */
export function createFixtureApp(
  database: RuntimeContext['database'],
  extraEnv: Record<string, string> = {},
  overrides: Partial<RuntimeContext> = {},
): FixtureApp {
  const runtime = {
    runtime: 'docker',
    database,
    cache: new MemoryCacheProvider(),
    rateLimiter: new MemoryRateLimiter(),
    edgeCache: undefined,
    queue: { enqueue: async () => 'job' },
    search: { index: async () => undefined, delete: async () => undefined, getIndex: async () => ({}) },
    storage: { list: async () => [] },
    realtime: { publish: async () => undefined },
    ...overrides,
  } as unknown as RuntimeContext;
  setRuntimeFactory(() => runtime);

  const env = {
    LUMIBASE_ENV: 'test',
    LUMIBASE_RUNTIME: 'docker',
    LUMIBASE_API_RATE_LIMIT: '0',
    JWT_SECRET: SECRET,
    ...extraEnv,
  };
  const tokens = new Map<string, Promise<string>>();
  const token = (userId: string, siteId = SITE_A) => {
    const key = `${userId}:${siteId}`;
    let t = tokens.get(key);
    if (!t) {
      t = new SignJWT({ userId, siteId, tokenVersion: 0 })
        .setProtectedHeader({ alg: 'HS256' })
        .setAudience('studio')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(new TextEncoder().encode(SECRET));
      tokens.set(key, t);
    }
    return t;
  };

  return {
    env,
    token,
    async request(path, init) {
      return app.request(
        path,
        {
          method: init.method ?? 'GET',
          headers: {
            'x-lumi-site': init.site ?? SITE_A,
            'content-type': 'application/json',
            ...(init.user ? { authorization: `Bearer ${await token(init.user, init.site)}` } : {}),
            ...init.headers,
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        },
        env as never,
      );
    },
  };
}
