import { DatabaseUnavailable, databaseRouteErrorBody } from '@lumibase/contracts/platform';
import { schema, type Database } from '@lumibase/database';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { MiddlewareHandler } from 'hono';
import type postgres from 'postgres';
import type { AppEnv } from '../env';
import { databaseSeamEnabled } from '../platform/database';
import { withSystemDb } from './db';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;

/**
 * The instance bootstrap database: the db the setup wizard routes
 * (`/api/v1/setup/*`, `modules/setup/routes.ts`) use, and only them.
 *
 * Setup is instance bootstrap, not tenant work. The Node entry mints the
 * one-time setup token on the runtime's system connection at boot
 * (`serve.ts` → `runSetupTokenStartup`), before any site — so before any
 * database route — exists; `/setup/state`, `/setup/capabilities` and
 * `/setup/complete` must read and write that same database, or the token
 * check and the "already initialized" check would look somewhere else.
 *
 *  - No database resolver: exactly `withSystemDb()` (unchanged).
 *  - Resolver registered: the runtime's system connection
 *    (`runtime.database.getSystemConnection()`, the one the startup uses),
 *    unscoped and unguarded. The resolver is not asked: a setup request has no
 *    tenant, and with `fencing: 'required'` a tenantless route is refused.
 *    `setup/complete` therefore creates the first site and its admin on the
 *    runtime database; a deployment that serves that site returns the runtime
 *    database for it as an explicit target.
 *
 * Allow-listed in `__tests__/database-seam.wiring.test.ts`; nothing but the
 * setup router may use it.
 */
export const withInstanceBootstrapDb = (): MiddlewareHandler<AppEnv> => {
  const unrouted = withSystemDb();
  return async (c, next) => {
    if (!databaseSeamEnabled()) return unrouted(c, next);
    if (c.get('db')) {
      await next();
      return;
    }
    const runtime = c.get('runtime');
    if (!runtime) {
      return c.json(databaseRouteErrorBody(new DatabaseUnavailable()), 503);
    }
    const db = drizzle(runtime.database.getSystemConnection() as AnySql, { schema }) as unknown as Database;
    c.set('systemDb', db);
    c.set('db', db);
    await next();
  };
};
