/**
 * Public surface of the platform extension points, exported from the package
 * as `@lumibase/cms/platform`. A deployment entry imports `registerPlatformSeams`
 * from here; code inside the CMS imports the request helpers.
 *
 * Contracts (the interfaces an implementation satisfies) live in
 * `@lumibase/contracts/platform`.
 */
export { isPlatformSeamRegistered, platform, registerPlatformSeams, resetPlatformSeamsForTests } from './registry';
export {
  defaultDatabaseResolver,
  defaultEntitlementResolver,
  defaultFeatureGate,
  defaultTenantStateGuard,
  defaultUsageEmitter,
  unlimitedSnapshot,
} from './defaults';
export { featureEnabledFor, listFeaturesFor } from './features';
export { attachSiteDatabases, backgroundSiteDb, jobDbFor } from './database';
export type { SiteDbResolver } from './database';
export { backgroundUsageSource, recordUsage, runInUsageScope, runWithUsageScope, usageEnabled } from './usage';
export type { UsageInput, UsageScopeSource } from './usage';
export {
  authorizeEntitlement,
  backgroundSeamContext,
  entitlementsFor,
  seamContextFor,
  tenantRefFor,
} from './request';
export {
  backgroundTenantState,
  modeAllowsApiRequest,
  memoisedSiteWorkGate,
  modeAllowsDelivery,
  modeAllowsPublic,
  modeAllowsWork,
  siteWorkGate,
  tenantStateFor,
} from './tenant-state';
export type { PublicSurfaceKind, SiteWorkGate, SiteWorkKind } from './tenant-state';
export type { CmsSeamContext, PlatformSeamName, PlatformSeams } from './types';
