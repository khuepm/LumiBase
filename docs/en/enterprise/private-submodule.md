---
version: 3
lastUpdated: 2026-12-03T17:03:57.222Z
sourceLang: en
contentHash: 6b2ad9d4f0c69bc4
codeVerified: 2026-12-03T17:03:57.222Z
codeVerifiedHash: 6b2ad9d4f0c69bc4
codeVerifiedClaims: 8
---

# Private enterprise app via git submodule

This guide is a **recipe** for mounting a private-only app into the public
monorepo as a git submodule: its source lives in a separate private repo, and
the public repo only ever stores a commit pointer — never the source. The
examples call the app `apps/enterprise/` and the package `@lumibase/enterprise`;
use your own names.

> Why submodule (not a private npm registry)? The `@lumibase/*` packages are
> `private: true` and consumed via `workspace:*`. A submodule keeps that intact:
> when checked out, the private app is just another `apps/*` workspace.

## As configured in this repo

**No private app is mounted in this repository.** There is no `apps/enterprise`
submodule pointer: it was removed in commit `73ecf25f` (2026-07-29). The
submodules declared in `.gitmodules` today are `extensions` and
`apps/marketplace`; neither is an enterprise app, and the sections below do not
describe them.

A downstream deployment that adds its own code does not need a submodule in
this repository. It composes the CMS from outside, in its own repository, and
depends on this one:

- `@lumibase/cms` exports composable entry points in `apps/cms/package.json`:
  `@lumibase/cms/app` (the Hono app), `@lumibase/cms/cloudflare` (the Workers
  handler and Durable Object classes), `@lumibase/cms/node`
  (`startNodeServer()`, which starts nothing on import) and
  `@lumibase/cms/platform`.
- `@lumibase/cms/platform` (`apps/cms/src/platform/index.ts`) exports
  `registerPlatformSeams()`. The deployment's own entry file calls it once, at
  module scope and before the first request, with its seam implementations
  (`entitlements`, `usage`, `externalActions`), then exports the Workers handler
  or calls `startNodeServer()`. Seams it does not register run on the built-in
  defaults; the built-in entries (`apps/cms/src/cloudflare.ts`,
  `apps/cms/src/serve.ts`) never register anything.
- The contracts those implementations satisfy are in `@lumibase/contracts/platform`.

Full reference, with entry-file examples for Workers and Node:
[Platform extension points](../architecture/platform-extension-points.md).

The dependency points one way. Code outside this repository may import it;
nothing under `apps/` or `packages/` may import a `@lumibase/*` package that is
not a member of this workspace. `pnpm imports:check`
(`scripts/check-workspace-imports.mjs`) enforces that in CI and in the
pre-commit hook, through `pnpm check:all`.

Use the recipe below only if you choose to mount private source inside a fork
or a private copy of the monorepo. Sections 1–8 are generic; nothing in them is
executed in this repository.

## Threat model / boundary rules

- **One-way dependency:** `enterprise → core` only. Core code (`cms`, `studio`,
  `packages/*`) must never `import '@lumibase/enterprise'`, or the **public
  build breaks** (the submodule is absent in public checkouts).
- `.gitmodules` is committed to the **public** repo and exposes the private
  repo **URL**. That is acceptable — a URL is not a credential; cloning still
  requires repo access.
- **Public CI must not fetch the submodule.** `actions/checkout` defaults to
  `submodules: false` — keep it that way for any public workflow. Only the
  private/self-hosted build job fetches it (with a token).

---

## 1. Create the private repo

Create an **empty private** repo, e.g. `your-org/lumibase-enterprise`. Move the
scaffolded `apps/enterprise/` contents into it as the repo root:

```bash
# from a fresh clone of the (empty) private repo
git clone git@github.com:your-org/lumibase-enterprise.git
cd lumibase-enterprise
# copy the scaffold that was generated in the monorepo:
cp -R /path/to/lumibase/apps/enterprise/. .
git add -A && git commit -m "feat: initial enterprise app"
git push origin main
```

## 2. Add it back into the monorepo as a submodule

In the **public** monorepo, replace the local scaffold with the submodule:

```bash
# remove the local copy first (it now lives in the private repo)
git rm -r --cached apps/enterprise
rm -rf apps/enterprise

# mount the private repo at the same path
git submodule add git@github.com:your-org/lumibase-enterprise.git apps/enterprise
git commit -m "chore: mount enterprise app as private submodule"
```

This creates `.gitmodules`:

```ini
[submodule "apps/enterprise"]
	path = apps/enterprise
	url = git@github.com:your-org/lumibase-enterprise.git
```

## 3. Cloning behaviour

```bash
# Contributors WITHOUT access (public-only):
git clone git@github.com:your-org/lumibase.git
#   → apps/enterprise/ is an empty pointer. pnpm install ignores it
#     because there is no package.json inside. Public build works.

# Team WITH access (full build):
git clone --recurse-submodules git@github.com:your-org/lumibase.git
# or, after a plain clone:
git submodule update --init --recursive
#   → apps/enterprise/ is populated; pnpm picks it up as a workspace.
```

`pnpm-workspace.yaml` already globs `apps/*` and `turbo.json` uses task globs,
so **no config changes are needed** in either case.

## 4. Public CI — must NOT fetch the submodule

In every public workflow that runs `actions/checkout`, leave submodules off
(the default). Be explicit to prevent accidents:

```yaml
- uses: actions/checkout@v4
  with:
    submodules: false   # never fetch private submodules in public CI
```

Public `pnpm install` / `turbo run build` then simply skip the empty
`apps/enterprise/` directory.

## 5. Private / self-hosted build job (fetches the submodule)

This job runs in the **private** repo (or a protected workflow with a secret).
Use a deploy token / fine-grained PAT with read access to
`lumibase-enterprise`:

```yaml
# .github/workflows/enterprise-deploy.yml (private)
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          submodules: recursive
          token: ${{ secrets.ENTERPRISE_SUBMODULE_TOKEN }}
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: pnpm install --ignore-scripts
      - run: pnpm --filter @lumibase/enterprise typecheck
      - run: pnpm --filter @lumibase/enterprise test
      - run: pnpm --filter @lumibase/enterprise build
      - run: pnpm --filter @lumibase/enterprise run deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

## 6. Day-to-day: updating the pointer

```bash
# pull latest enterprise code into the submodule
git submodule update --remote apps/enterprise
git add apps/enterprise
git commit -m "chore: bump enterprise submodule"
```

## 7. Enforce the one-way boundary (recommended)

Add a public CI guard so nobody accidentally imports the enterprise app from
core code:

```bash
# fails if any core source imports @lumibase/enterprise
! grep -rES "from ['\"]@lumibase/enterprise" \
    apps/cms apps/studio packages \
  || { echo "core must not import @lumibase/enterprise"; exit 1; }
```

## 8. Cloudflare Pages (and other Git-integration builders)

> ⚠️ **Gotcha that will break your Pages deploys.** Cloudflare Pages' Git
> integration clones **submodules by default** when it builds. It has no
> credentials for a private submodule, so every Pages project built from the
> repository fails at the *Building* stage. When this layout was last used here,
> every Pages project went from success to failure at the commit that added the
> submodule, and was green on its parent.

**Fix — a dashboard toggle, not a repo file** (there is no `wrangler.toml` /
`.cloudflare` setting for this). For **each** affected Pages project:

1. Cloudflare Dashboard → **Workers & Pages** → select the project.
2. **Settings** → **Builds & deployments** (a.k.a. *Build configuration*).
3. Disable **"Include submodules when cloning"**.
4. Save, then **Retry deployment** on the failed build.

This is safe as long as none of the Pages apps import the private app (guard it
the same way as §7 if you want CI to enforce it):

```bash
# fails if any Pages app references the enterprise submodule
! grep -rES "@lumibase/enterprise|apps/enterprise" \
    apps/docs apps/landing apps/marketplace \
  || { echo "Pages apps must not reference apps/enterprise"; exit 1; }
```

The same applies to **any** external builder that clones via Git integration
(Vercel, Netlify, Amplify): either disable submodule fetching or give it a
read token for the private repo.

---

## Recap

| Concern | Public repo | Private repo / team |
| --- | --- | --- |
| Source visible? | No (empty pointer) | Yes |
| `pnpm install` | Skips empty dir | Treats as workspace |
| CI checkout | `submodules: false` | `submodules: recursive` + token |
| Cloudflare Pages | Disable "Include submodules when cloning" | n/a |
| Deploy | n/a | `wrangler deploy --env production` |
