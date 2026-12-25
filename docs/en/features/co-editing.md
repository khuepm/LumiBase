---
sourceLang: en
version: 11
lastUpdated: 2026-12-23T18:49:44.554Z
contentHash: f63f304d9dbdfa80
codeVerified: 2026-12-23T18:49:44.554Z
codeVerifiedHash: f63f304d9dbdfa80
codeVerifiedClaims: 48
---

# Field co-editing

Two people can edit the same rich-text field of the same item at the same
time, and both edits survive. Text merges as they type, each editor sees the
other's cursor, and an editor who loses the connection keeps typing; their
changes merge when they reconnect. This is epic
[#854](https://github.com/khuepm/LumiBase/issues/854); the design is recorded in
[ADR: Item co-editing](../architecture/decisions/adr-854-item-co-editing.md).

Only fields of type `richtext` are co-edited. Every other field keeps the
normal save: `If-Match` on the item version, and the
[stale-draft merge](./editorial-ux.md) when two saves race.

## Turning it on

Co-editing is behind the [release flag](./release-flags.md) `co-editing`
(`apps/cms/src/modules/release-flags/registry.ts`). It is in stage `dark`, so
it is off everywhere by default, and it takes two steps to turn on:

1. The instance releases it, through the signed release manifest or, for a
   self-hosted instance, the environment variable
   `LUMIBASE_RELEASE_FLAGS=co-editing=on`.
2. A site admin opts the site in (`siteToggle`; the default is off):

```http
PUT /api/v1/release-flags/site
{ "flags": { "co-editing": true } }
```

While it is off for a site, every `/api/v1/coedit` route answers `404`, like an
unknown route, and Studio edits rich-text fields through the normal save. The
settings key `coEditing` of earlier builds of this epic is no longer read.

## How it works

Each co-edited field is its own [Yjs](https://yjs.dev) document, keyed by
collection, item, content version, field and locale
(`formatCoEditDocKey` in `packages/contracts/src/coedit/doc-key.ts`). One
document per field keeps the unit of replication equal to the unit of
authorization: a person who may not read a field never receives any of its
history.

- **The CMS is the authority.** Studio sends its edits over HTTP
  (`POST /api/v1/coedit/updates`). An edit counts as saved once the CMS has
  stored it in `lumibase_coedit_updates`, so restarting a Durable Object or a
  Node process never loses an acknowledged edit. Both runtimes behave the
  same, because the realtime room stores nothing.
- **The realtime room relays.** After storing an update, the CMS publishes it
  to the site's room, which forwards it to the other editors of that field.
  Cursors and selections (Yjs awareness) travel over the socket only
  (`apps/cms/src/realtime/coedit-relay.ts`, used by both `SiteRoom` and the
  Docker node hub).
- **Checkpoints write the item.** Pending updates are folded into
  `items.data[field]` with one revision that lists every contributor in
  `lumibase_revisions.contributors`. A checkpoint runs when someone clicks
  **Save**, when an editor leaves the item, 20 seconds after an editor's last
  keystroke, and on the server with the next update once the oldest pending
  one is 10 seconds old, 100 updates are pending, or the pending updates hold
  256 KiB. There is no timer on the server: a checkpoint is an item write that
  runs as a person, through their permissions and validation rules, so an idle
  document whose pending updates are more than a minute old is checkpointed
  when the next person who may change the field opens it.
  Validation runs there, through the normal item write path.
- **Reconnecting is a resync.** A client sends its Yjs state vector to
  `GET /api/v1/coedit/state` and receives only what it is missing, then resends
  edits the CMS has not acknowledged. Yjs applies both idempotently, and a
  retried update keeps its id, so it is stored once.

The mapping between the stored `RichTextDocument` and the Yjs document is the
encoding TipTap's Collaboration extension uses (`y-prosemirror`), implemented
in `packages/contracts/src/coedit/yjs-prosemirror.ts` and shared by the CMS and
Studio.

Every replica, in Studio and in the CMS, is created by `createCoEditDoc` from
that file. It turns off the formatting cleanup Yjs runs after applying a
remote update: that cleanup deletes format markers that look redundant in the
replica's current view, which depends on the order updates arrived in, and
those deletions are local operations no other replica receives. With it on,
two editors who formatted and deleted around the same text at once could end
up with different marks. The property test in
`packages/contracts/src/coedit/__tests__/coedit.test.ts` checks that every
replica converges whatever the delivery order.

## Who can co-edit

- A signed-in person in Studio. API keys, frontend sessions and anonymous
  callers get `403`.
- Joining a field needs **read access to that field**, unmasked, on that item;
  every update needs **update access**. These are the same checks the REST item
  API makes (`PermissionService` and the field whitelist).
- Fields with a sensitivity class other than `none`, and encrypted fields, are
  not co-edited: a Yjs document carries its history, which cannot be masked per
  collaborator.
- When a field that people co-edited is later encrypted or given a sensitivity
  class, its co-editing documents (the value and its history, stored in clear)
  are removed in that same request, for every item
  (`apps/cms/src/services/coedit-purge.ts`), and the hourly sweep removes any
  that another path left behind. The activity log records it (`coedit.purged`:
  how many documents and unsaved updates, whose). Open editors get
  `NOT_COEDITABLE` and Studio saves the field with the item from then on.
- A stored value over the structure limits (more than 20,000 elements and text
  nodes, or nested deeper than 64 levels; REST accepts more) is not co-edited
  either: `GET /state` answers `409 NOT_COEDITABLE` and creates nothing, and
  Studio edits that field through the normal save while the item's other
  rich-text fields stay co-edited.
- The room only forwards a field's updates to sessions holding a **doc grant**
  for it: a signed token the CMS issues with each `GET /state`, valid for 60
  seconds and renewed by Studio while the field is open. If a person loses read
  access, the renewal is refused and the room stops sending them the field
  within that minute. Writes are checked on every request.
- A permission change does not wait for that minute. Every change of roles,
  policies, permission rows or their bindings (`bumpPermissionVersion`) tells
  the room, which asks each open field to renew its grant now
  (`doc.error` with `DOC_GRANT_RENEW`) and drops every membership that has not
  come back with a new grant within 10 seconds (`REGRANT_GRACE_MS`). A person
  who lost access is refused the new grant; everyone else renews and misses
  nothing. If the signal is lost (a room restart, or a Docker replica cut off
  from the others), the one-minute expiry above still applies.
- A refused write (an update, checkpoint or reset of a field the person may
  not update) changes nothing for the other collaborators and is recorded in
  the activity log (`coedit.denied`: who, which field, which operation, never
  the content), at most 5 times a minute per person and document.
- A grant joins once, and says whether its holder may change the field. Only
  then does the room forward their cursor (awareness). The room parses each
  awareness frame and forwards only the sender's own entry, with the name and
  user id taken from the grant, so nobody can show someone else's name or move
  their cursor.
- Opening a field creates no data for a person who may only read it: until
  someone who may change it joins, they get the stored value as generation `0`
  and reload once the document exists.

## Other writers

| Writer | What happens |
|---|---|
| An API client, an import or a script | Its write follows the normal `If-Match` rules and is never merged into the document. If it replaced the co-edited field, the document starts a new **generation** seeded from the stored value. |
| An agent (harness), automatically or after an `ai_approvals` decision | The same: agents write through `ItemService` with their own provenance on the revision, never through `/coedit`, which refuses API keys and agent principals. There is no way to bypass HITL through the realtime channel. |
| A release, or a publish | Publishes `items.data` as it stands, which is the last checkpoint. Pending edits are not half-applied, and the session continues. |
| A content version | A version is its own document (the version key is part of the document id). Checkpoints write to the version, not to the item. |

When a document moves to a new generation, the CMS refuses updates of the old
generation with `409 GENERATION_CHANGED`, and the room sends every editor of the
field `doc.reset`. Studio loads the new value. If the editor had changes the
new value does not contain, Studio shows them and asks whether to apply them
again or keep the new value. Nothing is merged into a value the editor never
saw.

## When the item refuses the edits

Each update is checked only for what protects the server: its shape, nesting
depth, node count and size. The field's own rules (allowed blocks, marks,
heading levels, references, `maxLength`, `required`) are checked by the
checkpoint, through the normal item write. An edit inside text that already
breaks a rule tightened since, a required field emptied for a moment, a block
the field does not allow: all are accepted and kept in the shared document,
and the checkpoint that refuses them says why. Fixing the content lets the next
checkpoint store everything.

A checkpoint can keep failing: the field is empty but required, a pin, a
permission rule or a hook refuses the write. That does not stop anyone:

- Every update whose checkpoint failed says so (`checkpointError` in the
  response, with the `contributors` of the unsaved work when known), and so
  does `GET /state` when the checkpoint it attempted failed. Every update also
  says whether the item is behind the shared document (`itemBehind`), as
  `GET /state` does with `pending.updates`; Studio shows "Not saved to the item"
  with the reason instead of "Saved" while it is, keeps that content on screen
  if the field is replaced, and asks for a checkpoint when the editor is idle
  or leaves.
- The pending updates of a document are capped at 300 and 1 MiB. At the cap,
  the next update is folded in by a checkpoint; if the item still refuses it,
  the co-editing state is **compacted** to its current content instead —
  checkpoint state, pending updates and the new update become a fresh copy of
  the document, as a new generation. The item is not written; one empty
  pending entry per contributor remains, so the next checkpoint that succeeds
  stores everything and names everyone. Editors reload, and nothing anyone
  typed is lost.
- **Discard unsaved changes for everyone** (`POST /api/v1/coedit/reset`) drops
  what was never stored in the item and starts a new generation from the
  stored value. While the document is stuck, someone who may change the field
  can do it when all of the unsaved work is their own; discarding anyone
  else's needs an admin, who can also do it at any time. Each reset is
  recorded in the activity log (`coedit.reset`: who, which field, how many
  updates, whose). Every editor's own unsaved text is kept on their screen, as
  after an outside replacement.

A document cannot be filled up and locked either:

- One update may carry the items of at most 8 clients (an editor writes as one).
- The document's state is capped at 2 MiB. An update that would grow it past
  that is folded into a compaction to its content (deleted text, kept in the
  state as history, is dropped there). Only when the content itself is over
  the limit and the update makes it larger is the update refused
  (`413 TOO_LARGE`). The comparison is content against content, so a delete is
  accepted even in a value already over the limit (stored through REST). Two
  updates racing for the last room do not refuse the second: it is compacted
  in as well, or refused by the same rule.
- Compacting to fit an update a checkpoint could not store (the item refuses
  it, at the size or pending cap) runs at most once per document every
  60 seconds (`recoveryCompactEverySeconds`); an update arriving sooner gets
  `429 RATE_LIMITED` with `Retry-After`, and Studio sends it again after that
  wait.
- A checkpoint whose state has grown far larger than its content (over 64 KiB
  and 8 times a fresh copy) compacts it, at most once per document every
  10 minutes; past 75 % of the size limit it compacts whenever that frees room.
- An outside write that drops unsaved updates (a new generation) is recorded
  in the activity log too (`coedit.reseed`: how many updates and bytes, the
  size of the co-edited state discarded, and whose they were).

How much editing history an update leaves is not judged. The person editing
already has update access to the field and could replace it through the API;
what the CMS guarantees is that a document's storage and memory stay bounded,
that nobody's acknowledged or typed text is dropped without being kept on
their screen, that a document never needs an admin to be usable again, and
that ordinary editing is not refused. One editor slowing their co-editors down
on a document they may edit anyway is an accepted risk.

## Studio

- A co-edited field shows a status line under the editor: saved, saving,
  saved with live updates paused (the socket is reconnecting), offline
  (changes are kept and will sync), paused because the server asked to
  slow down (sent again after the wait it gave in `Retry-After`), replaced
  elsewhere, not saved because the item refuses the edits, too large to edit
  together (saved with the item instead), or not saved.
- Typing during a wait does not cut it short: new edits queue behind it. Each
  field has at most one request to the CMS in flight.
- Unsaved text kept after a replacement or a refusal is shown with its reason;
  if the field is replaced again before the editor decides, every version is
  kept, oldest first. Nothing is dropped: with 10 undecided versions the field
  stops taking input until the editor applies or discards one.
- Each other editor's cursor and selection is shown with their name and a
  colour. The caret is a thin line and the name hangs above it, outside the
  text flow, so a remote cursor never moves the text you are reading. It is a
  position relative to the text, so it stays on its character when someone
  inserts before it.
- Co-editing needs the realtime channel, and Studio handles its absence in two
  ways (`apps/studio/src/modules/content/coedit.tsx`):
  - **It never opens.** If the socket has not opened 8 seconds after the first
    co-edited field (`REALTIME_GRACE_MS`: a proxy or a native host that blocks
    WebSockets, a CMS without a realtime hub), every rich-text field goes back
    to the normal save with its optimistic lock (`If-Match` and the stale-draft
    merge). What was typed meanwhile is in the form, and a line under the
    field says live co-editing is unavailable.
  - **It drops after it was open.** The field stays co-edited. Your edits are
    still stored as you type, and other people's are fetched over HTTP every
    5 seconds until the socket is back; the status line says live updates are
    paused. With no network at all the status is offline, and everything merges
    on reconnect.
- A co-edited field is exempt from [soft locks](./editorial-ux.md): the focus
  badge still shows who is in it, but it is never read-only because someone
  else is typing, and typing in it takes no lock. With co-editing active the
  "also working on this item" banner says that rich-text fields merge and that
  only the other fields may overwrite each other.
- In a native desktop or mobile host nothing differs: the HTTP calls and the
  realtime ticket go through `getApiClient()`, and the socket address comes
  from `getApiBaseUrl()` (`apps/studio/src/lib/coedit/socket.ts`). A webview
  that cannot open the socket gets the fallback above.
- **Save** stores the other fields as before and checkpoints the co-edited
  ones. A checkpoint that only changed co-edited fields does not trigger the
  "changed by someone else" banner for the other fields.
- Undo and redo only undo your own changes.

## API

| Method and path | Purpose |
|---|---|
| `GET /api/v1/coedit/state?doc=&sv=` | Join or resync: the document state, or only what a client with state vector `sv` is missing, plus a doc grant for the room. |
| `POST /api/v1/coedit/updates` | Store one update: `{ doc, generation, updateId, update }` (base64 Yjs update). A retry with the same `updateId` is stored once and not relayed again. Send the realtime session id in `X-Lumi-Realtime-Session` so your own update is not echoed back. |
| `POST /api/v1/coedit/checkpoint` | Fold pending updates into the item (or version) now. |
| `POST /api/v1/coedit/reset` | `{ doc }`. Drop the pending updates of a stuck document whose unsaved work is all yours (any document, for an admin) and start a new generation from the stored value. Recorded in the activity log. |

`GET /state` also returns `canEdit`, `pending` (`{ updates, bytes, overdue }`)
and `checkpointError` (`null`, or `{ code, message }`). `POST /updates` returns
`checkpointError` when the checkpoint it triggered failed; the update itself is
stored. When an update makes a checkpoint due, the `generation` it returns is
the one after that checkpoint, which is higher when the checkpoint compacted.

`@lumibase/sdk` has a typed command for each route (`getCoEditState`,
`postCoEditUpdate`, `checkpointCoEdit`, `resetCoEdit` in
`packages/sdk/src/rest/coedit.ts`), and `coEditErrorCode(err)` reads the typed
error code of a rejected call; `LumiError.retryAfter` carries `Retry-After`.
Studio uses them.

Errors: `400 NOT_COEDITABLE` (not a rich-text field, a locale, a sensitive or
encrypted field), `409 NOT_COEDITABLE` (a stored value over the structure
limits), `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GENERATION_CHANGED`
(with the new `generation`), `409 CHECKPOINT_CONFLICT` (the item changed during
the checkpoint; retry), `409 CHECKPOINT_REFUSED` (the item refused the write: a
pin, a permission rule, a hook), `409 RESET_NOT_ALLOWED`, `413 TOO_LARGE` (the
content alone is over the size limit), `400 INVALID_UPDATE` (an update that
does not decode, adds anything other than the field's content, carries too many
clients' items, or nests the document past its limits), `422 VALIDATION` (the
item's validation at a checkpoint, or a document that cannot be converted to
rich text),
`429 RATE_LIMITED` (with `Retry-After`: too many updates, or a recovery
compaction less than a minute after the last one).

Realtime frames, on the existing studio socket:

| Direction | Frame |
|---|---|
| Client → room | `{ type: 'doc.join', doc, grant }` (again with a fresh grant to renew), `{ type: 'doc.leave', doc }`, `{ type: 'doc.awareness', doc, update }` |
| Room → client | `doc.joined`, `doc.left`, `doc.update` (`{ doc, generation, update }`), `doc.reset` (`{ doc, generation }`), `doc.awareness`, `doc.error` (`DOC_FORBIDDEN`, `DOC_GRANT_EXPIRED`, `DOC_GRANT_RENEW`, `DOC_NOT_JOINED`, `DOC_LIMIT`, `DOC_INVALID`, `DOC_READ_ONLY`, `DOC_INVALID_AWARENESS`) |

The socket itself opens only with a realtime ticket (`typ: "realtime"`, from
`POST /api/v1/realtime/ticket`); a doc grant or any other token signed with the
same secret is refused.

## Limits

`COEDIT_LIMITS` in `packages/contracts/src/coedit/limits.ts`:

| Limit | Value |
|---|---|
| One update | 256 KiB, the items of at most 8 clients |
| One document (encoded state) | 2 MiB |
| Element nesting / elements and text nodes | 64 levels / 20,000 |
| Pending updates per document | 300 and 1 MiB (a checkpoint is due at 100 or 256 KiB) |
| Updates per user and document | 300 per minute |
| Open fields per connection | 32 |
| Connections per document / per user and document | 64 / 8 |
| Awareness frame / its state | 4,096 base64 characters / 2 KiB |
| Compaction | state over 64 KiB and 8 times a fresh copy (once per 10 minutes), over 75 % of the size limit, or to fit an update at the size or pending cap (once per 60 seconds when the item refuses the checkpoint) |
| Idle document retention | 30 days (`COEDIT_IDLE_RETENTION_DAYS`) |

Every request decodes the document's last checkpoint plus its pending updates.
With these caps that is at most about 3 MiB of encoded Yjs, roughly 60 MB of
memory in the worst case measured (many one-character items that cannot be
merged), which leaves room in a 128 MB Workers isolate.

- **Localized rich-text values** (a `json` field holding `{ locale: document }`)
  are not co-edited yet; the document id already carries a locale for when
  they are.
- **Multiple Docker replicas**: stored updates, generation resets and the
  permission-change signal reach editors on every replica through the realtime
  transport (Redis, or Postgres `LISTEN/NOTIFY`; see
  [Multiple Docker replicas](./websockets-realtime.md#multiple-docker-replicas)).
  Two things stay on one replica:
  - Cursors and selections are relayed only between editors connected to the
    same replica. Editors on different replicas see each other's text, not each
    other's cursor.
  - The connection limits per document in the table above are counted by each
    replica on its own.

  Without a transport (`LUMIBASE_REALTIME_TRANSPORT=memory`, or no Redis and no
  database URL), or while it is down, updates from another replica do not
  arrive live. They are stored, and Studio fetches them when it renews the doc
  grant, about every 45 seconds.
- **Studio rooms sharded by region** receive item events and co-editing frames
  the same way: through the site's room.

## Data

| Table | Holds |
|---|---|
| `lumibase_coedit_documents` | One row per co-edited field: the Yjs state at the last checkpoint, its `generation`, and the hash of the value that checkpoint stored. |
| `lumibase_coedit_updates` | Updates acknowledged since that checkpoint, with their `update_id` and author. Deleted when a checkpoint folds them in. |

Both tables carry `site_id` and are under the `site_isolation` RLS policy.
Migration `0074_coedit_documents` also adds `lumibase_revisions.contributors`.

An hourly sweep (`apps/cms/src/services/coedit-retention.ts`; Docker at :29
under a leader lock, Workers from the hourly Cron Trigger) handles documents
idle for 30 days (no checkpoint, compaction or update):

- A document whose content version or field is gone, or whose item is in the
  trash with nothing pending, is deleted. Pending updates dropped that way are
  recorded in the activity log (`coedit.expired`).
- A document with nothing pending whose state is over 64 KiB is re-seeded from
  the stored value as a new generation, which drops its Yjs history. The row
  stays, so its generation never goes back.

Pending updates of a live document are never dropped: they wait for the next
editor, whose checkpoint stores them.
Verified by `apps/cms/src/services/__tests__/coedit-service.db.integration.test.ts`,
`apps/cms/src/services/__tests__/coedit-retention.db.integration.test.ts`,
`apps/cms/src/routes/__tests__/coedit.db.integration.test.ts` and, for two
participants with different permissions,
`apps/cms/src/routes/__tests__/coedit-permissions.db.integration.test.ts` on PostgreSQL,
and end to end, with two browsers typing into the same field of a real CMS
(merge, remote cursor position, 10 seconds offline, and the fallback without
WebSockets), by `apps/studio/e2e/coedit.e2e.mjs` (`pnpm -F @lumibase/studio test:e2e:coedit`
against a CMS started with `LUMIBASE_RELEASE_FLAGS=co-editing=on`; set
`COEDIT_E2E_CMS` to its URL).
