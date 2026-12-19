import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { PermissionService } from './permission-service';

/**
 * Bump the site's permission-cache version after a successful mutation of
 * roles / policies / permission rows / principal bindings
 * (high-load-cache-readiness Req 2; design §5.1).
 *
 * Call AFTER the write commits and BEFORE the response is returned, so the
 * next request for any principal of the site recompiles its bundle instead
 * of serving a stale one for up to the 60s TTL. Best-effort by design — a
 * cache outage must never fail the mutation (the TTL is the safety net).
 */
export async function bumpPermissionVersion(
  c: Context<AppEnv>,
  siteId: string = c.get('siteId'),
): Promise<void> {
  if (!siteId) return;
  await PermissionService.bumpVersion(c.get('runtime')?.cache, siteId);
  // Co-editing (#916): doc grants issued under the old permissions live up
  // to a minute. Ask every open co-edited field of the site to renew now, so
  // a collaborator who just lost access stops receiving it within seconds.
  // Best-effort like the bump: the grant's own expiry is the safety net.
  const realtime = c.get('runtime')?.realtime;
  if (realtime) {
    const pending = Promise.resolve()
      .then(() => realtime.publish(siteId, { type: 'event', plane: 'studio', payload: null, doc: { generation: 0, regrant: true } }))
      .catch((error: unknown) => console.warn('[permission-invalidation] co-editing regrant not published; grants lapse on their own', error));
    runDetached(c, pending);
  }
}
