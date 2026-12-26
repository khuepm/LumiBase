import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites, users } from './core';

/**
 * Forms (epic #870, ADR-870).
 *
 * `lumibase_form_definitions`: one row per form. `fields` and `settings` are
 * validated by `@lumibase/contracts/schemas` (`forms.ts`).
 * `lumibase_form_consent_versions`: every consent text a form has shown;
 * rows are never edited, so a submission names the exact text agreed to.
 * `lumibase_form_submissions`: one row per accepted submission. It is also the
 * outbox of its own routing (`dispatched_at`, `notify_status`).
 */

export const formDefinitions = pgTable(
  'lumibase_form_definitions',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Stable, human-chosen key; the Config-as-Code identity. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    /** `draft` | `active` | `closed`. */
    status: text('status').default('draft').notNull(),
    fields: jsonb('fields').default([]).notNull(),
    settings: jsonb('settings').default({}).notNull(),
    /** The consent text shown now; `null` = the form asks for none. */
    consentVersionId: text('consent_version_id').references((): AnyPgColumn => formConsentVersions.id, { onDelete: 'set null' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    keyUnique: uniqueIndex('form_definitions_site_key_unique').on(t.siteId, t.key),
  }),
);

export const formConsentVersions = pgTable(
  'lumibase_form_consent_versions',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    formId: text('form_id')
      .notNull()
      .references((): AnyPgColumn => formDefinitions.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    text: text('text').notNull(),
    url: text('url'),
    required: boolean('required').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    versionUnique: uniqueIndex('form_consent_versions_unique').on(t.formId, t.version),
  }),
);

export const formSubmissions = pgTable(
  'lumibase_form_submissions',
  {
    id: text('id').$defaultFn(() => nanoid()).primaryKey(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    formId: text('form_id')
      .notNull()
      .references(() => formDefinitions.id, { onDelete: 'cascade' }),
    /** `received` | `processed` | `spam`. */
    status: text('status').default('received').notNull(),
    /** Answers by field name. Values named in `sensitive_fields` are ciphertext. */
    data: jsonb('data').default({}).notNull(),
    /** Field names encrypted when this row was written; the form may have changed since. */
    sensitiveFields: jsonb('sensitive_fields').default([]).notNull(),
    /** Wrapped data key when the site uses envelope encryption. */
    dekWrapped: text('dek_wrapped'),
    /** Keyed hashes of the email addresses in the answers, for erasure and SAR. */
    subjectHashes: text('subject_hashes').array().default(sql`'{}'::text[]`).notNull(),
    consentVersionId: text('consent_version_id').references(() => formConsentVersions.id),
    consentAccepted: boolean('consent_accepted'),
    /** Why the bot checks marked it, e.g. `["honeypot"]`. */
    flags: jsonb('flags').default([]).notNull(),
    ipHash: text('ip_hash'),
    userAgentHash: text('user_agent_hash'),
    idempotencyKey: text('idempotency_key'),
    /** When the feed event and flows were dispatched, or given up (flag `dispatch_failed`); `null` = still to do (or spam). */
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    /** `none` | `pending` | `sent` | `failed` | `suppressed` (over the hourly limit; never retried). */
    notifyStatus: text('notify_status').default('none').notNull(),
    notifyAttempts: integer('notify_attempts').default(0).notNull(),
    notifyError: text('notify_error'),
    /** Recipients the notification has reached, as SHA-256 of the address: a retry leaves them out. */
    notifiedRecipients: text('notified_recipients').array().default(sql`'{}'::text[]`).notNull(),
    /** Times a worker took this row to dispatch the event and the flows; counted when it is claimed. */
    dispatchAttempts: integer('dispatch_attempts').default(0).notNull(),
    /** When the Change Feed event was written, so a retry of the flows does not write it again. */
    feedWrittenAt: timestamp('feed_written_at', { withTimezone: true }),
    /** Not routed before this time: a lease while a worker holds it, then the retry delay. */
    routeAfter: timestamp('route_after', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    idempotencyUnique: uniqueIndex('form_submissions_idempotency_unique').on(t.formId, t.idempotencyKey),
    inboxIdx: index('form_submissions_inbox_idx').on(t.siteId, t.formId, t.createdAt, t.id),
    subjectIdx: index('form_submissions_subject_idx').using('gin', t.subjectHashes),
    routeIdx: index('form_submissions_route_idx')
      .on(t.routeAfter)
      .where(sql`status <> 'spam' AND (dispatched_at IS NULL OR notify_status = 'pending')`),
  }),
);
