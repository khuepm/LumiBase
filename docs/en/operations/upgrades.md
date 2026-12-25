---
version: 12
lastUpdated: 2026-12-25T06:44:17.019Z
sourceLang: en
contentHash: 8630d240ee57fe16
codeVerified: 2026-12-25T06:44:17.019Z
codeVerifiedHash: 8630d240ee57fe16
codeVerifiedClaims: 22
---

# Upgrade Operations

This runbook defines the minimum upgrade path for LumiBase deployments on Cloudflare-hosted and Docker self-hosted environments. Treat every upgrade as a change-management event: choose an explicit version, back up data, run migrations intentionally, verify the running app, and keep a bounded rollback plan.

## Versioning policy: fixed-version

LumiBase uses a **fixed-version** operations policy for production upgrades.

- Pin production deployments to an explicit release channel or immutable version instead of tracking an unreviewed moving target.
- Record the current app version, target app version, migration identifier, Docker image digest when applicable, and deploy timestamp in the change ticket.
- Promote versions through environments in order: development, staging, then production.
- Avoid mixing app binaries and database schema versions outside the compatibility window documented by each release note.

## Release channels

Supported release channels are:

| Channel | Meaning | Recommended use |
|---------|---------|-----------------|
| `edge` | Fast-moving preview channel built from the newest accepted changes. | Development and early integration only. |
| `latest` | Current generally recommended release. | Small non-critical deployments that accept automatic patch adoption after review. |
| `X.Y` | Minor release line, for example `1.4`. | Production fleets that want patch updates inside one minor line. |
| `X.Y.Z` | Fully fixed patch release, for example `1.4.2`. | Production environments that require reproducible deploys and explicit change approval. |

Prefer `X.Y.Z` for regulated or high-availability production systems. Use `X.Y` only when the team has an automated staging validation gate for new patch releases.

## Cloudflare-hosted upgrade flow

1. Read the target release notes and identify required environment variable, binding, queue, R2, KV, Hyperdrive, D1/Postgres, and migration changes.
2. Snapshot configuration and secrets metadata without exposing secret values.
3. Run the [backup checklist](#backup-checklist).
4. Deploy the target CMS Worker version to staging first.
5. Run the [migration checklist](#migration-checklist) against staging.
6. Verify the app version endpoint:

   ```bash
   curl -fsS https://<cms-host>/api/v1/system/version
   ```

7. Smoke test authentication, Studio access, collection reads/writes, file operations, flows/webhooks, and realtime if enabled.
8. Promote the same fixed release to production using the approved Cloudflare deployment process.
9. Re-run the version check and production smoke tests.
10. Keep the previous app deployment available until the rollback window closes.

## Docker self-host upgrade flow

1. Review the target release notes and confirm that your compose file, environment variables, volumes, and database version satisfy the target release requirements.
2. Run the [backup checklist](#backup-checklist).
3. Pull the target CMS image:

   ```bash
   docker compose pull cms
   ```

4. Start only the CMS service on the new image:

   ```bash
   docker compose up -d cms
   ```

5. Run the [migration checklist](#migration-checklist).
6. Verify the app version endpoint from the host or load balancer:

   ```bash
   curl -fsS http://localhost:1989/api/v1/system/version
   ```

7. Check container health and logs:

   ```bash
   docker compose ps cms
   docker compose logs --tail=200 cms
   ```

8. Smoke test authentication, Studio access, collection reads/writes, file operations, flows/webhooks, and realtime if enabled.
9. Keep the previous image tag or digest available locally until the rollback window closes.

## In-app Upgrade button

**Settings → Updates → Upgrade this deployment** in Studio runs the flows above
from one button. A running instance cannot replace itself, so the button asks
something outside the process to do it — a deploy hook the operator
configured — and then watches `GET /api/v1/system/version` until the new
version answers ([#898](https://github.com/khuepm/LumiBase/issues/898)).

Only the bootstrap admin sees and uses it, signed in as a person: API keys are
refused. Every request is written to the audit log at instance scope
(`system.upgrade_requested`, `system.upgrade_request_failed`).

**Flow.**

1. **Preflight** (`GET /api/v1/system/upgrade/preflight`): the running version,
   the latest release on the configured channel (read from the public
   `releases.json`), the minimum version that can upgrade to it directly,
   migrations of the running version that are not applied, the release's
   migration warning, who runs migrations, and whether a hook is configured.
   Every check must pass.
2. **Confirm**: the admin confirms a current database backup
   (`backupAcknowledged: true` is required).
3. **Request** (`POST /api/v1/system/upgrade`): the hook is called once per
   target version. Asking again for the same version returns the recorded
   request without calling the hook again; a failed request — or one with no
   answer after 30 minutes — is retried only with `retry: true`.
4. **Progress**: Studio polls the version endpoint. The request becomes
   `completed` when the deployment reports the target version. After 30
   minutes without it, Studio shows the rollback instruction: redeploy the
   previous version, and restore the backup if migrations ran (see
   [Rollback app](#rollback-app)).

**Configuration** (environment only; nothing is editable from Studio):

| Variable | Purpose |
|---|---|
| `LUMIBASE_UPGRADE_PROVIDER` | `webhook` to enable the button; default `none` (Studio shows the checks and this guide). |
| `LUMIBASE_UPGRADE_WEBHOOK_URL` | Where the request is sent: a CI relay, an updater service next to the container, or the LumiBase control plane for hosted instances. |
| `LUMIBASE_UPGRADE_WEBHOOK_SECRET` | HMAC key the receiver uses to check the request. |
| `LUMIBASE_RELEASES_URL` | Release manifest; default `https://docs.lumibase.dev/releases.json`. |
| `LUMIBASE_UPGRADE_CHANNEL` | `stable` (default) or `edge`. |
| `LUMIBASE_MIGRATIONS_RUNNER` | `startup` or `pipeline`; see below. |

**Webhook contract.** A `POST` with this JSON body:

```json
{
  "event": "lumibase.upgrade.requested",
  "requestId": "…",
  "fromVersion": "2.2.0",
  "targetVersion": "2.3.0",
  "channel": "stable",
  "instanceId": "lumibase-production",
  "runtime": "docker",
  "migrationsRunner": "startup",
  "requestedAt": "2026-12-02T10:00:00.000Z"
}
```

It carries the headers `X-LumiBase-Event`, `X-LumiBase-Timestamp` (Unix
seconds) and `X-LumiBase-Signature: sha256=<hex>`, an HMAC-SHA256 of
`<timestamp>.<raw body>` keyed by `LUMIBASE_UPGRADE_WEBHOOK_SECRET`. The
receiver must check the signature and refuse timestamps older than a few
minutes. Any `2xx` means accepted; the body may carry
`{ "reference": "<run id>" }`, which Studio shows. Redirects are refused.

**Who runs migrations.** The button follows the deployment mode:

- **Docker / self-hosted** (`startup`, the default): the new image applies
  migrations when it starts (the container entrypoint runs the migration
  runner before the server). The receiver only pulls and restarts the image —
  for example an updater service next to the container. Never give the CMS
  container the Docker socket.
- **Cloudflare Workers** (`pipeline`, the default there): the receiver is the
  operator's CI, which runs `pnpm db:migrate` and then `wrangler deploy`, as in
  the [Cloudflare-hosted upgrade flow](#cloudflare-hosted-upgrade-flow). The
  CMS does not hold a Cloudflare deploy token: the webhook secret can only ask
  for an upgrade, not replace the running code.
- **LumiBase-operated**: the hook is the control plane, which rolls the version
  the same way.

## Backup checklist

Before any upgrade, capture enough state to restore service outside the application rollback path:

- Database logical backup, plus a restore test for production-critical datasets.
- Object storage backup or versioned snapshot for uploaded files and generated assets.
- Exported LumiBase configuration for collections, fields, roles, policies, permissions, flows, webhooks, and extensions.
- Environment variable inventory and platform binding inventory.
- Current app version and target app version.
- Current Docker image tag and digest for self-hosted installs.
- Current Cloudflare Worker deployment ID for Cloudflare-hosted installs.
- Migration history table contents and pending migration list.
- Recent application logs and metrics baseline.

## Migration checklist

Run migrations deliberately and verify both schema and application behavior:

- Read release notes for destructive, long-running, or manual migrations.
- Confirm database backups completed and can be restored.
- Confirm no unexpected pending migrations exist before starting.
- Run migrations in staging before production.
- For production, schedule a maintenance window if the migration changes large tables, indexes, constraints, permissions, or tenant-scoped data.
- Apply migrations with the same application version that will serve traffic.
- Verify migration history after completion.
- If the deployment uses the RLS backstop, re-apply `packages/database/migrations/rls-policies.sql` as the database owner after the migrations (`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f packages/database/migrations/rls-policies.sql`). The file is idempotent. Then verify the policies as in the "Database Security" section of `DEPLOYMENT-CHECKLIST.md`. Deployments that applied the file before B125 must re-apply it: the old version had only restrictive policies, so the non-superuser app role saw no rows. The policies only enforce anything with `LUMIBASE_DB_RLS=enforce` and a NOBYPASSRLS app role (opt-in, B130). Turning it on needs no migration or backfill: create the app and system roles, set `DATABASE_SYSTEM_URL` (or bind `HYPERDRIVE_SYSTEM`) and the flag, as in [Request-path RLS scope](../features/rls-request-scope.md). To roll back, set `LUMIBASE_DB_RLS=off` and point the app back at a role that bypasses RLS. Default deployments need nothing; with the flag off `withRls` no longer runs its old per-request `set_config` statement.
- Smoke test core reads and writes for at least one representative site tenant.
- Keep a record of migration IDs applied during the upgrade.

## Upgrading to 1.0

`1.0.0` is the first release that carries a semver stability guarantee (see the [versioning policy](#) in the README). Because it freezes the public surface, the path onto it depends on the version you start from. Read this section end to end before you begin — some source versions upgrade in place, others require an intermediate stop, and one range cannot be migrated forward at all.

### Supported upgrade sources

| From | Path to 1.0.0 | Notes |
|------|---------------|-------|
| `0.18.x` – `0.26.x`, `1.0.0-rc.x` | Direct. | Table prefix and RBAC model already match 1.0. Run the [migration checklist](#migration-checklist) and the [0017 preflight](#preflight-for-migration-0017); no other manual data step. Migrations in this range add tables, columns and indexes (`IF NOT EXISTS`) and never drop or rename a table or column. Three change constraints: `0012` adds `CHECK` constraints (see [rollback](#rollback-from-10)), `0013` drops `NOT NULL` from `lumibase_flow_runs.flow_id` and `started_at`, and `0017` adds a unique index that can fail on existing data. |
| `0.6.x` – `0.17.x` | Direct, **with the RBAC post-check below**. | Schema migrations are cumulative and idempotent. Migration `0088` moves the role flags into policies; the one manual verification is its post-check (see [RBAC role→policy backfill](#rbac-rolepolicy-backfill)). |
| Before `0.17.0` (unprefixed tables) | **Not supported as an in-place upgrade.** | The `0.17.x` table-prefix change is fresh-install-only. Instances created before `0.17.0` must export their data (collections, items, files, roles/policies/permissions, flows, webhooks) and re-import into a fresh `1.0.0` install. There is no forward migration for the unprefixed schema. |
| Before `0.6.0` | Via an intermediate `0.17.x` – `0.26.x` release first. | Upgrade to a recent `0.x` (which applies the RBAC backfill and any prefix handling), verify, then upgrade to `1.0.0`. Do not skip directly. |

Determine your current version from `/api/v1/system/version` before choosing a row.

### RBAC role→policy backfill

Since migration `0088_role_flag_policies` (#358), **policies** are the only source of `admin_access` and `app_access` for the permission evaluator. Instances that predate the policy model stored these as flags on **roles**; the migration gives every flagged role one flag-only managed policy (`lumibase_policies.managed_role_id`) with the exact same values, and two database triggers keep it in step with the role from then on. There is no manual backfill step any more, and role flag columns are never mutated.

Policies made by the earlier manual backfill (`legacy_role_flags_<role_key>_<role_id>`) are adopted as the managed policy when still pristine; an edited one stays an ordinary policy. Full contract: [Role Flag to Policy Flag Migration](../features/role-policy-flag-migration.md).

The bundled script is now a check and a repair (repair also runs the post-check and exits non-zero if it fails):

```bash
DATABASE_URL=postgresql://... pnpm --filter @lumibase/database backfill:role-policies verify   # post-check only
DATABASE_URL=postgresql://... pnpm --filter @lumibase/database backfill:role-policies          # repair + verify
```

After the upgrade the post-check must return **zero rows** — every flagged role has a managed policy with the same flags and no guard, and no unflagged role has one. The SQL is in [§5 of the migration doc](../features/role-policy-flag-migration.md#5-verification-checklist). A row means the triggers were bypassed (disabled, or rows restored by hand); the repair fixes it.

Then confirm effective access is unchanged: a legacy admin role is still admin, a legacy app-only role can still enter Studio, and a role without app access still cannot. This path — pre-policy role shapes → managed policies → zero-row post-check → a deleted policy comes back → repair converges — runs in CI in `apps/cms/src/__tests__/upgrade-path.e2e.test.ts` (the `e2e-golden-path` job), so a green build is the release-gate evidence. Role flag columns stay for one more minor; they drop in Phase E.

### Preflight for migration 0017

`0017_one_active_run_per_goal` adds the unique index `agent_runs_one_active_per_goal_idx`: at most one agent run per goal in `queued` or `running`. If your data already holds a goal with two such runs, index creation aborts and the migration stops. Run this before upgrading; it must return no rows:

```sql
SELECT site_id, goal_id, count(*), array_agg(id) AS run_ids
FROM lumibase_agent_runs
WHERE status IN ('queued', 'running')
GROUP BY site_id, goal_id
HAVING count(*) > 1;
```

For each group, keep the newest run and settle the others as `cancelled` with an `error` that names the reason. Do not delete them: a run that was `running` may have changed content, and its tool calls are the only record of what it did. The migration file carries the exact `UPDATE`.

### Rollback from 1.0

- **Application:** roll back to the previous `0.26.x` or `1.0.0-rc.x` deployment per [rollback app](#rollback-app). Migrations from `0.18.x` to `1.0.0` add tables, columns and indexes, so that app version ignores what it does not know about. Do not go below `0.26.0`: from migration `0013` on, AI chat runs are stored in `lumibase_flow_runs` with a null `flow_id`, which earlier releases were not built to read.
- **The two constraints to know about:** migration `0012_public_role_least_privilege` adds `CHECK` constraints — `roles_public_least_privilege` on `lumibase_roles` (`system_key = 'public'` ⇒ `admin_access` and `app_access` both false) and `policies_public_least_privilege` on `lumibase_policies` (`key = 'public'` ⇒ those two plus `enforce_tfa` false). An elevation flag on the anonymous realm is an unauthenticated admin bypass, so it is pinned in the database rather than only in the service layer. They reject writes, they delete nothing, and a rollback has nothing to undo: the public role ships *with* `0.25.0`, so no earlier release created one to violate them. Two consequences worth knowing:
  - Postgres validates a `CHECK` against existing rows when it is added, so if an operator hand-created a policy keyed `public` with elevated flags before upgrading, the migration **fails** rather than silently relaxing. Clear the flags on that row, then re-run.
  - A rolled-back app version that tries to grant the public role elevated access gets a constraint violation instead of succeeding. That is the constraint working, not a rollback defect.
- **RBAC role flags:** role flag columns are untouched, so an app rollback keeps access. Do not delete managed policies while the current version serves; to undo migration `0088` itself see [§6 Rollback](../features/role-policy-flag-migration.md#6-rollback).
- **Pre-0.17 re-import path:** there is no rollback to the old unprefixed schema; keep the source instance running read-only until the 1.0 install is verified.

## Rolling window

While a rollout runs, and after an app rollback, two versions of LumiBase use one database, one cache and one queue. LumiBase supports this for **two adjacent releases only** (N and N−1). To skip releases, stop the old version first.

| Shared state | How old and new code stay compatible | Checked by CI |
|---|---|---|
| Database schema | A release only adds to the schema. What the previous release still uses is removed one release later. | **Yes.** `pnpm db:lint` refuses a migration that is not additive, and `pnpm db:compat` runs the previous release on the new schema and the new code on the previous schema. |
| Migration runner | A runner accepts a database that a newer release has already migrated (2.7.0 and later). | **Yes** |
| Realtime messages | Each message carries a version. A replica ignores a version it does not know. | Existing tests |
| Release flags | A replica ignores a flag it does not know. | Existing tests |
| Queue jobs | Jobs carry no version. A Docker replica of the old version **drops** a job whose name it does not know and counts it as done. On Cloudflare the message is retried and then goes to the dead-letter queue, and an unknown field is removed. | **No** |
| Cache | A replica trusts a cached value whatever version wrote it. A value of the wrong shape lasts until it expires. | **No** |
| Settings | Some settings readers reject a value that has an unknown field and use the defaults. | **No** |
| Scheduled tasks | Any replica may run a scheduled task. During the rollout that can be an old one. | **No** |

For the rows marked **No**, compatibility depends on the rules contributors follow, not on a gate. Two things reduce the exposure: do not turn on a new feature until every replica runs the new version, and keep the rollout short.

`pnpm db:compat` covers setup, sign-in, creating a collection, writing, publishing and reading items, and isolation between two sites. It does not cover flows, agent runs, forms, workers, Studio, the container images or Cloudflare Workers. The two versions run one after the other in that check, not at the same time.

`packages/database/migrations/rls-policies.sql` is applied by hand and is not a migration. No check described here covers it. Before you re-apply it while an older version still serves traffic, read the changes to that file.

### Agent runbook

| Task | How |
|---|---|
| Discover | In the repository, `pnpm db:check --json` prints what upgrading from the last release does to the schema. |
| Preflight | Use the `preflightUpgrade` skill, or `GET /api/v1/system/upgrade/preflight`. Read `migrationWarning`, `schema`, `migrations.pending` and `migrations.databaseAhead`. |
| Enable or disable | There is no switch. The only way past the lint is an Exception in `packages/database/migration-policy.json`, which a person reviews and merges. |
| Modify | Run `pnpm db:snapshot` after a schema change. An agent may propose an Exception in a pull request. |
| Upgrade | Follow the upgrade flow for your deployment above. |
| Verify | Read `/api/v1/system/version` and the preflight again. In the repository, run `pnpm db:check`, and `pnpm db:compat` when Postgres and Redis are available. |
| Roll back | See [Rollback app](#rollback-app). `schema.rollbackTo` names the release the app can return to. |

- `schema.rollingSafe: false` means that a migration of the target release breaks the previous one. Stop the old version before you upgrade, and plan a database restore instead of an app rollback. `schema.exceptions` gives the reasons.
- The preflight runs on the version you upgrade **from**, and `schema` exists from 2.8.0 on. When you upgrade from 2.7.x, read `migrationWarning` and the release notes.
- `migrations.databaseAhead: true` means that a newer release has already migrated this database, for example after an app rollback. The in-app Upgrade button does not work in that state. Upgrade by hand.

## Rollback app

Application rollback means routing traffic back to the previous app deployment while keeping the database at its current post-upgrade state unless a separate database restore is approved.

- Cloudflare-hosted: roll back to the previous Worker deployment or redeploy the previous fixed version.
- Docker self-host: start the previous fixed image tag or digest.
- After rollback, verify `/api/v1/system/version` and run smoke tests.
- Confirm the previous app version is compatible with the current database schema before keeping it in service.

### The migration runner of the older version

The older version runs its own migration step when it starts, on a database that holds newer migrations than it knows.

- **Rolling back to 2.7.0 or later:** nothing to set. The runner sees that its whole history is applied and that only newer migrations follow, prints `Database is ahead of this build by N migration(s)`, applies nothing and exits 0. A history that differs in any other way is still refused.
- **Rolling back to 2.6.x or earlier:** turn the migration step off first. Those runners refuse every migration they do not know, so the container stops after five attempts with `this database carries a migration history that is not in the local journal`. That message also tells you to drop and recreate the database. **Do not do that in a rollback: the database is healthy.** Do not use `FORCE_MIGRATE=true` either; it also turns off the check for a genuinely foreign history.

| Deployment | Rolling back to 2.6.x or earlier |
|---|---|
| Docker, Compose | Set `SKIP_MIGRATIONS=true` in the environment of the `cms` container (and of a separate worker container) together with the old image tag. In Compose it goes under `environment:` of the service; a line in `.env` alone does not reach the container. |
| Helm | Do not use `helm rollback`: it restores the old values, whose migration step fails. Run `helm upgrade` with the old chart version and `--set migrations.mode=none`. See [Kubernetes (Helm chart)](../deployment/kubernetes-helm.md#rolling-back). |
| Cloudflare Workers | Roll back the Worker only. A Worker runs no migrations at startup; do not run `pnpm db:migrate` from the old checkout. |

Remove the setting when you upgrade again, or the new version starts without its migrations.

## Rollback Docker image

Use immutable tags or digests when possible:

```bash
# Example: pin the compose file or override to the previous image first, then restart cms.
docker compose up -d cms
curl -fsS http://localhost:1989/api/v1/system/version
```

If the previous image is not available locally, pull the exact previous tag or digest before restarting:

```bash
docker compose pull cms
docker compose up -d cms
```

Going back to 2.6.x or earlier needs `SKIP_MIGRATIONS=true` on the container, see [The migration runner of the older version](#the-migration-runner-of-the-older-version).

Do not roll back to `latest` blindly; update the compose image reference to the intended `X.Y.Z` tag or digest first.

## Rollback database limits

Database rollback is limited and higher risk than application rollback.

- LumiBase does not assume every migration is reversible.
- Downgrade migrations may not exist for destructive schema changes, data rewrites, backfills, or permission model changes.
- Restoring a database backup can discard writes created after the backup timestamp.
- Restoring only the database without matching object storage and configuration exports can create inconsistent state.
- Database restore must be treated as a disaster-recovery action with explicit approval, a write freeze, and a post-restore consistency check.
- Prefer forward fixes when the upgraded database is healthy and only application behavior needs correction.
