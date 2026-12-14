/**
 * Resource limits for Content Environments (#853 security hardening).
 *
 * Every limit is a PLATFORM ceiling read from the deployment environment
 * (`ENVIRONMENTS_*`, documented in `docs/{en,vi}/deployment/environment-variables.md`).
 * A site may store a lower value in its own settings to tighten a limit for
 * itself, never to raise it — the same rule the decision quota follows
 * (`effectiveDecisionQuota`). The site admin is the principal these limits
 * constrain, so a value they can write must never lift one.
 */

import { and, eq, inArray } from 'drizzle-orm';
import { settings, type Database } from '@lumibase/database';

export interface EnvironmentLimitsEnv {
  ENVIRONMENTS_MAX_PER_SITE?: string;
  ENVIRONMENTS_MAX_PER_ORGANIZATION?: string;
  ENVIRONMENTS_MAX_ITEMS_PER_FORK?: string;
  ENVIRONMENTS_MAX_FILES_PER_FORK?: string;
  ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK?: string;
  ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR?: string;
  ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR?: string;
  ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS?: string;
  ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS?: string;
  ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS?: string;
  ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS?: string;
  ENVIRONMENTS_SYNC_APPLY_MAX_WRITES?: string;
}

export interface EnvironmentLimits {
  /** Non-archived environments per origin site. */
  maxPerSite: number;
  /** Non-archived environments across every site of one organization (each fork provisions a site there). */
  maxPerOrganization: number;
  /** Items one fork may copy (content scope). */
  maxItemsPerFork: number;
  /** File metadata rows one fork copies (all of them, whatever the content scope). */
  maxFilesPerFork: number;
  /** Schema + access + config + folder rows one fork copies in single transactions. */
  maxSchemaRowsPerFork: number;
  /** Environments a site may create per rolling hour (create → delete → create included). */
  forksPerHour: number;
  /**
   * Environments the sites of one organization may create together per
   * rolling hour. The per-site rate alone lets an organization with many sites
   * start `sites × forksPerHour` forks an hour; this bounds the organization.
   */
  forksPerOrganizationPerHour: number;
  /** Promote / merge dry runs in flight per origin site. */
  maxConcurrentDryRuns: number;
  /** Merge runs per environment that keep their undo data. */
  mergeUndoKeepRuns: number;
  /** Days a merge run keeps its undo data. */
  mergeUndoRetentionDays: number;
  /** Days a promote / merge / undo run row is kept at all (history). */
  mergeRunRetentionDays: number;
  /** Writes above which a content promote / merge runs as a background job (202). */
  syncApplyMaxWrites: number;
}

export const DEFAULT_ENVIRONMENT_LIMITS: EnvironmentLimits = {
  maxPerSite: 3,
  maxPerOrganization: 20,
  maxItemsPerFork: 50_000,
  maxFilesPerFork: 100_000,
  maxSchemaRowsPerFork: 20_000,
  forksPerHour: 10,
  forksPerOrganizationPerHour: 30,
  maxConcurrentDryRuns: 2,
  mergeUndoKeepRuns: 20,
  mergeUndoRetentionDays: 30,
  mergeRunRetentionDays: 365,
  syncApplyMaxWrites: 100,
};

function bound(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.warn(`[environments] ignoring ${name}=${raw}; expected an integer in ${min}..${max}`);
    return fallback;
  }
  return value;
}

/** Platform ceilings from the environment; invalid values fall back to the defaults. */
export function environmentLimitsFromEnv(env: EnvironmentLimitsEnv | undefined): EnvironmentLimits {
  const e = env ?? {};
  const d = DEFAULT_ENVIRONMENT_LIMITS;
  const out: EnvironmentLimits = {
    maxPerSite: bound(e.ENVIRONMENTS_MAX_PER_SITE, d.maxPerSite, 1, 100, 'ENVIRONMENTS_MAX_PER_SITE'),
    maxPerOrganization: bound(e.ENVIRONMENTS_MAX_PER_ORGANIZATION, d.maxPerOrganization, 1, 10_000, 'ENVIRONMENTS_MAX_PER_ORGANIZATION'),
    maxItemsPerFork: bound(e.ENVIRONMENTS_MAX_ITEMS_PER_FORK, d.maxItemsPerFork, 1, 1_000_000, 'ENVIRONMENTS_MAX_ITEMS_PER_FORK'),
    maxFilesPerFork: bound(e.ENVIRONMENTS_MAX_FILES_PER_FORK, d.maxFilesPerFork, 1, 10_000_000, 'ENVIRONMENTS_MAX_FILES_PER_FORK'),
    maxSchemaRowsPerFork: bound(e.ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK, d.maxSchemaRowsPerFork, 1, 1_000_000, 'ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK'),
    forksPerHour: bound(e.ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR, d.forksPerHour, 1, 1_000, 'ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR'),
    forksPerOrganizationPerHour: bound(
      e.ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR,
      d.forksPerOrganizationPerHour,
      1,
      10_000,
      'ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR',
    ),
    maxConcurrentDryRuns: bound(e.ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS, d.maxConcurrentDryRuns, 1, 100, 'ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS'),
    mergeUndoKeepRuns: bound(e.ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS, d.mergeUndoKeepRuns, 1, 10_000, 'ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS'),
    mergeUndoRetentionDays: bound(e.ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS, d.mergeUndoRetentionDays, 1, 3_650, 'ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS'),
    mergeRunRetentionDays: bound(e.ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS, d.mergeRunRetentionDays, 1, 36_500, 'ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS'),
    syncApplyMaxWrites: bound(e.ENVIRONMENTS_SYNC_APPLY_MAX_WRITES, d.syncApplyMaxWrites, 0, 2_000, 'ENVIRONMENTS_SYNC_APPLY_MAX_WRITES'),
  };
  // A run row never goes before its undo window closes: undoing reads the row.
  out.mergeRunRetentionDays = Math.max(out.mergeRunRetentionDays, out.mergeUndoRetentionDays);
  return out;
}

/** Site settings that may tighten a platform ceiling (and nothing else). */
export const SITE_LIMIT_SETTINGS = {
  'environments.maxPerSite': 'maxPerSite',
  'environments.maxItemsPerFork': 'maxItemsPerFork',
} as const satisfies Record<string, keyof EnvironmentLimits>;

export type SiteLimitSettingKey = keyof typeof SITE_LIMIT_SETTINGS;

export function isSiteLimitSetting(key: string): key is SiteLimitSettingKey {
  return Object.prototype.hasOwnProperty.call(SITE_LIMIT_SETTINGS, key);
}

/** `5` or `{ value: 5 }` → 5; anything else → null. */
export function limitSettingValue(raw: unknown): number | null {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'object' && raw !== null && typeof (raw as { value?: unknown }).value === 'number'
        ? (raw as { value: number }).value
        : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Validation for a write of a limit setting through any settings writer.
 * Returns an error message, or null when the write may proceed. A value above
 * the platform ceiling is refused instead of silently stored, so the admin
 * learns the ceiling; reads clamp anyway (rows written before this rule).
 */
export function checkLimitSettingWrite(key: string, value: unknown, platform: EnvironmentLimits): string | null {
  if (!isSiteLimitSetting(key)) return null;
  const n = limitSettingValue(value);
  const ceiling = platform[SITE_LIMIT_SETTINGS[key]];
  if (n === null) return `${key} must be a positive integer ({ "value": n }).`;
  if (n > ceiling) return `${key} may only lower the platform limit (${ceiling}).`;
  return null;
}

/** The limits that apply to one site: platform ceilings, tightened by the site's own settings. */
export async function effectiveEnvironmentLimits(db: Pick<Database, 'select'>, siteId: string, platform: EnvironmentLimits): Promise<EnvironmentLimits> {
  const keys = Object.keys(SITE_LIMIT_SETTINGS) as SiteLimitSettingKey[];
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(and(eq(settings.siteId, siteId), inArray(settings.key, keys)));
  const out = { ...platform };
  for (const row of rows) {
    if (!isSiteLimitSetting(row.key)) continue;
    const n = limitSettingValue(row.value);
    const field = SITE_LIMIT_SETTINGS[row.key];
    if (n !== null) out[field] = Math.min(platform[field], n);
  }
  return out;
}
