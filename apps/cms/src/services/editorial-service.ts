/**
 * Editorial workflow state machine (regulated-content-readiness Req 8, 9).
 *
 * This is the centralised transition table (Req 8.4) and the mapping between
 * the editorial state and the existing `items.status` column (Req 8.1). It is
 * deliberately pure so the rules can be unit-tested without a database; the
 * route layer composes it with `content_reviews` writes and audit logging.
 *
 * Boundary with the AI veto-window (Req 9.5): this service governs *human*
 * editorial sign-off and never touches `agent_approvals` / the veto-window,
 * which gates AI writes. The two are independent.
 */

import { and, desc, eq, getTableColumns, isNull } from 'drizzle-orm';
import { nextItemVersion } from './item-etag';
import {
  collections,
  contentReviews,
  items,
  revisions,
  scopeSite,
  type Database,
} from '@lumibase/database';
import { AuditLogger } from '../modules/audit/logger';
import { assertStaffCaller, callerUserId, type ContentWorkflowCaller } from './content-workflow-caller';
import { PUBLISHABLE_EDITORIAL_STATES, publishStampsSql } from './publication-state';

export type EditorialState =
  | 'draft'
  | 'in_review'
  | 'approved'
  | 'scheduled'
  | 'published'
  | 'rejected';

/** Existing item lifecycle column values. */
export type ItemStatus = 'draft' | 'published' | 'archived';

export type EditorialAction =
  | 'submit_review'
  | 'approve'
  | 'reject'
  | 'withdraw'
  | 'schedule'
  | 'publish'
  | 'unpublish'
  | 'revise';

export class EditorialError extends Error {
  constructor(public code: string, message: string, public status = 409) {
    super(message);
    this.name = 'EditorialError';
  }
}

/**
 * Allowed transitions keyed by action. Each maps the required `from` state to
 * the resulting `to` state. Any (action, from) pair not listed is invalid.
 */
const TRANSITIONS: Record<EditorialAction, Partial<Record<EditorialState, EditorialState>>> = {
  submit_review: { draft: 'in_review', rejected: 'in_review' },
  approve: { in_review: 'approved' },
  reject: { in_review: 'rejected' },
  withdraw: { in_review: 'draft' },
  schedule: { approved: 'scheduled' },
  publish: { approved: 'published', scheduled: 'published' },
  unpublish: { published: 'draft' },
  revise: { rejected: 'draft', published: 'draft' },
};

/** Map an editorial state to the concrete `items.status` (Req 8.1). */
export function statusForEditorialState(state: EditorialState): ItemStatus {
  return state === 'published' ? 'published' : 'draft';
}

/**
 * Derive the editorial state for an item that has none yet (workflow newly
 * enabled), from its current `status`.
 */
export function editorialStateFromStatus(status: ItemStatus): EditorialState {
  switch (status) {
    case 'published':
      return 'published';
    case 'archived':
      return 'draft';
    default:
      return 'draft';
  }
}

/** Whether `action` is permitted from `from`. */
export function canTransition(from: EditorialState, action: EditorialAction): boolean {
  return TRANSITIONS[action]?.[from] !== undefined;
}

/**
 * Apply an editorial action, returning the resulting state. Throws
 * INVALID_TRANSITION (409) when the action is not allowed from `from`.
 */
export function applyTransition(from: EditorialState, action: EditorialAction): EditorialState {
  const to = TRANSITIONS[action]?.[from];
  if (to === undefined) {
    throw new EditorialError(
      'INVALID_TRANSITION',
      `Cannot ${action} from "${from}".`,
      409,
    );
  }
  return to;
}

/**
 * Enforce the editorial gate (Req 8.2): when a collection has
 * `editorialWorkflow=true`, an item may only become `published` via the
 * `approved` (or `scheduled`) state. A direct draft→published is rejected with
 * EDITORIAL_GATE_REQUIRED (409).
 *
 * @param current the item's current editorial state (or derived from status)
 * @param nextStatus the requested target `items.status`
 */
export function assertEditorialGate(current: EditorialState, nextStatus: ItemStatus): void {
  if (nextStatus !== 'published') return;
  if (!(PUBLISHABLE_EDITORIAL_STATES as readonly string[]).includes(current)) {
    throw new EditorialError(
      'EDITORIAL_GATE_REQUIRED',
      'Item must be approved before it can be published.',
      409,
    );
  }
}

export interface EditorialServiceDeps {
  db: Database;
  siteId: string;
  /** Who acts; every item is reached through their own item rights. */
  caller: ContentWorkflowCaller;
}

/**
 * Database-backed orchestration of the editorial workflow: persists
 * `items.editorial_state`, manages `content_reviews`, enforces the gate and
 * the separate-reviewer rule, and audits every transition. Human sign-off only
 * — never touches `agent_approvals` (Req 9.5).
 *
 * A transition is a write to the item, so it needs what an item update needs:
 * the caller's `update` right on that item, and the right to write `status`
 * when the transition changes it.
 */
export class EditorialService {
  private readonly userId: string | null;

  constructor(private readonly deps: EditorialServiceDeps) {
    this.userId = callerUserId(deps.caller);
  }

  /** The item, once the caller is known to have the right to update it. */
  private async resolve(collectionName: string, itemId: string) {
    await assertStaffCaller(this.deps.caller);
    await this.deps.caller.items.assertMayPatch(collectionName, itemId, {});

    const [coll] = await this.deps.db
      .select()
      .from(collections)
      .where(and(scopeSite(collections.siteId, this.deps.siteId), eq(collections.name, collectionName)))
      .limit(1);
    if (!coll) throw new EditorialError('NOT_FOUND', `Collection "${collectionName}" not found.`, 404);

    const [item] = await this.deps.db
      .select()
      .from(items)
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.collectionId, coll.id), eq(items.id, itemId)))
      .limit(1);
    if (!item) throw new EditorialError('NOT_FOUND', `Item "${itemId}" not found.`, 404);

    const current = (item.editorialState as EditorialState | null) ??
      editorialStateFromStatus(item.status as ItemStatus);
    return { coll, item, current };
  }

  private async latestRevisionId(itemId: string): Promise<string | null> {
    const [rev] = await this.deps.db
      .select({ id: revisions.id })
      .from(revisions)
      .where(and(scopeSite(revisions.siteId, this.deps.siteId), eq(revisions.itemId, itemId)))
      .orderBy(desc(revisions.createdAt))
      .limit(1);
    return rev?.id ?? null;
  }

  private async applyAndPersist(
    collectionName: string,
    { item, current }: { item: typeof items.$inferSelect; current: EditorialState },
    action: EditorialAction,
  ): Promise<EditorialState> {
    const next = applyTransition(current, action);
    const status = statusForEditorialState(next);
    if (status !== item.status) await this.deps.caller.items.assertMayPatch(collectionName, item.id, { status });
    // The scheduler publishes an approved item at its publish time and asks
    // nobody again, so this approval is what publishes it.
    if (action === 'approve' && item.publishAt) {
      await this.deps.caller.items.assertMayPatch(collectionName, item.id, { status: 'published' });
    }
    const [updated] = await this.deps.db
      .update(items)
      .set({
        editorialState: next,
        status,
        updatedAt: new Date(),
        version: nextItemVersion(),
        // Reaching `published` through the workflow is a publish (#687).
        ...(status === 'published' ? publishStampsSql() : {}),
      })
      .where(
        and(
          scopeSite(items.siteId, this.deps.siteId),
          eq(items.collectionId, item.collectionId),
          eq(items.id, item.id),
          // The state and the rights were checked on this version of the item.
          eq(items.version, item.version),
        ),
      )
      .returning({ id: items.id });
    if (!updated) throw new EditorialError('ITEM_CHANGED', 'The item changed meanwhile. Reload it and try again.', 409);
    // The review state is part of the change even where `status` stays the same.
    await this.deps.caller.items.announceDirectUpdate(collectionName, [item.id], [
      'editorial_state',
      ...(status !== item.status ? ['status'] : []),
    ]);
    await this.audit(collectionName, item.id, current, next, action);
    return next;
  }

  private async audit(
    collection: string,
    itemId: string,
    from: EditorialState,
    to: EditorialState,
    action: EditorialAction,
  ): Promise<void> {
    await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
      event: 'editorial_transition',
      actorEmail: this.deps.caller.email,
      requestId: null,
      metadata: {
        siteId: this.deps.siteId, collection, itemId, from, to, action, actor: this.userId,
        ...(this.deps.caller.principal?.type === 'api_key' ? { apiKeyId: this.deps.caller.principal.apiKeyId } : {}),
      },
    });
  }

  /**
   * List reviews for the review queue (Req 10.3). Optionally filter by status
   * (default `pending`) and assignee. Site-scoped, newest first, and only the
   * reviews whose item the caller may read.
   */
  async listReviews(opts: { status?: string; assignedTo?: string; limit?: number } = {}) {
    await assertStaffCaller(this.deps.caller);
    const status = opts.status ?? 'pending';
    const limit = Math.min(opts.limit ?? 50, 200);
    return this.deps.db
      .select(getTableColumns(contentReviews))
      .from(contentReviews)
      .innerJoin(items, and(eq(items.siteId, contentReviews.siteId), eq(items.id, contentReviews.itemId)))
      .where(
        and(
          scopeSite(contentReviews.siteId, this.deps.siteId),
          eq(contentReviews.status, status),
          opts.assignedTo ? eq(contentReviews.assignedTo, opts.assignedTo) : undefined,
          isNull(items.deletedAt),
          await this.deps.caller.items.readableItemsWhere(),
        ),
      )
      .orderBy(desc(contentReviews.createdAt))
      .limit(limit);
  }

  /** Submit an item for review (Req 9.1): create a pending Content_Review. */
  async submitReview(collectionName: string, itemId: string, opts: { assignedTo?: string | null } = {}) {
    const resolved = await this.resolve(collectionName, itemId);
    const revisionId = await this.latestRevisionId(itemId);
    const next = await this.applyAndPersist(collectionName, resolved, 'submit_review');
    const [review] = await this.deps.db
      .insert(contentReviews)
      .values({
        siteId: this.deps.siteId,
        itemId: resolved.item.id,
        revisionId,
        requestedBy: this.userId,
        assignedTo: opts.assignedTo ?? null,
        status: 'pending',
      })
      .returning();
    return { review, editorialState: next };
  }

  /** Approve the pending review (Req 9.3); enforces requireSeparateReviewer. */
  async approve(collectionName: string, itemId: string, opts: { reason?: string } = {}) {
    return this.decide(collectionName, itemId, 'approve', 'approved', opts.reason);
  }

  /** Reject the pending review with a reason (Req 9.4). */
  async reject(collectionName: string, itemId: string, opts: { reason?: string } = {}) {
    return this.decide(collectionName, itemId, 'reject', 'rejected', opts.reason);
  }

  private async decide(
    collectionName: string,
    itemId: string,
    action: 'approve' | 'reject',
    reviewStatus: 'approved' | 'rejected',
    reason?: string,
  ) {
    await assertStaffCaller(this.deps.caller);
    // The separate-reviewer rule compares people, so it needs a person here.
    if (!this.deps.caller.isPerson || !this.userId) {
      throw new EditorialError(
        'HUMAN_REVIEWER_REQUIRED',
        'A review is decided by a signed-in person acting as themselves.',
        403,
      );
    }
    const resolved = await this.resolve(collectionName, itemId);

    const [pending] = await this.deps.db
      .select()
      .from(contentReviews)
      .where(
        and(
          scopeSite(contentReviews.siteId, this.deps.siteId),
          eq(contentReviews.itemId, itemId),
          eq(contentReviews.status, 'pending'),
        ),
      )
      .orderBy(desc(contentReviews.createdAt))
      .limit(1);
    if (!pending) throw new EditorialError('NO_PENDING_REVIEW', 'No pending review for this item.', 409);

    // Separate-reviewer rule (Req 9.3).
    const meta = (resolved.coll.meta as Record<string, unknown> | null) ?? {};
    if (meta.requireSeparateReviewer === true) {
      if (pending.requestedBy === this.userId) {
        throw new EditorialError(
          'SEPARATE_REVIEWER_REQUIRED',
          'The reviewer must be different from the author.',
          409,
        );
      }
      // Submitted with an API key, or by an account deleted since: nobody can
      // tell whether that was the reviewer. Rejecting stays open, so the item
      // is not stuck.
      if (!pending.requestedBy && action === 'approve') {
        throw new EditorialError(
          'SEPARATE_REVIEWER_REQUIRED',
          'It is not known who submitted this review. Reject it and have a person submit it again.',
          409,
        );
      }
    }

    const next = await this.applyAndPersist(collectionName, resolved, action);
    await this.deps.db
      .update(contentReviews)
      .set({
        status: reviewStatus,
        reason: reason ?? null,
        decidedBy: this.userId,
        decidedAt: new Date(),
      })
      .where(and(scopeSite(contentReviews.siteId, this.deps.siteId), eq(contentReviews.id, pending.id)));
    return { editorialState: next, reviewId: pending.id };
  }
}
