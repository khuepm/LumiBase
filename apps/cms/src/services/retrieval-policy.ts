/**
 * Data-egress policy for governed retrieval (ADR-016 decision 6, B179).
 *
 * Two capabilities, checked separately, per site and per data class:
 *
 *  - `index`: content of that class may enter a derived index the deployment
 *    operates (the retrieval chunk index).
 *  - `transfer` to a destination: content of that class may leave to that
 *    destination — a model vendor (embedding, reranking, generation) or an
 *    externally hosted index.
 *
 * Grants are stored per site under the `aiRetrieval` settings key and matched
 * by `hasRetrievalGrant` (`@lumibase/contracts/platform`, R01). A payload with
 * several data classes needs a grant for every one of them.
 *
 * Default when the site stored no policy: `index` for `none` and `internal`
 * content and **no transfer at all**. PII, PHI, credentials and encrypted
 * fields are therefore never indexed, embedded or reranked until an admin
 * grants it, and no content reaches an external provider by default. A stored
 * policy replaces the default entirely; a malformed one denies everything.
 */

import { hasRetrievalGrant, type RetrievalDataClass, type RetrievalGrant } from '@lumibase/contracts/platform';
import { settings, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

export const RETRIEVAL_SETTINGS_KEY = 'aiRetrieval';

/**
 * Class of a retrieval query's text. A query is free text a person typed, so
 * it is treated as internal content: embedding it with an external provider
 * needs an `internal` transfer grant to that provider.
 */
export const QUERY_DATA_CLASS: RetrievalDataClass = 'internal';

export interface RetrievalPolicy {
  siteId: string;
  grants: readonly RetrievalGrant[];
  /**
   * Destination id of the chunk index when it is hosted outside the
   * deployment (`RETRIEVAL_INDEX_DESTINATION`); `null` when the deployment
   * operates it. An external index needs a transfer grant as well.
   */
  indexDestination: string | null;
  /** Weight of the semantic side in hybrid search, 0–1. */
  semanticRatio: number;
}

const DATA_CLASSES = ['none', 'internal', 'pii', 'phi', 'credential', 'encrypted'] as const;

const grantSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('index'), dataClass: z.enum(DATA_CLASSES) }),
  z.object({ action: z.literal('transfer'), dataClass: z.enum(DATA_CLASSES), destinationId: z.string().min(1) }),
]);

export const retrievalSettingsSchema = z.object({
  grants: z.array(grantSchema).max(200),
  semanticRatio: z.number().min(0).max(1).optional(),
});

export const DEFAULT_SEMANTIC_RATIO = 0.5;

export function defaultRetrievalGrants(siteId: string): RetrievalGrant[] {
  return [
    { siteId, dataClass: 'none', action: 'index' },
    { siteId, dataClass: 'internal', action: 'index' },
  ];
}

/** Parse a stored `aiRetrieval` value. Grants are bound to `siteId` here, never taken from the value. */
export function parseRetrievalSettings(
  siteId: string,
  value: unknown,
  indexDestination: string | null,
): RetrievalPolicy {
  const parsed = retrievalSettingsSchema.safeParse(value);
  if (!parsed.success) {
    return { siteId, grants: [], indexDestination, semanticRatio: DEFAULT_SEMANTIC_RATIO };
  }
  return {
    siteId,
    grants: parsed.data.grants.map((g) => ({ ...g, siteId })),
    indexDestination,
    semanticRatio: parsed.data.semanticRatio ?? DEFAULT_SEMANTIC_RATIO,
  };
}

export function indexDestinationFromEnv(env: Record<string, unknown> | undefined): string | null {
  const value = env?.RETRIEVAL_INDEX_DESTINATION;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function readRetrievalPolicy(
  db: Database,
  siteId: string,
  env?: Record<string, unknown>,
): Promise<RetrievalPolicy> {
  const indexDestination = indexDestinationFromEnv(env);
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, RETRIEVAL_SETTINGS_KEY)))
    .limit(1);
  if (!row) {
    return { siteId, grants: defaultRetrievalGrants(siteId), indexDestination, semanticRatio: DEFAULT_SEMANTIC_RATIO };
  }
  return parseRetrievalSettings(siteId, row.value, indexDestination);
}

/** Field metadata the policy reads. */
export interface ClassifiedField {
  classification: string;
  encrypted: boolean;
}

/** Every data class a field's content carries. An unknown classification is `unclassified` (denied). */
export function fieldDataClasses(field: ClassifiedField): RetrievalDataClass[] {
  const known = ['none', 'internal', 'pii', 'phi'] as const;
  const base: RetrievalDataClass = (known as readonly string[]).includes(field.classification)
    ? (field.classification as RetrievalDataClass)
    : 'unclassified';
  return field.encrypted ? [base, 'encrypted'] : [base];
}

/** May content with these classes enter the chunk index? */
export function mayIndex(policy: RetrievalPolicy, classes: readonly RetrievalDataClass[]): boolean {
  if (classes.length === 0) return false;
  return classes.every((dataClass) => {
    if (!hasRetrievalGrant(policy.grants, { siteId: policy.siteId, dataClass, action: 'index' })) return false;
    return policy.indexDestination === null || hasRetrievalGrant(policy.grants, {
      siteId: policy.siteId, dataClass, action: 'transfer', destinationId: policy.indexDestination,
    });
  });
}

/** May content with these classes be sent to `destinationId`? */
export function mayTransfer(
  policy: RetrievalPolicy,
  classes: readonly RetrievalDataClass[],
  destinationId: string,
): boolean {
  if (classes.length === 0) return false;
  return classes.every((dataClass) => hasRetrievalGrant(policy.grants, {
    siteId: policy.siteId, dataClass, action: 'transfer', destinationId,
  }));
}
