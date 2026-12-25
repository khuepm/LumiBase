import { integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { organizations } from './core';

/**
 * Instance-plane provisioning receipts (#1108, ADR-013 §6 amendment).
 *
 * One row per organization created through `POST /api/v1/instance/organizations`,
 * written in the SAME transaction as the user, organization, first site, owner
 * membership and optional subdomain it describes — a row exists only if the
 * provisioning committed. Unique per `Idempotency-Key`; `fingerprint` binds the
 * key to one payload, so a replay returns `response` and a different payload
 * under the same key is refused.
 *
 * Platform table, no site scope (the caller is the instance operator, not a
 * tenant). RLS is enabled and forced with NO policy, so the app role sees
 * nothing; only the BYPASSRLS system role reads or writes it. `response` holds
 * resource ids and names only — never a credential.
 */
export const instanceProvisionings = pgTable(
  'lumibase_instance_provisionings',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    idempotencyKey: text('idempotency_key').notNull(),
    /** sha256 of the canonical validated payload the key is bound to. */
    fingerprint: text('fingerprint').notNull(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The first site. Not a foreign key: the receipt outlives a deleted site. */
    siteId: text('site_id').notNull(),
    ownerUserId: text('owner_user_id').notNull(),
    /** First 8 hex chars of sha256(credential): identifies the credential, reveals nothing. */
    credentialFingerprint: text('credential_fingerprint').notNull(),
    responseStatus: integer('response_status').notNull(),
    response: jsonb('response').$type<unknown>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    keyUnique: uniqueIndex('instance_provisionings_key_unique').on(t.idempotencyKey),
  }),
);

export type InstanceProvisioningRow = typeof instanceProvisionings.$inferSelect;
