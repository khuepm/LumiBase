/**
 * Content_Promote — one-way, conflict-aware (#853 task 7, design §8, §10,
 * Req 8 + 10). The v1 stopping point: an item whose origin moved away from the
 * base is NEVER overwritten; it is reported as a conflict and left alone.
 *
 * Per item (classify.ts): base snapshot (lineage), environment now, origin
 * now — all in the origin's id space (file ids mapped back via lineage) and
 * with encrypted fields compared by hash.
 *
 * Writes go through the CALLER's origin ItemService (`itemServiceForRequest`):
 * permissions, validation, editorial gate, pinned fields, hooks and revisions
 * behave exactly as for a normal edit (Req 8.7). Every update carries the
 * origin version the plan was computed against (`If-Match`, Req 6.5), so an
 * origin edit that lands between plan and write turns the item into a
 * `conflict` instead of being overwritten.
 *
 * Atomic per item, resumable per run (design §10.2): ItemService takes no
 * transaction across items, so a run that dies half-way leaves the applied
 * items applied — their lineage base already moved, so the next run classifies
 * them `unchanged` and writes nothing twice.
 *
 * What is promoted: `data`. Status, publish window and sort stay the origin's
 * (an item CREATED in the origin takes the environment's status through the
 * editorial gate). Files referenced by a promoted item that exist only in the
 * environment are registered in the origin as metadata rows on the same
 * storage object, so the reference resolves there (Req 3.3).
 */

import { and, asc, desc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import {
  collections,
  environmentLineage,
  environmentMergeRuns,
  environments,
  fields,
  files,
  items,
  relations,
  revisions,
  type Database,
} from '@lumibase/database';
import type { CacheProvider, KeyProvider } from '@lumibase/runtime';
import { nanoid } from 'nanoid';
import { AuditLogger } from '../../modules/audit/logger';
import { itemServiceForSystem } from '../item-service-factory';
import { ItemServiceError, type ItemService } from '../item-service';
import { baseOf, type ItemData } from './base';
import { classify, type PromoteAction } from './classify';
import { EnvironmentError } from './errors';
import type { EnvironmentRow } from './environment-service';
import { collectFileIds, fileFieldsOf, rewriteFileIds, type FileFieldKind } from './file-refs';
import { lineageMap } from './fork';
import { acquireMergeLock, releaseMergeLock, withDryRunSlot, type MergeLock } from './lock';
import { driveApply, startApply, type StartedApply } from './apply-job';
import type { AuthenticatedPrincipalRef } from '../effective-capability-service';
import { DEFAULT_ENVIRONMENT_LIMITS, type EnvironmentLimits } from './limits';
import { buildSchemaPlan } from './schema-promote';
import { isTranslatableField } from '../translatable';

/** Items looked at per run; more → `truncated`, run again. */
export const MAX_ITEMS_PER_RUN = 2_000;

export type ContentOutcome = 'promoted' | 'created' | 'deleted' | 'conflict' | 'skipped' | 'failed' | 'unchanged';

export interface ContentPlanItem {
  collection: string;
  itemId: string;
  action: PromoteAction | 'blocked';
  reason?: string;
  /** Top-level fields that differ between environment and origin (names only). */
  changedFields?: string[];
}

export interface ContentPlan {
  items: ContentPlanItem[];
  counts: Record<string, number>;
  truncated: boolean;
}

export interface ContentOutcomeRow {
  collection: string;
  itemId: string;
  action: string;
  outcome: ContentOutcome;
  reason?: string;
  revisionId?: string | null;
  /**
   * The item version this run's own write left (returned by the write). Undo
   * data must be pinned to it, never to a version read later: by then someone
   * else may have written the item (#853 hardening).
   */
  versionAfter?: number;
}

export interface ContentPromoteOptions {
  dryRun: boolean;
  /** Only these items; omitted = every item changed in the environment. */
  items?: Array<{ collection: string; itemId: string }>;
}

export interface ContentPromoteDeps {
  /** Origin-scoped request connection. */
  db: Database;
  /** Reads the child site and writes lineage. */
  systemDb: Database;
  /** The CALLER's ItemService for the origin (RBAC enforced). Built per run with the run's provenance. */
  originItems: (provenance: { environmentId: string; mergeRunId: string | null }) => ItemService;
  keyProvider?: KeyProvider;
  encryptionKey?: string;
  userId: string;
  /** Platform limits (dry-run concurrency, undo retention). Defaults when omitted. */
  limits?: EnvironmentLimits;
  /** Shared counter store for the per-site dry-run bound (`c.get('runtime').cache`). */
  cache?: CacheProvider;
  /**
   * Who applies (persisted on the run so the tick can re-resolve it). Without
   * it the apply always finishes inside the request (apply-job.ts).
   */
  principal?: AuthenticatedPrincipalRef;
  /** Writes above which the apply becomes a background job (default {@link SYNC_APPLY_MAX_WRITES}). */
  syncApplyMaxWrites?: number;
}

export interface Candidate {
  collection: string;
  id: string;
  envDeleted: boolean;
  envStatus: string;
  /** The environment row's version: what an apply step pins (apply-job.ts). */
  envVersion: number;
  /** Environment plaintext mapped to origin file ids. */
  data: ItemData;
  envHash: string;
  envSnapshot: ItemData;
  origin: { version: number; hash: string; data: ItemData; pinnedFields: string[] } | null;
  lineage: { id: string; baseHash: string | null; baseSnapshot: ItemData | null; external: boolean } | null;
  /** Environment-only files the data references (need a row in the origin). */
  newFiles: string[];
  m2oRefs: string[];
  encrypted: Set<string>;
  /** Per-locale fields of the collection. */
  localized: string[];
}

export interface Prepared {
  candidates: Candidate[];
  plan: ContentPlan;
  /** env file id → origin file id. */
  fileMap: Map<string, string>;
  truncated: boolean;
}

export function systemSvc(deps: ContentPromoteDeps, siteId: string): ItemService {
  return itemServiceForSystem(
    { db: deps.systemDb, siteId, keyProvider: deps.keyProvider, encryptionKey: deps.encryptionKey, suppressExtensionHooks: true },
    'environment-fork',
  );
}

function changedFields(a: ItemData, b: ItemData): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)).sort();
}

export async function prepare(deps: ContentPromoteDeps, env: EnvironmentRow, opts: ContentPromoteOptions): Promise<Prepared> {
  const db = deps.systemDb;
  const child = env.environmentSiteId;
  const origin = env.siteId;
  const schemaPlan = await buildSchemaPlan(deps, env);
  const pending = new Set(schemaPlan.pendingCollections);

  const [envColls, originColls] = await Promise.all([
    db.select().from(collections).where(eq(collections.siteId, child)),
    db.select().from(collections).where(eq(collections.siteId, origin)),
  ]);
  const envCollById = new Map(envColls.map((c) => [c.id, c]));
  const originCollByName = new Map(originColls.map((c) => [c.name, c]));

  // Candidates: env items written after the fork, or deleted, or explicitly named.
  const selected = opts.items && opts.items.length > 0 ? opts.items : null;
  const since = env.forkedAt ?? new Date(0);
  const rows = await db
    .select()
    .from(items)
    .where(
      and(
        eq(items.siteId, child),
        selected
          ? inArray(items.id, [...new Set(selected.map((s) => s.itemId))])
          : or(gt(items.updatedAt, since), isNotNull(items.deletedAt)),
      ),
    )
    .orderBy(asc(items.id))
    .limit(MAX_ITEMS_PER_RUN + 1);
  const truncated = rows.length > MAX_ITEMS_PER_RUN;
  const scoped = rows
    .slice(0, MAX_ITEMS_PER_RUN)
    .filter((r) => !selected || selected.some((s) => s.itemId === r.id && s.collection === envCollById.get(r.collectionId)?.name));

  const { candidates: built, fileMap } = await buildCandidates(deps, env, scoped, envCollById, originCollByName);
  const candidates: Candidate[] = [];
  const planItems: ContentPlanItem[] = [];
  for (const c of built) {
    const originState = c.origin;
    const lineage = c.lineage;
    const cls = classify({ lineage, origin: originState ? { hash: originState.hash } : null, env: { hash: c.envHash, deleted: c.envDeleted } });
    let item: ContentPlanItem = { collection: c.collection, itemId: c.id, action: cls.action, reason: cls.reason };
    if ((cls.action === 'promote' || cls.action === 'create' || cls.action === 'delete') && (pending.has(c.collection) || !originCollByName.has(c.collection))) {
      item = { ...item, action: 'blocked', reason: 'SCHEMA_NOT_PROMOTED' };
    }
    if (item.action === 'promote' || item.action === 'conflict') item.changedFields = changedFields(originState?.data ?? {}, c.data);
    candidates.push(c);
    planItems.push(item);
  }

  // Dependencies: an m2o reference must resolve in the origin, or be created in this run.
  const creating = new Set(planItems.filter((p) => p.action === 'create').map((p) => p.itemId));
  const refIds = [...new Set(candidates.flatMap((c) => c.m2oRefs))];
  const originHas = new Set(
    refIds.length ? (await db.select({ id: items.id }).from(items).where(and(eq(items.siteId, origin), inArray(items.id, refIds), sql`${items.deletedAt} is null`))).map((r) => r.id) : [],
  );
  for (let i = 0; i < planItems.length; i += 1) {
    const p = planItems[i]!;
    if (p.action !== 'promote' && p.action !== 'create') continue;
    const missing = candidates[i]!.m2oRefs.filter((r) => !originHas.has(r) && !creating.has(r));
    if (missing.length > 0) planItems[i] = { ...p, action: 'blocked', reason: 'DEPENDENCY_NOT_PROMOTED' };
  }
  // A blocked create can no longer satisfy others: iterate to a fixpoint.
  for (let changed = true; changed; ) {
    changed = false;
    const stillCreating = new Set(planItems.filter((p) => p.action === 'create').map((p) => p.itemId));
    for (let i = 0; i < planItems.length; i += 1) {
      const p = planItems[i]!;
      if (p.action !== 'promote' && p.action !== 'create') continue;
      if (candidates[i]!.m2oRefs.some((r) => !originHas.has(r) && !stillCreating.has(r))) {
        planItems[i] = { ...p, action: 'blocked', reason: 'DEPENDENCY_NOT_PROMOTED' };
        changed = true;
      }
    }
  }

  const counts: Record<string, number> = {};
  for (const p of planItems) counts[p.action] = (counts[p.action] ?? 0) + 1;
  return { candidates, plan: { items: planItems, counts, truncated }, fileMap, truncated };
}

type CollectionRow = typeof collections.$inferSelect;
type ItemRowDb = typeof items.$inferSelect;

/**
 * Candidates (environment now, origin now, base) for environment rows, all in
 * the origin's id space. Shared by the planner and the apply job, which loads
 * each chunk fresh (apply-job.ts).
 */
export async function buildCandidates(
  deps: ContentPromoteDeps,
  env: EnvironmentRow,
  scoped: ItemRowDb[],
  envCollById: Map<string, CollectionRow>,
  originCollByName: Map<string, CollectionRow>,
): Promise<{ candidates: Candidate[]; fileMap: Map<string, string> }> {
  const db = deps.systemDb;
  const child = env.environmentSiteId;
  const origin = env.siteId;
  const ids = scoped.map((r) => r.id);
  const lineageRows = ids.length
    ? await db
        .select()
        .from(environmentLineage)
        .where(and(eq(environmentLineage.siteId, child), eq(environmentLineage.environmentId, env.id), eq(environmentLineage.kind, 'item'), inArray(environmentLineage.envRowId, ids)))
    : [];
  const lineageById = new Map(lineageRows.map((l) => [l.envRowId, l]));
  const originRows = ids.length ? await db.select().from(items).where(and(eq(items.siteId, origin), inArray(items.id, ids))) : [];
  const originById = new Map(originRows.map((r) => [r.id, r]));

  // env file id → origin file id, from file lineage.
  const originToEnvFile = await lineageMap(db, env.id, child, 'file');
  const fileMap = new Map([...originToEnvFile].map(([o, e]) => [e, o]));

  const envSvc = systemSvc(deps, child);
  const originSvc = systemSvc(deps, origin);
  const fieldCache = new Map<string, { fileFields: Map<string, FileFieldKind>; m2o: string[]; encrypted: Set<string>; localized: string[] }>();
  const shapeOf = async (collectionId: string, name: string) => {
    const hit = fieldCache.get(collectionId);
    if (hit) return hit;
    const fieldRows = await db.select({ name: fields.name, interface: fields.interface, translatable: fields.translatable }).from(fields).where(and(eq(fields.siteId, child), eq(fields.collectionId, collectionId)));
    const rels = await db.select({ manyField: relations.manyField }).from(relations).where(and(eq(relations.siteId, child), eq(relations.manyCollection, name), eq(relations.type, 'm2o')));
    const shape = {
      fileFields: fileFieldsOf(fieldRows),
      m2o: rels.map((r) => r.manyField),
      encrypted: await envSvc.encryptedFieldNames(name),
      // Per-language maps (translatable fields), merged per language (#853 §9).
      localized: fieldRows.filter((f) => isTranslatableField(f)).map((f) => f.name),
    };
    fieldCache.set(collectionId, shape);
    return shape;
  };

  const candidates: Candidate[] = [];
  for (const row of scoped) {
    const coll = envCollById.get(row.collectionId);
    if (!coll) continue;
    const shape = await shapeOf(row.collectionId, coll.name);
    const plain = await envSvc.decryptStoredData(coll.name, row.id, row.data as ItemData, row.dekWrapped ?? null);
    const data = rewriteFileIds(plain, shape.fileFields, fileMap);
    const env_ = await baseOf(data, shape.encrypted);
    const o = originById.get(row.id);
    const originAlive = o && !o.deletedAt && originCollByName.get(coll.name)?.id === o.collectionId ? o : null;
    let originState: Candidate['origin'] = null;
    if (originAlive) {
      const oPlain = await originSvc.decryptStoredData(coll.name, o!.id, o!.data as ItemData, o!.dekWrapped ?? null);
      originState = {
        version: originAlive.version,
        hash: (await baseOf(oPlain, shape.encrypted)).hash,
        data: oPlain,
        pinnedFields: Array.isArray(originAlive.pinnedFields) ? (originAlive.pinnedFields as string[]) : [],
      };
    } else if (o && !o.deletedAt) {
      // Same id taken by another collection of the origin.
      originState = { version: o.version, hash: 'other-collection', data: {}, pinnedFields: [] };
    }
    const lin = lineageById.get(row.id);
    const lineage = lin
      ? { id: lin.id, baseHash: lin.baseHash, baseSnapshot: (lin.baseSnapshot as ItemData | null) ?? null, external: lin.external }
      : null;
    const c: Candidate = {
      collection: coll.name,
      id: row.id,
      envDeleted: !!row.deletedAt,
      envStatus: row.status,
      envVersion: row.version,
      data,
      envHash: env_.hash,
      envSnapshot: env_.snapshot,
      origin: originState,
      lineage,
      newFiles: collectFileIds(data, shape.fileFields).filter((f) => !fileMap.has(f) && ![...fileMap.values()].includes(f)),
      m2oRefs: shape.m2o.map((f) => data[f]).filter((v): v is string => typeof v === 'string' && v.length > 0),
      encrypted: shape.encrypted,
      localized: shape.localized,
    };
    candidates.push(c);
  }
  return { candidates, fileMap };
}

/** Fresh candidates for named items (one apply chunk), keyed `collection/itemId`. */
export async function candidatesFor(
  deps: ContentPromoteDeps,
  env: EnvironmentRow,
  wanted: Array<{ collection: string; itemId: string }>,
): Promise<Map<string, Candidate>> {
  const db = deps.systemDb;
  const [envColls, originColls] = await Promise.all([
    db.select().from(collections).where(eq(collections.siteId, env.environmentSiteId)),
    db.select().from(collections).where(eq(collections.siteId, env.siteId)),
  ]);
  const envCollById = new Map(envColls.map((c) => [c.id, c]));
  const originCollByName = new Map(originColls.map((c) => [c.name, c]));
  const wantedKeys = new Set(wanted.map((w) => `${w.collection}/${w.itemId}`));
  const rows = (
    await db
      .select()
      .from(items)
      .where(and(eq(items.siteId, env.environmentSiteId), inArray(items.id, [...new Set(wanted.map((w) => w.itemId))])))
  ).filter((r) => wantedKeys.has(`${envCollById.get(r.collectionId)?.name}/${r.id}`));
  const { candidates } = await buildCandidates(deps, env, rows, envCollById, originCollByName);
  return new Map(candidates.map((c) => [`${c.collection}/${c.id}`, c]));
}

/** Creates in dependency order; references inside a cycle are written in a second pass. */
export function orderCreates(creates: Array<{ id: string; refs: string[] }>): { order: string[]; deferred: Map<string, string[]> } {
  const ids = new Set(creates.map((c) => c.id));
  const refsOf = new Map(creates.map((c) => [c.id, c.refs.filter((r) => ids.has(r) && r !== c.id)]));
  const order: string[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const deferred = new Map<string, string[]>();
  const visit = (id: string) => {
    if (done.has(id)) return;
    visiting.add(id);
    for (const r of refsOf.get(id) ?? []) {
      if (done.has(r)) continue;
      if (visiting.has(r)) {
        deferred.set(id, [...(deferred.get(id) ?? []), r]);
        continue;
      }
      visit(r);
    }
    visiting.delete(id);
    done.add(id);
    order.push(id);
  };
  for (const c of creates) visit(c.id);
  return { order, deferred };
}

export interface ContentPromoteResult {
  dryRun: boolean;
  plan: ContentPlan;
  mergeRunId?: string;
  outcomes?: ContentOutcomeRow[];
  counts?: Record<string, number>;
  /** The apply continues in the background (202): follow `GET /merge-runs/:id`. */
  async?: boolean;
  status?: 'running';
  progress?: { done: number; total: number };
}

export async function promoteContent(deps: ContentPromoteDeps, env: EnvironmentRow, opts: ContentPromoteOptions): Promise<ContentPromoteResult> {
  if (env.status !== 'ready') throw new EnvironmentError(env.status === 'merging' ? 'ENVIRONMENT_BUSY' : 'ENVIRONMENT_NOT_READY', `Environment is ${env.status}.`, 409);
  if (opts.dryRun) {
    const { plan } = await dryRunSlot(deps, env, () => prepare(deps, env, opts));
    return { dryRun: true, plan };
  }

  const lock = await acquireMergeLock(deps.db, env);
  let started: StartedApply;
  let prepared: Prepared;
  try {
    prepared = await prepare(deps, env, opts);
    started = await startApply(deps, env, lock, {
      kind: 'content',
      prepared,
      planSummary: { counts: prepared.plan.counts, truncated: prepared.truncated, items: prepared.plan.items.map(({ collection, itemId, action, reason }) => ({ collection, itemId, action, reason })) },
    });
  } catch (err) {
    await releaseMergeLock(deps.db, env, {}, lock).catch(() => undefined);
    throw err;
  }
  return finishOrHandOff(deps, env, lock, started, prepared.plan);
}

/**
 * A small apply runs to the end here and answers with every outcome; a large
 * one answers `async` and is driven by the caller in the background, then by
 * the tick (apply-job.ts).
 */
export async function finishOrHandOff<P>(
  deps: ContentPromoteDeps,
  env: EnvironmentRow,
  lock: MergeLock,
  started: StartedApply,
  plan: P,
): Promise<{ dryRun: false; plan: P; mergeRunId: string; outcomes?: ContentOutcomeRow[]; counts?: Record<string, number>; async?: boolean; status?: 'running'; progress?: { done: number; total: number } }> {
  if (started.async) {
    // The lock stays with the run (its token is on the run row); this
    // request's heartbeat stops, every chunk heartbeats it instead.
    lock.stopHeartbeat?.();
    return { dryRun: false, plan, mergeRunId: started.runId, async: true, status: 'running', progress: { done: 0, total: started.total } };
  }
  const outcome = await driveApply(deps, env, started.runId, { budgetMs: Number.POSITIVE_INFINITY, lock });
  if (outcome !== 'done') throw new EnvironmentError('ENVIRONMENT_BUSY', 'The apply was taken over by another worker.', 409);
  const [run] = await deps.db
    .select({ outcomes: environmentMergeRuns.outcomes, counts: environmentMergeRuns.counts })
    .from(environmentMergeRuns)
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, started.runId)))
    .limit(1);
  return { dryRun: false, plan, mergeRunId: started.runId, outcomes: (run?.outcomes as ContentOutcomeRow[]) ?? [], counts: (run?.counts as Record<string, number>) ?? {} };
}

export function countOutcomes(outcomes: ReadonlyArray<{ outcome: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1;
  return counts;
}

/** A dry run inside the per-site concurrency bound (`limits.maxConcurrentDryRuns`). */
export function dryRunSlot<T>(deps: ContentPromoteDeps, env: EnvironmentRow, fn: () => Promise<T>): Promise<T> {
  return withDryRunSlot(deps.cache, env.siteId, (deps.limits ?? DEFAULT_ENVIRONMENT_LIMITS).maxConcurrentDryRuns, fn);
}

export function failureReason(err: unknown): string {
  if (err instanceof ItemServiceError) return err.code;
  if (err instanceof EnvironmentError) return err.code;
  return 'WRITE_FAILED';
}

export async function latestRevision(deps: ContentPromoteDeps, siteId: string, itemId: string): Promise<string | null> {
  const [row] = await deps.systemDb
    .select({ id: revisions.id })
    .from(revisions)
    .where(and(eq(revisions.siteId, siteId), eq(revisions.itemId, itemId), eq(revisions.staged, false)))
    .orderBy(desc(revisions.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The origin's state after the write is the new base (Req 8.8): read back the
 * stored row (ItemService may normalise what it was given) and hash that.
 */
export async function recordBase(deps: ContentPromoteDeps, env: EnvironmentRow, c: Candidate, action: 'promote' | 'create'): Promise<void> {
  const [row] = await deps.systemDb
    .select({ data: items.data, dekWrapped: items.dekWrapped })
    .from(items)
    .where(and(eq(items.siteId, env.siteId), eq(items.id, c.id)))
    .limit(1);
  if (!row) return;
  const plain = await systemSvc(deps, env.siteId).decryptStoredData(c.collection, c.id, row.data as ItemData, row.dekWrapped ?? null);
  const base = await baseOf(plain, c.encrypted);
  const values = { baseHash: base.hash, baseSnapshot: base.snapshot, baseRevisionId: await latestRevision(deps, env.siteId, c.id), updatedAt: new Date() };
  if (action === 'promote' && c.lineage) {
    await deps.systemDb.update(environmentLineage).set(values).where(and(eq(environmentLineage.siteId, env.environmentSiteId), eq(environmentLineage.id, c.lineage.id)));
    return;
  }
  await deps.systemDb
    .insert(environmentLineage)
    .values({ siteId: env.environmentSiteId, environmentId: env.id, kind: 'item', collection: c.collection, envRowId: c.id, originRowId: c.id, ...values })
    .onConflictDoUpdate({ target: [environmentLineage.environmentId, environmentLineage.kind, environmentLineage.envRowId], set: { ...values, originRowId: c.id } });
}

/**
 * Register environment-only files in the origin: metadata row, same storage
 * object. Idempotent (a resumed apply re-runs it): the lineage row is written
 * first and names the origin id, so a re-run reuses it instead of adding a
 * second origin row.
 */
export async function promoteFiles(deps: ContentPromoteDeps, env: EnvironmentRow, envFileIds: string[], fileMap: Map<string, string>): Promise<void> {
  if (envFileIds.length === 0) return;
  const rows = await deps.systemDb.select().from(files).where(and(eq(files.siteId, env.environmentSiteId), inArray(files.id, envFileIds)));
  const known = await lineageMap(deps.systemDb, env.id, env.environmentSiteId, 'file');
  const originByEnv = new Map([...known].map(([o, e]) => [e, o]));
  for (const f of rows) {
    let originId = originByEnv.get(f.id);
    if (!originId) {
      const [ins] = await deps.systemDb
        .insert(environmentLineage)
        .values({ siteId: env.environmentSiteId, environmentId: env.id, kind: 'file', envRowId: f.id, originRowId: nanoid() })
        .onConflictDoNothing()
        .returning({ originRowId: environmentLineage.originRowId });
      originId = ins?.originRowId ?? (await lineageMap(deps.systemDb, env.id, env.environmentSiteId, 'file').then((m) => [...m].find(([, e]) => e === f.id)?.[0]));
      if (!originId) continue;
    }
    const { id: _id, siteId: _s, folder: _folder, ...rest } = f;
    await deps.systemDb.insert(files).values({ ...rest, id: originId, siteId: env.siteId, folder: null }).onConflictDoNothing();
    fileMap.set(f.id, originId);
  }
}

/** Fresh environment row (status may have moved since the caller loaded it). */
export async function reloadEnvironment(db: Database, env: EnvironmentRow): Promise<EnvironmentRow> {
  const [row] = await db.select().from(environments).where(and(eq(environments.siteId, env.siteId), eq(environments.id, env.id))).limit(1);
  if (!row) throw new EnvironmentError('NOT_FOUND', 'Environment not found.', 404);
  return row;
}
