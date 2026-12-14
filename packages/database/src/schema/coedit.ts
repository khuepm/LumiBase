import { customType, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites, users } from './core';
import { collections, items } from './cms';

/**
 * Field-scoped item co-editing (#854 CE2, ADR "Item co-editing").
 *
 * One row in `lumibase_coedit_documents` per co-edited rich-text field: site,
 * item, content version (`''` = the item itself), field and locale (`''` = not
 * localized). `state` is the Yjs document as of the last checkpoint — the
 * moment its projection was written to `items.data` (or the content version)
 * together with one revision. Updates acknowledged since then live in
 * `lumibase_coedit_updates` until the next checkpoint folds them in, so an
 * acknowledged keystroke survives any process or Durable Object restart.
 *
 * `generation` changes when someone outside the session replaced the field
 * (an API write, an import, an approved agent change): the document is
 * re-seeded from the stored value and updates of an older generation are
 * refused, so stale offline work surfaces for explicit reconciliation instead
 * of being merged into a value it never saw.
 */

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
  toDriver: (value) => value,
  fromDriver: (value) => new Uint8Array(value as Uint8Array),
});

export const coeditDocuments = pgTable(
  'lumibase_coedit_documents',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    itemId: text('item_id').notNull(),
    /** Content version key; `''` = the item itself. */
    versionKey: text('version_key').default('').notNull(),
    field: text('field').notNull(),
    /** Locale of a localized field; `''` = not localized. */
    locale: text('locale').default('').notNull(),
    generation: integer('generation').default(1).notNull(),
    /** Encoded Yjs state (`Y.encodeStateAsUpdate`) at the last checkpoint. */
    state: bytea('state').notNull(),
    /** Hash of the value the last checkpoint stored (detects outside writes). */
    projectedHash: text('projected_hash').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    itemFk: foreignKey({
      name: 'lumibase_coedit_documents_item_fk',
      columns: [t.siteId, t.itemId],
      foreignColumns: [items.siteId, items.id],
    }).onDelete('cascade'),
    docUnique: uniqueIndex('coedit_documents_doc_unique').on(t.siteId, t.itemId, t.versionKey, t.field, t.locale),
  }),
);

export const coeditUpdates = pgTable(
  'lumibase_coedit_updates',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    documentId: text('document_id')
      .notNull()
      .references(() => coeditDocuments.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    /** Client-chosen id: a retried POST stores the update once. */
    updateId: text('update_id').notNull(),
    update: bytea('update').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    updateUnique: uniqueIndex('coedit_updates_update_unique').on(t.documentId, t.updateId),
    pendingIdx: index('coedit_updates_pending_idx').on(t.documentId, t.generation, t.createdAt),
  }),
);
