import type { Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { currentReleaseEnv } from '../release-flags/gate';
import { evaluateReleaseFlags } from '../release-flags/service';

export interface FlagDeps {
  /** The database that holds the site's own settings. */
  db: Database;
  /** The control-plane database, when it is another one (#1110). */
  systemDb?: Database;
  cache?: CacheProvider;
}

/**
 * The `forms` flag for work outside a request: routing stops with the flag
 * (E07 R4). Unlike a request, a sweep comes back in a minute, so when the flag
 * cannot be read the answer is no.
 *
 * Retention, erasure, subject access and key rotation must never ask this.
 */
export async function formsRoutingEnabled({ db, systemDb, cache }: FlagDeps, siteId: string): Promise<boolean> {
  try {
    const states = await evaluateReleaseFlags({ systemDb: systemDb ?? db, db, cache, siteId, env: currentReleaseEnv() });
    return states.get('forms')?.enabled === true;
  } catch (err) {
    console.error('[forms] release flag could not be read; routing waits', { siteId, err: formatSafeError(err) });
    return false;
  }
}
