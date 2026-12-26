---
version: 35
lastUpdated: 2026-12-26T21:47:45.910Z
sourceLang: en
codeVerified: 2026-12-26T21:47:45.910Z
codeVerifiedHash: 4fe105f4ba8d8a10
codeVerifiedClaims: 60
contentHash: 4fe105f4ba8d8a10
---

# Model Context Protocol (MCP) — LumiBase

> The central docs source for LumiBase's MCP capability. This document describes the **actual current state** in the codebase (verified against `apps/cms/src/routes/mcp.ts`, `apps/cms/src/services/mcp-service.ts`, `packages/mcp-server/`) and is the place to come back to when analysing how MCP should apply to future features.

## TL;DR

LumiBase exposes **two MCP surfaces**. Governed site tools use the same site harness as the Agent API (the "MCP parity" invariant, Property 14). Organization tools use the organization harness and its human approval boundary:

| Surface | Transport | Location | Used for |
|---|---|---|---|
| **HTTP endpoint** | Streamable HTTP (JSON-RPC 2.0 over POST, plus an SSE event stream on GET) | `POST /api/v1/mcp`, `GET /api/v1/mcp` (`apps/cms/src/routes/mcp.ts`) | Remote MCP clients; dynamic tools from the tool registry; subject to every harness guard |
| **Standalone server** | Stdio (stdin/stdout) | `packages/mcp-server/` (`bin: lumibase-mcp`) | Local editor integration (Claude Code, Cursor, Windsurf); a fixed set of CRUD tools |

## 1. The HTTP MCP endpoint — `POST /api/v1/mcp`

Source: [`apps/cms/src/routes/mcp.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/mcp.ts), [`apps/cms/src/services/mcp-service.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/mcp-service.ts).

- **Transport:** Streamable HTTP — JSON-RPC 2.0, one request/one response on `POST`. `GET` opens the server-initiated event stream described next; a client that does not open it loses nothing but the notifications.
- **Event stream (#347, legacy revisions — 2026-07-28 clients use `subscriptions/listen` below):** `GET /api/v1/mcp` (and `GET /api/v1/mcp/sites/<siteId>`) with `Accept: text/event-stream` opens the server-initiated SSE half of Streamable HTTP, behind the same auth chain and the same `contentOs.mcp` flag as `POST`. It carries four notifications:
  - `notifications/tools/list_changed` when the site's tool registry changes — an `agentTools` override enabled, disabled or edited, an extension tool added or removed. `initialize` therefore reports `tools: { listChanged: true }` on the site plane.
  - `notifications/prompts/list_changed` (#345) when the prompt list **this caller** is offered changes — a Site Skill activated, archived, shared or unshared with `audience`, its listed name, description or `arguments` edited, an extension prompt added or removed, or the caller gaining or losing a capability a prompt requires. It follows exactly the rule `prompts/list` applies (`mcpPromptCatalog` in `apps/cms/src/services/mcp-prompts.ts`, OAuth scope narrowing included), so a prompt the caller may not see never moves it. Editing only a prompt's body is not a list change: `prompts/get` reads it fresh. `initialize` therefore reports `prompts: { listChanged: true }` on the site plane.
  - `notifications/resources/list_changed` (#1363) when the resource list **this caller** is offered changes — a collection added, removed or renamed (its `lumibase://…/collections/<name>/schema` entry), an extension resource added or removed, or the caller gaining or losing `schema:read`, `items:read` or the capability an extension resource requires. The list is built by the same function as `resources/list` (`lumibaseResourceList` in `apps/cms/src/services/mcp-resources.ts`) from the site's collections, read directly rather than through the harness so a poll writes no audit row; a caller the harness would deny for another reason (the `listCollections` tool switched off, the kill switch) can at worst re-list for nothing — the notification carries no name. A change to a resource's body is not a list change. `initialize` therefore reports `resources: { listChanged: true }` on the site plane.
  - `notifications/progress` for a run that outlives its `tools/call`. Send `_meta.progressToken` with the call; when the result is `pending_approval` (or the run is otherwise still in flight), every later status transition of that run — approved and running, `succeeded`, `failed`, `cancelled` — arrives with that token, `message` set to the status and `_meta["lumibase/run"] = { runId, status, finishedAt? }`. `progress` is the milliseconds from the run's start to the transition, so it always increases; a terminal status also carries `total` equal to `progress`. Only the principal that made the call receives it. The token and that principal's key are stored on the run (`metrics.mcp` of `agentRuns`).

  **The Workers story — a per-request stream over database state, not the realtime hub.** Each open stream re-reads the registry fingerprint and the caller's changed runs every 5 seconds and emits what moved (`apps/cms/src/services/mcp-stream.ts`). It was chosen over the `SiteRoom` Durable Object because a push from the hub needs a second SSE implementation per runtime, multi-node fan-out on Docker (the in-process hub does not have it, so a stream on one node would miss a change made through another) and an MCP-specific event log to replay from. Reading state runs the same on Workers and on any number of Docker nodes, sees a change made by any path, and adds no table.

  **Resumption.** Every event has an `id`, and a stream with nothing to report yet opens with a `cursor` event that has an `id` and empty `data` (a client that drops before its first notification can still resume); quiet periods after that send only a keep-alive comment. The id is the cursor the stream reached (registry fingerprint + prompt-list fingerprint + resource-list fingerprint + run high-water mark, `3-…`; an id issued before prompts or resources were watched (`1-…`, `2-…`) still resumes, and takes the current prompt or resource list as its baseline). A reconnect with `Last-Event-ID` continues from it: a registry change or run transition that happened while disconnected is reported on reconnect. Intermediate states are not replayed — two registry changes report once, a run reports its current status — which loses nothing, since both notifications mean "re-read". An id that is missing, malformed, in the future or more than 24 hours old starts a fresh stream. The id is untrusted input: it only selects which of the caller's own notifications are re-sent.

  **Limits.** Latency is the 5-second poll interval. A stream closes itself after 5 minutes and the client reconnects with `Last-Event-ID` (`retry:` tells it when); that is also the longest a stream outlives a revoked token. Each open stream costs four small reads per interval. At most 100 run transitions are sent per poll. Content changes are not pushed (use `cdc_events_read`), a resource's body does not announce its changes (only the list does), and no request is ever sent to the client. Without `Accept: text/event-stream` the answer is `406 NOT_ACCEPTABLE`; an organization key gets `405 METHOD_NOT_ALLOWED` (the organization plane has no stream and keeps `listChanged: false`). The stdio server does not consume the stream.
- **Protocol versions — dual-era:** the endpoint speaks the current revision **`2026-07-28`** and the legacy revisions `2025-06-18` (default of `initialize`) and `2025-03-26`, on the same URL (`apps/cms/src/services/mcp-protocol.ts`).
  - **Modern (`2026-07-28`):** no `initialize` and no session. Every request carries `_meta["io.modelcontextprotocol/protocolVersion"]` and the headers `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `resources/read` and `prompts/get`, `Mcp-Name` (the tool or prompt name or the resource URI; `=?base64?…?=` accepted). A header that is missing or does not equal the body is `400` with JSON-RPC `-32020` (`HeaderMismatch`), checked before anything reads the request; a `MCP-Protocol-Version: 2026-07-28` header on a body without that `_meta` is also a mismatch. An unknown `_meta` version is `400` with `-32022` and `data: { supported: ["2026-07-28"], requested }`; an unknown method is `404` with `-32601`. Every result carries `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`; `server/discover`, `tools/list`, `prompts/list`, `resources/list` and `resources/templates/list` add `ttlMs: 30000` (`60000` for discover) and `cacheScope: "private"` — every list depends on the caller's grant — and `resources/read` adds `ttlMs: 0`. `ping` is not served on this revision.
  - **Legacy:** a request without that `_meta` is served exactly as before, including JSON-RPC errors on HTTP `200`. `initialize` always selects legacy.
  - Authorization is the same in both eras: the same port, harness, capability set and backstop serve both. `serverInfo = { name: 'lumibase-mcp', version: <release version> }` — the version of the `@lumibase/cms` package, which every release bumps (`MCP_SERVER_INFO` in `apps/cms/src/services/mcp-service.ts`). The stdio server reports its own package version the same way.
- **Auth → capability:** Bearer token; the capability set is **resolved from the token's live RBAC bundle** (#472), not from `auth.roles`. ⇒ an MCP client can **never do more** than that same token can through REST — and never less either, which is what reading `auth.roles` got wrong (a role id can never match `items:write`). See [`governed-tool-contract.md`](governed-tool-contract.md) section 4.
- **OAuth 2.1 (#346):** the endpoint is also an OAuth protected resource for hosted MCP clients. A `401` carries `WWW-Authenticate: Bearer resource_metadata=…`; `/.well-known/oauth-protected-resource[/api/v1/mcp[/sites/<siteId>]]` (RFC 9728) lists the trusted external issuers whose `audience` contains the resource URI. On the MCP endpoint an external-issuer token must carry the resource URI in `aud`; scopes (`mcp:read`/`mcp:write`/`mcp:delete`/`mcp:admin`) only narrow the capability set, and the `CONTROL_PLANE_FORBIDDEN` backstop is unchanged. The site-addressed endpoint `POST /api/v1/mcp/sites/<siteId>` is for clients that cannot send `X-Lumi-Site`. See [`../agent-setup/oauth-connector.md`](../agent-setup/oauth-connector.md).
- **Feature gate:** the per-site `contentOs.mcp` flag (default **off**). Off → `404 MCP_DISABLED`. (`feature-flags.ts`).
- **Methods (JSON-RPC):**
  - `initialize` — negotiates the protocol version, returns `capabilities: { tools: { listChanged: true }, prompts: { listChanged: true }, resources: { listChanged: true } }` (the organization plane has neither `prompts` nor `resources`, and its `tools.listChanged` stays `false`).
  - `server/discover` (modern only) — `supportedVersions: ["2026-07-28"]` and the same `capabilities` object as `initialize`, plus `resources.subscribe: true` on the site plane (resource subscriptions are a `subscriptions/listen` filter, #1363).
  - `subscriptions/listen` (modern only, #347) — the 2026-07-28 replacement for the `GET` stream. The response to this POST is an SSE stream (`text/event-stream`, `X-Accel-Buffering: no`): first `notifications/subscriptions/acknowledged` with the agreed subset of `params.notifications`, then `notifications/tools/list_changed`, `notifications/prompts/list_changed` and `notifications/resources/list_changed` — only the types the client asked for — each with `_meta["io.modelcontextprotocol/subscriptionId"]` equal to the request id. `toolsListChanged`, `promptsListChanged` and `resourcesListChanged` (#1363) are honoured, and so is `resourceSubscriptions` (#1363, `apps/cms/src/services/mcp-resource-watch.ts`): the acknowledgement lists the requested `lumibase://` URIs the caller may read when the subscription opens (at most 25; a URI of another site, one the caller lacks the read skill's capability for, one whose read tool is switched off for the site, or a row its permissions refuse is left out), and `notifications/resources/updated` with `params.uri` follows when what the caller reads at that URI changes. Each poll reads every watched URI with the caller's grant, as `resources/read` does (capability, the site's tool switch, then `ItemService.detail` with the row rule and field mask, or the schema or constitution read), but not through the harness, so it writes no agent run; the fingerprint is over what that read returned, so a change to a field masked for the caller, or to a row it cannot read, is never reported. A resource that stops being readable (deleted, access revoked, tool switched off) goes silent. The legacy `resources/subscribe` / `resources/unsubscribe` are not served (`-32601`) and `initialize` does not report `resources.subscribe`: the 2026-07-28 revision replaced them with this filter, and they need a session that this stateless endpoint does not keep. The changes are detected exactly as on the legacy stream (same fingerprints, `createMcpListenStream` in `apps/cms/src/services/mcp-stream.ts`); a quiet period sends `:` comments; after 5 minutes the server ends the subscription with the request's result `{ resultType: "complete", _meta: { subscriptionId } }` and the client opens a new one. There are no event ids and no `Last-Event-ID`, as the revision requires, and run progress is not sent on it (the revision delivers progress only on the stream of the request it belongs to, and a parked run outlives its `tools/call`). Same auth chain, `contentOs.mcp` gate and principal check as the `GET` stream; the organization plane answers `404` / `-32601`.
  - `ping` (legacy only).
  - `tools/list` — lists the **currently enabled** tools from `ToolRegistryService`; the inputSchema is derived from the canonical schemas in `@lumibase/contracts` (only a skill with no schema still falls back to `{ type: 'object' }`). Each tool also carries a `title` (human-readable name) and `annotations` (`readOnlyHint`, `destructiveHint`) derived from the registry (`toolAnnotations` in `apps/cms/src/services/mcp-service.ts`): read-only only when the tool is `safe` and every capability is `:read`; destructive when its `riskPolicy` is `dangerous`. These are client hints (#346), never an authorization input.
  - `tools/call` — runs through `AISecureHarness.execute(skillName, args, capabilities, contextMessage)`. The result is wrapped as `{ content, structuredContent, isError }`.
  - `prompts/list`, `prompts/get` — the site's `active` [Site Skills](../features/site-skills.md); `name` is the slug and the body comes back as a single user message. A principal that resolves to a control-plane admin for the site (`grant.allowed && grant.controlPlaneAdmin` in `routes/mcp.ts`) is offered every matching skill; each skill's `surfaces`/`requiredCapabilities` still filter further. A non-admin member or a site API key is offered only skills an admin shared with `audience: capability` (MCP-only, at least one required capability) and only while holding every capability the skill requires — otherwise its `prompts/list` is empty. A prompt that does not exist and one the caller may not see answer identically. Prompt templates (#345): a skill may declare `arguments`; `prompts/list` lists them and `prompts/get` validates the client's `arguments` against the declaration before interpolating `{{name}}` — an undeclared, missing, non-string or over-long argument is `-32602` and nothing is rendered (`renderSkillPrompt` in `apps/cms/src/services/site-skill-service.ts`). A starter set for the Planner, Writer, Translator, SEO and FactChecker roles installs as drafts with `POST /api/v1/agent/skills/starters`. See [Site Skills → Prompt templates](../features/site-skills.md#prompt-templates).
  - `resources/list`, `resources/read`, `resources/templates/list` (#344) — site content and schema as addressable context, JSON (`application/json`):

    | URI | Served by skill | Capability |
    |---|---|---|
    | `lumibase://{siteId}/collections/{name}/schema` | `getCollection` — the collection definition and its fields | `schema:read` |
    | `lumibase://{siteId}/items/{collection}/{id}` | `getItem` — one item, field-masked by the caller's permission bundle | `items:read` |
    | `lumibase://{siteId}/constitution/active` | `getActiveConstitution` — `id`, `version`, `hash`, `activatedAt` of the active constitution (`{ "active": null }` when there is none); never the evaluators | `items:read` |

    A resource read is a governed read, not a second data path: `governedResources` in `apps/cms/src/services/mcp-resources.ts` maps the URI to the skill above and the route hands it to `AISecureHarness.execute` — the call `tools/call` makes. So it meets the same capability floor (and OAuth scope narrowing, including the `insufficient_scope` step-up), kill switch and per-site tool switch (disabling `getItem` in `agentTools` turns item resources off), and is recorded in `agentToolCalls`. The text of a resource is exactly the `data` of that skill's decision. `{siteId}` must be the site the token is bound to; a URI naming another site never reaches the harness. A read the harness does not execute, a missing object and a malformed URI all answer the same `-32602 Unknown resource`, so a caller cannot probe for what it may not read. `resources/list` lists one schema resource per collection (callers with `schema:read`) plus the active constitution (`items:read`); items are not enumerated — address them through the template. `resources/templates/list` returns the three templates, minus those the caller has no capability for. No subscriptions (`resources/subscribe` is not offered).
  - Extensions (#715): an enabled extension granted `mcp:prompts` adds static prompts named `ext:<key>:<name>` (offered to callers holding the prompt's capability, default `items:read`, no admin needed; `_meta['lumibase/extension']` replaces the site-skill provenance); one granted `mcp:resources` adds its static resources to `resources/list` and `resources/read` (URI `lumibase-ext://<key>/<name>`). Extension tools (`ext_<key>__<tool>`, need `mcp:tools`) go through the harness as external-action tools. See [Extension System §10](../features/extensions-system.md).
  - The stdio server (`packages/mcp-server`, `src/tools/prompts.ts`) forwards these prompts (#712): at startup it lists them from this endpoint with its own token and forwards each `prompts/get` here, so the rules above apply unchanged. Not in ops-only mode or for an organization token not pinned to a site; restart it to pick up newly activated skills.
  - `notifications/initialized`, `notifications/cancelled` → return `null` ⇒ HTTP `202 Accepted` with no body.
- **Mapping decision → tool result** (an important invariant):
  - `executed` → `isError: false`, data in `structuredContent`.
  - `pending_approval` → `isError: false`, with **`approvalId` inside `structuredContent`**; this is NOT a protocol error.
  - `waiting_user` (the `askUser` tool, #710) → `isError: false`, with **`questionId` inside `structuredContent`**; the run is parked until a human answers. This is NOT a protocol error.
  - `denied` → `isError: true`.
  - Protocol errors are reserved for genuine JSON-RPC failures: `-32700` parse, `-32600` invalid request, `-32601` method not found, `-32602` invalid params.
- **Guards inherited from the harness** (zero MCP-specific logic): kill switch, capability, autonomy (L0–L4), constitution pin, load guard, veto window. See [`docs/en/features/agent-harness-layer.md`](../features/agent-harness-layer.md).

### The tool registry (dynamic)

Source: [`apps/cms/src/services/tool-registry-service.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/tool-registry-service.ts), the `agentTools` table (`packages/database/src/schema/ai.ts`).

- The registry **merges** core skills (from the harness `CORE_SKILLS`) with DB overrides (`agentTools`, per site).
- Each `AgentToolDefinition` carries: `inputSchema`, `outputSchema`, `riskPolicy.level` (`safe | review_required | dangerous | blocked`), `rateLimit` (per-minute, per-run), `enabled`, `owner` (`core | db | …`), `extensionId?`.
- `coreTool()` sets `risk = dangerous` if the skill mutates the schema or its name starts with `delete`.
- `evaluatePolicy(tool, runId)` checks enabled/blocked plus the rate limit.
- Audit: `agentToolCalls` (input/output/error/status/approvalId/cost/latency); approvals: `agentApprovals`.

## 2. The standalone MCP server — `@lumibase/mcp-server`

Source: [`packages/mcp-server/`](https://github.com/khuepm/lumibase/tree/main/packages/mcp-server) (built on `@modelcontextprotocol/sdk`; the version lives in that package's own `package.json` and is deliberately not pinned here, to avoid adding another place that can drift).

- **Transport:** Stdio (`StdioServerTransport`). Intended for local editor integration.
- **Entry:** `packages/mcp-server/src/index.ts` — `new McpServer({ name: 'lumibase', ... })`, registers the collection/field/item tools, then `connect(StdioServerTransport)`.
- **Client:** `LumiBaseClient` — HTTP to `/api/v1` with a Bearer token + site header.
- **Config:** [`docs/en/agent-setup/mcp-config.json`](https://docs.lumibase.dev/en/agent-setup/mcp-config.json) — env `LUMIBASE_URL`, `LUMIBASE_SITE_ID`, `LUMIBASE_TOKEN`.
- **Which credential reaches which tool:** an API key (`lbk_`) reaches content, files, search and the other delivery routes its policies allow, but not the Studio management routes (`STUDIO_ACCESS_PATH_PREFIXES` in `apps/cms/src/middleware/studio-access.ts`). The tools built on them (collections and fields, relations, roles and policies, settings, presets, webhooks, extensions) answer `403 APP_ACCESS_DENIED` to a site key, whatever its role. For those, set `LUMIBASE_TOKEN` to the session token of a user whose role has Studio access, or use the HTTP endpoint in section 1, whose governed schema tools (`listCollections`, `getCollection`, `listRelations`, …) accept a site key. Reads of administration data (members, roles and policies, API keys, settings, webhooks, translations, extensions, flows, teams, CDC) need a site admin's session or an organization key on that endpoint too.
- **Studio:** the *Data model → Set up MCP for your IDE* page (`/data-model/mcp-setup`) creates a dedicated role-scoped API key, generates the Cursor/Claude Desktop/VS Code config, and has a **Try these prompts** section — copy-ready starter prompts grouped as Explore/Content/Schema/Operations and labelled `Read-only`/`Writes data`/`Admin role`, in English and Vietnamese (a language toggle that defaults to the Studio UI language). The list lives in [`apps/studio/src/modules/data-model/mcp-prompts.ts`](https://github.com/khuepm/lumibase/blob/main/apps/studio/src/modules/data-model/mcp-prompts.ts); each prompt declares the tools it uses and a test checks them against the tools the server actually registers.


### Organization credentials (ADR-013)

Example for an unpinned organization key. Keep the sample read-only; set `LUMIBASE_READ_ONLY=false` to request writes, enable organization MCP in Settings, and approve requests as a human.

```json
{
  "mcpServers": {
    "lumibase-organization": {
      "command": "npx",
      "args": [
        "-y",
        "@lumibase/mcp-server"
      ],
      "env": {
        "LUMIBASE_URL": "http://localhost:1989",
        "LUMIBASE_TOKEN": "lbo_<organization-key>",
        "LUMIBASE_READ_ONLY": "true"
      }
    }
  }
}
```



Set `LUMIBASE_READ_ONLY=true` to publish only tools annotated as read-only. The client also refuses any non-GET request in this mode except a fixed list of preview/query endpoints (schema diff, translation-memory lookup, insight panels, permission and access checks, intent compile), so a tool cannot write even if its name looks like a read. With an `lbk_` key, `LUMIBASE_SITE_ID` remains required and the existing site tool list is unchanged. With an `lbo_` key, omit the site to expose eight organization tools (`get_organization`, `list_sites`, `create_site`, `delete_site`, `transfer_site`, `list_org_members`, `invite_org_member`, `create_org_key`) plus site tools requiring a `site` argument. Pinning a site exposes the original site tools and the first two organization reads. Parallel calls cannot share site headers.

Organization writes always use the governed HTTP endpoint, including when `LUMIBASE_MCP_GOVERNED=off`; there is no REST fallback. Enable organization setting `contentOs.mcp.allowOrganizationTools`; global `LUMIBASE_MCP_ORG_TOOLS=off` overrides it. Every organization mutation waits for human approval. The `confirm` argument is an acknowledgement, not an approval. An owner/admin reads `/api/v1/orgs/:orgId/approvals`, opens `/:approvalId`, and posts `{"decision":"approved"}` or `{"decision":"rejected"}` to `/:approvalId/decide`. Owner-only operations still require an owner; transfers require the same human owner in both organizations. API keys cannot decide or read receipts. New organization key plaintext appears only in the human receipt. The requester must still hold live authority when approved; execution and the receipt commit atomically. Organization approvals use a real organization parent (migration `0025`), including organizations with zero sites.

### The fixed tools (CRUD + read-only insights)

| Group | Tools |
|---|---|
| Collections (7) | `list_collections`, `get_collection`, `create_collection`, `update_collection`, `delete_collection`, `diff_schema`, `apply_schema` |
| Fields (3) | `list_fields`, `upsert_field`, `delete_field` |
| Items (5) | `list_items`, `get_item`, `create_item`, `update_item`, `delete_item` |
| Insights (5, read-only) | `list_dashboards`, `get_dashboard`, `list_dashboard_panels`, `run_panel`, `query_insights` |
| Editorial (4) | `list_reviews`, `submit_review`, `approve_content`, `reject_content` |
| Releases (6) | `list_releases`, `get_release`, `create_release`, `update_release`, `publish_release`, `delete_release` |
| Deployments (4, read-only) | `list_deployment_targets`, `list_deployments`, `get_deployment`, `get_deployment_logs` |
| Shares (2) | `create_share`, `revoke_share` |
| TM / presets / misc | `list_tm`/`lookup_tm`/`translate_text`/`upsert_tm`/`update_tm`/`delete_tm`, `get_effective_preset`, `list_preset_bookmarks`, `list_transform_presets`, `get_flow_run`, `get_site` |

> **Insights (Wave 1 — [`mcp-application-analysis.md`](mcp-application-analysis.md)):** a read-only group letting an agent "ask about the numbers" — run a saved panel or an ad-hoc aggregate query (`query_insights`, the highest-value tool). It does not mutate, it carries the token's read permission, and it does not enter HITL; aggregation is field-whitelisted and capped server-side by `InsightsService`. The table above illustrates the main groups; the source of truth is [`packages/mcp-server/src/tools/`](https://github.com/khuepm/lumibase/tree/main/packages/mcp-server/src/tools).

### Deliberately NOT on MCP (intentional exclusions)

These are not oversights — each has a reason:

| Surface | Why it is excluded |
|---|---|
| `/realtime` (SSE/WS) | The MCP event stream carries tool-list changes and run progress only, never content events. Agents use `cdc_events_read` to poll. |
| Signed media delivery URLs | Signed URLs are built at the edge with a server secret; no REST endpoint returns one. `/files/presigned-url` is upload-only. |
| Binary `/files`, `/uploads` | Binary up/download streams at the edge — a poor fit for a text tool. |
| Triggering a deploy | A side effect on an external host → **dangerous**; only in the governed `triggerDeployment` skill (HITL). Stdio carries the read side only. |
| `/admin/encryption`·`/admin/sar`·`/admin/erasure`·`/retention`·`/scim-tokens` | Sensitive security/GDPR/enterprise admin — the crypto/SSRF/PII logic lives in REST, not in a passthrough. |
| `/auth`, `/me/*` | Human auth/session and self-service, not content ops. |
| `/typegen`·`/domains`·`/integrations/git`·`/firebase-sync`·`/push` | Dev/infra tooling, low agent value. |

## 2b. Content versions over MCP (Wave 2 — governed harness skills)

Versioning is **not** in the stdio server. It is exposed as **governed skills** flowing through `AISecureHarness` (`POST /api/v1/mcp` → `tools/list`/`tools/call`), because `promoteVersion` overwrites main and **must go through HITL** — something a stdio passthrough cannot do.

| Skill | Capability | Risk | Note |
|---|---|---|---|
| `listVersions` | `items:read` | safe | Lists an item's version branches (including the `mainChanged` flag). |
| `compareVersion` | `items:read` | safe | Compares a branch with main (field-level changes). |
| `createVersion` | `items:write` | **dangerous** | Snapshots the current data into a new branch. |
| `updateVersion` | `items:write` | **dangerous** | Edits a branch's draft/name. |
| `deleteVersion` | `items:write` | **dangerous** | Deletes a branch (leaves main alone); dangerous via the `delete` prefix. |
| `promoteVersion` | `items:write` | **dangerous** | Applies a branch to main via `ItemService.patch` (writes a revision + invalidates cache), then deletes the branch; returns `mainDiverged`. |

- **Source:** handlers in [`apps/cms/src/services/ai-harness.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/ai-harness.ts) (`buildCoreSkills` → `ContentVersionService`); the public definitions in [`packages/ai-skills/src/skills.ts`](https://github.com/khuepm/lumibase/blob/main/packages/ai-skills/src/skills.ts). The two places **must carry the same key set** (test `governed-skills.test.ts`).
- **Risk:** `createVersion`/`updateVersion`/`promoteVersion` set the `dangerous` flag; `deleteVersion` is dangerous via its name prefix. `ToolRegistryService.coreTool` → `riskPolicy.level = 'dangerous'`, `approvalPolicy = 'before_execute'`.
- **`promoteVersion` is not irreversible:** it writes a revision, so it is recoverable → it is **not** hard-capped at L2 the way schema drops are; it stays `dangerous` (HITL at ≤L2 by default, until the role earns higher autonomy).

## 3. Established invariants & boundaries

- **MCP parity (Property 14):** a `tools/call` decision matches a direct harness decision **byte for byte**. Test: [`apps/cms/src/services/__tests__/mcp-parity.property.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-parity.property.test.ts).
- **Resource parity (#344):** `resources/read` on a `lumibase://` URI returns exactly the data of the direct harness decision for the mapped read skill, with the caller's capability set passed through unchanged; the same property test covers it, and [`apps/cms/src/routes/__tests__/mcp-resources.db.integration.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/__tests__/mcp-resources.db.integration.test.ts) compares a resource read with the equivalent `tools/call` on PostgreSQL. The stdio server does not serve resources.
- **No separate `mcp_servers`/`mcp_sessions` tables** — MCP reuses the agent infrastructure (approvals, tool calls, permissions). This is a deliberate architectural decision (zero MCP-specific state). The event stream keeps it: its events are derived from the tool registry and `agentRuns`, and the only thing it stores is the progress token on the run it belongs to.
- **The SDK has no MCP client** — MCP is not a concern of the REST SDK's clients.
- **Permission floor:** capability = the token's RBAC bundle (one model shared with REST). Every MCP extension must respect this floor.
- **Governed tool contract:** schemas, validation, the write gate, the decision shape, and which stdio tools are governed all live in [`governed-tool-contract.md`](governed-tool-contract.md).
- **Tool-schema fidelity (#716):** every `inputSchema` on both transports must be a valid JSON Schema (meta-schema + Ajv strict, in both draft-07 and 2020-12), and both transports' `tools/list` output is pinned by a golden (`name`, `description`, `inputSchema`); for an intended change, regenerate the golden with `-u` and review the diff. How much agreement with the server the suite proves depends on the kind of tool. HTTP tools and governed stdio tools are probed value by value (including every enum value and invalid array elements) against the canonical contract (`validateAgentToolInput`). The 33 ungoverned stdio mutations that send a JSON body, plus `diff_schema`, are compared with the exact Zod object their REST route parses: key set at every depth, types, enums, required keys; the handler must send every advertised key to the right route; and the route's body schema must accept every probed value the tool accepts. The REST body golden is generated in `apps/cms`, where a test pins it to the live routes. Neither transport generates schemas from collection field definitions — item tools take `data` as an open record — so the field type × nullable × localized × repeatable matrix (plus m2o/o2m/m2m/m2a relations and files) is checked through **values** carried in `data`. The suite does **not** prove: constraints JSON Schema cannot express (cross-field refinements such as `webhook_id` when `kind` is `"webhook"`, cursor decoding, transforms), query parameters of read tools, documents forwarded verbatim (`apply_access_import`, `restore_backup`), per-site overrides beyond the enforceable subset (B205: an override must be well formed and narrowing, and is then enforced; read skills got canonical schemas in B204) and the field `type` vocabulary (B206). Every accepted gap is listed in the suite with its reason and fails the test once it no longer holds. On top of the schema comparison, the requests the registered `apply_schema`, `diff_schema`, `create_cdc_subscription` and `update_cdc_subscription` tools actually send are pinned in a golden and replayed, unmodified, against the real REST routes over PostgreSQL: an `encrypted: true, classification: "pii"` field is stored encrypted and classified, `migrationPlan` alone passes the risky-change guard, and `status` pauses and resumes a subscription whose `kind` does not change. Tests: [`packages/mcp-server/src/__tests__/tool-schema-fidelity.test.ts`](https://github.com/khuepm/lumibase/blob/main/packages/mcp-server/src/__tests__/tool-schema-fidelity.test.ts), [`apps/cms/src/services/__tests__/mcp-tool-schema-golden.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-tool-schema-golden.test.ts), [`apps/cms/src/services/__tests__/mcp-rest-body-golden.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-rest-body-golden.test.ts) and [`apps/cms/src/routes/__tests__/mcp-recorded-requests.db.integration.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/__tests__/mcp-recorded-requests.db.integration.test.ts).

## 4. Related pages

- [`governed-tool-contract.md`](governed-tool-contract.md) — the contract shared by both transports: schema source, validation order, autonomy gate, decision shape, and which stdio tools are governed.
- [`mcp-application-analysis.md`](mcp-application-analysis.md) — analysis of how MCP applies to the 7 Directus-inspired specs.
- [`docs/en/agent-setup/claude-code.md`](../agent-setup/claude-code.md) — how to wire the MCP server into Claude Code.
- [`docs/en/features/agent-harness-layer.md`](../features/agent-harness-layer.md) — the harness guards MCP inherits.

## 5. Sources of truth (update these when the code changes)

| Aspect | File |
|---|---|
| HTTP endpoint + gating | `apps/cms/src/routes/mcp.ts` |
| JSON-RPC adapter + protocol versions | `apps/cms/src/services/mcp-service.ts` |
| Protocol eras, header validation, HTTP status | `apps/cms/src/services/mcp-protocol.ts` |
| `lumibase://` resource URIs → read skills | `apps/cms/src/services/mcp-resources.ts` |
| Resource subscriptions: who is told what | `apps/cms/src/services/mcp-resource-watch.ts` |
| Event stream: cursor, fingerprint, run progress | `apps/cms/src/services/mcp-stream.ts` |
| Tool registry + risk/rate policy | `apps/cms/src/services/tool-registry-service.ts` |
| Agent tables (tools/calls/approvals) | `packages/database/src/schema/ai.ts` |
| Standalone server + its tools | `packages/mcp-server/src/` |
| The `contentOs.mcp` feature flag | `apps/cms/src/services/feature-flags.ts` |
| Parity test | `apps/cms/src/services/__tests__/mcp-parity.property.test.ts` |
| Golden `tools/list` + JSON Schema checks | `packages/mcp-server/src/__tests__/fidelity/` |
