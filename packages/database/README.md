# @lumibase/database

Drizzle ORM schema and migration tooling for LumiBase.

## Layout

- `src/schema.ts` — Single source of truth for all tables. Follows the strict architectural rules in `.cursorrules` (nanoid PKs, `site_id` on every domain table, JSONB for dynamic config).
- `src/client.ts` — `createDb(connectionString)` factory using `drizzle-orm/postgres-js`. Intended to be called from the CMS Worker with `env.HYPERDRIVE.connectionString`.
- `drizzle.config.ts` — drizzle-kit config; reads `DATABASE_URL` from the environment.

## Commands

Run from the repo root:

```bash
pnpm db:generate   # Generate SQL migrations from schema.ts
pnpm db:migrate:preflight # Check DB connectivity, current schema version, and pending migrations
pnpm db:migrate    # Apply migrations to DATABASE_URL
pnpm db:migrate:version # Print the current schema version recorded by Drizzle
pnpm db:studio     # Open Drizzle Studio
pnpm db:snapshot   # Rewrite the Drizzle snapshot from schema.ts
pnpm db:check      # Lint unreleased migrations, check the snapshot and the release manifest
pnpm db:compat     # Run the previous release on this schema and this code on the previous one
```

## Add a migration

1. Change `src/schema/`.
2. Run `pnpm db:generate`. Read the SQL and edit it: use `IF NOT EXISTS`, and add the RLS
   statements for a new table.
3. In `drizzle/meta/_journal.json`, set `when` of the new entry to a value above every earlier one.
   Drizzle uses the current time, which can be lower than the hand-set values, and the runner would
   then skip the migration. The numbers must be contiguous.
4. Run `pnpm db:snapshot`. `drizzle/meta` holds exactly one snapshot, named after the last
   migration. After a merge conflict in it, do not merge by hand: resolve `schema.ts` and the
   journal, then run the command again.
5. Run `pnpm db:check`, and the parity test with a database:
   `DATABASE_URL=… pnpm -F @lumibase/database exec vitest --run schema-parity`.

`schema-drift.json` lists where the SQL and `schema.ts` differ on purpose. Among them are 77
constraints whose names differ. If `db:generate` writes `DROP CONSTRAINT` for one of these, the name
in the SQL is wrong: use the database name, left of the arrow in `schema-drift.json`.


## Migration safety policy

Every committed migration must remain backward-compatible for at least one release window:

- Do not drop a column, table, index, enum value, or constraint while the previous app release can still read or write it.
- Add new columns as nullable or with a safe default first; tighten `NOT NULL` or stricter constraints only after the app no longer writes invalid data.
- Use a separate backfill step when existing rows need new values, and make that backfill restart-safe.
- Defer destructive cleanup, including dropping legacy columns, to the next release after all supported app versions no longer depend on the old shape.
- Release notes for every release must include a `Migrations` section. State whether migrations are present, whether they are backward-compatible, and any operator action required before or after deploy.

### What enforces it

`pnpm db:lint` (part of `db:check`) reads the migrations added since the last release. It passes
only statements it knows to be additive. Every finding names the rule, the line and a way to
rewrite the change. Released migrations are pinned by content hash in `migration-policy.json`:
never edit one, because every database that applied it would refuse to migrate.

When a change cannot be additive, add an Exception to `migration-policy.json`. The fields are
`tag`, `rule`, `statement` (the hash that the lint prints), `reason`, `safeBecause`, `approvedBy`
and `addedIn`. An agent may propose one; the person who merges the PR accepts it. If the previous
release really breaks, set `safeBecause` to `not-safe`, and name the migration in an upgrade note
under `[Unreleased]` in `CHANGELOG.md`. The release manifest then reports `rollingSafe: false`.

The lint does not see:

- the body of a function, or SQL built at run time;
- queue payloads, cached values and settings (Definition of Done, §2f);
- new code that needs a new column while the old schema is still in place (`pnpm db:compat` tests
  the main paths);
- failures that depend on the data, such as duplicates under a new unique index;
- lock time on large tables;
- `migrations/rls-policies.sql`, which is applied by hand. The parity test does not cover it either.

After a release is tagged, `pnpm db:release-baseline <x.y.z>` makes it the version to compare with.

## Preflight and version checks

The migration runner supports read-only checks before applying DDL:

```bash
# Verify DATABASE_URL connectivity, print the current schema version, and list pending migrations.
pnpm db:migrate:preflight

# Alias for automation that expects a dry-run command name.
pnpm db:migrate:dry-run

# Print the schema version recorded in drizzle.__drizzle_migrations.
pnpm db:migrate:version

# Equivalent package-scoped commands.
pnpm --filter @lumibase/database migrate:preflight
pnpm --filter @lumibase/database migrate:version
```

The current version is the latest applied Drizzle migration tag from `drizzle/meta/_journal.json`; `none` means the Drizzle migrations table does not exist yet.

## Environment

Copy `.env.example` to `.env` and set `DATABASE_URL` for local development.

## Seeding access control

`scripts/seed-dev.ts` seeds the default dev site, `system_state`, and the
baseline access-control graph:

- admin policy with `adminAccess=true`, `appAccess=true`, and TFA required;
- administrator role attached to the admin policy;
- studio self-service policy with Studio access but no default system grants;
- public policy with no Studio access and no broad content grants;
- explicit system-collection permissions for schema/access managers;
- read-only sensitive collection permissions for the security manager policy.

Do not seed plaintext API keys or broad public read permissions. Sensitive
system collections such as `system_state`, `audit_log`, `login_attempts`,
`admin_backup_codes`, `scim_tokens`, and `api_keys` tables are
admin/security-only. See `docs/en/features/system-collections-access.md` for
the system collection access contract.
