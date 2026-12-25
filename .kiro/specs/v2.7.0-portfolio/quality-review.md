# Quality review of the v2.7.0 epics

> Quality session, 2026-12-25. One review per epic, same criteria. Findings are ranked
> **must** (fix before build or release), **should**, **can wait**.
> What was run and what was only read is said per epic. Nothing here describes how to misuse
> released code; where a finding concerns released behaviour it states the behaviour required.
> The link from every acceptance criterion to its tests is in each epic's `test-catalog.json`
> (`pnpm test:catalog <epic>`); gaps there carry an owner or a backlog id.
> The epics paused for v2.8.0 are reviewed in [`quality-review-v2.8.0.md`](quality-review-v2.8.0.md).
>
> **State after integration (PR head `f305099`):** S1, S2, S3, S4 and S6 below are closed by tests that
> are now on the branch (`upgrade-from-2.6`, `scheduled-sweeps`, the gap tests, the `approvals`
> descriptor); the numbers in the table are those of the first pass. `pnpm test:catalog` shows the
> current ones. E16 is integrated and its catalog is checked.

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
