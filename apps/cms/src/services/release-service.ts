/**
 * release-service.ts — Content Releases (spec: .kiro/specs/content-releases).
 *
 * A Release collates specific item revisions across collections into a named
 * bundle that publishes all at once (manual) or on a schedule. Publish DELEGATES
 * to `ItemService.patch` so the editorial gate, validation, permission snapshot,
 * hooks, and search indexing all apply exactly as they do for a normal edit —
 * no logic is duplicated.
 *
 * Atomicity (Req 5): `ItemService.patch` is not transaction-injectable (it owns
 * hooks/search side-effects), so `all_or_nothing` is enforced at the application
 * level by a PRE-FLIGHT pass — every item is checked publishable (exists, not
 * deleted, editorial gate satisfiable) before any write. If pre-flight fails,
 * nothing is published and the release is marked `failed`. `best_effort`
 * publishes each item independently and records a per-item outcome. (See design
 * §4.4 + open question §11.2.)
 *
 * Rights: a release is a write to every item in it, so it has no permission of
 * its own. Changing, scheduling, publishing or deleting one needs the caller's
 * `update` right, `status` included, on every item it holds; reading shows only
 * the items they may read. A scheduled publish asks the same of whoever
 * scheduled the release, at the moment it runs.
 */

import { and, asc, desc, eq, isNotNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { batchForOpenSites, type SiteWorkGate } from '../platform/tenant-state';
import {
  collections,
  items,
  releaseItems,
  releases,
  revisions,
  scopeSite,
  type Database,
} from '@lumibase/database';
import {
  assertStaffCaller,
  callerUserId,
  WorkflowAccessError,
  type ContentWorkflowCaller,
} from './content-workflow-caller';
import { EffectiveCapabilityService, type AuthenticatedPrincipalRef } from './effective-capability-service';
import { type ItemService, ItemServiceError } from './item-service';
import type { ValidationIssue } from './validation';
import { siteScopeWhere, type SiteScope } from '../platform/site-scope';
import { itemServiceForPrincipal } from './item-service-factory';
import { AuditLogger } from '../modules/audit/logger';

export type ReleaseStatus = 'draft' | 'scheduled' | 'published' | 'failed' | 'partially_failed';
export type AtomicityMode = 'all_or_nothing' | 'best_effort';
export type PublishTrigger = 'manual' | 'scheduled';

export interface PublishOutcome {
  collection: string;
  itemId: string;
  outcome: 'published' | 'skipped' | 'failed';
  reason?: string;
  /** Field-level problems when `reason` is `VALIDATION_FAILED` (#692). */
  issues?: ValidationIssue[];
}

/** One item of a release that would not pass validation (#692). */
export interface ReleaseItemValidation {
  collection: string;
  itemId: string;
  issues: ValidationIssue[];
}

/** Pre-publish validation summary of a release (#692). */
export interface ReleaseValidation {
  valid: boolean;
  /** Items checked (those whose target status is `published`). */
  checked: number;
  /** Only the items with issues. */
  items: ReleaseItemValidation[];
}

export class ReleaseServiceError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
    this.name = 'ReleaseServiceError';
  }
}

export interface ReleaseServiceDeps {
  db: Database;
  siteId: string;
  /** Who acts. Their own item rights decide everything, publishing included. */
  caller: ContentWorkflowCaller;
}

export interface CreateReleaseInput {
  name: string;
  description?: string | null;
  atomicityMode?: AtomicityMode;
  publishAt?: string | Date | null;
  maintenanceWindow?: unknown;
}

export interface ReleaseItemInput {
  collection: string;
  itemId: string;
  targetStatus?: string;
  revisionId?: string | null;
}

export interface PatchReleaseInput {
  name?: string;
  description?: string | null;
  atomicityMode?: AtomicityMode;
  publishAt?: string | Date | null;
  maintenanceWindow?: unknown;
  addItems?: ReleaseItemInput[];
  removeItems?: Array<{ collection: string; itemId: string }>;
}

const VALID_TARGET_STATUS = new Set(['draft', 'published', 'archived']);

export class ReleaseService {
  constructor(private readonly deps: ReleaseServiceDeps) {}

  /** The caller, once known to be allowed near releases at all. */
  private async staffItems(): Promise<ItemService> {
    await assertStaffCaller(this.deps.caller);
    return this.deps.caller.items;
  }

  // ── create (Req 1) ─────────────────────────────────────────────────────────
  async create(input: CreateReleaseInput) {
    await this.staffItems();
    const name = input.name?.trim();
    if (!name) throw new ReleaseServiceError('VALIDATION_FAILED', 'Release name is required.', 422);

    const publishAt = this.normalizePublishAt(input.publishAt);
    const [row] = await this.deps.db
      .insert(releases)
      .values({
        siteId: this.deps.siteId,
        name,
        description: input.description ?? null,
        atomicityMode: input.atomicityMode ?? 'all_or_nothing',
        publishAt,
        status: publishAt ? 'scheduled' : 'draft',
        maintenanceWindow: (input.maintenanceWindow as object) ?? null,
        createdBy: callerUserId(this.deps.caller),
        createdByPrincipal: this.deps.caller.principal,
        scheduledByPrincipal: publishAt ? this.deps.caller.principal : null,
      })
      .returning();
    return row;
  }

  // ── list / get (Req 4) ───────────────────────────────────────────────────
  async list(params: { status?: string; page?: number; limit?: number } = {}) {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const page = Math.max(params.page ?? 1, 1);
    const where = and(
      scopeSite(releases.siteId, this.deps.siteId),
      params.status ? eq(releases.status, params.status) : undefined,
      await this.visibleWhere(),
    );
    const rows = await this.deps.db
      .select()
      .from(releases)
      .where(where)
      .orderBy(desc(releases.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);
    return { data: rows, meta: { page, pageSize: limit } };
  }

  async get(id: string) {
    const { release, readable } = await this.loadVisible(id);
    return { ...release, items: readable };
  }

  // ── patch / add / remove items (Req 2, 6.3) ───────────────────────────────
  async patch(id: string, input: PatchReleaseInput) {
    const { release, rows } = await this.loadVisible(id);
    await this.assertMayChange(rows);
    const mutatingItems = (input.addItems?.length ?? 0) > 0 || (input.removeItems?.length ?? 0) > 0;
    if (release.status === 'published' && mutatingItems) {
      throw new ReleaseServiceError('RELEASE_IMMUTABLE', 'Cannot modify items of a published release.', 409);
    }
    const publishAt = input.publishAt === undefined ? undefined : this.normalizePublishAt(input.publishAt);
    // Every item is checked before anything is written.
    for (const ri of input.addItems ?? []) await this.assertMayAdd(ri);

    if (input.removeItems?.length) {
      for (const ri of input.removeItems) {
        await this.deps.db
          .delete(releaseItems)
          .where(
            and(
              scopeSite(releaseItems.siteId, this.deps.siteId),
              eq(releaseItems.releaseId, id),
              eq(releaseItems.collection, ri.collection),
              eq(releaseItems.itemId, ri.itemId),
            ),
          );
      }
    }

    if (input.addItems?.length) {
      for (const ri of input.addItems) {
        await this.addOneItem(id, ri);
      }
    }

    // Build the release patch.
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.description !== undefined) patch.description = input.description;
    if (input.atomicityMode !== undefined) patch.atomicityMode = input.atomicityMode;
    if (input.maintenanceWindow !== undefined) patch.maintenanceWindow = input.maintenanceWindow;
    if (publishAt !== undefined) {
      patch.publishAt = publishAt;
      // Transition draft↔scheduled based on the schedule (Req 6.3). A release
      // that failed can be scheduled again.
      if (publishAt && ['draft', 'failed', 'partially_failed'].includes(release.status)) {
        patch.status = 'scheduled';
        patch.statusReason = null;
      } else if (release.status === 'scheduled' && !publishAt) patch.status = 'draft';
    }
    // The scheduled publish runs with the rights of whoever settled when it
    // happens and what it holds. The caller has just been checked on all of it.
    const scheduled = (patch.status ?? release.status) === 'scheduled';
    if (!scheduled) patch.scheduledByPrincipal = null;
    else if (publishAt || mutatingItems) patch.scheduledByPrincipal = this.deps.caller.principal;

    const [updated] = await this.deps.db
      .update(releases)
      .set(patch)
      .where(and(scopeSite(releases.siteId, this.deps.siteId), eq(releases.id, id)))
      .returning();
    return updated;
  }

  /** The caller may write what publishing this item would write, and it exists. */
  private async assertMayAdd(ri: ReleaseItemInput): Promise<void> {
    const targetStatus = ri.targetStatus ?? 'published';
    if (!VALID_TARGET_STATUS.has(targetStatus)) {
      throw new ReleaseServiceError('VALIDATION_FAILED', `Invalid targetStatus "${targetStatus}".`, 422);
    }
    try {
      await this.deps.caller.items.assertMayPatch(ri.collection, ri.itemId, { status: targetStatus });
    } catch (err) {
      if (!(err instanceof ItemServiceError) || err.code !== 'NOT_FOUND') throw err;
      throw new ReleaseServiceError('ITEM_NOT_FOUND', `Item "${ri.itemId}" not found.`, 404);
    }

    if (ri.revisionId) {
      const [rev] = await this.deps.db
        .select({ id: revisions.id, staged: revisions.staged })
        .from(revisions)
        .where(
          and(
            scopeSite(revisions.siteId, this.deps.siteId),
            eq(revisions.id, ri.revisionId),
            eq(revisions.itemId, ri.itemId),
          ),
        )
        .limit(1);
      if (!rev) throw new ReleaseServiceError('REVISION_NOT_FOUND', `Revision "${ri.revisionId}" not found for item.`, 404);
      if (rev.staged) throw new ReleaseServiceError('REVISION_STAGED', 'Cannot pin a staged (uncommitted) revision.', 409);
      // The pinned snapshot is written too, field by field.
      const data = await this.pinnedSnapshot({ revisionId: ri.revisionId });
      await this.deps.caller.items.assertMayPatch(ri.collection, ri.itemId, { status: targetStatus, data });
    }
  }

  private async addOneItem(releaseId: string, ri: ReleaseItemInput): Promise<void> {
    const targetStatus = ri.targetStatus ?? 'published';
    // Upsert by (releaseId, collection, itemId).
    await this.deps.db
      .insert(releaseItems)
      .values({
        siteId: this.deps.siteId,
        releaseId,
        collection: ri.collection,
        itemId: ri.itemId,
        targetStatus,
        revisionId: ri.revisionId ?? null,
      })
      .onConflictDoUpdate({
        target: [releaseItems.releaseId, releaseItems.collection, releaseItems.itemId],
        set: { targetStatus, revisionId: ri.revisionId ?? null },
      });
  }

  // ── delete (Req 9) ─────────────────────────────────────────────────────────
  async delete(id: string): Promise<void> {
    const { rows } = await this.loadVisible(id); // 404 if missing
    await this.assertMayChange(rows);
    // release_items cascade via FK.
    await this.deps.db
      .delete(releases)
      .where(and(scopeSite(releases.siteId, this.deps.siteId), eq(releases.id, id)));
  }

  // ── publish (Req 5, 7) — shared by manual + scheduled ──────────────────────
  /** `readAt`: the `updatedAt` a schedule was read with; a release changed since is left alone. */
  async publish(id: string, opts: { trigger: PublishTrigger; readAt?: Date } = { trigger: 'manual' }) {
    const manual = opts.trigger === 'manual';
    const svc = await this.staffItems();
    // A schedule is not a request: it names its release, and an item its
    // scheduler lost the right to is an outcome of the release, not a 403.
    const { release, rows: itemRows } = manual
      ? await this.loadVisible(id)
      : { release: await this.loadRelease(id), rows: await this.loadItems(id) };
    if (release.status === 'published') {
      throw new ReleaseServiceError('ALREADY_PUBLISHED', 'Release is already published.', 409);
    }
    if (opts.readAt && release.updatedAt.getTime() !== opts.readAt.getTime()) {
      throw new ReleaseServiceError('RELEASE_CHANGED', 'The release changed while it was due.', 409);
    }
    if (itemRows.length === 0) {
      throw new ReleaseServiceError('EMPTY_RELEASE', 'Cannot publish a release with no items.', 422);
    }
    if (manual) await this.assertMayChange(itemRows);

    const mode = release.atomicityMode as AtomicityMode;
    let outcomes: PublishOutcome[];
    // Validation summary (#692): an item that would not pass full validation
    // never publishes. In all_or_nothing that blocks the whole release.
    // Neither does one this caller may not write as the release would write it.
    const denied = await this.rightsBlockers(itemRows, svc);
    const deniedKeys = new Set(denied.map((o) => o.itemId));
    const invalid = [
      ...denied,
      ...(await this.validationBlockers(itemRows.filter((ri) => !deniedKeys.has(ri.itemId)), svc)),
    ];
    const invalidKeys = new Set(invalid.map((o) => `${o.collection}\u0000${o.itemId}`));

    if (mode === 'all_or_nothing') {
      // Pre-flight: confirm every item can publish before mutating anything.
      const blockers = [
        ...invalid,
        ...(await this.preflight(itemRows, svc)).filter(
          (b) => !invalidKeys.has(`${b.collection}\u0000${b.itemId}`),
        ),
      ];
      if (blockers.length > 0) {
        await this.markStatus(id, 'failed', summarize(blockers));
        await this.persistOutcomes(id, blockers);
        return { release: await this.loadRelease(id), status: 'failed' as ReleaseStatus, outcomes: blockers };
      }
      outcomes = [];
      for (const ri of itemRows) {
        outcomes.push(await this.publishOneItem(ri, svc));
      }
    } else {
      outcomes = [...invalid];
      for (const ri of itemRows) {
        if (invalidKeys.has(`${ri.collection}\u0000${ri.itemId}`)) continue;
        try {
          outcomes.push(await this.publishOneItem(ri, svc));
        } catch (err) {
          outcomes.push({
            collection: ri.collection,
            itemId: ri.itemId,
            outcome: 'failed',
            reason: errCode(err),
          });
        }
      }
    }

    await this.persistOutcomes(id, outcomes);
    const status = decideStatus(outcomes);
    await this.markStatus(id, status, status === 'published' ? null : summarize(outcomes), status === 'published');
    return { release: await this.loadRelease(id), status, outcomes };
  }

  /**
   * Pre-publish validation summary (#692): every item the release would
   * publish, validated in full (required fields included) as it would be
   * written — the pinned revision's snapshot when there is one. Covers the
   * items the caller may read.
   */
  async validate(id: string): Promise<ReleaseValidation> {
    const { readable } = await this.loadVisible(id);
    return this.validateItems(readable, this.deps.caller.items);
  }

  private async validateItems(itemRows: ReleaseItemRow[], svc: ItemService): Promise<ReleaseValidation> {
    const out: ReleaseItemValidation[] = [];
    let checked = 0;
    for (const ri of itemRows) {
      if (ri.targetStatus !== 'published') continue;
      const live = await this.loadItem(ri);
      // A missing/deleted item is the preflight's ITEM_DELETED, not a validation issue.
      if (!live || live.deletedAt) continue;
      checked += 1;
      let issues: ValidationIssue[];
      try {
        issues = await svc.validateForPublish(ri.collection, ri.itemId, await this.pinnedSnapshot(ri));
      } catch (err) {
        // Unreadable to the caller (FORBIDDEN/NOT_FOUND under row rules): the
        // publish would fail on it too, so report it in the same list.
        if (!(err instanceof ItemServiceError)) throw err;
        issues = [{ field: '', code: err.code, message: err.message }];
      }
      if (issues.length > 0) out.push({ collection: ri.collection, itemId: ri.itemId, issues });
    }
    return { valid: out.length === 0, checked, items: out };
  }

  private async validationBlockers(itemRows: ReleaseItemRow[], svc: ItemService): Promise<PublishOutcome[]> {
    const summary = await this.validateItems(itemRows, svc);
    return summary.items.map((i) => ({
      collection: i.collection,
      itemId: i.itemId,
      outcome: 'failed' as const,
      reason: 'VALIDATION_FAILED',
      issues: i.issues,
    }));
  }

  /** A pinned revision's snapshot (`delta.after`), or undefined for live state. */
  private async pinnedSnapshot(ri: Pick<ReleaseItemRow, 'revisionId'>): Promise<Record<string, unknown> | undefined> {
    if (!ri.revisionId) return undefined;
    const [rev] = await this.deps.db
      .select({ delta: revisions.delta })
      .from(revisions)
      .where(and(scopeSite(revisions.siteId, this.deps.siteId), eq(revisions.id, ri.revisionId)))
      .limit(1);
    return (rev?.delta as { after?: Record<string, unknown> } | undefined)?.after ?? undefined;
  }

  /** Returns outcomes for any item that cannot publish (empty = all clear). */
  private async preflight(itemRows: ReleaseItemRow[], svc: ItemService): Promise<PublishOutcome[]> {
    const blockers: PublishOutcome[] = [];
    for (const ri of itemRows) {
      const live = await this.loadItem(ri);
      if (!live || live.deletedAt) {
        blockers.push({ collection: ri.collection, itemId: ri.itemId, outcome: 'failed', reason: 'ITEM_DELETED' });
        continue;
      }
      // Dry-run the editorial gate by attempting a no-op status validation via
      // the same check ItemService.patch uses. We approximate by checking the
      // collection's editorialWorkflow + the item's editorial state.
      const gateError = await this.checkEditorialGate(ri, live, svc);
      if (gateError) blockers.push(gateError);
    }
    return blockers;
  }

  private async publishOneItem(ri: ReleaseItemRow, svc: ItemService): Promise<PublishOutcome> {
    const live = await this.loadItem(ri);
    if (!live || live.deletedAt) {
      return { collection: ri.collection, itemId: ri.itemId, outcome: 'skipped', reason: 'ITEM_DELETED' };
    }
    // Materialize a pinned revision's snapshot, if any (revision.delta.after —
    // same shape ItemService.revertRevision reads).
    const data = await this.pinnedSnapshot(ri);
    try {
      await svc.patch(ri.collection, ri.itemId, {
        ...(data ? { data } : {}),
        status: ri.targetStatus,
      });
      return { collection: ri.collection, itemId: ri.itemId, outcome: 'published' };
    } catch (err) {
      return { collection: ri.collection, itemId: ri.itemId, outcome: 'failed', reason: errCode(err) };
    }
  }

  /** Detect an editorial-gate blocker without mutating the item. */
  private async checkEditorialGate(
    ri: ReleaseItemRow,
    live: ItemRowLite,
    _svc: ItemService,
  ): Promise<PublishOutcome | null> {
    if (ri.targetStatus !== 'published' || live.status === 'published') return null;
    const [coll] = await this.deps.db
      .select({ meta: collections.meta })
      .from(collections)
      .where(and(scopeSite(collections.siteId, this.deps.siteId), eq(collections.name, ri.collection)))
      .limit(1);
    const editorialWorkflow = (coll?.meta as Record<string, unknown> | null)?.editorialWorkflow === true;
    if (!editorialWorkflow) return null;
    // editorialState 'approved'/'scheduled' is required to reach published.
    const state = (live.editorialState as string | null) ?? 'draft';
    if (state === 'approved' || state === 'scheduled' || state === 'published') return null;
    return {
      collection: ri.collection,
      itemId: ri.itemId,
      outcome: 'failed',
      reason: 'EDITORIAL_GATE_REQUIRED',
    };
  }

  // ── rights ──────────────────────────────────────────────────────────────

  /** Items this caller may not write as the release would, as failed outcomes. */
  private async rightsBlockers(itemRows: ReleaseItemRow[], svc: ItemService): Promise<PublishOutcome[]> {
    if ((await svc.principalAccess()).unlimited) return [];
    const out: PublishOutcome[] = [];
    for (const ri of itemRows) {
      const patch = { status: ri.targetStatus, data: await this.pinnedSnapshot(ri) };
      if (!(await this.mayPatch(ri, patch))) {
        out.push({ collection: ri.collection, itemId: ri.itemId, outcome: 'failed', reason: 'FORBIDDEN' });
      }
    }
    return out;
  }

  private async mayPatch(ri: ReleaseItemRow, patch: { status: string; data?: Record<string, unknown> }): Promise<boolean> {
    try {
      // An item in the trash still belongs to the release; its rules still hold.
      await this.deps.caller.items.assertMayPatch(ri.collection, ri.itemId, patch, { includeDeleted: true });
      return true;
    } catch (err) {
      if (err instanceof ItemServiceError) return false;
      throw err;
    }
  }

  /** A release is written as a whole, so the caller needs the right on all of it. */
  private async assertMayChange(itemRows: ReleaseItemRow[]): Promise<void> {
    if ((await this.deps.caller.items.principalAccess()).unlimited) return;
    for (const ri of itemRows) {
      if (await this.mayPatch(ri, { status: ri.targetStatus })) continue;
      throw new ReleaseServiceError(
        'FORBIDDEN',
        'Changing or publishing a release needs permission to update every item in it, "status" included.',
        403,
      );
    }
  }

  /** `release_items` joined to the item each row really names. */
  private readonly itemJoin = and(
    eq(items.siteId, releaseItems.siteId),
    eq(items.id, releaseItems.itemId),
  );
  private readonly collectionJoin = and(
    eq(collections.siteId, items.siteId),
    eq(collections.id, items.collectionId),
    eq(collections.name, releaseItems.collection),
  );

  /**
   * Releases the caller may see: those holding an item they may read, plus the
   * empty ones they created. `undefined` = all of them (site administrators).
   */
  private async visibleWhere(): Promise<SQL | undefined> {
    const callerItems = await this.staffItems();
    const { unlimited } = await callerItems.principalAccess();
    if (unlimited) return undefined;
    const contents = and(eq(releaseItems.siteId, releases.siteId), eq(releaseItems.releaseId, releases.id));
    const readable = this.deps.db
      .select({ one: sql`1` })
      .from(releaseItems)
      .innerJoin(items, this.itemJoin)
      .innerJoin(collections, this.collectionJoin)
      .where(and(contents, await callerItems.readableItemsWhere()));
    const any = this.deps.db.select({ one: sql`1` }).from(releaseItems).where(contents);
    const created = this.createdByCaller();
    return or(sql`exists ${readable}`, created ? and(created, sql`not exists ${any}`) : undefined);
  }

  private createdByCaller(): SQL | undefined {
    const { principal } = this.deps.caller;
    if (principal?.type === 'user') return eq(releases.createdBy, principal.userId);
    if (principal?.type === 'api_key') return sql`${releases.createdByPrincipal}->>'apiKeyId' = ${principal.apiKeyId}`;
    return undefined;
  }

  /** A release the caller may see, all its items, and the ones they may read. */
  private async loadVisible(id: string) {
    const visible = await this.visibleWhere();
    const [release] = await this.deps.db
      .select()
      .from(releases)
      .where(and(scopeSite(releases.siteId, this.deps.siteId), eq(releases.id, id), visible))
      .limit(1);
    if (!release) throw new ReleaseServiceError('NOT_FOUND', `Release "${id}" not found.`, 404);
    const rows = await this.loadItems(id);
    if (!visible) return { release, rows, readable: rows };
    const readableIds = new Set(
      (
        await this.deps.db
          .select({ id: releaseItems.id })
          .from(releaseItems)
          .innerJoin(items, this.itemJoin)
          .innerJoin(collections, this.collectionJoin)
          .where(
            and(
              scopeSite(releaseItems.siteId, this.deps.siteId),
              eq(releaseItems.releaseId, id),
              await this.deps.caller.items.readableItemsWhere(),
            ),
          )
      ).map((row) => row.id),
    );
    return { release, rows, readable: rows.filter((row) => readableIds.has(row.id)) };
  }

  private async loadItems(id: string): Promise<ReleaseItemRow[]> {
    return this.deps.db
      .select()
      .from(releaseItems)
      .where(and(scopeSite(releaseItems.siteId, this.deps.siteId), eq(releaseItems.releaseId, id)))
      .orderBy(asc(releaseItems.createdAt));
  }

  // ── helpers ─────────────────────────────────────────────────────────────
  private async loadRelease(id: string) {
    const [row] = await this.deps.db
      .select()
      .from(releases)
      .where(and(scopeSite(releases.siteId, this.deps.siteId), eq(releases.id, id)))
      .limit(1);
    if (!row) throw new ReleaseServiceError('NOT_FOUND', `Release "${id}" not found.`, 404);
    return row;
  }

  private async loadItem(ri: ReleaseItemRow): Promise<ItemRowLite | null> {
    const [row] = await this.deps.db
      .select({ id: items.id, status: items.status, deletedAt: items.deletedAt, editorialState: items.editorialState })
      .from(items)
      .where(and(scopeSite(items.siteId, this.deps.siteId), eq(items.id, ri.itemId)))
      .limit(1);
    return row ?? null;
  }

  private async persistOutcomes(id: string, outcomes: PublishOutcome[]): Promise<void> {
    for (const o of outcomes) {
      await this.deps.db
        .update(releaseItems)
        .set({ outcome: o.outcome, outcomeReason: o.reason ?? null })
        .where(
          and(
            scopeSite(releaseItems.siteId, this.deps.siteId),
            eq(releaseItems.releaseId, id),
            eq(releaseItems.collection, o.collection),
            eq(releaseItems.itemId, o.itemId),
          ),
        );
    }
  }

  private async markStatus(id: string, status: ReleaseStatus, reason: string | null, published = false): Promise<void> {
    await this.deps.db
      .update(releases)
      .set({
        status,
        statusReason: reason,
        updatedAt: new Date(),
        ...(published ? { publishedAt: new Date() } : {}),
      })
      // Idempotent guard: never downgrade a release already published.
      .where(and(scopeSite(releases.siteId, this.deps.siteId), eq(releases.id, id), ne(releases.status, 'published')));
  }

  private normalizePublishAt(value: string | Date | null | undefined): Date | null {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new ReleaseServiceError('VALIDATION_FAILED', 'Invalid publishAt timestamp.', 422);
    }
    if (date.getTime() < Date.now() - 1000) {
      throw new ReleaseServiceError('VALIDATION_FAILED', 'publishAt cannot be in the past.', 422);
    }
    return date;
  }
}

// ── module helpers ───────────────────────────────────────────────────────────

type ReleaseItemRow = typeof releaseItems.$inferSelect;
interface ItemRowLite {
  id: string;
  status: string;
  deletedAt: Date | null;
  editorialState: string | null;
}

function errCode(err: unknown): string {
  if (err instanceof ItemServiceError) return err.code;
  if (err instanceof ReleaseServiceError) return err.code;
  return 'PUBLISH_ERROR';
}

/** Audit event name for a publish result (Req 12.1-12.3) — shared by the
 * manual route and the scheduled sweep so the vocabulary can never drift. */
export function releaseAuditEvent(status: ReleaseStatus): string {
  if (status === 'published') return 'release_published';
  if (status === 'partially_failed') return 'release_partially_published';
  return 'release_publish_failed';
}

/** Audit metadata for a publish result (Req 12.4 — counts/ids only, never item content). */
export function releaseAuditMetadata(
  releaseId: string,
  trigger: PublishTrigger,
  outcomes: PublishOutcome[],
): Record<string, unknown> {
  return {
    releaseId,
    trigger,
    itemCount: outcomes.length,
    failedCount: outcomes.filter((o) => o.outcome === 'failed').length,
  };
}

function decideStatus(outcomes: PublishOutcome[]): ReleaseStatus {
  const failed = outcomes.filter((o) => o.outcome === 'failed').length;
  const published = outcomes.filter((o) => o.outcome === 'published').length;
  if (failed === 0) return 'published';
  if (published === 0) return 'failed';
  return 'partially_failed';
}

function summarize(outcomes: PublishOutcome[]): string {
  const failed = outcomes.filter((o) => o.outcome === 'failed');
  const reasons = [...new Set(failed.map((o) => o.reason ?? 'unknown'))];
  return `${failed.length} item(s) failed: ${reasons.join(', ')}`;
}

/**
 * The principal a scheduled publish acts for, with the rights it holds right
 * now, or why there is none.
 */
async function schedulerCaller(
  db: Database,
  siteId: string,
  stored: unknown,
): Promise<{ caller: ContentWorkflowCaller } | { refused: string }> {
  const ref = stored as AuthenticatedPrincipalRef | null;
  if (!ref?.type) {
    return { refused: 'SCHEDULER_UNKNOWN: it is not recorded who scheduled this release. Schedule it again.' };
  }
  // No cache: a right taken away a moment ago must count.
  const grant = await new EffectiveCapabilityService({ db, siteId }).resolve(ref);
  if (!grant.allowed) return { refused: `${grant.code}: ${grant.message} Schedule it again.` };
  const actor = ref.type === 'user' ? { type: 'user' as const, id: ref.userId }
    : ref.type === 'api_key' ? { type: 'api_key' as const, id: ref.apiKeyId } : undefined;
  const caller: ContentWorkflowCaller = {
    items: itemServiceForPrincipal(
      { db, siteId, userId: ref.type === 'user' ? ref.userId : null, cdcActor: actor },
      grant.permissionContext,
    ),
    principal: ref,
    isEndUser: false,
    isPerson: false,
    email: null,
  };
  try {
    await assertStaffCaller(caller);
  } catch (err) {
    if (err instanceof WorkflowAccessError) return { refused: `${err.code}: ${err.message} Schedule it again.` };
    throw err;
  }
  return { caller };
}

/**
 * Publish one due release for its scheduler; false when nobody may publish it.
 * Throws when it was changed (unscheduled, moved, scheduled by somebody else)
 * since the sweep read it: the next tick decides from what it holds then.
 */
async function publishScheduled(
  db: Database,
  { siteId, id: releaseId, scheduledBy, updatedAt }: { siteId: string; id: string; scheduledBy: unknown; updatedAt: Date },
): Promise<boolean> {
  const audit = (event: string, metadata: Record<string, unknown>) =>
    // Audit (Req 12) — same vocabulary as the manual route; the logger never
    // throws, so a failed audit write cannot fail the sweep.
    new AuditLogger({ db, siteId }).write({ event, metadata });
  const scheduler = await schedulerCaller(db, siteId, scheduledBy);
  if ('refused' in scheduler) {
    const [failed] = await db
      .update(releases)
      .set({ status: 'failed', statusReason: scheduler.refused, updatedAt: new Date() })
      .where(
        and(
          scopeSite(releases.siteId, siteId),
          eq(releases.id, releaseId),
          eq(releases.status, 'scheduled'),
          // A `Date` holds milliseconds, the column may hold more.
          sql`date_trunc('milliseconds', ${releases.updatedAt}) = ${sql.param(updatedAt, releases.updatedAt)}`,
        ),
      )
      .returning({ id: releases.id });
    if (!failed) throw new ReleaseServiceError('RELEASE_CHANGED', 'The release changed while it was due.', 409);
    await audit(releaseAuditEvent('failed'), {
      ...releaseAuditMetadata(releaseId, 'scheduled', []),
      reason: scheduler.refused.split(':')[0],
    });
    return false;
  }
  const result = await new ReleaseService({ db, siteId, caller: scheduler.caller }).publish(releaseId, { trigger: 'scheduled', readAt: updatedAt });
  await audit(releaseAuditEvent(result.status), releaseAuditMetadata(releaseId, 'scheduled', result.outcomes));
  return true;
}

/**
 * Scheduler sweep — publish due scheduled releases, each with the rights its
 * scheduler holds now. Mirrors `sweepDuePublish`
 * in scheduler-worker.ts (idempotent conditional guard, batch-bounded). Called
 * from the shared content-scheduler tick.
 */
export async function sweepDueReleases(
  deps: { db: Database; scope?: SiteScope; tenantGate?: SiteWorkGate },
  now = new Date(),
  publishFn?: (siteId: string, releaseId: string) => Promise<void>,
): Promise<number> {
  const due = await batchForOpenSites(deps.tenantGate, 'write', (excluded) => deps.db
    .select({
      id: releases.id,
      siteId: releases.siteId,
      maintenanceWindow: releases.maintenanceWindow,
      scheduledBy: releases.scheduledByPrincipal,
      updatedAt: releases.updatedAt,
    })
    .from(releases)
    .where(
      and(
        eq(releases.status, 'scheduled'),
        isNotNull(releases.publishAt),
        lte(releases.publishAt, now),
        // Only the sites this pass may touch (#1110); nothing when unscoped.
        siteScopeWhere(releases.siteId, deps.scope),
        excluded.length > 0 ? notInArray(releases.siteId, [...excluded]) : undefined,
      ),
    )
    .orderBy(asc(releases.publishAt))
    .limit(100));
  if (due.length === 0) return 0;

  let count = 0;
  let refused = 0;
  for (const row of due) {
    if (!withinMaintenanceWindow(row.maintenanceWindow, now)) continue;
    try {
      if (publishFn) await publishFn(row.siteId, row.id);
      else if (!(await publishScheduled(deps.db, row))) {
        refused++;
        continue;
      }
      count++;
    } catch {
      // Transient failure (DB/queue glitch): leave 'scheduled' for the next
      // tick. Business failures are already captured as release 'failed' by
      // publish() itself, so they won't be re-attempted. A release changed since
      // it was read is looked at again then too.
    }
  }
  if (refused > 0) {
    console.warn(
      `[releases] ${refused} scheduled release(s) were not published: the principal that scheduled them is unknown or no longer allowed. ` +
        'They are marked failed with the reason (statusReason) and can be scheduled again.',
    );
  }
  return count;
}

interface MaintenanceWindow {
  tz?: string;
  windows?: Array<{ dow: number; start: string; end: string }>;
}

/** True when `now` falls inside a declared window (or no window is set). */
export function withinMaintenanceWindow(raw: unknown, now: Date): boolean {
  const mw = raw as MaintenanceWindow | null;
  if (!mw || !mw.windows || mw.windows.length === 0) return true;
  const dow = now.getUTCDay();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  for (const w of mw.windows) {
    if (w.dow !== dow) continue;
    const start = parseHm(w.start);
    const end = parseHm(w.end);
    if (start !== null && end !== null && minutes >= start && minutes <= end) return true;
  }
  return false;
}

function parseHm(hm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
