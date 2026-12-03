/**
 * Integrity-failure flag for a published marketplace row (#647).
 *
 * Install-time re-verification found that the bytes at a published row's
 * `bundle_url` no longer hash to its `bundle_sha256`. The row is a GLOBAL
 * catalog row (`site_id IS NULL`), so the write is scoped to global rows only —
 * a site row is never touched here. Stamping is idempotent: the first failure
 * time is kept.
 */

import { and, eq, isNull } from 'drizzle-orm';
import { extensions, type Database } from '@lumibase/database';

export async function flagIntegrityFailure(
  db: Database,
  listingId: string,
  name: string,
  version: string,
  log: Pick<Console, 'error'> = console,
): Promise<void> {
  try {
    await db
      .update(extensions)
      .set({ integrityFailedAt: new Date() })
      .where(and(eq(extensions.id, listingId), isNull(extensions.siteId), isNull(extensions.integrityFailedAt)));
    // Structured, greppable line for operators / log-based alerting.
    log.error(
      `[marketplace] integrity failure: ${name}@${version} (listing ${listingId}) served a bundle whose SHA-256 differs from the published record; listing hidden from the catalog`,
    );
  } catch {
    // Refusing the install is what protects the site; a failed stamp only
    // means the next install re-detects it.
    log.error(`[marketplace] integrity failure on ${name}@${version}: could not stamp listing ${listingId}`);
  }
}
