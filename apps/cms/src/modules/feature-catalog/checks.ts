import type {
  FeatureCheckOutcome,
  FeatureCheckPhase,
  FeatureFinding,
  FeatureFindingSeverity,
  FeatureRuntimeProvider,
  JsonValue,
} from '@lumibase/contracts/feature-catalog';
import type { Database } from '@lumibase/database';
import { formatSafeError } from '@lumibase/contracts/utils';
import { sql } from 'drizzle-orm';
import type { ReleaseFlagState } from '../release-flags/resolver';
import { featureFlagKeys, type FeatureCatalog } from './catalog';
import { changedTargets, storedValue, type FeatureSnapshot, type FeatureTarget } from './change';
import type { CmsFeatureDescriptor, FeatureCheckContext } from './types';

/** What the deployment offers, gathered before any lock is taken. `null` = could not be determined. */
export interface FeatureRequirementFacts {
  readonly pendingMigrations: readonly string[] | null;
  readonly missingEnv: readonly string[];
  readonly providers: ReadonlyMap<FeatureRuntimeProvider, boolean | null>;
}

export function isFeatureEnabled(feature: CmsFeatureDescriptor, flags: ReadonlyMap<string, ReleaseFlagState>): boolean {
  return feature.flag === undefined || flags.get(feature.flag)?.enabled === true;
}

/** Current config values by field id, with the declared default where nothing is stored. */
export function configValues(feature: CmsFeatureDescriptor, snapshot: FeatureSnapshot): Record<string, JsonValue> {
  return Object.fromEntries(
    feature.config.map((field) => {
      const stored = storedValue(snapshot.settings, field);
      return [field.id, stored === undefined ? field.default : stored];
    }),
  );
}

/** The feature's switches as they take effect. */
export function switchValues(feature: CmsFeatureDescriptor, snapshot: FeatureSnapshot): Record<string, boolean> {
  return Object.fromEntries(featureFlagKeys(feature).map((key) => [key, snapshot.flags.get(key)?.enabled === true]));
}

/**
 * The checks every feature gets from its declaration. Pure: the change service
 * runs them again under its lock.
 *
 * What the feature needs (migrations, environment, providers, dependencies)
 * blocks a change only when the change switches something on. Switching off,
 * forgetting a choice or fixing the config must always work, above all when
 * the feature is broken because one of those is missing.
 */
export function coreFindings(args: {
  feature: CmsFeatureDescriptor;
  catalog: FeatureCatalog;
  phase: FeatureCheckPhase;
  current: FeatureSnapshot;
  /** Same as `current` when nothing is being changed. */
  proposed: FeatureSnapshot;
  /** Absent: no change, just the state. */
  change?: { readonly targets: readonly FeatureTarget[]; readonly unknown: readonly string[] };
  facts: FeatureRequirementFacts;
  /** The change comes from an agent. */
  agent?: boolean;
}): FeatureFinding[] {
  const { feature, catalog, phase, current, proposed, change, facts } = args;
  const findings: FeatureFinding[] = [];
  const add = (
    severity: FeatureFindingSeverity,
    code: string,
    check: string,
    message: string,
    rest: Pick<FeatureFinding, 'target' | 'data' | 'remediation'> = {},
  ) => findings.push({ code, severity, message, check: `core.${check}`, ...rest });

  if (change) {
    for (const target of change.unknown) {
      add('blocker', 'UNKNOWN_TARGET', 'targets', 'The feature has no switch or config field with this name.', { target });
    }
    if (change.unknown.length === 0 && changedTargets(current.settings, change.targets).length === 0) {
      add('blocker', 'NO_CHANGE', 'targets', 'The change would not alter any stored value.');
    }
    for (const target of change.targets) {
      const humanOnly = target.type === 'flag' ? target.def.humanOnly === true : !target.config.agentProposable;
      if (args.agent && humanOnly) {
        add('blocker', 'HUMAN_ONLY_SWITCH', 'human', 'Only a signed-in person may change this. An agent cannot propose it.', {
          target: target.id,
          remediation: { actor: 'site_admin', hint: 'Ask a site admin to change it in Studio.' },
        });
      }
      if (target.type !== 'flag') continue;
      if (!target.def.siteToggle) {
        add('blocker', 'FLAG_NOT_SITE_TOGGLE', 'released', 'This switch is not a choice of the site.', { target: target.id });
      }
      const state = proposed.flags.get(target.id)!;
      if (target.value === true && !state.released) {
        add('blocker', 'FLAG_NOT_RELEASED', 'released', 'This deployment has not released the feature.', {
          target: target.id,
          data: { releasedBy: state.releasedBy, stage: state.stage },
          remediation: { actor: 'operator', hint: 'Release the flag with a signed manifest or LUMIBASE_RELEASE_FLAGS.' },
        });
      }
    }
  }

  const enabled = isFeatureEnabled(feature, proposed.flags);
  const flagKeys = featureFlagKeys(feature);
  const switchesOn =
    change !== undefined &&
    (change.targets.some((t) => t.type === 'flag' && t.value === true && !current.flags.get(t.id)!.enabled) ||
      flagKeys.some((key) => proposed.flags.get(key)!.enabled && !current.flags.get(key)!.enabled));
  /** `null`: not worth reporting, the feature stays off. */
  const needSeverity: FeatureFindingSeverity | null =
    phase === 'verify' ? 'blocker' : switchesOn ? 'blocker' : enabled || change === undefined ? 'warning' : null;

  if (needSeverity) {
    for (const { feature: key, reason } of feature.dependsOn) {
      if (isFeatureEnabled(catalog.get(key)!, proposed.flags)) continue;
      add(needSeverity, 'DEPENDENCY_DISABLED', 'dependencies', `The feature "${key}" has to be on first.`, {
        data: { feature: key, reason },
        remediation: { actor: 'agent', hint: `Propose switching on "${key}" first.` },
      });
    }
    const needed = feature.requires.migrations ?? [];
    if (needed.length > 0 && facts.pendingMigrations === null) {
      add('warning', 'MIGRATION_STATE_UNKNOWN', 'migrations', 'The migration state of the database could not be read.');
    }
    const pending = needed.filter((tag) => facts.pendingMigrations?.includes(tag));
    if (pending.length > 0) {
      add(needSeverity, 'MIGRATION_PENDING', 'migrations', 'The database is missing migrations the feature needs.', {
        data: { migrations: pending },
        remediation: { actor: 'operator', hint: 'Apply the pending migrations.' },
      });
    }
    for (const name of feature.requires.providers ?? []) {
      const configured = facts.providers.get(name) ?? null;
      if (configured === true) continue;
      if (configured === null) {
        add('warning', 'PROVIDER_STATE_UNKNOWN', 'providers', `Whether the ${name} provider is configured could not be determined.`, {
          data: { provider: name },
        });
      } else {
        add(needSeverity, 'PROVIDER_MISSING', 'providers', `The ${name} provider is not configured.`, {
          data: { provider: name },
          remediation: { actor: 'operator', hint: `Configure the ${name} provider on the deployment.` },
        });
      }
    }
  }
  for (const { name, when, reason } of feature.requires.env ?? []) {
    if (!facts.missingEnv.includes(name)) continue;
    const severity = needSeverity ?? (when === 'always' ? 'warning' : null);
    if (!severity) continue;
    add(severity, 'ENV_MISSING', 'env', `The environment variable ${name} is not set.`, {
      data: { name, reason },
      remediation: { actor: 'operator', hint: `Set ${name} on the deployment.` },
    });
  }

  if (isFeatureEnabled(feature, current.flags) && !enabled) {
    for (const other of catalog.values()) {
      if (!other.dependsOn.some((d) => d.feature === feature.key) || !isFeatureEnabled(other, proposed.flags)) continue;
      add('warning', 'DEPENDENT_ENABLED', 'dependents', `The feature "${other.key}" is on and needs this one.`, {
        data: { feature: other.key },
      });
    }
  }

  for (const field of feature.config) {
    const stored = storedValue(proposed.settings, field);
    if (stored === undefined) continue;
    const parsed = field.schema.safeParse(stored);
    if (parsed.success) continue;
    const setByChange = change?.targets.some((t) => t.type === 'config' && t.id === field.id);
    add(setByChange || phase === 'verify' ? 'blocker' : 'warning', 'CONFIG_INVALID', 'config', 'The value does not match the schema of the config field.', {
      target: field.id,
      data: { path: (parsed.error.issues[0]?.path ?? []).map(String).join('.') },
      remediation: { actor: 'agent', hint: 'Set a value that matches the schema, or unset the field.' },
    });
  }
  return findings;
}

/** Limits for a feature's own checks, in milliseconds. */
export const CHECK_LIMIT_MS = 2_000;
export const CHECKS_TOTAL_LIMIT_MS = 10_000;

/** A check, or a group of them, ran out of time. */
export class CheckTimeout extends Error {}

const SEVERITY = { fail: 'blocker', warn: 'warning', info: 'info' } as const;

/** A read-only check the engine can run. A feature's `FeatureCheck` is one. */
export interface RunnableCheck<TContext> {
  readonly id: string;
  readonly run: (ctx: TContext & { db: Database }) => Promise<FeatureCheckOutcome>;
}

/**
 * Run checks one after the other. Each gets its own READ ONLY transaction, so
 * one that writes, fails or hangs cannot affect the site or the checks after
 * it: it becomes a `CHECK_ERROR` finding without detail.
 */
export async function runChecks<TContext>(args: {
  checks: readonly RunnableCheck<TContext>[];
  db: Database;
  context: TContext;
  /** Severity of a `CHECK_ERROR` finding. */
  errorSeverity: FeatureFindingSeverity;
  /** Names the owner of the checks in the log. */
  label: string;
  limitMs?: number;
  totalLimitMs?: number;
}): Promise<FeatureFinding[]> {
  const deadline = Date.now() + (args.totalLimitMs ?? CHECKS_TOTAL_LIMIT_MS);
  const findings: FeatureFinding[] = [];
  for (const check of args.checks) {
    try {
      const limit = Math.min(args.limitMs ?? CHECK_LIMIT_MS, deadline - Date.now());
      const outcome = await runReadOnly(args.db, limit, (db) => check.run({ ...args.context, db }));
      if (outcome.status === 'pass') continue;
      const { status, ...finding } = outcome;
      findings.push({ ...finding, severity: SEVERITY[status], check: check.id });
    } catch (err) {
      const reason = err instanceof CheckTimeout ? 'timeout' : 'error';
      console.warn('[feature-catalog] check failed', { feature: args.label, check: check.id, reason, error: formatSafeError(err) });
      findings.push({
        code: 'CHECK_ERROR',
        severity: args.errorSeverity,
        message: 'The check could not be completed.',
        check: check.id,
        data: { reason },
      });
    }
  }
  return findings;
}

/** Run the feature's own checks for a phase. */
export function customFindings(args: {
  feature: CmsFeatureDescriptor;
  db: Database;
  context: Omit<FeatureCheckContext, 'db'>;
  limitMs?: number;
  totalLimitMs?: number;
}): Promise<FeatureFinding[]> {
  const { feature, context, ...rest } = args;
  return runChecks({
    ...rest,
    context,
    checks: feature.checks.filter((check) => check.phases.includes(context.phase)),
    errorSeverity: context.phase === 'verify' ? 'blocker' : 'warning',
    label: feature.key,
  });
}

/**
 * Run reads in a READ ONLY transaction of their own. Rejects with
 * {@link CheckTimeout} after `limitMs`.
 *
 * The limit is enforced three times, for three ways to hang: inside the
 * transaction (a check that never returns; rejecting there rolls back and
 * frees the connection), by `statement_timeout` (a slow query, which would
 * hold up that rollback), and around it all (no free connection).
 */
export async function runReadOnly<T>(db: Database, limitMs: number, run: (tx: Database) => Promise<T>): Promise<T> {
  if (limitMs <= 0) throw new CheckTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new CheckTimeout());
    }, limitMs);
  });
  const work = db.transaction(
    async (tx) => {
      if (expired) throw new CheckTimeout();
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.ceil(limitMs)}`));
      return Promise.race([run(tx as unknown as Database), timeout]);
    },
    { accessMode: 'read only' },
  );
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    // The loser of the race may still reject; nobody is waiting for it.
    work.catch(() => {});
  }
}
