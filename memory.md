# LumiBase agent memory

## Package manager / TypeScript

- Use **pnpm** (`pnpm-lock.yaml` present). Never yarn/npm for installs.
- Project is TypeScript throughout — keep it that way.

## Decisions / recurring notes

- **High-load Phase 0 baseline (2026-08-02):** Worktree `oak-maxwell` is directly based on `main` at `a4577374`. Baseline uses a dedicated `lumibase_baseline` database on host port `55432` because an unrelated `directus_postgres` container owns `5432`; do not stop that container. k6 runs from `grafana/k6` Docker image. Dataset seed is `apps/cms/k6/seed.ts` (2 sites, 5 collections/site, 500k primary-site items, 100 pages/site). Results/config live under `.kiro/specs/high-load-cache-readiness/baseline/2026-08-02/`.

- **Studio setup-state gate (2026-07-28):** When `GET /api/v1/setup/state` fails, `SetupStateGate` / `AdminReadyGate` must show a stable unreachable alert and only retry on explicit "Try again". Do not `refetchOnWindowFocus` / `refetchOnReconnect` while errored (`staleTime: 0` made focus feel like continuous refresh). TanStack Query can flip an errored query (no cached data) back to `pending` during manual `refetch()` — use a sticky `hasFailed` latch (`shouldShowSetupStateError`) so the alert is not replaced by the full-page spinner. Shared hook: `apps/studio/src/modules/setup/use-setup-state-query.ts`.
- **Production outage (2026-07-28):** `studio.lumibase.dev` SPA loads, but CMS `api.lumibase.dev` returns 500 on `/api/v1/setup/state` and `/health/ready` is 503 (likely Hyperdrive/Postgres). Studio unreachable UI is expected until API is healthy. Production Studio bundle may also lack inlined `VITE_API_URL` (optional chaining on `import.meta.env?.VITE_API_URL`).

## PR #303 (2026-07-28)

- Dependabot minor-and-patch group was `CONFLICTING` after #305 (`eslint-config-next` 16.2.12) and again after #316; Dependabot closed #303 during rebase.
- Resolution via #318 (`cursor/resolve-dependabot-303-20f4`): merge `main`, keep bumps, regen lockfile, bump `pnpm.overrides.postcss` to `^8.5.24`.
- Landing lint: `eslint-config-next@16` + eslintrc → circular JSON; migrate `apps/landing` to flat `eslint.config.mjs` (same pattern as consumer).

## Dependency PRs (2026-12-14)

- **Hono 5 (#1229):** `apps/cms` is on `hono ^5.0.1`. `c.req.json()` returns `unknown` — pass the body type (`c.req.json<T>()`) or parse with Zod before reading fields. Starters and examples are still on `hono ^4`.
- **Scaffold smoke only runs when `packages/create-lumibase` changes**, so an advisory in a starter's dependency graph stays invisible on `main` until a PR touches that package (how #1228 went red on `css-what`; fixed by the template override in #1236). Starters do not inherit the root overrides: add `overrides` + `pnpm.overrides` in the template's `package.json.hbs`.
- **macOS pre-commit:** the docs-drift fixture tests (`scripts/__tests__`) fail when `TMPDIR` is the `/var/...` symlink, because the scripts' main-module guard compares it with the `/private/var/...` realpath. Commit with `TMPDIR="$(cd "$TMPDIR" && pwd -P)/"`. Studio tests with 5 s timeouts also flake under heavy load; retry.
- `tsc --noEmit` in `apps/cms` runs out of memory at the default heap locally; use `NODE_OPTIONS=--max-old-space-size=8192`.
- `gh` must run as `khuepm` (`gh auth switch -u khuepm`); the default active account on this machine is `khuepham-tp`.
