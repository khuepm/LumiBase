import type { FeatureFinding, FeatureView } from '@lumibase/contracts/feature-catalog';
import { formatSafeError } from '@lumibase/contracts/utils';
import { featureChanges, type Database, type FeatureChangeTarget } from '@lumibase/database';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthPrincipal } from '../../env';
import { humanOnlyLoosenings, isHumanPrincipal } from '../release-flags/human-only';
import { siteSettingsKeysOf } from '../release-flags/registry';
import { refreshSiteReleaseCache, writeSiteSettingsFields } from '../release-flags/service';
import { featureOwningFlag } from './catalog';
import {
  changedTargets,
  changeFingerprint,
  changeTargets,
  sameValue,
  snapshotOf,
  storedValue,
  targetsStoredIn,
  withTargets,
  type FeatureChangeInput,
  type FeatureTarget,
  type StoredSettings,
} from './change';
import { coreFindings } from './checks';
import { FeatureCatalogError } from './errors';
import { FeatureCatalogService, type FeatureCatalogDeps, type FeatureInstanceInputs } from './service';
import type { CmsFeatureDescriptor } from './types';

export type FeatureChangeRow = typeof featureChanges.$inferSelect;
export type FeatureChangeSource = FeatureChangeRow['source'];

/** The principal whose authority a change is made with. For an approval, the person who approved. */
export interface FeatureActor {
  readonly type: 'user' | 'api_key';
  readonly userId?: string | null;
  readonly apiKeyId?: string | null;
  /** A signed-in person, not something an agent can hold. */
  readonly human: boolean;
  /** Signed in through a trusted external issuer, not at LumiBase itself. */
  readonly externalIssuer?: boolean;
}

export function featureActorFromAuth(auth: AuthPrincipal | undefined): FeatureActor {
  const apiKey = auth?.type === 'api_key' || Boolean(auth?.apiKeyId);
  return {
    type: apiKey ? 'api_key' : 'user',
    userId: auth?.userId ?? null,
    apiKeyId: auth?.apiKeyId ?? null,
    human: isHumanPrincipal(auth),
    ...(auth?.externalIssuer ? { externalIssuer: true } : {}),
  };
}

/** Who made a change and on whose request. */
export interface FeatureChangeOrigin {
  readonly source: FeatureChangeSource;
  readonly actor: FeatureActor;
  readonly reason?: string | null;
  readonly requestedBy?: { readonly agent?: string | null; readonly userId?: string | null };
  readonly approvalId?: string | null;
}

export interface FeatureApplyInput extends FeatureChangeInput, FeatureChangeOrigin {
  readonly featureKey: string;
  /** From the preflight the caller looked at. Refused if a value it is about has changed since. */
  readonly expectedFingerprint?: string;
}

export interface FeatureChangeResult {
  readonly change: FeatureChangeRow;
  readonly feature: FeatureView;
}

export interface FeatureChangeDeps extends FeatureCatalogDeps {
  readonly cmsVersion?: string | null;
  /** Publishes the settings event. Must not throw. */
  readonly onSettingChange?: (change: { key: string; operation: 'update'; value: unknown }) => void | Promise<void>;
  readonly audit?: (event: 'feature.change_applied' | 'feature.change_rolled_back', metadata: Record<string, unknown>) => Promise<void>;
}

/** One feature's part of a transaction. */
interface Plan {
  readonly feature: CmsFeatureDescriptor;
  readonly targets: readonly FeatureTarget[];
  readonly unknown: readonly string[];
  readonly expectedFingerprint?: string;
  /** The settings the feature's own checks ran against, and what they found. */
  readonly checked?: { readonly settings: StoredSettings; readonly findings: readonly FeatureFinding[] };
  /** The change this one undoes. */
  readonly reverts?: FeatureChangeRow;
}

const HISTORY_TABLE_MISSING = '42P01';
const UNIQUE_VIOLATION = '23505';

const sqlState = (err: unknown): string | undefined => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
};

/** Serialises everything that changes or records features of one site, until the transaction ends. */
export async function lockFeatureChanges(tx: Database, siteId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`feature-change:${siteId}`}, 0))`);
}

/**
 * The only writer of feature switches and config, whoever asks: REST, an
 * approved agent proposal or a rollback. A change is
 *
 *  A. looked at without a lock: the deployment's state and the feature's own
 *     checks, which need connections of their own;
 *  B. decided and written in one transaction, on values read under the site's
 *     lock, together with its history row;
 *  C. announced after the commit: cache, Change Feed, audit.
 */
export class FeatureChangeService extends FeatureCatalogService {
  constructor(protected override readonly deps: FeatureChangeDeps) {
    super(deps);
  }

  async apply(input: FeatureApplyInput): Promise<FeatureChangeResult> {
    const { plan, instance } = await this.planChange(input);
    const [result] = await this.commit([plan], input, instance);
    return result!;
  }

  /** Everything {@link apply} would refuse now, without changing anything. */
  async assertApplicable(input: FeatureApplyInput): Promise<void> {
    const { plan, instance } = await this.planChange(input);
    await this.decide(this.deps.db, plan, input, instance, await this.readSettings(this.deps.db));
  }

  private async planChange(input: FeatureApplyInput): Promise<{ plan: Plan; instance: FeatureInstanceInputs }> {
    const feature = this.feature(input.featureKey);
    const { targets, unknown } = changeTargets(feature, input, this.registry);
    const [instance, before] = await Promise.all([this.instanceInputs(feature), this.readSettings(this.deps.db)]);
    const findings = await this.customFindings(
      feature,
      'preflight',
      snapshotOf(before, instance.release, this.registry),
      snapshotOf(withTargets(before, targets), instance.release, this.registry),
    );
    const plan: Plan = {
      feature,
      targets,
      unknown,
      expectedFingerprint: input.expectedFingerprint,
      checked: { settings: before, findings },
    };
    return { plan, instance };
  }

  /**
   * Site choices from `PUT /release-flags/site`, all or nothing, one history
   * row per feature. No preflight: that route predates it and callers rely on
   * storing a choice whatever state the feature is in. Repeating the stored
   * choice is fine and records nothing.
   */
  async applyFlags(
    flags: Readonly<Record<string, boolean | null>>,
    origin: Omit<FeatureChangeOrigin, 'source'>,
  ): Promise<FeatureChangeResult[]> {
    const byFeature = new Map<CmsFeatureDescriptor, Record<string, boolean | null>>();
    for (const [key, value] of Object.entries(flags)) {
      const feature = featureOwningFlag(this.catalog, key);
      if (!feature) throw new FeatureCatalogError('VALIDATION', `No feature has the release flag "${key}".`);
      byFeature.set(feature, { ...byFeature.get(feature), [key]: value });
    }
    const plans = [...byFeature].map(([feature, own]): Plan => ({ feature, ...changeTargets(feature, { flags: own }, this.registry) }));
    return this.commit(plans, { ...origin, source: 'rest_flags' }, { release: await this.releaseInputs(), facts: null });
  }

  /**
   * Put back what a change replaced, as a new change. Refused when any of its
   * values has moved on since, and possible once per change. The feature's own
   * checks are skipped: they must not keep a site in a state it wants to leave.
   */
  async rollback(changeId: string, origin: FeatureChangeOrigin): Promise<FeatureChangeResult> {
    const { plan, instance } = await this.planRollback(changeId);
    const [result] = await this.commit([plan], origin, instance);
    return result!;
  }

  /** Everything {@link rollback} would refuse now, without changing anything. */
  async assertRollbackPossible(changeId: string, origin: FeatureChangeOrigin): Promise<void> {
    const { plan, instance } = await this.planRollback(changeId);
    await this.decide(this.deps.db, plan, origin, instance, await this.readSettings(this.deps.db));
  }

  private async planRollback(changeId: string): Promise<{ plan: Plan; instance: FeatureInstanceInputs }> {
    const [reverts] = await this.deps.db
      .select()
      .from(featureChanges)
      .where(and(eq(featureChanges.siteId, this.deps.siteId), eq(featureChanges.id, changeId)))
      .limit(1);
    if (!reverts) throw new FeatureCatalogError('CHANGE_NOT_FOUND', 'No feature change has this id.');
    const feature = this.feature(reverts.featureKey);
    const { targets, unknown } = changeTargets(feature, reversal(reverts.targets), this.registry);
    return { plan: { feature, targets, unknown, reverts }, instance: await this.instanceInputs(feature) };
  }

  /**
   * A whole settings object from `POST`/`DELETE /settings`, for a key the
   * catalog manages: `write` stores it, with what it changes about features in
   * the history. No preflight, as that route never had one, but a gate only a
   * person may loosen is guarded here too. `value` absent → the key goes away.
   */
  async writeSettingsObject<T>(
    key: string,
    value: unknown,
    origin: Omit<FeatureChangeOrigin, 'source'>,
    write: (tx: Database) => Promise<T>,
  ): Promise<T> {
    const done = await this.deps.db.transaction(async (transaction) => {
      const tx = transaction as unknown as Database;
      await lockFeatureChanges(tx, this.deps.siteId);
      const before = await this.readSettings(tx, { forUpdate: true });
      const refused = origin.actor.human ? [] : humanOnlyLoosenings(key, before.get(key), value, this.registry);
      if (refused.length > 0) throw humanRequired(refused);
      const result = await write(tx);
      const after = new Map(before).set(key, value);
      const entries = [...this.catalog.values()].flatMap((feature) => {
        const changed = changedTargets(before, targetsStoredIn(feature, key, after, this.registry));
        return changed.length > 0 ? [{ feature, targets: describeTargets(before, changed) }] : [];
      });
      const changes = await this.record(tx, entries, { ...origin, source: 'settings_api' });
      return { result, changes };
    });
    // The route itself clears the cache and publishes the event.
    await this.announce([], done.changes, new Map(), origin.actor);
    return done.result;
  }

  /** History of the site, newest first. `cursor` is the id of the last row already seen. */
  async history(opts: { feature?: string; limit: number; cursor?: string }): Promise<{ changes: FeatureChangeRow[]; nextCursor: string | null }> {
    const rows = await this.deps.db
      .select()
      .from(featureChanges)
      .where(
        and(
          eq(featureChanges.siteId, this.deps.siteId),
          opts.feature === undefined ? undefined : eq(featureChanges.featureKey, opts.feature),
          opts.cursor === undefined ? undefined : lt(featureChanges.id, opts.cursor),
        ),
      )
      .orderBy(desc(featureChanges.id))
      .limit(opts.limit + 1);
    const changes = rows.slice(0, opts.limit);
    return { changes, nextCursor: rows.length > opts.limit ? changes.at(-1)!.id : null };
  }

  private async commit(
    plans: readonly Plan[],
    origin: FeatureChangeOrigin,
    instance: Omit<FeatureInstanceInputs, 'facts'> & { readonly facts: FeatureInstanceInputs['facts'] | null },
  ): Promise<FeatureChangeResult[]> {
    const { db, siteId } = this.deps;
    // Everything in here runs on `tx`: another connection taken while the lock
    // is held could be the one a waiting change is blocking.
    const done = await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Database;
      await lockFeatureChanges(tx, siteId);
      const before = await this.readSettings(tx, { forUpdate: true });
      const accepted: { plan: Plan; targets: FeatureTarget[] }[] = [];
      let after = before;
      for (const plan of plans) {
        const targets = await this.decide(tx, plan, origin, instance, before);
        if (targets.length === 0) continue;
        accepted.push({ plan, targets });
        after = withTargets(after, targets);
      }
      if (accepted.length === 0) return null;

      const written = await writeSiteSettingsFields(tx, siteId, groupTargets(accepted.flatMap((a) => a.targets)));
      const changes = await this.record(
        tx,
        accepted.map(({ plan, targets }) => ({ feature: plan.feature, targets: describeTargets(before, targets), reverts: plan.reverts?.id })),
        origin,
      );
      return { accepted, changes, written, after };
    });
    if (!done) return [];

    await this.announce(done.accepted.map((a) => a.plan.feature), done.changes, done.written, origin.actor);
    const snapshot = snapshotOf(new Map([...done.after, ...done.written]), instance.release, this.registry);
    return done.accepted.map(({ plan }, index) => ({ change: done.changes[index]!, feature: this.view(plan.feature, snapshot) }));
  }

  /** The targets to write for one feature, or a refusal. Binding only when `db` is the transaction holding the lock. */
  private async decide(
    db: Database,
    plan: Plan,
    origin: FeatureChangeOrigin,
    instance: Omit<FeatureInstanceInputs, 'facts'> & { readonly facts: FeatureInstanceInputs['facts'] | null },
    before: StoredSettings,
  ): Promise<FeatureTarget[]> {
    const { feature, targets, unknown, reverts } = plan;
    const { siteId } = this.deps;
    if (reverts) await this.assertRevertible(db, reverts, before, targets);

    const changed = changedTargets(before, targets);
    if (changed.length === 0 && unknown.length === 0) {
      if (origin.source === 'rest_flags') return [];
      throw new FeatureCatalogError('NO_CHANGE', 'The change would not alter any stored value.');
    }
    const stale =
      (plan.checked && targets.some((t) => !sameValue(storedValue(before, t), storedValue(plan.checked!.settings, t)))) ||
      (plan.expectedFingerprint !== undefined &&
        plan.expectedFingerprint !== (await changeFingerprint({ siteId, feature: feature.key, settings: before, targets })));
    if (stale) {
      throw new FeatureCatalogError('STALE_PROPOSAL', 'The feature changed since this change was checked. Preflight again.');
    }
    this.assertAllowed(changed, origin, before);

    if (instance.facts) {
      const findings = [
        ...coreFindings({
          feature,
          catalog: this.catalog,
          phase: 'preflight',
          current: snapshotOf(before, instance.release, this.registry),
          proposed: snapshotOf(withTargets(before, targets), instance.release, this.registry),
          change: { targets, unknown },
          facts: instance.facts,
          agent: origin.source === 'agent_approval',
        }),
        ...(plan.checked?.findings ?? []),
      ];
      if (findings.some((finding) => finding.severity === 'blocker')) {
        throw new FeatureCatalogError('PREFLIGHT_FAILED', 'The change is blocked. See the findings.', { findings });
      }
    }
    return changed;
  }

  private async assertRevertible(db: Database, reverts: FeatureChangeRow, before: StoredSettings, targets: readonly FeatureTarget[]) {
    const [existing] = await db
      .select({ id: featureChanges.id })
      .from(featureChanges)
      .where(and(eq(featureChanges.siteId, this.deps.siteId), eq(featureChanges.revertsChangeId, reverts.id)))
      .limit(1);
    if (existing) throw alreadyRolledBack();
    const moved = targets.filter((target) => {
      const origin = reverts.targets.find((t) => t.type === target.type && targetId(t) === target.id)!;
      return !sameValue(storedValue(before, target), recordedValue(origin, 'after'));
    });
    if (moved.length > 0) {
      throw new FeatureCatalogError('ROLLBACK_CONFLICT', 'A value of this change has been changed again since.', {
        targets: moved.map((target) => target.id),
      });
    }
  }

  /** What decides how closely people watch agents is changed by people. */
  private assertAllowed(changed: readonly FeatureTarget[], origin: FeatureChangeOrigin, before: StoredSettings): void {
    const guarded = changed.filter((t) => (t.type === 'flag' ? t.def.humanOnly === true : !t.config.agentProposable));
    if (origin.source === 'agent_approval' && guarded.length > 0) {
      throw new FeatureCatalogError('HUMAN_ONLY_SWITCH', 'Only a signed-in person may change this. An agent cannot propose it.', {
        targets: guarded.map((target) => target.id),
      });
    }
    if (origin.actor.human) return;
    const after = withTargets(before, changed);
    const refused = [
      // Switching such a flag off stays open to API keys: an emergency script may do it.
      ...[...new Set(changed.map((t) => t.settingsKey))].flatMap((key) =>
        humanOnlyLoosenings(key, before.get(key), after.get(key), this.registry),
      ),
      // Which direction of a number is the loose one is not known, so neither is allowed.
      ...guarded.filter((t) => t.type === 'config').map((t) => t.id),
    ];
    if (refused.length > 0) {
      throw humanRequired(refused);
    }
  }

  /**
   * Append the history rows in the transaction that writes the values: without
   * its history a change does not happen. The two routes that existed before
   * the history table keep working on a database that does not have it yet.
   */
  async record(
    tx: Database,
    entries: readonly { feature: CmsFeatureDescriptor; targets: FeatureChangeTarget[]; reverts?: string }[],
    origin: FeatureChangeOrigin,
  ): Promise<FeatureChangeRow[]> {
    const rows = entries.map(({ feature, targets, reverts }): FeatureChangeRow => ({
      id: uuidv7(),
      siteId: this.deps.siteId,
      featureKey: feature.key,
      kind: reverts ? 'rollback' : 'change',
      source: origin.source,
      targets,
      reason: origin.reason ?? null,
      actorType: origin.actor.type,
      actorUserId: origin.actor.userId ?? null,
      actorApiKeyId: origin.actor.apiKeyId ?? null,
      requestedByAgent: origin.requestedBy?.agent ?? null,
      requestedByUserId: origin.requestedBy?.userId ?? null,
      approvalId: origin.approvalId ?? null,
      revertsChangeId: reverts ?? null,
      descriptorSchemaVersion: feature.schemaVersion,
      cmsVersion: this.deps.cmsVersion ?? null,
      createdAt: this.now(),
    }));
    if (rows.length === 0) return rows;
    try {
      // A savepoint, so a missing table does not abort the values.
      await tx.transaction((savepoint) => savepoint.insert(featureChanges).values(rows));
    } catch (err) {
      const state = sqlState(err);
      if (state === UNIQUE_VIOLATION && rows.some((row) => row.revertsChangeId)) throw alreadyRolledBack();
      const predatesHistory = origin.source === 'rest_flags' || origin.source === 'settings_api';
      if (state !== HISTORY_TABLE_MISSING || !predatesHistory) {
        console.error('[feature-catalog] could not record a feature change', formatSafeError(err));
        throw new FeatureCatalogError('HISTORY_UNAVAILABLE', 'The change could not be recorded, so it was not made.');
      }
      console.warn('[feature-catalog] history table missing; change written without history');
    }
    return rows;
  }

  /** After the commit. The values are right in the database, so nothing here may fail the change. */
  protected async announce(
    features: readonly CmsFeatureDescriptor[],
    changes: readonly FeatureChangeRow[],
    written: ReadonlyMap<string, unknown>,
    actor: FeatureActor,
  ): Promise<void> {
    const { db, siteId, cache, onSettingChange, audit } = this.deps;
    const attempt = async (what: string, run: () => unknown) => {
      try {
        await run();
      } catch (err) {
        console.warn(`[feature-catalog] ${what} failed after a feature change`, formatSafeError(err));
      }
    };
    if (siteSettingsKeysOf(this.registry).some((key) => written.has(key))) {
      await attempt('cache refresh', () => refreshSiteReleaseCache(db, cache, siteId, this.registry));
    }
    for (const key of new Set(features.flatMap((feature) => feature.cacheKeys?.(siteId) ?? []))) {
      await attempt('cache delete', () => cache?.delete(key));
    }
    for (const [key, value] of written) await attempt('event', () => onSettingChange?.({ key, operation: 'update', value }));
    for (const change of changes) {
      await attempt('audit', () =>
        audit?.(change.kind === 'rollback' ? 'feature.change_rolled_back' : 'feature.change_applied', {
          changeId: change.id,
          featureKey: change.featureKey,
          source: change.source,
          ...(actor.externalIssuer ? { externalIssuer: true } : {}),
        }),
      );
    }
  }
}

const humanRequired = (targets: string[]) =>
  new FeatureCatalogError('HUMAN_REQUIRED', 'Only a signed-in person may make this change.', { targets });

const alreadyRolledBack = () => new FeatureCatalogError('ALREADY_ROLLED_BACK', 'This change has already been rolled back.');

const targetId = (target: FeatureChangeTarget) => (target.type === 'flag' ? target.key : target.id);

/** A recorded value as stored: `undefined` when there was none. For a flag that is written as `null`. */
function recordedValue(target: FeatureChangeTarget, side: 'before' | 'after') {
  if (target.type === 'flag') return target[side] ?? undefined;
  return Object.hasOwn(target, side) ? (target[side] as FeatureTarget['value']) : undefined;
}

/** The change that restores the values from before. */
function reversal(targets: readonly FeatureChangeTarget[]): FeatureChangeInput {
  const flags: Record<string, boolean | null> = {};
  const config: Record<string, NonNullable<FeatureTarget['value']> | null> = {};
  const unset: string[] = [];
  for (const target of targets) {
    const value = recordedValue(target, 'before');
    if (target.type === 'flag') flags[target.key] = target.before;
    else if (value === undefined) unset.push(target.id);
    else config[target.id] = value;
  }
  return { flags, config, unset };
}

/** Before and after of each target, for the history. */
export function describeTargets(before: StoredSettings, targets: readonly FeatureTarget[]): FeatureChangeTarget[] {
  return targets.map((target) => {
    const was = storedValue(before, target);
    if (target.type === 'flag') {
      const bool = (value: unknown) => (typeof value === 'boolean' ? value : null);
      return { type: 'flag', key: target.id, before: bool(was), after: bool(target.value) };
    }
    return {
      type: 'config',
      id: target.id,
      settingsKey: target.settingsKey,
      field: target.field,
      ...(was === undefined ? {} : { before: was }),
      ...(target.value === undefined ? {} : { after: target.value }),
    };
  });
}

function groupTargets(targets: readonly FeatureTarget[]) {
  const groups = new Map<string, { set: Record<string, unknown>; cleared: string[] }>();
  for (const { settingsKey, field, value } of targets) {
    let group = groups.get(settingsKey);
    if (!group) groups.set(settingsKey, (group = { set: {}, cleared: [] }));
    if (value === undefined) group.cleared.push(field);
    else group.set[field] = value;
  }
  return groups;
}
