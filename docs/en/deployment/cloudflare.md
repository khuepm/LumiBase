---
version: 5
lastUpdated: 2026-12-30T21:34:26.272Z
sourceLang: en
contentHash: 816b27590504701e
codeVerified: 2026-12-30T21:34:26.272Z
codeVerifiedHash: 816b27590504701e
codeVerifiedClaims: 8
---

# Cloudflare Deployment

This guide covers the Cloudflare deployment used by the monorepo: the CMS API runs as a Worker and the docs app is deployed as a Cloudflare Pages static site.

## Prerequisites

- Node.js 22 or newer.
- `pnpm` matching the root `packageManager` field.
- Wrangler authenticated with an account that can write Workers, Pages, KV, R2, Hyperdrive and Durable Objects.
- Production values for PostgreSQL, Cloudflare Access and CMS JWT secrets.

Check authentication:

```bash
pnpm exec wrangler whoami
```

## CMS Worker

The Worker lives in `apps/cms` and uses `apps/cms/wrangler.toml`.

Create or attach the production bindings before deploying:

```bash
pnpm exec wrangler hyperdrive create lumibase-hyperdrive \
  --connection-string="postgres://user:pass@host:5432/lumibase"

pnpm exec wrangler kv namespace create CONFIG_CACHE
pnpm exec wrangler r2 bucket create lumibase-media
```

Update `apps/cms/wrangler.toml` with the returned IDs. Keep local defaults in the top-level `[vars]` block, and keep staging/production non-sensitive values and bindings in the named `[env.staging]` and `[env.production]` profiles. Do not place production secret values in `wrangler.toml`; store them as Cloudflare secrets:

```bash
cd apps/cms
pnpm exec wrangler secret put JWT_SECRET --env production
pnpm exec wrangler secret put CF_ACCESS_CERTS_URL --env production
pnpm exec wrangler secret put CF_ACCESS_AUDIENCE --env production
```

Run the release guard before deploying. It verifies production is not using dev auth, the development JWT secret is not present, and required secrets exist in CI environment variables or Cloudflare secrets:

```bash
pnpm release:check
```

Build and deploy:

```bash
pnpm --filter @lumibase/cms build:production
pnpm --filter @lumibase/cms deploy:production
```

After deploy, verify:

```bash
curl -fsS https://<worker-host>/health
```

**First-run setup token.** In production the setup wizard requires a one-time
token (#992), so nobody who finds the Worker before you can claim the admin
account. Workers have no startup step to mint and print one, so set your own
before opening the wizard, enter it on the wizard's first screen, and delete it
once setup is done:

```bash
openssl rand -base64 32 | pnpm exec wrangler secret put LUMIBASE_SETUP_TOKEN --env production
# after setup:
pnpm exec wrangler secret delete LUMIBASE_SETUP_TOKEN --env production
```

Without it, `POST /api/v1/setup/complete` answers `503 SETUP_TOKEN_NOT_ISSUED`.
`LUMIBASE_REQUIRE_SETUP_TOKEN=false` turns the gate off on purpose.

## Documentation Site

The docs viewer reads markdown from the root `docs/` directory and builds to `apps/docs/dist`.

```bash
pnpm --filter @lumibase/docs build
pnpm docs:deploy
```

The root deploy script runs:

```bash
wrangler pages deploy apps/docs/dist --project-name lumibase-docs
```

## Production Notes

- Do not deploy production with `LUMIBASE_DEV_AUTH="true"` or the development `JWT_SECRET`; `pnpm release:check` blocks these values before `wrangler deploy`.
- Keep Durable Object migrations in top-level `[[migrations]]` entries in `wrangler.toml`.
- Run database migrations before exposing a new API build if the code depends on schema changes. A tag release does this for you; see [Production database migrations](#production-database-migrations).
- Keep the docs and Worker deploys separate so documentation-only changes do not force an API rollout.

## Production database migrations

A Worker has no startup step, so it cannot migrate its own database the way the Docker entrypoint does. When a `v*` tag is pushed, `release.yml` runs the job `migrate-production-database` after the Docker image is published and before `deploy-cloudflare-worker-cms`. The Worker deploy waits for it, so a release never serves code against an older schema.

The job opens an SSH session to a host that can reach the production PostgreSQL and sends one command, `migrate <version>`. On that host, `scripts/release/production-migrate.sh` is the key's forced command:

1. It pulls `ghcr.io/khuepm/lumibase-cms:<version>` and runs the image's own migrator in `preflight`.
2. When nothing is pending it stops there.
3. Otherwise it writes a `pg_dump` to `BACKUP_DIR` (the newest `BACKUP_KEEP` are kept), runs `apply`, and checks with a second preflight that nothing is left.

Any failure fails the job, and the Worker is not deployed. The database credentials stay on the host, in `/etc/lumibase-migrate/env`; GitHub holds only the key.

### Choose which releases reach production

A tag deploys the hosted CMS only while the repository variable `DEPLOY_PRODUCTION` is `true`. Without it the release still publishes its GitHub Release, Docker image, Helm chart, npm packages, docs, landing page and marketplace site, but runs no migration and deploys neither the Worker nor the Studio. Set the variable before you push the tag of a release that should reach production; its migration job applies everything that earlier releases skipped.

### Set it up

On the migration host, as root:

```bash
useradd --create-home --shell /bin/bash lumibase-migrate
usermod -aG docker lumibase-migrate
install -m 0755 scripts/release/production-migrate.sh /usr/local/bin/lumibase-production-migrate
install -d -m 0700 -o lumibase-migrate -g lumibase-migrate /etc/lumibase-migrate /data/backups/pre-migrate
```

Write `/etc/lumibase-migrate/env` (mode `0600`, owned by `lumibase-migrate`) with `DATABASE_URL` set to the schema owner's connection string. The header of the script lists the optional keys. Then add one line to `~lumibase-migrate/.ssh/authorized_keys`:

```text
command="/usr/local/bin/lumibase-production-migrate",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 AAAA… lumibase-release-migrate
```

In the repository's `production` environment, set three secrets:

| Secret | Value |
| --- | --- |
| `PROD_MIGRATE_SSH_KEY` | The private key of that line |
| `PROD_MIGRATE_SSH_TARGET` | `lumibase-migrate@<host>` |
| `PROD_MIGRATE_SSH_KNOWN_HOSTS` | The host's key, from `ssh-keyscan -t ed25519 <host>`; compare its fingerprint with the host before saving it |

When `CLOUDFLARE_API_TOKEN` is set but one of these secrets is missing, the job fails instead of letting the Worker deploy without its migrations. To run the same step by hand, for example after restoring a backup:

```bash
ssh -i <key> lumibase-migrate@<host> "migrate 2.5.0"
```
