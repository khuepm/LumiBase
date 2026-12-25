# Quality review of the v2.7.0 and v2.8.0 epics

> Quality session, 2026-12-25. One review per epic, same criteria. Findings are ranked
> **must** (fix before build or release), **should**, **can wait**.
> What was run and what was only read is said per epic. Nothing here describes how to misuse
> released code; where a finding concerns released behaviour it states the behaviour required.
> The link from every acceptance criterion to its tests is in each epic's `test-catalog.json`
> (`pnpm test:catalog <epic>`); gaps there carry an owner or a backlog id.

Criteria, per epic:

1. **Testable** — every requirement can fail a test, and is unambiguous.
2. **Failure and abuse** — refused principals, other site, bounds, repeated and concurrent calls.
3. **Upgrade and rollback** — data from the previous release, N−1 code on the new schema, undo.
4. **Operable by an agent** — enable, check, undo without a person explaining it.
5. **Test plan** — tasks say which test proves what; security tests are mutation-checked.
6. **Conflicts** — with other epics.

## Shipped in v2.7.0

Ran on the integrated tree (`e36fd9c`) with Postgres 16 and Redis: the 108 CMS test files added
or changed since v2.6.0 (1497 tests, green) and nine mutations of my own, seven caught.
Studio, contracts and SDK tests were read, not run. Nothing ran on Cloudflare Workers.

| Epic | Criteria | With test | Stated reason, no test | Gaps |
|---|---|---|---|---|
| E01 feature-lifecycle | 78 | 72 | 5 | 8 |
| E02 approval-integrity | 49 | 47 | 2 | 5 |
| E03 agent-run-contract | 74 | 68 | 6 | 7 |
| E06 flows-reliability | 81 | 73 | 8 | 7 |
| E07 forms-landing | 71 | 59 | 11 | 5 |

Findings that apply to all five:

| # | Rank | Finding | Owner |
|---|---|---|---|
| S1 | must (release) | No test carries data across the upgrade: CI migrates an empty database. Required: a database at `0093` holding 2.6-shaped approvals, flows, goals, API keys and settings is migrated and the rows keep their meaning (pending approvals never expire, legacy flow graphs unchanged, goals without an owner stay out of reach of agent-scoped keys). | E11 implementer, new suite in `upgrade-path.e2e.test.ts` |
| S2 | must (release) | E02 Req 2.4: nothing fails when the approval-expiry sweep is no longer registered on a runtime (mutation not caught on either runtime). | `claude/v270-test-gaps` |
| S3 | should | E02 Req 5.3: the queued chat path does not have a test for the provider-not-configured code (mutation not caught). | `claude/v270-test-gaps` |
| S4 | should | E01 Req 1.7 and decision D16: the catalog has no `approvals` feature; approval-integrity delivered no descriptor (its report says so). The approval deadline is therefore not discoverable or verifiable through the feature catalog, only through its own route and skills. | orchestrator |
| S5 | should | Workers runtime is unverified for every epic (sweeps, queue redelivery, mail binding, rate limiter fallback). The tests are wiring tests. | orchestrator |
| S6 | should | Remaining single-criterion gaps (paging while a run is inserted, dispatch key bounds, refused deciders at route level, Studio empty and error states of the Features page, the 10-second limit of a check pass, address length, revisions across flag off and on): listed in the catalogs. | `claude/v270-test-gaps` |
| S7 | can wait | E03 `tasks.md` had every box unticked and E01 eight; both are ticked now. E03 S11–S13 are marked not built (B329, B322). No docs, CHANGELOG or descriptor text claims the settle behaviour of E03 Req 11.2–11.4. | done |

Spec quality of the five, in one line each: all are testable and name their error codes; E02, E03
and E06 state mutations per task; E07 and E03 put explicit "not checked" lists in their reviews.
Weak spots: E01 and E03 number some criteria out of order (E03 Req 5 lists 6 before 5), and
E06/E07/E01/E03 each assert "N−1 code is safe on the new schema" by reading only (S1).

## Being built for v2.7.0

### E21 release-hardening (spec `19d20ee`; code not on the remote yet)

Read only. The reviewer proved the findings on the release candidate with throwaway tests; no fix
has been reviewed yet.

| Criterion | Verdict |
|---|---|
| Testable | Yes. Each task names the test, the principals and a control case. R10 has a size limit with a fallback (B409). |
| Failure and abuse | Five principals per route test. Not listed: the same rules through GraphQL, version promote and revision restore, organization-scope keys and OAuth connector tokens. |
| Upgrade and rollback | `0098` is nullable columns without backfill; releases scheduled before the upgrade fail with a reason and can be scheduled again. The "2.6 code on the 0098 schema" check is named but not yet an executed test. |
| Operable | Not a feature: no flag by design. The CHANGELOG Security section and upgrade notes are the operator interface (R11). |
| Test plan | Strong: mutation per gate, a standing route sweep (T12). |
| Conflicts | Takes migration `0098`. Decides B352, B353, B354, which E04 and E05 still list as open. Changes who may approve editorial transitions and publish releases, which E04 cluster C must mirror. |

| # | Rank | Finding |
|---|---|---|
| H1 | must | R1 and R2 are written for the REST routes. The same rules must hold on every other door that changes `items.status`, the editorial state or a schedule: GraphQL mutations, version promote, revision restore. Add a criterion and a test for each door, or state why a door cannot reach the state. |
| H2 | must | R2 and R1 interact: a release must not publish an item that the editorial workflow of its collection has not approved, by hand or by schedule, in both publish modes. No criterion says so. |
| H3 | must | R2.4 needs executed cases for both scheduler principals: an API key revoked after scheduling, and a user who lost the right on some of the items (all-or-nothing publishes none, best-effort publishes the rest and names the others). |
| H4 | should | T12 (route sweep): add organization-scope API keys and OAuth connector tokens to its principals, and send a valid-shape second request to the routes that validate before they authorize, so the allow-list is evidence and not a reading. |
| H5 | should | Bounds and parallel cases: pageview range 366 against 367 days; two consumers on one form-triggered job at once (T8 covers sequential redelivery); revoke and rotate of one key in parallel (T15). |
| H6 | should | T3: the Workers queue adapter and `/health/ready` on a failed ping are not in the test list; the one-time clean-up should be shown idempotent. |
| H7 | can wait | Studio states for the three routes that become admin-only (read-only member, empty, error; en and vi). |
| H8 | should | R12, R13 and R14 exist only inside the decision note of §4, not as requirements in §2, so they have no acceptance criteria of their own (the catalog cannot list them). Write them as requirements; the missing cases for R13 are: revoke and rotate of one key in parallel end revoked, and a rotated-then-revoked scoped key does not get its history back. |

Sent to the implementer with the reviewer in copy.

### E16 search-index-integrity (spec `1e13081`, code `c9ff197`)

Ran: its eight search test files, 106 of 106 green on Postgres 16, and seven mutations of my own,
all caught (collection, site and deleted-row conditions of the live check; a swallowed check
error; the check skipped for unrestricted callers; encrypted fields kept in a hit; site scope of
the orphan scan). Read: the route is the only reader of the engine.

| Criterion | Verdict |
|---|---|
| Testable | Yes; Req 4.4 asks for a measured number and names the threshold for an explanation. |
| Failure and abuse | Good for deleted rows, other site, other collection, engine and database failure. Thin for a right that is revoked while the row stays, for magic values in rules, and for real principals through the auth chain. |
| Upgrade and rollback | No migration, no flag, rollback is redeploy. The upgrade note asks for a reindex; no test starts from an index written by 2.6. |
| Operable | `meta.liveChecked` is the machine-readable check; no switch by decision (same reasoning as D14). |
| Test plan | Mutation per security task, recorded by the implementer; the reviewer ran none, I ran seven. |
| Conflicts | None found in code. Group 2 (Req 6–10) is v2.8.0 and only sketched: its tasks are a table without tests. |

| # | Rank | Finding |
|---|---|---|
| I1 | must | Add the case "right revoked, row unchanged": single collection answers 403 as before, cross-collection contributes no hit and does not list the collection as failed. |
| I2 | must | Rules with `$CURRENT_USER` and `$NOW`, and rules on number and boolean data fields, must be in the "agrees with the items API" table. |
| I3 | must | Anonymous, a policy-less API key and an end user through the real auth chain, compared with the items API for the same caller. |
| I4 | should | Clean-up racing a create and a delete, and two clean-ups in parallel (Req 5d.4). |
| I5 | should | An index written before the upgrade (a document of an erased item, a document with an encrypted value) through reindex to the end, including `apps/cms/scripts/reindex.ts`. |
| I6 | should | Real search engine in CI: `MEILI_TEST_HOST` is set in no workflow, so the engine's pagination cap (Req 5d.2) is proven on a fake only. |
| I7 | can wait | Group 2 criteria (Req 6–10) have no test plan yet; write it when the group starts. |

Sent to the implementer with the reviewer in copy.

### E11 rolling-upgrade-safety, slice 3 only (`868717c`)

Read only; the reviewer ran the unit and runner cases, four mutations and a real 2.7 to 2.6
rollback.

| # | Rank | Finding |
|---|---|---|
| U1 | should | `FORCE_MIGRATE=true` on a database that is ahead must still write nothing; the flag on a foreign history was read, not run. |
| U2 | should | `MIGRATE_TARGET` below the schema together with a foreign history must still be refused. |
| U3 | should | `preflight` and `version` output on an ahead database is required by Req 4.2 and not asserted. |
| U4 | should | An old build and the current build migrating the same database at once: the old one must end in sync or ahead, never foreign. |
| U5 | can wait | Docker image entrypoint end to end and Helm on a cluster are not run by anyone. |

Slice 3 does not give a home to S1; the suite belongs next to `upgrade-path.e2e.test.ts`.
Sent to the implementer and the orchestrator.

## Paused for v2.8.0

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

Open tasks and backlog rows, with what a test must show before the row can close. Rows of the
shipped epics that are simply deferred work (no behaviour promised in v2.7.0) are not listed.

| Ticket | State | Covered? | Missing case (input → expected) |
|---|---|---|---|
| E03 S11–S12, B329, B82 | not built | no | Run `failed` with a tool call still `running` → retry refused `RUN_OUTCOME_UNKNOWN`; settle by a signed-in admin → tool call `failed`, `outcomeUnknown` false, activity row; retry then 201. API key → 403 `HUMAN_REQUIRED`; active run → 409 `RUN_ACTIVE`; run of another site → 404. |
| E03 S13, B322 | not built | no | Park, approve, resume with a model call → `usage.metered` grows by the tokens of the resume. |
| B330 | open | no | Reject the only approval of a run → run leaves `awaiting_approval` with a stop reason; with a second pending approval the run keeps waiting. |
| B335 | open | no | Run with one failed and one expired approval → reopening and approving the failed one does not start a run the sweep already failed. |
| B346 | open | no | Insert a pending flow run whose enqueue fails → a sweep closes it after the lease with a stated error; a run enqueued in time is untouched. |
| B347 | open | no | Approved `updateFlow` → the revision row carries the approval id. |
| B341 | open | no | With `flows.mail` removed from the registry, a legacy mail node in an active flow → the doctor reports it before the removal release, and the node fails with `FLOW_MAIL_BODY_REQUIRED` after. |
| B344, B345 | open | partly (E06 covers its own path) | Shared renderer: `&` in a subject arrives unescaped in the subject and escaped in HTML; a disabled template is refused on every sender, not only the flow node. |
| B311, B404 | open | no | API key lowers `contentOs.agentReviewMinConfidence` through `POST /settings` and through import → refused or kept, with the warning used for the human-only flags. |
| B320 | open | no (E12) | A connection without bypass and without a site sees no row of the four agent tables; with site A it sees only A's. |
| B302 | open | no | A feed subscriber without the right on form submissions asks for `form:<key>` → no event. |
| B303 | open | no | Erasure of a person removes or masks the unclassified copies in the outbox, in `flow_runs.input` and in stored tool call output, or the limit is documented per store (today: documented). |
| B305 | open | no | A field classified as personal data, answered, then removed from the form → old answers stay masked. |
| B400–B409 (E21, can wait) | open | no | As listed in `release-hardening/tasks.md` §C; B400 and B401 each have an executed reproduction by the reviewer that can become the test. |
| E04 tasks (42 open) | planned | by `tasks.md`, except 21 criteria no task names | See M1–M8. |
| E05 tasks (10 open) | planned | by `tasks.md` | See F1–F7. |
| E10 tasks (69 open) | planned | by `tasks.md`, except Req 14 | See D1–D7. |
| E11 tasks beyond slice 3 (52 open) | paused | by `tasks.md`, except Req 8.7 | See R1–R5. |
