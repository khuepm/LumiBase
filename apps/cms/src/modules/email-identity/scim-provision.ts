/**
 * SCIM `POST /Users` create, scoped to the token's site.
 *
 *   - no account resolves to the address → create it and its membership;
 *   - any account resolves → `CONFLICT` (RFC 7644 §3.3 409 `uniqueness`),
 *     whether it is already a member of this site, belongs elsewhere, or is
 *     another alias of a member of a `strict` site. One code on purpose.
 *
 * #862 used to bind a proven account that belonged to another site and
 * answer as a create, so the response would not reveal accounts outside this
 * site. That let any site's SCIM token (minted by any site admin) put
 * someone else's account into its site and read its full row — the same
 * missing-consent flaw as `POST /users/invite`. An account joins another site
 * only by its owner accepting a join link (`services/auth/site-join`), which
 * SCIM cannot send. The cost is the probe #862 closed: a `CONFLICT` for an
 * address `GET /Users` does not list says an account exists elsewhere. Only a
 * site admin can mint a SCIM token, and that is the safer side.
 *
 * Lookup is identity-aware (`emailLookup`), so under `root` an alias resolves
 * to its account here exactly as it does at login.
 */

import { userSites, users, type Database } from '@lumibase/database';

import { emailLookup, isEmailIdentityConflict } from './service';
import { DEFAULT_IDENTITY_POOL_ID, poolColumn, resolvePoolForSite } from '../../services/auth/identity-pool';

export type ScimUserRow = typeof users.$inferSelect;

export interface ScimProvisionInput {
  readonly siteId: string;
  /** Trimmed, validated userName (the account email). */
  readonly userName: string;
  readonly externalId?: string | null;
  readonly givenName?: string | null;
  readonly familyName?: string | null;
  readonly active?: boolean;
}

export type ScimProvisionResult =
  | { readonly ok: true; readonly user: ScimUserRow; readonly created: true }
  /**
   * Generic refusal: an account already resolves to the address (a member of
   * this site, of another site, or a strict-site alias). One code on purpose.
   */
  | { readonly ok: false; readonly code: 'CONFLICT' };

/** Generic refusal (see {@link ScimProvisionResult}). */
class ProvisionRefused extends Error {}

async function attempt(db: Database, input: ScimProvisionInput): Promise<{ user: ScimUserRow; created: true }> {
  // SCIM provisions the site's end users: into the site's own identity pool
  // when it has one (#1202), the default pool otherwise.
  const poolId = (await resolvePoolForSite(db, input.siteId)) ?? DEFAULT_IDENTITY_POOL_ID;
  const { where } = await emailLookup(db, input.userName, poolId);
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(users).where(where).limit(1);
    if (existing) throw new ProvisionRefused();

    const [row] = await tx
      .insert(users)
      .values({
        externalId: input.externalId ?? input.userName,
        email: input.userName,
        firstName: input.givenName ?? null,
        lastName: input.familyName ?? null,
        status: input.active === false ? 'suspended' : 'active',
        ...poolColumn(poolId),
      })
      .returning();
    if (!row) throw new Error('scim: user insert returned no row');
    await tx
      .insert(userSites)
      .values({ userId: row.id, siteId: input.siteId })
      .onConflictDoNothing({ target: [userSites.userId, userSites.siteId] });
    return { user: row, created: true as const };
  });
}

export async function provisionScimUser(db: Database, input: ScimProvisionInput): Promise<ScimProvisionResult> {
  for (let tries = 0; ; tries += 1) {
    try {
      const { user, created } = await attempt(db, input);
      return { ok: true, user, created };
    } catch (err) {
      if (err instanceof ProvisionRefused) return { ok: false, code: 'CONFLICT' };
      if (!isEmailIdentityConflict(err)) throw err;
      // A concurrent create may have taken the address between our lookup and
      // insert; one retry finds it. A second conflict is this site's own
      // strict-site membership key (or a duplicate membership).
      if (tries >= 1) return { ok: false, code: 'CONFLICT' };
    }
  }
}
