---
version: 5
lastUpdated: 2026-12-03T22:07:34.820Z
sourceLang: en
contentHash: 5b8478aa4a9ab73b
codeVerified: 2026-12-03T22:07:34.820Z
codeVerifiedHash: 5b8478aa4a9ab73b
codeVerifiedClaims: 18
---

# Realtime / WebSocket

Realtime lets clients receive item changes and presence updates over WebSocket. LumiBase uses Cloudflare Durable Objects as a per-site hub, while enablement is split into several layers so operators can control it safely.

## Should realtime be enabled by env or DB setting?

Use both, with different responsibilities:

| Layer | Purpose | Changed by | Recommendation |
| --- | --- | --- | --- |
| Env/binding | Infrastructure capability and deployment-level kill switch | Operator/DevOps | Use to block realtime globally or in unsupported environments |
| `settings` table | Site-level realtime toggle and limits | Site admin | Use for Studio settings |
| `collections.meta` | Collection-level realtime opt-in | Data model admin | Use to choose which collections can be subscribed to |

Default decision:

- `SITE_ROOM` binding is the required infrastructure capability on Cloudflare Workers.
- `LUMIBASE_REALTIME_ENABLED=false` is a deployment-level kill switch. When unset or `true`, the server continues to read the site setting.
- Setting `realtime.enabled` decides whether a site can use realtime.
- A collection can only be subscribed to when `collections.meta.realtime.enabled === true`.

This prevents new collections from accidentally broadcasting data in realtime.

## Site configuration

Create or update this setting:

```http
POST /api/v1/settings
Content-Type: application/json

{
  "key": "realtime.enabled",
  "value": {
    "enabled": true,
    "maxConnectionsPerUser": 5,
    "maxSubscriptionsPerConnection": 50
  }
}
```

Recommended defaults:

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `false` | Sites must explicitly enable realtime |
| `maxConnectionsPerUser` | `5` | Resource guard per user |
| `maxSubscriptionsPerConnection` | `50` | Prevents runaway subscriptions |
| `heartbeatSeconds` | `30` | Matches the current Durable Object heartbeat |
| `idleTimeoutSeconds` | `90` | Closes silent connections |

## Enable realtime for a collection

Collections use the existing JSONB `meta` field for opt-in configuration:

```http
PATCH /api/v1/collections/posts
Content-Type: application/json

{
  "meta": {
    "realtime": {
      "enabled": true,
      "events": ["create", "update", "delete"],
      "presence": true
    }
  }
}
```

If a collection does not have `meta.realtime.enabled: true`, the server must reject `subscribe` with `COLLECTION_REALTIME_DISABLED`, and `ItemService` must not publish events for that collection.

## Endpoint

```text
wss://<cms-host>/api/v1/realtime?token=<jwt>
```

Browser WebSocket connections cannot reliably send an `Authorization` header, so the token is passed as a query parameter. The endpoint should derive `siteId` from tenant middleware and should not trust a client-supplied `siteId`.

When the request is not a WebSocket upgrade, the endpoint returns a lightweight health response:

```json
{
  "status": "realtime_ready",
  "supportedProtocols": ["lumibase-sync-v1"]
}
```

## Protocol

Client messages:

```json
{ "type": "subscribe", "collection": "posts" }
```

```json
{ "type": "unsubscribe", "collection": "posts" }
```

```json
{ "type": "presence", "collection": "posts", "itemId": "item_123", "meta": { "name": "Ann" }, "focus": "title", "lock": "title" }
```

```json
{ "type": "pong" }
```

Server messages:

```json
{ "type": "welcome", "sessionId": "abc123" }
```

```json
{ "type": "ping" }
```

```json
{
  "type": "event",
  "collection": "posts",
  "action": "update",
  "itemId": "item_123",
  "payload": { "title": "Published" }
}
```

```json
{
  "type": "presence",
  "users": [
    {
      "sessionId": "abc123",
      "userId": "user_1",
      "collection": "posts",
      "itemId": "item_123",
      "focus": "title",
      "lock": { "field": "title", "since": "2026-06-02T10:00:00.000Z" },
      "lastSeen": "2026-06-02T10:00:00.000Z"
    }
  ]
}
```

```json
{ "type": "error", "code": "FORBIDDEN", "message": "Read access required." }
```

```json
{ "type": "resync", "reason": "transport-reconnected" }
```

Docker with several replicas only (see [Multiple Docker replicas](#multiple-docker-replicas)): the replica's Redis link for the site was lost and is back, so events published on other replicas in between were not delivered. Refetch what the screen shows (lists, the open item) when you receive it.

## Presence, field focus and soft locks

Presence is what a session last said about itself: the collection and item it
has open, a small `meta` object (display name, avatar) and, in the item editor,
two optional fields (#685):

- `focus` — the field the user has focused (`null` on blur);
- `lock` — the field the user is typing in, as a soft lock (`null` releases it).

The server applies these rules on both runtimes (Cloudflare `SiteRoom` and the
Node hub used by Docker):

- `userId` comes from the signed ticket, never from the message.
- `meta` larger than 2 KB serialized is dropped.
- `focus` and `lock` exist only on the studio plane and only with an `itemId`;
  moving to another item clears them, and an omitted value keeps the previous
  one. Field names are 1–128 characters of `A-Z a-z 0-9 _ . -`.
- When the locked field changes the server stamps `lock.since` with its own
  clock, so a later claim on the same field (a "take over") wins regardless of
  client clocks.
- A session that disconnects, or is dropped after 90 s without a heartbeat,
  leaves presence at once, so its focus and lock clear for everyone.
- Each recipient receives only entries on collections its ticket allows (plus
  entries on no collection).

Locks are advisory: they guide editors in Studio (the field shows who is
editing it and is read-only until they leave it or someone takes over); the
API does not refuse writes because of them. Conflicting saves are caught by
`If-Match` instead.

## SDK

```ts
import { RealtimeClient } from '@lumibase/sdk/realtime';

const realtime = new RealtimeClient({
  baseUrl: 'https://cms.example.com',
  token,
  siteId,
});

const unsubscribe = realtime.subscribe('posts', (event) => {
  console.log(event.action, event.itemId, event.payload);
});

realtime.onPresence((users) => {
  console.log(users);
});

realtime.connect();

// Later
unsubscribe();
realtime.disconnect();
```

## Multiple Docker replicas

On Cloudflare the `SiteRoom` Durable Object is the single fan-out point per site, so this section only applies to Docker. There each process runs its own Node hub; with `REDIS_URL` set, the hubs also fan out to each other over Redis pub/sub (`packages/runtime/src/adapters/docker/realtime-redis.ts`), so a client on replica A receives a mutation made on replica B.

| Variable | Default | Effect |
| --- | --- | --- |
| `LUMIBASE_REALTIME_TRANSPORT` | `auto` | `auto`: Redis when `REDIS_URL` is set, otherwise in-process. `redis`: same, but warns loudly when `REDIS_URL` is missing. `memory`: in-process only (single replica). |
| `LUMIBASE_REALTIME_CHANNEL_PREFIX` | `lumi:realtime:site:` | Channel prefix; set a distinct one when two deployments share one Redis. |

How it behaves:

- **Exactly once per subscriber.** The publishing replica delivers to its own sessions directly and drops its own message when Redis echoes it back (each hub has a node id); other replicas deliver the message once. Every role attaches the transport, so events published by a `worker` process reach the sessions held by `web` replicas.
- **Per-site channels.** One channel per site, `<prefix><siteId>`, subscribed only while the replica has sessions for that site. The receiver takes the site from the channel and rejects a message whose body names a different site.
- **Permissions on the receiving replica.** A remote event goes through the same `shouldDeliver` matching (plane, target, ticket collection allowlist, subscribe filter) as a local one.
- **Presence, focus and soft locks are cross-replica.** Each replica shares a snapshot of its sessions' presence per site and plane whenever it changes, re-announces it every 30 s, and asks for the others' snapshots when it starts serving a site and again whenever it regains the site's Redis channel (after a reconnect). A snapshot not refreshed for 90 s (a crashed or partitioned replica) expires. Lock `since` is stamped by the replica that holds the session, so ordering across replicas relies on their clocks being in sync. `LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT` stays per replica.
- **Redis outage.** Both connections run without an offline queue: while Redis is unreachable, cross-replica publishes are dropped and counted (`droppedPublishes`), never buffered; sessions on the same replica keep receiving events. The clients reconnect with capped exponential backoff (up to 10 s) and resubscribe; nothing sent during the outage is replayed — clients that need it use the Change Feed or notification replay. Each transition is logged once, and `GET /health` reports `realtime` (transport, state, counters) and turns `degraded` while the transport is down; readiness is not affected.
- **Resync hint after a reconnect.** When the subscriber connection comes back and the site's channel is subscribed again, the replica sends each of its sessions of that site one `{ "type": "resync", "reason": "transport-reconnected" }` message. The first subscribe sends none, and a reconnect of the publishing connection alone sends none (no incoming event was lost). Clients are expected to refetch what they display — the hint says *something may be missing*, not *what*. Presence recovers on its own (the replica asks for the others' snapshots).
- **Worker role.** The subscriber connection is opened on the first site a process serves, so a `worker` process that never holds a WebSocket only keeps the publishing connection.
- **No Redis.** With `REDIS_URL` unset (or `LUMIBASE_REALTIME_TRANSPORT=memory`) the hub is in-process exactly as before: run a single replica, or pin each site's clients to one replica.

Why Redis pub/sub and not Postgres `LISTEN/NOTIFY`: Redis is already required by the Docker runtime (cache, BullMQ, rate limiter, cron leader lock), so it adds no moving part. `NOTIFY` payloads are capped at 8000 bytes, `LISTEN` needs a dedicated non-pooled connection per replica (it does not work through PgBouncer in transaction mode), and realtime traffic would compete with queries for the database's connection budget. Both are at-most-once without replay, so neither offers durability the other lacks.

Multi-tenancy: the Redis connection is shared by the deployment; the channels are per site. Verified by `packages/runtime/src/__tests__/realtime-multinode.test.ts` and `apps/cms/src/realtime/__tests__/node-hub-multinode.test.ts` (two hubs on one Redis: a site-B subscriber never receives a site-A event).

## Permissions

The server must check permissions at two points:

1. On subscribe: the user needs `read` access to the collection.
2. On publish: payloads must be masked according to field permissions before delivery.

If a row-level rule means the user can no longer see an item after an update, the server should send a virtual `delete` event to that subscriber so the client removes the item from its local cache.

## Current limits

- Durable Object `SiteRoom` is only available on Cloudflare Workers. Docker runs the Node hub instead, with the same protocol; across several replicas it needs Redis (see [Multiple Docker replicas](#multiple-docker-replicas)). Without Redis, events and presence cover one process only, so two editors on different replicas do not see each other.
- Field focus and soft locks are advisory (see above); there is no character-level co-editing of one field.

See the detailed implementation plan in [Realtime WebSocket Implementation](../architecture/realtime-websocket-implementation.md).
