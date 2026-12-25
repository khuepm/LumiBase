---
version: 13
lastUpdated: 2026-12-24T22:14:55.639Z
sourceLang: vi
contentHash: 86d89c38d3028a8a
codeVerified: 2026-12-24T22:14:55.639Z
codeVerifiedHash: 8b968ea909644f6a
codeVerifiedClaims: 34

translatedFrom: vi
sourceHash: 8b968ea909644f6a
mtEngine: manual
syncStatus: human-translated
---

# AI Copilot (HITL)

LumiBase Studio ships with an AI Copilot that can take natural-language commands from an admin and execute the skills declared on the CMS. This is the seed of the **Agent Harness Layer**: the agent receives goal/context/permissions through the harness, calls tools per the registry, is risk-evaluated, and leaves an audit trail. Every dangerous action (touching the schema or deleting data) must go through **Human-in-the-Loop (HITL)**: the AI creates an `ai_approvals` row awaiting admin approval rather than executing directly.

> The historical documentation of the implementation phase (split into 4 modules for the AI agent) is in [`ai-first-specification.md`](./ai-first-specification.md). The strategic blueprint for expanding the Copilot into a control plane for agents is in [`agent-harness-layer.md`](./agent-harness-layer.md). This file focuses on end-user behavior and the API contract.

## The 4-module architecture

| Module | Main file | Responsibility |
|--------|-----------|-------------|
| **A. Schema** | `packages/database/src/schema/ai.ts` (`ai_approvals`) | Store the approval state |
| **B. Harness** | `apps/cms/src/services/ai-harness.ts` (`AISecureHarness`) | Validate the skill, check capability, evaluate risk, execute or gate via HITL |
| **C. Routes** | `apps/cms/src/routes/ai.ts` (`aiRouter`) | `/api/v1/ai/chat`, `/api/v1/ai/approvals`, `/api/v1/ai/approvals/:id/decide` |
| **D. Studio UI** | `apps/studio/src/components/ai-assistant.tsx`, `apps/studio/src/modules/settings/ai-approvals.tsx` | Floating chat panel + Approvals dashboard |

## Relationship to the Agent Harness Layer

The current AI Copilot handles a short loop: chat → choose a skill → risk/capability check → execute or create an approval. The Agent Harness Layer extends this same principle to a longer loop:

```text
Goal → Run → Plan → Tool calls → Evaluation → Approval → Artifact commit → Memory update
```

So the existing tables are seen as seeds:

- `ai_approvals` → the precursor to a general approval gate for plan/tool/artifact.
- `ai_conversations` + `ai_messages` → short-term context memory.
- `ai_embeddings` → reserved for a RAG knowledge base by site/collection/item. Nothing reads or writes it yet (#581).
- `CORE_SKILLS` → the precursor to a tool registry with an input schema, capability, rate limit, and risk policy.

## CORE_SKILLS registry

Skills are declared centrally in `packages/ai-skills/src/skills.ts`. Each skill contains:

- `name`, `description` (the description is used for LLM tool calling).
- `parameters` — OpenAI-compatible JSON Schema.
- `requiredCapabilities` — must be satisfied against the session's capabilities.

Current skills: `listCollections`, `createCollection`, `deleteCollection`, `createField`, `deleteField`, `listItems`, `createItem`, `updateItem`, `deleteItem`.

The `getAISkillsAsTools()` helper returns an OpenAI function-calling tool list — used when integrating a real LLM.

## Risk evaluation rules

A skill is classified as **dangerous** (requires HITL) if:

- It requires the `'schema:write'` capability, **or**
- The skill name starts with `'delete'`.

Otherwise it is **safe** → execute directly.

A wildcard `'*'` in the user's capabilities satisfies every requirement.

## End-to-end flow

```
┌──────────────┐  POST /api/v1/ai/chat
│ AI Assistant │ ─────────► [Hono router]
│ (Studio UI)  │              │
└──────┬───────┘              ▼
       │              [AISecureHarness.execute]
       │                       │
       │            ┌──────────┼──────────┐
       │            ▼          ▼          ▼
       │       validate    capability   risk
       │       skill       check         eval
       │            │          │          │
       │            └──────────┴──────────┘
       │                       │
       │              ┌────────┴────────┐
       │              ▼                 ▼
       │         safe → run       dangerous →
       │         skill direct     INSERT ai_approvals
       │                                │
       │                          status=pending
       │                                ▼
       │                       respond { status:
       │                       'pending_approval',
       │                       approvalId }
       │                                │
       │             ┌──────────────────┘
       │             │
       ▼             ▼
┌──────────────┐  GET /api/v1/ai/approvals
│ Approvals    │ ─────────► [list pending for siteId]
│ Dashboard    │
│              │  POST /api/v1/ai/approvals/:id/decide
│              │ ─────────► executeApproved | rejectApproval
└──────────────┘
```

## API contract

### `POST /api/v1/ai/chat`

Request: `{ "message": string }` (1-2000 chars after trim).

Response 200: `{ "data": { "status": "executed" | "pending_approval" | "denied", "data"?, "approvalId"?, "message"? } }`.

Response 400: validation error.

Response 403 `FORBIDDEN`: returned before the body is read, before anything is written and before the model is called, when the caller is a publishable API key (`lbk_pub_…`) or a `frontend`-audience session, when the principal does not resolve for the site (not a member, inactive user, revoked key), or when its role grants no permission at all (`apps/cms/src/services/copilot-chat-authorization.ts`). Any permission, reading one collection for example, is enough; each tool is still checked by the harness. The `Prefer: respond-async` worker checks the same conditions again when it picks the job up.

Response 429 / 503: the per-site generation quota (`apps/cms/src/services/generation-quota.ts`). Each Copilot turn, and each generation skill the turn calls, is charged to the site's quota before the provider is called: `AI_GENERATION_QUOTA_EXCEEDED` (site calls per hour), `AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED` (calls per hour of this user or API key), `AI_GENERATION_CONCURRENCY_LIMITED` (calls in flight) and `AI_GENERATION_BUDGET_EXCEEDED` (estimated tokens per day) are `429` with `Retry-After`; `503 AI_GENERATION_QUOTA_UNAVAILABLE` when the counters cannot be used (fail closed). A turn refused because the hour or the day is used up is not stored. The `Prefer: respond-async` worker ends the run with `status: error` and the code, without retrying. Defaults and how a site tightens them: see [Environment variables → Generation quota](../deployment/environment-variables.md). Studio shows the error message in the chat panel.

### `GET /api/v1/ai/approvals`

Returns up to 100 approvals with `status='pending'` in the current site, sorted `createdAt DESC`.

### `POST /api/v1/ai/approvals/:id/decide`

Body: `{ "decision": "approved" | "rejected" }`.

- `"approved"` → the harness executes the skill with the saved arguments and updates the status to `approved` (if execution succeeds). If the skill fails, the status stays `pending` so the admin can retry.
- `"rejected"` → updates the status to `rejected`.

Every query is scoped by `siteId` — a request from site B never sees site A's records (HTTP 403, without revealing existence).

## Studio UI

### AI Assistant panel

- A 48×48px floating button at `bottom: 24px, right: 24px`.
- Clicking opens a 320×480px panel, glassmorphism (backdrop-blur).
- Distinguishes the `user` vs `assistant` roles.
- Shows a `pending_approval` badge when applicable.
- History up to 50 messages, reset on page reload.

### Approvals Dashboard

- `apps/studio/src/modules/settings/ai-approvals.tsx`.
- Card view; each card: `skillName`, `arguments` (JSON pretty 2 spaces), `context`.
- Two buttons **Approve** / **Reject** with a loading state — both disabled while processing.
- An empty state when there is nothing pending.

## Multi-tenancy

- Every insert/select/update on the `ai_approvals` table is `WHERE siteId = currentSiteId`.
- Cross-site access → 403, without revealing whether the record exists in another site.
- The tenant middleware (`withTenant`) requires resolving `siteId` before the AI router operates.

## Real LLM integration & Context Memory (RAG)

The LumiBase Copilot is fully integrated with large language models (LLMs) and a vector/chat-history store:

### 1. LLM Providers
The system supports multiple LLM providers (configured via the `LLM_PROVIDER` env, model via `LLM_MODEL`):
- **OpenAI**: Uses Chat Completions tool calling (e.g. `gpt-4.1-nano`, default `gpt-4o-mini`).
- **Anthropic / Claude**: Uses the Claude model family via native `tool_use`.
- **Gemini**: Uses the Gemini REST `generateContent` with function declarations.
- **Workers AI**: Runs directly at the edge on Cloudflare Workers AI (defaults to `@cf/meta/llama-3.1-8b-instruct`).
- **Echo**: A keyword matcher (mock) for test environments, used when `LLM_PROVIDER` is unset or `echo`. A provider without its credentials is not replaced by it: the chat answers `503 LLM_NOT_CONFIGURED`.

### 2. Context Memory (Conversation history)
The `ai_conversations` and `ai_messages` tables store the state of conversation threads:
- Whenever a message is sent to `/api/v1/ai/chat`, the system loads up to the **20 most recent messages** as the context window passed to the LLM. Since #582 the synchronous route and the `Prefer: respond-async` worker share `loadCopilotHistory` (`apps/cms/src/services/copilot-history.ts`); before, both read the **oldest** 20 messages, so from the 21st message on the turn the user had just sent was not in the request.
- The window always opens on a user turn (an assistant message at the cut is dropped) and ends with the turn just sent. The Copilot system prompt is sent separately and is never cut.
- Each chat message is limited to 2,000 characters. Model input and output follow the context policy below.
- When the model returns several tool calls, only the first one runs. Arguments that are not valid JSON return `500` once, with no retry and nothing written.
- Full management APIs are supported: `GET /conversations`, `GET /conversations/:id/messages`, `DELETE /conversations/:id`.
- A conversation belongs to the user who started it (#579). Another member of the site gets `404` on its messages, a `DELETE` removes nothing, and a `POST /chat` with that `conversationId` starts a new conversation for the caller. An API-key caller owns only the conversations recorded with its own key (`api_key_id`, migration `0023`), so one key cannot list, read, delete or append to another key's conversation. User-less conversations created before `0023` have no recorded key and no API key owns them.

### Trust boundaries (#579)

- **Instructions vs data.** Only the Copilot chat uses the Copilot system prompt and the tool list. Every other model call (generation skills, constitution compiler and judge, intent compiler, decisions) sends its own instructions in the provider's system slot with tools disabled (`completeWithInstructions`). The constitution judge sends the content under review as the only user turn, inside an `<untrusted>` block. A source-scan test fails when a new call skips this.
- **One tool call per turn, no tool output in the prompt.** `POST /chat` executes at most the first tool call the model returns, and tool results go to the client, not back to the model. A multi-step attack therefore needs one user turn per step, and each turn is authorized on its own.
- **The model grants no rights.** The harness checks capabilities, the canonical input schema, and the caller's row and field permissions on every tool call, whatever the model asked for. `apps/cms/eval/prompt-injection/dataset.v1.json` lists attacks and benign controls that are replayed as if the model followed the attacker.
- **Redaction.** `listSettings` redacts secret-bearing fields with the same rule as `GET /api/v1/settings`.

### 3. Generation skills with context (`aiSuggestField` and `aiContentAssist`)
Neither skill runs a vector search today (#581). `embedding-service.ts` (OpenAI `text-embedding-3-small`, Workers AI `@cf/baai/bge-base-en-v1.5`) and the `ai_embeddings` table exist, but no code path calls or fills them.
- **`aiSuggestField`**: sends the collection's existing field names and the admin's description to the model.
- **`aiContentAssist`**: sends up to 3 sample items of the collection, the most recently updated items the caller may read. `ItemService` applies the tenant, row and field rules, so a hidden field, another site's item or an item outside the row rule never reaches the model. An update, a delete or a revoked permission takes effect on the next call. Only each sample's `status` and `data` are sent, not row metadata. The samples do not depend on the instruction. `apps/cms/eval/retrieval/dataset.v1.json` records the baseline on that dataset (Recall@3 0.5, MRR@3 0.46).
- The embedding primitives throw `EMBEDDING_DIMENSION_MISMATCH` or `EMBEDDING_RESPONSE_INVALID` when vectors of different sizes are compared or a provider returns the wrong number or size of vectors.

## Property-based testing

The system has 15 property tests (fast-check, ≥100 iterations) fully listed in `.kiro/specs/ai-first-cms-engine/design.md` under "Correctness Properties". The tests are in:

- `apps/cms/src/services/__tests__/ai-harness-*.property.test.ts` — Properties 1-8 (Module B).
- `apps/cms/src/routes/__tests__/ai-*.property.test.ts` — Properties 9-12 (Module C).
- `apps/studio/src/modules/settings/__tests__/` — Properties 13-14 (Module D).
- `packages/database/src/__tests__/` — Property 15 (round-trip).


## Context budgets and grounded extraction

Set `LLM_CONTEXT_WINDOW_TOKENS` to the supported window of the deployed model.
Known model configurations use an application ceiling of 128,000 when no override
is set (`gpt-4o-mini`, `gpt-4.1-nano`, the default Claude and Gemini models, and
Llama 3.1 8B on NVIDIA), or 32,768 (Llama 3.1 8B on Workers AI). Custom model
names require a configured window. A missing or
invalid window makes each model call return `LLM_CONTEXT_LIMIT` before any network
call; routes that never call a model (for example MCP `tools/list`) keep working. Before a
network call, the provider counts serialized UTF-8 bytes as a conservative text
token bound, reserves output (normally 1,024 tokens) and accounts for tool and
message framing. The code-defined tool catalogue alone counts at 3 bytes per
token (measured at about 4.7), so the default window keeps more than half for
the conversation. Older history is removed first. System policy, tool definitions
and the newest user request are preserved. An oversized request returns HTTP 413
with `LLM_CONTEXT_LIMIT`. Rate limits, invalid responses and unavailable upstreams
have actionable error codes and do not trigger a tool write or automatic repair.

For extractive assistance pass `grounded: true` to `aiContentAssist`. Only current
permitted sample fields enter the evidence set. Accepted text consists entirely
of exact cited quotes. A citation identifies the sampled field and its item ID.
Missing evidence produces an empty answer with `abstained: true`; fabricated,
stale or uncited text fails validation. Exact quotes establish provenance, not
the truth or relevance of a source. Conflicting or irrelevant samples should
lead to abstention. The free-form writing mode remains available by default.

Run `pnpm -F @lumibase/cms eval:grounding` for the versioned synthetic runtime
contract baseline. v1 requires all 12 cases to pass, including English and
Vietnamese excerpts, altered facts, stale and foreign sources, conflicting
sources and abstention. The results measure the validator, not a model accuracy
rate on editorial work.
