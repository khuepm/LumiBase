import { commentSettings, comments, members, type Database } from '@lumibase/database';
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { MemberError } from '../members/errors';

/**
 * Reader comments (epic #672 N09, #725).
 *
 * Who may comment is the site's `access` mode (`members`, `paid`, `open`);
 * whether a reader may see an item at all is decided by the caller with the
 * permission engine before any of this runs. Every comment is screened:
 * honeypot (silent spam), blocked terms, too many links, a duplicate of the
 * author's recent comment. Screened comments are always held for review —
 * "flagged content is held" — and with `moderation = 'all'` every comment is.
 * Screening only ever holds: nothing here deletes or publishes on a guess.
 */

export const COMMENT_ACCESS = ['members', 'paid', 'open'] as const;
export const COMMENT_MODERATION = ['none', 'flagged', 'all'] as const;
export const COMMENT_STATUSES = ['pending', 'approved', 'rejected', 'spam'] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export const COMMENT_BODY_MAX = 5_000;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const commentSettingsSchema = z
  .object({
    enabled: z.boolean(),
    access: z.enum(COMMENT_ACCESS),
    moderation: z.enum(COMMENT_MODERATION),
    collections: z.array(z.string().min(1).max(128)).max(200),
    blockedTerms: z.array(z.string().trim().min(1).max(100)).max(500),
    maxLinks: z.number().int().min(0).max(50),
    editWindowMinutes: z.number().int().min(0).max(24 * 60),
    /** Bounds on anonymous comments (`access = 'open'`), see {@link AnonymousCommentLimits}; 0 = no cap. */
    anonymousPerItemHourly: z.number().int().min(0).max(100_000),
    anonymousPerSiteHourly: z.number().int().min(0).max(1_000_000),
    anonymousPendingCap: z.number().int().min(0).max(1_000_000),
  })
  .partial()
  .strict();

export type CommentSettings = Required<z.output<typeof commentSettingsSchema>>;

const DEFAULT_SETTINGS: CommentSettings = {
  enabled: false,
  access: 'members',
  moderation: 'flagged',
  collections: [],
  blockedTerms: [],
  maxLinks: 2,
  editWindowMinutes: 15,
  anonymousPerItemHourly: 20,
  anonymousPerSiteHourly: 200,
  anonymousPendingCap: 1_000,
};

export const commentCreateSchema = z
  .object({
    collection: z.string().min(1).max(128),
    itemId: z.string().min(1).max(128),
    body: z.string().trim().min(1).max(COMMENT_BODY_MAX),
    parentId: z.string().min(1).max(64).optional(),
    /** Display name for an anonymous comment (`access = 'open'`). */
    name: z.string().trim().min(1).max(80).optional(),
    /** Honeypot: a hidden field people never fill in. */
    website: z.string().max(500).optional(),
  })
  .strict();
export type CommentCreate = z.output<typeof commentCreateSchema>;

export const commentEditSchema = z.object({ body: z.string().trim().min(1).max(COMMENT_BODY_MAX) }).strict();

type CommentRow = typeof comments.$inferSelect;

export interface CommentAuthor {
  /** The signed-in member, when there is one. */
  readonly member: { id: string; name: string | null; email: string; status: string } | null;
  /** Salted hash of the client IP (always set by the route). */
  readonly ipHash: string | null;
}

/** What a reader sees. Moderation details stay with staff. */
export interface PublicComment {
  id: string;
  parentId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
  editedAt: string | null;
  /** Only on the reader's own comments. */
  status?: CommentStatus;
  mine: boolean;
}

/** Screening verdict for one comment; `spam` is reserved for the honeypot. */
export function screenComment(
  input: { body: string; website?: string },
  settings: Pick<CommentSettings, 'blockedTerms' | 'maxLinks'>,
): { spam: boolean; flags: string[] } {
  if (input.website && input.website.trim()) return { spam: true, flags: ['honeypot'] };
  const flags: string[] = [];
  const lower = input.body.toLowerCase();
  if (settings.blockedTerms.some((term) => term && lower.includes(term.toLowerCase()))) flags.push('blocked_term');
  const links = input.body.match(/\bhttps?:\/\/|\bwww\./gi)?.length ?? 0;
  if (links > settings.maxLinks) flags.push('too_many_links');
  return { spam: false, flags };
}

/** The status a new comment starts in. */
export function initialStatus(moderation: CommentSettings['moderation'], verdict: { spam: boolean; flags: string[] }): CommentStatus {
  if (verdict.spam) return 'spam';
  if (verdict.flags.length > 0 || moderation === 'all') return 'pending';
  return 'approved';
}

/**
 * Bounds on anonymous comments (`access = 'open'`); members are accountable
 * and are not counted. Within an hour: past `perItemHourly` on one item an
 * anonymous comment waits for review (`flags: ['burst']`); past
 * `perSiteHourly` on the site it is refused (429). Once `pendingCap`
 * comments wait for review, an anonymous one that would wait is refused.
 * Set per site in the comment settings (`anonymousPerItemHourly`,
 * `anonymousPerSiteHourly`, `anonymousPendingCap`; `0` = no cap). The
 * counts and the insert run under a per-site advisory lock, so concurrent
 * requests cannot overshoot a cap.
 */
export interface AnonymousCommentLimits {
  perItemHourly: number;
  perSiteHourly: number;
  pendingCap: number;
}
export const DEFAULT_ANONYMOUS_COMMENT_LIMITS: AnonymousCommentLimits = { perItemHourly: 20, perSiteHourly: 200, pendingCap: 1_000 };
const HOUR_MS = 60 * 60 * 1000;

type TxDatabase = Database & { transaction?: <R>(fn: (tx: Database) => Promise<R>) => Promise<R> };

export class CommentService {
  constructor(private readonly deps: { db: Database; siteId: string; now?: () => Date; limits?: Partial<AnonymousCommentLimits> }) {}

  private get now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  // ── Settings ────────────────────────────────────────────────────────────

  async settings(): Promise<CommentSettings> {
    const [row] = await this.deps.db.select().from(commentSettings).where(eq(commentSettings.siteId, this.deps.siteId)).limit(1);
    if (!row) return { ...DEFAULT_SETTINGS };
    return {
      enabled: row.enabled,
      access: (COMMENT_ACCESS as readonly string[]).includes(row.access) ? (row.access as CommentSettings['access']) : 'members',
      moderation: (COMMENT_MODERATION as readonly string[]).includes(row.moderation) ? (row.moderation as CommentSettings['moderation']) : 'flagged',
      collections: Array.isArray(row.collections) ? (row.collections as string[]) : [],
      blockedTerms: Array.isArray(row.blockedTerms) ? (row.blockedTerms as string[]) : [],
      maxLinks: row.maxLinks,
      editWindowMinutes: row.editWindowMinutes,
      anonymousPerItemHourly: row.anonymousPerItemHourly,
      anonymousPerSiteHourly: row.anonymousPerSiteHourly,
      anonymousPendingCap: row.anonymousPendingCap,
    };
  }

  async updateSettings(patch: z.output<typeof commentSettingsSchema>): Promise<CommentSettings> {
    const next = { ...(await this.settings()), ...patch };
    await this.deps.db
      .insert(commentSettings)
      .values({ siteId: this.deps.siteId, ...next, updatedAt: this.now })
      .onConflictDoUpdate({ target: commentSettings.siteId, set: { ...next, updatedAt: this.now } });
    return next;
  }

  /** The settings, or `404 COMMENTS_DISABLED` when comments are off on `collection`. */
  async openOn(collection: string): Promise<CommentSettings> {
    const settings = await this.settings();
    if (!settings.enabled || !settings.collections.includes(collection)) {
      throw new MemberError('COMMENTS_DISABLED', 404, 'Comments are not open on this collection.');
    }
    return settings;
  }

  // ── Readers ─────────────────────────────────────────────────────────────

  private view(row: CommentRow, memberId: string | null): PublicComment {
    const mine = !!memberId && row.memberId === memberId;
    return {
      id: row.id,
      parentId: row.parentId,
      authorName: row.authorName,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      editedAt: row.editedAt ? row.editedAt.toISOString() : null,
      ...(mine ? { status: row.status as CommentStatus } : {}),
      mine,
    };
  }

  /** Approved comments of one item, plus the reader's own held ones, oldest first. */
  async list(collectionId: string, itemId: string, viewerMemberId: string | null, opts: { limit?: number; after?: string } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
    const visible = viewerMemberId
      ? or(eq(comments.status, 'approved'), and(eq(comments.memberId, viewerMemberId), eq(comments.status, 'pending')))
      : eq(comments.status, 'approved');
    const rows = await this.deps.db
      .select()
      .from(comments)
      .where(
        and(
          eq(comments.siteId, this.deps.siteId),
          eq(comments.collectionId, collectionId),
          eq(comments.itemId, itemId),
          visible,
          opts.after ? gt(comments.createdAt, new Date(opts.after)) : undefined,
        ),
      )
      .orderBy(asc(comments.createdAt), asc(comments.id))
      .limit(limit);
    return rows.map((row) => this.view(row, viewerMemberId));
  }

  /** Post a comment as `author`. Access mode and screening apply. */
  async create(collectionId: string, input: CommentCreate, author: CommentAuthor, settings: CommentSettings): Promise<PublicComment> {
    const member = author.member;
    if (settings.access !== 'open' && !member) {
      throw new MemberError('MEMBERS_ONLY', 401, 'Sign in as a member to comment.');
    }
    if (settings.access === 'paid' && member && member.status !== 'paid' && member.status !== 'comped') {
      throw new MemberError('PAID_MEMBERS_ONLY', 403, 'Comments here are for paid members.');
    }
    const authorName = member ? member.name?.trim() || member.email.split('@')[0]! : input.name;
    if (!authorName) throw new MemberError('VALIDATION', 400, 'A name is required to comment.');

    if (input.parentId) {
      const [parent] = await this.deps.db
        .select({ itemId: comments.itemId, collectionId: comments.collectionId, status: comments.status })
        .from(comments)
        .where(and(eq(comments.siteId, this.deps.siteId), eq(comments.id, input.parentId)))
        .limit(1);
      if (!parent || parent.itemId !== input.itemId || parent.collectionId !== collectionId || parent.status !== 'approved') {
        throw new MemberError('PARENT_NOT_FOUND', 404, 'The comment you reply to is not available.');
      }
    }

    const verdict = screenComment(input, settings);
    if (verdict.spam) {
      // Honeypot: answered like any accepted comment so the bot learns
      // nothing, but nothing is stored.
      return {
        id: nanoid(), // same shape as a stored comment's id
        parentId: input.parentId ?? null,
        authorName,
        body: input.body,
        createdAt: this.now.toISOString(),
        editedAt: null,
        mine: false,
      };
    }
    // An anonymous comment is counted against the caps and inserted under a
    // per-site lock, so concurrent requests see each other's rows.
    const work = async (db: Database) => {
      if (!member) await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`comments-anon:${this.deps.siteId}`}, 0))`);
      return this.insertScreened(db, collectionId, input, author, settings, verdict, authorName);
    };
    const tx = this.deps.db as TxDatabase;
    const row = !member && typeof tx.transaction === 'function' ? await tx.transaction((t) => work(t)) : await work(this.deps.db);
    return this.view(row, member?.id ?? null);
  }

  private async insertScreened(
    db: Database,
    collectionId: string,
    input: CommentCreate,
    author: CommentAuthor,
    settings: CommentSettings,
    verdict: { spam: boolean; flags: string[] },
    authorName: string,
  ): Promise<CommentRow> {
    const member = author.member;
    const limits = this.limitsFor(settings);
    if (await this.isDuplicate(db, collectionId, input, author)) verdict.flags.push('duplicate');
    if (!member) await this.boundAnonymous(db, limits, collectionId, input.itemId, verdict);
    const status = initialStatus(settings.moderation, verdict);
    if (!member && status === 'pending') await this.assertQueueRoom(db, limits);
    const [row] = await db
      .insert(comments)
      .values({
        siteId: this.deps.siteId,
        collectionId,
        itemId: input.itemId,
        parentId: input.parentId ?? null,
        memberId: member?.id ?? null,
        authorName,
        body: input.body,
        status,
        flags: verdict.flags,
        ipHash: author.ipHash,
        createdAt: this.now,
        updatedAt: this.now,
      })
      .returning();
    return row!;
  }

  /** The site's anonymous-comment caps; `deps.limits` (a test seam) overrides them. */
  private limitsFor(settings: Partial<CommentSettings>): AnonymousCommentLimits {
    return {
      perItemHourly: settings.anonymousPerItemHourly ?? DEFAULT_ANONYMOUS_COMMENT_LIMITS.perItemHourly,
      perSiteHourly: settings.anonymousPerSiteHourly ?? DEFAULT_ANONYMOUS_COMMENT_LIMITS.perSiteHourly,
      pendingCap: settings.anonymousPendingCap ?? DEFAULT_ANONYMOUS_COMMENT_LIMITS.pendingCap,
      ...this.deps.limits,
    };
  }

  /** Site-wide hourly cap (refuse) and per-item burst (hold) for anonymous comments. */
  private async boundAnonymous(db: Database, limits: AnonymousCommentLimits, collectionId: string, itemId: string, verdict: { flags: string[] }): Promise<void> {
    const { perItemHourly, perSiteHourly } = limits;
    const since = new Date(this.now.getTime() - HOUR_MS);
    const [row] = await db
      .select({
        site: sql<number>`count(*)::int`,
        item: sql<number>`count(*) filter (where ${comments.collectionId} = ${collectionId} and ${comments.itemId} = ${itemId})::int`,
      })
      .from(comments)
      .where(and(eq(comments.siteId, this.deps.siteId), isNull(comments.memberId), gt(comments.createdAt, since)));
    if (perSiteHourly > 0 && Number(row?.site ?? 0) >= perSiteHourly) {
      throw new MemberError('RATE_LIMITED', 429, 'Too many comments on this site right now. Please try again later.');
    }
    if (perItemHourly > 0 && Number(row?.item ?? 0) >= perItemHourly) verdict.flags.push('burst');
  }

  /** Refuse an anonymous comment that would wait when the review queue is full. */
  private async assertQueueRoom(db: Database, limits: AnonymousCommentLimits): Promise<void> {
    const { pendingCap } = limits;
    if (pendingCap <= 0) return;
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(comments)
      .where(and(eq(comments.siteId, this.deps.siteId), eq(comments.status, 'pending')));
    if (Number(row?.n ?? 0) >= pendingCap) {
      throw new MemberError('RATE_LIMITED', 429, 'Comments are waiting for review. Please try again later.');
    }
  }

  private async isDuplicate(db: Database, collectionId: string, input: CommentCreate, author: CommentAuthor): Promise<boolean> {
    const who = author.member ? eq(comments.memberId, author.member.id) : author.ipHash ? eq(comments.ipHash, author.ipHash) : null;
    if (!who) return false;
    const [row] = await db
      .select({ id: comments.id })
      .from(comments)
      .where(
        and(
          eq(comments.siteId, this.deps.siteId),
          eq(comments.collectionId, collectionId),
          who,
          eq(comments.body, input.body),
          gt(comments.createdAt, new Date(this.now.getTime() - DUPLICATE_WINDOW_MS)),
        ),
      )
      .limit(1);
    return !!row;
  }

  private async own(id: string, memberId: string): Promise<CommentRow> {
    const [row] = await this.deps.db
      .select()
      .from(comments)
      .where(and(eq(comments.siteId, this.deps.siteId), eq(comments.id, id), eq(comments.memberId, memberId)))
      .limit(1);
    if (!row) throw new MemberError('NOT_FOUND', 404, 'Comment not found.');
    return row;
  }

  /** An author edits their comment within the edit window; it is screened again. */
  async edit(id: string, memberId: string, body: string, settings: CommentSettings): Promise<PublicComment> {
    const row = await this.own(id, memberId);
    if (row.status === 'rejected' || row.status === 'spam') throw new MemberError('NOT_EDITABLE', 409, 'This comment can no longer be edited.');
    if (this.now.getTime() - row.createdAt.getTime() > settings.editWindowMinutes * 60_000) {
      throw new MemberError('EDIT_WINDOW_CLOSED', 409, 'The time to edit this comment has passed.');
    }
    const verdict = screenComment({ body }, settings);
    // An edit can hold a published comment again, never publish a held one.
    const status: CommentStatus = verdict.flags.length > 0 || settings.moderation === 'all' ? 'pending' : (row.status as CommentStatus);
    const [updated] = await this.deps.db
      .update(comments)
      .set({ body, status, flags: verdict.flags, editedAt: this.now, updatedAt: this.now })
      .where(and(eq(comments.siteId, this.deps.siteId), eq(comments.id, id)))
      .returning();
    return this.view(updated!, memberId);
  }

  /** An author deletes their comment (and the replies under it). */
  async removeOwn(id: string, memberId: string): Promise<void> {
    await this.own(id, memberId);
    await this.deps.db.delete(comments).where(and(eq(comments.siteId, this.deps.siteId), eq(comments.id, id)));
  }

  // ── Staff ───────────────────────────────────────────────────────────────

  /** The moderation queue (newest first) with member email for context. */
  async queue(opts: { status?: CommentStatus; collectionId?: string; limit?: number; before?: string } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = await this.deps.db
      .select({ comment: comments, memberEmail: members.email })
      .from(comments)
      .leftJoin(members, eq(members.id, comments.memberId))
      .where(
        and(
          eq(comments.siteId, this.deps.siteId),
          eq(comments.status, opts.status ?? 'pending'),
          opts.collectionId ? eq(comments.collectionId, opts.collectionId) : undefined,
          opts.before ? lt(comments.createdAt, new Date(opts.before)) : undefined,
        ),
      )
      .orderBy(desc(comments.createdAt), desc(comments.id))
      .limit(limit);
    return rows.map(({ comment, memberEmail }) => ({
      ...comment,
      memberEmail,
      createdAt: comment.createdAt.toISOString(),
      updatedAt: comment.updatedAt.toISOString(),
      editedAt: comment.editedAt?.toISOString() ?? null,
      moderatedAt: comment.moderatedAt?.toISOString() ?? null,
    }));
  }

  async counts(): Promise<Record<CommentStatus, number>> {
    const rows = await this.deps.db
      .select({ status: comments.status, n: sql<number>`count(*)::int` })
      .from(comments)
      .where(eq(comments.siteId, this.deps.siteId))
      .groupBy(comments.status);
    const out = { pending: 0, approved: 0, rejected: 0, spam: 0 };
    for (const r of rows) if (r.status in out) out[r.status as CommentStatus] = Number(r.n);
    return out;
  }

  async moderate(ids: string[], status: Exclude<CommentStatus, 'pending'> | 'pending', userId: string | null): Promise<number> {
    if (ids.length === 0) return 0;
    const updated = await this.deps.db
      .update(comments)
      .set({ status, moderatedBy: userId, moderatedAt: this.now, updatedAt: this.now })
      .where(and(eq(comments.siteId, this.deps.siteId), inArray(comments.id, ids)))
      .returning({ id: comments.id });
    return updated.length;
  }

  async remove(id: string): Promise<boolean> {
    const deleted = await this.deps.db
      .delete(comments)
      .where(and(eq(comments.siteId, this.deps.siteId), eq(comments.id, id)))
      .returning({ id: comments.id });
    return deleted.length > 0;
  }
}

/** Salted hash of a client IP for one site (never stored in clear). */
export async function hashClientIp(ip: string | null | undefined, siteId: string, secret: string): Promise<string | null> {
  if (!ip) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${secret}\u0000${siteId}\u0000${ip}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
