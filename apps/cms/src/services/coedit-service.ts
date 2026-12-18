import {
  COEDIT_LIMITS,
  checkFragmentShape,
  createCoEditDoc,
  richTextToYDoc,
  yDocToRichText,
  COEDIT_FRAGMENT,
  type CoEditDocKey,
} from '@lumibase/contracts/coedit';
import {
  RICHTEXT_FIELD_TYPE,
  isRichTextDocument,
  type RichTextDocument,
} from '@lumibase/contracts/richtext';
import { activity, coeditDocuments, coeditUpdates, contentVersions, items, type Database } from '@lumibase/database';
import { and, asc, count, eq, inArray, isNull, min, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { stableStringify } from './agent-artifact-service';
import type { ContentVersionService } from './content-version-service';
import { ItemServiceError, type ItemService } from './item-service';
import { isProtectedField, purgeCoEditDocumentsOfField } from './coedit-purge';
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
 * Resource bounds (security hardening). Threat model: the editor already
 * has update access to the field and could rewrite it through REST, so an
 * editor slowing co-editors down is accepted; what holds is that storage and
 * memory per document are hard-bounded (`maxDocBytes`, the pending caps),
 * that no acknowledged or typed text is dropped silently, that a document
 * never needs an admin to be usable again, and that ordinary editing is not
 * refused. At the pending cap an update is folded in by a checkpoint, and
 * when the item refuses that checkpoint (or the update would grow the state
 * past `maxDocBytes`) the state is compacted to its content instead
 * (`compactNow`). A failed checkpoint is reported in every outcome instead of
 * being swallowed. An admin (or the only author of the pending work) can
 * still discard unsaved work (`reset`, audited). An update that would make
 * the document deeper or larger than `maxDepth` / `maxNodes` is refused
 * before it is stored, since the projection could not fold it. Reading
 * creates no rows.
 *
 * Authorization reuses the REST resolver (`PermissionService` + the field
 * whitelist and row rules of `ItemService`): joining needs unmasked read
 * access to the field, every update needs update access to it. Encrypted
 * fields and fields with a sensitivity class (`classification`) other than
 * `none` are not co-editable (masking a Yjs document per collaborator is not
 * possible without leaking its history); co-editing rows left from before
 * such a field was protected are purged (`coedit-purge.ts`).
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
      | 'CHECKPOINT_REFUSED'
      | 'RESET_NOT_ALLOWED'
      | 'RATE_LIMITED'
      | 'VALIDATION',
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 429,
    public readonly generation?: number,
    /** Why a checkpoint failed, when the error reports one. */
    public readonly reason?: CheckpointFailure,
    /** Seconds to wait before retrying (`RATE_LIMITED`). */
    public readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'CoEditError';
  }
}

/** A refusal of the incoming update itself (not of a checkpoint): goes back to its author as is. */
class IncomingUpdateError extends CoEditError {}

const asIncoming = (err: unknown): unknown =>
  err instanceof CoEditError && !(err instanceof IncomingUpdateError)
    ? new IncomingUpdateError(err.code, err.message, err.status, err.generation, err.reason, err.retryAfter)
    : err;

/** Run `fn`, turning a `CoEditError` it throws or rejects with into an {@link IncomingUpdateError}. */
function incoming<T>(fn: () => T): T {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.catch((err: unknown) => {
        throw asIncoming(err);
      }) as T;
    }
    return result;
  } catch (err) {
    throw asIncoming(err);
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
  /**
   * Whether this document may be compacted by ratio now (at most once per
   * `compactEverySeconds`, as compaction makes every editor reload). Asked
   * after the checkpoint committed, never while the row lock is held. Near
   * the size limit, and to recover a document that is full or whose pending
   * log is at its cap, it compacts regardless. Absent: always.
   */
  readonly mayCompact?: () => Promise<boolean>;
  /**
   * Whether a recovery compaction (a full document, or a pending log at its
   * cap whose checkpoint failed) may run now. Every compaction makes every
   * editor of the field reload, so it is rate-limited too
   * (`recoveryCompactEverySeconds`); when refused, the update is answered
   * `429 RATE_LIMITED` with `retryAfter` and the client sends it again
   * later. Absent: always.
   */
  readonly mayRecover?: () => Promise<{ allowed: true } | { allowed: false; retryAfter: number }>;
}

/** Why a checkpoint failed, as clients see it. */
export interface CheckpointFailure {
  readonly code: string;
  readonly message: string;
  /** Users whose pending (unsaved) work the failing checkpoint would fold, when known. */
  readonly contributors?: readonly string[];
}

/** Size of a document's pending op-log. */
export interface PendingStats {
  readonly updates: number;
  readonly bytes: number;
  /** A checkpoint is overdue (pending updates older than `checkpointOverdueMs`). */
  readonly overdue: boolean;
}

export interface CoEditSnapshot {
  readonly generation: number;
  readonly pending: PendingStats;
  /** Set when the checkpoint this request attempted failed. */
  readonly checkpointError: CheckpointFailure | null;
  /** Whether the principal may change the field (send updates and awareness). */
  readonly canEdit: boolean;
  /** Full document state (checkpoint + pending), `Y.encodeStateAsUpdate`. */
  readonly state: Uint8Array;
  /** Missing updates for the caller's state vector, when one was given. */
  readonly diff: Uint8Array | null;
  readonly stateVector: Uint8Array;
}

export type ApplyOutcome = {
  readonly status: 'accepted';
  readonly duplicate: boolean;
  readonly generation: number;
  readonly checkpointed: boolean;
  /** The checkpoint this update triggered failed; the update itself is stored. */
  readonly checkpointError?: CheckpointFailure;
  /**
   * The item does not hold all of the co-edited content yet (pending
   * updates, or a compaction the item has not caught up with). Clients treat
   * this as unsaved work: they keep it on a replacement and ask for a
   * checkpoint when idle or leaving.
   */
  readonly itemBehind: boolean;
};

export type ResetOutcome =
  | { readonly status: 'idle'; readonly generation: number }
  | { readonly status: 'reset'; readonly generation: number; readonly discarded: number };

export type CheckpointOutcome =
  | { readonly status: 'idle'; readonly generation: number }
  | { readonly status: 'checkpointed'; readonly generation: number; readonly contributors: string[]; readonly itemVersion: number | null }
  | { readonly status: 'generation-changed'; readonly generation: number };

type DocRow = typeof coeditDocuments.$inferSelect;
/** A document as a request sees it: `id` is `null` while no row exists yet. */
type DocView = Pick<DocRow, 'generation' | 'state'> & { readonly id: string | null };
type PendingRow = { id: string; update: Uint8Array; userId: string | null; createdAt: Date };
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
  const ydoc = createCoEditDoc({ gc: true });
  Y.applyUpdate(ydoc, state);
  for (const update of updates) Y.applyUpdate(ydoc, update);
  return ydoc;
}

/** Distinct client ids whose structs `update` carries; `null` when it does not decode. */
function updateClients(update: Uint8Array): number | null {
  try {
    const { structs } = Y.decodeUpdate(update);
    return new Set(structs.map((s) => s.id.client)).size;
  } catch {
    return null;
  }
}

/** Only the rich-text fragment, within the depth and node limits. Throws `INVALID_UPDATE`. */
function checkStructure(ydoc: Y.Doc): void {
  // Only the rich-text fragment may exist; another root type would be
  // stored and replicated without ever being validated.
  if ([...ydoc.share.keys()].some((name) => name !== COEDIT_FRAGMENT)) {
    throw new CoEditError('INVALID_UPDATE', 'The update touches something other than the field.', 400);
  }
  const shape = checkFragmentShape(ydoc.getXmlFragment(COEDIT_FRAGMENT), COEDIT_LIMITS);
  if (!shape.ok) {
    throw new CoEditError(
      'INVALID_UPDATE',
      shape.reason === 'depth' ? 'The document would be nested too deeply.' : 'The document would have too many nodes.',
      400,
    );
  }
}

/** Checkpoint state plus pending updates, checked for structure (what a checkpoint folds). */
function materializeChecked(state: Uint8Array, updates: readonly Uint8Array[]): Y.Doc {
  let ydoc: Y.Doc;
  try {
    ydoc = materialize(state, updates);
  } catch {
    throw new CoEditError('INVALID_UPDATE', 'The update could not be applied.', 400);
  }
  checkStructure(ydoc);
  return ydoc;
}

/**
 * The stored value holds more than co-editing supports (`maxNodes` /
 * `maxDepth`; REST allows more): the field is edited with the normal save
 * instead. Studio falls back for that field on this code.
 */
function notCoEditable(): CoEditError {
  return new CoEditError(
    'NOT_COEDITABLE',
    'This field holds more than co-editing supports (too many nodes or too deeply nested); edit it with the normal save.',
    409,
  );
}

/** Throws {@link notCoEditable} when the document as stored is outside the co-editing structure limits. */
function assertCoEditable(ydoc: Y.Doc): void {
  if (!checkFragmentShape(ydoc.getXmlFragment(COEDIT_FRAGMENT), COEDIT_LIMITS).ok) throw notCoEditable();
}

function projectOrNull(ydoc: Y.Doc): RichTextDocument | null {
  try {
    return yDocToRichText(ydoc);
  } catch {
    return null;
  }
}

/** An incoming update applied on top of the document. */
interface PreparedUpdate {
  readonly doc: Y.Doc;
  readonly after: RichTextDocument;
  /** The update grows the document past `maxDocBytes` (it is then stored only through a compaction). */
  readonly tooLarge: boolean;
}

/**
 * Check an update about to be stored, on top of checkpoint state + pending:
 *
 *  - it carries the items of at most `maxClientsPerUpdate` clients (an
 *    editor writes as one);
 *  - the result keeps the structure rules ({@link checkStructure}) and can
 *    be projected to rich text;
 *  - `tooLarge` when it grows the document past `maxDocBytes` (an update that
 *    shrinks it never is).
 *
 * How much editing history an update leaves (deleted items stay in the
 * state) is not judged here: an editor may rewrite the field through REST
 * anyway, the state is hard-bounded by `maxDocBytes`, and a document that
 * fills up is compacted to its content ({@link CoEditService.apply}).
 */
function prepareIncoming(state: Uint8Array, updates: readonly Uint8Array[], update: Uint8Array): PreparedUpdate {
  const clients = updateClients(update);
  if (clients === null) throw new CoEditError('INVALID_UPDATE', 'The update could not be applied.', 400);
  if (clients > COEDIT_LIMITS.maxClientsPerUpdate) {
    throw new CoEditError('INVALID_UPDATE', 'The update carries the changes of too many clients.', 400);
  }
  let ydoc: Y.Doc;
  try {
    ydoc = materialize(state, updates);
  } catch {
    throw new CoEditError('INVALID_UPDATE', 'The update could not be applied.', 400);
  }
  // Already over the structure limits before this update (a value stored
  // through REST, which allows more): no update could ever pass, so the
  // field is not co-edited at all rather than refusing every keystroke.
  assertCoEditable(ydoc);
  const beforeSize = Y.encodeStateAsUpdate(ydoc).byteLength;
  try {
    Y.applyUpdate(ydoc, update);
  } catch {
    throw new CoEditError('INVALID_UPDATE', 'The update could not be applied.', 400);
  }
  checkStructure(ydoc);
  const afterSize = Y.encodeStateAsUpdate(ydoc).byteLength;
  const after = projectOrNull(ydoc);
  if (!after) throw new CoEditError('VALIDATION', 'The document cannot be converted to rich text.', 422);
  return { doc: ydoc, after, tooLarge: afterSize > COEDIT_LIMITS.maxDocBytes && afterSize > beforeSize };
}

/**
 * An empty update (no structs, no deletions): a pending row that carries no
 * change, only who contributed (see `compactNow`). A literal, not
 * `encodeStateAsUpdate(new Y.Doc())`: a `Y.Doc` draws a random client id,
 * which Workers forbid in global scope.
 */
export const EMPTY_UPDATE: Uint8Array = new Uint8Array([0, 0]);

/**
 * The seed state for a stored value, written under a client id derived from
 * the value's hash: the same value always gives the same bytes, so a reader
 * renewing against an unstored seed is told nothing is missing, and a seed of
 * another value never shares a client id (and clocks) with it.
 */
export function seedState(value: unknown, valueHash: string): Uint8Array {
  const clientID = parseInt(valueHash.slice(0, 8), 16) || 1;
  return Y.encodeStateAsUpdate(richTextToYDoc(asDocument(value), { clientID }));
}

/**
 * Generation of a document served without a row (to a reader, before anyone
 * who may edit it joined). Never stored: once a row exists the reader sees
 * generation ≥ 1 and reloads, so it never mixes its seed with the row's.
 */
export const UNSTORED_GENERATION = 0;

/**
 * A checkpoint error as clients see it, or `null` for anything that is not a
 * checkpoint refusal (a bug or an outage, which must surface as such).
 */
function checkpointFailure(err: unknown): CheckpointFailure | null {
  if (err instanceof CoEditError || err instanceof ItemServiceError) return { code: err.code, message: err.message };
  return null;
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
    if (isProtectedField(field)) {
      // Co-editing rows of this field are a plaintext copy of a value that is
      // now protected (it was reclassified after people co-edited it). Remove
      // them in this request; the hourly sweep is only the safety net.
      await purgeCoEditDocumentsOfField(this.deps.db, {
        siteId: this.deps.siteId,
        collectionId: compiled.id,
        collection: key.collection,
        field: key.field,
        userId: null,
      }).catch((err: unknown) => console.warn('[coedit] purge of a protected field failed; the retention sweep retries', err));
      throw new CoEditError('NOT_COEDITABLE', 'Encrypted fields and fields with a sensitivity class are not co-edited.', 400);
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

  private async pending(db: Database, doc: DocView): Promise<PendingRow[]> {
    if (doc.id === null) return [];
    return db
      .select({ id: coeditUpdates.id, update: coeditUpdates.update, userId: coeditUpdates.userId, createdAt: coeditUpdates.createdAt })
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

  /** Pending op-log size, without loading it. */
  private async pendingStats(db: Database, doc: Pick<DocView, 'id' | 'generation'>): Promise<PendingStats> {
    if (doc.id === null) return { updates: 0, bytes: 0, overdue: false };
    const [row] = await db
      .select({
        n: count(),
        bytes: sql<string | number | null>`coalesce(sum(octet_length(${coeditUpdates.update})), 0)`,
        oldest: min(coeditUpdates.createdAt),
      })
      .from(coeditUpdates)
      .where(
        and(
          eq(coeditUpdates.siteId, this.deps.siteId),
          eq(coeditUpdates.documentId, doc.id),
          eq(coeditUpdates.generation, doc.generation),
        ),
      );
    return this.statsOf(Number(row?.n ?? 0), Number(row?.bytes ?? 0), row?.oldest ?? null);
  }

  private statsOf(updates: number, bytes: number, oldest: Date | null): PendingStats {
    const overdue = oldest !== null && oldest.getTime() < this.now - COEDIT_LIMITS.checkpointOverdueMs;
    return { updates, bytes, overdue };
  }

  /** Whether the item is behind the document: pending updates exist for its current generation. */
  private async itemBehind(key: CoEditDocKey): Promise<boolean> {
    const [row] = await this.deps.db
      .select({ id: coeditDocuments.id, generation: coeditDocuments.generation })
      .from(coeditDocuments)
      .where(this.docWhere(key))
      .limit(1);
    return row ? (await this.pendingStats(this.deps.db, row)).updates > 0 : false;
  }

  /** Whether one more update of `incoming` bytes may only be stored through a successful checkpoint. */
  private blocked(stats: PendingStats, incoming: number): boolean {
    // Not `overdue`: a checkpoint failing for a while (a required field
    // cleared and being retyped, a pin) does not stop the other editors; it
    // is reported, and only the caps stop the log from growing.
    return (
      stats.updates + 1 > COEDIT_LIMITS.maxPendingUpdates ||
      stats.bytes + incoming > COEDIT_LIMITS.maxPendingBytes
    );
  }

  /**
   * The document, moved to a new generation when the stored value changed
   * outside the session. Without a row yet, `create` stores one seeded from
   * the stored value; otherwise the seed is returned without storing it (a
   * read creates nothing). Runs inside a transaction holding the row lock.
   */
  private async ensureDocument(
    tx: Tx,
    key: CoEditDocKey,
    collectionId: string,
    onBump: (generation: number) => void,
    create: boolean,
  ): Promise<DocView> {
    const db = tx as unknown as Database;
    // Lock first, then read the stored value: a checkpoint holds this lock
    // until it commits, so the value read here is never older than the
    // `projectedHash` read with the row (READ COMMITTED takes a new snapshot
    // per statement). Reading it first made a request that overlapped a
    // checkpoint take the checkpoint's own write for an outside one.
    const [existing] = await db.select().from(coeditDocuments).where(this.docWhere(key)).for('update');
    const stored = await this.storedValue(db, key, false);
    const storedHash = await hashFieldValue(stored.value);
    if (!existing) {
      const state = seedState(stored.value, storedHash);
      if (!create) return { id: null, generation: UNSTORED_GENERATION, state };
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
    // Pending updates of the old generation are dropped; record that, as a
    // reset does (the outside writer's own revision says who wrote).
    const [dropped] = await db
      .select({
        n: count(),
        bytes: sql<string | number | null>`coalesce(sum(octet_length(${coeditUpdates.update})), 0)`,
        contributors: sql<Array<string | null> | null>`array_agg(distinct ${coeditUpdates.userId})`,
      })
      .from(coeditUpdates)
      .where(and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, existing.id)));
    const next = await this.reseed(db, existing, stored.value, storedHash);
    if ((dropped?.n ?? 0) > 0) {
      await db.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'coedit.reseed',
        userId: this.deps.userId,
        collection: key.collection,
        itemId: key.itemId,
        comment: 'The field was replaced outside the co-editing session; co-edited content not yet stored in the item was discarded.',
        payload: {
          field: key.field,
          version: key.version,
          locale: key.locale,
          discarded: Number(dropped!.n),
          // Pending update bytes (after a compaction they are placeholder rows
          // and the discarded content is in the compacted state instead).
          discardedBytes: Number(dropped!.bytes ?? 0),
          discardedStateBytes: existing.state.byteLength,
          contributors: (dropped!.contributors ?? []).filter((id): id is string => !!id).sort(),
          generation: next.generation,
        },
      });
    }
    onBump(next.generation);
    return next;
  }

  /** Re-seed `doc` from `value` as a new generation and drop its pending updates. */
  private async reseed(db: Database, doc: DocRow, value: unknown, valueHash: string): Promise<DocRow> {
    const [next] = await db
      .update(coeditDocuments)
      .set({ generation: doc.generation + 1, state: seedState(value, valueHash), projectedHash: valueHash, updatedAt: new Date(this.now) })
      .where(and(eq(coeditDocuments.siteId, this.deps.siteId), eq(coeditDocuments.id, doc.id)))
      .returning();
    await db.delete(coeditUpdates).where(and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, doc.id)));
    return next!;
  }

  private async withDocument<T>(
    key: CoEditDocKey,
    fn: (tx: Tx, doc: DocView) => Promise<T>,
    action: 'read' | 'update',
    opts: { create: boolean } = { create: action === 'update' },
  ): Promise<T> {
    const { collectionId } = await this.authorize(key, action);
    let bumped: number | null = null;
    const result = await runSiteTransaction(this.deps.db, this.deps.siteId, async (tx) => {
      const doc = await this.ensureDocument(
        tx,
        key,
        collectionId,
        (generation) => {
          bumped = generation;
        },
        opts.create,
      );
      return fn(tx, doc);
    });
    if (bumped !== null) await this.deps.onReset?.(key, bumped);
    return result;
  }

  /** Whether the principal may change the field (the `update` check of {@link authorize}). */
  async canUpdate(key: CoEditDocKey): Promise<boolean> {
    try {
      await this.authorize(key, 'update');
      return true;
    } catch (err) {
      if (err instanceof CoEditError && (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND')) return false;
      throw err;
    }
  }

  // ── Public operations ────────────────────────────────────────────────────

  /**
   * Current state for a joining or reconnecting editor. A reader creates
   * nothing: a field without a document yet is served a seed of the stored
   * value as generation {@link UNSTORED_GENERATION}; someone who may change
   * the field creates the document, as their edits need it.
   *
   * There is no timer behind checkpoints (a checkpoint is an item write that
   * runs as a person, through their permissions and the validation rules,
   * so no system sweep may do it). An idle document whose pending updates
   * are overdue is folded here instead, when someone who may change the field
   * joins it — and on the next update anyway.
   */
  async open(key: CoEditDocKey, clientStateVector?: Uint8Array | null): Promise<CoEditSnapshot> {
    // `false` too when the field is not even readable; `withDocument` then refuses.
    const canEdit = await this.canUpdate(key);
    const checkpointError = canEdit ? await this.checkpointIfOverdue(key) : null;
    return this.withDocument(key, async (tx, doc) => {
      const db = tx as unknown as Database;
      const pending = await this.pending(db, doc);
      const ydoc = materialize(doc.state, pending.map((u) => u.update));
      // Rolls back a row this request would have created.
      assertCoEditable(ydoc);
      const oldest = pending[0]?.createdAt ?? null;
      let diff: Uint8Array | null = null;
      if (clientStateVector) {
        try {
          diff = Y.encodeStateAsUpdate(ydoc, clientStateVector);
        } catch {
          throw new CoEditError('INVALID_UPDATE', 'Malformed state vector.', 400);
        }
      }
      return {
        generation: doc.generation,
        state: Y.encodeStateAsUpdate(ydoc),
        diff,
        stateVector: Y.encodeStateVector(ydoc),
        pending: this.statsOf(pending.length, pending.reduce((n, u) => n + u.update.byteLength, 0), oldest),
        checkpointError,
        canEdit,
      };
    }, 'read', { create: canEdit });
  }

  /** Checkpoint an overdue document (the caller may change it); the failure, if any. */
  private async checkpointIfOverdue(key: CoEditDocKey): Promise<CheckpointFailure | null> {
    const [row] = await this.deps.db
      .select({ id: coeditDocuments.id, generation: coeditDocuments.generation })
      .from(coeditDocuments)
      .where(this.docWhere(key))
      .limit(1);
    if (!row || !(await this.pendingStats(this.deps.db, row)).overdue) return null;
    try {
      await this.checkpoint(key);
      return null;
    } catch (err) {
      const failure = checkpointFailure(err);
      if (!failure) throw err;
      return failure;
    }
  }

  /**
   * Store one update from the principal. Idempotent per `updateId`. Checks:
   * update access to the field, current generation, size, that it decodes,
   * that it only touches the rich-text fragment, the depth/node limits, and
   * the field's rules (only where the update makes things worse).
   *
   * Recovery instead of refusal: when the pending log is at its cap, the
   * update is folded in by a checkpoint; when that checkpoint fails (the
   * item refuses the write) or the update would grow the document past
   * `maxDocBytes`, the document is compacted to its content with the update
   * included ({@link compactNow}). Storage stays bounded, nothing anyone
   * typed is dropped, and no editor needs an admin to keep working.
   */
  async apply(key: CoEditDocKey, input: { generation: number; updateId: string; update: Uint8Array }): Promise<ApplyOutcome> {
    if (input.update.byteLength > COEDIT_LIMITS.maxUpdateBytes) {
      throw new CoEditError('TOO_LARGE', 'Update too large.', 413);
    }
    const outcome = await this.withDocument(key, async (tx, doc) => {
      const db = tx as unknown as Database;
      // Returned, not thrown: throwing would roll back a generation change
      // this same transaction just made.
      if (input.generation !== doc.generation) return { kind: 'stale' as const, generation: doc.generation };
      const documentId = doc.id!;
      const [seen] = await db
        .select({ id: coeditUpdates.id })
        .from(coeditUpdates)
        .where(
          and(
            eq(coeditUpdates.siteId, this.deps.siteId),
            eq(coeditUpdates.documentId, documentId),
            eq(coeditUpdates.updateId, input.updateId),
          ),
        )
        .limit(1);
      if (seen) return { kind: 'stored' as const, duplicate: true, generation: doc.generation, due: false };

      const pending = await this.pending(db, doc);
      const stats = this.statsOf(
        pending.length,
        pending.reduce((n, u) => n + u.update.byteLength, 0),
        pending[0]?.createdAt ?? null,
      );
      // Only what protects the server is enforced per update (shape, depth,
      // nodes, bytes). The field's own rules (allowed marks and blocks,
      // `maxLength`, `required`) belong to the checkpoint: a failing one
      // blocks nobody and loses nothing, and its reason is reported.
      const prepared = prepareIncoming(doc.state, pending.map((u) => u.update), input.update);
      if (prepared.tooLarge) return { kind: 'compact' as const, generation: doc.generation };
      if (this.blocked(stats, input.update.byteLength)) return { kind: 'fold' as const, generation: doc.generation };

      const inserted = await db
        .insert(coeditUpdates)
        .values({
          siteId: this.deps.siteId,
          documentId,
          generation: doc.generation,
          updateId: input.updateId,
          update: input.update,
          userId: this.deps.userId,
        })
        .onConflictDoNothing()
        .returning({ id: coeditUpdates.id });
      const updates = stats.updates + inserted.length;
      const bytes = stats.bytes + (inserted.length ? input.update.byteLength : 0);
      const oldest = pending[0]?.createdAt ?? null;
      const due =
        updates >= COEDIT_LIMITS.checkpointPendingUpdates ||
        bytes >= COEDIT_LIMITS.checkpointPendingBytes ||
        (oldest !== null && oldest.getTime() < this.now - COEDIT_LIMITS.checkpointAfterMs);
      return { kind: 'stored' as const, duplicate: inserted.length === 0, generation: doc.generation, due };
    }, 'update');

    if (outcome.kind === 'stale') {
      throw new CoEditError('GENERATION_CHANGED', 'The field was replaced outside this session.', 409, outcome.generation);
    }
    if (outcome.kind === 'fold' || outcome.kind === 'compact') {
      let checkpointError: CheckpointFailure | undefined;
      if (outcome.kind === 'fold') {
        try {
          const result = await this.checkpoint(key, input);
          return {
            status: 'accepted',
            duplicate: false,
            generation: result.generation,
            checkpointed: true,
            itemBehind: await this.itemBehind(key),
          };
        } catch (err) {
          // `TOO_LARGE` here is a race, not a verdict: another transaction
          // grew the document between deciding to fold and folding. The
          // compaction below decides on content, as for any full document.
          const raced = err instanceof IncomingUpdateError && err.code === 'TOO_LARGE';
          if (!raced) {
            if (err instanceof IncomingUpdateError) throw err;
            if (err instanceof CoEditError && ['GENERATION_CHANGED', 'FORBIDDEN', 'NOT_FOUND'].includes(err.code)) throw err;
            const failure = checkpointFailure(err);
            if (!failure) throw err;
            checkpointError = failure;
          }
        }
      }
      // Every compaction makes every editor reload: bounded per document.
      const gate = (await this.deps.mayRecover?.()) ?? { allowed: true as const };
      if (!gate.allowed) {
        throw new CoEditError(
          'RATE_LIMITED',
          'This document was compacted moments ago; the change is kept and can be sent again shortly.',
          429,
          undefined,
          checkpointError,
          gate.retryAfter,
        );
      }
      const compacted = await this.compactNow(key, input);
      return {
        status: 'accepted',
        duplicate: false,
        generation: compacted.generation,
        checkpointed: false,
        itemBehind: true,
        ...(checkpointError ? { checkpointError: { ...checkpointError, contributors: compacted.contributors } } : {}),
      };
    }
    let checkpointed = false;
    let checkpointError: CheckpointFailure | undefined;
    let generation = outcome.generation;
    if (outcome.due) {
      try {
        const result = await this.checkpoint(key);
        checkpointed = result.status === 'checkpointed';
        // A compacting checkpoint moved the document (with this update in it)
        // to a new generation: say so, or the client keeps sending to the old one.
        if (checkpointed) generation = result.generation;
      } catch (err) {
        // The update is stored. The failure is reported; the pending cap
        // bounds the log, and recovery compaction keeps the document usable.
        const failure = checkpointFailure(err);
        if (!failure) throw err;
        checkpointError = failure;
      }
    }
    return {
      status: 'accepted',
      duplicate: outcome.duplicate,
      generation,
      checkpointed,
      itemBehind: await this.itemBehind(key),
      ...(checkpointError ? { checkpointError } : {}),
    };
  }

  /**
   * Compact the co-editing state to its content: checkpoint state, pending
   * updates and `include` (an update being applied) are folded into a fresh
   * seed of their projection, as a new generation. The item is not written
   * — this works while checkpoints to the item fail — so the pending rows are
   * replaced by one empty row per contributor: the next checkpoint still
   * writes the content and names everyone who wrote it. Editors are told
   * (`onReset`) and reload; their unsaved text is kept on screen.
   *
   * `TOO_LARGE` when even the content alone is over `maxDocBytes` and the
   * update grows it: an update that does not (a delete) is still accepted.
   */
  async compactNow(
    key: CoEditDocKey,
    include?: { generation: number; updateId: string; update: Uint8Array },
  ): Promise<{ generation: number; contributors: string[] }> {
    let next: number | null = null;
    const result = await this.withDocument(key, async (tx, doc) => {
      const db = tx as unknown as Database;
      if (include && include.generation !== doc.generation) {
        throw new CoEditError('GENERATION_CHANGED', 'The field was replaced outside this session.', 409, doc.generation);
      }
      const pending = await this.pending(db, doc);
      let value: RichTextDocument;
      if (include) {
        const prepared = incoming(() => prepareIncoming(doc.state, pending.map((u) => u.update), include.update));
        value = prepared.after;
      } else {
        const projected = projectOrNull(materializeChecked(doc.state, pending.map((u) => u.update)));
        if (!projected) throw new CoEditError('VALIDATION', 'The document cannot be converted to rich text.', 422);
        value = projected;
      }
      const fresh = seedState(value, await hashFieldValue(value));
      if (fresh.byteLength > COEDIT_LIMITS.maxDocBytes) {
        // Over the limit by content alone. Refuse only an update that grows
        // the content: when the stored value is already that large (written
        // through REST), deleting from it must stay possible. Compared as
        // fresh seeds, i.e. content without history.
        let before: Uint8Array | null = null;
        if (include) {
          const previous = projectOrNull(materializeChecked(doc.state, pending.map((u) => u.update)));
          if (previous) before = seedState(previous, await hashFieldValue(previous));
        }
        if (!before || fresh.byteLength > before.byteLength) {
          throw new IncomingUpdateError('TOO_LARGE', 'The document would exceed its size limit.', 413);
        }
      }
      const contributors = [
        ...new Set([...pending.map((u) => u.userId), ...(include ? [this.deps.userId] : [])].filter((id): id is string => !!id)),
      ];
      const generation = doc.generation + 1;
      await db
        .update(coeditDocuments)
        .set({ generation, state: fresh, updatedAt: new Date(this.now) })
        .where(and(eq(coeditDocuments.siteId, this.deps.siteId), eq(coeditDocuments.id, doc.id!)));
      await db.delete(coeditUpdates).where(and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, doc.id!)));
      // Only when there was something not yet in the item.
      if (pending.length > 0 || include) {
        const authors = contributors.length > 0 ? contributors : [null];
        await db.insert(coeditUpdates).values(
          authors.map((userId, i) => ({
            siteId: this.deps.siteId,
            documentId: doc.id!,
            generation,
            updateId: `compacted-${generation}-${i}`,
            update: EMPTY_UPDATE,
            userId,
          })),
        );
      }
      next = generation;
      return { generation, contributors };
    }, 'update');
    if (next !== null) await this.deps.onReset?.(key, next);
    return result;
  }

  /**
   * Fold pending updates into the stored value: one item write with one
   * revision listing every contributor, the new document state and the
   * removal of the folded updates — all or nothing.
   */
  async checkpoint(
    key: CoEditDocKey,
    include?: { generation: number; updateId: string; update: Uint8Array },
  ): Promise<CheckpointOutcome> {
    const before = await this.peekGeneration(key);
    let compacted: number | null = null;
    let compactByRatio = false;
    const outcome = await this.withDocument(key, async (tx, doc): Promise<CheckpointOutcome> => {
      const db = tx as unknown as Database;
      if (include) {
        if (include.generation !== doc.generation) {
          throw new CoEditError('GENERATION_CHANGED', 'The field was replaced outside this session.', 409, doc.generation);
        }
        // The same checks as `apply` (the document may have changed since);
        // a refusal goes back to the update's author as such.
        const prior = await this.pending(db, doc);
        const prepared = incoming(() => prepareIncoming(doc.state, prior.map((u) => u.update), include.update));
        if (prepared.tooLarge) throw new IncomingUpdateError('TOO_LARGE', 'The document would exceed its size limit.', 413);
        // Stored in this transaction: a failed checkpoint rolls it back too.
        await db
          .insert(coeditUpdates)
          .values({
            siteId: this.deps.siteId,
            documentId: doc.id!,
            generation: doc.generation,
            updateId: include.updateId,
            update: include.update,
            userId: this.deps.userId,
          })
          .onConflictDoNothing();
      } else if (before !== null && doc.generation !== before) {
        return { status: 'generation-changed', generation: doc.generation };
      }
      const pending = await this.pending(db, doc);
      if (pending.length === 0) return { status: 'idle', generation: doc.generation };

      const ydoc = materializeChecked(doc.state, pending.map((u) => u.update));
      let value: RichTextDocument;
      try {
        value = yDocToRichText(ydoc);
      } catch {
        throw new CoEditError('VALIDATION', 'The document cannot be converted to rich text.', 422);
      }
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
        if (err instanceof ItemServiceError) {
          // A permission validation rule, a pin, a hook: the item refused the write.
          throw new CoEditError('CHECKPOINT_REFUSED', err.message, 409);
        }
        throw err;
      }

      // Hash what was actually stored (the write path sanitises), so the next
      // load does not mistake our own write for an outside one.
      const restored = await this.storedValue(db, key, false);
      const restoredHash = await hashFieldValue(restored.value);
      const state = Y.encodeStateAsUpdate(ydoc);
      // Compaction: history that never merges (tombstones of many clients)
      // can make the state far larger than its content. Everything is in the
      // item now, so start a new generation from a fresh seed of it; editors
      // reload, and nobody's unsaved text is lost (it is kept as stale).
      const fresh = seedState(restored.value, restoredHash);
      // Near the size limit: always, when it frees real room (else the
      // document would soon refuse growing edits). Otherwise by ratio, at
      // most once per `compactEverySeconds`, decided after the commit (the
      // gate is a cache round trip; the row lock is not held for it).
      const compact =
        state.byteLength > COEDIT_LIMITS.maxDocBytes * COEDIT_LIMITS.compactNearLimitFraction &&
        state.byteLength > fresh.byteLength * 1.25;
      compactByRatio =
        !compact &&
        state.byteLength > COEDIT_LIMITS.compactAboveBytes &&
        state.byteLength > fresh.byteLength * COEDIT_LIMITS.compactRatio;
      let generation = doc.generation;
      if (compact) {
        generation = doc.generation + 1;
        compacted = generation;
      }
      await db
        .update(coeditDocuments)
        .set({
          ...(compact ? { generation, state: fresh } : { state }),
          projectedHash: restoredHash,
          updatedAt: new Date(this.now),
        })
        .where(and(eq(coeditDocuments.siteId, this.deps.siteId), eq(coeditDocuments.id, doc.id!)));
      await db.delete(coeditUpdates).where(
        compact
          ? and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, doc.id!))
          : and(eq(coeditUpdates.siteId, this.deps.siteId), inArray(coeditUpdates.id, pending.map((u) => u.id))),
      );
      return { status: 'checkpointed', generation, contributors, itemVersion };
    }, 'update');
    if (compacted !== null) await this.deps.onReset?.(key, compacted);
    if (compactByRatio && outcome.status === 'checkpointed' && ((await this.deps.mayCompact?.()) ?? true)) {
      const { generation } = await this.compactNow(key);
      return { ...outcome, generation };
    }
    return outcome;
  }

  /**
   * The way out for a document that can no longer checkpoint: drop its
   * pending updates and re-seed it from the stored value (the last
   * checkpoint, or an outside write since) as a new generation. Connected
   * editors are told (`onReset`) and keep their unsaved text as stale, for an
   * explicit decision. Needs update access to the field, and either admin
   * rights, or a stuck document (over a cap or overdue) whose pending work is
   * all the caller's own: nobody discards someone else's acknowledged edits
   * without an admin. Every reset is recorded in the activity log (who, what
   * field, how many updates, whose).
   */
  async reset(key: CoEditDocKey): Promise<ResetOutcome> {
    const admin = await this.isAdmin();
    let bumped: number | null = null;
    const result = await this.withDocument(key, async (tx, doc): Promise<ResetOutcome> => {
      const db = tx as unknown as Database;
      if (doc.id === null) return { status: 'idle', generation: doc.generation };
      const stats = await this.pendingStats(db, doc);
      const stuck = stats.overdue || stats.updates >= COEDIT_LIMITS.maxPendingUpdates || stats.bytes >= COEDIT_LIMITS.maxPendingBytes;
      const authors = [
        ...new Set(
          (
            await db
              .selectDistinct({ userId: coeditUpdates.userId })
              .from(coeditUpdates)
              .where(and(eq(coeditUpdates.siteId, this.deps.siteId), eq(coeditUpdates.documentId, doc.id)))
          ).map((r) => r.userId ?? 'deleted-user'),
        ),
      ].sort();
      const ownOnly = authors.every((id) => id === this.deps.userId);
      if (!admin && !(stuck && ownOnly)) {
        throw new CoEditError(
          'RESET_NOT_ALLOWED',
          stuck
            ? 'Unsaved edits of other people can only be discarded by an admin.'
            : 'Only a document that can no longer be saved may be reset.',
          409,
        );
      }
      const [row] = await db.select().from(coeditDocuments).where(this.docWhere(key)).for('update');
      const stored = await this.storedValue(db, key, false);
      const next = await this.reseed(db, row!, stored.value, await hashFieldValue(stored.value));
      bumped = next.generation;
      await db.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'coedit.reset',
        userId: this.deps.userId,
        collection: key.collection,
        itemId: key.itemId,
        payload: {
          field: key.field,
          version: key.version,
          locale: key.locale,
          discarded: stats.updates,
          authors,
          generation: next.generation,
          admin,
        },
      });
      return { status: 'reset', generation: next.generation, discarded: stats.updates };
    }, 'update', { create: false });
    if (bumped !== null) await this.deps.onReset?.(key, bumped);
    return result;
  }

  /**
   * Record a refused write (`coedit.denied`, #916): a collaborator tried to
   * change, checkpoint or reset a field they may not update. The content of
   * the refused update is not recorded. Best-effort: a failing audit write
   * never turns the `403` into something else.
   */
  async recordDenied(key: CoEditDocKey, operation: 'update' | 'checkpoint' | 'reset', meta: { ip?: string | null; userAgent?: string | null } = {}): Promise<void> {
    try {
      await this.deps.db.insert(activity).values({
        siteId: this.deps.siteId,
        action: 'coedit.denied',
        userId: this.deps.userId,
        collection: key.collection,
        itemId: key.itemId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
        comment: 'A co-editing write to a field the user may not update was refused.',
        payload: { field: key.field, version: key.version, locale: key.locale, operation },
      });
    } catch (err) {
      console.warn('[coedit] could not record a refused write', err);
    }
  }

  private async isAdmin(): Promise<boolean> {
    const permissions = this.deps.permissions as Partial<Pick<PermissionService, 'bundle'>>;
    if (typeof permissions.bundle !== 'function') return false;
    return (await permissions.bundle()).admin === true;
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
