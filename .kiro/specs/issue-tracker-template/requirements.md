# Issue Tracker Template — Requirements

Status: proposed. Scope approved by the project owner on 2026-12-17 (all 10 pages). Nothing in this spec is implemented except the draft template document in `examples/`, which installs on the shipped Backend Templates v1 (epic #900).

User outcome: a site admin installs one template and gets a project and issue tracking backend with the pages below; a template author can sell such a template on the marketplace; Studio builds the pages from what the template declares.

This is an original issue tracker. It does not use the name, look, assets or wording of any existing product.

## Pages

| # | Page | What the user does | Works on v1 today | Needs |
|---|---|---|---|---|
| P1 | Projects | List projects; key, lead, description, state | yes (list + form) | — |
| P2 | Backlog | List issues, filter, order by rank, assign to a sprint | partly (table, filters, sort) | drag-to-rank on the list (IT04) |
| P3 | Issue detail | Type, status, priority, assignee, description, sub-tasks, links, comments, history | partly (form, relation pickers, revisions) | related lists on the form (IT05) |
| P4 | Board | Columns by status, drag a card to change status, filter by sprint / assignee | no | board layout (IT03) |
| P5 | Sprints | Create, start, complete a sprint; see its issues | data only | start / complete actions (IT06) |
| P6 | Epics | Group issues by epic, see progress | data only | progress roll-up (IT06) |
| P7 | Versions | Assign issues to a version, release date | yes (list + form) | — |
| P8 | Saved filters | "My issues", "Open", "Current sprint" | bookmarks exist in Studio | templates cannot carry them (IT02) |
| P9 | Dashboard | Issues by status, by assignee, sprint progress | Insights exists in Studio | templates cannot carry panels (IT02) |
| P10 | Administration | Issue types, statuses, priorities, labels, components | yes (one collection each) | — |

## R1 — Data model (template v1, drafted)

14 collections, all `jsonb` + `nanoid`: `members`, `projects`, `issue_types`, `statuses`, `priorities`, `labels`, `components`, `versions`, `sprints`, `epics`, `issues`, `issue_labels`, `issue_links`, `comments`. 73 fields, 23 many-to-one relations, one `demo` seed pack of 42 synthetic records.

- `members` are content profiles, not login accounts.
- Statuses, issue types and priorities are collections, not fixed choices, so a site can edit them and a board can read its columns from `statuses`.
- The issue status field is named `workflow_status`: every item already has a system publication `status`, and the Studio list shows that one under the same column name.
- Issue keys (`DEMO-12`) are typed by the creator and unique per site. Auto-numbering per project is not possible in v1 (IT06).
- Many-to-one fields use the `relation-m2o` interface and the `relation` display with `{ collection, displayField }`, so forms offer a picker and lists show names.

## R2 — Template carries presentation (new, `lumibase.template@v2` or an additive v1 section)

A template MUST be able to declare, next to the model: saved filters (bookmarks), dashboard panels, a per-collection default layout (table / tree / board) with its options, and navigation entries for the pages above. All of it stays declarative JSON: no code, SQL, webhooks, secrets or permissions grants. Installing remains atomic, create-only and site-scoped; a namespace prefix MUST rewrite collection references inside presentation, as it already does for `options.collection` / `displayOptions.collection` (D3).

## R3 — Board layout

Studio MUST offer a board layout for any collection with a many-to-one or choice field to group by. Columns come from the related collection in its sort order; dragging a card writes the group field through the normal item API with the caller's permissions; a refused write puts the card back and says why. Delivered as a `layout` extension or a built-in — decided in IT03.

## R4 — Workflow rules (optional, off by default)

A template MAY declare allowed status transitions. With none declared, any status change is allowed. Enforcement is server-side on every write path, never in the board alone.

## R5 — Marketplace template type

The marketplace MUST list templates as a type separate from plugins/extensions: own filter, own detail page (collections, fields, relations, seed packs, compatibility range, digest), own install path ("Add to workspace" opens the Studio install review with the exact revision and digest). Paid listings need a purchase and entitlement check before download; price, licence and payout rules are a product decision still open (see Open questions).

## R6 — Storage

A template is a JSON file (import / export) and a row in the site catalog (drafts and immutable published revisions). Both exist in v1 and stay the only two forms. A marketplace download is the same JSON document, verified by digest before it reaches a catalog.

## Findings from the first install (2026-12-17)

Recorded while installing the draft template in Studio against PostgreSQL 16. Evidence: `ui-test-run.md`.

| ID | Finding | Where | Severity | State |
|---|---|---|---|---|
| D1 | The many-to-one picker shows the first 8 characters of the id for a saved value until the picker is opened; the label is read from the option list, which loads only when open and holds 25 rows | `apps/studio/src/modules/content/interfaces/relation-m2o.tsx` | medium | fixed 2026-12-17: the saved value is read on its own |
| D2 | The official `wordpress-alike` template declares the interface `select-dropdown-m2o`, which Studio does not register, so its relation fields render as a text input holding a raw id | `apps/cms/src/services/backend-templates/official/wordpress-alike.template.json` | medium | fixed 2026-12-17: revision 1.0.1 replaces 1.0.0 in the bundle; backends installed from 1.0.0 are not changed |
| D3 | A namespace prefix does not rewrite `options.collection` / `displayOptions.collection`, so a prefixed install has pickers that point at the unprefixed name | `applyNamespace` in `packages/contracts/src/backend-templates/plan.ts` | medium | fixed 2026-12-17: both keys follow the renamed collection; installed backends are not changed |
| D4 | In a collection with its own `status` field, the list has a system column with the same header (the publication status). Restated: the first report said the field was hidden; it was only outside the five columns the list shows | `apps/studio/src/modules/content/items-list.tsx` | low | fixed 2026-12-17: the system column is headed `publication` in such a collection. Not covered by a test |
| D5 | The field `label` from the template is not shown on the form; the form shows the field name | item form and list header | low | fixed 2026-12-17: the label is shown when the field has one |

## Open questions

1. Paid templates: one-time price or subscription, licence per site or per organization, and who is the merchant of record.
2. Board: built-in layout or an official `layout` extension shipped with the template.
3. Presentation: a new `lumibase.template@v2` format or an additive optional section in v1 (changes the digest rules either way).
