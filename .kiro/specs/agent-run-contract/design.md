# Design Document — `agent-run-contract`

> Requirements: [requirements.md](requirements.md). Tasks: [tasks.md](tasks.md).
> Cây nguồn đã đọc: `main` tại `0185dc0b`. Mọi `file:line` dưới đây là của commit đó; đường dẫn tính từ `apps/cms/src/` trừ khi ghi đủ.
> **Không lượt nào chạy test hay app** khi viết spec này. Điều chưa mở code để kiểm được đánh dấu **[Giả định]** và có task kiểm lại.

## 0. Tóm tắt thiết kế

Ba phần, tách được và cắt được độc lập:

1. **Bề mặt đọc** (không flag, admin dùng ngay): `GET /runs/:id`, lọc + cursor cho `/runs` và `/goals`, `GET /goals/:id`, `GET /runs/:id/result`, `GET /run-contract`.
2. **Tính đúng khi nộp**: `dispatchKey` (unique index) và usage do worker đo.
3. **Scoped key** (sau flag `agent-runs.scoped-credentials`): một cột trên `lumibase_api_keys`, một hàm admission dùng ở hai guard và một cổng trong router, và phạm vi sở hữu đẩy vào SQL.

Một migration (`0096`), bốn cột nullable, hai index. Không bảng mới.

## 1. Hiện trạng trong code — và chỗ portfolio nói chưa đúng

| # | Portfolio / issue nói | Code nói | Hệ quả cho thiết kế |
|---|---|---|---|
| C1 | `/api/v1/agent` bị chặn bởi control-plane guard (`control-plane-access-guard.ts:13`) | Đúng nhưng **thiếu một nửa**: `/api/v1/agent` cũng nằm trong `STUDIO_ACCESS_PATH_PREFIXES` (`middleware/studio-access.ts:46`), và guard đó chạy **trước** (`index.ts:364`). API key site bị chặn tại `studio-access.ts:124-129` (`!auth?.userId` → `403 APP_ACCESS_DENIED`) trước khi tới control-plane guard | Scoped key phải được admit ở **cả hai** guard. Phản hồi "như không có tính năng" là `APP_ACCESS_DENIED`, không phải `CONTROL_PLANE_FORBIDDEN` |
| C2 | "Migration: index run theo goal" | Index đã có: `agent_runs_goal_created_idx (goal_id, created_at)` (`packages/database/src/schema/ai.ts:275`) | Không thêm index đó. Index mới chỉ phục vụ sở hữu và dispatch key (§3) |
| C3 | "usage từ meter" dựa trên "usage seam" | Seam là **emitter ra ngoài**, no-op khi không đăng ký (`platform/usage.ts:73-76`), không lưu gì theo run. Thứ lưu theo run là `cost: skillUsage(result.data)` — đọc `data.meta` của kết quả skill (`services/ai-harness.ts:543-552`, ghi tại `:3786`, `:3882`), tức **lời skill tự khai**; external tool có thể bịa | Cần meter riêng ở ranh giới provider, ghi vào run (§6) |
| C4 | API key "không có phạm vi run/goal" | Đúng, và mạnh hơn: API key site **không bao giờ** là admin control plane (`services/site-admin-access.ts:59`, `control-plane-access-guard.ts:115-122`); chỉ key tổ chức thừa kế admin | Hôm nay orchestrator chỉ dùng được phiên admin hoặc key `lbo_`. Scoped key là đường đầu tiên cho API key site vào `/agent` |
| C5 | `GET /runs/:id/events` (poll có cursor, SSE) | Không có bảng event. `runChangesSince` (`services/mcp-stream.ts:197`) so `updated_at` ở mili giây và chỉ cho run có MCP progress token. `finishToolCall` không chạm `agent_runs.updated_at` (`services/agent-run-service.ts:423-453`) | Bỏ endpoint events ở v1 (§11.3); result payload mang cùng dữ kiện |
| C6 | "`createApiKey` → never-autonomous" | Đúng (`ai-harness.ts:427`). Nhưng **route REST** `POST /api-keys` nhận `metadata` tuỳ ý từ người tạo (`routes/api-keys.ts:25`, `:366`) | Agent scope **không** được nằm trong `metadata` — phải là cột riêng (§3.1) |
| C7 | Output tool call "có thể chứa dữ liệu cá nhân" | Output đã qua `maskSecrets` lúc ghi (`agent-run-service.ts:441`): che theo **tên khoá** (`SECRET_KEY_RE`, `:127`). Giá trị dưới khoá trung tính (`payload`, `notes`) không bị che. Receipts cố ý không xuất input/output (`services/agent-receipts-service.ts:580-581`) | Che theo tên khoá không đủ làm ranh giới. Ranh giới là **principal đã thực thi** (§8) |
| C8 | Admin retry một run | Run retry thực thi dưới quyền **người retry**, không phải người nộp (`agent-run-service.ts:905`, chú thích "Whose authority"; payload `principal` lấy từ người gọi tại `routes/agent.ts:692`) | Một owned run có thể được thực thi bằng quyền admin → output của nó không được trả cho scoped key (§8) |
| C9 | `assigneeAgent` là chuỗi tự do | Đúng (`routes/agent.ts:46`), và `agentName` của run là khoá tra **autonomy** và kill switch (`ai-harness.ts:3397`, `:3660`); tên role khớp `^[a-z][a-z0-9_-]*$` (`routes/agent.ts:231`) | Tên agent của scoped key phải không thể trùng tên role: dùng tiền tố `ext:` (§3.4) |

## 2. Kiến trúc

```
request ─ withAuth ─ withSiteMembership ─ … ─ withStudioAccess ─ withControlPlaneAccessGuard ─ agentRouter
              │                                   │                        │                      │
        snapshot có                       admitsAgentScopedRequest(c)  (cùng hàm)        agentScopeGate (cổng 2)
        agentScope                                                                              │
                                                                                         runAccessFor(c)
                                                                                 { kind:'admin' } | { kind:'agent', scope }
                                                                                              │
                                                                                     AgentRunReadService
                                                                              (mọi câu SQL: site_id [+ owner_agent])
```

File mới (tất cả thuộc E03):

| File | Nội dung |
|---|---|
| `services/agent-scoped-credential.ts` | `AGENT_SCOPE_PATTERN`, `agentNameForScope`, `AGENT_SCOPED_ROUTES`, `matchAgentScopedRoute`, `agentScopeOf(auth)`, `admitsAgentScopedRequest(c)`, `runAccessFor(c)`, `validateAgentScopeInput` |
| `services/agent-run-read-service.ts` | `getRun`, `listRuns`, `getGoal`, `listGoals`, `runResult`, cursor |
| `services/agent-run-usage-meter.ts` | `meterLLM(llm)` |
| `services/agent-run-tools.ts` | `agentRunSkills(context)` (skill đọc) |
| `packages/contracts/src/agent-runs.ts` | Zod: query, `RunSummary`, `RunResultV1`, `RunContract` |

File sửa: `routes/agent.ts`, `services/agent-run-service.ts`, `services/agent-run-worker.ts` (chủ: E03); mỗi file sau **đúng phần nêu ở §12**: `middleware/auth.ts`, `middleware/studio-access.ts`, `middleware/control-plane-access-guard.ts`, `routes/api-keys.ts`, `services/access-service.ts`, `services/ai-harness.ts`, `modules/release-flags/registry.ts`, `routes/mcp.ts`.

## 3. Dữ liệu

### 3.1 Cột và index (migration `0096_agent_run_contract.sql`)

| Bảng | Cột | Kiểu | Ý nghĩa |
|---|---|---|---|
| `lumibase_api_keys` | `agent_scope` | `text` null | Khác null ⇒ scoped key. Bất biến sau khi tạo |
| `lumibase_agent_goals` | `owner_agent` | `text` null | Scope của scoped key đã nộp goal. Null ⇒ không thuộc scoped key nào |
| `lumibase_agent_goals` | `dispatch_key` | `text` null | Khoá chống trùng do client đặt |
| `lumibase_agent_runs` | `principal_agent_scope` | `text` null | Scope của scoped key mà run này được **enqueue dưới quyền của nó**. Null ⇒ thực thi dưới principal khác |

```sql
ALTER TABLE lumibase_api_keys ADD COLUMN IF NOT EXISTS agent_scope text;
ALTER TABLE lumibase_api_keys ADD CONSTRAINT api_keys_agent_scope_shape CHECK (
  agent_scope IS NULL
  OR (scope = 'site' AND agent_scope ~ '^[a-z][a-z0-9_-]{2,47}$' AND prefix NOT LIKE 'lbk\_pub\_%')
);
ALTER TABLE lumibase_agent_goals ADD COLUMN IF NOT EXISTS owner_agent text;
ALTER TABLE lumibase_agent_goals ADD COLUMN IF NOT EXISTS dispatch_key text;
ALTER TABLE lumibase_agent_runs  ADD COLUMN IF NOT EXISTS principal_agent_scope text;

-- Liệt kê theo chủ sở hữu, đúng thứ tự keyset của §4.2.
CREATE INDEX IF NOT EXISTS agent_goals_site_owner_created_idx
  ON lumibase_agent_goals (site_id, owner_agent, created_at DESC, id DESC)
  WHERE owner_agent IS NOT NULL;
-- Tính duy nhất của dispatch key, tên miền theo owner (Req 5.4–5.5).
CREATE UNIQUE INDEX IF NOT EXISTS agent_goals_dispatch_key_unique
  ON lumibase_agent_goals (site_id, coalesce(owner_agent, ''), dispatch_key)
  WHERE dispatch_key IS NOT NULL;
-- Keyset của danh sách run theo site (admin). Thay thế cho sort trên heap.
CREATE INDEX IF NOT EXISTS agent_runs_site_created_idx
  ON lumibase_agent_runs (site_id, created_at DESC, id DESC);
```

Ghi chú:

- `CHECK` là lớp thứ hai cho Req 6.3: một dòng publishable hoặc phạm vi tổ chức không thể mang `agent_scope` dù code ứng dụng sai. Tiền tố publishable là `PUBLISHABLE_TOKEN_PREFIX = 'lbk_pub_'` (`packages/contracts/src/token-prefix.ts:2`).
- `CREATE INDEX` không `CONCURRENTLY`: migration runner áp mọi migration đang chờ trong **một** transaction (ghi tại `packages/database/drizzle/0080_identity_pools.sql:50-53`). `lumibase_agent_runs` có thể lớn → khoá ghi trong lúc tạo index, nêu trong upgrade note (§10).
- `'' ` không phải scope hợp lệ (mẫu yêu cầu ≥ 3 ký tự) nên `coalesce(owner_agent, '')` không trộn admin với scoped key nào.
- Không bảng mới ⇒ không dòng mới trong `rls-policies.sql`; ba bảng đều đã có `site_id`. `lumibase_agent_goals`, `_runs`, `_tool_calls` hiện **không** có trong mảng `tables` của `packages/database/migrations/rls-policies.sql:86` (chỉ `lumibase_agent_tool_secrets`, `:172`) — đó là khoảng trống B127/E12 có từ trước. Spec này không dựa vào RLS cho các bảng đó: mọi câu lệnh mang `site_id` tường minh và có test hai site. Thêm chúng vào RLS là việc của E12; ghi một dòng backlog để không ai tưởng E03 đã phủ.
- Run thuộc scoped key được xác định qua **join với goal** (`runs.goal_id` là `NOT NULL`, `ai.ts:252-254`), không chép `owner_agent` sang run. Lý do: run được insert ở ba nơi (`agent-run-service.ts:377`, `:1056`, và dispatch); một cột chép sẽ phải nhớ ở cả ba. `principal_agent_scope` thì ngược lại, **cố ý** là cột mà quên đặt ⇒ null ⇒ từ chối trả output (fail closed).

### 3.2 Kiểu

```ts
// services/agent-scoped-credential.ts
export const AGENT_SCOPE_PATTERN = /^[a-z][a-z0-9_-]{2,47}$/;
export const agentNameForScope = (scope: string) => `ext:${scope}`;

export type RunAccess =
  | { kind: 'admin' }
  | { kind: 'agent'; scope: string; apiKeyId: string };

// packages/contracts/src/agent-runs.ts (rút gọn)
export const RUN_RESULT_SCHEMA_VERSIONS = [1] as const;
export const RUN_PAGE = { defaultLimit: 50, maxLimit: 200 } as const;
export const RUN_OUTPUT_MAX_BYTES = 64 * 1024;
export const AGENT_SCOPED_MAX_ACTIVE_RUNS = 20;
```

### 3.3 Snapshot principal

`apiKeySnapshot` (`middleware/auth.ts:70-84`) thêm `agentScope: row.agentScope ?? null`. Đây là **nguồn duy nhất** của scope trên request path: đọc từ dòng DB mà `withAuth` vừa tra bằng token hash (`auth.ts:343-349`), không từ header, không từ `metadata`.

`agentScopeOf(auth)` trả scope chỉ khi **tất cả** đúng, ngược lại `null`:

```ts
auth?.type === 'api_key' && typeof auth.apiKeyId === 'string'
&& auth.apiKey?.scope === 'site'
&& !isPublishablePrefix(auth.apiKey?.prefix)
&& typeof auth.apiKey?.agentScope === 'string' && AGENT_SCOPE_PATTERN.test(auth.apiKey.agentScope)
&& !auth.userId
```

### 3.4 Vì sao `ext:<scope>`

`agentName` của run là đầu vào của autonomy (`ai-harness.ts:3660`: `agentRole = envelope.agentName ?? run.agentName`) và kill switch theo role (`:3397`). Nếu scoped key đặt được tên `translator`, run của nó thừa hưởng mức autonomy đã *kiếm được* của role đó và bỏ qua approval. Tên role không thể chứa `:` (`routes/agent.ts:231`), nên `ext:<scope>` không trùng role nào **theo cấu trúc**, không cần phép kiểm lúc chạy và không hỏng khi ai đó tạo role sau. `metricAgent` gộp mọi tên lạ thành `custom` (`services/agent-metrics.ts:225-227`) nên không nổ cardinality.

**[Giả định]** không nơi nào validate `agent_name` theo mẫu không có `:`. Task 6 có test nộp goal bằng scoped key chạy hết worker để bắt.

## 4. API

Mọi response theo `{ data, meta? }` / `{ errors: [...] }`.

### 4.1 `GET /api/v1/agent/runs/:id` → `RunSummary`

```json
{ "data": {
  "id": "run_8sK…", "goalId": "goal_1aB…", "agentName": "ext:orchestra",
  "status": "succeeded", "stopReason": "completed", "risk": "safe",
  "error": null, "retryOfRunId": null,
  "provider": "anthropic", "model": "…",
  "createdAt": "2026-12-24T08:00:00.123Z", "startedAt": "…", "finishedAt": "…", "updatedAt": "…",
  "terminal": true,
  "counts": { "toolCalls": 1, "pendingApprovals": 0, "pendingQuestions": 0 }
} }
```

`stopReason` = `metrics.stopReason ?? null`. `terminal` = status ∉ `IN_FLIGHT_RUN_STATES` (`agent-run-service.ts:229`). `RunSummary` **không** trả `metrics` thô và `budget` cho scoped key (metrics chứa `requestId`, `mcp.principal`, `approvedBy`); admin nhận thêm `metrics` và `budget`.

### 4.2 `GET /api/v1/agent/runs`

Query: `goalId`, `status` (lặp lại), `stopReason`, `limit`, `cursor`.

```
GET /api/v1/agent/runs?goalId=goal_1aB&status=failed&status=cancelled&limit=2
→ { "data": [ …dòng run… ], "meta": { "nextCursor": "eyJ2IjoxLCJpZCI6InJ1bl8uLi4ifQ", "limit": 2 } }
```

`data` là dòng `lumibase_agent_runs` nguyên dạng cho admin (giữ tương thích, Req 1.5) và `RunSummary` cho scoped key.

**Cursor.** Opaque, base64url của `{ "v": 1, "id": "<id dòng cuối>" }`. Vị trí **không** được serialize; server so bằng chính dòng đó:

```sql
WHERE r.site_id = $site
  AND (r.created_at, r.id) < (
        SELECT c.created_at, c.id FROM lumibase_agent_runs c
        JOIN lumibase_agent_goals cg ON cg.id = c.goal_id          -- chỉ khi access.kind = 'agent'
        WHERE c.id = $cursorId AND c.site_id = $site
          AND cg.owner_agent = $scope )                             -- chỉ khi access.kind = 'agent'
ORDER BY r.created_at DESC, r.id DESC
LIMIT $limit + 1
```

- Cột `created_at` là `timestamp` độ chính xác micro giây; `Date` của JS chỉ giữ mili giây. Serialize thời gian vào cursor sẽ bỏ sót hoặc lặp dòng trong cùng mili giây — đúng lỗi mà `mcp-stream.ts:189-194` phải vá. So bằng subquery giữ nguyên độ chính xác và không cần mã hoá gì.
- Thứ tự `(created_at, id)` toàn phần ⇒ Req 1.3. Run mới có `created_at` lớn hơn nên không chen vào phần chưa duyệt.
- Trước khi chạy truy vấn chính, service tra dòng cursor với cùng điều kiện; không thấy ⇒ `400 INVALID_CURSOR`. Vì điều kiện gồm cả `owner_agent`, id của run người khác và id không tồn tại cho cùng kết quả (Req 1.4) — cursor không thành oracle.
- Dòng cursor bị xoá (goal bị xoá cascade) ⇒ `INVALID_CURSOR`; client duyệt lại từ đầu. Chấp nhận: xoá goal là thao tác hiếm của admin.
- `nextCursor` có khi truy vấn trả `limit + 1` dòng.

`stopReason` lọc bằng `metrics->>'stopReason' = $1`. Không index: bộ lọc này luôn đi kèm `site_id` và thường kèm `status=failed`; **[Giả định]** đủ nhanh ở quy mô hiện tại, không đo.

### 4.3 `GET /api/v1/agent/runs/:id/result` → `RunResultV1`

```json
{ "data": {
  "schemaVersion": 1,
  "complete": true,
  "run": { "…RunSummary…" },
  "goal": { "id": "goal_1aB…", "title": "Translate post 42", "status": "in_progress",
            "dispatchKey": "orch-7f3a…", "successCriteria": { } },
  "toolCalls": [ {
      "id": "tc_…", "toolName": "updateItem", "status": "executed", "risk": "safe",
      "input":  { "collection": "posts", "id": "42", "data": { "title": "…" } },
      "output": { "item": { "id": "42", "title": "…" } },
      "outputWithheld": null,
      "error": null, "approvalId": null, "latencyMs": 812,
      "createdAt": "…", "finishedAt": "…" } ],
  "approvals": [ { "id": "apr_…", "kind": "approval", "status": "approved",
                   "createdAt": "…", "expiresAt": null, "decidedAt": "…" } ],
  "questions": [],
  "artifacts": [ { "id": "art_…", "type": "schema_diff", "title": "…", "status": "draft",
                   "hash": "…", "version": 1, "content": { }, "contentWithheld": null } ],
  "usage": {
    "metered":  { "source": "meter", "modelCalls": 2, "inputTokens": 1840, "outputTokens": 311, "unreportedCalls": 0 },
    "reported": { "source": "skill_report", "tokens": 2151, "usd": 0.0123 }
  },
  "truncated": { "toolCalls": false, "artifacts": false }
} }
```

- `toolCalls` sắp `(created_at asc, id asc)` trên index `agent_tool_calls_run_created_idx` (`ai.ts:419`), `LIMIT 201`.
- `questions` là các dòng `agent_approvals` có `kind = QUESTION_KIND`; `approvals` là phần còn lại (cùng cách tách với `routes/agent.ts:913-921`).
- `usage.reported` cộng các số trong `cost` của tool call (cùng khoá mà `skillUsage` ghi); bỏ `usageSource`.
- `usage.metered` = `metrics.usage` nếu `source === 'meter'`, ngược lại `null`.
- Quy tắc che cho từng principal: §8.
- `?schemaVersion=1` (mặc định: mới nhất). Dispatch theo version là một `switch` trong service; v1 là nhánh duy nhất.

### 4.4 Goals

`GET /api/v1/agent/goals/:id` → `{ data: { …goal…, latestRun: RunSummary | null } }`. Với scoped key, goal trả: `id, title, description, status, priority, successCriteria, dispatchKey, createdAt, updatedAt` (không `metadata`, không `createdBy`, không cột lease).

`GET /api/v1/agent/goals?dispatchKey=…` — cursor cùng cơ chế §4.2 trên `(created_at, id)` của goal.

`POST /api/v1/agent/goals` thêm `dispatchKey`:

```json
POST /api/v1/agent/goals
{ "title": "Translate post 42", "execution": "async", "dispatchKey": "orch-7f3a9c21",
  "task": { "skillName": "updateItem", "arguments": { "collection": "posts", "id": "42", "data": { } } } }

→ 202 { "data": { "goal": { }, "runId": "run_8sK…", "status": "queued" } }
→ 200 { "data": { "goal": { }, "runId": "run_8sK…", "status": "succeeded", "replayed": true } }   // gọi lại
→ 409 { "errors": [ { "code": "DISPATCH_KEY_CONFLICT", "message": "…" } ] }                        // thân khác
```

Dấu vân tay: SHA-256 của JSON chuẩn hoá (khoá sắp xếp) của **toàn bộ thân đã parse trừ `dispatchKey`**, sau khi ép `assigneeAgent`/`source` cho scoped key (C2). Lưu ở `goal.metadata.dispatchFingerprint`. Giá trị lấy **trước** `maskSecrets` để hai yêu cầu chỉ khác ở một giá trị bí mật không bị coi là trùng; chỉ hash được lưu. Vì hash tính trên giá trị chưa mask, nó cho phép đoán offline một bí mật ngắn ⇒ `dispatchFingerprint` bị gỡ khỏi `metadata` trong **mọi** response, kể cả cho admin.

Luồng: (1) tra `(site, owner, dispatchKey)`; có ⇒ so vân tay ⇒ replay hoặc 409. (2) không có ⇒ đi luồng tạo hiện tại (`routes/agent.ts:156-175`, trong `quotaGateFor(...).admit`). **`admit` không bảo đảm transaction:** không có resolver thì `NO_QUOTA.admit` gọi `write(null)` (`platform/quota.ts:105`) và goal, run được ghi rời nhau. Vì vậy khi `tx` là null route tự mở `db.transaction` bọc `insertGoal` + `ensureRun` (C1). (3) lỗi khi ghi (đua: unique violation, hoặc giới hạn mà request thắng vừa làm đầy) ⇒ transaction rollback cả goal lẫn run ⇒ tra lại như (1), không thấy thì ném lại lỗi gốc — không phân loại lỗi theo tên constraint. Transaction riêng chỉ mở khi có dispatch key hoặc người gọi là scoped key; đường cũ của admin giữ nguyên; request thua bị unique index giữ chờ tới khi request thắng commit, nên lần tra lại luôn thấy cả goal lẫn run. `isUniqueViolation` đã có (`agent-run-service.ts:197`) — xuất nó ra dùng chung. Phải phân biệt vi phạm index dispatch key với `agent_runs_one_active_per_goal_idx` bằng tên constraint.

`runId` khi replay = run mới nhất của goal theo `(created_at desc, id desc)`, kèm `status` và `stopReason` của run đó. Replay một goal mà lần enqueue đầu hỏng trả run `failed` / `stopReason: 'enqueue_failed'` (C4): run đó chắc chắn chưa thực thi (claim cần `queued`), scoped key không retry được, nên message và docs bảo nộp lại với dispatch key mới.

### 4.5 `GET /api/v1/agent/run-contract`

```json
{ "data": {
  "contractVersion": 1,
  "resultSchemaVersions": [1],
  "limits": { "pageDefault": 50, "pageMax": 200, "outputMaxBytes": 65536,
              "resultToolCalls": 200, "scopedMaxActiveRuns": 20 },
  "scopedCredentials": { "flag": "agent-runs.scoped-credentials", "enabled": true },
  "principal": { "kind": "agent", "agentScope": "orchestra", "agentName": "ext:orchestra" },
  "checks": [
    { "id": "migration", "ok": true },
    { "id": "queue", "ok": true },
    { "id": "scoped-credentials-flag", "ok": true } ]
} }
```

- `migration`: đọc `information_schema.columns` cho cả bốn cột của §3.1; thiếu cột nào ⇒ `ok: false, code: 'MIGRATION_PENDING'` (C14: không ném lỗi, kiểm đủ). Chỉ phiên người thấy được check này ở trạng thái thiếu cột, vì `withAuth` đọc mọi cột của `lumibase_api_keys` (`middleware/auth.ts:346`) và hỏng trước với mọi API key.
- `queue`: `queue && queue.supportsQueue?.(AGENT_RUNS_QUEUE) !== false` (cùng phép kiểm `routes/agent.ts:127`) ⇒ sai thì `code: 'ASYNC_UNAVAILABLE'`.
- Chỉ đọc, không tạo dòng nào. Đây là phép "Verify" và "Preflight" của hợp đồng operability; E01 đọc nó cho mục catalog `agent-runs`.

### 4.6 `POST /api/v1/agent/runs/:id/settle` (Req 11)

Một transaction: khoá dòng run (`FOR UPDATE`), yêu cầu status ∉ in-flight, `UPDATE agent_tool_calls SET status='failed', error='settled_by_operator', finished_at=now() WHERE site_id AND run_id AND status='running'`, `metrics || {"outcomeUnknown": false, "settledAt": …}`, insert `activity` `agent_run.settled` (mẫu `agent-run-service.ts:1100-1113`). Trả `{ data: { runId, settledToolCalls: n } }`. Sau đó `hasUnknownExecution` (`:464-469`) trả false và `retry` đi tiếp.

Vì sao `outcomeUnknown: false` chứ không xoá khoá: `hasUnknownExecution` kiểm `=== true`; ghi `false` để lại dấu vết rằng đã từng không rõ.

### 4.7 Skill (Req 12.3)

`agentRunSkills(context)` theo đúng mẫu `backendTemplateSkills` (`services/backend-templates/agent-tools.ts:92`):

| Skill | `requiredCapabilities` | `service` | Gọi |
|---|---|---|---|
| `getAgentRun` `{ runId, includeResult? }` | `['items:read']` | `agent` | `AgentRunReadService.getRun` / `.runResult` |
| `listAgentRuns` `{ goalId?, status?, limit?, cursor? }` | `['items:read']` | `agent` | `.listRuns` |

`context: { access(): Promise<RunAccess | null>, read: AgentRunReadService } | undefined`. Transport dựng `access` bằng `runAccessFor(c)`; `null` ⇒ `SkillError('FORBIDDEN')`; `context` undefined (worker, approval) ⇒ `NOT_CONFIGURED`. Vì `runAccessFor` trả `null` cho mọi principal không phải admin và không phải scoped key hợp lệ (§5.3), skill không yếu hơn REST: một editor có `items:read` gọi được skill nhưng nhận `FORBIDDEN`.

`items:read` được chọn vì nó là capability thấp nhất mà một key có role nội dung mang (`effective-capability-service.ts:180-185`); cổng thật là `access()`.

**Cảnh báo ghi trong docs:** mọi `tools/call` đi qua `harness.execute` → `ensureRun` (`ai-harness.ts:3446`) tạo một goal transient + một run. Poll bằng MCP tool sẽ sinh một run mỗi lần poll và tính vào quota `agent.runs`. Poll dùng REST; skill để tra cứu lẻ.

## 5. Phân quyền

### 5.1 Allow-list của scoped key

```ts
export const AGENT_SCOPED_ROUTES = [
  { method: 'POST', pattern: /^\/api\/v1\/agent\/goals$/,                      op: 'goal.submit' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/goals$/,                      op: 'goal.list' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/goals\/[A-Za-z0-9_-]{1,64}$/, op: 'goal.read' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/runs$/,                       op: 'run.list' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}$/,  op: 'run.read' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}\/result$/, op: 'run.result' },
  { method: 'POST', pattern: /^\/api\/v1\/agent\/runs\/[A-Za-z0-9_-]{1,64}\/cancel$/, op: 'run.cancel' },
  { method: 'GET',  pattern: /^\/api\/v1\/agent\/run-contract$/,               op: 'contract.read' },
] as const;
```

So trên `c.req.path` nguyên dạng, neo hai đầu. `/api/v1/agent/runs/` (có `/` cuối), `/api/v1/agent/runs/x/retry`, `HEAD`, `OPTIONS` không khớp. Mẫu id `[A-Za-z0-9_-]` loại `.`, `%`, `/`, nên không có đường `..` hay mã hoá.

**[Giả định]** Hono không chuẩn hoá `c.req.path` (decode `%2F`, gộp `//`) khác với cách router khớp route. Task 5 có test với `%2F`, `//`, `/.`, chữ hoa method.

### 5.2 `admitsAgentScopedRequest(c)`

```ts
export async function admitsAgentScopedRequest(c): Promise<boolean> {
  const auth = c.get('auth');
  const scope = agentScopeOf(auth);                       // §3.3
  if (!scope) return false;
  if (!matchAgentScopedRoute(c.req.method, c.req.path)) return false;
  if (c.get('access')?.admin === true) return false;      // Req 7.3
  try { return await isReleaseFlagEnabled(c, 'agent-runs.scoped-credentials'); }
  catch { return false; }                                  // fail closed
}
```

Thứ tự có chủ ý: ba phép kiểm rẻ, không I/O đi trước; flag (có thể đọc DB/cache, `release-flags/middleware.ts:35-51`) chỉ được đánh giá cho request đã là scoped key trên route hợp lệ. Request thường không tốn thêm gì.

`c.get('access')` đã có cho API key trước khi tới hai guard: `withSiteMembership` gọi `attachAccessBundle` cho `auth.type === 'api_key'` (`middleware/site-membership.ts:59-62`). **[Giả định]** `attachAccessBundle` luôn `c.set('access', …)` cho API key (chỉ đọc 25 dòng đầu của hàm). Vì thế `admin === true` chỉ là một trong hai lớp; lớp kia là §7.3 ở worker và Req 6.6 lúc gắn role. Task 5 có test "scoped key + role admin ⇒ bị từ chối ở guard".

Gọi ở hai nơi, mỗi nơi **một dòng**:

- `middleware/studio-access.ts`, ngay trước khối `if (!auth?.userId)` (`:124`), sau bức tường `frontend` (`:113-118`):
  `if (await admitsAgentScopedRequest(c)) return next();`
- `middleware/control-plane-access-guard.ts`, sau dòng org-key (`:55`), trước `isSelfIntrospection`:
  `if (await admitsAgentScopedRequest(c)) return next();`

Cả hai chỉ thêm đường **cho qua** cho một tập đóng; mọi nhánh từ chối giữ nguyên, nên Flag tắt ⇒ scoped key rơi đúng vào nhánh từ chối hiện có của API key site (Req 7.2).

Lưu ý `studio-access.ts:96`: request **không** tự nhận là Studio và path không thuộc Studio thì đi nhánh `enforceSessionTfa`; path `/api/v1/agent/*` luôn thuộc Studio nên luôn tới dòng admit. Không đổi gì cho content plane.

### 5.3 Cổng trong router và `runAccessFor`

Đầu `routes/agent.ts`, trước mọi route:

```ts
agentRouter.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (auth?.apiKey?.agentScope == null) return next();            // không phải scoped key: như cũ
  if (await admitsAgentScopedRequest(c)) return next();
  return c.json({ errors: [{ code: 'AGENT_SCOPE_FORBIDDEN', message: '…' }] }, 403);
});
```

Điều kiện vào cổng là "dòng key có `agent_scope`" (rộng), điều kiện ra là admission đầy đủ (hẹp): một scoped key sai dạng, có bundle admin, hoặc khi Flag tắt đều bị chặn ở đây dù guard ngoài có bị nới.

```ts
export async function runAccessFor(c): Promise<RunAccess | null> {
  const auth = c.get('auth');
  if (auth?.apiKey?.agentScope != null) {
    const scope = agentScopeOf(auth);
    return scope && (await admitsAgentScopedRequest(c)) ? { kind: 'agent', scope, apiKeyId: auth.apiKeyId! } : null;
  }
  return (await resolveRequestCapabilities(c)).controlPlaneAdmin ? { kind: 'admin' } : null;
}
```

Khi xây: bốn route có trước (`GET/POST /goals`, `GET /runs`, `POST /runs/:id/cancel`) không giải lại quyền admin cho principal không có scope mà để hai guard ngoài quyết định như trước (một test có sẵn ghim điều đó); chỉ principal mang `agent_scope` được quyết định trong handler. Ba route đọc mới dùng `runAccessFor` đầy đủ. Admission cũng từ chối khi `access` chưa được dựng, không chỉ khi `access.admin`. Chấp nhận cả hai.

Mọi handler mới và ba handler cũ được mở cho scoped key (`POST /goals`, `GET /goals`, `GET /runs`, `POST /runs/:id/cancel`) bắt đầu bằng `runAccessFor(c)`; `null` ⇒ `403 FORBIDDEN`. Một API key có cột `agent_scope` **không bao giờ** được coi là admin ở đây, kể cả key tổ chức (CHECK đã cấm, đây là lớp thứ hai).

Với MCP (`/api/v1/mcp` không phải control plane), `matchAgentScopedRoute` không khớp path ⇒ `admitsAgentScopedRequest` sai. Vì vậy skill dùng biến thể `runAccessForTransport(c)` = cùng logic nhưng bỏ phép khớp route (vẫn giữ `agentScopeOf`, không admin bundle, Flag bật). Hai hàm chia sẻ một hàm lõi `agentScopeAdmission(c, { requireRoute })`.

### 5.4 Ma trận

Ký hiệu: **A** = cho phép, lọc theo owner · **—** = từ chối (guard ngoài khi không có trong allow-list; `AGENT_SCOPE_FORBIDDEN` nếu lọt tới router) · Admin không đổi ở mọi dòng.

**Mọi tiền tố control plane** (`control-plane-access-guard.ts:9-44`):

| Tiền tố | Scoped key, Flag bật | Scoped key, Flag tắt |
|---|---|---|
| `/api/v1/access`, `/api-keys`, `/admin`, `/ai/automation`, `/cdc`, `/domains`, `/environments`, `/flows`, `/integrations/git`, `/locale-generation`, `/materialize`, `/openapi`, `/permissions` (trừ dòng dưới), `/policies`, `/roles`, `/settings`, `/system/upgrade`, `/teams`, `/users`, `/utils/cache` | — | — |
| `GET /api/v1/permissions/me` | như API key site hôm nay (`isSelfIntrospection`, `:97-99`; không đổi) | như hôm nay |
| `/api/v1/agent/*` | theo bảng dưới | — (tất cả) |

**Mọi route của `agentRouter`** (số dòng `routes/agent.ts`):

| Route | Dòng | Scoped key |
|---|---|---|
| `GET /goals` | 86 | **A** |
| `POST /goals` | 98 | **A** (chỉ `async`, ép owner/assignee/source) |
| `GET /goals/:id` | mới | **A** |
| `GET /runs` | 655 | **A** |
| `GET /runs/:id` | mới | **A** |
| `GET /runs/:id/result` | mới | **A** (output theo §8) |
| `POST /runs/:id/cancel` | 643 | **A** |
| `GET /run-contract` | mới | **A** |
| `POST /runs/:id/retry` | 689 | — |
| `POST /runs/:id/settle` | mới | — (và mọi API key: `HUMAN_REQUIRED`) |
| `GET/POST/PATCH/DELETE /roles…` | 239–285 | — |
| `POST /goals/:id/decompose`, `/settle` | 317, 338 | — |
| `GET /autonomy`, `/autonomy/promotions`, `POST …/check`, `…/decide` | 354–394 | — |
| `GET/POST /constitution…` | 430–512 | — |
| `GET/POST /kill-switch…` | 545–580 | — |
| `GET /staged`, `POST /staged/:id/veto` | 616, 622 | — |
| `GET /receipts`, `/receipts/export`, `GET/PUT /receipts/alerts` | 739–772 | — |
| `GET /tools` | 785 | — |
| `GET/PUT/DELETE /tool-secrets…` | 831–874 | — |
| `GET /approvals`, `POST /approvals/:id/agent-decide`, `/decide`, `/reopen` | 894, 1064, 1143, 1325 | — |
| `GET /questions`, `/questions/:id`, `POST /questions/:id/answer` | 987–1012 | — |
| `GET/POST /artifacts`, `POST /artifacts/:id/evaluate`, `/publish`, `/rollback` | 1443–1479 | — |
| `GET/POST /memory` | 1492, 1497 | — |
| `POST /generate-app` | 1506 | — |

Test của Req 7.6 dựng bảng này từ mã nguồn (regex trên `agentRouter\.(get|post|put|patch|delete|all)\('…'`), không chép tay: route thứ 49 xuất hiện mà không nằm trong `AGENT_SCOPED_ROUTES` lẫn danh sách "từ chối đã biết" ⇒ đỏ.

`/goals/:id/settle` (planner, `:338`) và `/runs/:id/settle` (mới) trùng động từ nhưng khác tài nguyên; allow-list neo theo path đầy đủ nên không lẫn.

## 6. Usage do Core đo (Req 4)

```ts
// services/agent-run-usage-meter.ts
export function meterLLM(llm: ConfiguredLLM | null): { llm: ConfiguredLLM | null; read(): MeteredUsage } {
  const usage = { source: 'meter' as const, modelCalls: 0, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 };
  if (!llm) return { llm, read: () => ({ ...usage }) };
  const provider: LLMProvider = { chat: async (messages, options) => {
    const response = await llm.provider.chat(messages, options);
    usage.modelCalls += 1;
    if (response.usage) { usage.inputTokens += response.usage.inputTokens ?? 0; usage.outputTokens += response.usage.outputTokens ?? 0; }
    else usage.unreportedCalls += 1;
    return response;
  } };
  return { llm: { ...llm, provider }, read: () => ({ ...usage }) };
}
```

Worker (`services/agent-run-worker.ts`): bọc kết quả `resolveBudgetedConfiguredLLM(...)` trước khi đưa vào `new AISecureHarness({ llm })`; trong `finally` của `executeAgentRunJob` gọi `runService.recordMeteredUsage(runId, meter.read())`:

```sql
UPDATE lumibase_agent_runs
SET metrics = coalesce(metrics, '{}'::jsonb) || jsonb_build_object('usage', $usage::jsonb)
WHERE site_id = $1 AND id = $2
```

- Không chạm `status`, không chạm `updated_at` có điều kiện: ghi được cả khi run đã `awaiting_approval` (phần đã tiêu trước khi park vẫn được ghi).
- `LLMResponse.usage` là thứ provider adapter đọc từ response HTTP (`services/llm-provider.ts:228-231`), không qua skill. Skill chỉ nhận `ConfiguredLLM`, không có đường ghi vào closure của meter ⇒ Req 4.3.
- Lời gọi ném lỗi không được đếm (không có số để đếm). Ghi trong docs như giới hạn đã biết.
- `cancelRun` ghi đè nguyên `metrics` bằng bản đọc trước đó (`agent-run-service.ts:821-829`), nên thứ tự đọc(cancel) → ghi(meter) → ghi(cancel) làm mất lần ghi ở giữa (bản đầu của mục này kết luận sai). Cách xử lý đã chốt khi xây (C8 rút lại: đổi `cancelRun` sang merge làm đỏ ba test có sẵn dùng DB giả): meter **ghi tổng sau mỗi lời gọi model** và ghi lại lần cuối trong `finally`, nên một lệnh huỷ chỉ có thể ghi đè bằng một tổng nó vừa đọc. Cửa sổ còn lại (lệnh huỷ đọc trước lời gọi model cuối và ghi sau `finally`, trên một run vẫn in-flight) chỉ có với run đã park và một lệnh huỷ kéo dài qua cả phần thực thi còn lại; chấp nhận.
- Ghi số không ngay trước khi thực thi: `metered` khác null nghĩa là "đã đo", kể cả khi không gọi model, và một lần poll không thể thấy `complete: true` kèm `metered: null`.
- `meterLLM` nằm trong `services/llm-provider.ts` (tripwire `generation-quota.wiring.test.ts` ghim danh sách file được gọi model), không phải file riêng như bảng §2 ghi lúc đầu.

Ghi nhận từ vòng 1: scoped key gọi `/api/v1/mcp` chạy dưới tên `lumibase-copilot` như mọi API key, nên đóng băng role `ext:<scope>` không dừng đường đó — runbook ghi: muốn dừng mọi đường thì thu hồi key.

**Phạm vi đo, nói thẳng:** chỉ run đi qua worker `agent-runs`. Phần thực thi **sau khi người duyệt** chạy trong request `decide` (`routes/agent.ts:1143…`, vùng của E02) không qua worker ⇒ token ở đoạn đó không vào `metered`. Payload vẫn trung thực: `metered` phản ánh phần đã đo, `reported` giữ lời skill. Đo đoạn resume là mục dưới vạch cắt (tasks S11) và cần thống nhất vùng dòng với E02.

Embedding và MT không qua `ConfiguredLLM.provider.chat` ⇒ không được đo. Ngoài phạm vi; ghi trong docs.

## 7. Hành vi khi lỗi và khi đồng thời

### 7.1 Nộp goal bởi scoped key

Trong handler `POST /goals`, sau `runAccessFor`:

1. `kind === 'agent'`: `execution !== 'async'` ⇒ `400 AGENT_SCOPE_ASYNC_ONLY`. Ghi đè `assigneeAgent = agentNameForScope(scope)`, `source = 'api'`. `budget` chỉ nhận `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs`; khoá khác ⇒ `400 VALIDATION` (C5): harness đọc `budget.maxPublishesPerHour` làm trần publish tự động (`ai-harness.ts:3274`) và `budget.vetoWindowMs` làm độ dài cửa sổ veto (`:3695`), tức một client tự nới phanh của chính nó một khi `ext:<scope>` được nâng lên L3/L4.
2. Thứ tự kiểm (C3): validate → **tra dispatch key (replay/409)** → freeze → queue → đếm in-flight của scope (§7.4, `429`) → ghi. Replay chỉ đọc nên chạy được cả khi site đóng băng; run của chính yêu cầu gốc không được phép làm lần gọi lại nhận `429`.
3. `insertGoal` thêm `ownerAgent`, `dispatchKey`; `ensureRun` nhận `principalAgentScope: scope` (field mới của `AgentRunEnvelope`, ghi vào cột trong `createRun`, `agent-run-service.ts:376-392`).
4. Payload job giữ `principal: principalRefFromAuth(auth, siteId)` như hiện tại (`routes/agent.ts:187`) — worker tự giải lại quyền của key.

Vì sao cấm `sync`: nhánh sync chỉ insert một goal `open` không có run (`routes/agent.ts:202-203`); không gì thực thi nó, và một goal mồ côi mang `owner_agent` chỉ là rác mà scoped key tạo được không giới hạn.

### 7.2 Cancel

`cancelRun(runId, reason, access?)`: khi `access.kind === 'agent'`, cả lần đọc (`getRun`) lẫn `UPDATE … WHERE` (`agent-run-service.ts:827-836`) thêm

```sql
AND EXISTS (SELECT 1 FROM lumibase_agent_goals g
            WHERE g.id = lumibase_agent_runs.goal_id AND g.site_id = $site AND g.owner_agent = $scope)
```

Khi xây, điều kiện owner chỉ đặt trong `UPDATE` (ở lần đọc nó không đổi hành vi quan sát được nào); chấp nhận. Điều kiện nằm trong câu ghi, không chỉ ở lần đọc trước: đúng bài học #584 F1 đã ghi tại `:818-821`. Lý do huỷ: `cancelled_by_agent` (thêm vào `metricReason`? Không — để nó rơi vào `other`; tránh sửa `agent-metrics.ts`).

Cancel của scoped key đóng question đang mở của run (`closeOpenQuestionsForRun`, `:849-850`) như cancel của admin: đó là question của chính run đó.

### 7.3 Scoped key không bao giờ giải ra quyền admin (Req 9.6)

Một chỗ, trong `EffectiveCapabilityService.resolveApiKey` (`services/effective-capability-service.ts:356-427`): truy vấn dòng key đọc thêm `agent_scope`; khi khác null và bundle giải ra là admin ⇒ `deny(principal, 'AGENT_SCOPE_ADMIN_FORBIDDEN', …)` (thêm mã vào `CapabilityDenialCode`).

Vì sao ở resolver chứ không ở worker (C6, thay bản đầu của mục này): run park rồi được duyệt thực thi trong request `decide`, không qua worker; `executeApproved` giải quyền người yêu cầu qua `resolveApprovalRequester` (`ai-harness.ts:4607`) → cùng resolver. Đặt ở resolver thì worker, thực thi sau duyệt, MCP và chat cùng được phủ, và worker không cần code thêm: `failRun` đã ghi `capabilities_denied` kèm `code` của resolver.

Cửa sổ nó đóng: role hoặc policy đã gắn vào key bị **sửa thành admin sau khi gắn** (Req 6.6 chỉ chặn lúc gắn), giữa lúc nộp và lúc thực thi. Không có phép này, run sẽ chạy mọi skill đọc của control plane và output quay về key qua result payload.

`access.admin` trong admission (§5.2) vẫn giữ: request path của tám route không gọi resolver.

### 7.4 Giới hạn in-flight

> Khi xây: vì goal + run đã nằm trong một transaction (C1), phép đếm chạy dưới `pg_advisory_xact_lock` theo `(site, scope)` và giới hạn là **chính xác**, không còn "mềm". Đoạn dưới mô tả bản đầu.

`SELECT count(*) FROM agent_runs r JOIN agent_goals g … WHERE r.site_id AND g.owner_agent = $scope AND r.status IN (in-flight)`; ≥ 20 ⇒ 429. Đếm rồi ghi, không khoá: N request đồng thời có thể vượt tối đa N−1. Chấp nhận vì (a) đây là phanh chống ngập, không phải hạn ngạch tính tiền; (b) hạn ngạch thật `agent.runs` vẫn được `quotaGateFor(...).admit` kiểm dưới khoá (`routes/agent.ts:160-175`); (c) rate limit theo request vẫn chạy trước (`withRateLimit`, `index.ts:364`).

### 7.5 Đọc trong lúc run đang chạy

`runResult` chạy bốn `SELECT` không transaction. Run có thể kết thúc giữa chừng ⇒ payload có `complete: false` nhưng tool call cuối đã `executed`. Không sai: client poll lại khi `complete` là false. Thứ tự đọc: **run đọc cuối cùng**, để `complete: true` không bao giờ đi kèm một danh sách tool call cũ hơn nó.

### 7.6 Xoá và cascade

Xoá key (`ON DELETE` của `api_keys`) không xoá goal/run: `owner_agent` là chuỗi, không FK. Có chủ ý — lịch sử run sống lâu hơn một key, và key mới cùng scope đọc lại được (§11.1). Xoá site cascade mọi thứ như hiện tại.

## 8. Scoped key đọc được gì — quyết định che dữ liệu

**Quy tắc:** scoped key nhận `input`/`output`/`artifact.content` của một tool call **khi và chỉ khi** run đó có `principal_agent_scope = scope` của key. Mọi trường hợp khác: `null` + `outputWithheld`.

**Phát biểu chính xác (sửa sau khi xây S7):** output của một run own-executed là thứ **chính key đó nhận được khi gọi cùng skill qua MCP hoặc cùng thao tác qua content API**. Payload không rộng hơn các đường đó, và cũng không hẹp hơn: nó không áp thêm một lớp read mask nào của riêng mình lên giá trị mà skill trả về. Các câu "output ⊆ thứ key đọc được" bên dưới phải đọc theo nghĩa này.

**Lập luận.** Một run own-executed chạy với `ItemService` ràng vào permission context của chính key (`agent-run-worker.ts`: `itemServiceForPrincipal(itemDeps, capabilities.permissionContext)`, và từ chối chạy nếu thiếu context — mã `PERMISSION_CONTEXT_MISSING`). Row rule và field mask đã áp lúc tạo ra output, nên output ⊆ thứ key tự đọc được bằng content API tại thời điểm thực thi. Trả lại nó không nới quyền.

Ba chỗ lập luận đó **không** tự đúng, và cách xử lý:

| Trường hợp | Vì sao output có thể vượt quyền của key | Xử lý |
|---|---|---|
| Admin retry owned run (C8) | Run retry chạy bằng quyền người retry | Dòng run retry không có `principal_agent_scope` (insert tại `agent-run-service.ts:1056` không đặt cột) ⇒ withheld. Không cần code thêm; có test |
| Run park rồi người duyệt, thực thi trong request `decide` | Thực thi là requester ∩ decider | Việc ràng vào permission context của requester (`scopeToRequester`, `reboundItemService`, `ai-harness.ts:4450`, `:4478`) chỉ được implementer xác nhận cho **core skill** ghi qua `ItemService` (C10). Quy tắc: với scoped key, tool call có `approval_id` khác null chỉ trả input/output khi `toolName` thuộc danh sách tên core skill (lấy từ registry core, không gồm external/extension tool); tên khác, kể cả tên không còn tồn tại ⇒ `outputWithheld: 'approved_non_core_tool'`. Core skill đã duyệt vẫn trả output vì đó là đường ghi chính của orchestrator; test S7.4 vẫn kiểm nó |
| Quyền của key bị thu hẹp **sau** khi run chạy | Output cũ phản ánh quyền cũ | Rủi ro còn lại, chấp nhận: admin thu hồi key là chặn mọi lần đọc. Không kiểm lại từng field lúc đọc được (output không mang nguồn gốc field). Ghi trong threat model T9 |

Lớp phụ, áp cho **mọi** người đọc:

- `maskSecrets` lần nữa lúc đọc (idempotent; bắt dòng ghi trước một lần mở rộng `SECRET_KEY_RE`).
- Giới hạn 64 KiB cho mỗi `input`, `output` và `artifact.content` (C9); 200 tool call mỗi payload.
- `run.metrics` thô không tới scoped key.

Thứ scoped key **không bao giờ** nhận, kể cả với own-executed run: `decisionReason`, `decidedBy`, `requestedByPrincipal` của approval; nội dung câu trả lời của question; `goal.metadata`; `createdBy`.

Về "dữ liệu đã giải mã": **[Giả định]** `ItemService` trả giá trị đã giải mã của field mã hoá cho principal có quyền đọc field đó, và che với principal không có. Quy tắc trên không phụ thuộc giả định này đúng hay sai theo hướng nào — nó chỉ khẳng định output không rộng hơn thứ key đã được cấp. Admin đọc payload nhận output như đã lưu (đã mask theo khoá); admin vốn đọc được bảng này qua DB và qua content API.

## 9. Mô hình đe doạ

| # | Đe doạ | Biện pháp | Test (mutation: bỏ gì thì đỏ) |
|---|---|---|---|
| T1 | Scoped key đọc/huỷ run của agent khác hoặc của người bằng cách đoán id | Lọc `owner_agent` trong SQL (§4.2, §7.2); 404/409 đồng dạng | Bỏ `owner_agent` khỏi `getRun` / khỏi `WHERE` của cancel |
| T2 | Scoped key trùng tên với `assignee_agent` của goal cũ (`lumibase-copilot`) để thừa hưởng lịch sử | Sở hữu là cột `owner_agent` riêng, null với mọi goal không do scoped key tạo; không suy từ `assignee_agent` | Đổi điều kiện sang `assignee_agent` |
| T3 | Scoped key thừa hưởng autonomy của một agent role | Tiền tố `ext:` (§3.4) | Bỏ `agentNameForScope`, đặt scope = `translator` có grant L4 |
| T4 | Leo quyền sang route control plane khác | Allow-list neo chính xác; cổng 2; test liệt kê route | Đổi một regex sang tiền tố; xoá cổng 2 rồi nới guard |
| T5 | Người tạo key tự nâng thành scoped key qua `metadata` | Scope là cột; snapshot đọc cột | Cho `agentScopeOf` đọc `metadata.agentScope` |
| T6 | Chéo tenant: id của site B, hoặc token của A kèm header B | `site_id` trong mọi câu; `withAuth` từ chối site lệch (`auth.ts:357-363`) | Bỏ `site_id` khỏi truy vấn cursor / result |
| T7 | Flag tắt nhưng key vẫn vào | Admission đọc flag sau cùng, lỗi ⇒ false; cổng 2 dùng cùng admission | Bỏ dòng flag |
| T8 | Key bị thu hồi/hết hạn | `withAuth` (`auth.ts:364-377`); worker giải lại (`resolveApiKey`, `effective-capability-service.ts:377-385`) | Có sẵn; thêm test hợp đồng cho route mới |
| T9 | Output chứa dữ liệu vượt quyền key | §8 | Bỏ so `principal_agent_scope`; test admin-retry |
| T10 | Scoped key có bundle admin đọc dữ liệu control plane qua skill | Req 6.6 lúc gắn role/policy; `access.admin` ở admission; §7.3 ở resolver (phủ worker, duyệt, MCP, chat) | Bỏ từng lớp, mỗi lớp một test |
| T11 | Ngập queue / tiêu ngân sách model | Giới hạn 20 in-flight; quota `agent.runs`; generation budget theo principal (`generationBudgetForJob`, worker) ; kill switch | Bỏ phép đếm |
| T12 | Dùng dispatch key để dò goal của agent khác | Tên miền theo owner trong unique index và trong truy vấn tra | Bỏ `owner` khỏi truy vấn tra |
| T13 | Cursor làm oracle tồn tại | Tra cursor với cùng phạm vi; một mã lỗi | Bỏ `owner_agent` khỏi truy vấn cursor |
| T14 | Nội dung do agent/skill sinh ra trong `output` chứa chỉ thị cho orchestrator | Docs: payload là **dữ liệu không tin cậy**; Core không diễn giải | — (tài liệu) |
| T15 | Scoped key gọi skill control plane qua `task.skillName` | Capability của key chỉ sinh từ bundle quyền nội dung (`capabilitiesFromPermissionBundle`, `:194-229`): không `access:*`, `config:*`; skill nguy hiểm park chờ người; T10 chặn bundle admin | Test nộp `createApiKey` ⇒ run `denied` |
| T16 | Agent tự mở Flag cho mình | Flag là `siteToggle` qua route flags (admin); D4: flag ghi của agent chỉ người đổi — E01 phải đưa `agent-runs.scoped-credentials` vào danh sách người-đổi-thôi | Ghi chú tích hợp cho E01 |
| T17 | `settle` bị một agent dùng để mở khoá retry | Chỉ phiên người (`approvalDeciderFromAuth`, `services/governed-capabilities.ts:230-243`) | Cho API key gọi |
| T19 | Scoped key tự nới trần publish / rút ngắn cửa sổ veto qua `budget` | Allow-list khoá `budget` (§7.1) | Bỏ allow-list |
| T18 | Lệch thời gian phản hồi giữa "không tồn tại" và "không phải của bạn" | Cùng một câu SQL có lọc; không có nhánh đọc-rồi-so | Xem code review; không đo |

Còn mở, nói rõ: `agent_scope` không phải bí mật và không phải định danh mạnh — hai key cùng scope là **cùng một agent** theo thiết kế (§11.1). Ai tạo được key (admin, có người duyệt) là người quyết định ai thuộc scope nào.

## 10. Nâng cấp và rollback

**Nâng cấp.**

- Migration `0096`: bốn `ADD COLUMN` nullable (không viết lại bảng), một `CHECK` (quét `lumibase_api_keys`, bảng nhỏ), ba `CREATE INDEX`. `agent_runs_site_created_idx` quét toàn bảng run và giữ khoá ghi trong lúc tạo; site có hàng triệu run nên chạy ngoài giờ cao điểm — ghi trong upgrade note.
- **Thứ tự: migration trước, code sau.** Code mới trên schema cũ không xác thực được API key nào (`middleware/auth.ts:346` `select()` mọi cột, cột `agent_scope` chưa có) — ghi trong upgrade note.
- Code N-1 trên schema mới: không biết các cột mới, insert vẫn hợp lệ (đều nullable, không default bắt buộc). Unique index dispatch key là partial `WHERE dispatch_key IS NOT NULL` ⇒ code cũ không bao giờ chạm.
- Code mới, Flag tắt: route đọc mới hoạt động cho admin; `agentScope` bị từ chối khi tạo key; không dòng nào có `agent_scope` ⇒ mọi nhánh scoped là code chết.
- Dữ liệu cũ: `owner_agent`, `principal_agent_scope` null ⇒ không scoped key nào thấy; `usage.metered` null với run cũ.
- Hành vi **đổi** với client hiện có: không. `GET /runs` và `GET /goals` không tham số trả cùng `data`; thêm `meta`. Ghi CHANGELOG mục Added.

**Rollback.**

- Tắt Flag cho site: scoped key nhận `403 APP_ACCESS_DENIED` ở mọi route control plane ngay request kế tiếp (trạng thái flag được đánh giá mỗi request; **[Giả định]** `evaluateReleaseFlags` có cache ngắn — task 5 đo độ trễ thực và ghi vào runbook). Run đã xếp hàng **vẫn chạy** (worker không đọc flag): muốn dừng thì thu hồi key (run thất bại `capabilities_denied`) hoặc kill switch. Dữ liệu còn nguyên; admin đọc bình thường; bật lại là đọc lại được (Req 12.5).
- Thu hồi một key: `revokeApiKey` / `POST /api-keys/:id/revoke`.
- Rollback code về N-1: cột và index ở lại, vô hại. Scoped key đã tạo trở thành API key site thường **có role nội dung của nó** — content plane vẫn dùng được như trước, control plane bị chặn. Không cần thao tác dữ liệu.
- Không migration down.

## 11. Đã cân nhắc và loại

### 11.1 Sở hữu theo id của key thay vì theo scope

Loại. Thu hồi key bị lộ rồi cấp key mới sẽ làm orchestrator mất quyền đọc mọi run đang dở; rotate tại chỗ giữ id nhưng không dùng được khi nghi lộ. Sở hữu theo scope cho phép thay key mà giữ lịch sử. Giá phải trả: cấp key với scope đã tồn tại là trao lịch sử của scope đó — đó là hành động của admin, có audit, và `createApiKey` luôn cần người duyệt.

### 11.2 Đặt scope trong `api_keys.metadata`

Loại (C6): `metadata` do người tạo gửi lên và không có ràng buộc. Tiền lệ trong code cũng theo hướng này: tính publishable suy từ prefix của token "so it cannot drift from a metadata flag" (`services/api-key-token.ts:20-24`).

### 11.3 `GET /runs/:id/events` có cursor, và SSE

Loại ở v1 (C5). Không có bảng event; dựng timeline từ timestamp của ba bảng thì không append-only — hai event có thể commit lệch thứ tự so với timestamp, và một cursor theo thời gian sẽ bỏ sót chúng trong im lặng. Result payload đã mang cùng dữ kiện, có giới hạn trên (200 tool call), và client diff theo id. Làm events đúng cần một bảng outbox theo run — là epic riêng, gắn với B82(c). #1116 không yêu cầu events.

### 11.4 Bề mặt riêng ngoài control plane (`/api/v1/agent-runs/*`)

Loại. Không phải sửa hai guard, nhưng đảo mặc định: một path mới ngoài control plane mở cho **mọi** principal đã xác thực (editor, key publishable, anonymous) và mỗi handler phải tự nhớ từ chối. Lỗi lịch sử của vùng này đều là "quên guard" (DoD §2c). Giữ dưới `/api/v1/agent` thì mặc định là từ chối, và admin với scoped key dùng chung endpoint, chung service.

### 11.5 Cho scoped key retry

Loại. Retry là quyết định của người rằng lặp lại side effect là an toàn (`agent-run-service.ts:875-885`). Orchestrator nộp goal mới với dispatch key mới; nó tự biết ngữ nghĩa của việc mình làm lại.

### 11.6 Sửa scope của key đang tồn tại

Loại (portfolio §4 đề xuất "thêm/bớt `agentName`"). Đổi scope là chuyển quyền đọc lịch sử giữa hai agent trên một credential đang lưu hành. Bất biến + "tạo key mới, thu hồi key cũ" đơn giản hơn và không có trạng thái trung gian.

### 11.7 Công tắc theo key cho mức chi tiết của kết quả (`summary` / `full`)

Loại: thêm một cột và một nhánh cho mỗi lần đọc, trong khi quy tắc §8 đã ràng output vào quyền của chính key. Nếu owner muốn mặc định kín hơn, đây là chỗ thêm — xem câu hỏi mở Q2.

### 11.8 Bảng lưu usage theo run

Loại: `metrics.usage` trên dòng run đủ cho một bộ đếm mỗi run, không cần migration thêm, và đi cùng vòng đời của run.

### 11.9 Trả `404` cho scoped key khi Flag tắt

Loại, và là một **lệch có chủ ý** so với dòng "OFF thì route trả 404" của hợp đồng operability. Các route này tồn tại cho admin dù Flag bật hay tắt; một API key site thường nhận `403 APP_ACCESS_DENIED` ở đó. Trả 404 riêng cho scoped key sẽ tạo ra chính tín hiệu phân biệt mà quy tắc 404 muốn tránh. Thứ thật sự "không tồn tại" khi Flag tắt là khả năng tạo scoped key (Req 6.2) — và nó trả lỗi như một field lạ. Cần điều phối xác nhận (Q1).

## 12. Chạm file dùng chung (theo `portfolio.md` §3.4)

| File | Chủ | E03 thêm gì | Ghi chú |
|---|---|---|---|
| `services/ai-harness.ts` | E02 | Một field `agentRuns?: AgentRunToolContext` trong kiểu `services` cạnh `backendTemplates` (`:320`), và một dòng `Object.assign(skills, agentRunSkills(services.agentRuns))` cạnh `:2781-2784` | Hai chỗ, không phải một dòng như portfolio ghi: skill cần ngữ cảnh người gọi. Báo E02 |
| `packages/contracts/src/agent-tools/schemas.ts` | E01 | Khối `getAgentRun`, `listAgentRuns` ở cuối; **và** `agentScope` trong `createApiKey` (`:389-396`) | Dòng thứ hai là sửa giữa file. Báo E01 |
| `packages/ai-skills/src/skills.ts` | E01 | Metadata hai skill ở cuối | |
| `modules/release-flags/registry.ts` | E01 | Một định nghĩa ở cuối `DEFINITIONS` | Portfolio §3.4 chỉ liệt kê E07; E03 cũng cần |
| `__tests__/security-guards.wiring.test.ts` | E03 | Khối `describe` mới (Req 13.2) | |
| `middleware/studio-access.ts`, `control-plane-access-guard.ts`, `auth.ts` | (không ai) | Mỗi file một dòng / một field (§3.3, §5.2) | Không epic nào khác của v2.7.0 khai chạm; E01/E07 xác nhận khi tích hợp |
| `routes/agent.ts` vùng `/approvals/*`, `/questions/:id/answer` | E02 | Không chạm | Cổng 2 đặt ở đầu file, ngoài vùng của E02 |
| `routes/api-keys.ts`, `services/access-service.ts` | (không ai) | `agentScope` khi tạo; từ chối role/policy admin; dep `agentScopesEnabled` (C11) truyền từ `routes/ai.ts`, `routes/mcp.ts` | |
| `services/effective-capability-service.ts` | (không ai) | Đọc `agent_scope` và một nhánh deny trong `resolveApiKey` (§7.3) | Thêm ở vòng 1 (C6) |
| Migration | — | `0096` | Đã đặt chỗ (`decisions.md`) |
| Setup Impact | — | 580–589 | Kết quả dự kiến: `n/a` cho wizard (không biến môi trường, không bước setup); ghi một dòng |
| Backlog | — | B320–B329 | Xem tasks §"Ghi backlog" |

DoD §2d (native host): thêm endpoint mà SPA gọi (`/runs/:id/settle`, lọc `stopReason`) — cùng origin, cùng `agentFetch`, không đổi auth/base URL ⇒ dự kiến không ảnh hưởng; implementer đối chiếu bảng trong `apps/studio/NATIVE_HOST_CONTRACT.md`.

## 13. Câu hỏi mở cho điều phối

- **Q1.** Chấp nhận lệch §11.9 (Flag tắt ⇒ scoped key nhận `403` như API key thường thay vì `404`)?
- **Q2.** Mặc định của §8: scoped key đọc output của own-executed run. Phương án kín hơn là mặc định không trả output và thêm công tắc theo key (§11.7, +1 cột). Tôi đề xuất giữ §8.
- **Q3.** Stage của Flag: spec dùng `dark` (hợp đồng operability §1); portfolio §4 ghi `beta`. Cả hai đều tắt mặc định; `dark` cần manifest hoặc `LUMIBASE_RELEASE_FLAGS` để bật.
- **Q4.** Bỏ slice events/SSE của portfolio (§11.3).
- **Q5.** `ai-harness.ts` cần hai chỗ chạm thay vì một dòng (§12) — E02 đồng ý?
