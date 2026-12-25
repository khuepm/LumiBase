# Quality review of the epics paused for v2.8.0

> Quality session, 2026-12-25. Same criteria and ranking as [`quality-review.md`](quality-review.md).
> Read only: nothing of these epics was run. Their planned test cases are in each epic's
> `test-catalog.json`, which is checked once the spec is on the same branch.

Read only. `pnpm test:catalog:check`, run with each spec copied in, lists the acceptance
criteria that no task names; they are the first finding of each review.

### E04 governed-mcp-parity (spec `2ad36ac`)

| Criterion | Verdict |
|---|---|
| Testable | Yes. Classes and gates are data, with a test per operation and a behaviour-based registry test. |
| Failure and abuse | Gate checked before parking and again at execution for the current rights of the requester. Missing: a requester removed from the site, an approval that expired, an import whose stored dry run no longer matches. |
| Upgrade and rollback | No migration. The default mode changes behaviour (Req 7); version skew between the stdio package and the server is not specified. |
| Operable | Per-operation switch through the tool registry; class changes are code only, on purpose. |
| Test plan | Parity test on Postgres with mutation. 21 of 55 criteria are named by no task (Req 3.1–3.5, 4.1, 4.3, 5.1–5.5, 6.1–6.4, 10.1, 10.3–10.6). |
| Conflicts | E21, E05, E10 and the registry file. |

| # | Rank | Finding |
|---|---|---|
| M1 | must | Open decision O-5 (gate of release and editorial operations, set to site admin for now) is answered by E21 R1 and R2: per-item rights, the status-field right, and only a signed-in person approves or rejects. Cluster C must use those rules, or its skills are weaker or stricter than REST without saying so. |
| M2 | must | B352 and B354 are decided (E21 R12, R14): three more skills are human-only and an approved extension call without a requester principal runs without item access. The spec still lists both as undecided; the class table and Req 3 must start from the decided state. |
| M3 | must | Req 4.3: an access import is parked with a dry run computed at parking time. Require the dry run to be recomputed when the approval executes and the execution refused when it differs (as the feature catalog does with its fingerprint), and bound the manifest size. |
| M4 | should | Version skew: a newer stdio package against a server that lacks an operation skill, and the reverse. Required: a clear refusal with a code, never a silent REST call (this is the fallback the epic removes). |
| M5 | should | The parity matrix should include an agent-scoped key (E03), an organization-scope key, an end user and an OAuth connector token, and a requester who was removed from the site between parking and approval. |
| M6 | should | Cluster A can remove the last administrator. State that the REST refusal applies through the skill and add the case (last admin: `remove_role_user`, `detach_role_policy`). |
| M7 | should | Add `_Requirements_` lines for Req 3, 5, 6 and 10 in `tasks.md`; Req 10.4 refers to Requirement 1.5 where 1.6 is meant. |
| M8 | can wait | Req 10.5: a pending approval of a skill that no longer exists ends denied with a code. Name the code and the sweep that does it. |

### E05 studio-surfaces (spec `35a3a1b`)

| Criterion | Verdict |
|---|---|
| Testable | Mostly. R2 asks a test per state per surface. R2.9 (light and dark, 360 px, right-to-left) and R2.10 (keyboard) do not say how they are tested. |
| Failure and abuse | Skills check the site admin, edits take `expectedUpdatedAt`, site text is returned as untrusted data, secrets never pass a skill. |
| Upgrade and rollback | No migration; new switches default to the current behaviour; R11.3 requires off and on again to lose nothing. |
| Operable | Five descriptors with read-only checks and runbooks; the route stays reachable when a feature is off, a stated deviation from the contract (OD-1). |
| Test plan | States, empty selects (rule 10) and mutation of the admin check. Only R1 (process) has no task. |
| Conflicts | E21 (pageviews), E10 (bundle budget and routes), E04 and E10 (catalog registry file). |

| # | Rank | Finding |
|---|---|---|
| F1 | must | Pageviews: E21 R4 makes the stats route admin-only and bounds its range in v2.7.0. The spec plans its own new permission check and summary endpoint on top of the older behaviour, and announces that check in its CHANGELOG entry. Rebase the requirement on E21 so one rule exists. |
| F2 | must | Bundle budget: about 0.6 kB of the start-up budget is left, routes must be declared in two trees, and E10 also adds a Studio page. Decide the order and the fallback (OD-4) before either starts; R12.3 measures only its own two routes. |
| F3 | should | R2.9 and R2.10: name the test for each (the logical-CSS check for direction, a component test at 360 px, a keyboard walk per dialog), or they will be reviewed by eye. |
| F4 | should | R11.2: state the cache behaviour when a switch goes off (how long delivery may still personalise), and require the off and on test at the delivery route, with and without a warm cache. R11.6 (no extra query) needs a query-count test. |
| F5 | should | OD-2: with B352 decided, `promoteExperimentWinner` stays as it is; say whether `startExperiment` and `publishVariant` follow it, and add both to the table test of skills that are deliberately not human-only. |
| F6 | should | Concurrency: two admins starting experiments on one subject at once (`SUBJECT_BUSY` must be decided by the database, not by a read), and five running experiments reached by parallel starts. |
| F7 | can wait | R13 is below the cut line; if it is built, the forced audience on preview needs an abuse case (a public caller must not be able to force an audience). |

### E10 site-doctor (spec `0696b51`, after review round 1)

| Criterion | Verdict |
|---|---|
| Testable | Yes, including a canary test for secrets and stable finding ids. |
| Failure and abuse | Active probes are for a signed-in admin only, rate limited, fail closed, and send mail to the caller only. Alerts are deduplicated, bounded per hour and silent for content environments. |
| Upgrade and rollback | Migration `0099`, additive; code runs without it; flag off keeps rows. The upgrade note requires every instance on v2.8.0 before alerts are switched on. |
| Operable | Complete: descriptor, sub-flag, config through the catalog, no new write skill. |
| Test plan | Slices carry tests and a mutation table. Req 9, 13 and 14 are named by no slice heading; the traceability table at the end covers 9 and 13 but not 14. |
| Conflicts | Migration number, E12 and E13 as second sources, E05 on the Studio route budget. |

| # | Rank | Finding |
|---|---|---|
| D1 | must | Requirements 13 and 14 override earlier criteria by reference ("wins over any text above") instead of editing them: Req 8.8, 8.5, 8.10, 4.4, 3.6, 3.7, 5.8, 10.3 and 13.2 each have a second, different wording later in the file, and `tasks.md` opens with the same kind of notice. An implementer or a test writer who reads one criterion gets the superseded rule. Fold the amendments into the criteria they change and mark the old text as replaced. |
| D2 | must | Req 14 (13 criteria, each a fix from the review) has no task and no row in the traceability table. Each needs a test: at least 14.1 (incomplete area does not recover an alert), 14.5 (quota-blocked probe is not stored), 14.6 (intent alerts), 14.8 (stale close), 14.9 (flag read on the control plane), 14.10 (content environment writes no feed event). |
| D3 | should | Req 13.8 sends a notification with the finding's code and message to every site admin. State the same content rules as Req 4.2 for that text (no host, provider or other-site detail), and add it to the canary test of Req 4.6. |
| D4 | should | Req 8.12: two overlapping sweeps on Workers must not send two notifications for one transition. Name the mechanism (a conditional update that claims the transition) and require the parallel test on Postgres. |
| D5 | should | Migration number: E21 takes `0098`, this spec says `0099`, and E11 Req 5.5 still says E10 carries `0098`. E12 and E13 have no number yet. |
| D6 | should | Req 3.5: three probes per hour per site and capability. Add the cases around the limit (third allowed, fourth refused with `Retry-After`, another site unaffected, limiter down refuses). |
| D7 | can wait | Req 10.4 deletes recovered alerts after 30 days inside the sweep; bound the delete per pass. |

### E11 rolling-upgrade-safety, rest of the epic (spec `7dc7745`)

| Criterion | Verdict |
|---|---|
| Testable | Yes. The lint has negative tests on released migrations and positive tests on the four of v2.7.0; the CI step must fail when a suite skips itself. |
| Failure and abuse | The agent gets no skill that writes the policy file or adds an exception (Req 8.7). |
| Upgrade and rollback | This is the epic that tests it, for schema. It runs the golden path only, so rows of features outside the golden path are not carried across (S1). |
| Operable | One command (`pnpm db:check --json`) and a `schema` block in the upgrade preflight. |
| Test plan | Only Req 8.7 is named by no task. |
| Conflicts | Its code branch already holds slices beyond slice 3 while the epic is paused; `definition-of-done.md`, `AGENTS.md`, `CLAUDE.md` and `package.json` are edited there and on the quality branch. |

| # | Rank | Finding |
|---|---|---|
| R1 | must | Req 7 proves the schema with the golden path only. Either extend direction B with seeded rows of every feature that owns a table (the S1 suite), or state in Req 7.10 that data of features outside the golden path is not covered and point to that suite. |
| R2 | should | Req 8.7 (no skill writes the policy or requests an upgrade) needs a test, like the registry test of E01 that pins who may request an upgrade. |
| R3 | should | Req 9 lists queue payloads, cache shapes and settings fields as "not checked, keep discipline". v2.7.0 already changed one of them (a job field that the flow consumer reads). Add at least one executable check: a job enqueued by the previous release is consumed by the new one (E06 has this case for flows; make it the pattern). |
| R4 | should | Shared files: this branch, the quality branch and E05/E10 all edit `definition-of-done.md`, `AGENTS.md`, `CLAUDE.md` and root `package.json` scripts. Merge order should be decided by the orchestrator. |
| R5 | can wait | Req 7.9 limits the CI step to four minutes; the measured number is still an assumption. |

### E12 rls-backstop-coverage and E13 content-integrity-v2

No spec is on the remote. Nothing to review. When they are written, each needs from the start:
its number range (migration, Setup Impact, backlog), its doctor source declared as E10 Req 13
describes, and a `test-catalog.json` with `status: "planned"`.

## Tickets

| Ticket | State | Covered? | Missing case |
|---|---|---|---|
| E04 tasks (42 open) | planned | by `tasks.md`, except 21 criteria no task names | See M1–M8. |
| E05 tasks (10 open) | planned | by `tasks.md` | See F1–F7. |
| E10 tasks (69 open) | planned | by `tasks.md`, except Req 14 | See D1–D7. |
| E11 tasks beyond slice 3 (52 open) | paused | by `tasks.md`, except Req 8.7 | See R1–R5. |
