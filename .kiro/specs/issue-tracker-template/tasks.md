# Issue Tracker Template — Task index

Status: proposed; no work item is assigned or started. No GitHub epic or issues exist yet. Requirements: [requirements.md](requirements.md). Manual test cases: [manual-test-cases.md](manual-test-cases.md). First UI run: [ui-test-run.md](ui-test-run.md).

| Work item | Repo | Scope | Requirements | Depends on |
|---|---|---|---|---|
| IT01 | LumiBase | Ship `issue-tracker` as a bundled official template: review the draft in `examples/`, complete the demo pack, DB integration test like `wordpress`, EN+VI feature doc | R1 | D2 decision |
| IT02 | LumiBase | Template presentation section: saved filters, dashboard panels, default layout per collection, navigation; validation, digest, planner rewrite under a prefix, installer, capture/export | R2, R6 | — |
| IT03 | LumiBase or extensions | Board layout: columns from a related collection or choices, drag to change the group field, filters, refused-write recovery | R3 | IT02 for the default layout |
| IT04 | LumiBase | Drag-to-rank on a list with a `sortField`, written through the item API | P2 | — |
| IT05 | LumiBase | Related lists on the item form (sub-tasks, comments, links of an issue) from the reverse side of a many-to-one | P3 | — |
| IT06 | LumiBase | Tracker behaviour that a content model cannot express: issue key numbering per project, sprint start / complete, epic progress, optional status transition rules enforced on every write path | R4, P5, P6 | IT01 |
| IT07 | marketplace | Template as a listing type separate from plugins: types, filter, card, detail page (model summary, packs, compatibility, digest), publishing docs | R5 | — |
| IT08 | marketplace + LumiBase | "Add to workspace" for a template: download by digest, import into the site catalog, open the Studio install review on the exact revision | R5, R6 | IT07 |
| IT09 | marketplace + enterprise-core | Paid templates: purchase, entitlement check before download, seller payout | R5 | IT08, open question 1 |
| IT10 | LumiBase | Done 2026-12-17: defects found in the first run — D1 picker label, D3 prefixed picker targets, D4 `status` column, D5 field label | Findings | — |
| IT11 | LumiBase | Fix the official `wordpress-alike` relation interface (D2); it is a published 1.0.0 revision, so the fix is a new revision | Findings | — |

Acceptance criteria are not written yet: each work item gets its `ITxx-ACyy` list when the epic is opened, following the Backend Templates spec (`.kiro/specs/backend-templates/`). The manual test cases already name the expected behaviour per page and mark which cases wait for which work item.
