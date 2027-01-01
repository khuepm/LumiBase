---
version: 13
lastUpdated: 2027-01-01T21:55:18.190Z
sourceLang: en
contentHash: de80fd07b262847b
codeVerified: 2027-01-01T21:55:18.190Z
codeVerifiedHash: de80fd07b262847b
codeVerifiedClaims: 16
---

# Change Feed (CDC Extension Integration)

> Spec: `.kiro/specs/cdc-extension-integration/` · Module: `apps/cms/src/modules/cdc/change-feed/`

A first-party **transactional outbox + relay** over LumiBase content mutations. Every item create/update/delete appends one immutable change event; consumers read them through a cursor-paginated pull API, a Server-Sent Events stream, HMAC-signed webhooks, or sandboxed extension subscribers — reliably, in order, with replay.

This is distinct from the ClickHouse CDC control plane (`docs/en/cdc/`), which provisions **external** Postgres→ClickHouse replication for analytics and is managed in Studio under **Settings → Integrations → Data sync**. The Change Feed is about *your* content changes reaching *your* integrations.

## 1. Architecture

```
ItemService mutation ──(same request)──▶ lumibase_cdc_change_events (outbox, append-only)
        │                                        ▲
        └─ enqueue cdc-dispatch (latency path)   │ keyset reads (occurred_at, id), 2s safety lag
                                                 │
   30s sweep (correctness backstop) ──▶ CdcDispatcher ──▶ webhook (HMAC POST)
                                                 │       └▶ extension subscriber (sandbox, 5s budget)
   GET /api/v1/cdc/events  ◀── pull consumers ───┘
```

- **Capture** — `OutboxWriter` runs in the post-mutation side-effect cluster of `ItemService`. It never throws: a failed insert emits a `cdc_event_write_failed` audit warning and the mutation proceeds. Sites without an active subscription (and without `cdc_feed.enabled`) skip the write entirely (a cached per-site flag).
- **Ordering** — the feed's total order per site is the composite keyset `(occurred_at, id)`. `occurred_at` is stamped by the database when the event is written (the insert trigger `lumibase_cdc_stamp_event`, one clock, always UTC), and ids increase within a process, so events of one item keep their order even inside one transaction. Every read path applies a **2s safety lag** and also stops before the oldest event **of the same site** whose transaction is still open, so a long transaction (a config import) delays the feed of its own site until it commits instead of having its events skipped. A transaction holds back only the sites it wrote events for: a request's transaction, which writes for one site, does not delay any other site. A transaction that writes events for several sites holds each of them.An open transaction of one site never delays another site. The reader sees open transactions on the primary only: do not point the feed at a read replica.
- **How long an open transaction can hold its site back** — at most **60 seconds** before it commits; then the reader stops waiting for it, so a connection left idle in a transaction cannot stall a site's feed. No event is lost to that limit:
  - A transaction that is still open after 30 seconds has its events **stamped again when it commits**, in the order they were written, so they land after every cursor. Their `occurred_at` is then the time of the commit, not of the write.
  - From the moment a transaction starts to commit, the reader waits for it **with no time limit**. A commit that the database cannot finish holds the feed of that one site until it does. The usual cause is a synchronous standby that does not answer (`synchronous_commit` with `synchronous_standby_names`): the session shows `wait_event = 'SyncRep'` in `pg_stat_activity`. Bring the standby back or cancel that session; nothing is lost either way. Set `idle_in_transaction_session_timeout` so that forgotten transactions are ended by the database.
  - What the guarantee rests on:
    - the triggers of `lumibase_cdc_change_events` are enabled. A session that runs with `session_replication_role = replica`, or a restore that disables triggers, writes events the reader does not wait for;
    - `lumibase_cdc_change_events` stays in the schema it was migrated in. After moving it or renaming that schema, apply migration `0095` again; until then every commit that wrote an event fails;
    - the database clock does not step backwards;
    - readers run on the primary, in the default `READ COMMITTED` isolation;
    - writers leave `occurred_at` to the database. An insert that supplies its own value is stored as given and is not waited for;
    - a writer does not tamper with its own transaction's `lumibase.cdc_feed_*` settings. Changing them can only make that transaction's own events late or missed, never another site's.
  - What it does not promise:
    - the lock is named after a 32-bit hash of the site id, so two sites can share a name; they then wait for each other's open transactions, within the same limits;
    - any database role that can connect can take a site's advisory lock by hand, the never-ignored commit lock included, and hold that site's feed for as long as it likes. Database roles are trusted for availability;
    - a transaction holds two locks per site it writes to. One that writes events for thousands of sites can exhaust the shared lock table and then fails at commit; bulk jobs across sites should commit per site.
- **Runtime** — on Docker/Node the backstop sweep runs every 30s. On Cloudflare Workers it runs from the Cron Trigger every minute (every five minutes on profiles without the minute trigger), and the latency-path `cdc-dispatch` queue is not bound, so Workers delivers within about a minute instead of seconds (backlog B131). Workers delivers to **webhook** subscriptions only: an extension subscriber loads its bundle with a dynamic `import()` the Workers runtime does not allow, so extension lanes are skipped there (not failed, so they are never marked dead) and are delivered by a Docker/Node deployment.
- **Delivery semantics** — at-least-once, never exactly-once. `event.id` is the idempotency key; consumers MUST dedupe on it. A cursor only advances past a successfully delivered batch, so events are never skipped. Long-lived: on the HTTP driver (Workers) the outbox write is post-commit best-effort — reconcile by comparing item `updatedAt` against the feed if you need a hard guarantee.

## 2. Event envelope (schemaVersion 1)

```jsonc
{
  "id": "V1StGXR8_Z5jdHi6B-myT",        // idempotency key
  "type": "items.update",                 // <resource>.<operation> — items.* | collections.* | fields.* | settings.*
  "schemaVersion": 1,
  "siteId": "s_abc",
  "collection": "posts",
  "itemId": "itm_xyz",
  "operation": "update",                  // create | update | delete
  "occurredAt": "2026-07-11T04:12:09.123Z",
  "actor": { "type": "api_key", "id": "key_123" },  // user | api_key | agent | system
  "source": "api",                        // api | agent | flow | system
  "changedFields": ["title", "status"],  // update only
  "data": { "title": "…" },              // ONLY in snapshot mode; pii/phi masked
  "cursor": "MTc1MT…"                     // this event's keyset token — ack/resume marker
}
```

- `changedFields` names the fields a write touched. A change of the item itself, outside its fields, is named by column: `status`, `sort`, `publish_at`, `unpublish_at`, `editorial_state`, `parent_id`, `path`. The payload holds the fields only: read the item to get its status.
- `payloadMode: 'reference'` (default) omits `data` — the consumer re-fetches `GET /items/:collection/:id` with its own token, so its RBAC decides what it sees. `snapshot` inlines the post-mutation record with `pii`/`phi` fields already replaced by `[masked]` **before** the event was stored.
- **Resource kinds**: `items.*` are content-row changes (the default). Schema DDL emits `collections.*` (with `collection`/`itemId` = the collection name) and `fields.*` (`collection` = owning collection, `itemId` = field name); their `data` is the definition, stored verbatim (schema metadata carries no per-field pii/phi classification, so masking is item-only). Saving a full schema announces the collection when it is new or its own definition changed, and only the fields that changed. A consumer that only wants content changes filters on the `items.` prefix.
- **Writes without a request behind them** are announced too: the scheduled publish and unpublish, retention, each step of the editorial workflow, and the items whose relation is cleared or moved when another item is deleted. A permanent delete and a crypto-shred both arrive as `items.delete`; an item that was in the trash therefore sends `items.delete` twice.
- **Not announced per item**: reordering a list, the descendants of a moved tree node, values rewritten when a field is renamed, converted or removed (`fields.*` announces it), and the items inside a deleted collection (`collections.delete` announces it).
- **Settings events**: a write to a site setting emits `settings.create`, `settings.update` or `settings.delete`, with `collection` = `settings:site` and `itemId` = the setting key. They come from `POST`/`DELETE /api/v1/settings`, the `upsertSetting`/`deleteSetting` agent skills, a config import (only the settings it changed), and the dedicated config endpoints for upload policy, DAM, OpenAPI, preview, envelope encryption, languages, per-site release flags, the approval deadline and agent receipt alerts. `data` is `{ key, scope, value }`, and **the value never carries a secret**: before the event is stored, every field whose name suggests one (`secret`, `token`, `password`, any name containing `key`, hashes, salts, signatures, certificates, connection strings) is replaced by `[redacted]`, and so is any string that looks like a PEM block or a URL with embedded credentials. This is stricter than the settings read API on purpose: an event is stored for the retention window and sent to webhooks. Platform-owned keys (`environment.*`) emit the key alone. To get the current value, read `GET /api/v1/settings/:key`. An empty `collections` filter includes settings events; name `settings:site` to receive only them. Not emitted: settings written by setup, by forking a Content Environment, by a restore, and the instance-wide password policy.
- **Auth events** (`auth.user.created`, `auth.user.login`, `auth.session.revoked`, …) have `collection` = `auth:<event>` and `itemId` = the user id; `data` carries ids only, never an address or a token. They are opt-in: an empty `collections` filter means all content and schema, not these. A consumer receives them only by listing them, e.g. `collections: ["auth:user.created"]`. See [Auth events](../architecture/platform-extension-points.md#auth-events).
- Versioning: additive fields keep `schemaVersion: 1`; renames/removals bump it, and the previous version stays serializable for at least one minor release. `EventEnvelopeSchema` in `@lumibase/contracts/schemas` is the source of truth.

## 3. Pull consumers

```bash
# First page (needs the cdc:subscribe capability — admin implies it)
curl -H "Authorization: Bearer lbk_…" -H "X-Lumi-Site: s_abc" \
  "https://cms.example.com/api/v1/cdc/events?collections=posts&limit=100"
# → { "data": [...], "meta": { "nextCursor": "…", "hasMore": true } }

# Continue from the cursor; 410 CURSOR_EXPIRED (with earliestCursor) means you
# missed events that retention deleted — resync from scratch or from
# earliestCursor. An old cursor on a quiet site stays valid.
curl … "https://cms.example.com/api/v1/cdc/events?cursor=<nextCursor>"

# Long-poll (avoid tight empty polling): the server holds an empty first read
# for up to `wait` seconds (≤25) and returns as soon as an event arrives.
curl … "https://cms.example.com/api/v1/cdc/events?cursor=<nextCursor>&wait=20"
```

Register a `kind: 'pull'` subscription to get a durable checkpoint + lag metrics, and commit it with `POST /api/v1/cdc/subscriptions/:id/ack {"cursor": "…"}`. Acks are forward-only (409 `ACK_REGRESSION` on rewind) — rewinding is what `replay` is for. Only `pull` subscriptions are acked (409 `ACK_NOT_ALLOWED` otherwise).

Prefer typed access from JS/TS? `@lumibase/sdk` ships command resources for the whole surface (`readCdcEvents`, `ackCdcSubscription`, `replayCdcSubscription`, …); the machine-readable contract lives in `apps/cms/openapi.yaml`:

```ts
import { readCdcEvents, ackCdcSubscription } from '@lumibase/sdk';

let cursor: string | undefined;
for (;;) {
  const { data, meta } = await client.request(readCdcEvents({ collections: ['posts'], cursor }));
  for (const event of data) await handle(event); // dedupe on event.id
  cursor = meta.nextCursor ?? cursor;
  if (!meta.hasMore) break;
}
await client.request(ackCdcSubscription(subId, cursor!)); // durable checkpoint
```

### 3.1 Stream consumers (Server-Sent Events)

`GET /api/v1/cdc/stream` is the pull API with the connection left open: the same reader, the same keyset order, filters, 2s safety lag and retention floor, the same `cdc:subscribe` guard. The server pushes each event as it becomes readable, so a consumer does not poll.

```bash
curl -N -H "Authorization: Bearer lbk_…" -H "X-Lumi-Site: s_abc" \
  "https://cms.example.com/api/v1/cdc/stream?collections=posts&from=now"
```

```
retry: 2000

id: MTc1MT…
event: change
data: {"id":"V1StGXR8_Z5jdHi6B-myT","type":"items.update",…,"cursor":"MTc1MT…"}

: keep-alive

event: end
data: {"reason":"max_duration","cursor":"MTc1MT…"}
```

| Query | Default | Meaning |
|---|---|---|
| `cursor` | — | Resume after this cursor. The `Last-Event-ID` header takes precedence |
| `from` | `earliest` | Without a cursor: `earliest` replays the retained feed first, `now` delivers only later events |
| `collections`, `operations` | all | Same CSV filters as the pull API |
| `payload` | `snapshot` | `snapshot` carries the masked row in `data`; `reference` omits it |
| `heartbeat` | `15` | Seconds between keep-alive comments while idle (5–60) |

- **Resume**: the SSE `id` of each `change` event is that event's cursor. After a disconnect, send the last one as `Last-Event-ID` (or `cursor`). Nothing is stored per stream; for a durable checkpoint, ack a `pull` subscription with the same cursor.
- **Semantics are unchanged**: at-least-once, in order, replayable inside retention. An event written to a connection that died can arrive again after the reconnect; dedupe on `event.id`.
- **Lifetime**: the server ends a stream after five minutes with `event: end`; reconnect at once. A bad or expired cursor is answered before the stream opens (400, or 410 `CURSOR_EXPIRED` with `earliestCursor`); the same condition during a stream arrives as `event: error`.
- **Auth**: the stream needs the `Authorization` header, so a browser `EventSource` cannot open it. It is a server-to-server transport, like the rest of the feed.
- **Cost**: each open stream holds one connection and reads the outbox once a second. The streams, long-polls and delivery lanes of one site share one open-transaction lookup per second in each server process. Use a webhook subscription when you have many consumers.

`followCdcEvents` in `@lumibase/sdk` wraps this. It streams, reconnects from the last cursor, and falls back to long-polling on its own when the stream is not available (an older server, a proxy that buffers event streams):

```ts
import { followCdcEvents } from '@lumibase/sdk';

const controller = new AbortController();
for await (const event of followCdcEvents({
  collections: ['posts', 'settings:site'],
  cursor: await loadCursor(),
  onCursor: saveCursor, // resume point, after the events before it were yielded
  signal: controller.signal,
})(client)) {
  await handle(event); // dedupe on event.id
}
```

### 3.2 Change Feed or realtime?

They are two planes with different contracts. Do not use one for the other's job.

| | Change Feed (`/cdc/events`, `/cdc/stream`, webhooks) | Realtime (`/realtime`, WebSocket) |
|---|---|---|
| For | Integrations and sinks that must not miss a change | Live UI: lists and editors that refresh |
| Delivery | At-least-once, ordered, cursor resume, replay within retention | Best-effort signal; a gap is announced with `resync`, not replayed |
| Storage | Outbox table, kept for `cdc_feed.retentionDays` | None |
| Audience | API keys and staff with `cdc:subscribe` | Studio sessions and end users, masked per subscriber's permissions |
| Payload | Envelope with `event.id` and `cursor` | `{ id, status, data }` per permission group |

See [WebSockets & realtime](./websockets-realtime.md) for the realtime plane.

## 4. Webhook consumers

Create a webhook (Settings → Webhooks) **with a secret** — unsigned delivery is refused — then a subscription with `kind: 'webhook'` and `webhook_id`. Batches arrive as:

```
POST <webhook.url>
Content-Type: application/json
X-LumiBase-Signature: t=<unix_seconds>,v1=<hmac_sha256_hex>

{ "events": [<envelope>…], "subscription": { "id": "…", "name": "…" } }
```

Verify before trusting (constant-time compare; reject stale timestamps):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret: string, header: string, rawBody: string, toleranceSec = 300): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}
```

Failed batches retry with exponential backoff (30s·2ⁿ, 5 attempts); 10 exhausted batches in a row flip the subscription to `dead` (notification emitted). Resume only via replay. A new webhook or extension subscription starts at the head of the feed; use replay to send it the retained history. Each subscription is its own lane, so one that is down does not delay the others. A server process runs at most five lanes of one site at a time, counted across overlapping sweeps and queue jobs, and at most two of those for subscriptions that are failing, so consumers that are down cannot take every slot. A consumer that starts failing when both of those are taken gives its slot up and is retried by a later sweep. A lane that finds no free slot is picked up by a later sweep.

## 5. Build your first sink connector (extension subscriber)

1. **Manifest** (`lumibase-extension.json`): type `hook`, and one `cdc:subscribe:<collection>` capability per collection (or `cdc:subscribe:*`):

```json
{
  "name": "acme/algolia-sync",
  "version": "1.0.0",
  "type": "hook",
  "entry": "dist/index.js",
  "capabilities": ["cdc:subscribe:posts", "http:fetch:acme.algolia.net"],
  "compatibleWith": ">=0.21.0"
}
```

2. **Handler** — export `cdcSubscriber` (see `defineCdcSubscriber` in `@lumibase/extension-sdk`). Make it **idempotent on `event.id`**; you will occasionally see a batch twice:

```ts
import { defineCdcSubscriber } from '@lumibase/extension-sdk';

export const cdcSubscriber = defineCdcSubscriber({
  collections: ['posts'],
  handler: async ({ events, ctx }) => {
    for (const event of events) {
      // Upsert/delete by itemId — naturally idempotent.
      await fetch(`https://acme.algolia.net/1/indexes/posts/${event.itemId}`, {
        method: event.operation === 'delete' ? 'DELETE' : 'PUT',
        body: event.operation === 'delete' ? undefined : JSON.stringify({ id: event.itemId }),
      });
      ctx.logger.info('synced', { id: event.id });
    }
  },
});
```

3. **Ship it**: build the ESM bundle → upload via Studio → admin reviews and **grants** the capabilities → enable. Enabling auto-creates the `ext:<name>` subscription; disabling pauses it (the checkpoint survives). The host filters events to your granted collections **before** the sandbox — declaring more in code grants nothing.

Reference implementation of the pattern at module scale: `apps/cms/src/modules/lumibase-firebase-sync/`.

## 6. Operate

- **Studio** → Settings → Change Feed: status/lag per subscription, recent deliveries, pause/resume/replay/dispatch-now (destructive actions confirm first).
- **Replay** (`POST /api/v1/cdc/subscriptions/:id/replay {"occurred_after": "…"}`) rewinds inside the retention window and resets `dead`/`stale` to `active` — the only path out of those states. Audited.
- **Retention** — `cdc_feed.retentionDays` site setting (default 7, range 1–90). The sweep prunes older events/deliveries; a subscription that has not received an event the sweep is about to delete flips to `stale` (never silently skipped); one that has received everything stays active however long the site is quiet. Sites that only pull are pruned too.
- **AI skills** — `listCdcSubscriptions`, `getCdcSubscriptionStatus`, `createCdcSubscription`, `replayCdcSubscription` (capability `cdc:manage`), and `deleteCdcSubscription` (control-plane → HITL approval below autopilot). Same surface over MCP (`cdc_*` tools) — REST passthrough, no guard bypass.

## 7. Multi-tenancy

All four tables (`lumibase_cdc_change_events`, `lumibase_cdc_subscriptions`, `lumibase_cdc_deliveries`, `lumibase_cdc_pruned`) carry `site_id`, are covered by `site_isolation` RLS policies, and every query filters by site. Cache flags and dispatch locks are tenant-prefixed (`cdc:feed:<siteId>:…`, `cdc:dispatch:<siteId>:<subId>`). Property tests pin the two-site smoke: site A's reads and deliveries never contain site B's events.

## 8. Settings & capabilities reference

| Key | Where | Default | Meaning |
|---|---|---|---|
| `cdc_feed.enabled` | `settings` (site) | `false` | Write outbox events even with no active subscription |
| `cdc_feed.retentionDays` | `settings` (site) | `7` | Prune window (1–90) |
| `cdc:subscribe` | role/capability | — | Read `/cdc/events`, ack checkpoints (admin implies) |
| `cdc:manage` | capability (skills) | — | Manage subscriptions via AI skills/MCP |
| `cdc:subscribe:<collection>` | extension manifest | — | Collections an extension subscriber may receive |
