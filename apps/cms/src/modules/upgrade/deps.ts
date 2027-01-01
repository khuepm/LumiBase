import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { resolveBuildMetadata } from '../../routes/system';
import { resolveUpgradeConfig, upgradeEnvFrom } from './config';
import type { UpgradeDeps } from './service';

/** Test seam: the releases manifest / hook fetch. */
let fetchOverride: typeof fetch | undefined;
export function setUpgradeFetchForTests(impl: typeof fetch | undefined): void {
  fetchOverride = impl;
}

/** What the upgrade service needs, from a request. */
export function upgradeDepsFor(c: Context<AppEnv>): UpgradeDeps {
  return {
    systemDb: systemDbFor(c),
    config: resolveUpgradeConfig(upgradeEnvFrom(c.env)),
    currentVersion: resolveBuildMetadata(c.env).version,
    fetchImpl: fetchOverride,
  };
}
