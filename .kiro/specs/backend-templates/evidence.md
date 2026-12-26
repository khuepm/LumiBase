# Backend templates — acceptance evidence (BT09)

Acceptance matrix for epic #900, keyed to the `BTxx-ACyy` IDs in
`work-items/`. Each row names the test that carries the evidence. A row that is
**blocked** or **pending** says so. A skipped DB test never counts as a pass.

## Run (BT09-AC01)

| | |
|---|---|
| Recorded | 2026-11-19 |
| Runtime | Node v22.23.4, pnpm 9.12.0, PostgreSQL 16.15 (real server, not a mock) |
| DB | `lumibase_e900`, migrated through `0046` with `packages/database/migrations/rls-policies.sql` (2026-11-19). Re-run 2026-11-29 after syncing with `main` (v2.3.0): migrated through `0049` |
| Storage / runtime supported | `jsonb` storage only; transactional runtime (Docker/Node with PostgreSQL). A runtime without `db.transaction` is refused (`INCOMPATIBLE_RUNTIME`) |

Commands (`DATABASE_URL` points at the DB above):

```bash
pnpm -F @lumibase/contracts exec vitest run src/backend-templates            # 94 passed
pnpm -F @lumibase/cms exec vitest run src/services/backend-templates \
  src/routes/__tests__/backend-templates-mcp.db.integration.test.ts         # 50 passed, 0 skipped
pnpm -F @lumibase/studio exec vitest run src/modules/data-model/templates   # 7 passed
pnpm -F @lumibase/cms exec vitest run                                         # 7153 passed, 1 failed*
```

\* `src/__tests__/golden-path.e2e.test.ts` fails locally because there is no
Redis (login 500). It fails the same way on the epic base, and runs in CI as
its own "E2E golden path" job. Not caused by this epic.

Commits per ticket (stacked PRs into `epic/900-backend-templates`):

| Ticket | PR | Commit |
|---|---|---|
| BT01 #901 | #959 (merged) | `c8e28f38` |
| BT02 #902 | #962 (merged) | `9784d378` |
| BT03 #903 | #964 (merged) | `4709058b` |
| BT04 #904 | #965 (merged) | `0c16036f` |
| BT05 #905 | #966 | `992f745f` |
| BT07 #907 | #968 | `c2e2432f` |
| BT06 #906 | #979 | `fb83f36f` |
| BT08 #908 | #981 | `7e1fda2f` |
| BT09 #909 | this PR | see PR |

## Matrix

Test files, abbreviated below:
`contract` = `packages/contracts/src/backend-templates/__tests__/backend-template-contract.test.ts`,
`plan.test` = `…/__tests__/plan.test.ts`,
`catalog` / `planner` / `installer` / `seed` / `wordpress` / `isolation` =
`apps/cms/src/services/backend-templates/__tests__/<name>.db.integration.test.ts`
(`isolation` = `tenant-isolation`), `mcp` =
`apps/cms/src/routes/__tests__/backend-templates-mcp.db.integration.test.ts`,
`studio` = `apps/studio/src/modules/data-model/templates/__tests__/templates-page.test.tsx`,
`lock` = `apps/cms/src/services/backend-templates/__tests__/install-lock.db.integration.test.ts`,
`live` = `apps/cms/src/__tests__/backend-templates-live.e2e.test.ts`.

| AC | Status | Evidence |
|---|---|---|
| BT01 (contract, all ACs) | pass | `contract`: round-trip and permutation properties, digest changes, duplicate keys with path, cycles, every limit (2 MiB, depth 32, 100/2000/500/1000, 1 MiB seed), export without runtime identity |
| BT02-AC01…AC06 | pass | `catalog` (AC04 also under real RLS with a NOSUPERUSER NOBYPASSRLS role) |
| BT03-AC01…AC06 | pass | `planner`, `plan.test` |
| BT04-AC01…AC07 | pass | `installer` (atomic rollback by fault injection, 10 concurrent requests → 1 install, idempotency, stale/revoked, crash after commit, commit effects) |
| BT05-AC01…AC07 | pass | `seed` |
| BT06-AC01…AC07 | pass | `mcp` (real middleware chain → `/mcp` → AISecureHarness → `/agent/approvals/:id/decide`) |
| BT07-AC01, AC04, AC05, AC06 | pass | `wordpress` |
| BT07-AC02 | pass | Relations resolve and expand (`wordpress`). Invalid targets are rejected since the review fix of B241: a missing, other-site or soft-deleted target is `400 INVALID_FOREIGN_KEY` and writes nothing (`wordpress` "invalid targets are rejected") |
| BT07-AC03 | pass | Required fields, choices and nullable refs; a duplicate slug is `409 RECORD_NOT_UNIQUE` on create and update, and of 5 concurrent creates of one slug exactly one wins (B240); defaults are filled by the item API (B242) (`wordpress` AC03, `item-integrity.test.ts`) |
| BT08-AC01…AC06 | pass (jsdom + Chromium) | `studio`: every request is recorded (site header, body, idempotency key). Real browser: `apps/studio/e2e/backend-templates.e2e.mjs` (Chromium, Vite-served Studio, stateful fake template API): install once on double click, a real reload mid-install then Resume with the same plan/key/target (1 installation), a reload after preview restores the plan, a site switch from another tab drops the late result. CI: `studio-backend-templates-e2e` |
| BT09-AC01 | pass | this file |
| BT09-AC02 | pass | `isolation`: two admins each install `wordpress-alike` + demo **through the RLS app role**; neither scope reads, finds or writes the other's templates, revisions, plans, installations, collections, fields, relations or items; unscoped sees nothing |
| BT09-AC03 | pass | `mcp` BT06-AC02 (author → publish), BT06-AC03 (agent install, no seed), BT09-AC03 (agent demo install, then MCP `createItem` under normal permissions; member refused); `studio` (Studio install); `seed` BT05-AC06 (later population) |
| BT09-AC04 | pass | rollback `installer` AC01; duplicate/concurrent `installer` AC03; stale/replayed approval `mcp` AC04–AC05; unsupported runtime `planner` AC06 and `installer`; namespace conflict `planner` AC03 |
| BT09-AC05 | pass | Migration rehearsal below |
| BT09-AC06 | pass | `docs/{en,vi}/tutorials/backend-template-blog.md` and `docs/{en,vi}/features/backend-templates.md`. Both are stamped `--verified` (code references checked). The `wordpress-alike` compatibility range is a real range (`>=2.1.0 <3.0.0`), not a placeholder |
| BT09-AC07 | **evidence complete, awaiting reviewer sign-off** | Checklist below. Every BT01–BT08 AC has evidence; BT07-AC02/AC03 were unblocked (B240–B242). The gaps found in the #900 audit (#1366) are closed: install → content → uninstall runs against the live CMS (`live`), and ordinary schema writes are serialised with installs (`lock`), see "Concurrency and live CMS (#1366)" below. The sign-off box stays for a human reviewer |
| BT10 | **future** | Not implemented and not a v1 blocker. Installations record a `baseline` for a future upgrade planner |

## Migration rehearsal (BT09-AC05)

Run on 2026-11-19 against PostgreSQL 16.15:

1. **Fresh DB, migrated twice.**
   - Create `lumibase_e909_fresh`, then run `pnpm db:migrate` and `rls-policies.sql` twice.
   - Result: 47 applied migrations, the 4 `lumibase_backend_template*` tables, and 8 RLS policies on them.
   - The second run applies nothing.
2. **Existing configured instance upgraded.**
   - Migrate `lumibase_e909_up` to the pre-epic head (`MIGRATE_TARGET=0043_release_manifest pnpm db:migrate`), which gives 44 migrations and no template tables.
   - Add a site with a collection and a published item.
   - Hash all collections, fields, items and relations, then migrate to head.
   - Result: the hash is identical before and after (`90f52c5c599ecb125a186f18066bbd03`), and there are 0 templates, plans and installations.
   - The re-run reports "Nothing to apply: the schema is already current."
3. **Backfill:** none needed. The tables are new, and no existing row is rewritten.
4. **Numbering:** migrations `0044`–`0046` were numbered after the epic base. Syncing with `main` (2026-11-29), where `0044_refresh_token_amr` and `0045_upload_claims` had landed, renumbered them `0046`–`0048`; the review hardening adds `0049`. For v2.4.0 (#1089, 2026-12-01) main had taken `0046`–`0047` and epic #670 takes `0048`–`0051`, so the four migrations are `0052`–`0055`.

### Re-run after syncing with `main` (2026-11-29, PostgreSQL 16)

1. **Fresh DB, migrated twice:** 50 applied migrations; 8 RLS policies on the 4 `lumibase_backend_template*` tables; the second run applies nothing.
2. **Upgrade from `main`'s head:** `MIGRATE_TARGET=0045_upload_claims` (46 migrations, no template tables), add a site with a collection and a published item, then migrate to head: 4 migrations applied, the collections/fields/items/relations hash is identical before and after (`ebc83e6b7035ae9c6328d41305498030`), 0 templates, plans and installations; the re-run applies nothing.
3. **`0049` scrub on legacy rows:** from `0048`, a plan and an installation holding two seed packs (`demo`, `private`). After `0049`: the schema-only open plan keeps no pack and is `invalidated`; the `demo` plan and its installation baseline keep only `demo`; `effects_completed_at` is NULL (the sweep replays the idempotent effects once).

## Release gate (BT09-AC07)

- [x] Contract, catalog, planner, installer, seed, official template, MCP, Studio and tenant suites pass (above).
- [x] `pnpm typecheck`, `pnpm check:all` (registry, docs nav, logical CSS, …) and `pnpm test` pass on each ticket branch.
- [x] Setup Impact rows 340–347 are present, with unique ids (`pnpm registry:check`).
- [x] Flags and defaults are documented:
  - REST is admin-only.
  - MCP tools need the existing per-site `contentOs.mcp` flag.
  - Seed is off by default.
  - There is no default target site.
  - No public grants are created.
- [x] BT10 is marked future and not implemented.
- [x] BT07-AC02/AC03 unblocked: B240, B241, B242 fixed in LumiBase Core (`services/item-integrity.ts`), a dependency of this epic.
- [x] Real-browser E2E for the Studio install review (BT08), Chromium. It runs against a stateful fake of the template API, not a live CMS; the server side of the same rules is covered on PostgreSQL by the DB suites.
- [x] Epic #900 review P1s closed (2026-11-29), see below.
- [x] Live-CMS E2E, install → content → uninstall (#1366): `live`, CI job "E2E golden path". Local run below.
- [x] Schema writes during an install are serialised with it (#1366): `lock`. Local run below.
- [ ] Reviewer sign-off.

## Review P1s (2026-11-29)

The epic review raised four P1s. Each is fixed on the stacked branch after syncing with `main` (v2.3.0), with the tests that carry the evidence:

| P1 | Fix | Evidence |
|---|---|---|
| Cross-site leak (BT03–BT06): unchosen seed packs of a private source template stored in the target; source access not re-checked at apply | Plans and baselines keep the schema and only the chosen pack (`restrictSeedPacks`, `snapshot_digest`); `asSite()` no longer lets the target's permission bundle (`access`) or role answer for the source site — before the fix any target admin read every private catalog; source access re-checked under the install lock for REST and for the approval requester | `installer` "only the chosen seed pack is stored", "losing read access to the source catalog"; `mcp` "private template of another site" (a target admin without source access gets `NOT_FOUND`; requester demoted in the source → nothing installed; only `demo` reaches the target, checked in plans, installations, items and the REST read) |
| Crash recovery (BT04): effects lost if the worker dies after commit | Success audit and CDC outbox rows in the transaction; cache invalidation and the dispatch nudge owed durably (`effects_completed_at`), paid by a retry of the same install or by `backend-template-effects-sweep` (5 min, Docker + Workers) | `installer` "crash between commit and effects", "the reconcile sweep pays owed effects", "a failed effect leaves the debt"; `cloudflare-cron-parity` |
| Data integrity (BT07): B240 unique, B241 m2o target, B242 defaults | Core fix in `ItemService` via `services/item-integrity.ts`, all write paths | `wordpress` BT07-AC02/AC03, `item-integrity.test.ts`; two older fixtures that wrote dangling references were corrected (`dependents-service`, `editorial-ux`) |
| Studio recovery (BT08): plan id only in React state; site-switch race; no real-browser E2E | Pending install in `sessionStorage` (Resume = same plan + key + target), preview restored from the target site, page keyed by the live active site with late results dropped; Chromium e2e | `studio` "reload recovery and site switches" (5 cases); `backend-templates.e2e.mjs` (4 cases) |

## Concurrency and live CMS (#1366, 2026-12-26)

Gaps from the audit of the closed epic (plan G8), each with a test.

### Schema writes during an install (`lock`)

**Question.** The installer re-checks the target fingerprint under
`pg_advisory_xact_lock('backend-template-install:<site>')`. Ordinary
`SchemaService` writes did not take that lock. Can a write made during an
install leave an inconsistent result, despite the re-check and
`NAME_CONFLICT`?

**Answer: yes.** The re-check is only as good as the lock behind it. The test
parks the install transaction after a step (after the re-check) and runs a
schema write on another connection. On the code before the fix, 4 of 6 cases
failed:

| Race (write during the install) | Before the fix | After |
|---|---|---|
| Unrelated field on an existing collection | Committed inside the install's window. The install then committed on a schema that no longer matched its approved `targetFingerprint` | Waits for the install, then commits |
| Unrelated new collection | Same | Same |
| Collection with a name the install is creating | Raw `23505` unique violation (a `500` over HTTP), not `409` | `409 COLLECTION_EXISTS`. One `writers`, the template's |
| Field on a collection the install is creating | `404 NOT_FOUND` while the install was still open | Waits, then succeeds on the committed collection |
| Write that commits before the install | `STALE_PLAN`, nothing written (passed already) | Same |
| Six concurrent writes and one install | Typed outcomes, no duplicate names (passed already) | Same |

**Fix.** `apps/cms/src/services/schema-write-lock.ts` is the shared helper. It
keeps the installer's original key and hash. The installer holds the lock
**exclusive**. Every `SchemaService` write holds it **shared**, in its own
transaction (a savepoint inside the installer's own transaction). This covers
create, update and delete of collections, fields and relations, as well as
form layout and schema apply. Schema writes stay concurrent with each other.
None commits inside an install, and an install waits for writes already in
flight. Pure validation still runs before any database access. Cache
invalidations are replayed after the transaction, and CDC dispatch nudges
wait for the commit. Drivers without transactions (D1, mocks) run as before.

### Live CMS (`live`)

The real Hono `app` with every middleware layer, a real login, PostgreSQL and
Redis (docker runtime), over HTTP. The steps:

1. Setup.
2. Plan the official `wordpress-alike` with the `wp_` prefix.
3. Install, then replay the same key (`200`, `replayed: true`).
4. Create an author and a published post. The required-field and m2o rules
   are enforced: `400` without a title and `400` for a dangling author.
5. Uninstall: delete the template's relations, then its 8 collections,
   through the schema API.

The CMS has no destructive uninstall verb, by design (requirements: no
destructive rollback claim). So the E2E uninstalls through the ordinary
schema API.

After the uninstall:

- only the pre-existing `notes` collection and its item remain;
- the template's items are gone from the database;
- a new plan has the pre-install `targetFingerprint` and no conflicts;
- the installation record stays as provenance.

CI: the job "E2E golden path" (`.github/workflows/ci.yml`) has a new step,
"Run backend templates live E2E", on Postgres 16 and Redis 7 services.

### Local run (2026-12-26)

Run on Node v22.24.0, pnpm 9.12.0, PostgreSQL 16.16 and Redis (local server).
The database was `lumibase_test`, migrated to head (95 migrations).

```bash
pnpm -F @lumibase/cms exec vitest run src/services/backend-templates/__tests__/install-lock.db.integration.test.ts
#   before the fix: 4 failed | 2 passed (6). After: 6 passed (6)
pnpm -F @lumibase/cms exec vitest run src/services/backend-templates \
  src/routes/__tests__/backend-templates-mcp.db.integration.test.ts   # 8 files, 63 passed, 0 skipped
LUMIBASE_RUNTIME=docker LUMIBASE_ENV=development JWT_SECRET=… REDIS_URL=redis://localhost:6379 \
  pnpm -F @lumibase/cms exec vitest run src/__tests__/backend-templates-live.e2e.test.ts   # 1 passed
#   golden-path → live → golden-path in sequence on one DB: 1 passed each
pnpm -F @lumibase/cms exec vitest run    # without DATABASE_URL: 9894 passed, 1990 skipped, 0 failed
```

