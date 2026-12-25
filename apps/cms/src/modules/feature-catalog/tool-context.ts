import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { isBootstrapAdmin } from '../../middleware/bootstrap-admin';
import { isSiteAdmin } from '../../middleware/site-admin';
import { isLocalHumanDecider } from '../../services/external-action-audit';
import { approvalDeciderFromAuth } from '../../services/governed-capabilities';
import type { MagicContext } from '../../services/permission-dsl';
import { PermissionService } from '../../services/permission-service';
import { upgradeDepsFor } from '../upgrade/deps';
import { runPreflight, upgradeStatus } from '../upgrade/service';
import type { FeatureLifecycleToolContext } from './agent-tools';
import { featureActorFromAuth, FeatureChangeService } from './change-service';
import { runtimeProviderProbe } from './provider-probe';
import { featureChangeServiceFor } from './request';

/** No cache: someone demoted a second ago must be refused now. */
const isAdminNow = async (db: Database, principal: MagicContext) =>
  (await new PermissionService({ db, ctx: principal }).bundle()).admin === true;

/** For a harness built in a request. */
export function featureLifecycleToolsFor(c: Context<AppEnv>): FeatureLifecycleToolContext {
  return {
    service: () => featureChangeServiceFor(c, { eventSource: 'agent' }),
    callerIsAdmin: () => isSiteAdmin(c),
    isAdmin: (principal) => isAdminNow(c.get('db'), principal),
    decision: {
      isHumanAdmin: async () => isLocalHumanDecider(approvalDeciderFromAuth(c.get('auth'))) && (await isSiteAdmin(c)),
      actor: () => featureActorFromAuth(c.get('auth')),
    },
    upgrade: {
      allowed: () => isBootstrapAdmin(c),
      status: () => upgradeStatus(upgradeDepsFor(c)),
      preflight: () => runPreflight(upgradeDepsFor(c)),
    },
  };
}

/** For a queued run. It only reads: whatever needs approval runs in the request of the person who approves. */
export function featureLifecycleToolsForJob(deps: {
  db: Database;
  systemDb: Database;
  siteId: string;
  runtime?: RuntimeContext;
  env: Readonly<Record<string, unknown>>;
  /** Whom the run works for; `dev-admin` in development. Absent (reconciler, old jobs) → refused. */
  principal: MagicContext | 'dev-admin' | null;
}): FeatureLifecycleToolContext {
  const { db, systemDb, siteId, runtime, env, principal } = deps;
  return {
    service: () =>
      new FeatureChangeService({ db, systemDb, siteId, env, cache: runtime?.cache, probeProvider: runtime && runtimeProviderProbe(runtime, env) }),
    callerIsAdmin: async () => principal === 'dev-admin' || (principal !== null && (await isAdminNow(db, principal))),
    isAdmin: (requester) => isAdminNow(db, requester),
  };
}
