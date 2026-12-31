# LumiBase — Claude Code Instructions

> **Quick setup:** Read `docs/en/agent-setup/prompt.md` for full machine-readable instructions.
> **API reference:** `docs/en/api/hono-api-spec.md`
> **DB schema:** `packages/database/src/schema/`

## Project overview

LumiBase is a **Content Operating System (Content OS)** — an Edge-native, AI-native headless CMS with dual deployment (Cloudflare Workers + Docker). It is a Turborepo monorepo. As of v0.5.0, content is operated by governed agents against declarative SLOs (intents), reconciled continuously, with earned autonomy (L0–L4) and full provenance; humans set intent, taste, and accountability.

**Philosophy:** Multi-tenant by default · Edge-first caching · Config-as-Code · Intent-driven & reconciled · Earned autonomy (HITL → veto-window → autopilot) for AI ops

## Quick architecture map

```
apps/cms/src/
  index.ts              ← Hono app entry (CF Workers export)
  serve.ts              ← Node.js server entry (Docker)
  middleware/           ← logger → runtime → cors → tenant → auth → db → rls
  routes/               ← Route handlers (thin, delegate to services)
  services/             ← Business logic (ItemService, AISecureHarness, FlowService…)
  modules/              ← Self-contained features (setup, audit, cdc, anomaly…)

packages/
  database/src/schema/  ← Drizzle table definitions (source of truth)
  shared/src/schemas/   ← Zod validation schemas (shared by CMS + Studio + SDK)
  ai-skills/src/        ← AI Copilot skill registry + definitions
  runtime/src/          ← Runtime abstraction (CF ↔ Docker adapters)
```

## Non-negotiable rules

1. **IDs:** `nanoid()` for domain tables, `uuidv7()` for audit tables. Never `serial`/auto-increment.
2. **Multi-tenancy:** Every domain table needs `site_id`. Every query needs `.where(eq(table.siteId, siteId))`.
3. **Runtime abstraction:** Never import CF bindings in business logic. Use `c.get('runtime').cache` etc.
4. **HITL:** Skills with `schema:write` capability or starting with `delete` → `ai_approvals` table first.
5. **Response format:** `{ data: T, meta?: PaginationMeta }` or `{ errors: [...] }`.
6. **TypeScript:** Strict mode, `import type`, no `any`.
7. **Docs are bilingual:** every user-facing doc change lands in **both** `docs/en/`
   and `docs/vi/`, in the same commit. Never edit one locale only. Full checklist:
   `.kiro/steering/definition-of-done.md` §4a (prefer over-syncing; re-stamp
   provenance with `stamp-pair.mjs` when the pair is already 1-1 translated).
8. **Deprecation is opt-in:** `withDeprecation` (`apps/cms/src/middleware/deprecation.ts`) is a reusable RFC 8594 tool. Attach it **only** when explicitly told to deprecate/retire/sunset a specific route — never globally, never on healthy endpoints. Unwired while nothing is retiring is correct.
9. **Release freeze:** while `.github/release-freeze.json` is `active` (now: not active — v2.5.0 freeze lifted 2026-12-13 after the tag), `main` takes
   no `feat`, `refactor`, breaking change, `epic/*` branch or `release(epic …)` PR — only fixes,
   tests, docs, chore/ci/build and the release PR. **Security fixes are the exception**
   (`fix(security)`, `security(...)`, or the `security` label). The epics listed in `allowedEpics`
   (last: v2.5.0, #672, #853, #869, #854, #1027, #1110, #1183, #1202) are the release's scope and may merge; every other epic continues on its
   `epic/*` branch. Do not open or merge feature PRs into `main`, and do not title a feature `fix`.
   Policy: `.kiro/steering/release-freeze.md`; CI guard: `release-freeze` workflow.
10. **No empty dropdowns:** a dropdown/select/menu never renders with no values. Give it a designed
   empty state (existing design-system styles), an option or action to add the missing values
   (e.g. "Create organization…" in "Move to…", or an explanation + link while that is not built),
   and a disabled "No item" entry when the user may not add. Details: `AGENTS.md` → UI rules.

## Docs i18n — mandatory workflow

Both locales are versioned together and neither may be marked a full match on hash
equality alone. Hash equality only proves the two sides describe the *same source
revision*; it cannot tell you either side is *true*. Two translations can agree
perfectly and be wrong together — both confidently documenting an endpoint deleted
a release ago.

So verification against source code comes **before** any full-match marking:

```bash
pnpm docs:i18n:parity <rel>                         # 1. same document? (structure, code, language)
pnpm docs:i18n:verify <rel>                         # 2. check claims vs source tree
node scripts/docs-i18n/stamp-pair.mjs <rel> <en|vi> --verified   # 3. version + flag both locales
pnpm docs:i18n:detect                               # 4. confirm the pair reads up-to-date
git checkout -- docs/.i18n/last-report.json docs/i18n-sync-log.md   # 5. drop detect artifacts
```

- **You write the translation yourself.** There is no `ANTHROPIC_API_KEY` and no
  machine-translation step in CI — a deliberate decision (`docs/.i18n/TASKS.md` §6).
  `--apply` exits 2 without a key; CI's push job only preserves + version-stamps.
  Nothing translates behind your back, so an untranslated side stays untranslated.
- **Which side is the source** is per-file, in the front matter (`sourceLang`). Some
  docs are VI-source with an EN side that is the translation — edit the source side,
  then re-translate the other, or the pair reads stale. Check before editing.
- `--verified` refuses to write `codeVerified` while any claim is stale, and refuses
  when a doc makes no testable claim at all (`unverifiable`) — "nothing to check" is
  not a pass, that file needs human review and is stamped without the flag.
- `codeVerified` is pinned to `codeVerifiedHash`, so editing the body invalidates the
  assurance instead of carrying it forward.
- Two separate markers, deliberately: `syncStatus`/`sourceHash` answer "same
  revision?"; `codeVerified` answers "claims checked?". A full match needs both.
- `stamp-pair` **refuses** on structural drift (`check-parity`): target still in the
  source language, dropped sections, translated identifiers, broken link targets,
  truncated tail. No reviewer stands after the stamp, so fix the translation —
  `--allow-structure-drift` is for a deliberate divergence and needs a stated reason.

Backlog, priority order and the full delegation brief: `docs/.i18n/TASKS.md`. Do not
add commits to a merged translation PR — branch from `main` and open a new one.

## Common tasks

### Run tests
```bash
pnpm -F @lumibase/cms test
pnpm test           # all packages
```

### Find the tests of a feature, epic or requirement
```bash
pnpm test:catalog                 # epics that have a catalog
pnpm test:catalog E06 2.4         # requirement text, its tests, how to run them, known gaps
pnpm test:catalog:check           # fails on a stale or incomplete catalog (in check:all)
```
The link from requirement to test lives in `.kiro/specs/<epic>/test-catalog.json`; keep it
current when you add, rename or remove a test for a spec (`AGENTS.md` → Test case catalog).

### Add a migration
```bash
pnpm db:generate    # root scripts; the package itself defines `generate`/`migrate`,
pnpm db:migrate     # so `-F @lumibase/database db:migrate` is not a valid script
```

### Run local dev
```bash
docker compose -f docker/docker-compose.yml up -d
pnpm dev
# CMS: http://localhost:1989 | Studio: http://localhost:2026
```

### Type check
```bash
pnpm typecheck
```

## Definition of Done

Mọi feature trước khi đánh dấu hoàn thành phải qua checklist `.kiro/steering/definition-of-done.md` — đặc biệt mục **Setup impact**: rà soát `.kiro/specs/admin-setup-wizard/setup-impact.md` (Setup Impact Registry) và ghi kết quả vào bảng Registry, kể cả khi kết quả là `n/a`.

Ngoài Setup impact, DoD còn có **§2d Native host (desktop/mobile) impact**: feature đụng auth/token, API base URL, build/dev của Studio, hoặc thêm endpoint mà SPA gọi phải giữ các contract mà bản desktop/mobile (một native host Tauri, build và phát hành ngoài repo này) phụ thuộc — xem bảng "Contracts future work must not break" trong `apps/studio/NATIVE_HOST_CONTRACT.md`. Thay đổi có thể hỏng bản desktop/mobile mà không hỏng bản trình duyệt.

Điều kiện thoát cho **release major tiếp theo (v3.0.0)** nằm ở `.kiro/steering/v3-release-criteria.md` — checklist ở cấp release, tách khỏi DoD per-feature: security audit, scope freeze, quality gate, upgrade-path test, docs/release mechanics. `.kiro/steering/v1-release-criteria.md` là bản lưu trữ của đợt v1.0.0 (đã release 2026-11-09) và là template cho các major sau; mục 6 của nó (semver policy sau v1) vẫn áp dụng. Khi bàn "lên major chưa", đối chiếu file v3 thay vì khảo sát lại từ đầu.

## Key docs

- Architecture decisions: `docs/en/architecture/decisions/`
- Full API spec: `docs/en/api/hono-api-spec.md`
- Data model: `docs/en/data-model.md`
- AI skills: `docs/en/ai-skills.md`
- User management & auth realms: `docs/en/security/user-management.md` (ADR-010)
- Contributing: `docs/en/contributing/`
