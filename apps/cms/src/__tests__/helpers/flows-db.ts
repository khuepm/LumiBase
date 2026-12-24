import { Hono } from 'hono';
import { inArray, sql } from 'drizzle-orm';
import { flows, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { flowsRouter } from '../../routes/flows';

/** Shared fixtures of the flows-reliability DB suites (E06). */

export async function resetSites(db: Database, ids: readonly string[]): Promise<void> {
  await db.delete(sites).where(inArray(sites.id, [...ids]));
  for (const id of ids) {
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id,
      name: id,
    });
  }
}

export async function dropSites(db: Database | undefined, ids: readonly string[]): Promise<void> {
  if (db) await db.delete(sites).where(inArray(sites.id, [...ids])).catch(() => undefined);
}

export async function insertFlow(
  db: Database,
  siteId: string,
  values: Partial<typeof flows.$inferInsert> = {},
): Promise<typeof flows.$inferSelect> {
  const [row] = await db
    .insert(flows)
    .values({
      siteId,
      name: 'Flow',
      status: 'active',
      triggerType: 'manual',
      graph: { entry: 'n1', nodes: [{ id: 'n1', key: 'log', options: {} }] },
      ...values,
    })
    .returning();
  return row!;
}

/** The flows router behind a fixed site and principal, on a real database. */
export function flowsApp(
  db: Database,
  siteId: string,
  opts: { roles?: string[]; userId?: string; runtime?: Record<string, unknown>; env?: Record<string, unknown> } = {},
) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('siteId', siteId);
    c.set('auth', { userId: opts.userId ?? null, roles: opts.roles ?? ['admin'] } as never);
    c.set('runtime', (opts.runtime ?? {}) as never);
    await next();
  });
  app.route('/flows', flowsRouter);
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `/flows${path}`,
      {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      },
      (opts.env ?? {}) as never,
    );
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };
}
