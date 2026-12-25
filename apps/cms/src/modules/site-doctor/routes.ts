import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { requireSiteAdmin } from '../../middleware/site-admin';
import { SiteDoctorError } from './errors';
import { siteDoctorServiceFor } from './request';

/**
 * Site doctor, mounted at `/api/v1/site-doctor`. Site admins only.
 *
 *   GET /   the report; changes nothing
 */
export const siteDoctorRouter = new Hono<AppEnv>();

siteDoctorRouter.use('*', requireSiteAdmin());

siteDoctorRouter.onError((err, c) => {
  if (err instanceof SiteDoctorError) return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status);
  throw err;
});

siteDoctorRouter.get('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ data: await siteDoctorServiceFor(c).report() });
});
