---
version: 4
lastUpdated: 2026-12-18T22:24:27.094Z
sourceLang: en
contentHash: eb3b735661f42a26
codeVerified: 2026-12-18T22:24:27.094Z
codeVerifiedHash: eb3b735661f42a26
codeVerifiedClaims: 28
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
  "payload": { "id": "item_123", "status": "published", "data": { "title": "Published" } }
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

Docker with several replicas only (see [Multiple Docker replicas](#multiple-docker-replicas)): the replica's link to the other replicas was lost and is back, so events published elsewhere in between were not delivered. Refetch what the screen shows (lists, the open item) when you receive it.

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

On Cloudflare the `SiteRoom` Durable Object is the single fan-out point per site, so this section only applies to Docker. There each process runs its own Node hub, and the hubs fan out to each other over a transport, so a client on replica A receives a mutation made on replica B.

| Transport | Used when | Source |
| --- | --- | --- |
| Redis pub/sub | `REDIS_URL` is set | `packages/runtime/src/adapters/docker/realtime-redis.ts` |
| Postgres `LISTEN/NOTIFY` | no `REDIS_URL`, a database URL is set | `packages/runtime/src/adapters/docker/realtime-postgres.ts` |
| In-process | neither, or `memory` | single replica only |

| Variable | Default | Effect |
| --- | --- | --- |
| `LUMIBASE_REALTIME_TRANSPORT` | `auto` | `auto`: Redis when `REDIS_URL` is set, else Postgres when a database URL is set, else in-process. `redis` / `postgres`: force one; it warns and stays in-process when its URL is missing, and never switches to the other. `memory`: in-process only. |
| `LUMIBASE_REALTIME_CHANNEL_PREFIX` | `lumi:realtime:site:` | Channel prefix; set a distinct one when two deployments share one Redis or one database. |
| `LUMIBASE_REALTIME_DATABASE_URL` | `DATABASE_SYSTEM_URL`, then `DATABASE_URL` | Postgres transport only: the connection it listens and notifies on. Must be a direct connection. |

How both transports behave:

- **Exactly once per subscriber.** The publishing replica delivers to its own sessions directly and drops its own message when the transport echoes it back (each hub has a node id); other replicas deliver the message once. Every role attaches the transport, so events published by a `worker` process reach the sessions held by `web` replicas.
- **Per-site channels.** One channel per site, listened to only while the replica has sessions for that site. The receiver knows the site from the channel and rejects a message whose body names a different site.
- **Permissions on the receiving replica.** A remote event goes through the same delivery decision (plane, target, ticket collection allowlist, permission group, subscribe filter) as a local one.
- **Presence, focus and soft locks are cross-replica.** Each replica shares a snapshot of its sessions' presence per site and plane whenever it changes, re-announces it every 30 s, and asks for the others' snapshots when it starts serving a site and again after a reconnect. A snapshot not refreshed for 90 s (a crashed or partitioned replica) expires. Lock `since` is stamped by the replica that holds the session, so ordering across replicas relies on their clocks being in sync. `LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT` stays per replica.
- **Outage.** While the transport's backend is unreachable, cross-replica publishes are dropped and counted (`droppedPublishes`), never buffered; sessions on the same replica keep receiving events. The link reconnects with capped exponential backoff; nothing sent during the outage is replayed, so clients that need it use the Change Feed or notification replay. Each transition is logged once, and `GET /health` reports `realtime` (transport, state, counters) and turns `degraded` while the link is down; readiness is not affected.
- **Resync hint after a reconnect.** When a replica regains a site's channel after losing it, it sends each of its sessions of that site one `{ "type": "resync", "reason": "transport-reconnected" }` message. The first subscribe sends none. Clients are expected to refetch what they display: the hint says that something may be missing, not what. Presence recovers on its own.
- **Worker role.** A `worker` process that never holds a WebSocket only publishes; it opens no listening connection.

Postgres `LISTEN/NOTIFY` specifics:

- **Payload limit.** `NOTIFY` refuses payloads of 8000 bytes or more. A message up to 7600 bytes is sent inline. A larger one is stored in `lumibase_realtime_relay` and only its row id is notified, in the same transaction, so a replica can never receive a reference before the row exists. The receiving replica reads the row back and checks that its site and origin match the notification. Rows are removed about a minute later, on the site's next large publish. Messages above 512 KiB are not sent.
- **Order.** A site's messages are sent one after another and delivered in arrival order, so a large message is not overtaken by a small one published after it.
- **Connections.** Each replica that serves WebSocket sessions holds one dedicated connection for `LISTEN`, plus a pool of at most two for publishes. `LISTEN` does not work through a pooler in transaction mode (PgBouncer): point `LUMIBASE_REALTIME_DATABASE_URL` at a direct connection or a session-mode pooler.
- **Reconnect.** When the listening connection drops, it is re-established with backoff and every site is listened to again; the sites are then reported as resumed, which triggers the resync hint above.

Choosing between them: prefer Redis when it is available. It is already used by the Docker runtime for the cache and the queues, has no payload limit to work around, and keeps realtime traffic off the database. Use Postgres when a deployment has no Redis. Both are at-most-once without replay.

Multi-tenancy: the transport's connection is shared by the deployment; the channels are per site, and the relay table is under `site_isolation` RLS. Covered by `packages/runtime/src/__tests__/realtime-multinode.test.ts`, `packages/runtime/src/__tests__/realtime-postgres.integration.test.ts` and `apps/cms/src/realtime/__tests__/node-hub-multinode.test.ts` (two hubs on one backend: a site-B subscriber never receives a site-A event).

## Permissions

A subscriber only ever receives what the REST API would let the same user read. The server decides this at three points:

1. On ticket issuance: `POST /api/v1/realtime/ticket` signs into the ticket the collections the user can `read`, the user's **permission group** (a fingerprint of their read permissions: row rule and field list per collection) and the site's permission version.
2. On subscribe: the hub accepts only a collection named in the ticket; anything else gets `SUBSCRIBE_FORBIDDEN`.
3. On publish: the item write builds one payload per permission group. The row rule is evaluated against the item before and after the write, and the payload is reduced to the group's readable fields with the same masking the REST read uses.

What a subscriber receives for one write:

| Could read the item before | Can read it after | Received |
| --- | --- | --- |
| no (or it did not exist) | yes | `create` with the masked item |
| yes | yes | `update` with the masked item |
| yes | no | `delete` with `payload: null` (the item left the subscriber's view) |
| no | no | nothing, not even the item id |

Rules that hold for every event:

- `payload` is `{ id, status, data }`, and `data` holds only fields the subscriber may read. A `delete` never carries data.
- Encrypted fields are never sent over realtime, whatever the field list says. Read them through the REST API.
- Two subscribers of the same collection can receive different payloads, or one of them nothing, for the same write.
- A subscribe `filter` is matched against the action the subscriber actually receives.

When roles, policies or permissions change, the site's permission version moves. A session that still holds an older version is sent `{ "type": "error", "code": "PERMISSIONS_CHANGED" }` and closed with WebSocket code `4403` on the next event for a collection it subscribed to. Nothing is delivered under the old permissions. `RealtimeClient` reconnects with a new ticket on its own; a custom client should request a new ticket and refetch what it shows.

Values a rule takes from the user (`$CURRENT_USER`, `$CURRENT_ROLE`, request headers, IP) are fixed when the ticket is issued and are refreshed when the client reconnects.

## Current limits

- Durable Object `SiteRoom` is only available on Cloudflare Workers. Docker runs the Node hub instead, with the same protocol; across several replicas it needs Redis or a direct Postgres connection (see [Multiple Docker replicas](#multiple-docker-replicas)). With `LUMIBASE_REALTIME_TRANSPORT=memory`, events and presence cover one process only, so two editors on different replicas do not see each other.
- Field focus and soft locks are advisory (see above); there is no character-level co-editing of one field.

See the detailed implementation plan in [Realtime WebSocket Implementation](../architecture/realtime-websocket-implementation.md).
