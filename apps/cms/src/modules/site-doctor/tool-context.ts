import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { isSiteAdmin } from '../../middleware/site-admin';
import type { MagicContext } from '../../services/permission-dsl';
import { PermissionService } from '../../services/permission-service';
import type { SiteDoctorToolContext } from './agent-tools';
import { siteDoctorServiceFor } from './request';
import { SiteDoctorService } from './service';

/** No cache: someone demoted a second ago must be refused now. */
const isAdminNow = async (db: Database, principal: MagicContext) =>
  (await new PermissionService({ db, ctx: principal }).bundle()).admin === true;

/** For a harness built in a request. */
export function siteDoctorToolsFor(c: Context<AppEnv>): SiteDoctorToolContext {
  return {
    service: () => siteDoctorServiceFor(c),
    callerIsAdmin: () => isSiteAdmin(c),
    isAdmin: (principal) => isAdminNow(c.get('db'), principal),
  };
}

/** For a queued run. */
export function siteDoctorToolsForJob(deps: {
  db: Database;
  systemDb: Database;
  siteId: string;
  runtime?: RuntimeContext;
  env: Readonly<Record<string, unknown>>;
  /** Whom the run works for; `dev-admin` in development. Absent (reconciler, old jobs) → refused. */
  principal: MagicContext | 'dev-admin' | null;
}): SiteDoctorToolContext {
  const { principal, ...service } = deps;
  return {
    service: () => new SiteDoctorService(service),
    callerIsAdmin: async () => principal === 'dev-admin' || (principal !== null && (await isAdminNow(deps.db, principal))),
    isAdmin: (requester) => isAdminNow(deps.db, requester),
  };
}
