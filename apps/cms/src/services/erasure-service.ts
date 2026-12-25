import { and, eq, sql } from 'drizzle-orm';
import {
  collections,
  erasureRequests,
  items,
  settings,
  scopeSite,
  type Database,
} from '@lumibase/database';
import { AuditLogger } from '../modules/audit/logger';
import { FORM_SUBMISSIONS_SCOPE } from '@lumibase/contracts/schemas';
import type { KeyProvider, QueueProvider, SearchProvider } from '@lumibase/runtime';
import { eraseSubmissions, subjectEmail } from '../modules/forms/privacy';
import { itemServiceForSystem } from './item-service-factory';
import { auditSearchRemoval, newSearchRemovalReport, type SearchRemovalReport } from './search-removal';
import { dispatchRevalidation, parseTargets } from './revalidation';

/**
 * GDPR erasure & crypto-shredding (regulated-content-readiness Req 11).
 *
 * Manages the Erasure_Request lifecycle (pending → confirmed → executing →
 * completed | failed) with optional dual-control, executes hard-delete (or
 * crypto-shred) over a subject scope, and records a tamper-evident
 * `data_erased` audit entry that is never cascade-deleted (Req 11.3).
 */

export class ErasureError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
    this.name = 'ErasureError';
  }
}

export type ErasureAction = 'hard_delete' | 'crypto_shred';

export interface ErasureScope {
  collection: string;
  /** Equality filter matched against item JSONB data (subject identifier). */
  filter: Record<string, unknown>;
}

/**
 * Kept in the request's `scope` while search documents are still to be removed:
 * the rows are erased, so nothing else remembers the ids.
 */
interface PendingSearchRemoval {
  action: ErasureAction;
  ids: string[];
}

export interface ErasureServiceDeps {
  db: Database;
  siteId: string;
  userId?: string | null;
  actorEmail?: string | null;
  /** Needed to find form submissions by email (#923). */
  keys?: KeyProvider;
  /** Search engine, when one is configured, and the queue: erased items leave the index too. */
  search?: SearchProvider;
  queue?: QueueProvider;
}

/** Stable sha256 hex of the subject identifier — never store plaintext (Req 11.3). */
async function hashSubject(scope: ErasureScope): Promise<string> {
  const canonical = JSON.stringify({ collection: scope.collection, filter: scope.filter });
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class ErasureService {
  constructor(private readonly deps: ErasureServiceDeps) {}

  private itemService() {
    // System context: erasure/SAR is gated by admin access + optional
    // dual-control at this service layer, so the ItemService runs with system
    // privileges to reach records the requesting admin may not own row-wise.
    return itemServiceForSystem(
      {
        db: this.deps.db,
        siteId: this.deps.siteId,
        userId: this.deps.userId ?? null,
        search: this.deps.search,
        queue: this.deps.queue,
      },
      'compliance-erasure',
    );
  }

  private async dualControlEnabled(): Promise<boolean> {
    const [row] = await this.deps.db
      .select()
      .from(settings)
      .where(and(eq(settings.siteId, this.deps.siteId), eq(settings.key, 'erasureDualControl')));
    return row?.value === true || (row?.value as { enabled?: boolean })?.enabled === true;
  }

  /** Create a pending Erasure_Request (Req 11.1). */
  async create(scope: ErasureScope, reason?: string) {
    if (!scope?.collection || !scope.filter || Object.keys(scope.filter).length === 0) {
      throw new ErasureError('INVALID_SCOPE', 'Scope requires a collection and a non-empty filter.', 422);
    }
    if (scope.collection === FORM_SUBMISSIONS_SCOPE && !subjectEmail(scope.filter)) {
      throw new ErasureError('INVALID_SCOPE', 'Form submissions are found by email: use the filter { "email": "…" }.', 422);
    }
    const subjectHash = await hashSubject(scope);
    const [row] = await this.deps.db
      .insert(erasureRequests)
      .values({
        siteId: this.deps.siteId,
        scope,
        subjectHash,
        reason: reason ?? null,
        requestedBy: this.deps.userId ?? null,
        status: 'pending',
      })
      .returning();
    return row;
  }

  private async load(id: string) {
    const [row] = await this.deps.db
      .select()
      .from(erasureRequests)
      .where(and(scopeSite(erasureRequests.siteId, this.deps.siteId), eq(erasureRequests.id, id)))
      .limit(1);
    if (!row) throw new ErasureError('NOT_FOUND', `Erasure request "${id}" not found.`, 404);
    return row;
  }

  /** Confirm a pending request; enforces a second admin under dual-control (Req 11.4). */
  async confirm(id: string) {
    const req = await this.load(id);
    if (req.status !== 'pending') {
      throw new ErasureError('INVALID_STATE', `Cannot confirm a request in "${req.status}".`, 409);
    }
    if (await this.dualControlEnabled()) {
      if (req.requestedBy && this.deps.userId && req.requestedBy === this.deps.userId) {
        throw new ErasureError(
          'DUAL_CONTROL_REQUIRED',
          'A second admin must confirm this erasure.',
          409,
        );
      }
    }
    const [row] = await this.deps.db
      .update(erasureRequests)
      .set({ status: 'confirmed', confirmedBy: this.deps.userId ?? null })
      .where(eq(erasureRequests.id, id))
      .returning();
    return row;
  }

  /**
   * Execute a confirmed request: hard-delete (or crypto-shred) every item in
   * scope, record the count + tamper-evident audit, and revalidate (Req 11.2,
   * 11.3, 11.5).
   *
   * The items' documents leave the search engine as well. When a removal is not
   * confirmed the rows are erased all the same, but the request ends `failed`
   * and keeps the ids; executing it again retries only the search removal.
   */
  async execute(id: string, action: ErasureAction = 'hard_delete') {
    const req = await this.load(id);
    const pending = (req.scope as { searchPending?: PendingSearchRemoval }).searchPending;
    if (req.status === 'failed' && pending) return this.retrySearch(id, req.scope as ErasureScope, pending, req.subjectHash);
    if (req.status !== 'confirmed') {
      throw new ErasureError('INVALID_STATE', `Request must be confirmed before execution (is "${req.status}").`, 409);
    }
    const scope = req.scope as ErasureScope;
    if (scope.collection === FORM_SUBMISSIONS_SCOPE && action !== 'hard_delete') {
      throw new ErasureError('UNSUPPORTED_ACTION', 'Form submissions can only be deleted (hard_delete).', 422);
    }
    await this.deps.db
      .update(erasureRequests)
      .set({ status: 'executing' })
      .where(eq(erasureRequests.id, id));

    try {
      if (scope.collection === FORM_SUBMISSIONS_SCOPE) return await this.eraseForms(id, scope, req.subjectHash);
      const [coll] = await this.deps.db
        .select({ id: collections.id, name: collections.name })
        .from(collections)
        .where(and(scopeSite(collections.siteId, this.deps.siteId), eq(collections.name, scope.collection)))
        .limit(1);
      if (!coll) throw new ErasureError('NOT_FOUND', `Collection "${scope.collection}" not found.`, 404);

      // Match subject rows by JSONB containment on item data.
      const matches = await this.deps.db
        .select({ id: items.id })
        .from(items)
        .where(
          and(
            scopeSite(items.siteId, this.deps.siteId),
            eq(items.collectionId, coll.id),
            sql`${items.data} @> ${JSON.stringify(scope.filter)}::jsonb`,
          ),
        );

      const svc = this.itemService();
      let count = 0;
      const searchRemoval = newSearchRemovalReport();
      for (const m of matches) {
        const ok = action === 'crypto_shred'
          ? await svc.cryptoShred(scope.collection, m.id, searchRemoval)
          : await svc.hardDelete(scope.collection, m.id, searchRemoval);
        if (ok) count += 1;
      }

      // Tamper-evident proof — scope + count + subject hash, no plaintext (Req 11.3).
      await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
        event: 'data_erased',
        actorEmail: this.deps.actorEmail ?? null,
        requestId: null,
        metadata: {
          siteId: this.deps.siteId,
          collection: scope.collection,
          action,
          recordCount: count,
          search: auditSearchRemoval(searchRemoval),
          subjectHash: req.subjectHash,
          requestId: id,
        },
      });

      await this.revalidate(coll.name);

      return await this.finish(id, scope, action, searchRemoval, count);
    } catch (err) {
      await this.deps.db
        .update(erasureRequests)
        .set({ status: 'failed', completedAt: new Date() })
        .where(eq(erasureRequests.id, id));
      throw err;
    }
  }

  /** Close the request, or keep it open for the documents still in the search engine. */
  private async finish(
    id: string,
    scope: ErasureScope,
    action: ErasureAction,
    report: SearchRemovalReport,
    recordCount?: number,
  ) {
    const { searchPending: _done, ...rest } = scope as ErasureScope & { searchPending?: PendingSearchRemoval };
    const pending = report.failed.length > 0;
    const [row] = await this.deps.db
      .update(erasureRequests)
      .set({
        status: pending ? 'failed' : 'completed',
        completedAt: pending ? null : new Date(),
        scope: pending ? { ...rest, searchPending: { action, ids: report.failed } } : rest,
        ...(recordCount === undefined ? {} : { recordCount }),
      })
      .where(and(scopeSite(erasureRequests.siteId, this.deps.siteId), eq(erasureRequests.id, id)))
      .returning();
    const { removed, queued, skipped, failed } = report;
    return row ? { ...row, search: { removed, queued, skipped, failed: failed.length } } : row;
  }

  /** The rows are already erased: remove the documents the engine did not confirm. */
  private async retrySearch(id: string, scope: ErasureScope, pending: PendingSearchRemoval, subjectHash: string | null) {
    const report = await this.itemService().retrySearchRemoval(scope.collection, pending.ids, {
      // A shredded item still has its row; an id in use after a hard delete is a new item.
      keepLive: pending.action === 'hard_delete',
    });
    await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
      event: 'erasure_search_retried',
      actorEmail: this.deps.actorEmail ?? null,
      requestId: null,
      metadata: {
        siteId: this.deps.siteId, collection: scope.collection, action: pending.action,
        search: auditSearchRemoval(report), subjectHash, requestId: id,
      },
    });
    return this.finish(id, scope, pending.action, report);
  }

  /** Submissions carrying the address (#923). The address itself leaves the request with them. */
  private async eraseForms(id: string, scope: ErasureScope, subjectHash: string | null) {
    const { db, siteId, keys } = this.deps;
    if (!keys) throw new ErasureError('ENCRYPTION_UNAVAILABLE', 'Submissions cannot be searched without the encryption key.', 503);
    const count = await eraseSubmissions({ db, siteId, keys }, subjectEmail(scope.filter)!);
    await new AuditLogger({ db, siteId }).write({
      event: 'data_erased',
      actorEmail: this.deps.actorEmail ?? null,
      requestId: null,
      metadata: { siteId, collection: scope.collection, action: 'hard_delete', recordCount: count, subjectHash, requestId: id },
    });
    const [row] = await db
      .update(erasureRequests)
      .set({ status: 'completed', recordCount: count, completedAt: new Date(), scope: { ...scope, filter: { email: '[erased]' } } })
      .where(and(scopeSite(erasureRequests.siteId, siteId), eq(erasureRequests.id, id)))
      .returning();
    return row;
  }

  private async revalidate(collectionName: string): Promise<void> {
    try {
      const [row] = await this.deps.db
        .select()
        .from(settings)
        .where(and(eq(settings.siteId, this.deps.siteId), eq(settings.key, 'revalidation.targets')));
      const targets = parseTargets(row?.value);
      if (targets.length > 0) await dispatchRevalidation(targets, [collectionName]);
    } catch {
      // best-effort
    }
  }
}
