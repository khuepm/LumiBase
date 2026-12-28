import { and, asc, eq, isNull, lt, notInArray } from 'drizzle-orm';
import { batchForOpenSites, type SiteWorkGate } from '../../platform/tenant-state';
import {
  auditLog,
  backendTemplateInstallations,
  backendTemplatePlans,
  type Database,
} from '@lumibase/database';
import { v7 as uuidv7 } from 'uuid';
import {
  applyNamespace,
  templateDigest,
  validateBackendTemplate,
  type BackendTemplate,
  type TemplatePlanBinding,
} from '@lumibase/contracts/backend-templates';
import type { CacheProvider, EdgeCacheProvider, QueueProvider } from '@lumibase/runtime';
import { SchemaService, SchemaServiceError, type CollectionInput, type FieldInput, type RelationInput } from '../schema-service';
import { AuditLogger } from '../../modules/audit/logger';
import { invalidateDeliverTag } from '../content-invalidation';
import { CDC_DISPATCH_QUEUE } from '../../modules/cdc/change-feed/dispatcher';
import { schemaWriteLockSql } from '../schema-write-lock';
import { PlanError, bindingMismatches, schemaFingerprint, type PlanRow } from './planner';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';

/**
 * Template installer (#904, BT04).
 *
 * One plan → one atomic install: schema (collections, fields, relations), the
 * optional seed (BT05 hook) and the installation provenance commit together
 * in ONE database transaction, or nothing does. There is no
 * non-transactional fallback: a runtime without `db.transaction` is refused.
 *
 * Inside the transaction a per-site advisory lock serialises installs; under
 * it the plan, its expiry, the target schema fingerprint and the caller's
 * authorization are checked again, so a schema change or a revoked admin
 * between preview and apply is refused before any write. Create-only is
 * enforced by SchemaService itself (an existing name is COLLECTION_EXISTS →
 * NAME_CONFLICT) inside the lock.
 *
 * The idempotency key is bound to the plan payload: a retry with the same key
 * and payload returns the committed installation (no new rows, no new
 * events); the same key with another payload is IDEMPOTENCY_CONFLICT.
 *
 * The success audit row and the schema change events (CDC outbox rows) are
 * written IN the transaction: they exist exactly when the install does.
 * Effects that leave the database — cache invalidation and the CDC dispatch
 * nudge — run only after commit, and are owed durably: the installation row
 * commits with `effects_completed_at = NULL` and it is set only once every
 * effect succeeded. A worker that dies between commit and effects therefore
 * leaves a visible debt that a retry of the same install (replay) or
 * {@link reconcileBackendTemplateInstallations} (periodic sweep) pays. Every
 * effect is idempotent, so paying it twice is harmless.
 *
 * A plan stores only the schema and the chosen seed pack (P1 review); a plan
 * from another site's private catalog also re-checks, under the lock, that
 * the caller may still read that catalog (`authorizeSource`).
 */

/**
 * Fault-injection points. All but `committed` run inside the transaction;
 * `committed` runs after commit and before the outward effects — throwing
 * there is a worker dying with the install committed and its effects owed.
 */
export type InstallStep = 'locked' | 'collections' | 'fields' | 'relations' | 'seed' | 'provenance' | 'committed';

/** Writes the selected seed pack inside the install transaction (BT05). */
export type SeedHook = (ctx: {
  tx: Database;
  siteId: string;
  template: BackendTemplate;
  pack: string;
}) => Promise<{ records: number; keys: Record<string, string> }>;

export interface InstallerDeps {
  db: Database;
  siteId: string;
  userId?: string | null;
  cache?: CacheProvider;
  edgeCache?: EdgeCacheProvider;
  queue?: QueueProvider;
  /** Re-checked under the lock: may the caller still install into this site? */
  authorize?: () => Promise<boolean>;
  /**
   * Re-checked under the lock for a plan whose template comes from ANOTHER
   * site's private catalog: may the caller still read that catalog? Absent =
   * refused (a cross-site install is never authorized by default).
   */
  authorizeSource?: (sourceSiteId: string) => Promise<boolean>;
  seed?: SeedHook;
  /** Fault-injection seam for tests; runs inside the transaction after each step. */
  onStep?: (step: InstallStep) => void | Promise<void>;
  now?: () => Date;
  requestId?: string | null;
}

export type InstallationRow = typeof backendTemplateInstallations.$inferSelect;

export class InstallError extends Error {
  constructor(
    readonly code: 'VALIDATION' | 'NOT_FOUND' | 'FORBIDDEN' | 'IDEMPOTENCY_CONFLICT' | 'NAME_CONFLICT' | 'INCOMPATIBLE_RUNTIME' | 'BINDING_MISMATCH',
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
  ) {
    super(message);
    this.name = 'InstallError';
  }
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

async function sha256(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** The payload an idempotency key is bound to. */
export function installPayloadDigest(plan: Pick<PlanRow, 'id' | 'siteId' | 'digest' | 'namespaceMap' | 'seedPack'>): Promise<string> {
  return sha256(JSON.stringify([plan.siteId, plan.id, plan.digest, plan.namespaceMap, plan.seedPack ?? null]));
}

type TxDatabase = Database & { transaction?: <T>(fn: (tx: Database) => Promise<T>) => Promise<T> };

export class BackendTemplateInstaller {
  constructor(private readonly deps: InstallerDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The installation a plan produced (#906: an agent reads the result of an approved install by planId). */
  async getByPlan(planId: string): Promise<InstallationRow> {
    const [row] = await this.deps.db
      .select()
      .from(backendTemplateInstallations)
      .where(and(eq(backendTemplateInstallations.siteId, this.deps.siteId), eq(backendTemplateInstallations.planId, planId)))
      .limit(1);
    if (!row) throw new InstallError('NOT_FOUND', 'Installation not found.', 404);
    return row;
  }

  async get(installationId: string): Promise<InstallationRow> {
    const [row] = await this.deps.db
      .select()
      .from(backendTemplateInstallations)
      .where(and(eq(backendTemplateInstallations.siteId, this.deps.siteId), eq(backendTemplateInstallations.id, installationId)))
      .limit(1);
    if (!row) throw new InstallError('NOT_FOUND', 'Installation not found.', 404);
    return row;
  }

  private async byKey(db: Database, key: string): Promise<InstallationRow | null> {
    const [row] = await db
      .select()
      .from(backendTemplateInstallations)
      .where(and(eq(backendTemplateInstallations.siteId, this.deps.siteId), eq(backendTemplateInstallations.idempotencyKey, key)))
      .limit(1);
    return row ?? null;
  }

  private replay(existing: InstallationRow, payloadDigest: string): { installation: InstallationRow; replayed: true } {
    if (existing.payloadDigest !== payloadDigest) {
      throw new InstallError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different install.', 409);
    }
    return { installation: existing, replayed: true };
  }

  /** A replay that also pays effects a dead worker left owed. */
  private async replayAndRecover(existing: InstallationRow, payloadDigest: string): Promise<{ installation: InstallationRow; replayed: true }> {
    const result = this.replay(existing, payloadDigest);
    if (!existing.effectsCompletedAt) {
      const completedAt = await completeInstallationEffects(this.deps, existing);
      if (completedAt) result.installation = { ...existing, effectsCompletedAt: completedAt };
    }
    return result;
  }

  /**
   * Applies a plan. @returns the installation; `replayed` when the same key
   * and payload had already committed.
   */
  /**
   * `expect` (#906): the binding an approval was granted for. When given, the
   * plan must still match it exactly — target site, template, version, digest,
   * seed choice, namespace and target fingerprint — and its stored snapshot
   * must still hash to its digest, checked under the install lock. A mismatch
   * is BINDING_MISMATCH: nothing is written and the plan is invalidated, so a
   * new plan and a new approval are needed.
   */
  async install(input: { planId: string; idempotencyKey: string; expect?: TemplatePlanBinding }): Promise<{ installation: InstallationRow; replayed: boolean }> {
    if (!IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new InstallError('VALIDATION', 'idempotencyKey must be 1-128 characters of [A-Za-z0-9_.:-].', 400);
    }
    const db = this.deps.db as TxDatabase;
    if (typeof db.transaction !== 'function') {
      throw new InstallError('INCOMPATIBLE_RUNTIME', 'This runtime cannot install a template in one transaction.', 422);
    }
    const [plan] = await db
      .select()
      .from(backendTemplatePlans)
      .where(and(eq(backendTemplatePlans.siteId, this.deps.siteId), eq(backendTemplatePlans.id, input.planId)))
      .limit(1);
    if (!plan) throw new InstallError('NOT_FOUND', 'Plan not found.', 404);
    const payloadDigest = await installPayloadDigest(plan);

    const committed = await this.byKey(db, input.idempotencyKey);
    if (committed) return this.replayAndRecover(committed, payloadDigest);

    let created: string[] = [];
    let staleMark: 'expired' | 'invalidated' | null = null;
    try {
      const outcome = await db.transaction(async (tx) => {
        // Exclusive: ordinary schema writes hold it shared (#1366), so none can
        // commit between the fingerprint re-check below and this commit.
        await tx.execute(schemaWriteLockSql(this.deps.siteId, 'exclusive'));
        await this.deps.onStep?.('locked');

        // A duplicate that waited for the lock finds the committed install.
        const raced = await this.byKey(tx, input.idempotencyKey);
        if (raced) return this.replay(raced, payloadDigest);

        const [current] = await tx
          .select()
          .from(backendTemplatePlans)
          .where(and(eq(backendTemplatePlans.siteId, this.deps.siteId), eq(backendTemplatePlans.id, plan.id)))
          .limit(1);
        if (!current || !['planned', 'awaiting_approval'].includes(current.status)) {
          throw new PlanError('STALE_PLAN', `The plan is ${current?.status ?? 'gone'}; plan again.`, 409);
        }
        // The stored snapshot must still be what was planned. A pre-0049 plan
        // has no snapshot digest (and may hold unchosen seed packs): replan.
        if (!current.snapshotDigest) {
          staleMark = 'invalidated';
          throw new PlanError('STALE_PLAN', 'The plan predates this CMS version; plan again.', 409);
        }
        const snapshotIntact = (await templateDigest(current.snapshot as BackendTemplate)) === current.snapshotDigest;
        if (input.expect) {
          const mismatched = bindingMismatches(current, input.expect);
          if (mismatched.length === 0 && !snapshotIntact) mismatched.push('snapshot');
          if (mismatched.length > 0) {
            staleMark = 'invalidated';
            throw new InstallError('BINDING_MISMATCH', `The approved install no longer matches the plan (${mismatched.join(', ')}); plan and approve again.`, 409);
          }
        }
        if (!snapshotIntact) {
          staleMark = 'invalidated';
          throw new PlanError('STALE_PLAN', 'The stored plan no longer matches its digest; plan again.', 409);
        }
        if (current.expiresAt.getTime() <= this.now().getTime()) {
          staleMark = 'expired';
          throw new PlanError('STALE_PLAN', 'The plan expired; plan again.', 409);
        }
        if (this.deps.authorize && !(await this.deps.authorize())) {
          throw new InstallError('FORBIDDEN', 'You may no longer install into this site.', 403);
        }
        // Source and target are separate authorizations at apply time too:
        // losing read access to another site's catalog after planning must
        // stop the install, not just the next plan.
        if (current.sourceKind === 'site' && current.sourceSiteId && current.sourceSiteId !== this.deps.siteId) {
          const allowed = (await this.deps.authorizeSource?.(current.sourceSiteId)) ?? false;
          if (!allowed) {
            staleMark = 'invalidated';
            throw new InstallError('FORBIDDEN', 'You may no longer read the source template catalog; plan again with access to it.', 403);
          }
        }
        const { fingerprint } = await schemaFingerprint(tx, this.deps.siteId);
        if (fingerprint !== current.targetFingerprint) {
          staleMark = 'invalidated';
          throw new PlanError('STALE_PLAN', 'The target schema changed since the plan was made; plan again.', 409);
        }

        const mapped = applyNamespace(current.snapshot as BackendTemplate, current.namespaceMap as Record<string, string>);
        const valid = validateBackendTemplate(mapped);
        if (!valid.ok) throw new PlanError('INVALID_TEMPLATE', 'The planned template is no longer valid.', 422, { errors: valid.errors });
        const template = valid.template;

        // Transaction-bound schema writes: no cache and no queue here, so
        // nothing outside the database sees an uncommitted install.
        const schema = new SchemaService({ db: tx, siteId: this.deps.siteId });
        try {
          for (const { ...collection } of template.config.collections) {
            await schema.createCollection(collection as unknown as CollectionInput);
          }
          await this.deps.onStep?.('collections');
          for (const { collection, field, ...rest } of template.config.fields) {
            await schema.createField(collection, { name: field, ...rest } as unknown as FieldInput);
          }
          await this.deps.onStep?.('fields');
          for (const relation of template.config.relations) {
            await schema.createRelation({ ...relation } as unknown as RelationInput);
          }
          await this.deps.onStep?.('relations');
        } catch (err) {
          if (err instanceof SchemaServiceError && err.code === 'COLLECTION_EXISTS') {
            throw new InstallError('NAME_CONFLICT', err.message, 409);
          }
          throw err;
        }

        let seed = { records: 0, keys: {} as Record<string, string> };
        if (current.seedPack) {
          if (!this.deps.seed) throw new InstallError('INCOMPATIBLE_RUNTIME', 'Seed installation is not available here.', 422);
          seed = await this.deps.seed({ tx, siteId: this.deps.siteId, template, pack: current.seedPack });
          await this.deps.onStep?.('seed');
        }

        const [installation] = await tx
          .insert(backendTemplateInstallations)
          .values({
            siteId: this.deps.siteId,
            planId: current.id,
            idempotencyKey: input.idempotencyKey,
            payloadDigest,
            sourceKind: current.sourceKind,
            sourceSiteId: current.sourceSiteId,
            slug: current.slug,
            templateVersion: current.templateVersion,
            digest: current.digest,
            namespaceMap: current.namespaceMap,
            seedPack: current.seedPack,
            baseline: template,
            resources: {
              collections: template.config.collections.map((c) => c.name),
              fields: template.config.fields.length,
              relations: template.config.relations.length,
              seedRecords: seed.records,
              seedKeys: seed.keys,
            },
            createdBy: this.deps.userId ?? null,
          })
          .returning();
        created = template.config.collections.map((c) => c.name);
        // Success audit in the same transaction: it exists iff the install does.
        await tx.insert(auditLog).values({
          id: uuidv7(),
          siteId: this.deps.siteId,
          event: 'backend_template_installed',
          requestId: this.deps.requestId ?? null,
          metadata: {
            installationId: installation!.id,
            planId: installation!.planId,
            slug: installation!.slug,
            templateVersion: installation!.templateVersion,
            digest: installation!.digest,
            sourceKind: installation!.sourceKind,
            sourceSiteId: installation!.sourceSiteId,
            seedPack: installation!.seedPack,
            collections: created,
            actorUserId: this.deps.userId ?? null,
          },
        });
        await this.deps.onStep?.('provenance');
        await tx
          .update(backendTemplatePlans)
          .set({ status: 'completed', updatedAt: this.now() })
          .where(and(eq(backendTemplatePlans.siteId, this.deps.siteId), eq(backendTemplatePlans.id, current.id)));
        return { installation: installation!, replayed: false as const };
      });

      if (outcome.replayed) return outcome;
      await this.deps.onStep?.('committed');
      const completedAt = await completeInstallationEffects(this.deps, outcome.installation);
      return completedAt ? { ...outcome, installation: { ...outcome.installation, effectsCompletedAt: completedAt } } : outcome;
    } catch (err) {
      if (staleMark) {
        await db
          .update(backendTemplatePlans)
          .set({ status: staleMark, updatedAt: this.now() })
          .where(and(eq(backendTemplatePlans.siteId, this.deps.siteId), eq(backendTemplatePlans.id, plan.id), eq(backendTemplatePlans.status, 'planned')))
          .catch(() => undefined);
      }
      // Failure audit is separate from the rolled-back install. No seed payloads.
      await new AuditLogger({ db: this.deps.db, siteId: this.deps.siteId }).write({
        siteId: this.deps.siteId,
        event: 'backend_template_install_failed',
        requestId: this.deps.requestId ?? null,
        metadata: {
          planId: plan.id,
          slug: plan.slug,
          templateVersion: plan.templateVersion,
          code: (err as { code?: unknown }).code ?? 'ERROR',
          actorUserId: this.deps.userId ?? null,
        },
      }).catch(() => undefined);
      throw err;
    }
  }
}

type EffectDeps = Pick<InstallerDeps, 'db' | 'cache' | 'edgeCache' | 'queue'>;

/**
 * Runs the outward effects an installation owes and, only if every one
 * succeeded, records them as paid (`effects_completed_at`). Idempotent and
 * safe under concurrency: cache invalidation and a CDC dispatch nudge can
 * run twice; the mark is a conditional update. Never throws.
 * @returns when the effects were recorded as complete, or null when one failed
 *   (the debt stays and the next retry or sweep pays it).
 */
export async function completeInstallationEffects(deps: EffectDeps, installation: InstallationRow): Promise<Date | null> {
  const { cache, edgeCache, queue } = deps;
  const siteId = installation.siteId;
  const collectionNames = ((installation.resources as { collections?: unknown } | null)?.collections ?? []) as string[];
  let ok = true;
  const attempt = async (effect: () => Promise<unknown>) => {
    try {
      await effect();
    } catch {
      ok = false;
    }
  };
  if (cache) {
    const live = new SchemaService({ db: deps.db, siteId, cache, edgeCache });
    const { forgetNegative, negativeCollectionKey } = await import('../negative-cache');
    for (const name of collectionNames) {
      await attempt(() => live.invalidate(name));
      await attempt(() => forgetNegative(cache, negativeCollectionKey(siteId, name)));
    }
    await attempt(() => cache.delete(`typegen:${siteId}`));
    await attempt(() => cache.delete(`typegen:${siteId}:schema`));
    await attempt(() => cache.delete(`perm:${siteId}:schema`));
    await attempt(() => invalidateDeliverTag(cache, siteId, edgeCache));
  }
  if (queue) {
    // The change events are already durable outbox rows; this only wakes the
    // dispatcher sooner than its own sweep would.
    await attempt(() => queue.enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId }));
  }
  if (!ok) return null;
  const completedAt = new Date();
  try {
    await deps.db
      .update(backendTemplateInstallations)
      .set({ effectsCompletedAt: completedAt })
      .where(and(
        eq(backendTemplateInstallations.siteId, siteId),
        eq(backendTemplateInstallations.id, installation.id),
        isNull(backendTemplateInstallations.effectsCompletedAt),
      ));
  } catch {
    return null;
  }
  return completedAt;
}

/**
 * Reconcile sweep (epic #900 review P1): pays the effects of installations a
 * worker committed but did not finish — it died between commit and effects.
 * Runs on the SYSTEM connection across sites; a grace period leaves in-flight
 * installs to their own request. Bounded per pass; never throws.
 */
export async function reconcileBackendTemplateInstallations(
  deps: EffectDeps & {
    graceMs?: number;
    limit?: number;
    now?: () => Date;
    scope?: SiteScope;
    tenantGate?: SiteWorkGate;
  },
): Promise<{ scanned: number; completed: number }> {
  const now = deps.now?.() ?? new Date();
  const owed = await batchForOpenSites(deps.tenantGate, 'maintain', (excluded) => deps.db
    .select()
    .from(backendTemplateInstallations)
    .where(and(
      isNull(backendTemplateInstallations.effectsCompletedAt),
      lt(backendTemplateInstallations.createdAt, new Date(now.getTime() - (deps.graceMs ?? 120_000))),
      excluded.length > 0 ? notInArray(backendTemplateInstallations.siteId, [...excluded]) : undefined,
      siteScopeWhere(backendTemplateInstallations.siteId, deps.scope),
    ))
    .orderBy(asc(backendTemplateInstallations.createdAt))
    .limit(deps.limit ?? 100));
  let completed = 0;
  for (const installation of owed) {
    if (await completeInstallationEffects(deps, installation)) completed += 1;
  }
  return { scanned: owed.length, completed };
}
