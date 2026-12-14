/**
 * Content apply as a resumable job (#853 follow-up of PR #1105).
 *
 * A content promote or merge of a large environment (up to
 * {@link MAX_ITEMS_PER_RUN} items) is 10–15 database round trips per item. Run
 * inside one request that is minutes of wall time, and a process that dies
 * half way leaves nothing to resume. The apply therefore runs as a list of
 * steps stored on the merge run, executed in chunks under a short lease —
 * the same lease + tick shape the fork uses (fork.ts):
 *
 *   startApply   plan → ordered steps (ids, planned origin version, planned
 *                environment hash; never item values) on the run row
 *   driveApply   claim the run's lease → load the chunk's candidates fresh →
 *                write each step → append outcomes + move the cursor → release
 *   runEnvironmentApplyTick   minute tick: resume runs whose lease expired
 *
 * Small applies (≤ {@link SYNC_APPLY_MAX_WRITES} writes) still finish inside
 * the request and answer 200 with every outcome, exactly as before. Larger
 * ones answer 202 with the run id; the request drives the first chunks, the
 * tick the rest, and `GET /environments/:key/merge-runs/:id` reports progress.
 *
 * What a step writes is decided by the plan, never re-planned: a step whose
 * environment item changed since the plan is `skipped ENVIRONMENT_CHANGED`,
 * and every origin write carries the planned origin version (`If-Match`), so
 * an origin edit that lands meanwhile is a `conflict`, never an overwrite.
 *
 * Idempotency: a chunk is marked in flight before its first write and cleared
 * with the same UPDATE that stores its outcomes and moves the cursor. A worker
 * that dies between the two leaves the mark; whoever resumes the chunk checks
 * each item first — an origin revision that names this run, or (for a delete)
 * the item deleted at exactly the planned version + 1 — and records it as
 * applied instead of writing it again. No double write, no duplicate revision.
 *
 * Locking: the environment stays `merging` for the whole job under the merge
 * lock token stored on the run (`lock_token`); every write fences on it
 * (lock.ts), so a run taken over after {@link STALE_MERGE_MS} stops, and two
 * applies on one origin still answer `ENVIRONMENT_BUSY`.
 *
 * Authorisation: the request writes with the caller's own ItemService. The
 * tick re-resolves the caller's principal at every drive (like imports, #726)
 * and writes with an ItemService bound to it, so a revoked grant stops the
 * job and per-item RBAC, validation, editorial gate and pinned fields apply
 * exactly as for a normal edit.
 */

import { and, asc, desc, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { environmentLineage, environmentMergeRuns, environments, items, revisions, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider } from '@lumibase/runtime';
import { nanoid } from 'nanoid';
import { AuditLogger } from '../../modules/audit/logger';
import { openSecret, sealSecret } from '../crypto/sealed-secret';
import { EffectiveCapabilityService, type AuthenticatedPrincipalRef } from '../effective-capability-service';
import { resolvePrincipalCapabilities } from '../governed-capabilities';
import { itemServiceForPrincipal } from '../item-service-factory';
import type { ItemService } from '../item-service';
import { baseOf, isEncryptedMarker, type ItemData } from './base';
import {
  candidatesFor,
  countOutcomes,
  failureReason,
  latestRevision,
  orderCreates,
  promoteFiles,
  recordBase,
  type Candidate,
  type ContentOutcomeRow,
  type ContentPromoteDeps,
  type Prepared,
} from './content-promote';
import { EnvironmentError } from './errors';
import type { EnvironmentRow } from './environment-service';
import { assertMergeLockHeld, releaseMergeLock, type MergeLock } from './lock';
import { DEFAULT_ENVIRONMENT_LIMITS, type EnvironmentLimits } from './limits';
import { threeWay, type Resolution } from './three-way';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';

/** Above this many writes an apply runs as a background job (202). */
export const SYNC_APPLY_MAX_WRITES = 100;
/** Steps per chunk: one outcome UPDATE per chunk. */
export const APPLY_CHUNK = 25;
/** Lease of one driver on a run; extended while it works. */
export const APPLY_LEASE_MS = 60_000;
/** Time the creating request spends on an async apply before the tick takes over. */
export const APPLY_FIRST_RUN_BUDGET_MS = 20_000;

export type MergeResolutions = Record<string, Record<string, Resolution>>;

export type ApplyOp = 'files' | 'create' | 'cycle-patch' | 'promote' | 'delete' | 'merge' | 'merge-delete' | 'keep-origin';

export interface ApplyStep {
  op: ApplyOp;
  collection: string;
  itemId: string;
  /** Origin version the plan was computed against (null: no origin item). */
  originVersion: number | null;
  /** Environment item version the plan saw; another one at write time skips the step. */
  envVersion: number | null;
  /** create: fields written by a later `cycle-patch` (reference cycle). */
  omit?: string[];
  /** cycle-patch: fields to write. */
  fields?: string[];
  /** files: environment file ids to register in the origin. */
  files?: string[];
}

export interface ApplyJob {
  kind: 'content' | 'merge';
  steps: ApplyStep[];
  /** Who started the run; re-resolved by the tick. Null: cannot be resumed off the request. */
  principal: AuthenticatedPrincipalRef | null;
  /** Merge resolutions without custom values. */
  resolutions?: MergeResolutions;
  /** Merge resolutions holding custom values, sealed (they may carry secrets). */
  resolutionsSealed?: string;
  truncated: boolean;
}

/** Merge work decided at plan time (merge.ts). */
export interface ApplyMergeWork {
  index: number;
  deleteOrigin?: boolean;
  keepOrigin?: boolean;
}

/** A merge outcome may carry undo data (merge.ts `MergeOutcomeRow`). */
export interface ApplyOutcomeRow extends Omit<ContentOutcomeRow, 'outcome'> {
  outcome: ContentOutcomeRow['outcome'] | 'merged';
  revert?: {
    versionAfter: number;
    before?: ItemData;
    beforeSealed?: string;
    prevBase: { hash: string | null; snapshot: ItemData | null } | null;
  };
}

const itemKey = (collection: string, itemId: string) => `${collection}/${itemId}`;
export const sealAad = (siteId: string, runId: string, itemId: string) => `environment-merge:${siteId}:${runId}:${itemId}`;
const resolutionsAad = (siteId: string, runId: string) => `environment-merge-resolutions:${siteId}:${runId}`;

// ── Plan → steps ────────────────────────────────────────────────────────────

/**
 * The ordered steps of an apply and the outcome rows of everything that is
 * not written (unchanged, conflicts, blocked …). Order = the order the
 * synchronous apply always used: files, creates (dependency order, cyclic
 * references deferred), cycle patches, promotes, deletes, then merge work.
 */
export function buildSteps(prepared: Prepared, work: ApplyMergeWork[] = []): { steps: ApplyStep[]; initial: ApplyOutcomeRow[] } {
  const byIndex = prepared.plan.items.map((p, i) => ({ p, c: prepared.candidates[i]! }));
  const inWork = new Set(work.map((w) => w.index));
  const initial: ApplyOutcomeRow[] = [];
  byIndex.forEach(({ p }, i) => {
    if (['promote', 'create', 'delete'].includes(p.action) || inWork.has(i)) return;
    initial.push({
      collection: p.collection,
      itemId: p.itemId,
      action: p.action,
      outcome: p.action === 'unchanged' || p.action === 'origin-only' ? 'unchanged' : p.action === 'conflict' ? 'conflict' : p.action === 'blocked' ? 'failed' : 'skipped',
      reason: p.reason,
    });
  });

  const step = (op: ApplyOp, c: Candidate, extra: Partial<ApplyStep> = {}): ApplyStep => ({
    op,
    collection: c.collection,
    itemId: c.id,
    originVersion: c.origin?.version ?? null,
    envVersion: c.envVersion,
    ...extra,
  });
  const steps: ApplyStep[] = [];
  const writing = byIndex.filter(({ p }) => p.action === 'promote' || p.action === 'create');
  const files = [...new Set(writing.flatMap(({ c }) => c.newFiles))];
  if (files.length > 0) steps.push({ op: 'files', collection: '', itemId: '', originVersion: null, envVersion: null, files });

  const creates = byIndex.filter(({ p }) => p.action === 'create');
  const createById = new Map(creates.map((x) => [x.c.id, x]));
  const { order, deferred } = orderCreates(creates.map(({ c }) => ({ id: c.id, refs: c.m2oRefs })));
  for (const id of order) {
    const { c } = createById.get(id)!;
    const refs = deferred.get(id) ?? [];
    const omit = Object.keys(c.data).filter((k) => typeof c.data[k] === 'string' && refs.includes(c.data[k] as string));
    steps.push(step('create', c, omit.length ? { omit } : {}));
  }
  for (const [id, refs] of deferred) {
    const { c } = createById.get(id)!;
    const fields = Object.keys(c.data).filter((k) => typeof c.data[k] === 'string' && refs.includes(c.data[k] as string));
    steps.push(step('cycle-patch', c, { fields }));
  }
  for (const { p, c } of byIndex) if (p.action === 'promote') steps.push(step('promote', c));
  for (const { p, c } of byIndex) if (p.action === 'delete') steps.push(step('delete', c));
  for (const w of work) {
    const c = prepared.candidates[w.index]!;
    steps.push(step(w.keepOrigin ? 'keep-origin' : w.deleteOrigin ? 'merge-delete' : 'merge', c));
  }
  return { steps, initial };
}

const WRITE_OPS: ReadonlySet<ApplyOp> = new Set(['create', 'cycle-patch', 'promote', 'delete', 'merge', 'merge-delete']);

export function writeCount(steps: ReadonlyArray<ApplyStep>): number {
  return steps.filter((s) => WRITE_OPS.has(s.op) && s.op !== 'cycle-patch').length;
}

function hasCustom(resolutions: MergeResolutions | undefined): boolean {
  return Object.values(resolutions ?? {}).some((r) => Object.values(r).some((v) => typeof v === 'object' && v !== null));
}

// ── Start ───────────────────────────────────────────────────────────────────

export interface StartApplyInput {
  kind: 'content' | 'merge';
  prepared: Prepared;
  /** Plan summary stored on the run (what GET /merge-runs shows). */
  planSummary: Record<string, unknown>;
  work?: ApplyMergeWork[];
  resolutions?: MergeResolutions;
}

export interface StartedApply {
  runId: string;
  async: boolean;
  total: number;
}

export async function startApply(deps: ContentPromoteDeps, env: EnvironmentRow, lock: MergeLock, input: StartApplyInput): Promise<StartedApply> {
  const { steps, initial } = buildSteps(input.prepared, input.work);
  const custom = hasCustom(input.resolutions);
  // Off the request the run needs a principal to act as, and custom values can
  // only be stored sealed.
  const canResume = !!deps.principal && (!custom || !!deps.keyProvider);
  const isAsync = canResume && writeCount(steps) > (deps.syncApplyMaxWrites ?? deps.limits?.syncApplyMaxWrites ?? SYNC_APPLY_MAX_WRITES);
  const runId = nanoid();
  const job: ApplyJob = { kind: input.kind, steps, principal: deps.principal ?? null, truncated: input.prepared.truncated };
  if (input.kind === 'merge' && input.resolutions && Object.keys(input.resolutions).length > 0) {
    if (custom && deps.keyProvider) {
      job.resolutionsSealed = (await sealSecret(deps.keyProvider, resolutionsAad(env.siteId, runId), JSON.stringify(input.resolutions))).ciphertext;
    } else if (!custom) {
      job.resolutions = input.resolutions;
    }
  }
  await deps.db.insert(environmentMergeRuns).values({
    id: runId,
    siteId: env.siteId,
    environmentId: env.id,
    kind: input.kind,
    status: 'running',
    plan: { ...input.planSummary, async: isAsync, total: steps.length },
    outcomes: initial,
    startedBy: deps.userId,
    job,
    cursor: 0,
    lockToken: lock.token,
  });
  // Custom values that could not be stored: the run only lives in this request.
  if (custom && !job.resolutionsSealed) memoryResolutions.set(runId, input.resolutions!);
  return { runId, async: isAsync, total: steps.length };
}

/** Resolutions that could not be stored (no key provider) — synchronous runs only. */
const memoryResolutions = new Map<string, MergeResolutions>();

// ── Drive ───────────────────────────────────────────────────────────────────

type RunRow = typeof environmentMergeRuns.$inferSelect;

async function claimRun(db: Database, siteId: string, runId: string, owner: string): Promise<RunRow | null> {
  const now = new Date();
  const [row] = await db
    .update(environmentMergeRuns)
    .set({ leaseOwner: owner, leaseUntil: new Date(now.getTime() + APPLY_LEASE_MS) })
    .where(
      and(
        eq(environmentMergeRuns.siteId, siteId),
        eq(environmentMergeRuns.id, runId),
        eq(environmentMergeRuns.status, 'running'),
        isNotNull(environmentMergeRuns.job),
        or(isNull(environmentMergeRuns.leaseUntil), lt(environmentMergeRuns.leaseUntil, now), eq(environmentMergeRuns.leaseOwner, owner)),
      ),
    )
    .returning();
  return row ?? null;
}

/** Thrown when this driver's lease on the run was taken by another one. */
class ApplyLeaseLost extends Error {}

export type ApplyDriveOutcome = 'done' | 'progressed' | 'busy' | 'failed';

export interface DriveApplyOptions {
  budgetMs: number;
  /** The request's own lock object (stops its heartbeat on release). */
  lock?: MergeLock;
  /** Test seam: called after each item write, before its chunk is saved. */
  afterWrite?: (step: ApplyStep) => Promise<void> | void;
}

/** Amendment of an outcome row already stored (a cycle patch completes its create). */
interface Amend {
  itemId: string;
  patch: Record<string, unknown>;
}

/**
 * Drive one run until it ends, another driver holds it, or the budget is
 * spent. Errors that stop the whole run (lost merge lock, revoked principal)
 * mark it failed, release the lock and are rethrown.
 */
export async function driveApply(deps: ContentPromoteDeps, env: EnvironmentRow, runId: string, opts: DriveApplyOptions): Promise<ApplyDriveOutcome> {
  const owner = nanoid();
  const started = Date.now();
  const run = await claimRun(deps.db, env.siteId, runId, owner);
  if (!run) return 'busy';
  const job = run.job as ApplyJob;
  const lock: MergeLock = opts.lock && opts.lock.token === run.lockToken ? opts.lock : { token: run.lockToken ?? '' };
  let cursor = run.cursor;
  let recovering = run.inFlight;
  let outs: ApplyOutcomeRow[] = [];
  let amends: Amend[] = [];
  let leaseUntil = Date.now() + APPLY_LEASE_MS;

  const extendLease = async (force = false) => {
    if (!force && leaseUntil - Date.now() > APPLY_LEASE_MS / 2) return;
    const [ok] = await deps.db
      .update(environmentMergeRuns)
      .set({ leaseUntil: new Date(Date.now() + APPLY_LEASE_MS) })
      .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId), eq(environmentMergeRuns.leaseOwner, owner)))
      .returning({ id: environmentMergeRuns.id });
    if (!ok) throw new ApplyLeaseLost();
    leaseUntil = Date.now() + APPLY_LEASE_MS;
  };

  const save = async (nextCursor: number, extra: Partial<RunRow> = {}) => {
    const [ok] = await deps.db
      .update(environmentMergeRuns)
      .set({
        outcomes: amendedOutcomes(sql`${environmentMergeRuns.outcomes} || ${JSON.stringify(outs)}::jsonb`, amends),
        cursor: nextCursor,
        inFlight: false,
        leaseUntil: new Date(Date.now() + APPLY_LEASE_MS),
        ...extra,
      })
      .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId), eq(environmentMergeRuns.leaseOwner, owner)))
      .returning({ id: environmentMergeRuns.id });
    if (!ok) throw new ApplyLeaseLost();
    outs = [];
    amends = [];
    leaseUntil = Date.now() + APPLY_LEASE_MS;
  };

  try {
    const resolutions = await resolutionsOf(deps, env, run, job);
    const svc = deps.originItems({ environmentId: env.id, mergeRunId: runId });
    const ctx: StepContext = { deps, env, runId, kind: job.kind, svc, resolutions, lock, outs: () => outs, amend: (a) => amends.push(a) };

    while (cursor < job.steps.length) {
      if (Date.now() - started >= opts.budgetMs) break;
      const chunk = job.steps.slice(cursor, cursor + APPLY_CHUNK);
      if (!recovering) {
        const [ok] = await deps.db
          .update(environmentMergeRuns)
          .set({ inFlight: true, leaseUntil: new Date(Date.now() + APPLY_LEASE_MS) })
          .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId), eq(environmentMergeRuns.leaseOwner, owner)))
          .returning({ id: environmentMergeRuns.id });
        if (!ok) throw new ApplyLeaseLost();
        leaseUntil = Date.now() + APPLY_LEASE_MS;
      }
      // Files first: items of the chunk then load with the origin's file ids.
      for (const s of chunk.filter((x) => x.op === 'files')) {
        await assertMergeLockHeld(deps.db, env, lock);
        await runStep(ctx, s, undefined, recovering);
      }
      const wanted = chunk.filter((s) => s.op !== 'files').map((s) => ({ collection: s.collection, itemId: s.itemId }));
      const loaded = wanted.length ? await candidatesFor(deps, env, wanted) : new Map<string, Candidate>();
      for (const s of chunk) {
        if (s.op === 'files') continue;
        await extendLease();
        if (WRITE_OPS.has(s.op)) await assertMergeLockHeld(deps.db, env, lock);
        await runStep(ctx, s, loaded.get(itemKey(s.collection, s.itemId)), recovering);
        await opts.afterWrite?.(s);
      }
      cursor += chunk.length;
      await save(cursor);
      recovering = false;
    }
    if (cursor < job.steps.length) {
      await deps.db
        .update(environmentMergeRuns)
        .set({ leaseOwner: null, leaseUntil: null })
        .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId), eq(environmentMergeRuns.leaseOwner, owner)));
      return 'progressed';
    }
    await finishRun(deps, env, run, lock, owner);
    return 'done';
  } catch (err) {
    if (err instanceof ApplyLeaseLost) return 'busy';
    await failRun(deps, env, runId, owner, lock, err, outs, amends).catch(() => undefined);
    throw err;
  }
}

/** `outcomes` with amendments applied to rows already stored or appended now. */
function amendedOutcomes(base: ReturnType<typeof sql>, amends: Amend[]): ReturnType<typeof sql> {
  if (amends.length === 0) return base;
  let expr = base;
  for (const a of amends) {
    expr = sql`coalesce((
      select jsonb_agg(case when e.v->>'itemId' = ${a.itemId} and e.v->>'action' = 'create' then e.v || ${JSON.stringify(a.patch)}::jsonb else e.v end order by e.ord)
      from jsonb_array_elements(${expr}) with ordinality as e(v, ord)
    ), '[]'::jsonb)`;
  }
  return expr;
}

async function resolutionsOf(deps: ContentPromoteDeps, env: EnvironmentRow, run: RunRow, job: ApplyJob): Promise<MergeResolutions> {
  if (job.resolutionsSealed) {
    if (!deps.keyProvider) throw new EnvironmentError('KEYS_NOT_CONFIGURED', 'The merge resolutions of this run cannot be read without the key provider.', 409);
    return JSON.parse(await openSecret(deps.keyProvider, resolutionsAad(env.siteId, run.id), job.resolutionsSealed)) as MergeResolutions;
  }
  return job.resolutions ?? memoryResolutions.get(run.id) ?? {};
}

async function finishRun(deps: ContentPromoteDeps, env: EnvironmentRow, run: RunRow, lock: MergeLock, owner: string): Promise<void> {
  const [row] = await deps.db
    .select({ outcomes: environmentMergeRuns.outcomes })
    .from(environmentMergeRuns)
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, run.id)))
    .limit(1);
  const outcomes = (row?.outcomes as ApplyOutcomeRow[] | undefined) ?? [];
  const counts = countOutcomes(outcomes);
  await deps.db
    .update(environmentMergeRuns)
    .set({ status: 'succeeded', counts, finishedAt: new Date(), job: null, leaseOwner: null, leaseUntil: null, inFlight: false, lockToken: null })
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, run.id), eq(environmentMergeRuns.leaseOwner, owner)));
  memoryResolutions.delete(run.id);
  const plan = run.plan as { truncated?: boolean };
  await new AuditLogger({ db: deps.db, siteId: env.siteId }).write({
    event: (run.kind === 'merge' ? 'environment_merged' : 'environment_content_promoted') as 'environment_merged',
    siteId: env.siteId,
    metadata: { environmentId: env.id, originSiteId: env.siteId, mergeRunId: run.id, counts, truncated: plan.truncated ?? false, actorUserId: run.startedBy },
  });
  if (run.kind === 'merge') {
    const { pruneMergeUndoData } = await import('./merge');
    await pruneMergeUndoData(deps.db, env, deps.limits ?? DEFAULT_ENVIRONMENT_LIMITS).catch((err: unknown) =>
      console.warn('[environments] merge undo retention failed', { environmentId: env.id, err: err instanceof Error ? err.message : String(err) }),
    );
  }
  const wrote = (counts.promoted ?? 0) + (counts.created ?? 0) + (counts.deleted ?? 0) + (counts.merged ?? 0);
  await releaseMergeLock(deps.db, env, wrote > 0 ? { mergedAt: new Date() } : {}, lock);
}

async function failRun(
  deps: ContentPromoteDeps,
  env: EnvironmentRow,
  runId: string,
  owner: string,
  lock: MergeLock,
  err: unknown,
  outs: ApplyOutcomeRow[],
  amends: Amend[],
): Promise<void> {
  // What this chunk wrote before the stop is kept (with its undo data).
  const [row] = await deps.db
    .update(environmentMergeRuns)
    .set({
      outcomes: amendedOutcomes(sql`${environmentMergeRuns.outcomes} || ${JSON.stringify(outs)}::jsonb`, amends),
      status: 'failed',
      error: err instanceof Error ? err.message.slice(0, 500) : 'failed',
      finishedAt: new Date(),
      job: null,
      leaseOwner: null,
      leaseUntil: null,
      inFlight: false,
      lockToken: null,
    })
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId), eq(environmentMergeRuns.leaseOwner, owner)))
    .returning({ outcomes: environmentMergeRuns.outcomes });
  memoryResolutions.delete(runId);
  if (row) {
    await deps.db
      .update(environmentMergeRuns)
      .set({ counts: countOutcomes(row.outcomes as ApplyOutcomeRow[]) })
      .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, runId)));
  }
  await releaseMergeLock(deps.db, env, {}, lock);
}

// ── One step ────────────────────────────────────────────────────────────────

interface StepContext {
  deps: ContentPromoteDeps;
  env: EnvironmentRow;
  runId: string;
  kind: 'content' | 'merge';
  svc: ItemService;
  resolutions: MergeResolutions;
  lock: MergeLock;
  outs: () => ApplyOutcomeRow[];
  amend: (a: Amend) => void;
}

/** The newest live revision of an origin item, and whether this run wrote one. */
async function revisionsOfRun(deps: ContentPromoteDeps, siteId: string, itemId: string, runId: string): Promise<{ ours: string | null; latestIsOurs: boolean }> {
  const [ours] = await deps.systemDb
    .select({ id: revisions.id })
    .from(revisions)
    .where(
      and(
        eq(revisions.siteId, siteId),
        eq(revisions.itemId, itemId),
        eq(revisions.staged, false),
        sql`${revisions.sources} @> ${JSON.stringify([{ mergeRunId: runId }])}::jsonb`,
      ),
    )
    .orderBy(desc(revisions.createdAt))
    .limit(1);
  if (!ours) return { ours: null, latestIsOurs: false };
  return { ours: ours.id, latestIsOurs: (await latestRevision(deps, siteId, itemId)) === ours.id };
}

export async function currentVersion(db: Database, siteId: string, itemId: string): Promise<number | null> {
  const [row] = await db.select({ version: items.version, deletedAt: items.deletedAt }).from(items).where(and(eq(items.siteId, siteId), eq(items.id, itemId))).limit(1);
  return row && !row.deletedAt ? row.version : null;
}

/** Values of `fields` in `data` split into plain and encrypted (sealed). */
export async function captureBefore(deps: ContentPromoteDeps, env: EnvironmentRow, runId: string, c: Candidate, data: ItemData, fieldNames: string[]) {
  const before: ItemData = {};
  const secret: ItemData = {};
  for (const f of fieldNames) (c.encrypted.has(f) ? secret : before)[f] = data[f] ?? null;
  let beforeSealed: string | undefined;
  if (Object.keys(secret).length) {
    if (!deps.keyProvider) return { before, beforeSealed: undefined, sealedMissing: true };
    beforeSealed = (await sealSecret(deps.keyProvider, sealAad(env.siteId, runId, c.id), JSON.stringify(secret))).ciphertext;
  }
  return { before, beforeSealed, sealedMissing: false };
}

/** After a merge the environment snapshot is the new base (merge.ts module comment). */
export async function recordEnvBase(deps: ContentPromoteDeps, env: EnvironmentRow, c: Candidate): Promise<void> {
  if (!c.lineage) return;
  await deps.systemDb
    .update(environmentLineage)
    .set({ baseHash: c.envHash, baseSnapshot: c.envSnapshot, baseRevisionId: await latestRevision(deps, env.siteId, c.id), updatedAt: new Date() })
    .where(and(eq(environmentLineage.siteId, env.environmentSiteId), eq(environmentLineage.id, c.lineage.id)));
}

/** Turn a threeWay patch (snapshot space) into plaintext: encrypted markers become the environment's value. */
export function plaintextPatch(patch: ItemData, c: Candidate): ItemData {
  const out: ItemData = {};
  for (const [field, value] of Object.entries(patch)) out[field] = isEncryptedMarker(value) ? (c.data[field] ?? null) : value;
  return out;
}

const prevBaseOf = (c: Candidate) => (c.lineage ? { hash: c.lineage.baseHash, snapshot: c.lineage.baseSnapshot } : null);

async function runStep(ctx: StepContext, s: ApplyStep, c: Candidate | undefined, recovering: boolean): Promise<void> {
  const { deps, env, runId, svc } = ctx;
  const push = (row: ApplyOutcomeRow) => ctx.outs().push(row);
  const base = { collection: s.collection, itemId: s.itemId };
  const merge = ctx.kind === 'merge';

  if (s.op === 'files') {
    await promoteFiles(deps, env, s.files ?? [], new Map());
    return;
  }
  const action = s.op === 'merge' || s.op === 'merge-delete' || s.op === 'keep-origin' ? 'merge' : s.op === 'cycle-patch' ? 'create' : s.op;

  if (s.op === 'cycle-patch') {
    // Only when this run created the item.
    const created = ctx.outs().find((o) => o.itemId === s.itemId && o.action === 'create');
    if (created ? created.outcome !== 'created' : !(await storedOutcome(deps, env, runId, s.itemId, 'created'))) return;
    if (!c) return;
    const patch = Object.fromEntries((s.fields ?? []).map((f) => [f, c.data[f] ?? null]));
    try {
      let versionAfter: number | undefined;
      const mine = recovering ? await revisionsOfRun(deps, env.siteId, s.itemId, runId) : null;
      const now = await currentVersion(deps.systemDb, env.siteId, s.itemId);
      const [stored] = await deps.systemDb.select({ data: items.data }).from(items).where(and(eq(items.siteId, env.siteId), eq(items.id, s.itemId))).limit(1);
      const done = mine?.ours && (s.fields ?? []).every((f) => (stored?.data as ItemData | undefined)?.[f] === patch[f]);
      if (done) versionAfter = mine!.latestIsOurs ? (now ?? undefined) : undefined;
      else versionAfter = ((await svc.patch(s.collection, s.itemId, { data: patch })) as { version?: number }).version;
      const amend = { versionAfter, ...(merge && versionAfter !== undefined ? { revert: { versionAfter, prevBase: null } } : {}) };
      if (created) Object.assign(created, amend);
      else ctx.amend({ itemId: s.itemId, patch: amend });
      await recordBase(deps, env, c, 'create');
    } catch (err) {
      const fail = { outcome: 'failed', reason: `CYCLE_PATCH_${failureReason(err)}` };
      if (created) {
        Object.assign(created, fail);
        delete created.revert;
      } else ctx.amend({ itemId: s.itemId, patch: fail });
    }
    return;
  }

  if (s.op === 'keep-origin') {
    push({ ...base, action, outcome: 'skipped', reason: 'KEPT_ORIGIN' });
    return;
  }

  // What the plan saw is what gets written.
  if (!c || c.envVersion !== s.envVersion) {
    push({ ...base, action, outcome: 'skipped', reason: 'ENVIRONMENT_CHANGED' });
    return;
  }

  // A resumed chunk: never write twice what this run already wrote.
  if (recovering) {
    if (s.op === 'delete' || s.op === 'merge-delete') {
      const [row] = await deps.systemDb.select({ version: items.version, deletedAt: items.deletedAt }).from(items).where(and(eq(items.siteId, env.siteId), eq(items.id, s.itemId))).limit(1);
      if (row?.deletedAt && s.originVersion !== null && row.version === s.originVersion + 1) {
        push({ ...base, action, outcome: 'deleted', ...(s.op === 'merge-delete' ? { reason: 'TOOK_ENVIRONMENT_DELETE' } : {}) });
        return;
      }
    } else {
      const mine = await revisionsOfRun(deps, env.siteId, s.itemId, runId);
      if (mine.ours) {
        const versionAfter = mine.latestIsOurs ? ((await currentVersion(deps.systemDb, env.siteId, s.itemId)) ?? undefined) : undefined;
        const outcome = s.op === 'create' ? 'created' : s.op === 'promote' ? 'promoted' : 'merged';
        // Undo data cannot be rebuilt for a write whose replaced values were not stored.
        push({ ...base, action, outcome, revisionId: mine.ours, ...(versionAfter !== undefined ? { versionAfter } : {}), ...(merge && s.op === 'create' && versionAfter !== undefined ? { revert: { versionAfter, prevBase: null } } : {}) });
        if (s.op === 'merge') await recordEnvBase(deps, env, c);
        else if (!(s.op === 'create' && s.omit?.length)) await recordBase(deps, env, c, s.op === 'create' ? 'create' : 'promote');
        return;
      }
    }
  }

  try {
    switch (s.op) {
      case 'create': {
        const first = Object.fromEntries(Object.entries(c.data).filter(([k]) => !(s.omit ?? []).includes(k)));
        const row = (await svc.create(s.collection, { data: first, status: c.envStatus }, { fixedId: c.id })) as { version?: number };
        const versionAfter = row.version;
        push({ ...base, action, outcome: 'created', revisionId: await latestRevision(deps, env.siteId, c.id), versionAfter, ...(merge && versionAfter !== undefined ? { revert: { versionAfter, prevBase: null } } : {}) });
        if (!s.omit?.length) await recordBase(deps, env, c, 'create');
        return;
      }
      case 'promote': {
        const cleared = Object.fromEntries(Object.keys(c.origin?.data ?? {}).filter((k) => !(k in c.data)).map((k) => [k, null]));
        const cap = merge && c.origin ? await captureBefore(deps, env, runId, c, c.origin.data, [...new Set([...Object.keys(c.origin.data), ...Object.keys(c.data)])]) : null;
        const row = (await svc.patch(s.collection, c.id, { data: { ...cleared, ...c.data } }, { expectedVersions: [s.originVersion!] })) as { version?: number };
        const versionAfter = row.version;
        const out: ApplyOutcomeRow = { ...base, action, outcome: 'promoted', revisionId: await latestRevision(deps, env.siteId, c.id), versionAfter };
        if (cap && versionAfter !== undefined && !cap.sealedMissing) {
          out.revert = { versionAfter, before: cap.before, ...(cap.beforeSealed ? { beforeSealed: cap.beforeSealed } : {}), prevBase: prevBaseOf(c) };
        }
        push(out);
        await recordBase(deps, env, c, 'promote');
        return;
      }
      case 'delete':
      case 'merge-delete': {
        const now = await currentVersion(deps.systemDb, env.siteId, c.id);
        if (now === null || now !== s.originVersion) {
          push({ ...base, action, outcome: 'conflict', reason: 'ORIGIN_CHANGED' });
          return;
        }
        await svc.softDelete(s.collection, c.id);
        push({ ...base, action, outcome: 'deleted', ...(s.op === 'merge-delete' ? { reason: 'TOOK_ENVIRONMENT_DELETE' } : {}) });
        return;
      }
      case 'merge': {
        if (!c.origin || c.origin.version !== s.originVersion) {
          push({ ...base, action, outcome: 'conflict', reason: 'ORIGIN_CHANGED' });
          return;
        }
        const originSnap = (await baseOf(c.origin.data, c.encrypted)).snapshot;
        const merged = threeWay({
          base: c.lineage?.baseSnapshot ?? null,
          origin: originSnap,
          env: c.envSnapshot,
          fields: c.localized.map((name) => ({ name, localized: true })),
          pinned: c.origin.pinnedFields,
          resolutions: ctx.resolutions[itemKey(c.collection, c.id)] ?? {},
        });
        if (merged.unresolved.length > 0) {
          push({ ...base, action, outcome: 'conflict', reason: 'UNRESOLVED_CONFLICTS' });
          return;
        }
        const patch = plaintextPatch(merged.patch, c);
        if (Object.keys(patch).length === 0) {
          // Every conflict resolved to the origin: nothing to write, the conflict is settled.
          push({ ...base, action, outcome: 'merged', reason: 'NOTHING_TO_WRITE' });
          await recordEnvBase(deps, env, c);
          return;
        }
        const cap = await captureBefore(deps, env, runId, c, c.origin.data, Object.keys(patch));
        const written = (await svc.patch(c.collection, c.id, { data: patch }, { expectedVersions: [s.originVersion!] })) as { version?: number };
        const versionAfter = written.version;
        const out: ApplyOutcomeRow = { ...base, action, outcome: 'merged', revisionId: await latestRevision(deps, env.siteId, c.id) };
        if (versionAfter !== undefined && !cap.sealedMissing) {
          out.revert = { versionAfter, before: cap.before, ...(cap.beforeSealed ? { beforeSealed: cap.beforeSealed } : {}), prevBase: prevBaseOf(c) };
        }
        push(out);
        await recordEnvBase(deps, env, c);
        return;
      }
    }
  } catch (err) {
    const reason = failureReason(err);
    push({ ...base, action, outcome: reason === 'PRECONDITION_FAILED' ? 'conflict' : 'failed', reason: reason === 'PRECONDITION_FAILED' ? 'ORIGIN_CHANGED' : reason });
  }
}

async function storedOutcome(deps: ContentPromoteDeps, env: EnvironmentRow, runId: string, itemId: string, outcome: string): Promise<boolean> {
  const rows = (await deps.db.execute(sql`
    select 1 as hit from lumibase_environment_merge_runs r, jsonb_array_elements(r.outcomes) e(v)
    where r.site_id = ${env.siteId} and r.id = ${runId}
      and e.v->>'itemId' = ${itemId} and e.v->>'action' = 'create' and e.v->>'outcome' = ${outcome}
    limit 1
  `)) as unknown as Array<{ hit: number }>;
  return rows.length > 0;
}

// ── Tick ────────────────────────────────────────────────────────────────────

export interface ApplyTickDeps {
  /** System connection: the tick crosses sites; every statement names its site. */
  db: Database;
  keyProvider?: KeyProvider;
  encryptionKey?: string;
  cache?: CacheProvider;
  limits?: EnvironmentLimits;
  /** Runtime env, passed to ItemService for extension hooks. */
  env?: Record<string, unknown>;
}

/** Deps for one run off the request: writes as the run's principal, re-resolved now. */
async function tickDeps(deps: ApplyTickDeps, siteId: string, run: RunRow): Promise<ContentPromoteDeps | { denied: string }> {
  const job = run.job as ApplyJob;
  if (!job.principal) return { denied: 'This run can only continue in the request that started it.' };
  const resolution = await resolvePrincipalCapabilities(new EffectiveCapabilityService({ db: deps.db, siteId }), job.principal);
  if (!resolution.allowed || !resolution.permissionContext) {
    return { denied: resolution.message ?? 'The user who started this run is no longer authorised.' };
  }
  const ctx = resolution.permissionContext;
  return {
    db: deps.db,
    systemDb: deps.db,
    userId: run.startedBy ?? '',
    keyProvider: deps.keyProvider,
    encryptionKey: deps.encryptionKey,
    limits: deps.limits,
    cache: deps.cache,
    principal: job.principal,
    originItems: ({ environmentId, mergeRunId }) =>
      itemServiceForPrincipal(
        {
          db: deps.db,
          siteId,
          userId: run.startedBy ?? null,
          keyProvider: deps.keyProvider,
          encryptionKey: deps.encryptionKey,
          cache: deps.cache,
          ...(deps.env ? { extensionEnv: deps.env } : {}),
          provenance: { authorType: 'human', sources: [{ type: 'environment', environmentId, mergeRunId }] },
        },
        ctx,
      ),
  };
}

/**
 * Minute tick: resume apply runs whose lease is free (a request that ran out
 * of budget, a crash, a restart). Oldest first; bounded by `budgetMs`.
 */
export async function runEnvironmentApplyTick(deps: ApplyTickDeps, opts: { budgetMs?: number; limit?: number; scope?: SiteScope } = {}): Promise<number> {
  const now = new Date();
  const due = await deps.db
    .select({ id: environmentMergeRuns.id, siteId: environmentMergeRuns.siteId, environmentId: environmentMergeRuns.environmentId })
    .from(environmentMergeRuns)
    .where(
      and(
        eq(environmentMergeRuns.status, 'running'),
        isNotNull(environmentMergeRuns.job),
        or(isNull(environmentMergeRuns.leaseUntil), lt(environmentMergeRuns.leaseUntil, now)),
        siteScopeWhere(environmentMergeRuns.siteId, opts.scope),
      ),
    )
    .orderBy(asc(environmentMergeRuns.startedAt))
    .limit(opts.limit ?? 5);
  const budget = opts.budgetMs ?? 45_000;
  const started = Date.now();
  let driven = 0;
  for (const due_ of due) {
    const left = budget - (Date.now() - started);
    if (left <= 0) break;
    try {
      const [env] = await deps.db
        .select()
        .from(environments)
        .where(and(eq(environments.siteId, due_.siteId), eq(environments.id, due_.environmentId)))
        .limit(1);
      const [run] = await deps.db
        .select()
        .from(environmentMergeRuns)
        .where(and(eq(environmentMergeRuns.siteId, due_.siteId), eq(environmentMergeRuns.id, due_.id)))
        .limit(1);
      if (!env || !run) continue;
      const runDeps = await tickDeps(deps, due_.siteId, run);
      if ('denied' in runDeps) {
        await abandonRun(deps.db, env, run, `PRINCIPAL_DENIED: ${runDeps.denied}`);
        continue;
      }
      await driveApply(runDeps, env, due_.id, { budgetMs: left });
      driven += 1;
    } catch (err) {
      console.error('[environments] apply tick failed', { mergeRunId: due_.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
  return driven;
}

/** Stop a run that cannot continue: failed, lock released, outcomes kept. */
async function abandonRun(db: Database, env: EnvironmentRow, run: RunRow, reason: string): Promise<void> {
  const [row] = await db
    .update(environmentMergeRuns)
    .set({ status: 'failed', error: reason.slice(0, 500), finishedAt: new Date(), job: null, leaseOwner: null, leaseUntil: null, inFlight: false, lockToken: null })
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, run.id), eq(environmentMergeRuns.status, 'running')))
    .returning({ outcomes: environmentMergeRuns.outcomes });
  if (!row) return;
  await db
    .update(environmentMergeRuns)
    .set({ counts: countOutcomes(row.outcomes as ApplyOutcomeRow[]) })
    .where(and(eq(environmentMergeRuns.siteId, env.siteId), eq(environmentMergeRuns.id, run.id)));
  if (run.lockToken) await releaseMergeLock(db, env, {}, { token: run.lockToken });
}

/** Progress of a run as the API reports it. */
export function applyProgress(run: { status: string; cursor?: number | null; plan: unknown }): { done: number; total: number } | null {
  const total = (run.plan as { total?: unknown } | null)?.total;
  if (typeof total !== 'number') return null;
  return { done: run.status === 'running' ? Math.min(run.cursor ?? 0, total) : total, total };
}
