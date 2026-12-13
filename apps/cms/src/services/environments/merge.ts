/**
 * Merge — the environment's changes into its origin, three-way (#853 Phase E,
 * tasks 8–9, design §9–§10, Req 9 + 10).
 *
 * Everything a one-way Content_Promote does still happens (promote, create,
 * delete, with the same gates); what changes is the item both sides edited:
 * instead of being skipped as a conflict, it is merged field by field against
 * the base snapshot (`threeWay`). Fields only the environment changed are
 * written; fields both changed differently need a resolution (`origin`,
 * `environment` or a custom value) before anything at all is written — a run
 * with an unresolved conflict answers `422 UNRESOLVED_CONFLICTS` and writes
 * nothing (Req 9.6).
 *
 * Writes go through the caller's origin ItemService with the planned origin
 * version as precondition, exactly like a promote: an origin edit that lands
 * between plan and write turns the item into a `conflict`, never an overwrite.
 *
 * After a merge the base of the item is the ENVIRONMENT's snapshot: the merged
 * origin was built from it, so it is the common ancestor of what each side
 * holds now. The next promote therefore never mistakes origin-only changes for
 * something the environment wants to undo.
 *
 * Undo (`revertMergeRun`, task 9): the run stores, per written item, the
 * origin values it replaced (encrypted fields sealed with the key provider),
 * the version it left the item at and the lineage base it replaced. A revert
 * writes those values back only while the item is still at that version;
 * anything edited since is reported as a conflict and left alone. Items the
 * run created are soft-deleted; items it deleted cannot be brought back
 * (there is no restore) and are reported. Schema_Promote is never undone.
 */

import { and, eq, sql } from 'drizzle-orm';
import { environmentLineage, environmentMergeRuns, items, type Database } from '@lumibase/database';
import { AuditLogger } from '../../modules/audit/logger';
import { openSecret, sealSecret } from '../crypto/sealed-secret';
import { baseOf, isEncryptedMarker, type ItemData } from './base';
import {
  dryRunSlot,
  failureReason,
  finishOrHandOff,
  prepare,
  type Candidate,
  type ContentOutcomeRow,
  type ContentPlanItem,
  type ContentPromoteDeps,
  type Prepared,
} from './content-promote';
import { currentVersion, plaintextPatch, sealAad, startApply, type StartedApply } from './apply-job';
import { EnvironmentError } from './errors';
import type { EnvironmentRow } from './environment-service';
import { acquireMergeLock, assertMergeLockHeld, releaseMergeLock } from './lock';
import { DEFAULT_ENVIRONMENT_LIMITS, type EnvironmentLimits } from './limits';
import { changeKey, threeWay, type FieldChange, type Resolution } from './three-way';
import { andSiteScope, type SiteScope } from '../../platform/site-scope';

export type { Resolution } from './three-way';

/** `${collection}/${itemId}` → { fieldKey | '$item' → resolution }. */
export type MergeResolutions = Record<string, Record<string, Resolution>>;

export interface MergeOptions {
  dryRun: boolean;
  items?: Array<{ collection: string; itemId: string }>;
  resolutions?: MergeResolutions;
}

/** A field change as shown to the caller: values they may not read are withheld. */
export interface FieldChangeView {
  key: string;
  field: string;
  locale?: string;
  reason?: FieldChange['reason'];
  base?: unknown;
  origin?: unknown;
  env?: unknown;
  /** `encrypted`: values are not shown; `hidden`: the caller may not read the field. */
  redacted?: 'encrypted' | 'hidden';
}

export type ItemConflictKind = 'ENV_DELETED_ORIGIN_CHANGED' | 'ORIGIN_DELETED_ENV_CHANGED';

export interface MergePlanItem extends Omit<ContentPlanItem, 'action'> {
  action: ContentPlanItem['action'] | 'merge';
  auto?: FieldChangeView[];
  conflicts?: FieldChangeView[];
  itemConflict?: ItemConflictKind;
  /** Keys still waiting for a resolution (`field`, `field:locale` or `$item`). */
  unresolved?: string[];
}

export interface MergePlan {
  items: MergePlanItem[];
  counts: Record<string, number>;
  truncated: boolean;
  unresolved: number;
}

export interface MergeOutcomeRow extends ContentOutcomeRow {
  /** Present when the run may be reverted for this item. */
  revert?: {
    versionAfter: number;
    /** Origin values replaced, plain fields only (`null` = was absent). */
    before?: ItemData;
    /** Encrypted fields' previous values, sealed. */
    beforeSealed?: string;
    prevBase: { hash: string | null; snapshot: ItemData | null } | null;
  };
}

export interface MergeResult {
  dryRun: boolean;
  plan: MergePlan;
  mergeRunId?: string;
  outcomes?: MergeOutcomeRow[];
  counts?: Record<string, number>;
  /** The apply continues in the background (202): follow `GET /merge-runs/:id`. */
  async?: boolean;
  status?: 'running';
  progress?: { done: number; total: number };
}

const itemKey = (collection: string, itemId: string) => `${collection}/${itemId}`;

interface MergeWork {
  index: number;
  candidate: Candidate;
  plan: MergePlanItem;
  /** Field patch to write (plaintext), when the item merges. */
  patch?: ItemData;
  /** Item-level conflict resolved to the environment (delete in the origin). */
  deleteOrigin?: boolean;
  /** Item-level conflict resolved to the origin: nothing to do this run. */
  keepOrigin?: boolean;
}

/** Ids per batched read of readable fields. */
export const READABLE_BATCH = 500;

/**
 * Fields of each origin item the caller may read (field masking of their
 * role), one query per collection and {@link READABLE_BATCH} items instead of
 * one `detail` per conflicting item (#853 follow-up). An item the caller
 * cannot read maps to no field at all.
 */
async function readableFieldsOf(deps: ContentPromoteDeps, wanted: Array<{ collection: string; itemId: string }>): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const byCollection = new Map<string, string[]>();
  for (const w of wanted) byCollection.set(w.collection, [...(byCollection.get(w.collection) ?? []), w.itemId]);
  const svc = deps.originItems({ environmentId: '', mergeRunId: null });
  for (const [collection, ids] of byCollection) {
    for (let i = 0; i < ids.length; i += READABLE_BATCH) {
      const batch = ids.slice(i, i + READABLE_BATCH);
      const found = await svc.readableFieldNames(collection, batch).catch(() => new Map<string, Set<string>>());
      for (const id of batch) out.set(itemKey(collection, id), found.get(id) ?? new Set());
    }
  }
  return out;
}

function view(c: FieldChange, encrypted: Set<string>, readable: Set<string> | null): FieldChangeView {
  const base = { key: changeKey(c), field: c.field, ...(c.locale ? { locale: c.locale } : {}), ...(c.reason ? { reason: c.reason } : {}) };
  if (encrypted.has(c.field)) return { ...base, redacted: 'encrypted' };
  // A field the caller's role masks: show that it differs, not the values.
  if (readable && !readable.has(c.field) && (c.origin !== undefined || c.base !== undefined)) return { ...base, redacted: 'hidden' };
  return { ...base, base: c.base ?? null, origin: c.origin ?? null, env: c.env ?? null };
}

/**
 * The merge plan: the promote plan, with every `conflict` item merged field
 * by field. Pure apart from reading which fields the caller may see.
 */
async function buildMergePlan(deps: ContentPromoteDeps, prepared: Prepared, resolutions: MergeResolutions): Promise<{ plan: MergePlan; work: MergeWork[] }> {
  const work: MergeWork[] = [];
  const planItems: MergePlanItem[] = [];
  let unresolvedTotal = 0;
  const fieldConflicts = prepared.plan.items
    .map((p, i) => ({ p, c: prepared.candidates[i]! }))
    .filter(({ p, c }) => p.action === 'conflict' && p.reason !== 'ITEM_ID_EXISTS' && p.reason !== 'EXTERNAL_REFERENCE' && !c.envDeleted && c.origin);
  const readableByItem = await readableFieldsOf(deps, fieldConflicts.map(({ c }) => ({ collection: c.collection, itemId: c.id })));

  for (let i = 0; i < prepared.plan.items.length; i += 1) {
    const p = prepared.plan.items[i]!;
    const c = prepared.candidates[i]!;
    if (p.action !== 'conflict' || p.reason === 'ITEM_ID_EXISTS' || p.reason === 'EXTERNAL_REFERENCE') {
      planItems.push(p);
      continue;
    }
    const res = resolutions[itemKey(c.collection, c.id)] ?? {};

    // Item-level conflicts (Req 9.5).
    if (c.envDeleted || !c.origin) {
      const kind: ItemConflictKind = c.envDeleted ? 'ENV_DELETED_ORIGIN_CHANGED' : 'ORIGIN_DELETED_ENV_CHANGED';
      const choice = res.$item;
      const item: MergePlanItem = { ...p, action: 'conflict', itemConflict: kind };
      if (choice === 'origin') {
        work.push({ index: i, candidate: c, plan: item, keepOrigin: true });
      } else if (choice === 'environment' && kind === 'ENV_DELETED_ORIGIN_CHANGED') {
        work.push({ index: i, candidate: c, plan: item, deleteOrigin: true });
      } else {
        // Bringing back an origin item someone deleted is not offered: there is no restore.
        item.unresolved = ['$item'];
        unresolvedTotal += 1;
      }
      planItems.push(item);
      continue;
    }

    const originSnap = (await baseOf(c.origin.data, c.encrypted)).snapshot;
    const merged = threeWay({
      base: c.lineage?.baseSnapshot ?? null,
      origin: originSnap,
      env: c.envSnapshot,
      fields: c.localized.map((name) => ({ name, localized: true })),
      pinned: c.origin.pinnedFields,
      resolutions: res,
    });
    const readable = readableByItem.get(itemKey(c.collection, c.id)) ?? new Set<string>();
    const item: MergePlanItem = {
      ...p,
      action: merged.conflicts.length > 0 ? 'conflict' : 'merge',
      reason: merged.conflicts.length > 0 ? 'FIELD_CONFLICTS' : undefined,
      auto: merged.auto.map((x) => view(x, c.encrypted, readable)),
      conflicts: merged.conflicts.map((x) => view(x, c.encrypted, readable)),
      ...(merged.unresolved.length ? { unresolved: merged.unresolved } : {}),
    };
    if (merged.unresolved.length) unresolvedTotal += 1;
    else work.push({ index: i, candidate: c, plan: item, patch: plaintextPatch(merged.patch, c) });
    planItems.push(item);
  }

  const counts: Record<string, number> = {};
  for (const p of planItems) counts[p.action] = (counts[p.action] ?? 0) + 1;
  return { plan: { items: planItems, counts, truncated: prepared.truncated, unresolved: unresolvedTotal }, work };
}

export async function mergeContent(deps: ContentPromoteDeps, env: EnvironmentRow, opts: MergeOptions): Promise<MergeResult> {
  if (env.status !== 'ready') throw new EnvironmentError(env.status === 'merging' ? 'ENVIRONMENT_BUSY' : 'ENVIRONMENT_NOT_READY', `Environment is ${env.status}.`, 409);
  const resolutions = opts.resolutions ?? {};
  if (opts.dryRun) {
    return dryRunSlot(deps, env, async () => {
      const prepared = await prepare(deps, env, opts);
      return { dryRun: true, plan: (await buildMergePlan(deps, prepared, resolutions)).plan };
    });
  }

  const lock = await acquireMergeLock(deps.db, env);
  let started: StartedApply;
  let plan: MergePlan;
  try {
    const prepared = await prepare(deps, env, opts);
    const built = await buildMergePlan(deps, prepared, resolutions);
    plan = built.plan;
    // Pre-flight (Req 9.6): every conflict needs a resolution before ANY write.
    if (plan.unresolved > 0) {
      throw new EnvironmentError('UNRESOLVED_CONFLICTS', `${plan.unresolved} item(s) still have conflicts without a resolution.`, 422, {
        items: plan.items.filter((p) => p.unresolved?.length).map((p) => ({ collection: p.collection, itemId: p.itemId, unresolved: p.unresolved })),
      });
    }
    // Everything a promote does (promote / create / delete) plus the merged
    // items, as one apply (apply-job.ts): undo data is captured per write.
    started = await startApply(deps, env, lock, {
      kind: 'merge',
      prepared,
      planSummary: { counts: plan.counts, truncated: plan.truncated, items: plan.items.map(({ collection, itemId, action, reason }) => ({ collection, itemId, action, reason })) },
      work: built.work.map((w) => ({ index: w.index, deleteOrigin: w.deleteOrigin, keepOrigin: w.keepOrigin })),
      resolutions,
    });
  } catch (err) {
    await releaseMergeLock(deps.db, env, {}, lock).catch(() => undefined);
    throw err;
  }
  return (await finishOrHandOff(deps, env, lock, started, plan)) as MergeResult;
}


// ── Undo ──────────────────────────────────────────────────────────────────

export interface RevertOutcomeRow {
  collection: string;
  itemId: string;
  outcome: 'reverted' | 'conflict' | 'skipped' | 'failed';
  reason?: string;
}

/**
 * Undo a merge run (task 9.1). Per item, only while the origin is still at
 * the version the run left it at; anything edited since is a `conflict` and
 * left alone. Revisions name the revert run as their source (Req 12.3).
 */
export async function revertMergeRun(
  deps: ContentPromoteDeps,
  env: EnvironmentRow,
  runId: string,
): Promise<{ revertRunId: string; outcomes: RevertOutcomeRow[]; counts: Record<string, number> }> {
  const [run] = await deps.db
    .select()
    .from(environmentMergeRuns)
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.environmentId, env.id), eq(environmentMergeRuns.id, runId)))
    .limit(1);
  if (!run) throw new EnvironmentError('NOT_FOUND', 'Merge run not found.', 404);
  if (run.kind !== 'merge') throw new EnvironmentError('NOT_REVERTIBLE', 'Only merge runs can be undone; a schema promote cannot.', 409);
  // A failed run is undoable too: it records the items it wrote before it stopped.
  if (run.status !== 'succeeded' && run.status !== 'failed') throw new EnvironmentError('NOT_REVERTIBLE', `This run is ${run.status}.`, 409);
  if (undoExpired(run, deps.limits ?? DEFAULT_ENVIRONMENT_LIMITS)) {
    throw new EnvironmentError('NOT_REVERTIBLE', 'The undo data of this run has expired (retention).', 409, { reason: 'UNDO_EXPIRED' });
  }
  if (env.status !== 'ready') throw new EnvironmentError(env.status === 'merging' ? 'ENVIRONMENT_BUSY' : 'ENVIRONMENT_NOT_READY', `Environment is ${env.status}.`, 409);

  const lock = await acquireMergeLock(deps.db, env);
  try {
    const [revertRun] = await deps.db
      .insert(environmentMergeRuns)
      .values({ siteId: env.siteId, environmentId: env.id, kind: 'revert', status: 'running', plan: { revertOf: run.id }, startedBy: deps.userId })
      .returning();
    const svc = deps.originItems({ environmentId: env.id, mergeRunId: revertRun!.id });
    const outcomes: RevertOutcomeRow[] = [];
    for (const o of (run.outcomes as MergeOutcomeRow[]) ?? []) {
      await assertMergeLockHeld(deps.db, env, lock);
      const row: RevertOutcomeRow = { collection: o.collection, itemId: o.itemId, outcome: 'skipped' };
      if (!['merged', 'promoted', 'created', 'deleted'].includes(o.outcome)) continue;
      if (o.outcome === 'deleted') {
        outcomes.push({ ...row, reason: 'DELETE_NOT_REVERTIBLE' });
        continue;
      }
      if (!o.revert) {
        outcomes.push({ ...row, reason: o.reason === 'NOTHING_TO_WRITE' ? 'NOTHING_WRITTEN' : 'NO_UNDO_DATA' });
        continue;
      }
      try {
        const now = await currentVersion(deps.systemDb, env.siteId, o.itemId);
        if (now !== o.revert.versionAfter) {
          outcomes.push({ ...row, outcome: 'conflict', reason: now === null ? 'ORIGIN_DELETED' : 'ORIGIN_CHANGED' });
          continue;
        }
        if (o.outcome === 'created') {
          await svc.softDelete(o.collection, o.itemId);
          await deps.systemDb
            .delete(environmentLineage)
            .where(and(eq(environmentLineage.siteId, env.environmentSiteId), eq(environmentLineage.environmentId, env.id), eq(environmentLineage.kind, 'item'), eq(environmentLineage.envRowId, o.itemId)));
        } else {
          let data: ItemData = { ...(o.revert.before ?? {}) };
          if (o.revert.beforeSealed) {
            if (!deps.keyProvider) {
              outcomes.push({ ...row, outcome: 'failed', reason: 'KEYS_NOT_CONFIGURED' });
              continue;
            }
            data = { ...data, ...(JSON.parse(await openSecret(deps.keyProvider, sealAad(env.siteId, run.id, o.itemId), o.revert.beforeSealed)) as ItemData) };
          }
          await svc.patch(o.collection, o.itemId, { data }, { expectedVersions: [o.revert.versionAfter] });
          if (o.revert.prevBase) {
            await deps.systemDb
              .update(environmentLineage)
              .set({ baseHash: o.revert.prevBase.hash, baseSnapshot: o.revert.prevBase.snapshot, updatedAt: new Date() })
              .where(and(eq(environmentLineage.siteId, env.environmentSiteId), eq(environmentLineage.environmentId, env.id), eq(environmentLineage.kind, 'item'), eq(environmentLineage.envRowId, o.itemId)));
          }
        }
        outcomes.push({ ...row, outcome: 'reverted' });
      } catch (err) {
        const reason = failureReason(err);
        outcomes.push({ ...row, outcome: reason === 'PRECONDITION_FAILED' ? 'conflict' : 'failed', reason: reason === 'PRECONDITION_FAILED' ? 'ORIGIN_CHANGED' : reason });
      }
    }
    const counts: Record<string, number> = {};
    for (const o of outcomes) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1;
    await deps.db
      .update(environmentMergeRuns)
      .set({ status: 'succeeded', outcomes, counts, finishedAt: new Date() })
      .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, revertRun!.id)));
    await deps.db
      .update(environmentMergeRuns)
      .set({ status: 'reverted' })
      .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, run.id)));
    await new AuditLogger({ db: deps.db, siteId: env.siteId }).write({
      event: 'environment_merge_reverted',
      siteId: env.siteId,
      metadata: { environmentId: env.id, mergeRunId: run.id, revertRunId: revertRun!.id, counts, actorUserId: deps.userId },
    });
    await releaseMergeLock(deps.db, env, {}, lock);
    return { revertRunId: revertRun!.id, outcomes, counts };
  } catch (err) {
    await releaseMergeLock(deps.db, env, {}, lock).catch(() => undefined);
    throw err;
  }
}

// ── Retention ───────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
type RetentionLimits = Pick<EnvironmentLimits, 'mergeUndoKeepRuns' | 'mergeUndoRetentionDays'>;

/** Whether a merge run may no longer be undone: pruned already, or older than the retention window. */
export function undoExpired(run: { plan: unknown; startedAt: Date }, limits: RetentionLimits, now = Date.now()): boolean {
  if ((run.plan as { undoExpired?: unknown } | null)?.undoExpired === true) return true;
  return run.startedAt.getTime() < now - limits.mergeUndoRetentionDays * DAY_MS;
}

/**
 * Drop the undo data (`revert`: replaced values, sealed secrets, previous
 * base snapshots) of every merge run of this environment except the newest
 * `mergeUndoKeepRuns`, and of any run older than `mergeUndoRetentionDays`.
 * The run row itself stays (outcomes, counts, provenance of its revisions);
 * it is marked `plan.undoExpired` and can no longer be undone.
 */
export async function pruneMergeUndoData(db: Database, env: Pick<EnvironmentRow, 'id' | 'siteId'>, limits: RetentionLimits): Promise<number> {
  const rows = (await db.execute(sql`
    update lumibase_environment_merge_runs r
    set outcomes = coalesce(
          (select jsonb_agg(e.v - 'revert' order by e.ord) from jsonb_array_elements(r.outcomes) with ordinality as e(v, ord)),
          '[]'::jsonb),
        plan = r.plan || jsonb_build_object('undoExpired', true)
    where r.site_id = ${env.siteId}
      and r.environment_id = ${env.id}
      and r.kind = 'merge'
      and not jsonb_exists(r.plan, 'undoExpired')
      and (
        r.started_at < now() - make_interval(days => ${limits.mergeUndoRetentionDays}::int)
        or r.id not in (
          select k.id from lumibase_environment_merge_runs k
          where k.site_id = ${env.siteId} and k.environment_id = ${env.id} and k.kind = 'merge'
          order by k.started_at desc, k.id desc
          limit ${limits.mergeUndoKeepRuns}::int
        )
      )
    returning r.id
  `)) as unknown as Array<{ id: string }>;
  return rows.length;
}

/**
 * Retention sweep from the scheduled tick (both runtimes), so an environment
 * that is never merged again still loses its old undo data, and run rows past
 * `mergeRunRetentionDays` are deleted. Bounded per call; each statement names
 * the site it touches (the candidates are found first, then handled one
 * environment / one site at a time). Revisions keep `sources[].mergeRunId`
 * after their run row is gone; the audit log keeps the run's metadata.
 */
/** A `running` run older than this belongs to a process that died; it is marked failed. */
export const ABANDONED_RUN_HOURS = 24;
/** Rows deleted per site per statement (bounded batches). */
export const RETENTION_DELETE_BATCH = 500;

export async function runMergeRetentionTick(
  db: Database,
  limits: Pick<EnvironmentLimits, 'mergeUndoKeepRuns' | 'mergeUndoRetentionDays' | 'mergeRunRetentionDays'>,
  opts: { limit?: number; scope?: SiteScope } = {},
): Promise<{ pruned: number; abandoned: number; deleted: number }> {
  const limit = opts.limit ?? 50;
  const inScope = andSiteScope(sql`site_id`, opts.scope);
  // Oldest first, so the sites a bounded call reaches rotate as they are cleaned.
  const candidates = (await db.execute(sql`
    select environment_id as id, site_id as "siteId"
    from lumibase_environment_merge_runs
    where kind = 'merge' and not jsonb_exists(plan, 'undoExpired')${inScope}
    group by environment_id, site_id
    having count(*) > ${limits.mergeUndoKeepRuns}::int
        or min(started_at) < now() - make_interval(days => ${limits.mergeUndoRetentionDays}::int)
    order by min(started_at)
    limit ${limit}::int
  `)) as unknown as Array<{ id: string; siteId: string }>;
  let pruned = 0;
  for (const env of candidates) pruned += await pruneMergeUndoData(db, env, limits);

  // Runs whose process died stay `running` forever otherwise: mark them failed
  // so the row retention below can take them.
  const sitesWithAbandoned = (await db.execute(sql`
    select site_id as "siteId" from lumibase_environment_merge_runs
    where status = 'running' and started_at < now() - make_interval(hours => ${ABANDONED_RUN_HOURS}::int)${inScope}
    group by site_id order by min(started_at) limit ${limit}::int
  `)) as unknown as Array<{ siteId: string }>;
  let abandoned = 0;
  for (const { siteId } of sitesWithAbandoned) {
    const rows = (await db.execute(sql`
      update lumibase_environment_merge_runs
      set status = 'failed', error = 'abandoned', finished_at = now()
      where site_id = ${siteId} and status = 'running'
        and started_at < now() - make_interval(hours => ${ABANDONED_RUN_HOURS}::int)
      returning id
    `)) as unknown as Array<{ id: string }>;
    abandoned += rows.length;
  }

  const sitesWithOld = (await db.execute(sql`
    select site_id as "siteId" from lumibase_environment_merge_runs
    where status <> 'running' and started_at < now() - make_interval(days => ${limits.mergeRunRetentionDays}::int)${inScope}
    group by site_id order by min(started_at) limit ${limit}::int
  `)) as unknown as Array<{ siteId: string }>;
  let deleted = 0;
  for (const { siteId } of sitesWithOld) {
    const rows = (await db.execute(sql`
      delete from lumibase_environment_merge_runs
      where site_id = ${siteId} and id in (
        select id from lumibase_environment_merge_runs
        where site_id = ${siteId} and status <> 'running'
          and started_at < now() - make_interval(days => ${limits.mergeRunRetentionDays}::int)
        order by started_at limit ${RETENTION_DELETE_BATCH}::int
      )
      returning id
    `)) as unknown as Array<{ id: string }>;
    deleted += rows.length;
  }
  return { pruned, abandoned, deleted };
}

/** A run as listed to callers: undo data (previous values, sealed secrets, bases) stays server-side. */
export function publicMergeRun<T extends { outcomes: unknown }>(run: T): T {
  const outcomes = Array.isArray(run.outcomes)
    ? (run.outcomes as MergeOutcomeRow[]).map(({ revert, versionAfter: _v, ...rest }) => ({ ...rest, revertible: !!revert }))
    : run.outcomes;
  return { ...run, outcomes };
}
