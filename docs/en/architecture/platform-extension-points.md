---
version: 6
lastUpdated: 2026-12-03T22:14:53.223Z
sourceLang: en
contentHash: 39351db5f77a0020
codeVerified: 2026-12-03T22:14:53.223Z
codeVerifiedHash: 39351db5f77a0020
codeVerifiedClaims: 74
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

This page covers the registry, the composable entry points, the cached
site-to-organization lookup, the entitlement resolver, the usage emitter, the
external-action tool source, the tenant state guard, and the feature gate.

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
| `@lumibase/cms/cloudflare` | The Workers handler (`fetch`, `scheduled`, `queue`) and the `SiteRoom` and `PageviewCounter` Durable Object classes |
| `@lumibase/cms/node` | `startNodeServer()` — importing it starts nothing |
| `@lumibase/cms/platform` | The registry and the request helpers |

### Cloudflare Workers

Point `main` in your `wrangler.toml` at a file like this. Keep the `[alias]`
block from `apps/cms/wrangler.toml`; it keeps the Docker adapters out of the
Worker bundle.

```ts
import handler, { PageviewCounter, SiteRoom } from '@lumibase/cms/cloudflare';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

export default handler;
export { PageviewCounter, SiteRoom };
```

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

With no resolver registered the middleware passes straight through: no tenant
lookup, no cache read. With one registered, it calls `authorize` once per
request.

Handlers and services read the snapshot with `entitlementsFor(c)`. It is
resolved once per request and kept on the context. To ask about a specific
action, call `authorizeEntitlement(c, { dimension, amount, surface })`.

No built-in route consults the snapshot yet. The helpers exist so later work can
do so without changing the contract.

### Refusal format

When `authorize` returns `allowed: false`, the middleware answers HTTP 429:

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
| `/api/v1/me/data-export` | served | served | served |
| `/api/v1/me/*`, any method | served | served | `403 TENANT_SUSPENDED` |
| `POST /api/v1/realtime/ticket`, `POST /api/v1/realtime/audience-ticket` | served | served | `403 TENANT_SUSPENDED` |
| Signed byte upload, `PUT /api/v1/files/upload/:key` | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Organization plane, `/api/v1/orgs/:orgId/*` and organization MCP, `GET` / `HEAD` / `OPTIONS` | served | served | `403 TENANT_SUSPENDED` |
| Organization plane, any other method | served | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Public `read` surfaces: delivery `/api/v1/deliver/*`, share links `/api/v1/shares/:token`, video source `/api/v1/video/source/:token`, pageview and experiment beacons | served | served | `404 TENANT_NOT_FOUND` |
| Public `maintain` surfaces: deployment status webhooks `/api/v1/deployments/webhook/*`, video webhook `/api/v1/video/webhook/:provider` | served | served | `404 TENANT_NOT_FOUND` |
| Public `write` surfaces: chat agent `/api/v1/chat-agent/slack/*` and `/api/v1/chat-agent/webhook/*`, git webhook `/api/v1/integrations/git/webhook/*`, commerce webhooks `/api/v1/commerce-webhooks/*` | served | `403 TENANT_READ_ONLY` | `404 TENANT_NOT_FOUND` |
| Background work that writes | runs | skipped | skipped |
| Background work that maintains derived state | runs | runs | skipped |
| Realtime sockets already open | open | open | open |

Not gated, in every mode: email unsubscribe (`/api/v1/email/unsubscribe`, which
must keep working for recipients), the git OAuth callback (it carries no site in
its path and only completes a connection the authenticated API started), SCIM
(`/scim/v2`), setup, recovery (`/api/v1/admin/security` before sign-in),
health, metrics, `/api/v1/system`, `/api/v1/ops`, `/api/v1/utils` and
`/.well-known/oauth-protected-resource`. These serve the instance or an identity
provider rather than one site's content.
`apps/cms/src/__tests__/platform-seams.wiring.test.ts` pins this list: a new
public mount fails the test until it is gated or listed here.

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

### Background work

`serve.ts` builds one gate per process; the Worker builds one per queue batch
(`openWorkerQueueResources`) and one per `scheduled` invocation, wrapped in
`memoisedSiteWorkGate()` so each site is asked about once per kind in that batch
or invocation. The per-process gate is not memoised, so it sees a mode change.
With no guard registered `siteWorkGate()` returns a shared constant that allows
everything without a lookup. Work is one of two kinds:

| Kind | Meaning | Consumers and sweeps |
|---|---|---|
| `write` | Creates or changes the site's content, or acts on its behalf | `agent-runs`, `flow-runs`, `flow-events`, `agent-veto-commits`; content scheduler (publish, unpublish, releases, schedule flows), goal dispatch, retention, revision retention, import resume, locale generation resume, weekly content digest |
| `maintain` | Brings derived state in line with content that already exists | `content-indexing`, `revalidation-dispatch`, `cdc-dispatch`, `encryption-envelope-migration`; deployment poll, backend template effects |

A queued job that does not run is dropped: the consumer returns normally, so the
queue acknowledges it and does not retry, and one line is logged without the job
body. A sweep simply leaves the rows of a closed site in place, so they are
picked up on the first pass after the site is open again. Sweeps that read a
bounded batch — the content scheduler, goal dispatch, locale generation and the
veto commit sweep — use `batchForOpenSites()`, which re-reads without the closed
sites so their rows cannot hold the batch, and asks about each site once per
pass.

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
sweeps, upload expiry, the orphan sweep, the malware scan sweep and the video
sweep. They only record, expire or quarantine what already exists.

### Failure handling

A guard that throws, or answers with something that is not a state, is logged
with `seam: 'tenantState'` and treated as `active`. Restricting a tenant is the
guard's decision, never a side effect of its failure.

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

## Multi-tenancy

- **Isolated per tenant:** the site-to-organization cache entry (keyed by site
  id), the memoised tenant, snapshot and tenant state (kept on the per-request
  context), the usage scope (one per request or job, attributed per site). The
  guard is asked about one site at a time; background work asks about the site
  named in the job or the row.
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
