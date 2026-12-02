import {
  COEDIT_LIMITS,
  richTextToYDoc,
  yDocToRichText,
  COEDIT_FRAGMENT,
  type CoEditDocKey,
} from '@lumibase/contracts/coedit';
import { RICHTEXT_FIELD_TYPE, isRichTextDocument, type RichTextDocument } from '@lumibase/contracts/richtext';
import { coeditDocuments, coeditUpdates, contentVersions, items, type Database } from '@lumibase/database';
import { and, asc, count, eq, inArray, isNull, lt } from 'drizzle-orm';
import * as Y from 'yjs';
import { stableStringify } from './agent-artifact-service';
import type { ContentVersionService } from './content-version-service';
import { ItemServiceError, type ItemService } from './item-service';
import { applyFieldMask } from './permission-dsl';
import { runSiteTransaction } from './rls-transaction';
import type { PermissionService } from './permission-service';
import type { CompiledField, SchemaService } from './schema-service';

/**
 * Field-scoped item co-editing (#854 CE2 + CE4; ADR "Item co-editing").
 *
 * One Yjs document per rich-text field. The CMS — not the realtime room — is
 * the authority: an update is acknowledged only once it is stored in
 * `lumibase_coedit_updates`, so restarting a Durable Object or a Node process
 * never loses an acknowledged edit, and both runtimes behave the same.
 *
 * Checkpoint: pending updates are folded into the document and its projection
 * is written to `items.data[field]` (or the content version) with exactly one
 * revision naming every contributor, in one transaction with the new document
 * state. Validation runs there, through the normal item write path.
 *
 * Outside writes (REST, import, agent through the harness, approved HITL
 * change): they keep their usual `If-Match` rules and are never merged into
 * the document. When one replaced the field, the next load or checkpoint sees
 * that the stored value no longer matches what the document last projected,
 * starts a new generation seeded from the stored value, and refuses updates
 * of the old generation (`GENERATION_CHANGED`) so stale offline work is
 * reconciled explicitly by the editor.
 *
 * Authorization reuses the REST resolver (`PermissionService` + the field
 * whitelist and row rules of `ItemService`): joining needs unmasked read
 * access to the field, every update needs update access to it. Fields with a
 * sensitivity class other than `none` are not co-editable (masking a Yjs
 * document per collaborator is not possible without leaking its history).
 */

export class CoEditError extends Error {
  constructor(
    public readonly code:
      | 'NOT_FOUND'
      | 'FORBIDDEN'
      | 'NOT_COEDITABLE'
      | 'GENERATION_CHANGED'
      | 'INVALID_UPDATE'
      | 'TOO_LARGE'
      | 'CHECKPOINT_CONFLICT'
      | 'VALIDATION',
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 413 | 422,
    public readonly generation?: number,
  ) {
    super(message);
    this.name = 'CoEditError';
  }
}

export interface CoEditServiceDeps {
  readonly db: Database;
  readonly siteId: string;
  /** The human principal; co-editing is not open to API keys or agents. */
  readonly userId: string;
  readonly permissions: PermissionService;
  readonly schema: SchemaService;
  /** ItemService of the same principal, bound to `db` (a transaction inside checkpoints). */
  readonly itemsFor: (db: Database) => ItemService;
  /** ContentVersionService of the same principal, bound to `db`. */
  readonly versionsFor: (db: Database) => ContentVersionService;
  readonly now?: () => number;
  /**
   * Called after the commit that moved a document to a new generation (an
   * outside write replaced the field), so the room can tell collaborators.
   */
  readonly onReset?: (key: CoEditDocKey, generation: number) => void | Promise<void>;
}

export interface CoEditSnapshot {
  readonly generation: number;
  /** Full document state (checkpoint + pending), `Y.encodeStateAsUpdate`. */
  readonly state: Uint8Array;
  /** Missing updates for the caller's state vector, when one was given. */
  readonly diff: Uint8Array | null;
  readonly stateVector: Uint8Array;
}

export type ApplyOutcome =
  | { readonly status: 'accepted'; readonly duplicate: boolean; readonly generation: number; readonly checkpointed: boolean };

export type CheckpointOutcome =
  | { readonly status: 'idle'; readonly generation: number }
  | { readonly status: 'checkpointed'; readonly generation: number; readonly contributors: string[]; readonly itemVersion: number | null }
  | { readonly status: 'generation-changed'; readonly generation: number };

type DocRow = typeof coeditDocuments.$inferSelect;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash of a stored field value, insensitive to key order. */
export const hashFieldValue = (value: unknown) => sha256(stableStringify(value ?? null));

/** The stored value as a document, or `null` (empty) for anything else. */
function asDocument(value: unknown): RichTextDocument | null {
  return isRichTextDocument(value) ? value : null;
}

/** Build a document from checkpoint state plus pending updates. */
function materialize(state: Uint8Array, updates: readonly Uint8Array[]): Y.Doc {
  const ydoc = new Y.Doc({ gc: true });
  Y.applyUpdate(ydoc, state);
  for (const update of updates) Y.applyUpdate(ydoc, update);
  return ydoc;
}

export class CoEditService {
  constructor(private readonly deps: CoEditServiceDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ── Authorization (CE4) ──────────────────────────────────────────────────

  private async field(key: CoEditDocKey): Promise<{ collectionId: string; field: CompiledField; fieldNames: string[] }> {
    const compiled = await this.deps.schema.getCompiled(key.collection);
    const field = compiled?.fields.find((f) => f.name === key.field);
    if (!compiled || !field) throw new CoEditError('NOT_FOUND', 'Field not found.', 404);
    if (field.type !== RICHTEXT_FIELD_TYPE || key.locale !== null) {
      throw new CoEditError('NOT_COEDITABLE', 'Only rich-text fields can be co-edited.', 400);
    }
    const sensitivity = (field as { sensitivity?: string | null }).sensitivity ?? 'none';
    if (sensitivity !== 'none' || field.encrypted) {
      throw new CoEditError('NOT_COEDITABLE', 'Fields with a sensitivity class are not co-edited.', 400);
    }
    return { collectionId: compiled.id, field, fieldNames: compiled.fields.map((f) => f.name) };
  }

  /**
   * `read` → the field is visible unmasked to the principal; `update` → the
   * principal may also change it on this row. Same resolver as REST.
   */
  async authorize(key: CoEditDocKey, action: 'read' | 'update'): Promise<{ collectionId: string }> {
    const { collectionId, fieldNames } = await this.field(key);
    for (const act of action === 'update' ? (['read', 'update'] as const) : (['read'] as const)) {
      const perm = await this.deps.permissions.canAccess(key.collection, act);
      if (!perm || !applyFieldMask(fieldNames, perm.fields).includes(key.field)) {
        throw new CoEditError('FORBIDDEN', `No ${act} access to this field.`, 403);
      }
      const [row] = await this.deps.db
        .select({ id: items.id })
        .from(items)
        .where(
          and(
            eq(items.siteId, this.deps.siteId),
            eq(items.collectionId, collectionId),
            eq(items.id, key.itemId),
            isNull(items.deletedAt),
            this.deps.permissions.whereFor(perm),
          ),
        )
        .limit(1);
      if (!row) throw new CoEditError(act === 'read' ? 'NOT_FOUND' : 'FORBIDDEN', 'Item not found.', act === 'read' ? 404 : 403);
    }
    return { collectionId };
  }

  // ── Stored value ─────────────────────────────────────────────────────────

  /** The value the item (or content version) stores for the field, and the item version. */
  private async storedValue(db: Database, key: CoEditDocKey, lock: boolean): Promise<{ value: unknown; itemVersion: number | null; versionData?: Record<string, unknown> }> {
    if (key.version !== null) {
      const { collectionId } = await this.field(key);
      const query = db
        .select({ data: contentVersions.data })
        .from(contentVersions)
        .where(
          and(
            eq(contentVersions.siteId, this.deps.siteId),
            eq(contentVersions.collectionId, collectionId),
            eq(contentVersions.itemId, key.itemId),
            eq(contentVersions.key, key.version),
          ),
        )
        .limit(1);
      const [row] = lock ? await query.for('update') : await query;
      if (!row) throw new CoEditError('NOT_FOUND', 'Content version not found.', 404);
      const versionData = (row.data ?? {}) as Record<string, unknown>;
      return { value: versionData[key.field] ?? null, itemVersion: null, versionData };
    }
    const meta: { version?: number } = {};
    const item = (await this.deps.itemsFor(db).detail(key.collection, key.itemId, undefined, undefined, meta)) as
      | { data?: Record<string, unknown> }
      | null;
    if (!item) throw new CoEditError('NOT_FOUND', 'Item not found.', 404);
    return { value: item.data?.[key.field] ?? null, itemVersion: meta.version ?? null };
  }

  // ── Document rows ────────────────────────────────────────────────────────

  private docWhere(key: CoEditDocKey) {
    return and(
      eq(coeditDocuments.siteId, this.deps.siteId),
      eq(coeditDocuments.itemId, key.itemId),
      eq(coeditDocuments.versionKey, key.version ?? ''),
      eq(coeditDocuments.field, key.field),
      eq(coeditDocuments.locale, key.locale ?? ''),
    );
  }

  private async pending(db: Database, doc: DocRow): Promise<Array<{ id: string; update: Uint8Array; userId: string | null }>> {
    return db
      .select({ id: coeditUpdates.id, update: coeditUpdates.update, userId: coeditUpdates.userId })
      .from(coeditUpdates)
      .where(
        and(
          eq(coeditUpdates.siteId, this.deps.siteId),
          eq(coeditUpdates.documentId, doc.id),
          eq(coeditUpdates.generation, doc.generation),
        ),
      )
      .orderBy(asc(coeditUpdates.createdAt), asc(coeditUpdates.id));
  }

  /**
   * The document row, created from the stored value on first use, and moved
   * to a new generation when the stored value changed outside the session.
   * Runs inside a transaction holding the row lock.
   */
  private async ensureDocument(tx: Tx, key: CoEditDocKey, collectionId: string, onBump: (generation: number) => void): Promise<DocRow> {
    const db = tx as unknown as Database;
    const stored = await this.storedValue(db, key, false);
    const storedHash = await hashFieldValue(stored.value);
    const [existing] = await db.select().from(coeditDocuments).where(this.docWhere(key)).for('update');
    if (!existing) {
      const state = Y.encodeStateAsUpdate(richTextToYDoc(asDocument(stored.value)));
      await db
        .insert(coeditDocuments)
        .values({
          siteId: this.deps.siteId,
          collectionId,
          itemId: key.itemId,
          versionKey: key.version ?? '',
          field: key.field,
          locale: key.locale ?? '',
          state,
          projectedHash: storedHash,
        })
        .onConflictDoNothing();
      const [row] = await db.select().from(coeditDocuments).where(this.docWhere(key)).for('update');
      return row!;
    }
    if (existing.projectedHash === storedHash) return existing;
    // Someone outside the session replaced the field: re-seed, new generation.
    const state = Y.encodeStateAsUpdate(richTextToYDoc(asDocument(stored.value)));
    const [next] = await db
      .update(coeditDocuments)
      .set({ generation: existing.generation + 1, state, projectedHash: storedHash, updatedAt: new Date(this.now) })
      .where(eq(coeditDocuments.id, existing.id))
      .returning();
    await db.delete(coeditUpdates).where(and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, existing.id)));
    onBump(next!.generation);
    return next!;
  }

  private async withDocument<T>(key: CoEditDocKey, fn: (tx: Tx, doc: DocRow) => Promise<T>, action: 'read' | 'update'): Promise<T> {
    const { collectionId } = await this.authorize(key, action);
    let bumped: number | null = null;
    const result = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      const doc = await this.ensureDocument(tx, key, collectionId, (generation) => {
        bumped = generation;
      });
      return fn(tx, doc);
    });
    if (bumped !== null) await this.deps.onReset?.(key, bumped);
    return result;
  }

  // ── Public operations ────────────────────────────────────────────────────

  /** Current state for a joining or reconnecting editor. */
  async open(key: CoEditDocKey, clientStateVector?: Uint8Array | null): Promise<CoEditSnapshot> {
    return this.withDocument(key, async (tx, doc) => {
      const ydoc = materialize(doc.state, (await this.pending(tx as unknown as Database, doc)).map((u) => u.update));
      let diff: Uint8Array | null = null;
      if (clientStateVector) {
        try {
          diff = Y.encodeStateAsUpdate(ydoc, clientStateVector);
        } catch {
          throw new CoEditError('INVALID_UPDATE', 'Malformed state vector.', 400);
        }
      }
      return { generation: doc.generation, state: Y.encodeStateAsUpdate(ydoc), diff, stateVector: Y.encodeStateVector(ydoc) };
    }, 'read');
  }

  /**
   * Store one update from the principal. Idempotent per `updateId`. Checks:
   * update access to the field, current generation, size, that it decodes,
   * and that it only touches the rich-text fragment.
   */
  async apply(key: CoEditDocKey, input: { generation: number; updateId: string; update: Uint8Array }): Promise<ApplyOutcome> {
    if (input.update.byteLength > COEDIT_LIMITS.maxUpdateBytes) {
      throw new CoEditError('TOO_LARGE', 'Update too large.', 413);
    }
    const outcome = await this.withDocument(key, async (tx, doc) => {
      const db = tx as unknown as Database;
      // Returned, not thrown: throwing would roll back a generation change
      // this same transaction just made.
      if (input.generation !== doc.generation) return { stale: true as const, generation: doc.generation };
      const pending = await this.pending(db, doc);
      let ydoc: Y.Doc;
      try {
        ydoc = materialize(doc.state, pending.map((u) => u.update));
        Y.applyUpdate(ydoc, input.update);
      } catch {
        throw new CoEditError('INVALID_UPDATE', 'The update could not be applied.', 400);
      }
      // Only the rich-text fragment may exist; another root type would be
      // stored and replicated without ever being validated.
      const roots = [...ydoc.share.keys()];
      if (roots.some((name) => name !== COEDIT_FRAGMENT)) {
        throw new CoEditError('INVALID_UPDATE', 'The update touches something other than the field.', 400);
      }
      if (Y.encodeStateAsUpdate(ydoc).byteLength > COEDIT_LIMITS.maxDocBytes) {
        throw new CoEditError('TOO_LARGE', 'The document would exceed its size limit.', 413);
      }
      const inserted = await db
        .insert(coeditUpdates)
        .values({
          siteId: this.deps.siteId,
          documentId: doc.id,
          generation: doc.generation,
          updateId: input.updateId,
          update: input.update,
          userId: this.deps.userId,
        })
        .onConflictDoNothing()
        .returning({ id: coeditUpdates.id });
      const [oldest] = await db
        .select({ n: count() })
        .from(coeditUpdates)
        .where(
          and(
            eq(coeditUpdates.documentId, doc.id),
            eq(coeditUpdates.generation, doc.generation),
            lt(coeditUpdates.createdAt, new Date(this.now - COEDIT_LIMITS.checkpointAfterMs)),
          ),
        );
      const due = pending.length + inserted.length >= COEDIT_LIMITS.maxPendingUpdates || (oldest?.n ?? 0) > 0;
      return { stale: false as const, duplicate: inserted.length === 0, generation: doc.generation, due };
    }, 'update');
    if (outcome.stale) {
      throw new CoEditError('GENERATION_CHANGED', 'The field was replaced outside this session.', 409, outcome.generation);
    }
    let checkpointed = false;
    if (outcome.due) {
      try {
        checkpointed = (await this.checkpoint(key)).status === 'checkpointed';
      } catch (err) {
        // The update is stored; a failed checkpoint is retried by the next one.
        if (!(err instanceof CoEditError || err instanceof ItemServiceError)) throw err;
      }
    }
    return { status: 'accepted', duplicate: outcome.duplicate, generation: outcome.generation, checkpointed };
  }

  /**
   * Fold pending updates into the stored value: one item write with one
   * revision listing every contributor, the new document state and the
   * removal of the folded updates — all or nothing.
   */
  async checkpoint(key: CoEditDocKey): Promise<CheckpointOutcome> {
    const before = await this.peekGeneration(key);
    return this.withDocument(key, async (tx, doc) => {
      const db = tx as unknown as Database;
      if (before !== null && doc.generation !== before) return { status: 'generation-changed', generation: doc.generation };
      const pending = await this.pending(db, doc);
      if (pending.length === 0) return { status: 'idle', generation: doc.generation };

      const ydoc = materialize(doc.state, pending.map((u) => u.update));
      const value = yDocToRichText(ydoc);
      const contributors = [...new Set(pending.map((u) => u.userId).filter((id): id is string => !!id))];

      let itemVersion: number | null = null;
      try {
        if (key.version !== null) {
          const stored = await this.storedValue(db, key, true);
          await this.deps.versionsFor(db).update(key.collection, key.itemId, key.version, {
            data: { ...stored.versionData, [key.field]: value },
          });
        } else {
          const stored = await this.storedValue(db, key, false);
          const saved = (await this.deps.itemsFor(db).patch(
            key.collection,
            key.itemId,
            { data: { [key.field]: value } },
            {
              ...(stored.itemVersion !== null ? { expectedVersions: [stored.itemVersion] } : {}),
              revisionContributors: contributors,
            },
          )) as { version?: number } | null;
          itemVersion = saved?.version ?? null;
        }
      } catch (err) {
        if (err instanceof ItemServiceError && err.code === 'PRECONDITION_FAILED') {
          throw new CoEditError('CHECKPOINT_CONFLICT', 'The item changed during the checkpoint; retry.', 409);
        }
        if (err instanceof ItemServiceError && err.status === 400) {
          throw new CoEditError('VALIDATION', err.message, 422);
        }
        throw err;
      }

      // Hash what was actually stored (the write path sanitises), so the next
      // load does not mistake our own write for an outside one.
      const restored = await this.storedValue(db, key, false);
      await db
        .update(coeditDocuments)
        .set({ state: Y.encodeStateAsUpdate(ydoc), projectedHash: await hashFieldValue(restored.value), updatedAt: new Date(this.now) })
        .where(eq(coeditDocuments.id, doc.id));
      await db.delete(coeditUpdates).where(
        and(eq(coeditUpdates.siteId, this.deps.siteId), inArray(coeditUpdates.id, pending.map((u) => u.id))),
      );
      return { status: 'checkpointed', generation: doc.generation, contributors, itemVersion };
    }, 'update');
  }

  /** Generation stored now, without creating or re-seeding the document. */
  private async peekGeneration(key: CoEditDocKey): Promise<number | null> {
    const [row] = await this.deps.db
      .select({ generation: coeditDocuments.generation })
      .from(coeditDocuments)
      .where(this.docWhere(key))
      .limit(1);
    return row?.generation ?? null;
  }
}
