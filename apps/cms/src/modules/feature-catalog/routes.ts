import {
  FeatureChangeRequestSchema,
  FeatureHistoryQuerySchema,
  FeaturePreflightRequestSchema,
  FeatureRollbackRequestSchema,
} from '@lumibase/contracts/feature-catalog';
import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import type { AppEnv } from '../../env';
import { requireSiteAdmin } from '../../middleware/site-admin';
import { featureActorFromAuth } from './change-service';
import { FeatureCatalogError } from './errors';
import { featureChangeServiceFor, featureErrorResponse } from './request';

/**
 * Feature catalog, mounted at `/api/v1/system/feature-catalog`. Site admins only.
 *
 *   GET  /                          every feature with its state on the site
 *   GET  /features/:key             one feature, with config schemas and checks
 *   POST /features/:key/preflight   check a change; changes nothing
 *   GET  /features/:key/verify      check the feature as it is
 *   POST /features/:key/changes     make a change
 *   GET  /changes                   history
 *   POST /changes/:id/rollback      undo a change
 *
 * `features/` and `changes/` are separate prefixes, so no feature key can
 * collide with a route.
 */
export const featureCatalogRouter = new Hono<AppEnv>();

featureCatalogRouter.use('*', requireSiteAdmin());

featureCatalogRouter.onError((err, c) => {
  if (err instanceof FeatureCatalogError) return featureErrorResponse(c, err);
  throw err;
});

/** Run a handler on validated input, or answer 400. */
async function withInput<S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
  input: unknown,
  run: (value: z.output<S>) => Promise<Response>,
): Promise<Response> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return run(parsed.data);
  return c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message, path: i.path.map(String) })) }, 400);
}

/** `null` for a body that is not JSON; the schemas refuse it. */
const body = (c: Context<AppEnv>): Promise<unknown> => c.req.json().catch(() => null);

featureCatalogRouter.get('/', async (c) => c.json({ data: await featureChangeServiceFor(c).list() }));

featureCatalogRouter.get('/features/:key', async (c) => c.json({ data: await featureChangeServiceFor(c).get(c.req.param('key')) }));

featureCatalogRouter.post('/features/:key/preflight', async (c) =>
  withInput(c, FeaturePreflightRequestSchema, await body(c), async ({ change }) =>
    c.json({ data: await featureChangeServiceFor(c).preflight(c.req.param('key'), change) }),
  ),
);

featureCatalogRouter.get('/features/:key/verify', async (c) =>
  c.json({ data: await featureChangeServiceFor(c).verify(c.req.param('key')) }),
);

featureCatalogRouter.post('/features/:key/changes', async (c) =>
  withInput(c, FeatureChangeRequestSchema, await body(c), async (input) =>
    c.json({
      data: await featureChangeServiceFor(c).apply({
        ...input,
        featureKey: c.req.param('key'),
        source: 'rest_catalog',
        actor: featureActorFromAuth(c.get('auth')),
      }),
    }),
  ),
);

featureCatalogRouter.get('/changes', async (c) =>
  withInput(c, FeatureHistoryQuerySchema, c.req.query(), async (query) => {
    const { changes, nextCursor } = await featureChangeServiceFor(c).history(query);
    return c.json({ data: changes, meta: { nextCursor } });
  }),
);

featureCatalogRouter.post('/changes/:id/rollback', async (c) =>
  withInput(c, FeatureRollbackRequestSchema, await body(c), async ({ reason }) =>
    c.json({
      data: await featureChangeServiceFor(c).rollback(c.req.param('id'), {
        reason,
        source: 'rest_catalog',
        actor: featureActorFromAuth(c.get('auth')),
      }),
    }),
  ),
);
