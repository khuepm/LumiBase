import type { Context } from 'hono';
import { isFeatureName } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { noFeatures } from './defaults';
import { isPlatformSeamRegistered, platform } from './registry';
import { reportSeamFailure, seamContextFor, tenantRefFor } from './request';

/**
 * Request-scoped access to the feature gate.
 *
 * The gate lists features a deployment adds on top of the CMS. Nothing that
 * ships in this repository may read it to decide its own behaviour: the only
 * built-in reader is the discovery endpoint (`routes/system-features.ts`), and
 * `__tests__/feature-gate.architecture.test.ts` keeps it that way. These
 * helpers are exported from `@lumibase/cms/platform` for the modules a
 * deployment adds.
 *
 *  - With no gate registered, no helper performs I/O.
 *  - A gate that throws, or answers with something that is not a list or a
 *    boolean, is logged and read as "not enabled": the list is empty, the
 *    answer is `false`.
 */

type AppContext = Context<AppEnv>;

/** Upper bound on the list handed to a client; a gate listing more is truncated. */
export const MAX_LISTED_FEATURES = 200;

/**
 * The additional features available to this request's tenant: well-formed
 * names only, without duplicates, sorted. Never rejects.
 */
export async function listFeaturesFor(c: AppContext, siteId?: string | null): Promise<readonly string[]> {
  if (!isPlatformSeamRegistered('features')) return noFeatures();
  const ctx = seamContextFor(c);
  try {
    const answer = await platform().features.list(ctx, await tenantRefFor(c, siteId));
    if (!Array.isArray(answer)) throw new TypeError('FeatureGate.list returned something that is not an array');
    return [...new Set(answer.filter(isFeatureName))].sort().slice(0, MAX_LISTED_FEATURES);
  } catch (err) {
    reportSeamFailure('features', 'list', ctx.requestId, err);
    return noFeatures();
  }
}

/**
 * Whether one additional feature is available to this request's tenant. Never
 * rejects. A malformed feature name is answered `false` without asking the
 * gate, so a gate never sees an arbitrary string.
 */
export async function featureEnabledFor(c: AppContext, feature: string, siteId?: string | null): Promise<boolean> {
  if (!isPlatformSeamRegistered('features')) return false;
  if (!isFeatureName(feature)) return false;
  const ctx = seamContextFor(c);
  try {
    const answer = await platform().features.isEnabled(ctx, await tenantRefFor(c, siteId), feature);
    if (typeof answer !== 'boolean') throw new TypeError('FeatureGate.isEnabled returned something that is not a boolean');
    return answer;
  } catch (err) {
    reportSeamFailure('features', 'isEnabled', ctx.requestId, err);
    return false;
  }
}
