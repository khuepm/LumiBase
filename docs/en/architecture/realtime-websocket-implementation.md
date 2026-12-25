---
version: 4
lastUpdated: 2026-12-18T22:24:28.876Z
sourceLang: en
contentHash: 735aea92fd84c981
codeVerified: 2026-12-18T22:24:28.876Z
codeVerifiedHash: 735aea92fd84c981
codeVerifiedClaims: 28
---

# Realtime WebSocket Implementation

This document describes how to complete the WebSocket integration in the current codebase. The repository already has the initial foundation:

- Upgrade route: `apps/cms/src/routes/realtime.ts`
- Durable Object hub: `apps/cms/src/realtime/site-room.ts`
- Publish path from item mutations: `apps/cms/src/services/item-service.ts`
- SDK client: `packages/sdk/src/realtime/index.ts`

The remaining implementation goal is to add explicit enablement, collection-level opt-in, complete permission checks and operator-facing docs.

## Configuration decision

Do not choose only env or only DB settings. Use three layers:

1. Env/binding: infrastructure capability and kill switch.
2. Site setting: site-level enablement and runtime limits.
3. Collection meta: explicit collection opt-in.

Check order:

```text
SITE_ROOM binding exists
  -> LUMIBASE_REALTIME_ENABLED !== "false"
  -> settings["realtime.enabled"].value.enabled === true
  -> collections.meta.realtime.enabled === true
  -> user has read permission on collection
```

If any step fails, the server returns a clear error and does not open the subscription.

## Data contract

### Env

Add to `apps/cms/src/env.ts`:

```ts
LUMIBASE_REALTIME_ENABLED?: string;
```

Meaning:

- `false`: disables all realtime for the deployment.
- unset or `true`: allows realtime if the site setting is enabled.

### Site setting

Key: `realtime.enabled`

Value:

```ts
type RealtimeSiteSetting = {
  enabled: boolean;
  maxConnectionsPerUser?: number;
  maxSubscriptionsPerConnection?: number;
  heartbeatSeconds?: number;
  idleTimeoutSeconds?: number;
};
```

Runtime defaults:

```ts
{
  enabled: false,
  maxConnectionsPerUser: 5,
  maxSubscriptionsPerConnection: 50,
  heartbeatSeconds: 30,
  idleTimeoutSeconds: 90
}
```

### Collection meta

No new migration is required because `collections.meta` is already JSONB.

```ts
type CollectionRealtimeMeta = {
  realtime?: {
    enabled?: boolean;
    events?: Array<'create' | 'update' | 'delete'>;
    presence?: boolean;
  };
};
```

Default: disabled.

## Backend implementation

<!-- verify-code-refs: planned apps/cms/src/services/realtime-config.ts -->

### 1. Add a realtime config service

Create a small helper, for example `apps/cms/src/services/realtime-config.ts`:

- `getRealtimeSiteConfig(db, siteId)`
- `isRealtimeDeployEnabled(env)`
- `isCollectionRealtimeEnabled(collection)`
- `assertCollectionRealtimeEnabled(db, siteId, collectionName, action?)`

This helper reads the `settings` table and `collections.meta`. It should not check user permissions by itself.

### 2. Update `/api/v1/realtime`

In `apps/cms/src/routes/realtime.ts`:

- If `Upgrade` is not websocket, return status JSON including `enabled` and a disabled reason when applicable.
- Before forwarding to the Durable Object, check:
  - `SITE_ROOM` binding exists.
  - Env kill switch is not disabled.
  - Site setting is enabled.
- Do not read `siteId` from the query string. Use `c.get('siteId')`.
- Pass the required internal config to the Durable Object through internal query params or headers.

Suggested errors:

| Code | HTTP/WS close | When |
| --- | --- | --- |
| `REALTIME_NOT_AVAILABLE` | HTTP 501 | Missing `SITE_ROOM` binding |
| `REALTIME_DISABLED` | HTTP 403 | Env or site setting disabled |
| `UNAUTHORIZED` | HTTP 401 | Invalid token |

### 3. Update `SiteRoom`

In `apps/cms/src/realtime/site-room.ts`:

- Store `siteId`, `userId` and subscription limits on the session.
- When receiving `subscribe`, call an internal route/service or receive an allowlist from the Worker to check:
  - collection realtime opt-in
  - `read` permission
  - subscription count limit
- Send acknowledgement:

```json
{ "type": "subscribed", "collection": "posts" }
```

- Send errors:

```json
{ "type": "error", "code": "COLLECTION_REALTIME_DISABLED", "message": "Realtime is disabled for this collection." }
```

The Durable Object should avoid querying the database when possible. The Worker route has better DB/runtime context; the DO should remain the connection and fan-out hub.

### 4. Update `ItemService.publishRealtimeEvent`

In `apps/cms/src/services/item-service.ts`:

- Before publishing, check:
  - deployment realtime is enabled
  - site setting is enabled
  - collection meta is enabled
  - action is included in `meta.realtime.events` if specified
- Use the same shard key as the realtime route. The route currently supports multi-region shard keys, while publish uses `idFromName(siteId)`. Move DO resolution into a shared helper so connections and publish requests reach the same room.
- Publish after the DB commit and after data has been decrypted/masked as appropriate.

Realtime errors must never fail the primary mutation.

### 5. Permissions and field masks

Payloads are masked per subscriber before delivery. The Durable Object has no database context, so the decision is made where that context exists, and the hub only routes:

| Step | Where | What happens |
| --- | --- | --- |
| Ticket issuance | `POST /api/v1/realtime/ticket` | The principal's read permissions (row rule and field list per collection) are frozen into a permission group, fingerprinted and stored in `lumibase_realtime_permission_groups`. The ticket carries the fingerprint (`grp`) and the permission version (`pv`). |
| Publish | `ItemService.publishRealtimeEvent` | Loads the collection's groups, evaluates each row rule against the item before and after the write, masks the payload with `maskItemForPermission`, and publishes one envelope whose `masked.variants` holds one entry per distinct outcome. |
| Fan-out | `resolveDelivery` in `apps/cms/src/realtime/fan-out.ts` | A session receives the variant listed for its group. A group that is not listed receives nothing. |

Outcomes per group:

- The row matches after the write: `create` or `update` with the masked item.
- The row matched before and no longer matches: a virtual `delete` without data.
- The row matches neither before nor after: nothing.

Properties this design keeps:

- Fail-closed. A ticket without a group, a group the publisher did not list, an unresolvable rule variable, a missing row image or a failed group lookup all end in no delivery.
- The envelope's own `payload` is always `null`. Row content exists only inside a group's variant.
- The "before" image is used to decide visibility and is never sent.
- Encrypted fields are withheld from every variant, including the admin group's.
- The admin-bypass group is the built-in `*`. A stored row can never claim it.
- A permission change moves the site's permission version. Groups of an older version are no longer loaded, and a session holding one is closed with code `4403` (`PERMISSIONS_CHANGED`) instead of being served.

Rule variables that depend on the principal (`$CURRENT_USER`, `$CURRENT_ROLE`, `$IP`, `$HEADERS`) are resolved when the group is stored. `$NOW` stays dynamic and is evaluated at publish time.

### 6. Studio UI

Add UI in the Data Model collection detail:

- `Realtime enabled` toggle.
- Event checkboxes: create, update, delete.
- `Presence enabled` toggle.

Use `PATCH /api/v1/collections/:name` and merge `meta.realtime`; do not overwrite unrelated `meta` keys.

Add a settings page section:

- Site `realtime.enabled` toggle.
- `maxConnectionsPerUser` number input.
- `maxSubscriptionsPerConnection` number input.

## Test plan

Backend tests:

- `GET /api/v1/realtime` without upgrade returns health JSON.
- Missing `SITE_ROOM` returns `REALTIME_NOT_AVAILABLE`.
- Env kill switch returns `REALTIME_DISABLED`.
- Disabled site setting returns `REALTIME_DISABLED`.
- Subscribing to a collection without opt-in returns `COLLECTION_REALTIME_DISABLED`.
- Subscribing to an opted-in collection without read access returns `FORBIDDEN`.
- Mutation for a collection without opt-in does not call DO publish.
- Mutation for an opted-in collection uses the correct DO shard key.

SDK tests:

- Reconnect restores subscriptions.
- `ping` sends `pong`.
- `subscribe()` returns an unsubscribe function.
- Presence listener receives the expected payload shape.

Manual verification:

1. Deploy Worker with `SITE_ROOM`.
2. Enable `realtime.enabled` for the site.
3. Enable `meta.realtime.enabled` for the `posts` collection.
4. Open two SDK clients.
5. Client A subscribes to `posts`.
6. Client B updates an item.
7. Client A receives the correct action/itemId event.
8. Disable collection realtime and confirm new subscriptions are rejected.

## Rollout

1. Ship env kill switch with a safe default.
2. Ship site setting default disabled.
3. Ship collection opt-in UI.
4. Enable staging for one non-sensitive collection.
5. Watch connection count, error rate and DO logs.
6. Enable production per site and collection.

## Open items

- ~~Docker realtime adapter does not exist yet~~ — shipped in `realtime-audience-channels` (see below).
- ~~Publish and connect need a shared shard resolver~~ — shipped as `resolveRoomName()` in `apps/cms/src/realtime/shard-config.ts`.
- ~~Permission-aware per-subscriber payload masking~~ — shipped (#353); see section 5.

## Audience plane (end-user frontend realtime)

The sections above cover the **studio plane** — admin users (`users` table) subscribing by collection. The `realtime-audience-channels` spec (`.kiro/specs/realtime-audience-channels/`) adds a second, isolated **audience plane** for frontend end-users who live in an app-owned table (keyed by e.g. a `citizenID`), not `users`.

Key pieces:

- **Protocol** (`@lumibase/contracts` `realtime/protocol.ts`): the shared `lumibase-sync-v1` Zod schema, extended with `join`/`leave` frames, a `notification` frame, `welcome.plane`, and a targeted `RealtimeEvent` envelope `{ plane, target: { userId | subjectId | channel } }`. Studio frames are byte-compatible.
- **Runtime provider** (`RealtimeProvider`, ADR-002): `runtime.realtime.publish(siteId, event)`. Cloudflare forwards to the `SiteRoom` DO; Docker publishes into an in-process hub backing a `ws` server (`apps/cms/src/realtime/node-hub.ts`) attached in `serve.ts`. With several replicas the hubs fan out to each other (#354) over Redis pub/sub (`RedisRealtimeTransport`) when `REDIS_URL` is set, otherwise over Postgres `LISTEN/NOTIFY` (`PostgresRealtimeTransport`), with node-id skip-echo, per-site channels and cross-replica presence. See [Multiple Docker replicas](../features/websockets-realtime.md#multiple-docker-replicas).
- **Fan-out** (`apps/cms/src/realtime/fan-out.ts`, `shouldDeliver`): plane → target (userId/subjectId/channel) → collection subscription. Studio-only skip-echo. Strict plane isolation.
- **Tickets** (`POST /api/v1/realtime/audience-ticket`): authz lives at the route via `resolveAudienceGrant` — it maps the authenticated frontend principal to a `subjectId` and a channel allowlist from verified claims. The signed ticket carries `plane:'public'`, `subjectId`, `channels`; the DO/hub trusts these and never reads identity from the client.
- **Notifications** (`NotificationService`): persists a `notifications` row and fans it out to the recipient's sessions (`userId` for studio, `subjectId` for public), flips `pushed`, and exposes `listUndelivered`/`markPushed` for reconnect replay.
- **SDK** (`AudienceClient`): fetches the audience ticket, joins/leaves channels, surfaces channel events + notifications, reconnects with backoff and re-joins channels.
- **Scale**: per-session rate-limit/heartbeat/idle apply to both planes; `LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT` caps per-subject sessions; `resolveRoomName`/`subjectBucket` support audience bucket sharding (v1 defaults to a single `{siteId}:aud` room).

Design rationale: the end-user table being separate from `users` is intentional and correct. The fix for "realtime can't filter end-users" is a logical **subject** address decoupled from the user source, resolved server-side from a verified ticket — not merging tables.
