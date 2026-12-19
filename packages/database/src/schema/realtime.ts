import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites } from './core';

/**
 * Realtime permission groups (#353).
 *
 * The realtime hub (SiteRoom Durable Object, Node hub) has no database, so a
 * mutation cannot ask it "what may this subscriber see?". Instead a studio
 * ticket names the subscriber's permission group — a fingerprint of the read
 * permissions compiled for that principal — and the group's row rule and field
 * whitelist per collection are stored here when the ticket is issued. On a
 * mutation the publisher loads the collection's groups, evaluates each rule
 * against the row and masks the payload per group; the hub delivers a variant
 * only to sessions whose signed ticket carries that group.
 *
 * `rule` has every principal-bound magic variable resolved to its value at
 * ticket issuance (`$NOW…` stays dynamic), so it can be evaluated without the
 * subscriber's request context. `permVersion` is the site permission version
 * the group was compiled under: a permission change moves the version, groups
 * of an older version are never used again, and the hub drops sessions that
 * still carry one.
 */
export const realtimePermissionGroups = pgTable(
  'lumibase_realtime_permission_groups',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Fingerprint of the principal's compiled read permissions. */
    groupKey: text('group_key').notNull(),
    /** Collection name the rule and field whitelist apply to. */
    collection: text('collection').notNull(),
    permVersion: integer('perm_version').notNull(),
    /** Frozen row rule; `null` = every row of the collection is readable. */
    rule: jsonb('rule').$type<Record<string, unknown> | null>(),
    /** Field whitelist as compiled (`*`, names, `-name` exclusions). */
    fields: jsonb('fields').$type<string[]>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (t) => ({
    groupUnique: uniqueIndex('realtime_permission_groups_unique').on(
      t.siteId,
      t.groupKey,
      t.collection,
      t.permVersion,
    ),
    byCollection: index('realtime_permission_groups_collection_idx').on(t.siteId, t.collection, t.permVersion),
  }),
);

export type RealtimePermissionGroupRow = typeof realtimePermissionGroups.$inferSelect;

/**
 * Realtime relay (#354): bodies of cross-replica realtime messages too large
 * for a Postgres `NOTIFY` payload (8000 bytes). The LISTEN/NOTIFY transport of
 * the Docker runtime stores the body here and notifies only the row id.
 * UNLOGGED in the migration and pruned after about a minute; no foreign key to
 * `sites`, so the hot path takes no lock on it (rows expire on their own).
 * `id` is a random UUID minted by the transport.
 */
export const realtimeRelay = pgTable(
  'lumibase_realtime_relay',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id').notNull(),
    /** Node id of the publishing hub. */
    origin: text('origin').notNull(),
    /** The full wire message (JSON). */
    body: text('body').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    bySite: index('realtime_relay_site_created_idx').on(t.siteId, t.createdAt),
  }),
);
