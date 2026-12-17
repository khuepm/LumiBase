import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { nanoid } from 'nanoid';

/**
 * Tenancy + identity tables. Every domain table elsewhere references
 * `sites.id` (Strict Rule #2: multi-tenancy). Membership lives in
 * `user_sites` so a single Logto identity can belong to many sites.
 */

const id = () => text('id').$defaultFn(() => nanoid()).primaryKey();
const createdAt = () => timestamp('created_at').defaultNow().notNull();
const updatedAt = () => timestamp('updated_at').defaultNow().notNull();

export const organizations = pgTable('lumibase_organizations', {
  id: id(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  settings: jsonb('settings').default({}).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Well-known id of the default identity pool (#1202). Seeded by migration
 * 0080; every account that existed before pools, every staff account and
 * every end user of a site without its own pool lives here.
 */
export const DEFAULT_IDENTITY_POOL_ID = '__default__';

/**
 * Identity pools (#1202): separate end-user populations on one instance.
 *
 * An account (`users` row) belongs to exactly one pool, and email, canonical
 * email, `external_id` and `(issuer, subject)` are unique per pool, so the same
 * address can be two unrelated accounts in two pools (two passwords, two
 * lockouts). A site points its end users at a pool with
 * `sites.end_user_pool_id`; null means the default pool. Instance-level, like
 * `users`: no `site_id`, not under site RLS.
 *
 * `policy` holds per-pool password, lockout and session rules
 * (`IdentityPoolPolicySchema` in `@lumibase/contracts`). They are merged with
 * the instance policy as the stricter of the two, never weaker.
 */
export const identityPools = pgTable('lumibase_identity_pools', {
  id: id(),
  name: text('name').notNull(),
  policy: jsonb('policy').default({}).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sites = pgTable('lumibase_sites', {
  id: id(),
  organizationId: text('organization_id').notNull(),
  name: text('name').notNull(),
  domain: text('domain').unique(),
  /** Human-readable title shown in Studio + public metadata. Falls back to `name`. */
  displayTitle: text('display_title'),
  /** Canonical public URL (normalized, no trailing slash). */
  siteUrl: text('site_url'),
  /** Short descriptor shown in Studio (Directus: project_descriptor). */
  descriptor: text('descriptor'),
  /** Default locale tag (e.g. `en`, `vi`, `en-US`). Inherited by new users. */
  defaultLanguage: text('default_language').default('en').notNull(),
  /** Default appearance for new users: `auto` | `light` | `dark`. Per-user override lives in `users.preferences`. */
  defaultAppearance: text('default_appearance').default('auto').notNull(),
  /** Default Studio save action: `stay` | `return` | `create_new`. Per-user override lives in `users.preferences.saveAction`. */
  defaultSaveAction: text('default_save_action').default('stay').notNull(),
  /** `{ logoUrl, faviconUrl, brandColor }` — global branding for this site. */
  branding: jsonb('branding').default({}).notNull(),
  /** `{ light: { '--primary': 'H S% L%', … }, dark: { … } }` — CSS variable overrides. */
  themeOverrides: jsonb('theme_overrides').default({}).notNull(),
  /** Raw CSS escape hatch (untrusted; injected after theme tokens). */
  customCss: text('custom_css'),
  /**
   * Site-tier email identity policy (#794). When true, at most one member per
   * root mailbox (`user_sites.identity_key` + unique index). Can only make the
   * site stricter than the instance; a no-op when the instance mode is `root`.
   */
  emailIdentityStrict: boolean('email_identity_strict').default(false).notNull(),
  /**
   * Identity pool of this site's end users (#1202). Null = the default pool
   * (the behaviour before pools). Staff always live in the default pool. Never
   * the default pool's id itself: null is the only spelling of "default".
   */
  endUserPoolId: text('end_user_pool_id'),
  updatedAt: updatedAt(),
  createdAt: createdAt(),
}, (t) => ({
  endUserPoolFk: foreignKey({ columns: [t.endUserPoolId], foreignColumns: [identityPools.id],
    name: 'lumibase_sites_end_user_pool_id_fk' }).onDelete('restrict'),
  endUserPoolNotDefault: check('sites_end_user_pool_not_default',
    sql`${t.endUserPoolId} IS NULL OR ${t.endUserPoolId} <> '__default__'`),
  organizationFk: foreignKey({ columns: [t.organizationId], foreignColumns: [organizations.id],
    name: 'lumibase_sites_organization_id_fk' }).onDelete('restrict'),
}));

export const users = pgTable(
  'lumibase_users',
  {
    id: id(),
    /**
     * Identity pool of the account (#1202). Defaults to the default pool so a
     * writer that does not know about pools (the previous app version during a
     * rolling upgrade, seeds) keeps creating default-pool accounts. Immutable:
     * a trigger refuses a change, so tokens and identities bound to it hold.
     */
    poolId: text('pool_id').default(DEFAULT_IDENTITY_POOL_ID).notNull(),
    externalId: text('external_id'),
    passwordHash: text('password_hash'),
    email: text('email').notNull(),
    /**
     * Identity key under the instance's `email_identity_mode` (#794): equal to
     * `lower(trim(email))` in `exact` mode and to {@link emailRoot} in `root`
     * mode. Unique — this is what makes "one root mailbox = one account" a DB
     * guarantee rather than a check-then-insert. Nullable for one release so
     * rows written by the previous app version stay valid during a rolling
     * deploy; the app always writes it.
     */
    emailCanonical: text('email_canonical'),
    /**
     * Fully normalised mailbox (`+tag` stripped on every domain; Gmail dots
     * dropped and `googlemail.com` folded to `gmail.com`). Always computed
     * regardless of mode — used for the collision dry-run and for per-site
     * `strict` memberships. Plain index, not unique.
     */
    emailRoot: text('email_root'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    avatar: text('avatar'),
    /**
     * `active` | `invited` | `suspended` | `deleted`. Plain text, not an enum.
     * `deleted` (#1049) is a self-service soft delete: terminal for every
     * sign-in, reset, verification, invite and SCIM path — nothing flips it
     * back to `active`. Only `active` may authenticate.
     */
    status: text('status').default('active').notNull(),
    /**
     * Source of the current suspension (#1250, item 22): `admin`,
     * `directory_sync` or `anomaly`; null when not suspended. Only the source
     * that suspended an account lifts the suspension. A suspended row with a
     * null source (written by an older app version) reads as `admin`.
     */
    suspendedBy: text('suspended_by').$type<'admin' | 'directory_sync' | 'anomaly'>(),
    /**
     * When the account proved it receives mail at its address (#1250, item 4):
     * the verification link, an accepted invite, a completed reset, a sign-in
     * link or code, or a social provider asserting `email_verified`. Null:
     * never proven (every row from before migration 0081). Cleared when the
     * address changes.
     */
    emailVerifiedAt: timestamp('email_verified_at'),
    /** `{ language, theme, timezone, defaultPresets }` */
    preferences: jsonb('preferences').default({}).notNull(),
    /** TFA enrollment metadata (non-secret; secret stored in user_totp_credentials). */
    tfa: jsonb('tfa').default({}).notNull(),
    lastSeenAt: timestamp('last_seen_at'),
    /**
     * Bootstrap admin marker. Set to `true` for the very first admin
     * created by the Setup Wizard. Combined with the partial unique
     * index `users_is_bootstrap_unique`, this enforces at most one
     * bootstrap admin per instance.
     */
    isBootstrap: boolean('is_bootstrap').default(false).notNull(),
    /** Account lockout deadline; null when not locked. */
    lockedUntil: timestamp('locked_until'),
    /** Failed login counter inside the current sliding window. */
    failedCount: integer('failed_count').default(0).notNull(),
    /** Sliding-window start for `failedCount`. */
    failedCountWindowStart: timestamp('failed_count_window_start'),
    /**
     * Last time the password hash changed (reset or self-service change).
     * A stateless password-reset token is single-use against this: the
     * `/reset-password` handler rejects any token whose `iat` predates this
     * timestamp, so a leaked/replayed link can't set a second password and
     * a newer reset request supersedes older links. Null = never changed.
     */
    passwordChangedAt: timestamp('password_changed_at'),
    /**
     * Monotonic session/token generation. Every issued JWT embeds the value
     * current at sign time; auth rejects a token whose `tokenVersion` is stale.
     * Bumping this (on password change/reset) invalidates all outstanding
     * tokens for the user — the revocation mechanism for CWE-613/620.
     */
    tokenVersion: integer('token_version').default(0).notNull(),
    /**
     * Anonymous (guest) account of the frontend realm. It has a stable id but
     * no verified address: `email` holds a reserved `.invalid` placeholder,
     * it may not use sensitive actions, and it is deleted by the cleanup job
     * once `anonymousExpiresAt` passes unless it was upgraded (upgrading keeps
     * the id and clears both columns).
     */
    isAnonymous: boolean('is_anonymous').default(false).notNull(),
    /** When a never-upgraded anonymous account expires; null for every other account. */
    anonymousExpiresAt: timestamp('anonymous_expires_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    poolFk: foreignKey({ columns: [t.poolId], foreignColumns: [identityPools.id],
      name: 'lumibase_users_pool_id_fk' }).onDelete('restrict'),
    /** Target of the `(user_id, pool_id)` foreign key on `user_identities`. */
    idPoolUnique: uniqueIndex('users_id_pool_unique').on(t.id, t.poolId),
    /** `external_id` is unique per identity pool (#1202; name kept from the global index, migration 0080). */
    externalIdUnique: uniqueIndex('users_external_id_unique').on(t.poolId, t.externalId),
    /** Enforces at most one row with `is_bootstrap = true` per instance. */
    bootstrapUnique: uniqueIndex('users_is_bootstrap_unique')
      .on(t.isBootstrap)
      .where(sql`${t.isBootstrap} = true`),
    /** Expired never-upgraded anonymous accounts, scanned by the cleanup job (migration 0084). */
    anonymousExpiryIdx: index('users_anonymous_expiry_idx')
      .on(t.anonymousExpiresAt)
      .where(sql`${t.isAnonymous}`),
    /**
     * Case-insensitive email uniqueness per identity pool (#1202; global
     * before). Within a pool an email resolves to exactly one account. This
     * is the DB backstop behind the check-then-insert in `/auth/register`:
     * it closes the concurrent-registration race that could otherwise mint
     * two rows for one email. With only the default pool it is exactly the
     * old global guarantee. The name is the pre-#1202 one on purpose (an
     * older app version classifies violations by it; migration 0080).
     */
    emailLowerUnique: uniqueIndex('users_email_lower_unique').on(t.poolId, sql`lower(${t.email})`),
    /** Instance-tier identity guard (#794), per pool (#1202). See `emailCanonical`. */
    emailCanonicalUnique: uniqueIndex('users_email_canonical_unique').on(t.poolId, t.emailCanonical),
    emailRootIdx: index('users_email_root_idx').on(t.emailRoot),
    suspendedByCheck: check(
      'users_suspended_by_check',
      sql`${t.suspendedBy} IS NULL OR ${t.suspendedBy} IN ('admin', 'directory_sync', 'anomaly')`,
    ),
  }),
);

export const organizationMembers = pgTable('lumibase_organization_members', {
  userId: text('user_id').notNull(),
  organizationId: text('organization_id').notNull(),
  role: text('role').$type<'owner' | 'admin' | 'billing' | 'member'>().notNull(),
  createdAt: createdAt(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.organizationId] }),
  orgIdx: index('org_members_org_idx').on(t.organizationId),
  roleCheck: check('org_members_role_check', sql`${t.role} in ('owner','admin','billing','member')`),
  userFk: foreignKey({ columns: [t.userId], foreignColumns: [users.id],
    name: 'lumibase_organization_members_user_id_fkey' }).onDelete('cascade'),
  organizationFk: foreignKey({ columns: [t.organizationId], foreignColumns: [organizations.id],
    name: 'lumibase_organization_members_organization_id_fkey' }).onDelete('cascade'),
}));

export const userSites = pgTable(
  'lumibase_user_sites',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** Primary role inside this site. Detailed policies live in `user_policies`. */
    roleId: text('role_id'),
    /**
     * Site-tier identity key (#794): the member's `users.email_root` when the
     * site's `email_identity_policy` is `strict`, otherwise null. The unique
     * index below then allows at most one membership per root mailbox on a
     * strict site, enforced by the DB (no check-then-insert race).
     */
    identityKey: text('identity_key'),
    joinedAt: createdAt(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.siteId] }),
    siteIdx: index('user_sites_site_idx').on(t.siteId),
    siteIdentityUnique: uniqueIndex('user_sites_site_identity_unique').on(t.siteId, t.identityKey),
  }),
);

/**
 * Removal record (tombstone) for a site membership an admin or SCIM removed.
 * External-JWT JIT provisioning never re-creates a membership that has one, so
 * removing a member sticks even while their IdP keeps issuing valid tokens.
 * Admin paths that re-add the member write `user_sites` directly; with the
 * membership back, the record is inert (and is refreshed by the next removal).
 */
export const userSiteRemovals = pgTable(
  'lumibase_user_site_removals',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Acting user (null for SCIM / system removals). */
    removedBy: text('removed_by'),
    removedAt: timestamp('removed_at').defaultNow().notNull(),
  },
  (t) => ({
    siteUserUnique: uniqueIndex('user_site_removals_site_user_unique').on(t.siteId, t.userId),
  }),
);

/**
 * Application metadata of a user on one site. A separate table, not columns on
 * `user_sites`, so that no query listing memberships can return the private
 * half by accident.
 */
export const userMetadata = pgTable(
  'lumibase_user_metadata',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Readable by the user (`GET /api/v1/me/metadata`). */
    publicMetadata: jsonb('public_metadata').$type<Record<string, unknown>>().default({}).notNull(),
    /** Server side only: site admins and auth hooks. */
    privateMetadata: jsonb('private_metadata').$type<Record<string, unknown>>().default({}).notNull(),
    updatedAt: updatedAt(),
  },
  (t) => ({
    siteUserUnique: uniqueIndex('user_metadata_site_user_unique').on(t.siteId, t.userId),
  }),
);

export const teams = pgTable(
  'lumibase_teams',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    createdAt: createdAt(),
  },
  (t) => ({
    siteIdx: index('teams_site_idx').on(t.siteId),
  }),
);

export const teamMembers = pgTable(
  'lumibase_team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addedAt: createdAt(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.teamId, t.userId] }),
  }),
);

/**
 * Notifications inbox per user. Realtime fan-out lives in Durable Objects;
 * this table persists durable items (mentions, denial reasons, etc.).
 */
export const notifications = pgTable(
  'lumibase_notifications',
  {
    id: id(),
    siteId: text('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    recipient: text('recipient')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sender: text('sender').references(() => users.id),
    subject: text('subject').notNull(),
    message: text('message'),
    collection: text('collection'),
    item: text('item'),
    /** `unread` | `read` | `archived` */
    status: text('status').default('unread').notNull(),
    /** Whether the user already received this via WS in the current session. */
    pushed: boolean('pushed').default(false).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    recipientIdx: index('notifications_recipient_idx').on(t.recipient, t.status),
    siteIdx: index('notifications_site_idx').on(t.siteId),
  }),
);
