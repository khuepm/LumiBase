---
title: Caching
description: Edge HTTP cache, application CacheProvider, and cache-penetration defences
version: 15
lastUpdated: 2026-12-12T19:06:15.684Z
sourceLang: en
contentHash: 8cba38fa1fe623f9
codeVerified: 2026-12-12T19:06:15.684Z
codeVerifiedHash: 8cba38fa1fe623f9
codeVerifiedClaims: 24
---

# Caching

LumiBase caches on three layers: HTTP/edge (`Cache-Control` + ETag on the Delivery API), application cache (`CacheProvider` — Workers KV or Redis), and short-lived process caches. Invalidation is tag-oriented where the provider supports it (see [ADR-004](../architecture/decisions/adr-004-tag-based-cache-invalidation.md)).

## How far invalidation reaches

A request is answered by the first layer that has it, and each layer keeps a copy on the way back. "Invalidate the cache" therefore has to name a layer — tag purge reaches one of them, and the layers in front of it expire on their own clock:

| Layer | What holds the copy | How it is revoked | Worst-case staleness |
|-------|--------------------|-------------------|----------------------|
| Browser | The user's own cache | **Nothing reaches it.** Change the URL instead — see the section above | Whatever `max-age` you promised |
| CDN / edge | `EdgeCacheProvider` (`caches.default` on Workers; no-op on Docker) | `purge({urls, tags})` — tag purge, falling back to URL purge; see below | `s-maxage` (default 60s) when purge is unavailable |
| Reverse proxy | Caddy | Not a cache — it proxies, no caching directive is configured | n/a |
| In-process | `withProcessCache` over the permission bundle, plus the single-flight map in `createSwrCache` | Not invalidated — entries are only reachable under a versioned key, so a version bump makes them unaddressable | 5s process TTL |
| Application cache | `CacheProvider` — Redis or Workers KV | `invalidateByTag`, `POST /api/v1/utils/cache/purge` | Immediate on Redis; KV is eventually consistent (~60s) |
| Database | Postgres buffer pool, OS page cache | Not ours to manage | n/a |

**The browser layer has no revocation channel at all**, by design of HTTP. That is why the `immutable` rule above is a rule and not a preference.

### Purging the edge

Purging by tag is one call however many URLs are affected, and it reaches copies this process never recorded. Purging by URL needs no tag support at the CDN but only reaches what we indexed. Whether an account can do the first is not visible from code, so LumiBase does not make you configure the answer — it tries tags and falls back:

1. Every publicly cacheable delivery response carries `Cache-Tag: deliver:<siteId>, items:<siteId>:<collection>` and records its URL under those same tags in `edgeurls:<tag>` — capped at 200 URLs per tag.
   Each URL is added to a set rather than appended to a shared list, so concurrent cache misses never drop each other's URL: a Redis sorted set (`lumi:set:edgeurls:<tag>`, trimmed to the newest 200 on write), or on Workers KV one key per add (`lumi:set:edgeurls:<tag>:<reverse time>:<sha256(url)>`, so `list` returns the newest first and a purge takes the newest 200 however many adds there are; the rest expire on their TTL). A re-recorded URL replaces its previous key through a per-URL pointer (`lumi:setptr:edgeurls:<tag>:<sha256(url)>`), so a hot URL holds one key and cannot crowd other recent URLs out of the read.
2. A write calls `invalidateItemsTag` / `invalidateDeliverTag`, which reads that set and hands both the tag and the URLs to `EdgeCacheProvider.purge()`. Only after the purge call returns are URLs removed from the index, and only the ones it reached: if it throws, or the provider reports URLs it could not purge (`EdgeCacheProvider.purgeWithOutcome` — the Cloudflare provider names each URL batch the zone API refused), those URLs stay indexed and the next purge of the tag retries them, until their TTL — the edge copy's own lifetime — runs out. A pre-upgrade JSON list is kept whole while any of its URLs failed.
3. The provider clears the local colo through `caches.default.delete`, then — when `CF_PURGE_ZONE_ID` + `CF_PURGE_API_TOKEN` are set — calls the zone purge API with the **tag**, and only if that call is refused retries with the **URL** list, in batches of 30.

The fallback is why the URL index exists at all. Where tag purge works, the index is redundant; where it does not, it is the whole mechanism.

The URL recorded there is the **canonical** edge key, not the raw request URL: only `locale`, `lang`, `provenance=true` and `preview=true` (or `draft=true`, stored as `preview=true`) survive, in that order. Any other query parameter is dropped before `edgeCache.match/put`, so `?utm_source=…` or `?r=<random>` neither creates a new edge copy nor pushes real page URLs out of the 200-entry index. A preview read (`preview=true` or `draft=true`) never touches the edge: it skips `edgeCache.match/put` and the application cache and answers `Cache-Control: no-store`, so a just-saved page shows at once and the preview response never becomes a shared copy.

A `304 Not Modified` is never written to the edge. It answers one client's conditional request, and the edge key carries no request headers, so a stored 304 would be served with an empty body to the next client that has nothing cached. An edge hit answers `If-None-Match` itself by comparing it with the stored copy's `ETag`.

Without those two variables the purge degrades to colo-local, which is **not** global invalidation: other PoPs keep serving until `s-maxage`. Configure them for any deployment where a content fix has to land faster than the `s-maxage` window.

Everything on this path fails soft. A lost index entry, an expired token, a 403 from the purge API — each degrades to the old behaviour (expire on `s-maxage`) and none of them fails the write that triggered the purge. `lumibase_cache_operations_total{op="purgeEdge"}` separates `ok` from `error` so the difference is visible.

| Variable | Meaning |
|----------|---------|
| `CF_PURGE_ZONE_ID` | Cloudflare zone id for global edge purge. Absent → colo-local purge only. |
| `CF_PURGE_API_TOKEN` | API token holding the `Cache Purge` permission on that zone. |

### The in-process layer

A hit in Redis or Workers KV still costs a network round-trip; a hit in process memory does not. `withProcessCache` holds decoded values in the isolate that computed them, in front of the shared cache.

It is applied to **one** thing today: the compiled permission bundle, read on nearly every authenticated request. Two rules make that safe, and both are load-bearing:

- **Only keys that carry a version segment.** `perm:{site}:v{n}:{principal}` addresses an immutable value — a permission change bumps the pointer, the next read addresses a different key, and the stale entry is never read again. Nothing in this layer can be invalidated across instances, so a key whose value can change underneath it must never be wrapped.
- **Never the version pointer itself.** That pointer is read from the shared cache on every request. Caching it would delay revocation by the process TTL and break exactly the guarantee key versioning exists to provide (Property P9: revoke → next request denied, no TTL wait). One network read per request is what that guarantee costs.

The store is module-level and bounded (256 entries, 5s TTL). Both matter: a per-request store would never return a hit, and an unbounded one leaks — a Docker process is long-lived and a Workers isolate is reused across requests from *different tenants*. Every key carries `siteId`, so no layer above needs to separate them.

`lumibase_cache_operations_total{backend="process"}` reports hit and miss, so whether this layer earns its keep is measurable rather than assumed.

**What `{principal}` contains.** The principal segment names every identity input the bundle is compiled from: `api_key:{id}`, `user:{id}` and `role:{id}`, joined with `|` when more than one is present (for example `user:{id}|role:{id}` for a capability resolution on the AI paths), and `anon` when none is. Before #583 a context that carried both a user and a role was keyed on the role alone, so two members of one role shared a bundle, including policies granted to one user directly.

**Request-bound policies are not served from the cache.** A policy with an IP allow/deny list or a validity window (`ip_allow`, `ip_deny`, `valid_from`, `valid_until`, or the same keys in `rules`) is active or not depending on the request's ip and clock. When any candidate policy of a principal has such a guard, the cached entry only records that fact, and the bundle is compiled for each request. Unguarded principals keep the cached path. On a local pg17 run of `apps/cms/eval/permission-cache/bench.ts` (500 resolutions, 3 runs, in-process cache), a cached resolution took p95 2.0–2.8 ms, an uncached one 22.8–31.9 ms, and an IP-guarded one 8.1–10.0 ms.


### Personalised pages

When a site has audiences ([Personalisation](./personalisation.md)), the
delivery page route resolves the audience before any layer and keys every
layer by it: the edge URL gets `__aud=<key>`, the app-cache key and the `ETag`
include it, and `Vary` lists the headers it depends on. The number of copies
is bounded by the number of audiences plus one, never by the raw request
attributes. Audience and variant writes drop the cached audience list and
purge the site's `deliver:<site>` tag.

## Media URLs and the `immutable` promise

`Cache-Control: immutable` is a promise that cannot be withdrawn. Once a browser has stored the response, no purge reaches it — not a CDN purge, not `POST /api/v1/utils/cache/purge`, not a redeploy. The promise is only truthful when the **URL** is a function of the **content**, so that changed bytes are reached through a different URL.

`POST /api/v1/media/:key` overwrites in place under a caller-chosen key, so the key alone is not that function. Media URLs therefore carry an explicit version pin:

| URL | `Cache-Control` |
|-----|-----------------|
| `/api/v1/media/logo.png` | `<scope>, max-age=300, must-revalidate` |
| `/api/v1/media/logo.png?v=<contentHash>` (pin matches stored bytes) | `<scope>, max-age=31536000, immutable` |
| `/api/v1/media/logo.png?v=<stale>` (pin does not match) | `<scope>, max-age=300, must-revalidate` |

`<scope>` decides who may store the response (#1012). Every media read checks
`media:read` for the caller, so a shared cache or CDN may only keep bytes that
any caller could have read:

- `public`, with `Vary: X-Lumi-Site`, when the site's anonymous `public` role
  grants `media:read` with no row rule. Public sites keep CDN caching, and the
  site selector is part of the cache key.
- `private` in every other case: no public access, a public grant limited by a
  row rule, or a check that cannot be resolved. Only the caller's own browser
  stores it.

The fingerprint is written to storage metadata (`contentHash`) at upload time and returned as `version` in the upload response. A plain `GET` also reports it as `X-Lumi-Media-Version`, so a client can build the pinned URL without having seen the upload. Responses carry a weak `ETag` over the fingerprint and answer `If-None-Match` with `304`.

Two cases never get the immutable policy, by design:

- **Objects with no stored fingerprint** — uploaded before the field existed, or written through the streaming `PUT /api/v1/files/upload/:key` receiver, which never buffers the body and so cannot hash it.
- **The transform redirect path** (CF Image Resizing / Imgproxy) when the pin cannot be checked — the source is never read there, so a pin is taken at face value and an unpinned URL revalidates.

**Rule for new endpoints:** if you cannot state which URL change corresponds to a content change, you cannot use `immutable`. Reach for `must-revalidate` plus an `ETag`, which costs one conditional request and stays revocable.

## Cache penetration

*Cache penetration* is the case where a key exists in neither cache nor database — every request falls through to Postgres. It is distinct from *cache breakdown* (a hot key that *does* have data expires and stampedes the origin) and from the general authenticated API rate limiter.

Three defences are stacked on public read paths (`GET /api/v1/deliver/*`, schema/collection lookup):

1. **Shape guard** — regex/length checks on `site_id`, `slug`, and collection names. Bad shape returns **404** (not 400) with zero DB queries so the endpoint cannot be used as an oracle for “this shape is valid”. The `X-Lumi-Site` header is the exception: malformed values return `400 TENANT_INVALID` because the client set the header explicitly.
2. **Negative cache (tombstone)** — when the DB confirms absence, a short-lived tombstone is written under `neg:${siteId}:${kind}:${id}` (TTL `LUMIBASE_NEGATIVE_CACHE_TTL`, default 30s, with ±20% jitter). Repeated probes for the same missing key are answered from cache. Credentialed / preview requests never read tombstones. Creating the resource deletes the matching tombstone immediately (TTL is a safety net, not the primary invalidate path).
3. **Delivery IP rate limit** — `LUMIBASE_DELIVER_RATE_LIMIT` (default 1200 req/min/IP, `0` = off) on `/api/v1/deliver/*`, keyed `rl:deliver:${ip}` (no `siteId` — one IP attacking N sites shares one budget). Exceeded → `429` + `Retry-After` + `Cache-Control: no-store`. Rate-limited requests do not write tombstones.

### Why not a Bloom filter?

Not used for cache penetration. Junk URLs are answered by tombstones, whose memory stays small under the IP rate limit and the 30s TTL, and content changes far more often than a filter could be rebuilt.

One lookup does use it: bulk account checks over very large sites. See [Account filter](#account-filter).

### Observability

Prometheus counters:

- `lumibase_cache_negative_hits_total` — reads served from a tombstone
- `lumibase_cache_negative_writes_total` — tombstones written after a confirmed miss

Keep these separate from positive hit/miss so operators can tell “cache hit because we have the data” from “cache hit because we already know it is missing”.

### Environment knobs

| Variable | Default | Meaning |
|----------|---------|---------|
| `LUMIBASE_NEGATIVE_CACHE_TTL` | `30` | Tombstone TTL in seconds before ±20% jitter. `0` disables tombstones. |
| `LUMIBASE_DELIVER_RATE_LIMIT` | `1200` | Max Delivery API requests per minute per client IP. `0` disables. |

Trade-off: a short tombstone TTL means a newly created page can still 404 for up to ~TTL if the write path fails to `forget` the tombstone. Prefer fixing the forget hook over raising TTL. Page create / slug rename go through `POST|PATCH /api/v1/pages` (`PageService`), which calls `forgetNegative` for the new slug and the previous slug on rename.

## Multi-tenancy

Cache penetration keys follow the same shared-vs-isolated split as the rest of the cache stack (design §17):

| Resource | Scope | Key / behaviour | Why |
|----------|-------|-----------------|-----|
| Page / collection / item tombstones | **Isolated** | `neg:${siteId}:page:${slug}`, `neg:${siteId}:collection:${name}`, `neg:${siteId}:item:${collection}:${id}` | Tenant data — Property P20 asserts site A tombstone never affects site B |
| Site-level tombstone (llms.txt) | **Isolated (flat)** | `neg:site:${siteId}` | The key *is* the site id; no parent tenant to nest under |
| Delivery rate limit | **Shared by IP** | `rl:deliver:${ip}` | Public, unauthenticated. Deliberately **not** split by site so one IP attacking N sites shares one budget (same precedent as `rl:recovery:${ip}`) |
| Shape guard | n/a | Pure regex, no storage | Same 404 body/headers as a real miss — never an oracle for valid shapes |

**How to verify:** unit/integration Properties P17–P20 in `apps/cms/src/__tests__/cache-penetration.test.ts` (two-site tombstone isolation + credential bypass); wiring tripwire for `withDeliverRateLimit` in `security-guards.wiring.test.ts`.


### Model routing, deadlines and workload checks

All six network model adapters share a 20-second upstream deadline through response-body consumption. Caller cancellation and shorter decision deadlines still apply. Ordinary chat sends one request. An upstream outage returns a failure without switching providers or executing a tool. Explicit echo configuration and missing-credential fallback retain the normal harness authorization checks. Generation skills require a configured provider.

Run `pnpm -F @lumibase/cms bench:model-routing` to measure local serialization, parsing and fallback overhead with synthetic provider responses. The workload emits p50/p95/p99, attempt/error counts, synthetic usage and estimated USD from explicit fixture prices. Each scenario must stay below 100 ms local p95, send exactly one upstream attempt per configured-provider request, and send zero for echo. Use `apps/cms/eval/permission-cache/bench.ts` against disposable PostgreSQL for separate cache-hit/miss capability-resolution measurements. These baselines describe local overhead and test prices. Production provider latency and invoices require independent measurements.

## Account filter

`POST /api/v1/admin/account-existence/check` answers which of up to 1000 email addresses belong to a member of the active site. With `LUMIBASE_ACCOUNT_FILTER=true`, each site keeps a Bloom filter of its members' canonical addresses (`users.email_canonical`):

- A filter miss means the address is not a member, and no account query runs for it.
- A filter hit means "maybe". All hits of a request are confirmed in one database query, so a false positive costs a lookup and never a wrong answer.

This saves work only when most checked addresses are **not** members, such as screening an import list. If most of them exist, leave it off: the indexed query alone does the same work.

| Runtime | Where the bits live | Requirement |
|---------|---------------------|-------------|
| Docker | Redis `BF.*` commands | Redis 8 or Redis Stack. On plain Redis 7, which the bundled Compose file runs, the filter reports itself unavailable and the database answers |
| Cloudflare | `MembershipFilter` Durable Object, 16 MiB of bits per object, split across objects beyond that | The `MEMBERSHIP_FILTER` binding. Addresses are hashed in the Worker; the object never receives them |

**When the filter is not used.** The database answers every address when the feature is off, the backend is missing or failing, no filter is built yet, the instance's email identity mode changed since the build, or the hourly sweep has not synced the filter for 3 hours. `meta.source` in the response says which path answered.

**How it stays current.** Requests that add a member or change an address update the filter after the database commit. An hourly sweep (`sweepAccountFilters`; minute 37 on Docker, the hourly Cron Trigger on Workers) adds anything that was missed, and rebuilds the filter when it is missing, older than `LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS`, or too full. A rebuild fills a new filter beside the live one, writes new members to both, then swaps. If an update fails, for example during a Redis outage, that member can read as absent until the next sweep, so treat the result as a screening aid. Account creation is still guarded by the unique indexes.

**Deleted accounts and removed members.** They read as absent at once, because every hit is confirmed in the database. A Bloom filter cannot drop a single address, so theirs stay in it, costing a lookup when checked, until the next rebuild leaves them out.

**Sizing.** A filter is sized for twice the site's membership at build time, up to `LUMIBASE_ACCOUNT_FILTER_CAPACITY`. At 1% it needs about 9.6 bits per member: 10 million members take about 12 MB. Measured at 10 million members with a 1% target: 1.01% false positives on the Durable Object adapter and 0.50% on Redis 8, with no false negatives.

Environments without Cron Triggers (`dev` and `demo` in `wrangler.toml`) never build a filter, so the database answers there.

| Metric | Meaning |
|--------|---------|
| `lumibase_account_filter_checks_total` | Addresses checked, by `result`: `miss` (no account query), `hit` (confirmed), `false_positive` (refuted by the database), `fallback` (no usable filter) |
| `lumibase_account_filter_write_failures_total` | Updates that failed and wait for the sweep |
| `lumibase_account_filter_fill_ratio_max` | Fullest filter at the last sweep. Above 0.5 the error rate exceeds its target; raise the capacity |
| `lumibase_account_filter_oldest_build_timestamp_seconds` | Build time of the oldest filter |

A high share of `hit` means most checked accounts exist and the filter is not earning its memory.
