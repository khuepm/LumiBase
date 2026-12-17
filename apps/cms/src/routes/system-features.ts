import { Hono } from 'hono';
import type { FeatureDiscoveryBody } from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { listFeaturesFor } from '../platform/features';

/**
 * Feature discovery — `GET /api/v1/system/features`.
 *
 * Mounted on the authenticated `api` chain, so the tenant is resolved and the
 * caller is a member of it before the handler runs. (`/api/v1/system/version`
 * is served by the public `systemRouter`, registered earlier on the top-level
 * app; this path does not match it and falls through to the chain.)
 *
 * Returns the names of the additional features a deployment provides for the
 * current site. Any authenticated principal of the site may read it: the list
 * only tells a client which optional UI to show, and grants nothing. With no
 * feature gate registered the list is empty.
 *
 * This is the only built-in reader of the feature gate.
 */
export const systemFeaturesRouter = new Hono<AppEnv>();

systemFeaturesRouter.get('/features', async (c) => {
  const body: FeatureDiscoveryBody = { data: { features: [...(await listFeaturesFor(c))] } };
  // Per tenant and per deployment: never stored by a shared cache.
  c.header('Cache-Control', 'private, no-store');
  return c.json(body);
});
