import { foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, boolean, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites, users } from './core';
import { collections, items } from './cms';
import { members } from './members';

/**
 * Reader comments (epic #672 N09, #725).
 *
 * `lumibase_comment_settings`: one row per site; absent = comments off.
 * `lumibase_comments`: one row per comment on an item. A member's comments
 * are deleted with the member (no personal data left behind); an anonymous
 * comment (`access = 'open'`) keeps only a display name and a salted hash of
 * the IP for rate limiting and duplicate detection.
 */

export const commentSettings = pgTable(
  'lumibase_comment_settings',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').default(false).notNull(),
    /** `members` (any member), `paid` (paid or comped members), `open` (anyone, with a name). */
    access: text('access').default('members').notNull(),
    /** `none` (publish unless flagged), `flagged` (same; kept for clarity), `all` (every comment waits). */
    moderation: text('moderation').default('flagged').notNull(),
    /** Collection names comments are open on; empty = none. */
    collections: jsonb('collections').default([]).notNull(),
    /** Case-insensitive terms that hold a comment for review. */
    blockedTerms: jsonb('blocked_terms').default([]).notNull(),
    /** More links than this holds a comment for review. */
    maxLinks: integer('max_links').default(2).notNull(),
    /** Minutes during which an author may edit their comment. */
    editWindowMinutes: integer('edit_window_minutes').default(15).notNull(),
    /** Anonymous comments (`access = 'open'`) per item per hour before they are held; 0 = no cap. */
    anonymousPerItemHourly: integer('anonymous_per_item_hourly').default(20).notNull(),
    /** Anonymous comments per site per hour before they are refused (429); 0 = no cap. */
    anonymousPerSiteHourly: integer('anonymous_per_site_hourly').default(200).notNull(),
    /** Comments waiting for review past which an anonymous one that would wait is refused; 0 = no cap. */
    anonymousPendingCap: integer('anonymous_pending_cap').default(1000).notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    siteUnique: uniqueIndex('comment_settings_site_unique').on(t.siteId),
  }),
);

export const comments = pgTable(
  'lumibase_comments',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    itemId: text('item_id').notNull(),
    /** Reply to another comment on the same item (one level is rendered). */
    parentId: text('parent_id').references((): AnyPgColumn => comments.id, { onDelete: 'cascade' }),
    /** The author when a member; their comments go with them. */
    memberId: text('member_id').references(() => members.id, { onDelete: 'cascade' }),
    authorName: text('author_name').notNull(),
    body: text('body').notNull(),
    /** `pending` | `approved` | `rejected` | `spam`. */
    status: text('status').default('pending').notNull(),
    /** Why screening held it, e.g. `["blocked_term", "too_many_links"]`. */
    flags: jsonb('flags').default([]).notNull(),
    /** Salted SHA-256 of the client IP (anonymous comments, rate limiting). */
    ipHash: text('ip_hash'),
    moderatedBy: text('moderated_by').references(() => users.id, { onDelete: 'set null' }),
    moderatedAt: timestamp('moderated_at'),
    editedAt: timestamp('edited_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    itemFk: foreignKey({
      name: 'lumibase_comments_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    threadIdx: index('comments_thread_idx').on(t.siteId, t.collectionId, t.itemId, t.status, t.createdAt),
    queueIdx: index('comments_queue_idx').on(t.siteId, t.status, t.createdAt),
    memberIdx: index('comments_member_idx').on(t.memberId),
  }),
);
