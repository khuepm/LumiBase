import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, boolean } from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';
import { sites } from './core';

/**
 * ActivityPub publishing (epic #672 N08, #724): the site as a Fediverse
 * actor that people follow from Mastodon & co. Published items of the
 * listed collections go out as `Article`s.
 *
 * - `lumibase_ap_settings`: one row per site — handle, public base URL,
 *   collections and what of them is published, the actor's RSA key pair
 *   (private key sealed with the KeyProvider). Absent or disabled = off.
 * - `lumibase_ap_followers`: remote actors following the site.
 * - `lumibase_ap_objects`: which item went out under which object id, and
 *   the hash of what was sent, to emit Update / Delete later.
 * - `lumibase_ap_activities`: the outbox, append-only.
 * - `lumibase_ap_deliveries`: one signed POST per inbox, retried with backoff.
 */

const id = () => text('id').$defaultFn(() => nanoid()).primaryKey();
const site = () =>
  text('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' });

export const apSettings = pgTable(
  'lumibase_ap_settings',
  {
    id: id(),
    siteId: site(),
    enabled: boolean('enabled').default(false).notNull(),
    /** `https://blog.example.com` — where `/.well-known/webfinger` and `/ap/*` reach this site. */
    baseUrl: text('base_url'),
    /** The `user` part of `@user@host`. */
    handle: text('handle').default('blog').notNull(),
    displayName: text('display_name'),
    summary: text('summary'),
    iconUrl: text('icon_url'),
    /** `[{ collection, titleField, contentField?, summaryField?, urlTemplate, mode }]`. */
    collections: jsonb('collections').default([]).notNull(),
    publicKeyPem: text('public_key_pem'),
    privateKeySealed: text('private_key_sealed'),
    /** Per-domain follower cap for this site; null = the deployment default (`LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST`), 0 = none. */
    maxFollowersPerDomain: integer('max_followers_per_domain'),
    /** Domains (as counted, e.g. `mastodon.social`) exempt from the per-domain cap; the per-site cap still applies. */
    uncappedFollowerDomains: jsonb('uncapped_follower_domains').default([]).notNull(),
    /** Follows refused by a follower cap since the caps were last changed, and the latest refusal, shown to admins. */
    followerLimitRefusals: integer('follower_limit_refusals').default(0).notNull(),
    followerLimitLastAt: timestamp('follower_limit_last_at'),
    followerLimitLastDomain: text('follower_limit_last_domain'),
    /** `domain` or `site`: which cap refused the latest Follow. */
    followerLimitLastScope: text('follower_limit_last_scope'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({ siteUnique: uniqueIndex('ap_settings_site_unique').on(t.siteId) }),
);

export const apFollowers = pgTable(
  'lumibase_ap_followers',
  {
    id: id(),
    siteId: site(),
    actorUri: text('actor_uri').notNull(),
    inboxUrl: text('inbox_url').notNull(),
    sharedInboxUrl: text('shared_inbox_url'),
    /** `@user@host` as shown to staff, best effort. */
    handle: text('handle'),
    followActivityId: text('follow_activity_id'),
    /** Domain the follower is counted under for the per-domain cap (`followerDomain`), written once. */
    actorDomain: text('actor_domain'),
    /** Version of the `followerDomain` rule `actor_domain` was derived with; null = before versioning. Older rows are re-derived by the tick. */
    actorDomainRule: integer('actor_domain_rule'),
    /** The key id the actor signed its Follow with: only a request signed with it is "known". */
    keyId: text('key_id'),
    /** The public key behind `key_id` when the Follow verified: a later Undo/Delete signed with it verifies without a fetch. */
    publicKeyPem: text('public_key_pem'),
    /** Last successful delivery to this follower's inbox or shared inbox. */
    lastDeliveredAt: timestamp('last_delivered_at'),
    /** Consecutive final delivery failures answered by the remote over HTTP, and when the streak began and last grew. */
    failureStreak: integer('failure_streak').default(0).notNull(),
    firstFailureAt: timestamp('first_failure_at'),
    lastFailureAt: timestamp('last_failure_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    actorUnique: uniqueIndex('ap_followers_actor_unique').on(t.siteId, t.actorUri),
    domainIdx: index('ap_followers_domain_idx').on(t.siteId, t.actorDomain),
    domainRuleIdx: index('ap_followers_domain_rule_idx').on(t.siteId, t.actorDomainRule),
    inboxIdx: index('ap_followers_inbox_idx').on(t.siteId, t.inboxUrl),
    sharedInboxIdx: index('ap_followers_shared_inbox_idx').on(t.siteId, t.sharedInboxUrl),
  }),
);

export const apObjects = pgTable(
  'lumibase_ap_objects',
  {
    id: id(),
    siteId: site(),
    collection: text('collection').notNull(),
    itemId: text('item_id').notNull(),
    objectUri: text('object_uri').notNull(),
    /** Hash of the object as last sent. */
    hash: text('hash').notNull(),
    publishedAt: timestamp('published_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (t) => ({ itemUnique: uniqueIndex('ap_objects_item_unique').on(t.siteId, t.collection, t.itemId) }),
);

export const apActivities = pgTable(
  'lumibase_ap_activities',
  {
    id: id(),
    siteId: site(),
    /** `Create` | `Update` | `Delete` | `Accept`. */
    type: text('type').notNull(),
    activity: jsonb('activity').notNull(),
    /** Listed in the public outbox (`Accept` is not). */
    public: boolean('public').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({ outboxIdx: index('ap_activities_outbox_idx').on(t.siteId, t.public, t.createdAt) }),
);

export const apDeliveries = pgTable(
  'lumibase_ap_deliveries',
  {
    id: id(),
    siteId: site(),
    activityId: text('activity_id')
      .notNull()
      .references(() => apActivities.id, { onDelete: 'cascade' }),
    inboxUrl: text('inbox_url').notNull(),
    /** `pending` | `delivered` | `failed`. */
    status: text('status').default('pending').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at').defaultNow().notNull(),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    dueIdx: index('ap_deliveries_due_idx').on(t.status, t.nextAttemptAt),
    inboxUnique: uniqueIndex('ap_deliveries_inbox_unique').on(t.activityId, t.inboxUrl),
  }),
);

