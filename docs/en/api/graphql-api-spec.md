---
version: 5
lastUpdated: 2026-12-20T08:54:32.903Z
sourceLang: en
contentHash: fb4edf6b5266ab41
codeVerified: 2026-12-20T08:54:32.903Z
codeVerifiedHash: fb4edf6b5266ab41
codeVerifiedClaims: 14
---

# GraphQL API Specification

> **Status:** v1 — content items only (query + mutation). See
> [ADR-009](../architecture/decisions/adr-009-graphql-yoga.md) for rationale.
> For the full REST surface see [`hono-api-spec.md`](./hono-api-spec.md).

## Endpoint

```
POST /api/v1/graphql      # operations (queries + mutations)
GET  /api/v1/graphql      # GraphiQL / introspection (non-production only)
```

The endpoint lives inside the authenticated `/api/v1` surface, so it requires
the same headers as REST:

| Header | Required | Notes |
|---|---|---|
| `Authorization: Bearer <token>` | yes, unless the site serves the [public realm](#public-realm-anonymous) | Same tokens as REST (dev token, CF Access JWT, API key, custom JWT). |
| `X-Lumi-Site: <siteId>` | yes (unless resolved by subdomain) | Tenant scope. |
| `Content-Type: application/json` | yes for POST | Standard GraphQL-over-HTTP body. |

Request body: `{ "query": "...", "variables": { ... }, "operationName": "..." }`.

## Dynamic schema

The schema is **built per tenant at runtime** from that site's
`collections` / `fields`. For every collection `X` you get:

| Operation | Field | Returns |
|---|---|---|
| List | `X(filter, sort, limit, offset, status, search)` | `[X!]!` |
| Detail | `X_by_id(id)` | `X` |
| Create | `create_X(data, status, sort)` | `X!` |
| Update | `update_X(id, data, status, sort)` | `X!` |
| Delete | `delete_X(id)` | `Boolean!` (soft delete) |

Plus a meta field `_collections: [String!]!` listing the exposed collections.

### Object fields

Every item type exposes the structural columns `id`, `status`, `sort`,
`createdAt`, `updatedAt`, `userCreated`, `userUpdated`, and an escape-hatch
`_data: JSON` (the full, permission-masked data blob). Each declared content
field is surfaced with a mapped scalar:

| LumiBase field type | GraphQL type |
|---|---|
| `boolean` | `Boolean` |
| `integer` | `Int` |
| `float`, `decimal` | `Float` |
| `bigInteger` | `String` (avoids 53-bit precision loss) |
| `datetime` (canonical), `dateTime` (legacy), `date`, `time`, `timestamp` | `DateTime` (ISO-8601 string) |
| `string`, `text`, `uuid`, `hash`, `slug`, `code`, `color` | `String` |
| `json`, `csv`, `geometry`, `files` | `JSON` |

A content field whose name collides with a structural column (e.g. `status`)
is not duplicated — the column wins.

### Nested relations

`m2o` and `o2m` relations are surfaced as **nested object fields** (named by
the Directus-style relation alias) and resolved lazily through `ItemService`,
so permission/tenancy enforcement applies to related items too:

- **m2o** → a single nested object (e.g. `posts.author`), resolved by the
  foreign key via `ItemService.detail`; returns `null` if missing.
- **o2m** → a list (e.g. `authors.posts(limit, offset)`), resolved by a
  back-reference filter via `ItemService.list`.

```graphql
query {
  posts_by_id(id: "p1") {
    title
    author { name }            # m2o
  }
  authors_by_id(id: "a1") {
    name
    posts(limit: 10) { title } # o2m
  }
}
```

`m2m` / `m2a` relations are not yet nested — use the `_data` JSON escape hatch
to read their raw values. Query depth is capped (see [Abuse guards](#abuse-guards))
to bound nested relation traversal.

## Arguments

- **`filter`** (`JSON`) — the same tree-shaped filter as REST, e.g.
  `{ "_and": [ { "status": { "_eq": "published" } } ] }`. Operators:
  `_eq, _neq, _in, _nin, _gt, _gte, _lt, _lte, _contains, _starts_with,
  _ends_with, _null, _nnull, _and, _or`.
- **`sort`** (`[String!]`) — field tokens, `-` prefix for descending.
- **`limit`** / **`offset`** — pagination (max limit 200).
- **`status`** — filter by workflow status.
- **`search`** — full-text search via the configured SearchProvider.

## Abuse guards

Every operation is validated *before* it runs against two static limits, so an
abusively expensive query is rejected at parse time without touching a
resolver (CWE-770). Both run in all environments; introspection is additionally
disabled outside development.

- **Depth limit** — caps field nesting depth. A query deeper than the limit is
  rejected with `Query exceeds the maximum depth of N.`
- **Cost limit** — caps a static *cost* score, catching queries that are
  shallow yet wide (many parallel fields, large `limit`s, or the same field
  aliased repeatedly) which the depth limit alone lets through. Each field
  costs 1; a list field's subtree is multiplied by its pagination argument
  (`limit`/`first`/`last`/`pageSize`), or a default when that argument is
  absent or passed as a variable. Nested lists multiply through. Over-budget
  queries are rejected with `Query exceeds the maximum cost of N.`

| Guard | Default | Env override |
| --- | --- | --- |
| Max depth | 12 | — (compile-time constant) |
| Max cost | 1000 | `LUMIBASE_GQL_MAX_COST` |
| Default list size (cost multiplier when no literal pagination arg) | 20 | `LUMIBASE_GQL_DEFAULT_LIST_SIZE` |
| Max list multiplier (upper clamp per list field) | 100 | `LUMIBASE_GQL_MAX_LIST_MULTIPLIER` |

> A large literal `limit` is clamped to *max list multiplier* for scoring, so a
> single `articles(limit: 999999)` deterministically exceeds the cost budget
> rather than overflowing it. Because the cost is static, a `limit` passed as a
> variable (`$n`) is scored at *default list size*, not its runtime value — a
> deliberately conservative estimate. Raise `LUMIBASE_GQL_MAX_COST` if a
> legitimate query is rejected.

## Public realm (anonymous)

When a site has enabled public access (it has a `public` role), a request with
**no credential at all** reaches `/api/v1/graphql` (`GET` or `POST`) as the
anonymous principal, the same one the REST read paths use (#356). What it gets:

- **A read-only schema.** It has no `Mutation` and no `Subscription` type, so a
  write cannot even be expressed. As a second guard, any non-query operation is
  rejected at validation with `PUBLIC_READ_ONLY`, before a resolver runs.
- **Only readable collections.** The schema names only the collections the
  `public` role may `read`; relation fields to other collections are left out,
  and `_collections` lists only those. Each collection type names only the
  fields the role may read, so asking for a hidden field fails validation with
  `Cannot query field`, exactly like a field that does not exist. A grant or
  revoke shows up on the next request, not after the 60-second schema cache.
- **The REST rules for every read.** Resolvers go through `ItemService` with the
  `public` role: site scoping, row filters (published rows only by default),
  field masks, soft-delete filtering, and the `live` publication cohort whatever
  `publicationState` asks for.
- **Introspection off**, in every environment, unless the site opened its API
  description to the public realm (`PUT /api/v1/openapi/config` with
  `{ "enabled": true, "realms": ["public", …] }`). GraphiQL is never served to
  anonymous callers. "Did you mean …?" hints are removed from validation errors,
  so field and type names cannot be guessed one hint at a time.
- **Tighter limits**: depth 8 (`LUMIBASE_GQL_PUBLIC_MAX_DEPTH`) and cost 300
  (`LUMIBASE_GQL_PUBLIC_MAX_COST`); list size and multiplier as above.

A site without public access keeps answering `401 UNAUTHENTICATED`. Signed-in
callers and API keys are unchanged.

## Examples

```graphql
# List published articles
query ($limit: Int) {
  articles(status: "published", limit: $limit, sort: ["-updatedAt"]) {
    id
    title
    updatedAt
  }
}
```

```graphql
# Create an article
mutation {
  create_articles(data: { title: "Hello", body: "..." }, status: "draft") {
    id
    title
    status
  }
}
```

## Subscriptions

Each collection exposes `Subscription.<collection>_events`, streaming
create/update/delete events over Server-Sent Events (GraphQL Yoga's default
subscription transport — connect with `GET` and `Accept: text/event-stream`).

```graphql
subscription {
  articles_events {
    action     # "create" | "update" | "delete"
    itemId
    item       # JSON payload of the changed item
  }
}
```

Events are bridged from the per-site **SiteRoom Durable Object** realtime
channel (the same fan-out used by the WebSocket realtime API), so delivery is
cross-isolate-correct on Cloudflare. Where no Durable Object is bound (e.g.
Docker dev), the subscription is a no-op stream. Field-level masking of
streamed payloads is a planned refinement — for now the `item` payload mirrors
the realtime event body.

## Errors

GraphQL responds with HTTP 200 and an `errors[]` array. Each error carries an
`extensions.code` matching the REST vocabulary:

```json
{
  "data": null,
  "errors": [
    { "message": "no read", "extensions": { "code": "PERMISSION_DENIED", "status": 403 } }
  ]
}
```

Common codes: `VALIDATION`, `PERMISSION_DENIED`, `NOT_FOUND`,
`UNAUTHENTICATED`, `INVALID_FILTER`, `INTERNAL`.

## Governance guarantees

Resolvers delegate to `ItemService`, so GraphQL inherits the same guarantees
as REST: per-tenant `site_id` scoping + RLS, permission row/field masking,
soft-delete filtering (`deletedAt`), revision/provenance writes, HITL pins,
realtime broadcast, and search indexing.

## SDK usage

```ts
import { createLumiClient, graphql } from "@lumibase/sdk";

const client = createLumiClient({ url, token, siteId }).with(graphql());

const { articles } = await client.query<{ articles: Array<{ id: string }> }>(
  `query ($limit: Int) { articles(limit: $limit) { id title } }`,
  { limit: 10 },
);
```

## Out of scope (v1)

m2m/m2a nested relations, persisted queries, field-level masking of
subscription payloads, and a GraphQL surface for admin/schema/users. See
ADR-009 "Future work".
