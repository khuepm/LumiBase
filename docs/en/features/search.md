---
version: 7
lastUpdated: 2026-12-20T08:58:13.826Z
sourceLang: en
contentHash: b0be9b78425e7501
codeVerified: 2026-12-20T08:58:13.826Z
codeVerifiedHash: b0be9b78425e7501
codeVerifiedClaims: 16
---

# Full-text Search

LumiBase integrates **MeiliSearch** as its full-text search backend, behind the
`SearchProvider` interface in `@lumibase/runtime`.

## Backend per runtime

| Runtime | Backend |
|---------|---------|
| Cloudflare | MeiliSearch Cloud over HTTP |
| Docker | Self-hosted MeiliSearch (port 7700, persistent volume) |

Both implement the same `SearchProvider` interface — application code never
needs to know which one is active.

To self-host the Docker backend on AWS (Lightsail / ECS Fargate) instead of
running it alongside the CMS, see
[Deploying MeiliSearch on AWS](../deployment/meilisearch-aws.md).

## API endpoint

`GET /api/v1/search?q=...&collection=...&locale=...&filter=...&sort=...&limit=...&offset=...`

| Param | Description |
|-------|-------------|
| `q` (required) | Query string |
| `collection` | Restrict to one collection. **Omit for cross-collection (global) search.** |
| `locale` | Search one language of translatable fields. See [Searching one language](#searching-one-language) |
| `filter` | MeiliSearch filter expression |
| `sort` | Sort directives, comma-separated (e.g. `_updatedAt:desc`) |
| `limit` | Default 20, max 200 |
| `offset` | Pagination cursor |

### Single-collection response

```jsonc
{
  "data": [ { "id": "...", "_collection": "articles", "_title": "...", "_updatedAt": "...", /* ...fields */ } ],
  "meta": { "totalHits": 12, "processingTimeMs": 3, "collection": "articles", "query": "ha noi", "limit": 20, "offset": 0 }
}
```

The requested `collection` is validated against the caller's own collections; an
unknown collection returns `404`.

### Cross-collection (global) response

When `collection` is omitted, the query fans out across every collection of the
caller's site (one scoped search each) and the hits are merged, each tagged with
its `_collection`. The fan-out is capped at 20 collections per request.

```jsonc
{
  "data": [ { "_collection": "articles", "id": "...", "_title": "..." }, { "_collection": "pages", "id": "...", "_title": "..." } ],
  "meta": { "totalHits": 7, "query": "ha noi", "collections": ["articles", "pages"], "truncated": false, "limit": 20, "offset": 0 }
}
```

This powers the Studio global command palette (⌘K).

### Searching one language

`locale=<code>` searches the content a reader of that language gets:

- A translatable field is matched on its value in that language. When the item has no value in that language, the value comes from the site's fallback chain, then the default language. A term that exists only in another language of an item that does have a value in the requested language is not matched.
- Fields that are not translatable are matched as usual, in any language.
- Each hit returns its translatable fields as one text value in that language (or `null`), and `_title` is derived from those values. Block content in a hit stays as stored. Read the item with `locale` to render it.
- `meta.locale` repeats the language. An unknown or disabled language returns `400 LOCALE_NOT_SUPPORTED`.
- A field with `searchable: false`, and a field the caller cannot read, are not searched.
- The fallback chain is applied when the item is indexed. There is no `fallback` parameter on search.

Without `locale` nothing changes: every language of a translatable field is matched, and hits return the stored `{ "<code>": value }` map.

The indexer adds the per-language text to each document of a collection that has translatable content, when the item is written. After you add or enable a language, change a fallback chain, or mark a field translatable, existing documents do not have that text. Until they are reindexed, a search in that language does not find them, and `meta.reindexRequired` lists the collection. This holds even after some items were written again: each document records the language setup it was indexed with (`_l10nv`), and the search counts the documents indexed under another setup. Reindex with the CLI below, or page by page through the API:

`POST /api/v1/search/reindex` (site admin) with `{ "collection": "posts", "cursor": null, "limit": 200 }` returns `{ data: { collection, indexed, nextCursor } }`. Call it again with `nextCursor` until it is `null`. `limit` is at most 500. The last page also removes documents still indexed under an older language setup whose item no longer exists, and reports how many as `removed`; a document of an existing item is never removed.

### SDK

```typescript
import { search } from "@lumibase/sdk";

// Cross-collection (global)
const { data, meta } = await client.request(search("ha noi"));
// Single collection
await client.request(search("ha noi", { collection: "articles", limit: 10 }));
// One language
await client.request(search("ngua", { collection: "articles", locale: "vi" }));
```

## Vietnamese support

MeiliSearch normalizes diacritics out of the box, so a query typed **without
diacritics matches text with diacritics** — `ha noi` → "Hà Nội", `da nang` →
"Đà Nẵng". No extra configuration is needed for this.

On top of that, indexes are configured (`defaultIndexSettings`) with:

- **Vietnamese stop words** (`và`, `của`, `là`, `các`, …) to improve relevance.
- **Raised typo-tolerance thresholds** (`oneTypo: 4`, `twoTypos: 8`) — Vietnamese
  has many short tokens where aggressive fuzzy matching adds noise.
- A normalized **`_title`** boosted ahead of the collection's own searchable fields.

## Auto-indexing

Hooks run automatically:

- **Item create** → enqueue an index job via `QueueProvider`.
- **Item update** → re-index.
- **Item delete** → remove from the index.

The `content-indexing` worker (`registerContentIndexingWorker`) consumes the
queue and calls `searchProvider.index(...)` / `delete(...)`. Docker/Node wires
it in `serve.ts`. Cloudflare Workers runs the same handler from its `queue()`
export (`apps/cms/src/cloudflare-content-queue.ts`), on the
`lumibase-content-indexing-<profile>` queue bound as `CONTENT_INDEXING_QUEUE`.
Before backlog B131 the Worker had no such queue, so on Workers the index never
saw a content change. When no queue is configured, or the Worker has no
`content-indexing` binding, `ItemService` indexes inline. On Workers without
`MEILISEARCH_HOST`, the consumer acks jobs without indexing.

Jobs are applied as they arrive, and a failed job is retried later, after newer
jobs for the same item may already have run. So the worker re-reads the item row
before it applies a `search:index` snapshot. A deleted or missing item is removed
from the index instead, so a retry cannot bring a deleted item back. Each job
carries `dataHash`, a SHA-256 of the stored `data` at the write that produced it.
If the stored data has changed since, the snapshot is skipped, because the newer
write enqueued its own job. This needs a database connection on both runtimes
(`rotatorDb` on Docker, the system connection on Workers).

Jobs enqueued before this check existed have no `dataHash`. The worker indexes
such a job only when its `data` equals the stored data, and otherwise drops it
with a warning, so an old snapshot cannot overwrite a newer entry. After an
upgrade with jobs still queued, run `lumibase reindex` to restore any entry a
dropped job left out of date.

### Reindex CLI

Rebuild indexes from the database (bootstrap a new instance, or rebuild after
changes):

```bash
lumibase reindex                      # every collection of every site
lumibase reindex --site <siteId>      # one site
lumibase reindex --site <siteId> --collection posts
```

Requires the same env as the server (`DATABASE_URL`, `MEILISEARCH_HOST`,
`MEILISEARCH_API_KEY`, `LUMIBASE_RUNTIME`).

## SearchProvider interface

```typescript
interface SearchProvider {
  index(collection: string, documents: Doc[]): Promise<void>;
  search(collection: string, query: string, options?: SearchOptions): Promise<SearchResult>;
  delete(collection: string, ids: string[]): Promise<void>;
  getIndex(collection: string): Promise<IndexInfo>;
  configureIndex(collection: string, settings: SearchIndexSettings): Promise<void>;
}

interface SearchOptions {
  filter?: string;
  sort?: string[];
  limit?: number;
  offset?: number;
  attributesToRetrieve?: string[];
}
```

Filter, sort and pagination are forwarded directly to MeiliSearch — see the
[MeiliSearch search reference](https://www.meilisearch.com/docs/reference/api/search)
for syntax.

## Multi-tenancy

The physical index name is always `{siteId}__{collection}` (see
`searchIndexName`). Every index/search/delete call goes through this helper, and
the `/search` route additionally validates the requested collection belongs to
the caller's site — so a tenant can neither name nor reach another tenant's index.

## Configuration

```bash
# Docker
MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=<master key>

# Cloudflare (MeiliSearch Cloud)
MEILISEARCH_HOST=https://<your-instance>.meilisearch.io
MEILISEARCH_API_KEY=<cloud api key>
```

## Alternatives

See `apps/docs/content/guides/tooling-recommendations.md` for alternative search
backends (Typesense, Elasticsearch) — swap by writing a new `SearchProvider`
adapter.
