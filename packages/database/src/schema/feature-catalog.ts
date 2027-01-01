import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { sites } from './core';

/**
 * One switch or config field a feature change touched.
 *
 * Flags: `null` means the site never chose. Config fields: `null` is a value
 * like any other, so an absent field has no `before` / `after` property at all.
 */
export type FeatureChangeTarget =
  | { type: 'flag'; key: string; before: boolean | null; after: boolean | null }
  | { type: 'config'; id: string; settingsKey: string; field: string; before?: unknown; after?: unknown };

/**
 * History of feature changes (`.kiro/specs/feature-lifecycle`): what changed on
 * a site, from what to what, who authorised it and which agent asked for it.
 *
 * Append-only. Nothing updates or deletes a row; a rollback is a new row that
 * points at the one it undoes. Ids are uuidv7, so `id` is also the time order
 * and the page cursor.
 */
export const featureChanges = pgTable(
  'lumibase_feature_changes',
  {
    id: text('id').primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    featureKey: text('feature_key').notNull(),
    kind: text('kind').$type<'change' | 'rollback'>().notNull(),
    source: text('source').$type<'agent_approval' | 'rest_catalog' | 'rest_flags' | 'settings_api'>().notNull(),
    targets: jsonb('targets').$type<FeatureChangeTarget[]>().notNull(),
    reason: text('reason'),
    /** The principal whose authority wrote it: for an approval, the person who approved. */
    actorType: text('actor_type').$type<'user' | 'api_key'>().notNull(),
    /** No foreign key: deleting a user must not delete the evidence. */
    actorUserId: text('actor_user_id'),
    actorApiKeyId: text('actor_api_key_id'),
    requestedByAgent: text('requested_by_agent'),
    requestedByUserId: text('requested_by_user_id'),
    approvalId: text('approval_id'),
    revertsChangeId: text('reverts_change_id'),
    descriptorSchemaVersion: integer('descriptor_schema_version').default(1).notNull(),
    cmsVersion: text('cms_version'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    siteIdx: index('feature_changes_site_idx').on(t.siteId, t.id),
    siteFeatureIdx: index('feature_changes_site_feature_idx').on(t.siteId, t.featureKey, t.id),
    /** A change is rolled back at most once, also when two requests race. */
    revertsUnique: uniqueIndex('feature_changes_reverts_unique')
      .on(t.siteId, t.revertsChangeId)
      .where(sql`${t.revertsChangeId} is not null`),
    kindCheck: check('feature_changes_kind_chk', sql`${t.kind} in ('change', 'rollback')`),
    sourceCheck: check(
      'feature_changes_source_chk',
      sql`${t.source} in ('agent_approval', 'rest_catalog', 'rest_flags', 'settings_api')`,
    ),
    actorCheck: check('feature_changes_actor_chk', sql`${t.actorType} in ('user', 'api_key')`),
    revertsCheck: check('feature_changes_reverts_chk', sql`(${t.kind} = 'rollback') = (${t.revertsChangeId} is not null)`),
  }),
);
