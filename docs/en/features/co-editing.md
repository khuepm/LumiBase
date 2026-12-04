---
sourceLang: en
version: 4
lastUpdated: 2026-12-04T20:50:24.545Z
contentHash: 6527c7879c3d1d35
codeVerified: 2026-12-04T20:50:24.545Z
codeVerifiedHash: 6527c7879c3d1d35
codeVerifiedClaims: 28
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

Co-editing is off until a site admin enables it for the site, with the
settings key `coEditing`:

```http
POST /api/v1/settings
{ "key": "coEditing", "value": { "enabled": true } }
```

While it is off, every `/api/v1/coedit` route answers `404`, and Studio edits
rich-text fields through the normal save.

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

## Who can co-edit

- A signed-in person in Studio. API keys, frontend sessions and anonymous
  callers get `403`.
- Joining a field needs **read access to that field**, unmasked, on that item;
  every update needs **update access**. These are the same checks the REST item
  API makes (`PermissionService` and the field whitelist).
- Fields with a sensitivity class other than `none`, and encrypted fields, are
  not co-edited: a Yjs document carries its history, which cannot be masked per
  collaborator.
- The room only forwards a field's updates to sessions holding a **doc grant**
  for it: a signed token the CMS issues with each `GET /state`, valid for 60
  seconds and renewed by Studio while the field is open. If a person loses read
  access, the renewal is refused and the room stops sending them the field
  within that minute. Writes are checked on every request.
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

The field's own validation (its type and options, such as `maxLength`) runs on
every update before it is stored, and an update that breaks a rule the document
did not already break goes back to its author with `422 VALIDATION`; it never
reaches the others. Studio then reloads the stored text and keeps the refused
version on screen, with the reason, for an explicit decision. States an edit
passes through are not refused: a required field may be emptied and retyped,
and a value that already breaks a rule (tightened later) can be repaired step
by step. Those wait for the checkpoint.

A checkpoint can keep failing: the field is empty but required, a pin, a
permission rule or a hook refuses the write. It does not stop the other
editors: the failure is reported, and the save is retried with the next
updates. Pending updates would still pile up, so the CMS bounds them per
document: at most 300 pending updates and 1 MiB. Past either, an update is accepted only if the
checkpoint that folds it in succeeds — so an edit that fixes what the item
refuses still goes through. Otherwise it is refused with
`409 CHECKPOINT_FAILING`, and `reason` carries the checkpoint's error and
`contributors`, the people whose unsaved work it would have folded in.

- Every update whose checkpoint failed says so (`checkpointError` in the
  response), and so does `GET /state` when the checkpoint it attempted failed.
- Studio keeps the refused edits in the editor, shows why the field cannot be
  saved, and sends them again; when a collaborator fixes the content, they go
  through.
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
- Deleted text stays in the state as history (about 9 bytes a character when
  typed out of order). An update may add at most 32 KiB of history beyond the
  growth of its content (`400 INVALID_UPDATE`), and one user at most 256 KiB
  per document every 10 minutes (`429 RATE_LIMITED`).
- An update that would grow the document past its size limit is refused, but
  one that shrinks it (deleting content) is always accepted.
- A checkpoint whose state has grown far larger than its content (over 64 KiB
  and 8 times a fresh copy) compacts it into a new generation, at most once per
  document every 10 minutes; past 75 % of the size limit it compacts whenever
  that frees room. Editors reload, nothing that was stored is lost, and text an
  editor had not saved yet is kept on their screen until they decide.
- An outside write that drops unsaved updates (a new generation) is recorded
  in the activity log too (`coedit.reseed`).

## Studio

- A co-edited field shows a status line under the editor: saved, saving,
  offline (changes are kept and will sync), replaced elsewhere, not saved
  because the item refuses the edits, or not saved.
- Each other editor's cursor and selection is shown with their name and a
  colour.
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
stored.

Errors: `400 NOT_COEDITABLE` (not a rich-text field, a locale, a sensitive or
encrypted field), `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GENERATION_CHANGED`
(with the new `generation`), `409 CHECKPOINT_CONFLICT` (the item changed during
the checkpoint; retry), `409 CHECKPOINT_REFUSED` (the item refused the write: a
pin, a permission rule, a hook), `409 CHECKPOINT_FAILING` (with `reason`),
`409 RESET_NOT_ALLOWED`, `413 TOO_LARGE`, `400 INVALID_UPDATE` (an update that
does not decode, adds anything other than the field's content, carries too many
clients' items, or nests the document past its limits), `422 VALIDATION` (also
for an update the field's validation refuses), `429 RATE_LIMITED` (with
`Retry-After`).

Realtime frames, on the existing studio socket:

| Direction | Frame |
|---|---|
| Client → room | `{ type: 'doc.join', doc, grant }` (again with a fresh grant to renew), `{ type: 'doc.leave', doc }`, `{ type: 'doc.awareness', doc, update }` |
| Room → client | `doc.joined`, `doc.left`, `doc.update` (`{ doc, generation, update }`), `doc.reset` (`{ doc, generation }`), `doc.awareness`, `doc.error` (`DOC_FORBIDDEN`, `DOC_GRANT_EXPIRED`, `DOC_NOT_JOINED`, `DOC_LIMIT`, `DOC_INVALID`, `DOC_READ_ONLY`, `DOC_INVALID_AWARENESS`) |

The socket itself opens only with a realtime ticket (`typ: "realtime"`, from
`POST /api/v1/realtime/ticket`); a doc grant or any other token signed with the
same secret is refused.

## Limits

`COEDIT_LIMITS` in `packages/contracts/src/coedit/limits.ts`:

| Limit | Value |
|---|---|
| One update | 256 KiB, the items of at most 8 clients, 32 KiB of history |
| History per user and document | 256 KiB per 10 minutes |
| One document (encoded state) | 2 MiB |
| Element nesting / elements and text nodes | 64 levels / 20,000 |
| Pending updates per document | 300 and 1 MiB (a checkpoint is due at 100 or 256 KiB) |
| Updates per user and document | 300 per minute |
| Open fields per connection | 32 |
| Connections per document / per user and document | 64 / 8 |
| Awareness frame / its state | 4,096 base64 characters / 2 KiB |
| Compaction at checkpoint | state over 64 KiB and 8 times a fresh copy (once per 10 minutes), or over 75 % of the size limit |

Every request decodes the document's last checkpoint plus its pending updates.
With these caps that is at most about 3 MiB of encoded Yjs, roughly 60 MB of
memory in the worst case measured (many one-character items that cannot be
merged), which leaves room in a 128 MB Workers isolate.

- **Localized rich-text values** (a `json` field holding `{ locale: document }`)
  are not co-edited yet; the document id already carries a locale for when
  they are.
- **Multi-node Docker**: the in-process hub relays only between sessions on the
  same process. Edits are still stored and merge on the next resync, but live
  updates between two replicas need the shared hub of #354.
- **Studio rooms sharded by region** receive item events and co-editing frames
  the same way: through the site's room.

## Data

| Table | Holds |
|---|---|
| `lumibase_coedit_documents` | One row per co-edited field: the Yjs state at the last checkpoint, its `generation`, and the hash of the value that checkpoint stored. |
| `lumibase_coedit_updates` | Updates acknowledged since that checkpoint, with their `update_id` and author. Deleted when a checkpoint folds them in. |

Both tables carry `site_id` and are under the `site_isolation` RLS policy.
Migration `0058_coedit_documents` also adds `lumibase_revisions.contributors`.
Verified by `apps/cms/src/services/__tests__/coedit-service.db.integration.test.ts`
and `apps/cms/src/routes/__tests__/coedit.db.integration.test.ts` on PostgreSQL.
