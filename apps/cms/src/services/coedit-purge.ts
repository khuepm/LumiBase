/**
 * Removal of co-editing data of a field that may no longer be co-edited
 * (#854 CE4, #916).
 *
 * A co-edited field is one Yjs document, stored in clear with its history in
 * `lumibase_coedit_documents` / `lumibase_coedit_updates`. That is only
 * acceptable while the field itself is stored in clear and readable without
 * masking. Once a field is encrypted or given a sensitivity class
 * (`classification` other than `none`), its co-editing rows are a plaintext
 * copy of a protected value — including text that was deleted before the
 * change — and must go, at once and for every item of the collection.
 *
 * Three callers, so no path leaves the copy behind:
 *  - `SchemaService.updateField`, in the request that protects the field;
 *  - `CoEditService`, when a request names a protected field (covers a field
 *    protected by a path that does not go through `updateField`);
 *  - the hourly retention sweep (`coedit-retention.ts`), for everything else.
 *
 * Pending updates removed here were never stored in the item. They cannot be:
 * a checkpoint is an item write that runs as a person, and no person is
 * editing a field in the request that reclassifies it. What was dropped is
 * recorded in the activity log (`coedit.purged`: how many documents and
 * updates, whose) — never its content.
 */
import { activity, coeditDocuments, coeditUpdates, type Database } from '@lumibase/database';
import { and, count, eq, sql } from 'drizzle-orm';

/** Field classifications under which a field is not co-edited. */
export function isProtectedField(field: { encrypted?: boolean | null; classification?: string | null }): boolean {
  return field.encrypted === true || (field.classification ?? 'none') !== 'none';
}

export interface CoEditPurgeTarget {
  readonly siteId: string;
  readonly collectionId: string;
  /** Collection name, for the activity record. */
  readonly collection: string | null;
  readonly field: string;
  /** Who protected the field, when a person did; `null` for the sweep. */
  readonly userId: string | null;
}

export interface CoEditPurgeOutcome {
  readonly documents: number;
  readonly discardedUpdates: number;
}

/**
 * Delete every co-editing document of `field` (all items, content versions
 * and locales) with its pending updates. `db` should be the caller's
 * site-scoped connection or transaction. Idempotent.
 */
export async function purgeCoEditDocumentsOfField(db: Database, target: CoEditPurgeTarget): Promise<CoEditPurgeOutcome> {
  const scope = and(
    eq(coeditDocuments.siteId, target.siteId),
    eq(coeditDocuments.collectionId, target.collectionId),
    eq(coeditDocuments.field, target.field),
  );
  const [pending] = await db
    .select({
      n: count(),
      contributors: sql<Array<string | null> | null>`array_agg(distinct ${coeditUpdates.userId})`,
    })
    .from(coeditUpdates)
    .innerJoin(coeditDocuments, eq(coeditDocuments.id, coeditUpdates.documentId))
    .where(and(eq(coeditUpdates.siteId, target.siteId), scope));
  // `lumibase_coedit_updates.document_id` cascades.
  const removed = await db.delete(coeditDocuments).where(scope).returning({ id: coeditDocuments.id });
  const outcome = { documents: removed.length, discardedUpdates: Number(pending?.n ?? 0) };
  if (outcome.documents > 0) {
    await db.insert(activity).values({
      siteId: target.siteId,
      action: 'coedit.purged',
      userId: target.userId,
      collection: target.collection,
      comment:
        'The field is encrypted or has a sensitivity class: its co-editing documents, which hold the value and its editing history in clear, were removed.',
      payload: {
        field: target.field,
        reason: 'field-protected',
        documents: outcome.documents,
        discarded: outcome.discardedUpdates,
        contributors: (pending?.contributors ?? []).filter((id): id is string => !!id).sort(),
      },
    });
  }
  return outcome;
}
