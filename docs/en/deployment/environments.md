---
sourceLang: en
version: 2
lastUpdated: 2026-12-27T17:33:48.079Z
contentHash: 317e79694620b13e
codeVerified: 2026-12-27T17:33:48.079Z
codeVerifiedHash: 317e79694620b13e
codeVerifiedClaims: 28
---

# Environments: local, development, staging, production

A LumiBase deployment is one CMS, one Studio and the services behind them
(PostgreSQL, cache, object storage, optionally search). An **environment** is a
complete, separate copy of that set. This page says what each environment is
for, what must differ between them, and how a new version moves from one to the
next.

You do not need all four. A personal project runs fine with **local** and
**production**. Add **staging** when a failed upgrade would hurt, and
**development** when more than one person merges work.

The hostnames below use `example.com`. Use whatever names you own.

## At a glance

| | Local | Development | Staging | Production |
|---|---|---|---|---|
| Purpose | Write and debug code | Integrate merged work | Rehearse the next release | Serve real users |
| Runs | Your machine | A shared host | Same platform as production | Cloudflare Workers or Docker |
| Version | Your working tree | Tip of your integration branch | The release candidate | A released version |
| Data | Disposable | Disposable | A realistic copy, never live | Live, backed up |
| `LUMIBASE_ENV` | `development` | `staging` | `staging` | `production` |
| `LUMIBASE_DEV_AUTH` | `true` allowed | `false` | `false` | `false` |
| Who can reach it | You | Your team | Your team | Your users |

Every environment has its **own** database, cache, storage bucket, queues and
secrets. Sharing any of them between environments defeats the point: a test
migration or a test webhook then touches live data.

## Local

For writing code. Nothing here is reachable from outside your machine.

```bash
docker compose -f docker/docker-compose.yml up -d
pnpm dev
```

The CMS listens on `http://localhost:1989` and Studio on
`http://localhost:2026`. See [Local development](./local-development.md).

- `LUMIBASE_DEV_AUTH=true` skips sign-in: the CMS accepts unsigned `dev:` tokens.
  It exists for this environment only.
- Data is disposable. Reset it whenever a migration you are writing goes wrong.

## Development

A shared, always-on copy that follows your integration branch. Its job is to
show that merged work still starts and still talks to real services. Expect it
to break; that is what it is for.

- **Deploy on every merge**, automatically. Nobody should have to remember.
- **Use the runtime you find cheapest to keep running.** The Docker stack on a
  small VM is enough, and it runs the scheduled jobs that a constrained
  Workers account may not have room for.
- **Auth is real.** Set `LUMIBASE_DEV_AUTH=false` and `LUMIBASE_ENV=staging`.
  `development` is for your own machine.
- **Data is disposable.** Seed it; do not copy production into it.

On Docker, pin the image to `edge` (built from `main` by
`.github/workflows/docker-publish.yml`) or to an image you build from your own
branch with `docker/docker-compose.build.yml`.

## Staging

A rehearsal of production. It runs the version you are about to release, on
the **same platform** as production, so that what passes here passes there.

- **Same runtime as production.** If production is on Workers, staging is a
  Workers environment; if production is the Docker image, staging is the same
  image. A bug that only exists on one runtime is found here or not at all.
- **Same shape, smaller size.** Same services, same kind of database, the same
  secrets *by name* with different values.
- **Run the upgrade here first.** Apply the release's migrations to staging and
  check the result before production sees them.
- **No real side effects.** Payment, email and webhook integrations point at
  test or sandbox endpoints.

On Cloudflare, an environment is a block in `apps/cms/wrangler.toml` with its
own Worker name, routes, queues and bindings:

```bash
pnpm --filter @lumibase/cms deploy:staging
```

[Shared-domain environments](./shared-domain-environments.md) walks through the
one-time setup, including serving Studio and the API from one hostname.

On Docker, staging is a second deployment of `docker/docker-compose.prod.yml`
with its own `docker/.env`, its own database and its own hostname.

## Production

The environment your users depend on.

- **Run a released version, pinned.** On Docker set `LUMIBASE_VERSION` to an
  exact release; the compose file falls back to `latest` when it is unset, and
  an unpinned image upgrades whenever the container is recreated.
- **`LUMIBASE_ENV=production`.** This turns on the stricter defaults:
  `CORS_ALLOWED_ORIGINS` must list real origins (`*` is rejected), and
  `POST /api/v1/setup/complete` requires a one-time setup token unless
  `LUMIBASE_REQUIRE_SETUP_TOKEN` says otherwise.
- **`LUMIBASE_DEV_AUTH` is never `true`.** `pnpm release:check` fails when the
  production configuration resolves to `true`.
- **Decide who may create organizations.** Leave `LUMIBASE_ALLOW_ORG_SIGNUP`
  unset to keep that to the bootstrap operator, or set it to `true` to let
  signed-in Studio users create their own.
- **Back up before every upgrade** that lists database changes. See
  [Upgrade operations](../operations/upgrades.md).

Platform guides: [Cloudflare](./cloudflare.md), [Docker](./docker.md),
[Kubernetes](./kubernetes-helm.md), [one-click hosts](./one-click.md).

## Keeping non-production private

Development and staging hold unfinished features and test accounts. Nobody
outside your team should be able to open them, and search engines should never
index them.

- **Put an access layer in front of the hostname.** An identity-aware proxy
  (Cloudflare Access, an OAuth proxy, your VPN) or an IP allow-list on the
  reverse proxy. Do this at the edge, in front of both Studio and the API.
- **Give automation its own credential.** CI smoke tests use a service token
  for the access layer, not a person's login.
- **Do not reuse production secrets.** A leaked staging secret must not open
  production. That includes `JWT_SECRET` and every provider key.
- **Do not publish the hostnames.** Keep them out of public docs, sitemaps and
  client-side configuration of your public sites.

For production Studio, [Private admin path](./private-admin-path.md) covers
keeping the admin entry point unadvertised.

## Moving a version through the environments

One version moves forward; nothing is edited in place on the way.

1. **Merge** to the integration branch. Development updates itself.
2. **Cut a release candidate** and deploy it to staging. Run the migrations
   there. On Docker, preview them first without applying anything:

   ```bash
   docker compose -f docker/docker-compose.prod.yml --env-file docker/.env run --rm -e MIGRATION_MODE=preflight cms
   ```

3. **Check staging.** `/health` answers when the process is up; `/health/ready`
   answers 200 only when its dependencies are reachable.
4. **Tag the release** and deploy that exact version to production.
5. **Confirm what is running.** `GET /api/v1/system/version` reports `version`,
   `gitSha`, `buildTime` and `releaseChannel` of the deployed build.

If a step fails, fix it on the branch and start again from step 1. Do not patch
staging or production by hand; the next deploy would silently undo it.

Site configuration follows the same rule: keep it in files and apply the same
manifest to each environment in turn. See
[Multi-tenant deployment topologies](./multi-tenant-topologies.md), section T7.

## Running more than one production instance

Some operators run several production instances from the same code: one per
region, one per customer, or one for internal use next to one for customers.
Each is an environment in the sense above, with its own data and secrets.

- **Upgrade them from the same release.** Give every instance the same version
  rather than letting each drift on its own schedule.
- **Go in order.** Upgrade the instance where a problem costs you least, check
  it, then continue. Section 8.1 of
  [Multi-tenant deployment topologies](./multi-tenant-topologies.md) describes
  wave groups.
- **Detect drift.** Compare `version` from `GET /api/v1/system/version` across
  instances and alert when they disagree for longer than an upgrade takes.
- **Give each instance its own identity.** `apps/cms/wrangler.toml` sets a
  distinct `LUMIBASE_INSTANCE_ID` and `LUMIBASE_RELEASE_CHANNEL` per
  environment; do the same for each instance you add.

## Related

- [Deployment overview](./overview.md)
- [Environment variables](./environment-variables.md)
- [Shared-domain environments](./shared-domain-environments.md)
- [Upgrade operations](../operations/upgrades.md)
