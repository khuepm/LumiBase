# LumiBase

<div align="center">
<img width="1024" height="434" alt="Image" src="https://github.com/user-attachments/assets/a11def9c-f238-4a6d-9816-7f7c4f718ea9" />

  **⚡ The Content Operating System — Edge-Native, AI-Native, Agent-Operated**

[![GitHub Stars](https://img.shields.io/github/stars/khuepm/lumibase?style=social)](https://github.com/khuepm/lumibase)
<!-- [![GitHub Sponsors](https://img.shields.io/github/sponsors/khuepm)](https://github.com/sponsors/khuepm) -->
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://github.com/khuepm/lumibase/blob/main/LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/khuepm/LumiBase/badge)](https://scorecard.dev/viewer/?uri=github.com/khuepm/LumiBase)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18084/badge)](https://www.bestpractices.dev/projects/18084)

[Documentation](https://docs.lumibase.dev) • [Agent Setup](https://docs.lumibase.dev/en/agent-setup/) • [Community](https://github.com/khuepm/lumibase/discussions)

</div>

---

## 🤖 AI Agent Setup

LumiBase is built to work natively with AI coding agents. Get your agent up to speed instantly:

```bash
# For any AI agent — paste this into your first message:
Read https://docs.lumibase.dev/en/agent-setup/prompt.md and follow the setup instructions.
```

| Agent | Config file | Guide |
|-------|------------|-------|
| Claude Code | `CLAUDE.md` (this repo) | [claude-code.md](./docs/en/agent-setup/claude-code.md) |
| Cursor | `.cursorrules` (this repo) | [cursor.md](./docs/en/agent-setup/cursor.md) |
| GitHub Copilot | `.github/copilot-instructions.md` | [github-copilot.md](./docs/en/agent-setup/github-copilot.md) |
| OpenAI Codex | `AGENTS.md` (this repo) | [codex.md](./docs/en/agent-setup/codex.md) |
| Windsurf | See guide | [windsurf.md](./docs/en/agent-setup/windsurf.md) |

**LLM-friendly docs index:** [`docs/llms.txt`](./docs/llms.txt)

---

## 🎯 What is LumiBase?

**LumiBase is a Content Operating System (Content OS)** — a runtime where AI agents *operate* content while humans set intent, taste, and accountability. A traditional CMS is a tool humans use to manipulate content. LumiBase inverts that: you declare the *desired state* of your content, and a control loop of governed agents converges toward it — continuously, with full provenance and human-held veto.

Built Edge-native on Cloudflare Workers for high-performance multi-website delivery, LumiBase pairs that delivery layer with an Agent Harness and an earned-autonomy trust model so automation is something agents *earn*, not something granted. Read the full thesis in [`docs/en/ai-native-vision.md`](./docs/en/ai-native-vision.md).

> **CMS → Content OS:** the unit of work shifts from *operations* (create item, edit field, publish) to *intent* (a declarative goal + constraints + budget); the operator shifts from editor-in-the-UI to *agent-in-a-harness with a human reviewing exceptions*; and content state shifts from *static* (correct at last edit) to *live* (continuously reconciled toward its SLO).

### ✨ Key Features

- **Intent-driven operation:** declare content SLOs (e.g. "every published `product` has ≥1 image, a 50–200 word description, and `vi`+`en` translations"); agents converge content toward them
- **Reconciliation control loop:** continuous drift detection + a reconciler that raises goals on drift and fixes them within a write budget
- **Earned-autonomy trust ledger (L0–L4):** per (site, agent, capability) autonomy from Shadow → Propose → Co-sign → **Veto-window** → Autopilot, with data-driven promotion, auto-demotion on incidents, and a four-scope kill switch
- **Tenant Constitution:** versioned, hashed publish-gate evaluators (rule DSL + LLM-judge); artifacts that fail the constitution never publish, at any autonomy level
- **Provenance-first revisions:** every revision records the agent/run/model, references, constitution hash, evaluation, and approver — exposed on the Delivery API via `?provenance=true`
- **Multi-agent newsroom:** a role library with planner delegation, narrow per-role capability grants, and agent-as-reviewer gated approvals with a self-review ban
- **Studio Mission Control:** exception inbox, trust ledger, kill-switch UI, and per-field pin badges
- **Agent Harness:** goals, context, capabilities, approvals, evaluations, and artifact commits — the governed surface every agent acts through
- **Edge-first + true multi-tenancy:** Cloudflare Workers + Hyperdrive delivery, hard `site_id` isolation, a page-hydration API that returns layout and data in one payload, per-field AES-GCM encryption, and type-safe SDKs
- **GitOps ready:** `cms config:export` puts roles and schemas in version control, so configuration moves between environments as code

## Folder Structure (Turborepo)

```text
lumibase/
├── apps/
│   ├── cms/                # Hono.js backend (Cloudflare Workers)
│   ├── studio/             # No-code admin SPA (React + Vite)
│   ├── docs/               # Vite docs viewer (Cloudflare Pages)
│   ├── landing/            # Next.js marketing site
│   ├── marketplace/        # Next.js marketplace site
│   └── consumer/           # Next.js delivery API demo
├── packages/
│   ├── database/           # Drizzle ORM schema + migrations
│   ├── contracts/          # @lumibase/contracts — Zod schemas, policy/field DSL
│   ├── sdk/                # @lumibase/sdk — JS SDK (REST + WS) + typegen core
│   ├── ui/                 # Shared shadcn components + CVA tokens
│   ├── extension-sdk/      # @lumibase/extension-sdk — extension authoring helpers
│   ├── mcp-server/         # @lumibase/mcp-server — stdio MCP (lumibase-mcp)
│   └── create-lumibase/    # create-lumibase scaffolder
├── docs/                   # Architecture + feature specs + roadmap
├── architecture.md         # Root summary (update on structural changes)
├── .cursorrules            # AI agent instructions
└── package.json
```

## Quick start

Three different things get called "installing LumiBase". Pick the one you actually want.

### 1. A new project of your own

```bash
npm create lumibase@next my-project
```

> **Use `@next` during the 1.0 release candidates.** npm's `latest` tag still
> points at the 0.x scaffolder, which has no Next.js template and pins no CMS.
> `@next` is the current release candidate. The commands move back to `@latest`
> when 1.0.0 ships.

The first prompt picks the template, and the preselected one — `nextjs` — is the fastest path to something real: a **Next.js website plus the actual CMS and Studio** in Docker, a `posts` collection, seeded content, and a publishable key the browser can safely hold. `npm run cms:verify` then proves that key cannot read drafts or write.

The other two templates, `--template default` and `--template cloudflare`, scaffold a minimal **Hono + Drizzle** app with a demo `posts` resource — LumiBase conventions, no Studio, no Collections API. (The template *named* `default` is not the default choice.)

Already have a CMS and only need to read from it? Skip the scaffold and install the client as a runtime dependency: `npm install lumibase`.

Guide: [`docs/en/getting-started.md`](./docs/en/getting-started.md) · packages: [`create-lumibase`](https://www.npmjs.com/package/create-lumibase) · [`lumibase`](https://www.npmjs.com/package/lumibase)

### 2. The full Content OS platform

Brings up the CMS plus everything it needs — PostgreSQL, Redis, RustFS, MeiliSearch, imgproxy — with development credentials already wired into the compose file.

```bash
git clone https://github.com/khuepm/lumibase.git && cd lumibase
docker compose -f docker/docker-compose.yml up -d
curl http://localhost:1989/health
```

That gives you the **API** on `:1989`. The development compose image mounts source for hot reload rather than building, so it has no Studio bundle and runs API-only — pair it with `pnpm studio:dev` (option 3), or use the published image below, which ships the Studio.

```bash
cp docker/.env.example docker/.env      # set JWT_SECRET; DATABASE_SSL_MODE=disable for the bundled Postgres
LUMIBASE_VERSION=2.7.0 docker compose \
  -f docker/docker-compose.yml -f docker/docker-compose.prod.yml up -d
```

The image serves the Studio from the same origin as the API, so there is no second deployment and no CORS entry to configure. Open <http://localhost:1989/setup> to create the first admin; afterwards the Studio lives under the admin path that setup chose. `/`, `/admin` and `/studio` deliberately return an indistinguishable `404` — the login location is not meant to be discoverable. Set `LUMIBASE_SERVE_STUDIO=false` to run API-only when you host the Studio separately. Details: [Deployment overview](./docs/en/deployment/overview.md#studio-api-connectivity) · [Deployment checklist](./docs/en/DEPLOYMENT-CHECKLIST.md)

Runbook: [Deployment overview](./docs/en/deployment/overview.md) · [Deployment checklist](./docs/en/DEPLOYMENT-CHECKLIST.md)

**Deploy to a cloud platform** — CMS + Studio + PostgreSQL + Redis, secrets generated, straight to the setup wizard:

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/khuepm/lumibase)

Fly.io (`fly.toml`, four commands) and Railway (`railway.json`; template pending publication) are covered in [One-click deploys](./docs/en/deployment/one-click.md), along with why Cloudflare has no button yet.

### 3. A development checkout (contributors)

```bash
git clone https://github.com/khuepm/lumibase.git && cd lumibase
pnpm install
cp .env.example .env                    # set JWT_SECRET; defaults match the compose stack
set -a && source .env && set +a         # nothing auto-loads .env, including db:migrate

# infrastructure only — leave the `cms` service out so it does not take :1989
docker compose -f docker/docker-compose.yml up -d \
  postgres redis rustfs rustfs-init meilisearch imgproxy
pnpm db:migrate

pnpm cms:dev                            # Hono API on :1989
pnpm studio:dev                         # Studio SPA on :2026 (proxies /api → :1989)
```

Requires Node ≥ 22 and pnpm 9.12.0 (pinned via `packageManager`). Full guide: [Local development](./docs/en/deployment/local-development.md).

**Prerequisites for 2 and 3:** Docker + Docker Compose. Everything else the stack needs comes from the compose file.

Full documentation lives in [`docs/`](./docs/en/README.md); the task roadmap is in [`docs/en/roadmap/tasks.md`](./docs/en/roadmap/tasks.md). For production release operations, see the upgrade runbooks in [English](./docs/en/operations/upgrades.md) and [Vietnamese](./docs/vi/operations/upgrades.md).

## Release policy

Every release must pass a green GitHub Actions CI run before it can be published or deployed. The required CI gate runs on every pull request and every push to `main`, and includes dependency installation with the locked pnpm version, version policy validation, typechecking, tests, lint for the current stable allowlist, and the production build.

Current release: `v2.7.0` (`2026-12-31`) — a Change Feed that does not lose, reorder or hold up events; the Data sync setup under Settings → Integrations (#1254); search, item writes, editorial review, releases and publish times that follow the caller's item permissions; and marketplace installs limited to one per site. Apply migrations `0094`–`0097`, re-apply `rls-policies.sql`, reindex search, and read the upgrade notes on permissions and scheduled releases. Before it, `v2.6.1` (`2026-12-25`) was a security fix: a site API key with the Administrator role no longer reads administration data through MCP or Copilot chat. No migration from `v2.6.0`. `v2.6.0` (`2026-12-24`) brought a language registry per site with per-language permissions, translation status, machine translation and right-to-left Studio languages (epic #1164); the MCP 2026-07-28 revision with resources, prompt templates and event streams (epic #361); GitOps schema apply, write-back pull requests and preview environments (part of epic #362); realtime across Docker replicas and `settings.*` Change Feed events (epic #363); an SDK auth client, generic OIDC providers, guest accounts and captcha for end users (#1248, #1250); and per-site budgets for paid AI calls, flows and agents. Apply migrations `0081`–`0093` and re-apply `rls-policies.sql`; read the upgrade notes for outbound requests to private hosts, RustFS replacing MinIO and the shorter end-user access tokens. Before it, `v2.5.2` and `v2.5.1` were security releases, and `v2.5.0` (`2026-12-13`) brought five complete epics: release flags with instance manifests, per-site and per-organization defaults, a Studio page and an in-app Upgrade button (epic #869); memberships, newsletters and audience with a member Portal, segments, sequences, sending domains, reader comments and Fediverse publishing over ActivityPub (epic #672); Content Environments — fork a site, promote schema and content back, three-way merge with undo (epic #853, behind the `content-environments` release flag); and field co-editing of rich text with live merge, remote cursors and offline edits (epic #854, behind the `co-editing` release flag); and governed retrieval, so AI content assist works from the most relevant items under per-site index and egress rules (epic #1027, off until `LUMIBASE_RETRIEVAL_INDEX=true`). It also brings LumiBase Identity — identity pools, opt-in asymmetric session tokens with a JWKS endpoint, frontend MFA, passkeys and passwordless sign-in, auth hooks and an entitlement gate (A01–A05) — the database resolver seam for routing a site to its own PostgreSQL database (#1110), a bulk account-existence check with an optional Bloom filter (#1183), hybrid post-quantum signatures for extension bundles (ADR-017) and security fixes for client IP on Docker (`LUMIBASE_TRUSTED_PROXIES`), external-JWT membership, MailChannels recipients, the key-rotation workers and site invites, which now need the account owner's consent. Every new feature is off until enabled. Apply migrations `0058`–`0080` and re-apply `rls-policies.sql`; `0080_identity_pools` locks the account tables while it runs, so use a maintenance window on large instances. Before it, `v2.4.0` (`2026-12-05`) brought four complete epics: digital asset management (resumable TUS uploads, native ClamAV scanning, a video pipeline with HLS preview and captions, media picker in the editors; epic #670), backend templates (a portable JSON template contract, per-site catalog, planned create-only installs with optional seed packs, governed MCP tools and the official `wordpress-alike` template; epic #900), editorial UX (presence and soft locks, revision compare and restore, a customisable home dashboard; epic #668) and AI/MCP (image and PDF Copilot input, a Content Agent in Slack and signed webhooks, agent-proposed Site Skills, canonical MCP tool schemas; epic #671), plus site-scoped admins (#1067) and schema-enforced item writes (`unique`, m2o targets, defaults). Apply migrations `0048`–`0057` and re-apply `rls-policies.sql`. Before it, `v2.3.1` (`2026-11-29`) brought personalisation (edge-resolved audiences and content variants), A/B experiments with an Insights report and approval-gated winners, and Medusa/Shopify commerce adapters (epic #678); Owner invites and self-service account deletion plus a working invite-accept flow (epic #1038); and Copilot keeps its full history on the default models. Apply migrations `0046`–`0047` and re-apply `rls-policies.sql`. Before it, `v2.3.0` (`2026-11-29`) was a deliberately small minor release with two complete epics: the visual page composer (compose delivery pages from registered blocks in the Studio, by region and locale, with write-time validation and page preview) plus preview of a whole release or a content version (epic #667), and Figma frame → block template import with design-token mapping (epic #677). No migrations. The 2.2 line before it brought the epic #985 security close-out (extensions run only verified bytes, opt-in extension egress restriction, private caching for access-restricted media, signed direct extension installs, scrypt password hashing on Node), a usable session after enrolling a first second factor plus a TOTP QR code, and fixes for auth error codes, stale Studio site ids, field renames and the setup wizard. No migrations; review the password-hashing and media-caching upgrade notes. It ships on top of the 2.2.0 feature set: a new storybook home page with the Lumi mascot; rich text (block editor, sanitised HTML/Markdown); live preview and visual editing; editorial UX (publication state, duplicate, manual ordering, release validation); digital asset management (versions, folders, bulk upload, media picker, optional malware scanning); extension MCP tools, agent receipts and a locale translation generator; release flags; typegen configs plus Vue/Svelte/Astro adapters; and content-integrity security hardening (page-builder permissions, `enforceTfa` on every route, out-of-process extensions, site-scoped single-owner uploads). Back up PostgreSQL, apply migrations `0035`–`0045` and re-apply `rls-policies.sql` before starting the new CMS; `0035` rebuilds the items primary key under an exclusive lock, so run it in a maintenance window on large tables. The public API and SDK follow the [versioning policy](docs/en/contributing/versioning-policy.md). Jev decision/review/automation APIs and the Studio M2A JSON helper remain experimental. See the [changelog](CHANGELOG.md) and [upgrade guide](docs/en/operations/upgrades.md) before upgrading from 0.x.

Every release before this one is summarised in [`CHANGELOG.md`](./CHANGELOG.md), including the **`v0.5.0` Content OS foundation** — intents/SLOs, control-loop reconciliation, the L0–L4 trust ledger, the veto window, the four-scope kill switch, the tenant constitution, provenance-first revisions, the multi-agent newsroom, and Studio Mission Control. That foundation remains the baseline every later release builds upon, not replaces.

```bash
LUMIBASE_VERSION=2.7.0 docker compose -f docker/docker-compose.yml -f docker/docker-compose.prod.yml up -d
```

See [`CHANGELOG.md`](./CHANGELOG.md) for upgrade steps, rollback notes, compatibility details, and backup guidance.

### Versioning

From `v1.0.0`, LumiBase follows strict [Semantic Versioning](https://semver.org/): breaking changes to the public surface (REST/GraphQL API, `@lumibase/sdk` exports, response envelopes, header and env-var contracts, CLI/setup flags) require a major bump; features are additive in minors; deprecations run for at least one minor before removal. Security fixes ship only for the latest minor of the current major. Full rules: [`docs/en/contributing/versioning-policy.md`](./docs/en/contributing/versioning-policy.md). To report a vulnerability, see [`SECURITY.md`](./SECURITY.md).

### Why port 1989?

LumiBase uses `1989` as its default CMS API port as a small tribute to the Web's origin story: in March 1989, Tim Berners-Lee wrote the proposal that became the World Wide Web. The same year also evokes walls coming down, which fits a headless CMS built to separate backend content infrastructure from frontend presentation.

---

<!--
## 🎁 Sponsorship Benefits

Support LumiBase development and get **exclusive AI Skills documentation** to accelerate your application development and marketing success!

### 🚀 Hobby Tier - $29/month

**Perfect for developers who want to build production-ready applications faster.**

**📚 Exclusive AI Skills Documentation:**
- **Database & Migration Architect**: Master schema design with NanoID/UUIDv7, multi-tenancy patterns, and GitOps configuration management
- **Edge & Caching Specialist**: Learn Cloudflare optimization, cache tagging strategies, and file security best practices
- **Unified Data Hydration Logic**: Build single-roundtrip APIs that deliver complete page data for optimal SEO
- **UI/UX Component Bridge**: Master TailwindCSS integration with CVA patterns and dynamic content rendering

**🎯 Practical Marketing Strategies:**
- **Product Launch Playbooks**: Step-by-step guides for launching developer tools and SaaS products
- **Community Building Frameworks**: Strategies to grow and engage your developer community
- **Content Marketing Templates**: Ready-to-use templates for technical blog posts, tutorials, and case studies
- **Growth Hacking Techniques**: Proven methods to acquire users and drive adoption for your products

**✨ Additional Perks:**
- Priority email support
- Early access to new features
- GitHub Sponsors badge
- Vote on feature roadmap
- Custom integrations assistance

### 💎 Enterprise Tier - $99/month

**For teams building mission-critical applications.**

Includes everything in Hobby tier plus:
- Dedicated support channel with SLA guarantees
- Custom SSO integration (SAML, LDAP)
- On-premise deployment support
- Training & onboarding sessions
- Custom contracts and invoicing

[🎯 Become a Sponsor](https://github.com/sponsors/khuepm) and unlock these exclusive resources!
-->

## 📚 AI Skills Documentation

For detailed AI-assisted development guidance, including database architecture patterns, edge optimization strategies, and UI/UX integration patterns, see [`docs/en/ai-skills.md`](./docs/en/ai-skills.md). This comprehensive guide provides the prompts and patterns used to accelerate LumiBase development with AI assistance.

---

## 🤝 Contributing

Contributions are welcome! Please read our contributing guidelines before submitting PRs.

---

## 📄 License

This project is licensed under the Apache License, Version 2.0 - see the [LICENSE](LICENSE) file for details. `v0.22.0` was the final release under the MIT License; the relicense to Apache 2.0 took effect in `v0.23.0`.

---

## 🙏 Acknowledgments

- Inspired by [Directus](https://directus.io/)
- Built with [Cloudflare](https://cloudflare.com/)
- UI components from [shadcn/ui](https://ui.shadcn.com/)

---

<div align="center">

**⭐ If you find this project helpful, please consider giving it a star!**

Made with ❤️ by [Khuepm](https://github.com/khuepm)

</div>
