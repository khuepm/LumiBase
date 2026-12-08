import {
  apActivities,
  apDeliveries,
  apFollowers,
  apObjects,
  apSettings,
  collections,
  fields,
  items,
  type Database,
} from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import { isRichTextDocument, richTextToHtml } from '@lumibase/contracts/richtext';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { getDomain } from 'tldts';
import { z } from 'zod';
import { stableStringify } from '../../services/agent-artifact-service';
import { openSecret, sealSecret } from '../../services/crypto/sealed-secret';
import { MemberError } from '../members/errors';
import { resolvePublicRoleId } from '../../services/auth/public-role';
import { PermissionService } from '../../services/permission-service';
import { generateActorKeyPair } from './http-signature';

/**
 * ActivityPub publishing (epic #672 N08, #724).
 *
 * The site is one actor (`Service`, `@handle@host`). Published items of the
 * collections a site admin lists go out as `Article`s to followers' inboxes;
 * an edit goes out as `Update`, unpublishing or deleting as `Delete`.
 *
 * What leaves the site is opt-in per collection, and by default only the
 * title, a summary and the link (`mode: 'summary'`): the Fediverse has no
 * notion of tiers, so a paid post must not be sent in full unless the admin
 * chooses `mode: 'full'` for a public collection.
 */

export const AP_CONTENT_TYPE = 'application/activity+json';
export const AP_CONTEXT = ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'];
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const OUTBOX_PAGE = 20;

const fieldName = z.string().regex(/^[A-Za-z0-9_]{1,64}$/);

export const apCollectionSchema = z
  .object({
    collection: z.string().min(1).max(128),
    titleField: fieldName,
    summaryField: fieldName.optional(),
    contentField: fieldName.optional(),
    /** Public page of an item: `https://blog.example.com/posts/{slug}` (`{id}` or any field). */
    urlTemplate: z.string().url().max(500).refine((u) => /^https:\/\//.test(u), 'Use an https URL.'),
    /** `summary` (title, summary, link — default) or `full` (also the content). */
    mode: z.enum(['summary', 'full']).default('summary'),
  })
  .strict();
export type ApCollection = z.output<typeof apCollectionSchema>;

export const apSettingsSchema = z
  .object({
    enabled: z.boolean(),
    baseUrl: z
      .string()
      .url()
      .refine((u) => /^https:\/\/[^/]+$/.test(u.replace(/\/+$/, '')), 'Use the https origin only, e.g. https://blog.example.com.'),
    handle: z.string().regex(/^[a-z0-9_]{1,30}$/, 'Lowercase letters, digits and _ only.'),
    displayName: z.string().trim().max(100).nullable(),
    summary: z.string().trim().max(500).nullable(),
    iconUrl: z.string().url().max(500).nullable(),
    collections: z.array(apCollectionSchema).max(20),
    /** Per-domain follower cap for this site; null = the deployment default, 0 = no cap. */
    maxFollowersPerDomain: z.number().int().min(0).max(1_000_000).nullable(),
    /** Domains exempt from the per-domain cap (any host of the domain; stored as counted). */
    uncappedFollowerDomains: z
      .array(z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/, 'A host name, e.g. mastodon.social.'))
      .max(100),
  })
  .partial()
  .strict();

export interface ApSettingsView {
  enabled: boolean;
  baseUrl: string | null;
  handle: string;
  displayName: string | null;
  summary: string | null;
  iconUrl: string | null;
  collections: ApCollection[];
  publicKeyPem: string | null;
  /** `@handle@host`, once a base URL is set. */
  address: string | null;
  /** Per-domain follower cap of this site (null = deployment default, 0 = none). */
  maxFollowersPerDomain: number | null;
  /** Domains exempt from the per-domain cap. */
  uncappedFollowerDomains: string[];
  /** Follows refused by a follower cap since the caps last changed, and the latest one. */
  followerLimit: { refusals: number; lastAt: string | null; lastDomain: string | null; lastScope: 'domain' | 'site' | null };
}

type SettingsRow = typeof apSettings.$inferSelect;

const keyAad = (siteId: string) => `activitypub:actor:${siteId}`;

async function sha256Hex(value: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

/** The value as HTML: rich text through the sanitising renderer, anything else escaped. */
export function fieldHtml(value: unknown): string {
  if (isRichTextDocument(value)) return richTextToHtml(value);
  if (typeof value === 'string') return `<p>${escapeHtml(value)}</p>`;
  return '';
}

function fieldText(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
}

/** `urlTemplate` with `{id}` / `{field}` filled in (URL-encoded). */
export function itemUrl(template: string, itemId: string, data: Record<string, unknown>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name: string) =>
    encodeURIComponent(name === 'id' ? itemId : fieldText(data[name])),
  );
}

/** Field names an item URL template reads (`{id}` excluded). */
function templateFields(template: string): string[] {
  return [...template.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!).filter((n) => n !== 'id');
}

/**
 * Whether an item, already masked to what the public role may read, carries
 * everything a federated post exposes: the title and every field the URL is
 * built from. A post whose title or slug the public cannot read is not
 * federated at all rather than sent with holes (or with the hidden value).
 */
export function publiclyFederatable(conf: Pick<ApCollection, 'titleField' | 'urlTemplate'>, data: Record<string, unknown>): boolean {
  return [conf.titleField, ...templateFields(conf.urlTemplate)].every((f) => Object.prototype.hasOwnProperty.call(data, f));
}

/**
 * Follower caps (`LUMIBASE_AP_MAX_FOLLOWERS`, `LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST`); `0` = no cap.
 * `perHost` counts by {@link followerDomain}: a host and all its subdomains together.
 */
export interface FollowerLimits {
  perSite: number;
  perHost: number;
}
export const DEFAULT_FOLLOWER_LIMITS: FollowerLimits = { perSite: 20_000, perHost: 1_000 };

/**
 * The domain a follower is counted under for the per-domain cap: the
 * registrable domain of the host by the Public Suffix List (`tldts`), its
 * private section included — `a.b.farm.example` → `farm.example`,
 * `x.example.co.uk` → `example.co.uk`, and each customer of a shared-hosting
 * suffix on its own (`alice.github.io`). A host the list has no registrable
 * domain (an IP literal, a single label, a public suffix itself) counts as
 * itself. Bump {@link FOLLOWER_DOMAIN_RULE} whenever this changes what it
 * returns (a new rule, a `tldts` upgrade whose list changes matter), so stored
 * rows are re-derived.
 */
export function followerDomain(host: string): string {
  const h = host.toLowerCase().replace(/^\[|\](?::\d+)?$/g, '').replace(/^([^:]*):\d+$/, '$1').replace(/\.+$/, '');
  if (/^[\d.]+$/.test(h) || h.includes(':')) return h;
  return getDomain(h, { allowPrivateDomains: true }) ?? h;
}

/**
 * Version of the {@link followerDomain} rule, stored with each follower's
 * `actor_domain`: 1 was the two-label approximation, 2 the Public Suffix List.
 * Rows of an older or unknown version are re-derived by
 * {@link ActivityPubService.refreshFollowerDomains}.
 */
export const FOLLOWER_DOMAIN_RULE = 2;
/** Followers re-derived per site per tick. */
const DOMAIN_REFRESH_BATCH = 1_000;

/** Pruning thresholds, see {@link ActivityPubService.prune}. Deliberately conservative: a pruned follower cannot be restored. */
const DAY_MS = 24 * 60 * 60 * 1000;
const DEAD_FOLLOWER_AGE_MS = DAY_MS;
const DEAD_FOLLOWER_FAILURES = 5;
const DEAD_FOLLOWER_SPAN_MS = 3 * DAY_MS;
const STALE_FOLLOWER_FAILURES = 10;
const STALE_FOLLOWER_SPAN_MS = 7 * DAY_MS;
/** The latest failure of a stale streak must be this recent: the remote is still refusing now. */
const STALE_FOLLOWER_RECENT_MS = 2 * DAY_MS;
/** Finished deliveries and Accept activities are kept this long. */
const AP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 5_000;

export type AddFollowerOutcome = 'added' | 'updated' | 'unchanged' | 'limit';

/** Delivery rows written per INSERT (Postgres caps a statement at 65535 parameters). */
const DELIVERY_INSERT_CHUNK = 1_000;

export class ActivityPubService {
  constructor(private readonly deps: { db: Database; siteId: string; keys?: KeyProvider; now?: () => Date }) {}

  get siteId(): string {
    return this.deps.siteId;
  }

  private get now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  private async row(): Promise<SettingsRow | null> {
    const [row] = await this.deps.db.select().from(apSettings).where(eq(apSettings.siteId, this.deps.siteId)).limit(1);
    return row ?? null;
  }

  private view(row: SettingsRow | null): ApSettingsView {
    const baseUrl = row?.baseUrl ?? null;
    const handle = row?.handle ?? 'blog';
    return {
      enabled: row?.enabled ?? false,
      baseUrl,
      handle,
      displayName: row?.displayName ?? null,
      summary: row?.summary ?? null,
      iconUrl: row?.iconUrl ?? null,
      collections: Array.isArray(row?.collections) ? (row!.collections as ApCollection[]) : [],
      publicKeyPem: row?.publicKeyPem ?? null,
      address: baseUrl ? `@${handle}@${new URL(baseUrl).host}` : null,
      maxFollowersPerDomain: row?.maxFollowersPerDomain ?? null,
      uncappedFollowerDomains: Array.isArray(row?.uncappedFollowerDomains) ? (row!.uncappedFollowerDomains as string[]) : [],
      followerLimit: {
        refusals: row?.followerLimitRefusals ?? 0,
        lastAt: row?.followerLimitLastAt ? row.followerLimitLastAt.toISOString() : null,
        lastDomain: row?.followerLimitLastDomain ?? null,
        lastScope: row?.followerLimitLastScope === 'domain' || row?.followerLimitLastScope === 'site' ? row.followerLimitLastScope : null,
      },
    };
  }

  async settings(): Promise<ApSettingsView> {
    return this.view(await this.row());
  }

  /** Update settings; enabling needs a base URL and creates the actor key once. */
  async updateSettings(patch: z.output<typeof apSettingsSchema>): Promise<ApSettingsView> {
    const current = await this.row();
    const next = { ...this.view(current), ...patch };
    if (patch.baseUrl) next.baseUrl = patch.baseUrl.replace(/\/+$/, '');
    if (patch.uncappedFollowerDomains) next.uncappedFollowerDomains = [...new Set(patch.uncappedFollowerDomains.map((d) => followerDomain(d)))];
    // Changing the caps acknowledges the refusals reported so far.
    const capsChanged = patch.maxFollowersPerDomain !== undefined || patch.uncappedFollowerDomains !== undefined;
    if (next.enabled && !next.baseUrl) throw new MemberError('BASE_URL_REQUIRED', 400, 'Set the public base URL before enabling.');
    let keys: { publicKeyPem: string; privateKeySealed: string } | null = null;
    if (next.enabled && !current?.privateKeySealed) {
      if (!this.deps.keys) throw new MemberError('KEYS_NOT_CONFIGURED', 503, 'An encryption key provider is required to sign activities.');
      const pair = await generateActorKeyPair();
      const sealed = await sealSecret(this.deps.keys, keyAad(this.deps.siteId), pair.privateKeyPem);
      keys = { publicKeyPem: pair.publicKeyPem, privateKeySealed: sealed.ciphertext };
    }
    const values = {
      enabled: next.enabled,
      baseUrl: next.baseUrl,
      handle: next.handle,
      displayName: next.displayName,
      summary: next.summary,
      iconUrl: next.iconUrl,
      collections: next.collections,
      maxFollowersPerDomain: next.maxFollowersPerDomain,
      uncappedFollowerDomains: next.uncappedFollowerDomains,
      ...(capsChanged ? { followerLimitRefusals: 0, followerLimitLastAt: null, followerLimitLastDomain: null, followerLimitLastScope: null } : {}),
      ...(keys ?? {}),
      updatedAt: this.now,
    };
    await this.deps.db
      .insert(apSettings)
      .values({ siteId: this.deps.siteId, ...values })
      .onConflictDoUpdate({ target: apSettings.siteId, set: values });
    return this.settings();
  }

  /** The enabled settings, or `404` (so a disabled site looks like any other 404). */
  async active(): Promise<ApSettingsView & { baseUrl: string }> {
    const s = await this.settings();
    if (!s.enabled || !s.baseUrl || !s.publicKeyPem) throw new MemberError('NOT_FOUND', 404, 'Not found.');
    return s as ApSettingsView & { baseUrl: string };
  }

  async privateKeyPem(): Promise<string> {
    const row = await this.row();
    if (!row?.privateKeySealed || !this.deps.keys) throw new MemberError('KEYS_NOT_CONFIGURED', 503, 'Signing key unavailable.');
    return openSecret(this.deps.keys, keyAad(this.deps.siteId), row.privateKeySealed);
  }

  // ── Documents ─────────────────────────────────────────────────────────────

  static actorId(baseUrl: string): string {
    return `${baseUrl}/api/ap/actor`;
  }

  actorDocument(s: ApSettingsView & { baseUrl: string }) {
    const id = ActivityPubService.actorId(s.baseUrl);
    return {
      '@context': AP_CONTEXT,
      id,
      type: 'Service',
      preferredUsername: s.handle,
      name: s.displayName ?? s.handle,
      summary: s.summary ? `<p>${escapeHtml(s.summary)}</p>` : '',
      url: s.baseUrl,
      inbox: `${s.baseUrl}/api/ap/inbox`,
      outbox: `${s.baseUrl}/api/ap/outbox`,
      followers: `${s.baseUrl}/api/ap/followers`,
      manuallyApprovesFollowers: false,
      discoverable: true,
      ...(s.iconUrl ? { icon: { type: 'Image', url: s.iconUrl } } : {}),
      endpoints: { sharedInbox: `${s.baseUrl}/api/ap/inbox` },
      publicKey: { id: `${id}#main-key`, owner: id, publicKeyPem: s.publicKeyPem },
    };
  }

  webfinger(s: ApSettingsView & { baseUrl: string }, resource: string | undefined) {
    const host = new URL(s.baseUrl).host;
    const acct = `acct:${s.handle}@${host}`.toLowerCase();
    const r = resource?.trim() ?? '';
    if (r.toLowerCase() !== acct && r !== ActivityPubService.actorId(s.baseUrl)) return null;
    return {
      subject: `acct:${s.handle}@${host}`,
      aliases: [ActivityPubService.actorId(s.baseUrl)],
      links: [
        { rel: 'self', type: AP_CONTENT_TYPE, href: ActivityPubService.actorId(s.baseUrl) },
        { rel: 'http://webfinger.net/rel/profile-page', type: 'text/html', href: s.baseUrl },
      ],
    };
  }

  async followersDocument(s: ApSettingsView & { baseUrl: string }) {
    const [row] = await this.deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(apFollowers)
      .where(eq(apFollowers.siteId, this.deps.siteId));
    return { '@context': AP_CONTEXT, id: `${s.baseUrl}/api/ap/followers`, type: 'OrderedCollection', totalItems: Number(row?.n ?? 0) };
  }

  /** The outbox: a collection, or one page (`?page=<before ISO>`), newest first. */
  async outboxDocument(s: ApSettingsView & { baseUrl: string }, page: string | undefined) {
    const id = `${s.baseUrl}/api/ap/outbox`;
    const where = and(eq(apActivities.siteId, this.deps.siteId), eq(apActivities.public, true));
    if (page === undefined) {
      const [row] = await this.deps.db.select({ n: sql<number>`count(*)::int` }).from(apActivities).where(where);
      return { '@context': AP_CONTEXT, id, type: 'OrderedCollection', totalItems: Number(row?.n ?? 0), first: `${id}?page=true` };
    }
    const before = page !== 'true' && Number.isFinite(Date.parse(page)) ? new Date(page) : null;
    const rows = await this.deps.db
      .select()
      .from(apActivities)
      .where(and(where, before ? lt(apActivities.createdAt, before) : undefined))
      .orderBy(desc(apActivities.createdAt))
      .limit(OUTBOX_PAGE);
    const last = rows.at(-1);
    return {
      '@context': AP_CONTEXT,
      id: `${id}?page=${encodeURIComponent(page)}`,
      type: 'OrderedCollectionPage',
      partOf: id,
      orderedItems: rows.map((r) => r.activity),
      ...(rows.length === OUTBOX_PAGE && last ? { next: `${id}?page=${encodeURIComponent(last.createdAt.toISOString())}` } : {}),
    };
  }

  /** The current `Article` of a published item, if it is (still) federated. */
  async objectDocument(collection: string, itemId: string) {
    const [row] = await this.deps.db
      .select()
      .from(apObjects)
      .where(and(eq(apObjects.siteId, this.deps.siteId), eq(apObjects.collection, collection), eq(apObjects.itemId, itemId), isNull(apObjects.deletedAt)))
      .limit(1);
    if (!row) return null;
    const [act] = await this.deps.db
      .select({ activity: apActivities.activity })
      .from(apActivities)
      .where(and(eq(apActivities.siteId, this.deps.siteId), sql`${apActivities.activity}->'object'->>'id' = ${row.objectUri}`, inArray(apActivities.type, ['Create', 'Update'])))
      .orderBy(desc(apActivities.createdAt))
      .limit(1);
    const object = (act?.activity as { object?: Record<string, unknown> } | undefined)?.object;
    return object ? { '@context': AP_CONTEXT, ...object } : null;
  }

  // ── Followers (inbox side) ───────────────────────────────────────────────

  async isFollower(actorUri: string): Promise<boolean> {
    return (await this.getFollower(actorUri)) !== null;
  }

  /** The follower row's key id and pinned key (what its Follow was verified with), or null when not a follower. */
  async getFollower(actorUri: string): Promise<{ keyId: string | null; publicKeyPem: string | null } | null> {
    const [row] = await this.deps.db
      .select({ keyId: apFollowers.keyId, publicKeyPem: apFollowers.publicKeyPem })
      .from(apFollowers)
      .where(and(eq(apFollowers.siteId, this.deps.siteId), eq(apFollowers.actorUri, actorUri)))
      .limit(1);
    return row ?? null;
  }

  /** Whether an Accept naming this Follow id has been recorded. */
  async hasAcceptFor(followId: string): Promise<boolean> {
    const [row] = await this.deps.db
      .select({ id: apActivities.id })
      .from(apActivities)
      .where(and(eq(apActivities.siteId, this.deps.siteId), eq(apActivities.type, 'Accept'), sql`${apActivities.activity}->'object'->>'id' = ${followId}`))
      .limit(1);
    return !!row;
  }

  /**
   * Record a follower. Idempotent: the same Follow again is `unchanged` (no
   * second Accept is due); a new Follow from a known actor is `updated`. A new
   * actor is refused with `limit` once the site, or the actor's domain
   * ({@link followerDomain}, subdomains included), has reached its cap. The
   * site's own settings override the per-domain cap (`maxFollowersPerDomain`)
   * and exempt domains from it (`uncappedFollowerDomains`); a refusal is
   * counted on the settings row for admins. The count and the insert run
   * under a per-site advisory lock, so concurrent Follows cannot overshoot
   * the cap.
   */
  async addFollower(
    input: {
      actorUri: string;
      inboxUrl: string;
      sharedInboxUrl: string | null;
      handle: string | null;
      followActivityId: string | null;
      keyId?: string | null;
      /** The key the Follow verified with, pinned for the follower's later Undo / Delete. */
      publicKeyPem?: string | null;
    },
    limits: Partial<FollowerLimits> = {},
  ): Promise<AddFollowerOutcome> {
    const { perSite, perHost: deploymentPerHost } = { ...DEFAULT_FOLLOWER_LIMITS, ...limits };
    const domain = followerDomain(new URL(input.actorUri).host);
    const row = { ...input, keyId: input.keyId ?? null, publicKeyPem: input.publicKeyPem ?? null };
    const [conf] = await this.deps.db
      .select({ perDomain: apSettings.maxFollowersPerDomain, uncapped: apSettings.uncappedFollowerDomains })
      .from(apSettings)
      .where(eq(apSettings.siteId, this.deps.siteId))
      .limit(1);
    const exempt = Array.isArray(conf?.uncapped) && (conf.uncapped as unknown[]).includes(domain);
    const perHost = exempt ? 0 : (conf?.perDomain ?? deploymentPerHost);
    let refusedBy: 'site' | 'domain' | null = null;
    const work = async (db: Database): Promise<AddFollowerOutcome> => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ap-followers:${this.deps.siteId}`}, 0))`);
      const [existing] = await db
        .select({ id: apFollowers.id, followActivityId: apFollowers.followActivityId })
        .from(apFollowers)
        .where(and(eq(apFollowers.siteId, this.deps.siteId), eq(apFollowers.actorUri, input.actorUri)))
        .limit(1);
      const set = {
        inboxUrl: input.inboxUrl,
        sharedInboxUrl: input.sharedInboxUrl,
        handle: input.handle,
        followActivityId: input.followActivityId,
        keyId: row.keyId,
        publicKeyPem: row.publicKeyPem,
        actorDomain: domain,
        actorDomainRule: FOLLOWER_DOMAIN_RULE,
      };
      if (existing) {
        await db
          .update(apFollowers)
          .set(set)
          .where(and(eq(apFollowers.siteId, this.deps.siteId), eq(apFollowers.id, existing.id)));
        return existing.followActivityId === input.followActivityId ? 'unchanged' : 'updated';
      }
      if (perSite > 0 || perHost > 0) {
        // `actor_domain` is written once per follower (indexed with site_id).
        const [counts] = await db
          .select({
            total: sql<number>`count(*)::int`,
            domain: sql<number>`count(*) filter (where ${apFollowers.actorDomain} = ${domain})::int`,
          })
          .from(apFollowers)
          .where(eq(apFollowers.siteId, this.deps.siteId));
        if (perSite > 0 && Number(counts?.total ?? 0) >= perSite) refusedBy = 'site';
        else if (perHost > 0 && Number(counts?.domain ?? 0) >= perHost) refusedBy = 'domain';
        if (refusedBy) return 'limit';
      }
      const inserted = await db
        .insert(apFollowers)
        .values({ siteId: this.deps.siteId, ...row, actorDomain: domain, actorDomainRule: FOLLOWER_DOMAIN_RULE, createdAt: this.now })
        .onConflictDoNothing({ target: [apFollowers.siteId, apFollowers.actorUri] })
        .returning({ id: apFollowers.id });
      return inserted.length ? 'added' : 'unchanged';
    };
    const outcome = await this.inTransaction(work);
    if (outcome === 'limit' && refusedBy) await this.noteFollowerLimit(domain, refusedBy);
    return outcome;
  }

  /** Count a Follow refused by a cap on the settings row, where admins see it. */
  private async noteFollowerLimit(domain: string, scope: 'site' | 'domain'): Promise<void> {
    await this.deps.db
      .update(apSettings)
      .set({
        followerLimitRefusals: sql`${apSettings.followerLimitRefusals} + 1`,
        followerLimitLastAt: this.now,
        followerLimitLastDomain: domain,
        followerLimitLastScope: scope,
      })
      .where(eq(apSettings.siteId, this.deps.siteId));
  }

  private inTransaction<T>(work: (db: Database) => Promise<T>): Promise<T> {
    const db = this.deps.db as Database & { transaction?: <R>(fn: (tx: Database) => Promise<R>) => Promise<R> };
    return typeof db.transaction === 'function' ? db.transaction((tx) => work(tx)) : work(this.deps.db);
  }

  /**
   * Housekeeping, run by the tick per site. A pruned follower cannot be
   * restored (its server still believes it follows), so a follower is dropped
   * only on evidence from its own server — final delivery failures answered
   * over HTTP, never transport errors or local causes (see
   * `noteFollowerDelivery`), kept on the row so retention does not erase it:
   * - never delivered to, Follow stored with its key id (rows from before
   *   that bookkeeping are never fast-pruned), older than a day, with
   *   {@link DEAD_FOLLOWER_FAILURES}+ failures in a row spread over at least
   *   {@link DEAD_FOLLOWER_SPAN_MS} — the squatter that never accepted
   *   anything; or
   * - {@link STALE_FOLLOWER_FAILURES}+ failures in a row whose first and last
   *   are at least {@link STALE_FOLLOWER_SPAN_MS} apart, the last within
   *   {@link STALE_FOLLOWER_RECENT_MS}.
   * Then finished deliveries and Accept activities older than
   * {@link AP_RETENTION_MS} are deleted, a batch at a time.
   */
  async prune(): Promise<{ followers: number; deliveries: number; accepts: number }> {
    const siteId = this.deps.siteId;
    const now = this.now.getTime();
    const ts = (ms: number) => new Date(ms).toISOString();
    const keepAfter = ts(now - AP_RETENTION_MS);
    const count = (r: unknown) => {
      const rows = (r as { rows?: unknown[] }).rows ?? (r as unknown[]);
      return Array.isArray(rows) ? rows.length : 0;
    };
    const followers = await this.deps.db.execute(sql`
      DELETE FROM ${apFollowers}
      WHERE site_id = ${siteId} AND created_at < ${ts(now - DEAD_FOLLOWER_AGE_MS)}::timestamp
        AND last_failure_at IS NOT NULL AND first_failure_at IS NOT NULL
        AND (
          (last_delivered_at IS NULL AND key_id IS NOT NULL
            AND failure_streak >= ${DEAD_FOLLOWER_FAILURES}
            AND last_failure_at - first_failure_at >= ${`${DEAD_FOLLOWER_SPAN_MS / 1000} seconds`}::interval)
          OR (failure_streak >= ${STALE_FOLLOWER_FAILURES}
            AND last_failure_at - first_failure_at >= ${`${STALE_FOLLOWER_SPAN_MS / 1000} seconds`}::interval
            AND last_failure_at >= ${ts(now - STALE_FOLLOWER_RECENT_MS)}::timestamp)
        )
      RETURNING id`);
    const deliveries = await this.deps.db.execute(sql`
      DELETE FROM ${apDeliveries} WHERE id IN (
        SELECT id FROM ${apDeliveries}
        WHERE site_id = ${siteId} AND status IN ('delivered', 'failed') AND created_at < ${keepAfter}::timestamp
        LIMIT ${PRUNE_BATCH})
      AND site_id = ${siteId}
      RETURNING id`);
    const accepts = await this.deps.db.execute(sql`
      DELETE FROM ${apActivities} WHERE id IN (
        SELECT a.id FROM ${apActivities} a
        WHERE a.site_id = ${siteId} AND a.type = 'Accept' AND a.created_at < ${keepAfter}::timestamp
          AND NOT EXISTS (SELECT 1 FROM ${apDeliveries} d WHERE d.site_id = ${siteId} AND d.activity_id = a.id AND d.status = 'pending')
        LIMIT ${PRUNE_BATCH})
      AND site_id = ${siteId}
      RETURNING id`);
    return { followers: count(followers), deliveries: count(deliveries), accepts: count(accepts) };
  }

  /**
   * Re-derive `actor_domain` for up to `batch` followers stored under an older
   * or unknown {@link FOLLOWER_DOMAIN_RULE} (rows backfilled by migrations,
   * or written before the rule changed), with the same {@link followerDomain}
   * new followers get. Run by the tick per site; returns the rows updated.
   */
  async refreshFollowerDomains(batch = DOMAIN_REFRESH_BATCH): Promise<number> {
    const siteId = this.deps.siteId;
    const stale = await this.deps.db
      .select({ id: apFollowers.id, actorUri: apFollowers.actorUri })
      .from(apFollowers)
      .where(and(eq(apFollowers.siteId, siteId), or(isNull(apFollowers.actorDomainRule), lt(apFollowers.actorDomainRule, FOLLOWER_DOMAIN_RULE))))
      .limit(batch);
    const byDomain = new Map<string, string[]>();
    for (const r of stale) {
      let domain: string;
      try {
        domain = followerDomain(new URL(r.actorUri).host);
      } catch {
        continue;
      }
      byDomain.set(domain, [...(byDomain.get(domain) ?? []), r.id]);
    }
    let updated = 0;
    for (const [domain, ids] of byDomain) {
      const rows = await this.deps.db
        .update(apFollowers)
        .set({ actorDomain: domain, actorDomainRule: FOLLOWER_DOMAIN_RULE })
        .where(and(eq(apFollowers.siteId, siteId), inArray(apFollowers.id, ids)))
        .returning({ id: apFollowers.id });
      updated += rows.length;
    }
    return updated;
  }

  async removeFollower(actorUri: string): Promise<boolean> {
    const rows = await this.deps.db
      .delete(apFollowers)
      .where(and(eq(apFollowers.siteId, this.deps.siteId), eq(apFollowers.actorUri, actorUri)))
      .returning({ id: apFollowers.id });
    return rows.length > 0;
  }

  async followers(limit = 200) {
    return this.deps.db
      .select()
      .from(apFollowers)
      .where(eq(apFollowers.siteId, this.deps.siteId))
      .orderBy(desc(apFollowers.createdAt))
      .limit(limit);
  }

  /** Inboxes to deliver to: one per shared inbox, else the personal inbox. */
  async followerInboxes(): Promise<string[]> {
    const rows = await this.deps.db
      .select({ inbox: apFollowers.inboxUrl, shared: apFollowers.sharedInboxUrl })
      .from(apFollowers)
      .where(eq(apFollowers.siteId, this.deps.siteId));
    return [...new Set(rows.map((r) => r.shared || r.inbox))];
  }

  // ── Outbox side ──────────────────────────────────────────────────────────

  /**
   * Record an activity and queue it for `inboxes`. Returns the activity row id.
   * The activity and its deliveries are written together (one transaction
   * where the driver has them) and the deliveries in chunks, so a large
   * follower list can neither exceed a statement's parameter limit nor leave
   * an activity without its deliveries — which `sync` would re-emit every tick.
   */
  async emit(type: string, activity: Record<string, unknown>, inboxes: string[], isPublic = true): Promise<string> {
    const work = async (db: Database) => {
      const [row] = await db
        .insert(apActivities)
        .values({ siteId: this.deps.siteId, type, activity, public: isPublic, createdAt: this.now })
        .returning({ id: apActivities.id });
      const unique = [...new Set(inboxes)];
      for (let i = 0; i < unique.length; i += DELIVERY_INSERT_CHUNK) {
        await db
          .insert(apDeliveries)
          .values(unique.slice(i, i + DELIVERY_INSERT_CHUNK).map((inboxUrl) => ({ siteId: this.deps.siteId, activityId: row!.id, inboxUrl, nextAttemptAt: this.now })))
          .onConflictDoNothing();
      }
      return row!.id;
    };
    return this.inTransaction(work);
  }

  articleFor(s: ApSettingsView & { baseUrl: string }, conf: ApCollection, itemId: string, data: Record<string, unknown>, published: Date, updated: Date | null) {
    const actor = ActivityPubService.actorId(s.baseUrl);
    const url = itemUrl(conf.urlTemplate, itemId, data);
    const title = fieldText(data[conf.titleField]).slice(0, 500);
    const summary = conf.summaryField ? fieldText(data[conf.summaryField]).slice(0, 1000) : '';
    const body = conf.mode === 'full' && conf.contentField ? fieldHtml(data[conf.contentField]) : '';
    const content = body || `<p>${escapeHtml(summary || title)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`;
    return {
      id: `${s.baseUrl}/api/ap/objects/${encodeURIComponent(conf.collection)}/${encodeURIComponent(itemId)}`,
      type: 'Article',
      attributedTo: actor,
      name: title,
      ...(summary ? { summary: escapeHtml(summary) } : {}),
      content,
      url,
      published: published.toISOString(),
      ...(updated ? { updated: updated.toISOString() } : {}),
      to: [PUBLIC],
      cc: [`${s.baseUrl}/api/ap/followers`],
    };
  }

  /**
   * Bring the Fediverse in line with the site: `Create` for newly published
   * items, `Update` when what is sent changed, `Delete` for items no longer
   * published. Idempotent; run by the tick.
   */
  async sync(limit = 50): Promise<{ created: number; updated: number; deleted: number }> {
    const out = { created: 0, updated: 0, deleted: 0 };
    let s: ApSettingsView & { baseUrl: string };
    try {
      s = await this.active();
    } catch {
      return out;
    }
    const actor = ActivityPubService.actorId(s.baseUrl);
    const inboxes = await this.followerInboxes();
    const audience = { to: [PUBLIC], cc: [`${s.baseUrl}/api/ap/followers`] };
    // Federating is publishing to anyone: only what the site's `public` role
    // may read leaves — item rule (paywall / membership tiers) and field mask
    // both apply, in every mode. No public role ⇒ nothing is public, and
    // anything sent earlier is retracted with a Delete below.
    const publicRoleId = await resolvePublicRoleId(this.deps.db, this.deps.siteId);
    const publicPerms = publicRoleId
      ? new PermissionService({
          db: this.deps.db,
          ctx: { userId: null, siteId: this.deps.siteId, roleId: publicRoleId, user: null, ip: null, headers: {}, apiKey: null, now: this.now },
        })
      : null;

    for (const conf of s.collections) {
      const [coll] = await this.deps.db
        .select({ id: collections.id })
        .from(collections)
        .where(and(eq(collections.siteId, this.deps.siteId), eq(collections.name, conf.collection)))
        .limit(1);
      if (!coll) continue;
      const perm = publicPerms ? await publicPerms.canAccess(conf.collection, 'read') : null;
      const knownFields = perm
        ? (await this.deps.db.select({ name: fields.name }).from(fields).where(and(eq(fields.siteId, this.deps.siteId), eq(fields.collectionId, coll.id)))).map((f) => f.name)
        : [];
      const rows = perm && publicPerms
        ? await this.deps.db
            .select({ id: items.id, data: items.data, createdAt: items.createdAt, updatedAt: items.updatedAt })
            .from(items)
            .where(
              and(
                eq(items.siteId, this.deps.siteId),
                eq(items.collectionId, coll.id),
                eq(items.status, 'published'),
                isNull(items.deletedAt),
                publicPerms.whereFor(perm),
              ),
            )
            .orderBy(asc(items.updatedAt))
            .limit(500)
        : [];
      const published = rows
        .map((r) => ({ ...r, data: (publicPerms!.maskItem(perm, { data: (r.data ?? {}) as Record<string, unknown> }, knownFields).data ?? {}) as Record<string, unknown> }))
        .filter((r) => publiclyFederatable(conf, r.data));
      const known = new Map(
        (
          await this.deps.db
            .select()
            .from(apObjects)
            .where(and(eq(apObjects.siteId, this.deps.siteId), eq(apObjects.collection, conf.collection)))
        ).map((o) => [o.itemId, o]),
      );
      for (const item of published) {
        if (out.created + out.updated >= limit) break;
        const data = (item.data ?? {}) as Record<string, unknown>;
        const prev = known.get(item.id);
        const publishedAt = prev && !prev.deletedAt ? prev.publishedAt : this.now;
        const draft = this.articleFor(s, conf, item.id, data, publishedAt, null);
        const hash = await sha256Hex(stableStringify({ ...draft, published: undefined }));
        if (prev && !prev.deletedAt && prev.hash === hash) continue;
        const isUpdate = !!prev && !prev.deletedAt;
        const object = isUpdate ? { ...draft, updated: this.now.toISOString() } : draft;
        const type = isUpdate ? 'Update' : 'Create';
        await this.emit(type, { '@context': AP_CONTEXT, id: `${object.id}#${type.toLowerCase()}-${this.now.getTime()}`, type, actor, published: this.now.toISOString(), ...audience, object }, inboxes);
        await this.deps.db
          .insert(apObjects)
          .values({ siteId: this.deps.siteId, collection: conf.collection, itemId: item.id, objectUri: object.id, hash, publishedAt, updatedAt: this.now })
          .onConflictDoUpdate({
            target: [apObjects.siteId, apObjects.collection, apObjects.itemId],
            set: { hash, objectUri: object.id, publishedAt, updatedAt: this.now, deletedAt: null },
          });
        if (isUpdate) out.updated += 1;
        else out.created += 1;
      }
      const live = new Set(published.map((i) => i.id));
      for (const obj of known.values()) {
        if (obj.deletedAt || live.has(obj.itemId)) continue;
        await this.emit(
          'Delete',
          { '@context': AP_CONTEXT, id: `${obj.objectUri}#delete-${this.now.getTime()}`, type: 'Delete', actor, ...audience, object: { id: obj.objectUri, type: 'Tombstone' } },
          inboxes,
        );
        await this.deps.db.update(apObjects).set({ deletedAt: this.now, updatedAt: this.now }).where(eq(apObjects.id, obj.id));
        out.deleted += 1;
      }
    }
    return out;
  }
}
