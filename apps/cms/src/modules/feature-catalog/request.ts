import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { resolveBuildMetadata } from '../../routes/system';
import { AuditLogger } from '../audit/logger';
import { emitSettingEvent } from '../cdc/change-feed/settings-events';
import { FeatureChangeService } from './change-service';
import type { FeatureCatalogError } from './errors';
import { runtimeProviderProbe } from './provider-probe';

/** The feature service for the site and the principal of a request. */
export function featureChangeServiceFor(c: Context<AppEnv>, opts: { eventSource?: 'agent' } = {}): FeatureChangeService {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const runtime = c.get('runtime');
  const env = (c.env ?? {}) as unknown as Record<string, unknown>;
  return new FeatureChangeService({
    db,
    // Opened only by what needs it: saving a settings object does not.
    get systemDb() {
      return systemDbFor(c);
    },
    siteId,
    cache: runtime?.cache,
    env,
    probeProvider: runtime && runtimeProviderProbe(runtime, env),
    cmsVersion: resolveBuildMetadata(c.env).version,
    onSettingChange: (change) => emitSettingEvent(c, change, siteId, opts.eventSource),
    audit: (event, metadata) =>
      new AuditLogger({ db, siteId }).write({
        event,
        actorEmail: c.get('auth')?.email ?? null,
        ip: c.get('ip') ?? null,
        userAgent: c.get('userAgent') ?? null,
        requestId: c.get('requestId') ?? null,
        metadata,
      }),
  });
}

export function featureErrorResponse(c: Context<AppEnv>, err: FeatureCatalogError) {
  return c.json({ errors: [{ code: err.code, message: err.message, ...(err.meta ? { meta: err.meta } : {}) }] }, err.status);
}
