/**
 * Guard against applying a squashed migration history onto a database that
 * was migrated with the pre-squash history.
 *
 * Background: the legacy 39-migration history was squashed into a single
 * `0000_lumibase_init` (greenfield, no upgrade path — see ADR-010). Drizzle's
 * migrator only compares timestamps (`when` vs the last `created_at` row in
 * `drizzle.__drizzle_migrations`), so on a database carrying the old history
 * it would happily apply the init on top of the legacy tables: plain
 * `CREATE TABLE` statements either fail ("relation already exists") or —
 * worse — succeed alongside the old un-prefixed tables, stranding the data in
 * tables the app no longer reads.
 *
 * Detection: every applied migration is recorded with the SHA-256 hash of its
 * SQL file. If the database has applied rows whose hashes do not exist in the
 * local journal, the database was migrated from a history this checkout no
 * longer contains.
 *
 * One such database is healthy: the one a newer release has already migrated.
 * It holds this build's whole history plus later migrations, which is what an
 * old pod restarted during a rolling upgrade, or an app rolled back to its
 * previous version, finds. `classifyHistory` tells the two apart.
 */

export interface LocalMigrationLike {
  tag: string;
  hash: string;
  /** Journal `when`. Without it an unknown applied row is never "ahead". */
  when?: number;
}

export interface AppliedMigrationLike {
  hash: string;
  /** `created_at` as a number: the journal `when` Drizzle recorded. */
  createdAt?: number;
}

export type HistoryState =
  /** Every applied migration is bundled (fresh and not-yet-current databases included). */
  | { kind: 'in-sync' }
  /** This build's whole history is applied, followed by `aheadBy` newer migrations. */
  | { kind: 'database-ahead'; aheadBy: number; lastLocalTag: string }
  | ({ kind: 'foreign' } & HistoryMismatch);

export interface HistoryMismatch {
  /** Number of applied migrations recorded in the database. */
  appliedCount: number;
  /** Applied hashes with no matching local migration file. */
  unknownHashes: string[];
}

/**
 * Compare the applied migrations with the bundled journal.
 *
 * `database-ahead` needs all of: an applied hash this build does not bundle,
 * every bundled hash applied, and every unknown row newer than the last
 * bundled migration. Anything else unknown is `foreign`: diverged branches
 * (something bundled is missing), a pre-squash history or an edited migration
 * file (an unknown row at or before the last bundled one).
 */
export function classifyHistory(
  local: readonly LocalMigrationLike[],
  applied: readonly AppliedMigrationLike[],
): HistoryState {
  const localHashes = new Set(local.map((migration) => migration.hash));
  const unknown = applied.filter((migration) => !localHashes.has(migration.hash));
  if (unknown.length === 0) {
    return { kind: 'in-sync' };
  }

  const appliedHashes = new Set(applied.map((migration) => migration.hash));
  const last = local.at(-1);
  const lastWhen = last?.when;
  if (
    last &&
    lastWhen !== undefined &&
    local.every((migration) => appliedHashes.has(migration.hash)) &&
    unknown.every((migration) => migration.createdAt !== undefined && migration.createdAt > lastWhen)
  ) {
    return { kind: 'database-ahead', aheadBy: unknown.length, lastLocalTag: last.tag };
  }

  return {
    kind: 'foreign',
    appliedCount: applied.length,
    unknownHashes: unknown.map((migration) => migration.hash),
  };
}

/**
 * Returns a mismatch descriptor when the database carries a foreign migration
 * history, or `null` when it is safe to run this build's migrator (fresh
 * database, every applied hash bundled, or a database that is simply ahead).
 */
export function detectHistoryMismatch(
  local: readonly LocalMigrationLike[],
  applied: readonly AppliedMigrationLike[],
): HistoryMismatch | null {
  const state = classifyHistory(local, applied);
  return state.kind === 'foreign'
    ? { appliedCount: state.appliedCount, unknownHashes: state.unknownHashes }
    : null;
}

/** What the runner prints instead of applying when the database is ahead. */
export function formatDatabaseAhead(state: { aheadBy: number; lastLocalTag: string }): string {
  return (
    `[migrate] Database is ahead of this build by ${state.aheadBy} migration(s) ` +
    `(this build ends at ${state.lastLocalTag}). Nothing to apply. ` +
    'This is expected during a rolling upgrade or an app rollback.'
  );
}

/** Human-readable refusal message for a detected mismatch. */
export function formatHistoryMismatchError(mismatch: HistoryMismatch): string {
  return [
    `[migrate] ERROR: this database carries a migration history that is not in the local journal`,
    `[migrate] (${mismatch.unknownHashes.length} of ${mismatch.appliedCount} applied migrations are unknown to this checkout).`,
    '[migrate] The schema was rebuilt greenfield (0000_lumibase_init) with no upgrade path — see ADR-010.',
    '[migrate] Drop and recreate the database first:',
    '[migrate]   docker compose -f docker/docker-compose.yml down -v   # removes the pgdata volume',
    '[migrate]   # or: DROP DATABASE <name>; CREATE DATABASE <name>;',
    '[migrate] To bypass at your own risk, re-run with FORCE_MIGRATE=true.',
  ].join('\n');
}
