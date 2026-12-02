---
sourceLang: en
version: 1
lastUpdated: 2026-12-02T10:57:10.864Z
contentHash: 421fa30ba1bb67b8
codeVerified: 2026-12-02T10:57:10.864Z
codeVerifiedHash: 421fa30ba1bb67b8
codeVerifiedClaims: 22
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
  one is 10 seconds old.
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

## Studio

- A co-edited field shows a status line under the editor: saved, saving,
  offline (changes are kept and will sync), replaced elsewhere, or not saved.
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

Errors: `400 NOT_COEDITABLE` (not a rich-text field, a locale, a sensitive or
encrypted field), `403 FORBIDDEN`, `404 NOT_FOUND`, `409 GENERATION_CHANGED`
(with the new `generation`), `409 CHECKPOINT_CONFLICT` (the item changed during
the checkpoint; retry), `413 TOO_LARGE`, `400 INVALID_UPDATE` (an update that
does not decode, or that adds anything other than the field's content),
`422 VALIDATION`.

Realtime frames, on the existing studio socket:

| Direction | Frame |
|---|---|
| Client → room | `{ type: 'doc.join', doc, grant }` (again with a fresh grant to renew), `{ type: 'doc.leave', doc }`, `{ type: 'doc.awareness', doc, update }` |
| Room → client | `doc.joined`, `doc.left`, `doc.update` (`{ doc, generation, update }`), `doc.reset` (`{ doc, generation }`), `doc.awareness`, `doc.error` (`DOC_FORBIDDEN`, `DOC_GRANT_EXPIRED`, `DOC_NOT_JOINED`, `DOC_LIMIT`, `DOC_INVALID`) |

## Limits

`COEDIT_LIMITS` in `packages/contracts/src/coedit/limits.ts`: 256 KiB per
update, 4 MiB per document, a checkpoint after at most 500 pending updates,
32 open fields per connection. Awareness frames are at most 16 KiB.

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
