# Issue Tracker Template — UI test run

Recorded 2026-12-17 on branch `feature/compassionate-hamilton-g3vwxc` (Studio v2.5.0).

| | |
|---|---|
| CMS | `apps/cms/src/serve.ts` on Node v22.23.5 (Docker runtime adapters), port 1989 |
| Database | PostgreSQL 16, fresh database, 81 migrations applied, then the real setup flow (`POST /api/v1/setup/complete`) |
| Cache / queue | Redis (local) |
| Not running | search and object storage (health reports them unhealthy); no test below uses them |
| Studio | Vite dev server, port 2026, under the admin path chosen at setup |
| Browser | Chromium through Playwright, 1440×900, real login through the Studio login page |
| Template | `examples/issue-tracker.template.json`, imported through the Studio page, not through the API |

Nothing is faked: the browser talks to the real CMS, which writes to PostgreSQL. This differs from `apps/studio/e2e/backend-templates.e2e.mjs`, which answers `/api` from a stateful fake.

## How to run

```bash
# CMS on :1989 against an empty migrated database, setup completed; Studio on :2026
export STUDIO_BASE=http://127.0.0.1:2026/<admin-path> ADMIN_EMAIL=<admin> ADMIN_PASSWORD=<password> SHOTS=/tmp/shots
node .kiro/specs/issue-tracker-template/ui-test/01-install.js
node .kiro/specs/issue-tracker-template/ui-test/02-content.js
node .kiro/specs/issue-tracker-template/ui-test/03-prefix.js
```

The scripts need `playwright` resolvable (`NODE_PATH`, as in the `studio-backend-templates-e2e` workflow). They run in order on one database and are not idempotent: 02 creates `DEMO-9`, 03 installs a second copy with the prefix `t2_`. They are not wired into CI.

## Results

First run (before the fixes): 17 steps, 16 pass, 1 fail. The failure was a Studio defect (D1), not a template or test defect. Second run, same day, after the fixes for D1, D3, D4 and D5: 17 of 17 pass, and the prefixed form offers "Pick a t2_projects…". The table is the first run.

| Step | What it checks | Result |
|---|---|---|
| UI-01 | Login with the setup admin | pass |
| UI-02 | Import the template JSON as a draft | pass |
| UI-03 | Publish the draft as 0.1.0 | pass |
| UI-04 | Schema-only preview: 14 collections, 73 fields, 23 relations, 0 seed records | pass |
| UI-05 | Turning the seed on makes the preview stale and disables Install | pass |
| UI-06 | Preview with the demo pack, install: 14 collections, 42 seed records | pass |
| UI-07 | Previewing the same template again without a prefix reports name conflicts (`409` on the plan) | pass |
| UI-08 | Each of the 14 collections lists its demo records (1, 3, 4, 4, 4, 2, 2, 2, 2, 2, 8, 3, 2, 3) | pass |
| UI-09 | The issue list shows related names (project, issue type), not ids | pass |
| UI-10 | Sorting the issue list by key | pass |
| UI-11 | Issue detail shows the related name in a relation picker without opening it | **fail** — shows the first 8 characters of the id (D1) |
| UI-12 | Edit the summary, save, reload: persisted | pass |
| UI-13 | Change the status In review → Done with the picker, save, reload: persisted | pass |
| UI-14 | Revisions tab lists the edits | pass |
| UI-15 | Create `DEMO-9` from the form; the list shows 9 issues | pass |
| UI-16 | A second `DEMO-9` is refused: "key: value must be unique in "issues"." (`409`) | pass |
| UI-17 | An issue without its required fields is refused | pass |

`03-prefix.js` (no step id, a reproduction): installing the same revision with the prefix `t2_` succeeds, and the new-item form of `t2_issues` offers "Pick a projects…", "Pick a statuses…" — the unprefixed collections. This reproduced D3 in the first run; in the second run the pickers name the `t2_` collections.

## Not covered by this run

- Pages P4 (board), the template-carried parts of P8 and P9, and the marketplace: not built.
- Delete behaviour (`restrict` / `cascade`), filters, bookmarks, a non-admin account, plan expiry, double click and reload mid-install: in the manual test cases, not automated here. Double click and reload are covered against a fake API by `apps/studio/e2e/backend-templates.e2e.mjs`.
- MCP install of this template, RLS under a non-superuser role (the run used a superuser database role), Cloudflare Workers runtime.
- Screenshots are not committed.
