---
version: 4
sourceLang: en
lastUpdated: 2026-12-04T14:02:39.145Z
contentHash: fc6f3f8a3dfe3486
codeVerified: 2026-12-04T14:02:39.145Z
codeVerifiedHash: fc6f3f8a3dfe3486
codeVerifiedClaims: 20
---

# Governed retrieval

Governed retrieval gives AI skills the content that is relevant to their instruction, under the same tenant, row and field rules as the items API, and with an explicit per-site policy for what may be indexed or sent to an external provider. The design is ADR-016 (#1025); the work is epic #1027.

Status: in development on `epic/1027-governed-retrieval`. Off by default.

## What changes when it is on

- `aiContentAssist` samples the items most relevant to the instruction instead of the three most recently edited ones.
- Each collection gets a second search index, `{siteId}__{collection}__rag`, next to the full-text one. Every document in it is a *chunk*: text from exactly one field of one item.
- Retrieval results are re-read through `ItemService` before they are used, so a deleted item, a revoked field or an edit the index has not caught up with is never answered from the index.

## Turning it on

1. Run MeiliSearch (`MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`).
2. Set `LUMIBASE_RETRIEVAL_INDEX=true`. The `content-indexing` queue consumer then keeps the chunk index in step on every create, update and delete.
3. Optionally, configure an embedding and a rerank provider (`EMBEDDING_PROVIDER`, `RERANK_PROVIDER`, `VOYAGE_API_KEY`, see [Environment variables](../deployment/environment-variables.md)) and grant the site the transfers they need (below). Without them retrieval is lexical.

Existing items enter the chunk index when they are next written, or all at once with `rebuildRetrievalIndex` (`apps/cms/src/services/retrieval-index.ts`). Rebuild after turning on embeddings or changing `EMBEDDING_MODEL` / `EMBEDDING_DIMENSIONS`: vectors are versioned by model and size and are never compared across versions.

## Engines

| `LUMIBASE_RETRIEVAL_ENGINE` | Store | Needs |
| --- | --- | --- |
| `meili` (default) | the `__rag` index next to each full-text index | MeiliSearch; hybrid search needs Meilisearch 1.11 or later |
| `pgvector` | the `lumibase_retrieval_chunks` table (`apps/cms/src/services/retrieval-vector-store.ts`) | PostgreSQL with the `vector` extension (pgvector 0.8 or later for filtered HNSW scans) |

Migration `0058_retrieval_vectors` creates the pgvector table only where the extension is available, and is a no-op elsewhere. The table carries the item status, so a status row rule filters candidates inside the engine; the same holds for the Meilisearch index. Vector search orders equal distances by chunk id, so hidden rows cannot reorder visible results through ties.

## The data-egress policy (B179)

Reading an item does not imply that it may be indexed or sent to a third party. The site setting `aiRetrieval` holds two kinds of grant, per data class:

- `index`: content of that class may enter the chunk index the deployment operates.
- `transfer` to a destination: content of that class may leave to that destination, such as a model vendor for embedding or reranking, or an externally hosted index.

Data classes come from the field definition: `none`, `internal`, `pii`, `phi`, plus `encrypted` for encrypted fields. A query typed by a person is treated as `internal`.

```json
POST /api/v1/settings
{
  "key": "aiRetrieval",
  "value": {
    "grants": [
      { "action": "index", "dataClass": "none" },
      { "action": "index", "dataClass": "internal" },
      { "action": "transfer", "dataClass": "none", "destinationId": "voyage" },
      { "action": "transfer", "dataClass": "internal", "destinationId": "voyage" }
    ],
    "semanticRatio": 0.5
  }
}
```

- With no `aiRetrieval` setting, `none` and `internal` fields are indexed and nothing is transferred.
- A stored policy replaces that default entirely. A malformed one denies everything.
- Encrypted fields are never chunked: the indexer reads stored data and does not decrypt it.
- Hybrid search embeds the query only with a `transfer` grant for `internal` content to the embedding provider; otherwise it runs lexical and reports `query-transfer-denied`.
- Reranking runs only when the query and every candidate may be sent to the reranker; otherwise it is skipped and reported as `rerank-transfer-denied`.

## What a caller can observe

A caller restricted by a row rule or a field whitelist gets the visible items and nothing that counts what it cannot see: no engine or reranker scores, no candidate counts, no window metadata. Hidden fields are never candidates, because the query is filtered to readable fields before ranking.

One residual signal remains and is documented: a row rule that the index cannot express as a filter is checked after ranking. When enough hidden rows match a query to fill the candidate window (five times the requested count), fewer visible items come back. The tests in `apps/cms/src/services/__tests__/retrieval.test.ts` pin both the protected cases and this residual.

## Model providers

Embedding, reranking and generation are configured separately, and all of them resolve through one path, `apps/cms/src/services/ai-provider-resolution.ts`. With nothing registered, calls resolve from instance configuration. A deployment can register an `aiProviders` resolver (`registerPlatformSeams`) that returns, per site and operation, a provider, a model, a destination id and the name of the instance secret to use. A resolver failure or a missing credential stops the call with `503 AI_PROVIDER_RESOLUTION_FAILED`; there is no silent switch to another provider.

## Embedding cost controls

Every vector is a paid call to the embedding provider, and every item write on a collection with retrievable text reconciles that item's chunks. The indexer (`apps/cms/src/services/retrieval-index.ts`) bounds what that costs:

- **Change detection.** Each embedded chunk is kept in `lumibase_retrieval_embeddings` (migration `0059_retrieval_embedding_cache`) with the SHA-256 of its text and the `model@dimensions` it was embedded with. A chunk whose hash and version still match reuses its vector; only new or changed text goes to the provider, and identical texts are sent once. The vector is stored as soon as the provider answers, before the engine write, so a job the queue retries after an engine failure does not pay again.
- **Budget.** Every document-embedding call is charged to the site's embedding quota before it is sent (`apps/cms/src/services/embedding-quota.ts`): `AI_SITE_EMBEDDING_REQUESTS_PER_HOUR` (default `2000`) and `AI_SITE_EMBEDDING_TOKENS_PER_DAY` (default `5000000`). A site may tighten both in its `aiEmbedding` setting (`requestsPerHour`, `budgetPerDay`), never raise them. The counters use the runtime cache's atomic increment; if it is unavailable, the call is refused.
- **Refusals do not loop.** When the quota refuses a call, the job is not failed: the worker logs `retrieval embedding refused by the site budget` with the code (`AI_EMBEDDING_QUOTA_EXCEEDED`, `AI_EMBEDDING_BUDGET_EXCEEDED` or `AI_EMBEDDING_QUOTA_UNAVAILABLE`) and queues one `retrieval:reconcile` job for the items, delayed until the window resets (at most 12 hours per delay). Until then their old chunks stay and retrieval drops them as stale. A single call larger than the whole daily budget is not queued again.
- **Bounds.** At most 16 text fields, 32 chunks per field and 128 chunks in all are indexed per item, and one provider request carries at most 96 texts. A bulk create or update queues one `retrieval:reconcile` job per collection and 100 items, so their text is embedded together in as few requests as that allows.

Retries: the `content-indexing` queue delivers a failed job 3 times in all on both runtimes (Cloudflare `max_retries = 2`, then the dead-letter queue; Docker BullMQ `attempts: 3` with exponential backoff).

## Evaluation

`pnpm -F @lumibase/cms eval:retrieval` runs the R02 suite in `apps/cms/eval/retrieval/`: 80 queries in seven categories over a fixture corpus with a second site, drafts and hidden fields. Every strategy is also run on a control corpus without the hidden data; a result that differs from its control counts as a leak. The Gate A criteria in `criteria.v1.json` were frozen before any candidate was compared with the lexical baseline, and the held-out split is refused until the dataset is reviewed by a person.

`pnpm -F @lumibase/cms eval:retrieval:gate` applies those criteria to a held-out report (`apps/cms/eval/retrieval/gate.ts`). The decision it supports is recorded in [R06](../architecture/decisions/adr-016-r06.md).
