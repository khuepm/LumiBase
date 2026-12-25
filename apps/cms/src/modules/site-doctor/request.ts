import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { extractClientIp } from '../login-guard/ip-extract';
import { SiteDoctorService } from './service';

/** The site doctor for the site of a request. */
export function siteDoctorServiceFor(c: Context<AppEnv>): SiteDoctorService {
  return new SiteDoctorService({
    db: c.get('db'),
    get systemDb() {
      return systemDbFor(c);
    },
    siteId: c.get('siteId'),
    env: (c.env ?? {}) as unknown as Record<string, unknown>,
    runtime: c.get('runtime'),
    clientIp: extractClientIp(c),
  });
}
