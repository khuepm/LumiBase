---
version: 2
lastUpdated: 2026-12-19T02:44:08.232Z
sourceLang: vi
translatedFrom: vi
sourceHash: aacc0f2f12680010
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-19T02:44:08.232Z
codeVerifiedHash: aacc0f2f12680010
codeVerifiedClaims: 8
---

# Bookmarks & Presets

> A preset is a shareable list-view state. A bookmark is a preset with a name + icon that appears in the navigation.

## 1. Model

The `presets` table:
- `bookmark` null → the collection's default view for that scope (`userId` or `roleId`).
- `bookmark` set to text → a named bookmark.
- Scope precedence: user > role > site default.

Example `layoutQuery` structure:
```json
{
  "tabular": {
    "fields": ["title","status","user_updated","updated_at"],
    "page": 1,
    "limit": 50,
    "sort": ["-updated_at"]
  }
}
```

`filter`:
```json
{
  "_and": [
    { "status": { "_in": ["draft","review"] } },
    { "user_created": { "_eq": "$CURRENT_USER" } }
  ]
}
```

## 2. UX

- On a collection's list page: a "Presets" dropdown showing the user/role/site bookmarks.
- Save current view as: prompts for name + icon + colour + scope (Me / Role X / Everyone).
- Edit / Delete / Set default.

## 3. Smart presets (USP)

- A `refreshInterval` option (seconds) → auto re-fetch.
- A `subscribe: true` option → opens a WebSocket subscription matching the filter; a realtime chip appears in the preset header.
- An `alert` option: if the count exceeds a threshold → create a notification for the owner (Phase 2).

## 4. API

- `GET /presets?collection=&scope=` (automatically merges user/role/site).
- `POST /presets` / `PATCH /presets/:id` / `DELETE /presets/:id`.
- `POST /presets/:id/subscribe` → returns the WS topic.

## 5. UI components

- `PresetSwitcher`, `PresetSaveDialog`, `PresetManagePage` (Settings → Presets).

## 6. Collection data tables (epic #1256)

The Studio item list stores how it is shown in the preset above:

```json
{
  "layoutQuery": { "sort": { "field": "title", "dir": "asc" } },
  "layoutOptions": { "table": { "version": 1, "columns": ["id", "status", "title", "author.name", "updated_at"] } },
  "filter": { "status": { "_in": ["draft", "review"] } }
}
```

- **Header sorting.** Clicking a header goes ascending → descending → the collection's default order. Headers carry `aria-sort`; the sorted column shows an arrow. The API always adds `id` as a tie-breaker, so paging through equal values never repeats or skips a row.
- **Columns.** The "Columns" button adds, hides and reorders columns (drag and drop, or the Move up/Move down buttons from the keyboard). `id` is always pinned. A layout equal to the default is not stored (`table` is dropped). A field that shares its name with a system column (for example a field named `status`) is stored under the key `field:status`.
- **Manual order.** When the collection has `meta.manualSort` on (Data model → Display → Manual order), the table gets an Order column. With that column selected (sort `sort` ascending) and `update` permission, rows are dragged into place, or moved with Alt+↑/↓. A failed save restores the previous order.
- **Search and filters.** The search box (kept in the URL as `q`, not stored in the preset) is ANDed with the filters: `_contains` over up to 20 readable, unencrypted text fields, plus `id _starts_with`. The filter builder offers only the operators and inputs that suit the field's type. Adding a filter on a hidden field shows its column; removing the filter hides the column again only if the filter added it and the user has not edited the columns since.
- **Relation columns.** `author.name` shows a field of the related item. The data comes with the list request through `deep` (no request per row). To-many relations show the first 3 values and a count (`25+` past the limit). Through a many-to-one relation, the column also sorts and filters.
- **Permissions.** Only readable fields are offered to pick, sort or filter. Sorting or filtering through a relation also needs read access to the related collection and that field; the API checks again and answers `403 FIELD_FORBIDDEN` before running the query, so hidden values cannot be inferred.
- **Old presets.** A preset that names a deleted or no longer readable field still opens, without that column, sort or filter. Opening a list never writes a preset by itself; only the user's own changes update their default preset.

The other Studio list tables (users, roles, policies, API keys, collections, activity) use the same sortable header. Lists loaded in full sort in the browser; the activity log loads only the newest 100 entries, so it sorts on the server (`GET /activity?sort=-action`).

## 7. Tasks: Phase MVP-C2.
