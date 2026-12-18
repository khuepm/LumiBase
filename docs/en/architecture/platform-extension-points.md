---
version: 18
lastUpdated: 2026-12-18T16:11:14.024Z
sourceLang: en
contentHash: c6b11251ac59a63c
codeVerified: 2026-12-18T16:11:14.024Z
codeVerifiedHash: c6b11251ac59a63c
codeVerifiedClaims: 198
---

# Platform extension points

An operator who runs LumiBase for many organizations sometimes needs policy the
CMS should not hard-code — for example, a ceiling on how much one organization
may consume. The platform extension points ("seams") let a deployment supply that
policy from its own entry file, without patching route handlers.

Three properties hold for every seam:

- **Nothing registered means nothing changes.** Each seam has a built-in default
  that does nothing. The stock entry points register nothing, so a standard
  build behaves exactly as it did before the seams existed.
- **The CMS is never gated.** No built-in feature depends on a seam returning a
  particular answer. With the defaults, every limit is unlimited, every site
  is `active` and no additional feature is listed.
- **A failing implementation never fails a request.** If an implementation
  throws, the CMS logs the failure and continues as if the default had answered.
  [Auth hooks](#auth-hooks) are an exception: each one declares what its own
  failure does. The database resolver is the deliberate exception: on the paths
  it routes, it fails closed. See [Database resolver](#database-resolver).

This page covers the registry, the composable entry points, the cached
site-to-organization lookup, the entitlement resolver, the usage emitter, the
external-action tool source, the tenant state guard, the feature gate, the auth
hooks, the database resolver, and the identity service.

## Where things live

| Piece | Location |
|---|---|
| Contracts (interfaces and types) | `packages/contracts/src/platform/index.ts`, imported as `@lumibase/contracts/platform` |
| Registry | `apps/cms/src/platform/registry.ts` |
| Built-in defaults | `apps/cms/src/platform/defaults.ts` |
| Request-scoped helpers | `apps/cms/src/platform/request.ts` |
| Entitlement middleware | `apps/cms/src/middleware/entitlement.ts` |
| Usage contracts | `packages/contracts/src/platform/usage.ts` |
| Usage scope and `recordUsage()` | `apps/cms/src/platform/usage.ts` |
| Usage middleware | `apps/cms/src/middleware/usage.ts` |
| Site-to-organization lookup | `apps/cms/src/services/domains/site-organization-cache.ts` |
| Tenant state contracts | `packages/contracts/src/platform/tenant-state.ts` |
| Tenant state rules, request helper and background gate | `apps/cms/src/platform/tenant-state.ts` |
| Tenant state middleware | `apps/cms/src/middleware/tenant-state.ts` |
| Feature gate contracts | `packages/contracts/src/platform/features.ts` |
| Feature gate helpers | `apps/cms/src/platform/features.ts` |
| Feature discovery endpoint | `apps/cms/src/routes/system-features.ts` |
| Studio feature slots | `apps/studio/src/lib/feature-slots.tsx` |
| Auth hook contracts and event types | `packages/contracts/src/platform/auth-hooks.ts` |
| Auth hook runner | `apps/cms/src/services/auth/auth-hooks.ts` |
| Database resolver contract | `packages/contracts/src/platform/database.ts` |
| Per-request database routing | `apps/cms/src/middleware/db-routing.ts` |
| Per-site database for queue jobs | `apps/cms/src/platform/database.ts` |
| Identity service contract | `packages/contracts/src/platform/identity.ts` |
| Identity service | `apps/cms/src/platform/identity/index.ts`, imported as `@lumibase/cms/identity` |

The contracts package has no runtime dependencies, so the runtime handle in
`SeamContext` is a type parameter. The CMS pins it to `RuntimeContext`.

## Registering an implementation

`registerPlatformSeams()` accepts a partial set of seams. Whatever you leave out
keeps its default.

```ts
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });
```

Rules:

- Call it **once**, at module scope of your entry file. A second call throws.
- Call it **before the first request**. Once the CMS has read the seams, a late
  registration throws instead of applying to some requests and not others.
- Never call it from a request handler, a route, or a service.

`platform()` returns the complete set — registered implementations over
defaults. `isPlatformSeamRegistered(name)` reports whether a seam was supplied.

## Composable entry points

`@lumibase/cms` exports its entry points so a deployment can wrap them:

| Export | Contents |
|---|---|
| `@lumibase/cms/app` | The Hono app |
| `@lumibase/cms/cloudflare` | The Workers handler (`fetch`, `scheduled`, `queue`) and the `SiteRoom`, `PageviewCounter` and `MembershipFilter` Durable Object classes |
| `@lumibase/cms/node` | `startNodeServer()` — importing it starts nothing |
| `@lumibase/cms/platform` | The registry and the request helpers |
| `@lumibase/cms/identity` | The [identity service](#identity-service) |

### Cloudflare Workers

Point `main` in your `wrangler.toml` at a file like this. Keep the `[alias]`
block from `apps/cms/wrangler.toml`; it keeps the Docker adapters out of the
Worker bundle.

```ts
import handler, { MembershipFilter, PageviewCounter, SiteRoom } from '@lumibase/cms/cloudflare';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

export default handler;
export { MembershipFilter, PageviewCounter, SiteRoom };
```

Re-export every Durable Object class your `wrangler.toml` binds. If you copy a
newer binding block without adding its class here, the deploy fails.

Module scope runs once per isolate, before the first request.

### Node.js and Docker

```ts
import { startNodeServer } from '@lumibase/cms/node';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

await startNodeServer();
```

`startNodeServer()` does everything `apps/cms/src/serve.ts` does when run
directly: HTTP server, cron, and queue workers. Running `serve.ts` itself is
unchanged and still starts on load.

### One direction only

Code outside this repository may import it. Nothing under `apps/` or `packages/`
may import a `@lumibase/*` package that is not a member of this workspace.
`pnpm imports:check` enforces this in CI.

## Site-to-organization lookup

Every site belongs to exactly one organization. `siteOrganizationId(db, cache, siteId)`
returns the owning organization id through the runtime cache, so the request
path can name the organization without a query per request.

| Outcome | Cached for | Result |
|---|---|---|
| Site found | 10 minutes | The organization id |
| Site not found | 30 seconds | `null` |
| Database error | Not cached | `null` |

The function never throws.

**Isolation.** The cache key is `site-org:` followed by the site id. An entry is
only ever written from the row whose primary key is that same id, so a lookup
for one site can neither read nor overwrite another site's entry.

**Invalidation.** `invalidateSiteOrganization(cache, siteId)` runs after the
write commits, in each place that changes the owner:

- site transfer and site deletion in `apps/cms/src/routes/orgs.ts`;
- the same two operations when run through an approval, in `apps/cms/src/services/organization-harness.ts`;
- site creation, in `apps/cms/src/services/site-provisioning.ts`, to clear an earlier "not found" entry.

**Staleness bound.** A reader that selected the old row just before a transfer
committed can write it back afterwards. That entry lives at most 10 minutes.
Use this lookup for attribution. Code that authorizes a caller must keep reading
the database, as `organizationRoleForSite` does.

Inside a request, call `tenantRefFor(c)` instead. It resolves lazily on first
use and memoises the result on the Hono context for the rest of the request.
On organization routes, which carry no site, it reports the organization the
access guard verified, or the organization of an organization API key — never
the raw path parameter.

## Entitlement resolver

An `EntitlementResolver` answers two questions:

```ts
interface EntitlementResolver<TRuntime = unknown> {
  resolve(ctx: SeamContext<TRuntime>, organizationId: string | null): Promise<EntitlementSnapshot>;
  authorize(ctx: SeamContext<TRuntime>, req: AuthorizeRequest): Promise<AuthorizeDecision>;
}
```

- `resolve` returns the limits in force for an organization, as a table of
  open, namespaced keys (`sites`, `seats`, `storage.bytes`, and so on). Each
  value is a number or `'unlimited'`.
- `authorize` decides whether one concrete action may proceed.

The CMS does not define what the keys mean or where the numbers come from. It
only asks, and acts on the answer.

### Default

The built-in resolver returns a snapshot in which every key reads `'unlimited'`,
and authorizes every request. It performs no I/O.

Read a limit with `limitFor(snapshot, dimension)`. A key the snapshot does not
list is unlimited.

### Where the CMS calls it

`withEntitlement()` is mounted in `apps/cms/src/index.ts` in two places:

| Mount | Dimension | Surface | Runs after |
|---|---|---|---|
| Authenticated `/api/v1/*` | `api.requests` | `rest`, `graphql`, or `mcp`, by path | The full guard chain |
| Public `/api/v1/deliver/*` | `delivery.requests` | `delivery` | The delivery rate limiter |
| `PUT /api/v1/admin/identity-pools/sites/:siteId` giving a site a pool | `identity.enabled` | `rest` | `403` with the same `LIMIT_EXCEEDED` body; no sign-in path asks, so a lost entitlement never signs end users out |

With no resolver registered the middleware passes straight through: no tenant
lookup, no cache read. With one registered, it calls `authorize` once per
request.

Handlers and services read the snapshot with `entitlementsFor(c)`. It is
resolved once per request and kept on the context. To ask about a specific
action, call `authorizeEntitlement(c, { dimension, amount, surface })`.

No built-in route consults the snapshot yet. The helpers exist so later work can
do so without changing the contract.

### Count dimensions

Five dimensions count what an organization holds rather than what it requests.
The CMS asks `authorize` for them at the service layer, immediately before the
write that would consume them, through `apps/cms/src/platform/quota.ts`:

| Dimension | `amount` | `current` (counted by the CMS) | Asked before |
|---|---|---|---|
| `sites` | 1 | sites of the organization | `POST /api/v1/orgs/:orgId/sites`; organization MCP `org:create_site` (on the request and on the approved execution); a site transfer, asked of the target organization (`POST /api/v1/orgs/:orgId/sites/:siteId/transfer` and the approved `org:transfer_site`) |
| `seats` | 1 | members of the organization | `POST /api/v1/orgs/:orgId/members` when it adds a member (a role change asks nothing); organization MCP `org:invite_org_member` (on the request and on the approved execution) |
| `hostnames` | 1 | hostnames of the organization's sites, any status | `POST /api/v1/domains`, before Cloudflare is asked for anything |
| `storage.bytes` | bytes of the upload, or the growth of a replace | stored file bytes plus the declared length of uploads in progress | `POST /api/v1/files/tus` (creation), `POST /api/v1/files` (registering a presigned upload; `filesize` must be a non-negative integer), and `PUT /api/v1/files/:id/content` or `POST /api/v1/files/:id/versions/:versionId/restore` when the new bytes are larger than the file |
| `agent.runs` | 1 | runs that have not finished (`queued`, `running`, `awaiting_approval`, `waiting_user`) | every new run: `POST /api/v1/agent/goals` with `execution: "async"`, `POST /api/v1/agent/generate-app`, the AI routes and every site MCP tool call |

GraphQL has no entry point that creates any of these, so nothing is asked
there. `ENTITLEMENT_DIMENSIONS` names the keys and `COUNT_DIMENSIONS` lists them.

With a resolver registered, each check runs on one transaction of the system
connection of the database that serves the site (the default database on the
organization plane, or with no database resolver): a transaction-scoped advisory lock for the organization and the
dimension, the count, `authorize` with `current`, then the write itself. Two
concurrent creations at `limit - 1` are serialised by the lock, so the second
one counts the first and is refused. A waiter holds no second connection, so
a small pool cannot deadlock on it. `authorize` is asked while the lock is held,
so an answer that takes longer than 3 seconds (`QUOTA_AUTHORIZE_TIMEOUT_MS`) is
abandoned, logged, and the write proceeds — the same fail-open as a resolver
that throws. A site without an organization is counted on its own.

`authorize` must answer the question without counting anything itself: the
CMS may ask more than once for one action (an organization MCP request is
asked when it is made and again when it is approved). Consumption is reported
through the usage emitter, as before.

With no resolver registered nothing of this runs: no lookup, no lock, no
count, no transaction. The write runs on the request's own handle exactly as
before; `quota-dimensions.db.integration.test.ts` records the statements to
prove it.

A refusal is HTTP `403` (request dimensions stay `429`), with `current` and the
resolver's optional `upgradeUrl` added to the shared body:

```json
{
  "errors": [
    {
      "code": "LIMIT_EXCEEDED",
      "dimension": "sites",
      "limit": 3,
      "retryable": false,
      "current": 3,
      "upgradeUrl": "https://billing.example.com/upgrade"
    }
  ]
}
```

`current` is the resolver's own figure when it returns one, else the CMS
count. Nothing is written after a refusal: no site, no member (not even the
invited account), no hostname, no upload session or file row, no goal and no
run. On MCP the tool result is `isError: true` with `code: "LIMIT_EXCEEDED"`
and the same `errors` array in `structuredContent`; an approval refused at
execution stays `pending`.

An allowed decision may carry a `warning` — the soft limit, at a threshold the
resolver chooses. The CMS never refuses because of it and relays it in the
`X-Lumi-Entitlement-Warning` response header, one entry per warning:

```
X-Lumi-Entitlement-Warning: sites; code=LIMIT_APPROACHING; limit=5; current=4
```

Codes and dimensions outside `[A-Za-z0-9_.:-]{1,64}` are dropped.

With a database resolver routing one organization's sites to several databases,
a count sees the sites of the database it runs on; such a deployment meters
those dimensions from usage events. Retrying a run and the runs that goal
dispatch starts in the background do not ask yet (B259).

### Refusal format

When `authorize` returns `allowed: false` for a request dimension, the
middleware answers HTTP 429 (count dimensions answer 403, above):

```json
{
  "errors": [
    {
      "code": "LIMIT_EXCEEDED",
      "dimension": "api.requests",
      "limit": 1000,
      "retryable": true
    }
  ]
}
```

`helpUrl` is included only when the implementation supplies one. REST, GraphQL,
and MCP sit behind the same mount, so the response is identical on all three.

### Failure handling

| What the implementation does | What the CMS does |
|---|---|
| `authorize` throws or rejects | Logs it and allows the request |
| `authorize` returns something that is not a decision | Logs it and allows the request |
| `resolve` throws or returns a malformed snapshot | Logs it and uses the unlimited snapshot |

The log line starts with `[lumibase-cms] platform seam failed` and carries the
seam name, the operation, and the request id.

An implementation that wants to refuse while its own backing store is
unavailable must return `allowed: false` itself. The CMS adds no failure policy
of its own.

### Writing a resolver

```ts
import type { EntitlementResolver } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myResolver: EntitlementResolver<RuntimeContext> = {
  async resolve(ctx, organizationId) {
    const limits = await loadLimits(ctx.runtime.cache, organizationId);
    return { organizationId, limits, resolvedAt: Date.now() };
  },
  async authorize(ctx, req) {
    if (req.dimension !== 'api.requests') return { allowed: true };
    const used = await countRequests(ctx.runtime, req.tenant.organizationId);
    return used < 1000
      ? { allowed: true }
      : { allowed: false, code: 'LIMIT_EXCEEDED', dimension: req.dimension, limit: 1000, retryable: true };
  },
};
```

Guidelines:

- Reach infrastructure through `ctx.runtime` (cache, queue, rate limiter). Do not
  import Cloudflare bindings or Node-only modules, so the same code runs on both
  runtimes.
- `authorize` runs on every request once registered. Keep it to a cache read.
- `req.tenant.organizationId` can be `null`: the site may be unknown, or the
  lookup may have failed. Decide what your implementation does in that case.
- `ctx.requestId` is `null` outside a request (cron, queue consumers).

## Usage emitter

The usage emitter reports what a request or a background job consumed, already
attributed to a site and its organization. It is for operators who want
per-organization usage reporting without scraping logs or metrics that carry no
tenant.

It is separate from the opt-in anonymous telemetry described in
[Activation milestones and usage telemetry](../operations/usage-telemetry.md):
different payload, different switch, no shared storage.

```ts
interface UsageEvent {
  id: string;            // uuidv7, the idempotency key
  kind: string;          // see USAGE_KINDS
  tenant: TenantRef;     // site and organization at the moment of the event
  quantity: number;      // signed for deltas (storage.bytes, seat.change)
  unit: 'count' | 'bytes' | 'tokens' | 'ms';
  occurredAt: string;    // ISO 8601, UTC
  attributes?: Readonly<Record<string, string | number | boolean>>;
}

interface UsageEmitter<TRuntime = unknown> {
  emit(event: UsageEvent): void;                  // synchronous, must not throw
  flush(ctx: SeamContext<TRuntime>): Promise<void>; // never awaited by the response
}
```

### Default

`emit` and `flush` do nothing. In practice they are never reached: every call
site checks registration first, so with nothing registered no event is built,
no tenant is looked up and nothing is written.

### What the CMS emits

| Kind | Where | Quantity |
|---|---|---|
| `api.request` | `withUsage()`, every request on the authenticated API | 1 |
| `delivery.request` | `withUsage()`, every request on `/api/v1/deliver/*` | 1 |
| `storage.bytes` | `POST /api/v1/files` (+`filesize`), `DELETE /api/v1/files/:id` (−`filesize`), media upload (+bytes written) | signed bytes |
| `seat.change` | organization created (+1 owner), member invited (+1, new members only), member removed (−1) | ±1 |
| `agent.run` | `AgentRunService.closeRun` / `failRun` | 1 |
| `ai.tokens` | every model call made through `createLLMProvider()` that reports usage, one event per direction | tokens |
| `email.sent` | `EmailService.send` when the transport accepts the message | recipients |

`attributes` holds classification values only: surface, method, status class,
principal kind (`user`, `api_key`, `anonymous`), duration, model id, transport.
Never a path, a body, an address or a user id.

Requests that name neither a site nor an organization (health checks, sign-in
pages) produce no event, and CORS preflights are not counted.

### Off the request path

`withUsage()` is mounted globally right after `withRuntime()`. When an emitter is
registered it opens a *usage scope* around the request. Call sites record into
that scope with `recordUsage()`, which only appends to a list; the scope travels
with the async context (`AsyncLocalStorage`, available on Workers through
`nodejs_compat`), so a service such as the email transport records into the
request it serves without being handed anything.

When the response is decided, the scope's drain — tenant attribution through the
cached site-to-organization lookup, `emit` for each event, then one `flush` — is
handed to `executionCtx.waitUntil` on Workers and left to run on its own on Node.
The response never waits for it.

Background jobs open their own scope with `runWithUsageScope()`. The agent-run
queue consumer does this on both runtimes, so a queued run reports its model
tokens and its terminal state; the drain is awaited at the end of the job.

Measured with `pnpm -F @lumibase/cms bench:usage-seam` (in-process, 20,000
requests per variant, interleaved): with nothing registered the median request
time is within noise of the app without the middleware; with a buffering
emitter registered the median rises by about 17 µs per request.

### Failure handling

An `emit` that throws loses that event and is logged; a `flush` that rejects is
logged. Neither affects the response. Losing an event is preferred to failing a
request.

### Writing an emitter

```ts
import type { UsageEmitter, UsageEvent } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export function createQueueEmitter(): UsageEmitter<RuntimeContext> {
  let buffer: UsageEvent[] = [];
  return {
    emit(event) {
      buffer.push(event);
    },
    async flush(ctx) {
      if (buffer.length === 0) return;
      const batch = buffer;
      buffer = [];
      await ctx.runtime.queue.enqueue('usage-events', 'batch', { events: batch });
    },
  };
}
```

Guidelines:

- Buffer in `emit`; do I/O in `flush`. One emitter object serves every request
  of the isolate or process, so a module-level buffer is shared — swap it out
  before awaiting, as above.
- Deduplicate on `event.id`. Queues deliver at least once, and the same event may
  reach you twice.
- `tenant.organizationId` is the owner at the moment of the event. A site moved
  to another organization later leaves its earlier usage with the old one.
- A Cloudflare queue needs its own producer binding. Declare it in your
  deployment's `wrangler.toml`, not in the stock one.

## External-action tools

The `externalActions` seam lets a deployment entry hand over agent tools that
call systems outside the CMS, from a package this repository does not import.

```ts
registerPlatformSeams({ externalActions: { tools: () => myTools() } });
```

It differs from the other seams in two ways, both deliberate:

- **It is read at registration, not per request.** `tools()` runs once inside
  `registerPlatformSeams()`, and every definition is validated and registered
  into the process-wide tool registry there.
- **A failure is not absorbed.** A malformed or duplicate definition makes
  `registerPlatformSeams()` throw and registers none of the tools. Running with a
  tool silently missing, or with half a tool set, would change what agents may do
  without anyone noticing.

Default: no tools. The declaration format, the decision rule and the optional
pre-execution policy are described in
[External-action tools](../features/external-action-tools.md).

## Tenant state guard

The `tenantState` seam puts a site into an operating mode without deleting it
and without blocking it in front of the CMS — for maintenance, a migration or
abuse handling.

```ts
interface TenantStateGuard<TRuntime> {
  getState(ctx: SeamContext<TRuntime>, tenant: TenantRef):
    Promise<{ mode: 'active' | 'read_only' | 'suspended'; reasonCode?: string }>;
}
```

The guard only names the mode. What a mode means is decided by the CMS, in
`apps/cms/src/platform/tenant-state.ts`, so every surface applies the same rule.
A guard that wants to restrict a whole organization answers the same mode for
every site whose `tenant.organizationId` matches, and for the organization-only
reference `{ siteId: null, organizationId }`, which the CMS asks on the
organization plane (`/api/v1/orgs/:orgId/*` and organization MCP).

### Default

`defaultTenantStateGuard` always answers `{ mode: 'active' }` from one shared,
already-settled value. The call sites check `isPlatformSeamRegistered('tenantState')`
first, so a standard build asks nothing and looks nothing up.

### What each mode does

| Surface | `active` | `read_only` | `suspended` |
|---|---|---|---|
| Authenticated API (REST, GraphQL, MCP), `GET` / `HEAD` / `OPTIONS` | served | served | `403 TENANT_SUSPENDED` |
| Authenticated API, any other method | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| `/api/v1/auth/*` | served | served | served |
| `POST /api/v1/auth/register`, `POST /api/v1/auth/site-invite` (they add someone to the site) | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| `/api/v1/me/data-export` | served | served | served |
| `/api/v1/me/*`, any method | served | served | `403 TENANT_SUSPENDED` |
| `POST /api/v1/realtime/ticket`, `POST /api/v1/realtime/audience-ticket` | served | served | `403 TENANT_SUSPENDED` |
| Signed byte upload, `PUT /api/v1/files/upload/:key` | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Organization plane, `/api/v1/orgs/:orgId/*` and organization MCP, `GET` / `HEAD` / `OPTIONS` | served | served | `403 TENANT_SUSPENDED` |
| Organization plane, any other method | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Public `read` surfaces: delivery `/api/v1/deliver/*`, share links `/api/v1/shares/:token`, video source `/api/v1/video/source/:token`, pageview and experiment beacons, WebFinger `/.well-known/webfinger`, ActivityPub `GET /api/ap/*` | served | served | `404 TENANT_NOT_FOUND` |
| Public `maintain` surfaces: deployment status webhooks `/api/v1/deployments/webhook/*`, video webhook `/api/v1/video/webhook/:provider` | served | served | `404 TENANT_NOT_FOUND` |
| Public `write` surfaces: chat agent `/api/v1/chat-agent/slack/*` and `/api/v1/chat-agent/webhook/*`, git webhook `/api/v1/integrations/git/webhook/*`, commerce webhooks `/api/v1/commerce-webhooks/*`, ActivityPub inbox `POST /api/ap/*` | served | `403 TENANT_READ_ONLY` | `404 TENANT_NOT_FOUND` |
| Background work that writes | runs | skipped | skipped |
| Background work that maintains derived state | runs | runs | skipped |
| Realtime sockets already open | open | open | open |

Not gated, in every mode: email unsubscribe (`/api/v1/email/unsubscribe`, which
must keep working for recipients), member mail links (`/api/v1/portal/email/*`:
one-click unsubscribe for the same reason, and open and click tracking that only
records mail already sent), hosted auth pages (`/api/v1/hosted-auth/*`: pages
whose script calls `/api/v1/auth/*`, which every mode serves), the session token
public keys (`/.well-known/jwks.json`, instance-level, no site), the instance
plane (`/api/v1/instance`: the instance credential creates an organization and
its first site, so there is no site yet whose state to ask), the git OAuth callback (it carries no site in
its path and only completes a connection the authenticated API started), SCIM
(`/scim/v2`), setup, recovery (`/api/v1/admin/security` before sign-in),
health, metrics, `/api/v1/system`, `/api/v1/ops`, `/api/v1/utils` and
`/.well-known/oauth-protected-resource`. These serve the instance or an identity
provider rather than one site's content.
`apps/cms/src/__tests__/platform-seams.wiring.test.ts` pins this list: a new
public mount fails the test until it is gated or listed here.

Suspending a site purges no cache. The CMS's own delivery edge cache is read
inside the delivery routes, after the check, so the CMS never serves a
suspended site from it. A shared cache in front of the CMS is another matter:
cacheable delivery responses carry `s-maxage` and a `Cache-Tag` that starts with
`deliver:<siteId>`, and such a cache keeps answering from what it holds until it
expires. A deployment that suspends a site and must stop its pages at once
purges that tag at its CDN.

Realtime sockets are checked when the ticket is issued, not while they are open:
on both runtimes, a socket opened before a site was suspended stays open until
it disconnects. The Docker WebSocket server does not go through the request
chain at all. A guard that must cut live sessions has to close them itself.

The rule on the authenticated API is the HTTP method, on every surface. GraphQL
and MCP are not special-cased: a GraphQL query sent with `GET` is served while
`read_only`, and any `POST` to `/api/v1/graphql` or `/api/v1/mcp` is refused,
because only the body would tell a read from a write and the check runs before
the body is read.

### Where the CMS calls it

| Call site | Middleware or helper | When |
|---|---|---|
| Authenticated chain | `withTenantState()` | Directly after `withSiteMembership()`, before `withRateLimit()` |
| Organization plane | `organizationTenantStateRefusal(c)` | In `withOrganizationAccessGuard`, once the organization is verified; for organization MCP, in `withTenantState()` |
| Organization MCP tools (`org:*`) called on a site's request | `organizationToolTenantRefusal(c, organizationId)` | In the MCP route, once the caller's role in the organization the tool names is verified: the chain only asked about the site, which can belong to another organization |
| Public delivery | `withDeliveryTenantState(deliverPathSiteId)` | After `withDb()` and the delivery rate limiter |
| Other public surfaces with the site in the path | `withPublicTenantState(resolveSiteId, kind)` | After `withDb()` and the surface's rate limiter, before its router |
| Public routes that learn the site in the handler | `publicSiteServed(c, siteId, kind)`, `signedUploadTenantRefusal(c, siteId)` | Share links, the video routes and the signed byte upload, once the token or signed payload names the site |
| Queue consumers and scheduled sweeps | `siteWorkGate({ runtime, db })` | Before work is done for a site |

The middlewares and helpers live in `apps/cms/src/middleware/tenant-state.ts`.
On the authenticated chain the guard is asked once per request and the answer is
kept on the context; a handler reads it with `tenantStateFor(c)`. Only a site
that exists is put to the guard. A request that carries no site passes through,
unless it is on the organization plane.

The check runs after `withAuth()` and `withSiteMembership()`, so the mode is told
only to a caller the site may explain itself to: a member, or an API key bound
to the site. A refused member gets `403` with the guard's `reasonCode`. A
caller that is not established — anonymous, or on a path that authenticates
inside its own router — gets a suspended site as `404 TENANT_NOT_FOUND`,
exactly like a site that does not exist, and a `read_only` refusal without the
`reasonCode`. A caller with a bad or foreign credential is answered by
`withAuth()` or `withSiteMembership()` the same way in every mode. A refused
request still costs no rate-limit counter and no audit row.

### Refusal format

```json
{
  "errors": [
    {
      "code": "TENANT_READ_ONLY",
      "message": "This site is read-only; changes are not accepted.",
      "reasonCode": "maintenance"
    }
  ]
}
```

`code` is `TENANT_READ_ONLY` or `TENANT_SUSPENDED`. `reasonCode` appears only
when the guard supplied one made of letters, digits, `_`, `.`, `:` and `-`, at
most 64 characters; anything else is dropped. Build the body with
`tenantStateDenialBody()` from `@lumibase/contracts/platform`.

### Public surfaces

A suspended site must not be told apart from a site that does not exist. With a
guard registered, `withDeliveryTenantState` and `withPublicTenantState`
therefore answer both themselves, with the same statement:

```json
{ "errors": [{ "code": "TENANT_NOT_FOUND", "message": "Unknown site." }] }
```

Status `404`, same headers, no `reasonCode`. The route handler runs for neither,
and the guard is never asked about a site that does not exist. A malformed site
id is left to the route. With no guard registered the middleware is a
pass-through and each delivery route answers an unknown site as it always has.

Each public surface is classified by what it does for the site in its path:

| Kind | Meaning | `read_only` |
|---|---|---|
| `read` | Serves the site's content or records a visit to it | served |
| `maintain` | An inbound callback about work the site already started | served |
| `write` | Changes the site's content or acts on its behalf | `403 TENANT_READ_ONLY`, without `reasonCode` |

The caller of a public surface is not authenticated, so it never gets the
guard's `reasonCode`. A share link of a suspended site is answered like an
unknown token (`404 NOT_FOUND`, "Share link not found."), and a video source
like any other unavailable source.

A public form is a `read` surface (`GET /api/v1/forms/:formId/public`) and
sending an answer is a `write` one (`POST /api/v1/forms/:formId/submissions`), so
a `read_only` site still shows its forms and refuses new answers.

### Background work

`serve.ts` builds one gate per process; the Worker builds one per queue batch
(`openWorkerQueueResources`) and one per `scheduled` invocation, wrapped in
`memoisedSiteWorkGate()` so each site is asked about once per kind in that batch
or invocation. The per-process gate is not memoised, so it sees a mode change.
With no guard registered `siteWorkGate()` returns a shared constant that allows
everything without a lookup. Work is one of two kinds:

| Kind | Meaning | Consumers and sweeps |
|---|---|---|
| `write` | Creates or changes the site's content, or acts on its behalf | `agent-runs`, `flow-runs`, `flow-events`, `agent-veto-commits`; content scheduler (publish, unpublish, releases, schedule flows), goal dispatch, retention, revision retention, import resume, locale generation resume, weekly content digest, members tick (newsletters, sequences, sending domains), ActivityPub tick (sync and delivery), Content Environments fork resume, form routing (staff email, flows and the feed event of a submission) |
| `maintain` | Brings derived state in line with content that already exists | `content-indexing`, `revalidation-dispatch`, `cdc-dispatch`, `encryption-envelope-migration`; deployment poll, backend template effects |

A queued job that does not run is dropped: the consumer returns normally, so the
queue acknowledges it and does not retry, and one line is logged without the job
body. A sweep simply leaves the rows of a closed site in place, so they are
picked up on the first pass after the site is open again. Sweeps that read a
bounded batch — the content scheduler, goal dispatch, locale generation, the
veto commit sweep and form routing — use `batchForOpenSites()`, which re-reads without the closed
sites so their rows cannot hold the batch, and asks about each site once per
pass. The members, ActivityPub and environment fork ticks pick their rows inside
their own modules, all of which already honour the per-database `SiteScope`
(#1110); `openSiteScope()` narrows that scope to the sites accepting writes
before the tick runs (one query on the site table per pass, none when the pass
already lists its sites), so none of their queries change.

Dropped jobs are not replayed when the mode is lifted. After reopening a site:

- rebuild its search index (`content-indexing` jobs were dropped while it was
  suspended);
- purge its edge cache, or republish what changed: `revalidation-dispatch` jobs
  dropped while it was suspended are not replayed, so cached pages can be stale;
- expect agent runs and flow runs that were skipped to fail: their rows stay
  `queued` until the stale run sweep quarantines them, and they have to be
  started again.

Veto commits, scheduled publishing and other sweep-driven work resume on their
own.

These run in every mode: the audit log writer, audit rotation, refresh-token
prune, review-run purge, pageview flush, the stale approval, run and question
sweeps, upload expiry, the orphan sweep, the malware scan sweep, the video
sweep, co-editing retention and the account-existence filter rebuild. They only
record, expire or quarantine what already exists, or act for no single site.

### Failure handling

A guard that throws, or answers with something that is not a state, is logged
with `seam: 'tenantState'` and treated as `active`. So is a guard that has not
answered within `TENANT_STATE_TIMEOUT_MS` (3 seconds), on every surface: the
request, the queue job or the sweep goes on as if the site were `active`.
Restricting a tenant is the guard's decision, never a side effect of its failure.

### Writing a guard

```ts
import type { TenantStateGuard } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myGuard: TenantStateGuard<RuntimeContext> = {
  async getState(ctx, tenant) {
    const mode = await ctx.runtime.cache.get(`state:${tenant.siteId}`);
    return mode === 'read_only' || mode === 'suspended' ? { mode } : { mode: 'active' };
  },
};
```

`getState` runs on every request, so answer from a cache. Reach storage through
`ctx.runtime`, never through a Cloudflare binding. `tenant.organizationId` is
`null` when the owner could not be determined.

The CMS keeps no tenant state cache of its own: the answer is memoised per
request, per Worker queue batch and per `scheduled` invocation, never longer. A
mode change therefore takes effect within the guard's own cache TTL. The only
CMS-side input that is cached is the site-to-organization lookup, which is
invalidated when a site changes organization.

## Feature gate

The `features` seam lets a deployment that adds modules on top of the CMS say
which of them exist for a tenant, so Studio can leave out the UI of a module
that is not installed.

```ts
interface FeatureGate<TRuntime> {
  list(ctx: SeamContext<TRuntime>, tenant: TenantRef): Promise<readonly string[]>;
  isEnabled(ctx: SeamContext<TRuntime>, tenant: TenantRef, feature: string): Promise<boolean>;
}
```

A feature name is lower-case segments of letters, digits, `-` and `_`,
separated by `.` or `:`, at most 64 characters: `reports`, `reports.export`.
`isFeatureName()` from `@lumibase/contracts/platform` checks it.

### The invariant

No built-in behaviour may depend on the gate, now or later. Everything that
ships in this repository stays ungated; the gate describes additions only. The
single built-in reader is the discovery endpoint, which reports the list and
decides nothing.

`apps/cms/src/__tests__/feature-gate.architecture.test.ts` enforces this at
source level: in the CMS only `apps/cms/src/platform/` and
`apps/cms/src/routes/system-features.ts` may reference the gate, and in Studio
only `apps/studio/src/lib/feature-slots.tsx` and the outlets in
`apps/studio/src/components/app-shell.tsx` may reference the feature list. A
built-in feature that should be switchable per site belongs to
[release flags](../features/release-flags.md) or to permissions.

### Default

`defaultFeatureGate`: `list` returns `[]` and `isEnabled` returns `false`, from
shared, already-settled values.

### Discovery endpoint

`GET /api/v1/system/features` returns the list for the site of the request:

```json
{ "data": { "features": ["reports", "reports.export"] } }
```

It is mounted on the authenticated chain, so any signed-in member or API key of
the site may read it; the list grants nothing. The response carries
`Cache-Control: private, no-store`. Names that are not well formed are dropped,
duplicates are removed, the list is sorted and cut at 200 entries. With no gate
registered the answer is `{ "features": [] }` and nothing is looked up.

### Helpers for added modules

`listFeaturesFor(c)` and `featureEnabledFor(c, feature)` are exported from
`@lumibase/cms/platform` for the routes a deployment adds. Both resolve the
tenant of the request and never reject. `featureEnabledFor` answers `false` for
a malformed feature name without asking the gate.

A route that an added module ships must check `featureEnabledFor(c, …)`, or its
own authorization, itself. Hiding a Studio slot protects nothing: the slots are
UI only, and the server still decides.

### Failure handling

A gate that throws, or answers with something that is not a list or a boolean,
is logged with `seam: 'features'` and read as "not enabled": the list is empty
and `isEnabled` is `false`. The endpoint still answers `200`.

### Studio slots

Studio renders optional slots through `apps/studio/src/lib/feature-slots.tsx`.
A build that ships an added module registers its UI before the app renders:

```ts
import { registerFeatureSlot } from '@/lib/feature-slots';

registerFeatureSlot({ id: 'reports.nav', feature: 'reports', slot: 'nav.sidebar', component: ReportsNavItem });
```

| Slot | Where it appears |
|---|---|
| `nav.sidebar` | Desktop sidebar, below the module list |
| `nav.more` | Mobile "More" sheet, below the module grid |

A slot shows a contribution only while the site lists its feature, inside a
group labelled "Additional modules" (`locales/en/features.json`,
`locales/vi/features.json`). The stock build registers no slot, so Studio makes
no request to the discovery endpoint and every outlet renders nothing. The same
holds when a slot is registered but its feature is not listed, and when the
list cannot be loaded (a `403` while the site is suspended reads as an empty
list). The list is read through the API client, so it carries the bearer token
and the API base URL the desktop and mobile shells rely on.

The list is cached per site and per session (query key
`['system-features', site, sessionGeneration]`), so switching site without a
reload, or signing in as someone else in the same tab, never shows the previous
list. Once a slot is registered, each Studio load counts one request against
the `apiRequests` entitlement.

### Writing a gate

```ts
import type { FeatureGate } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myGate: FeatureGate<RuntimeContext> = {
  async list(ctx, tenant) {
    return installedModules(ctx.runtime, tenant.organizationId);
  },
  async isEnabled(ctx, tenant, feature) {
    return (await this.list(ctx, tenant)).includes(feature);
  },
};
```

Keep `list` and `isEnabled` consistent: a feature `isEnabled` accepts should
appear in `list`.

## Auth hooks

The `authHooks` seam lets a deployment refuse a sign-up or a sign-in, and add
claims to access tokens.

```ts
registerPlatformSeams({
  authHooks: {
    beforeSignUp: {
      onFailure: 'deny',
      async run(_ctx, { email }) {
        return email.endsWith('@example.com')
          ? { allowed: true }
          : { allowed: false, code: 'DOMAIN_NOT_ALLOWED', message: 'Use your company address.' };
      },
    },
    beforeTokenIssue: {
      onFailure: 'allow',
      timeoutMs: 1000,
      async run(_ctx, input) {
        const metadata = await input.loadMetadata();
        return { allowed: true, claims: { plan: metadata.public.plan } };
      },
    },
  },
});
```

| Hook | Runs | Can |
|---|---|---|
| `beforeSignUp` | Before a visitor's own account is created: password, member magic link, social sign-in | Refuse |
| `beforeSignIn` | Once every required factor is proved, before the session exists | Refuse |
| `beforeTokenIssue` | Before each access token: sign-in, refresh, and the step-up after enrolling a first factor | Refuse, or add claims |

`beforeSignUp` does not run for invites, SCIM, or accounts provisioned from a
trusted external issuer: an administrator already decided those. Tokens issued
by an external issuer, API keys and MCP OAuth tokens pass through no hook.

### Failure policy

`onFailure` is required; registration throws without it. A hook fails when it
throws, returns no decision, returns too many claims, or takes longer than
`timeoutMs` (3 seconds by default, 10 at most).

| `onFailure` | What the request does |
|---|---|
| `'deny'` | Answers 503 `AUTH_HOOK_UNAVAILABLE` |
| `'allow'` | Proceeds as if the hook were not registered |

A refusal answers 403 `SIGN_UP_DENIED` or `SIGN_IN_DENIED`, with the hook's own
`code` as `reason`. On password sign-up the hook runs before the account lookup,
so the answer does not reveal whether the address is taken. On refresh it runs
before the refresh token is rotated, so a refused or failed renewal leaves the
session usable for the next attempt. A refresh runs `beforeTokenIssue` only, not
`beforeSignIn`: to cut off an account that already has a session, refuse in
`beforeTokenIssue` too, or revoke its sessions.

### Custom claims

Claims must be plain JSON and at most 2,048 bytes serialized. The names in
`RESERVED_TOKEN_CLAIMS` — the registered JWT claims, every claim the CMS signs
itself, and every claim a guard reads as proof of a factor or an identity — are
dropped and logged; they can never be overwritten. `act` and `may_act` (RFC
8693 impersonation) are reserved too: a hook is not told which session it
renews, so an `act` added at sign-in would be lost on `/auth/refresh`. The realtime `channels` claim
is not reserved: a hook that sets it decides which channels a frontend user may
join.

A token is signed, not encrypted. Never copy private metadata into it.

### User metadata

Each user has two JSON objects per site, at most 8,192 bytes each:

| Object | Read by | Written by |
|---|---|---|
| `publicMetadata` | The user, with `GET /api/v1/me/metadata`; site admins; hooks | Site admins |
| `privateMetadata` | Site admins; hooks | Site admins |

Site admins use `GET` and `PATCH /api/v1/users/:id/metadata`. A `PATCH` replaces
each object it names and leaves the other alone.

### Auth events

The CMS publishes `user.created`, `user.verified`, `user.login`,
`user.login_failed`, `session.revoked`, `session.refresh_grace` and
`mfa.enrolled`, whether or not a hook is registered. They reach two places:

- **Flows.** A flow with `triggerType: 'event'` and
  `triggerOptions: { "authEvent": "user.created" }` runs on that event and on
  nothing else. See [Flows](../features/flows-automation.md).
- **The change feed**, for consumers that name them, as `auth:user.created`. See
  [Change Feed](../features/cdc-change-feed.md).

An event carries ids only: no email address, IP or token. `user.login_failed` is
published only for an account that is a member of the site, because accounts are
shared by the whole instance and a site must not learn about accounts elsewhere.
`session.refresh_grace` marks a refresh answered inside the refresh grace window
([User management §4d](../security/user-management.md)); besides the ids it
carries the rotation's age (`graceAgeMs`) and a keyed per-site hash of the
User-Agent (`userAgentHash`), never the User-Agent itself.

## Database resolver

The `database` seam lets a deployment keep some sites on a different PostgreSQL
database. Before the CMS issues the first statement for a site, it asks the
resolver which database serves that site.

```ts
interface DatabaseHandle<TConnection = unknown> {
  getConnection(): TConnection;       // application role: the request path
  getSystemConnection(): TConnection; // system role: queue consumers and cron sweeps
  hasSystemConnection(): boolean;
}

type DatabaseResolution<TConnection = unknown> = 'default' | DatabaseHandle<TConnection>;

interface DatabaseResolver<TRuntime = unknown, TConnection = unknown> {
  resolve(
    ctx: SeamContext<TRuntime>,
    tenant: TenantRef,
  ): DatabaseResolution<TConnection> | Promise<DatabaseResolution<TConnection>>;
}
```

`'default'` is the runtime's own database, obtained exactly as it is without a
resolver. A handle has the same three methods as the runtime's
`DatabaseProvider`, so the Hyperdrive provider (Workers) and the pool provider
(Docker) are both valid handles.

In this call `tenant.siteId` is always set and `tenant.organizationId` is always
`null`. Finding the organization is a query, and no query may run before the
database is chosen.

### Default

The built-in resolver returns `'default'` for every site and performs no I/O.
The CMS does not call it: every call site checks registration first, so with
nothing registered there is no lookup and the code that runs is the code that
ran before the seam existed.

### It fails closed

This is the one seam where a failing implementation fails the request. Running
a site's statements on a database that is not the site's is a cross-tenant
fault, which is worse than an outage. This holds on every path that acts on a
site's data: requests, queue jobs and cron sweeps. Only the control plane stays
on the default database whatever the resolver answers; see
[Control plane](#control-plane).

| What the implementation does | Request path | Queue job | Cron sweep |
|---|---|---|---|
| `resolve` throws or rejects | HTTP 503 `DATABASE_UNAVAILABLE` | The job rejects; the queue retries it, then dead-letters it | The site is skipped for this pass, with a logged error |
| `resolve` returns something that is neither `'default'` nor a handle | HTTP 503 `DATABASE_UNAVAILABLE` | The job rejects | The site is skipped |
| The handle throws when asked for a connection, or returns none | HTTP 503 `DATABASE_UNAVAILABLE` | The job rejects | The site is skipped |

None of these falls back to the default database, and none of them sends a
statement for that site to it. The response body is:

```json
{
  "errors": [
    {
      "code": "DATABASE_UNAVAILABLE",
      "message": "The database for this site is unavailable. Please retry."
    }
  ]
}
```

The log line starts with `[lumibase-cms] database resolver failed` and carries
the request id, the error name, and the error message with URL credentials
removed. The stack is not logged. This 503 is also left out of the operator
error capture table: that row would be a statement on the default database.

A failure is remembered for the rest of that request only. The next request
asks the resolver again.

### Where the CMS calls it

| Path | Routed | Notes |
|---|---|---|
| `withDb()` when `withTenant` set the site | Yes | The resolver runs before any connection is obtained |
| `scopedDbFor(c, siteId)` after `prepareSiteDatabase(c, siteId)`: delivery, preview delivery, pageview hit, commerce webhook, chat-agent webhooks, experiment beacon, email unsubscribe, video webhook and source pull, git webhook, deployment webhook | Yes | The site comes from the URL or a verified token |
| `systemDbForSite(c, siteId)` / `systemDbsForSites(c, siteIds)`: the audit row for a denied API key (under the key's own site), the session check of a signed-in token, upload claims, the account-wide security history | Yes | System role on the site's database. The history reads each database and merges the pages newest first |
| Revoking sessions after a password reset or change (`sessionDatabases`) | Yes | Every database the account can have a session on: the current site, its memberships and its organizations' sites. They are resolved before the password is written, so a failure is a 503 with nothing changed |
| Member e-mail links (unsubscribe, open, click) and the environment `noindex` check | Yes | The site comes from the signed token or the URL. An open or a click is dropped when the database is unavailable; an unsubscribe answers 503 so the provider retries |
| Content Environments (`/api/v1/environments`) | Refused | An environment is a new site plus a copy of the origin's content, written together on the default database. For a site on another database the API answers 409 `ENVIRONMENTS_UNAVAILABLE` |
| New-site provisioning (`finalizeSiteProvisioning`) | Yes | The site's extensions are written on the database chosen for the new site; if it cannot be resolved the step is skipped and logged |
| Public share links (`GET /api/v1/shares/:token`) | Yes | The site comes from the share token; see [Public share links](#public-share-links) |
| Cross-site backend templates: the source site's catalog read and the admin check on it (plan, install, agent tools) | Yes | `prepareSiteDatabase` runs for the source site before its first statement; a failure is HTTP 503, never the default database |
| Every queue consumer on both runtimes: `agent-runs`, `flow-runs`, `flow-events`, `content-indexing`, `revalidation-dispatch`, `encryption-envelope-migration`, and the Docker-only audit log, CDC dispatch, veto commit and deployment poll | Yes | Once per job, on the handle's system connection. The audit log keeps one batch per database |
| The scheduler queue job (a whole tick, no site) and the CDC backstop sweep | Yes | One pass per database, like the cron sweeps below |
| Every cron sweep, on both runtimes | Yes | One pass per database; see [Cron sweeps](#cron-sweeps) |
| `withSystemDb()`, `systemDbFor(c)`, `organizationScopedDbFor()` | No | Control plane; default database |
| Release manifest pull (`release-manifest-pull`) | No | One manifest per instance |
| Anonymous usage telemetry | No | A report on the deployment; counts the default database only |
| Health probe, ops diagnostics and error capture, startup role check | No | Default database |
| Durable Objects (`SiteRoom`, `PageviewCounter`) | Not applicable | They hold no database handle |

`apps/cms/src/__tests__/database-routing.wiring.test.ts` pins this inventory. A
new `scopedDbFor` caller, a new queue consumer or a new cron task fails that
test until it is placed on one of the lists.

### Public share links

A public share read starts with no site: the token is the only input. With a
resolver registered:

- **New tokens name their site.** `POST /api/v1/shares` issues
  `<base64url(siteId)>.<64 hex>`. The read decodes the site, resolves its
  database, and runs the token lookup and every later statement there. A
  resolver failure is HTTP 503 with no statement on any database. The whole
  token is hashed, so editing the prefix finds nothing. A row whose site is not
  the one the token names is "not found".
- **Plain tokens** (issued before the resolver was registered) are looked up on
  the default database, as before. If the resolver keeps the row's site on the
  default database, the read goes on there. If it routes the site elsewhere, the
  row is a stale copy left by the move, so the answer is 404 and nothing more
  runs. Issue a new link for such a share.

Without a resolver, tokens stay 64 hex characters and every read runs on the
default database, exactly as before.

### Cron sweeps

A sweep scans every site, so it cannot ask about one site. With a resolver
registered, each sweep runs once per database, through `forEachSiteDatabase`
(`apps/cms/src/platform/database.ts`) on Docker and through `perDatabase`
(`apps/cms/src/cloudflare-cron-parity.ts`) on Workers:

1. The sites are listed from the site registry (`lumibase_sites`) on the default
   database, and the resolver is asked about each one.
2. The sites are grouped by the handle the resolver answered with.
3. Each routed database gets one pass on its handle's system connection, limited
   to the sites routed there (`{ include }`).
4. The default database gets one pass limited to every site that is not routed
   elsewhere and did not fail (`{ exclude }`). Rows a routed site left behind on
   the default database are therefore never acted on there. Rows with no site
   stay in this pass.
5. A site whose resolution failed is in no pass. It is logged and picked up by
   a later pass once its database resolves.

Each sweep applies the limit to the queries that find work across sites
(`siteScopeWhere` in `apps/cms/src/platform/site-scope.ts`). Passes run one
after another; a failing pass does not stop the others. With no resolver
registered, `forEachSiteDatabase` makes exactly one call on the default
database with no limit, so the statements are the ones that ran before the seam
existed.

The pageview flush drains a site's hot counters only in the pass that owns the
site, so the counters of a site on another database stay in place for that pass.

### Control plane

These tables stay on the default database for every site:
`lumibase_users`, `lumibase_login_attempts`, `lumibase_login_baselines`,
`lumibase_user_totp_credentials`, `lumibase_organizations`,
`lumibase_organization_members`, `lumibase_sites`, `lumibase_user_sites`,
`lumibase_roles`, `lumibase_policies`, `lumibase_role_policies`,
`lumibase_api_keys` and `lumibase_site_domains`. The CMS reads them to decide
which site a caller may act on, before or without choosing a site's database.
`lumibase_site_domains` is the hostname → site registry: the domains routes
write it on the default database, so the tenant middleware and the hosted auth
pages find every site's domains with one lookup, and a hostname is unique
across all databases. The list is
`CONTROL_PLANE_TABLES` in `apps/cms/src/platform/routing-coverage.ts`.

A routed database needs copies of the control-plane rows its own foreign keys
reference, such as the site's `lumibase_sites` row. Keeping those copies in
step is the deployment's job. That includes a password: an account signs in, and
changes its password, against the `lumibase_users` row of the database that
serves the site it is on.

#### Moving site domains to the default database

A deployment that routed sites before `lumibase_site_domains` became control
plane holds those sites' domains in their own databases, where the hostname
lookup does not read them. Copy them once with
`packages/database/scripts/copy-site-domains-to-default.ts`:

```bash
DATABASE_SYSTEM_URL=postgres://…default… \
SITE_DATABASE_URLS=postgres://…site-db-1…,postgres://…site-db-2… \
pnpm -F @lumibase/database copy:site-domains            # dry run: prints the plan
# … then the same command with --apply to write
```

- Without `--apply` nothing is written. `--site <id>` (repeatable) limits what
  is reported and written; every site's rows are still read, so a hostname
  another site claims is still reported.
- A row is inserted with its id and every column. A hostname the default
  database already has is never overwritten: for the same site it is
  `present`; for another site it is a `CONFLICT`. A hostname two sites claim is
  not copied (`CONFLICT` on each). A row whose site is not in the default
  `lumibase_sites` is `MISSING`; copy the site row first. A second primary for a
  site is inserted as non-primary.
- The plan is made and applied in one transaction that locks
  `lumibase_site_domains` on the default database. Source rows are not deleted.
  Running it again is safe: copied rows read as `present`.
- It exits `0` when nothing is left to resolve and `1` while a conflict or
  missing site remains (`2` on bad usage when run with `tsx` directly). URLs are
  read from the environment and printed only as `host/database`.

The host cache needs nothing: a miss reads the default database.

When a resolver is registered, Docker logs one notice at startup and Workers
log it once per isolate, on the first cron run. It starts with
`[lumibase-cms] database resolver registered (#1110)` and names the
control-plane tables and the cron work that stays on the default database.

### Row-level security

With `LUMIBASE_DB_RLS=enforce`, a request db built on a handle is wrapped by the
same site-scoped client as the default one. Each statement runs in its own
transaction with `app.site_id` set, on the chosen connection. The handle must
report `hasSystemConnection()` as `true`; otherwise the request is refused with
HTTP 503 `RLS_MISCONFIGURED`, as it is for the default database.

Queue jobs and cron passes run on the handle's system connection, unscoped,
like the default background db. Under `enforce`, a handle without a system
connection fails the job, and the cron pass skips that database's sites.

### Connection lifetime

The CMS keeps a resolution for one request or one job. It never opens, pools or
closes a handle's connections.

- **Workers.** A client must not be used by an invocation other than the one
  that created it. Build the handle per invocation. `ctx.runtime` is a new object
  for every request, queue batch and cron run, so a `WeakMap` keyed on it gives
  one handle per invocation.
- **Node.js and Docker.** Return a long-lived pool created at startup, and close
  it in your own shutdown path.

For queue jobs the CMS keeps one drizzle wrapper per handle object, in a
`WeakMap`. The wrapper lives exactly as long as your handle does.

### Writing a database resolver

```ts
import type { DatabaseHandle, DatabaseResolver } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export function createResolver(
  handles: ReadonlyMap<string, DatabaseHandle>,
  placementOf: (siteId: string) => Promise<string | null>,
): DatabaseResolver<RuntimeContext> {
  return {
    async resolve(_ctx, tenant) {
      const name = await placementOf(tenant.siteId!);
      if (name === null) return 'default';
      const handle = handles.get(name);
      if (!handle) throw new Error(`no database named "${name}"`);
      return handle;
    },
  };
}
```

Guidelines:

- `resolve` runs once per site per request, once per queue job, and once per
  site for every cron pass (every minute on both runtimes). Keep it to a cache
  read.
- Throw when you cannot tell. Never return `'default'` because a lookup failed:
  that sends a site's statements to the wrong database.
- Do not put a connection string in an error message. The CMS removes URL
  credentials before logging, but only from URLs it recognises.

## Identity service

The seams above point outward: the CMS calls code a deployment registered. The
identity service points inward: code that wraps the CMS calls it to manage a
site's identity pool and that pool's end users, instead of importing CMS
internals that change between releases. Nothing is registered, so a stock build
is unaffected.

```ts
import { identityErrorBody, identityService } from '@lumibase/cms/identity';

app.post('/members', async (c) => {
  // Your own authorization first: the service trusts its caller.
  const result = await identityService(c).users.provision({ email: 'ada@example.com' });
  return result.ok ? c.json({ data: result.data }, 201) : c.json(identityErrorBody(result.error), result.error.status);
});
```

`identityService(c)` takes the context of a request that went through the CMS
middleware chain, so the site, its database and the runtime adapters are already
resolved. It throws when the request has no site.

### Scope

Every call is confined to the site of `c`:

- a pool is reachable only when it is the site's end-user pool
  (`sites.end_user_pool_id`);
- an account is reachable only when it is in that pool **and** a member of the
  site.

Anything else answers exactly like something that does not exist: `null` from a
read, `NOT_FOUND` from a write. Accounts of the default pool are never reachable,
not even members of the site: they are shared by the whole instance (staff, and
end users of sites without a pool).

### Operations

| Call | Does | Writes |
|---|---|---|
| `pools.list()` | The site's pool (at most one today) | — |
| `pools.get(poolId)` | The pool, or `null` | — |
| `pools.create({ name, policy? })` | Creates a pool and assigns it to the site | Audit `identity_pool_created`, `site_identity_pool_changed` |
| `pools.update(poolId, { name?, policy? })` | Renames the pool or changes its policy | Audit `identity_pool_updated` |
| `pools.detach(poolId)` | Stops using the pool on the site; the pool row stays | Audit `site_identity_pool_changed` |
| `users.provision(input)` | Creates an `active` account in the site's pool, with or without a password, a role and metadata | Audit `user_registered`; event `user.created` |
| `users.get(userId)` | The account, or `null` | — |
| `users.findByEmail(email)` | Lookup in the site's pool under the instance email identity mode | — |
| `users.disable(userId, { source? })` | `active` → `suspended`, records who suspended it (`source`, default `admin`), and ends every session | Audit `user_status_changed` (`source`); event `session.revoked` (`access_lost`) |
| `users.enable(userId, { source })` | `suspended` → `active`, lifting the suspension `source` made | Audit `user_status_changed` (`source`) |
| `users.changeRole(userId, roleId)` | Moves the account's membership of the site to another role without Studio access, and ends its access tokens | Audit `user_role_changed` (`previous`, `current`) |
| `users.revokeSessions(userId)` | Ends every session | Audit `sessions_revoked`; event `session.revoked` (`sign_out`) |
| `users.delete(userId)` | The self-service account deletion, on the owner's behalf | Audit `account_deleted`; event `session.revoked` (`access_lost`) |
| `users.hardDelete(userId)` | Removes the account row, after the same cleanup as `delete` | Audit `account_deleted` (`hard: true`); event `session.revoked` (`access_lost`) unless already deleted |
| `users.setInitialPassword(userId, { password, origin: 'migration' })` | Gives an account that never had a password its first one (hash migration) | Audit `user.password_set` (`origin`) |

Every operation reuses what core already does; the service adds no auth
behaviour and no user store:

- `pools.create` applies the checks of `PUT /api/v1/admin/identity-pools/sites/:siteId`:
  refused with `SITE_HAS_END_USERS` while the site has end users in the default
  pool, and it asks the entitlement resolver for `identity.enabled` first
  (`LIMIT_EXCEEDED` when refused). It is also refused with `SITE_HAS_POOL` when
  the site already has a pool: replacing a pool is not part of the service.
- `pools.detach` is refused with `POOL_IN_USE` while the site has members in the
  pool. To lock out a pool's end users, disable them.
- `users.provision` checks the password against the instance policy tightened by
  the pool's, and refuses a role with Studio access or with the admin bypass
  (`admin_access`), on the role or on a policy attached to it
  (`ROLE_NOT_ALLOWED`). Without
  `roleId` the account gets the site's Subscriber role. It does not run the
  `beforeSignUp` hook, like invites and SCIM. A passwordless account signs in
  with the frontend methods the site enables (email code, magic link, social).
- Ending sessions bumps the account's token generation, so an outstanding
  access token is refused on its next request rather than at expiry (the auth
  middleware reads the account on every request), and revokes refresh tokens on
  every database that can hold one, as a password change does. `users.disable`
  resolves those databases before it writes anything, so a database that cannot
  be reached fails the call with nothing changed.
- A pool can be assigned to several sites, so an account can be a member of
  several of them. `users.disable`, `users.enable`, `users.revokeSessions`,
  `users.delete` and `users.hardDelete` of such an account, and `pools.update`
  of a pool another site also uses, are refused with `SHARED_WITH_OTHER_SITES`
  and nothing changes: they would change the other sites too. The other sites
  are not named.
- `users.provision` writes the account, its membership of the site and its
  metadata in one transaction: an account in a pool signs in only on a site it is a member of,
  so the site of the service is the account's home site.
- `users.hardDelete` runs the cleanup of `users.delete` (credentials, API keys
  the account created) and removes the row, in one transaction; memberships,
  metadata and the remaining credentials go with the row. It accepts an account
  that is already deleted. While another row still references the account
  (content it authored, a file it uploaded) it is refused with
  `ACCOUNT_REFERENCED` and nothing changes; use `users.delete` then.
- `users.provision` is idempotent on `externalId` (unique per pool): a call with
  the `externalId` and email of an account of the site returns that account as
  it is, and applies nothing else in the input; two calls that race create one
  account. The same `externalId` with another email, or on an account the site
  cannot reach, is refused with `EXTERNAL_ID_TAKEN`.
- `users.setInitialPassword` is a compare-and-set: one `UPDATE` that writes only
  while the account's `password_hash` and `password_changed_at` are both null,
  so it never overwrites a password, not even one that was set and later
  removed (`PASSWORD_ALREADY_SET`, 409). Of two concurrent calls, exactly one
  sets the password. It accepts `active` and `invited` accounts; a suspended,
  deleted or locked-out one is `INVALID_STATE`. The password is 1–1024 bytes;
  the pool's strength rules are not applied to a migrated password, but the
  breach check is (`PASSWORD_POLICY`, `details.reason: 'breached'`). The hash
  uses the instance's target policy. It sets `password_changed_at`, so reset
  links issued earlier stop working, and does not bump the token generation or
  end any session. The audit entry carries `origin`, never the password; no
  auth event is emitted. There is no HTTP route for it.
- Sign-in to an account without a password hash verifies the typed password
  against the dummy hash, as for an unknown email, so it takes as long as a
  wrong password.
- `users.enable` does not turn an `invited` account into an `active` one: that
  would skip email verification (`INVALID_STATE`). `deleted` is terminal
  (`ACCOUNT_DELETED`).
- A suspension records its source in `users.suspended_by` (`SUSPENSION_SOURCES`:
  `admin`, `directory_sync`, `anomaly`), and only that source lifts it:
  `users.enable` with another source is refused with
  `SUSPENSION_SOURCE_MISMATCH` (409, `details.suspendedBy`) and nothing
  changes, so a directory sync re-activating a user cannot lift an
  administrator's ban, and an administrator cannot lift a sync's. The write
  re-checks the source it read. `users.disable` of an account that is already
  suspended keeps the first source. The admin route `PATCH /api/v1/users/:id`
  records `admin` and lifts only an `admin` suspension (same code); its status
  write compare-and-sets the status and source it read, like the service. A
  suspended account without a recorded source (from before migration 0081, or
  the previous app version during a rollout) reads as `admin`. SCIM
  deactivation (`active: false`, `DELETE`) suspends as `directory_sync`, and
  `active: true` lifts only a `directory_sync` suspension: any other is left in
  place, the resource is answered with `active: false`, and the refusal is
  audited (`scim.user.reactivation_refused`). A
  trigger keeps `suspended_by` NULL on every account that is not suspended, so
  a writer that lifts a suspension without naming the column leaves no stale
  source behind. The `updateUser` AI skill follows the admin route's rules.
- `users.changeRole` takes a role of the site without Studio access or admin
  bypass, as `users.provision` does (`ROLE_NOT_ALLOWED` otherwise). Only this site's
  membership changes. It bumps the token generation, so an access token that
  names the old role is refused on its next request; refresh tokens stay, and
  `/auth/refresh` resolves the role again when it renews. The role the account
  already has changes nothing. A deleted account is `ACCOUNT_DELETED`.
- Audit entries carry `via: 'identity-service'`. The actor is the signed-in
  principal of the request, or `identityService(c, { actorEmail })`.

### Results and errors

Reads return the value or `null`. Writes return `{ ok: true, data }` or
`{ ok: false, error }`, where `error` has a `code`, a `message`, the HTTP
`status` a route should answer with, and optional `details` (`members` for the
pool conflicts, `dimension` and `limit` for `LIMIT_EXCEEDED`, `rules` for
`PASSWORD_POLICY`). `identityErrorBody(error)` turns it into the CMS error body,
`{ errors: [...] }`. The codes are listed in `IDENTITY_ERROR_CODES`.

An account is returned without its password hash or any credential:
`id`, `poolId`, `externalId`, `email`, `firstName`, `lastName`, `status`,
`suspendedBy`, `emailVerified`, `emailVerifiedAt`, `hasPassword`, `roleId`,
`createdAt`, `updatedAt`.

`emailVerified` is true once the account proved it receives mail at `email`
(`users.email_verified_at`, the last proof): the verification link, an
accepted invite, a completed password reset, an emailed sign-in code or link,
an emailed second-factor code, a Member Portal sign-in link, or a social login
whose provider asserts the account's own address. It is what an OIDC provider built on the service can
emit as `email_verified`. A provisioned account, and every account from before
migration 0081, reads `false` until it proves the address; a database trigger
clears the proof whenever the address changes. Sign-in to an account that
registered and has not opened its verification link is refused with
`ACCOUNT_NOT_VERIFIED` (403, only after the right password), not the
`ACCOUNT_DISABLED` of a suspended account.

### Versioning

`IDENTITY_SERVICE_VERSION` (also `service.version`) names the version of this
surface; it is `3` (`2` added `users.setInitialPassword`, `externalId` and the
codes `PASSWORD_ALREADY_SET` and `EXTERNAL_ID_TAKEN`; `3` added the suspension
source on `users.disable` and `users.enable` — `enable` now requires it —,
`users.changeRole`, `suspendedBy`, `emailVerified` and `emailVerifiedAt` on the
account, `SUSPENSION_SOURCES` and the code `SUSPENSION_SOURCE_MISMATCH`). A change to a name or a signature bumps it; adding an
optional input field does not. `apps/cms/src/__tests__/platform-seams.wiring.test.ts`
pins the exported names, the operations and the version, so such a change cannot
land without the bump. A host built against one version should check it at boot.

### Trusted client-IP forwarding

A login page or identity gateway in front of the end-user auth API calls the
CMS from its own address, so every per-IP brake (login `IP_BLOCKED`, register,
forgot-password, email OTP, magic link, MFA, passkeys) would key on that one
address, and one abusive visitor could block every end user. A caller the CMS
can authenticate may name the end user's address instead. Every brake reads the
client IP through `extractClientIp`, which then returns the forwarded address;
so does `c.get('ip')` and the audit trail.

In process, register the address on the `Request` you pass to the CMS app:

```ts
import app from '@lumibase/cms/app';
import { forwardClientIp } from '@lumibase/cms/identity';

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    app.fetch(forwardClientIp(request, endUserIp(request)), env, ctx),
};
```

The registration is kept in a `WeakMap` keyed by that `Request` object, which
nothing outside the process can reach. Pass the same object to `app.fetch`: a
copy carries no registration. `forwardClientIp` throws when the value is not an
IP address.

From another process, set `LUMIBASE_CLIENT_IP_FORWARDING_SECRET` on the CMS (at
least 32 characters; unset, forwarding is off) and send two headers on each
request:

| Header | Value |
|---|---|
| `X-LumiBase-Client-IP` | The end user's IP address |
| `X-LumiBase-Client-IP-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "v1\n<t>\n<METHOD>\n<path?query>\n<ip>">` |

`signForwardedClientIp({ secret, ip, method, url })` from
`@lumibase/cms/identity` builds both. The IP in the signed string is canonical
(dotted IPv4, RFC 5952 IPv6), and the path and query are the ones the CMS
receives. A signature is accepted for 60 seconds either side of the CMS clock
(`FORWARDED_IP_MAX_SKEW_SECONDS`) and only for the method and path it was made
for.

From any other caller the headers change nothing: no secret configured, a
missing, wrong, expired or malformed signature, or a value that is not an IP
address, and the address is resolved as before (socket peer,
`LUMIBASE_TRUSTED_PROXIES`, `CF-Connecting-IP` on Workers). The request is not
refused; the first ignored signature is logged once per process. Both ways run
on Workers and Node (Web Crypto only). Code:
`apps/cms/src/modules/login-guard/forwarded-ip.ts`, mounted in
`apps/cms/src/index.ts` before CORS and the audit context, so before anything
reads the client IP.

### Acting as a user (impersonation)

Core mints no impersonation token. A host that lets support staff act as an end
user mints one itself, through a trusted external issuer, with
an RFC 8693 `act` claim naming the real actor. Such a token works like the
account's own, except that the self-service routes that change what only the
owner may change answer `403 IMPERSONATION_FORBIDDEN`, with the refused
`action`, before their handler runs:

| `action` | Routes (under `/api/v1`) |
|---|---|
| `password` | `POST /me/change-password` |
| `mfa` | `POST /me/tfa/setup`, `/me/tfa/confirm`, `/me/tfa/recovery-codes`; `DELETE /me/tfa`; `POST /me/passkeys/registration-options`, `/me/passkeys`, `/me/passkeys/recovery-codes`; `PATCH`/`DELETE /me/passkeys/:id` |
| `linked_identities` | `POST /me/identities/complete`, `/me/identities/:provider/link`, `/me/identities/passkey-options`; `DELETE /me/identities/:id` |
| `sessions` | `DELETE /me/sessions`, `/me/sessions/:id` |
| `consents` | `PUT /me/consents/:type`, `PUT /me/restriction` |
| `account_deletion` | `POST /me/delete`, `/me/delete/passkey-options`; `DELETE /portal/me` (leave the Member Portal) |
| `data_export` | `GET /me/data-export`, `GET /me/security-history/export` |
| `api_keys` | `POST /api-keys`, `POST /api-keys/:id/rotate` (a new key secret outlives the impersonation) |

Any `act` value other than `null` counts. Reads, preferences and sign-out stay
available. Core has no self-service email change today; a route added for it
belongs in the list. Code: `apps/cms/src/middleware/impersonation-guard.ts`,
mounted in `apps/cms/src/index.ts` after the auth chain and before the `/me`
routers. The mock `POST /api/v1/users/:id/impersonate`, which returned a token
nothing accepted, is removed, and with it the SDK's `users.impersonate`.

### Access-token lifetime

An access token never outlives its session: every route that signs one (sign-in
by any method, `/auth/refresh`, the step-up after enrolling a first factor)
caps its lifetime at the expiry of the refresh token it is minted with, so a
token whose session has ended is not valid for the rest of its configured
lifetime. The configured TTL (`STUDIO_SESSION_TTL`, `FRONTEND_SESSION_TTL`, a
pool's `accessTtlSeconds`) applies whenever the session outlasts it. Code:
`capTtlAtSessionExpiry` in `apps/cms/src/services/auth/token-audience.ts`.

## Multi-tenancy

- **Isolated per tenant:** the site-to-organization cache entry (keyed by site
  id), the memoised tenant, snapshot and tenant state (kept on the per-request
  context), the usage scope (one per request or job, attributed per site), the
  database resolution (kept for one request, one job or one cron pass, keyed by
  site id). The tenant state guard is asked about one site at a time; background
  work asks about the site named in the job or the row.
- **Shared across the deployment:** the registry. One registration applies to
  every site in the process or isolate. The same emitter object receives every
  site's events; each event carries its own tenant.

How this is verified: `apps/cms/src/services/domains/__tests__/site-organization-cache.test.ts`
and `apps/cms/src/middleware/__tests__/entitlement.test.ts` run two sites side by
side and assert that neither sees the other's owner or decision.
`apps/cms/src/routes/__tests__/site-organization-cache.db.integration.test.ts`
checks invalidation against PostgreSQL. `apps/cms/src/platform/__tests__/usage.test.ts`
covers attribution of request and service events to their site.
`apps/cms/src/platform/__tests__/tenant-state.test.ts` runs the mode, method and
surface matrix and asserts that a site in one mode leaves another site untouched.
`apps/cms/src/platform/__tests__/features.test.ts` asserts that the discovery
endpoint lists one site's features and never another's.

For the database resolver, `apps/cms/src/middleware/__tests__/db-routing.test.ts`
routes two sites to two databases and asserts that no statement for one site
reaches the other site's database, and that a failing resolver sends nothing to
the default database. `apps/cms/src/platform/__tests__/database-background.test.ts`
asserts the same for each routed queue consumer, and
`apps/cms/src/__tests__/database-routing.app.test.ts` repeats the failure case
through the full middleware stack. These tests use instrumented stand-ins that
record where each statement was sent. They do not run against PostgreSQL.

For the identity service, `apps/cms/src/platform/__tests__/identity-service.test.ts`
runs its scoping queries against a stand-in that evaluates every `WHERE` clause,
and asserts that a pool or an account of site A cannot be read or changed with
site B's service, that an account in a pool shared with another site is not
reachable without a membership, and that default-pool accounts are never
reachable. `apps/cms/src/platform/__tests__/identity-service.db.integration.test.ts`
repeats the site-scope check and the pool, provisioning and deletion statements
against PostgreSQL, and `apps/cms/src/routes/__tests__/identity-service-auth.test.ts`
drives sign-in and refresh through the auth routes after each lifecycle call.
