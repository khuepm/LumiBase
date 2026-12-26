# Design Document — Flows Reliability (E06, v2.7.0)

> Cây nguồn khảo sát: `main` tại `0185dc0b` (v2.6.0, migration cuối `0093`).
> Mọi `file:line` dưới đây tôi đã tự mở. Không lượt nào **chạy** test hay app: kết luận là từ đọc code.
> **[Giả định]** đánh dấu điều chưa kiểm; danh sách đầy đủ ở §13.

## 1. Hiện trạng và những chỗ portfolio sai so với code

### 1.1 Flow được lưu thế nào hôm nay

- Bảng `lumibase_flows`: `graph` là JSONB, không có cột phiên bản (`packages/database/src/schema/cms.ts:405-432`). **Không có bảng revision nào cho flow** (`lumibase_revisions` ở `cms.ts:318` gắn `item_id` + `collection_id`, không dùng được). Mọi `PATCH` ghi đè tại chỗ (`apps/cms/src/routes/flows.ts:226-230`).
- Graph canonical: `{ entry?, nodes: [{ id, key, options?, next?, onError?, branches? }] }` (`packages/contracts/src/schemas/flow-graph.ts:20-35`).
- `position` có trong kiểu chung (`flow-graph.ts:28-29`) và được editor gửi (`flow-editor.tsx:186`), nhưng `flowSchema` không khai (`flow-management.ts:17-25`) và schema `flowNode` của contracts cũng không (`packages/contracts/src/agent-tools/schemas.ts:115-125`). `z.object` cắt key lạ, nên cả REST lẫn skill `createFlow` đều làm mất toạ độ.
- Editor cũ từng lưu nguyên dạng ReactFlow `{ nodes, edges }`; editor hiện tại vẫn đọc được (`flow-editor.tsx:117-125`). Runner thì không: node dạng đó không có `key`, nên run lỗi `Unknown operation` (`flow-service.ts:593-594`).

### 1.2 Cạnh NO của Condition: lưu ra sao, có phân biệt được không

Trong editor, **chỗ duy nhất** tạo cạnh `onError` là handle `no` của node Condition:

- `edgeForConnection`: `sourceHandle === 'no'` → `data.branch = 'onError'` (`flow-editor.tsx:209`).
- Chỉ node Condition có handle mang id (`yes`, `no`: `flow-node-types.tsx:65-82`); mọi node khác có một handle nguồn không id, nên luôn ra `next`.
- `canvasToCanonical` → `feToCanonical` ghi `node.onError = target` (`flow-graph.ts:71,83`). `sourceHandle` **không** được lưu.

Kết quả trong DB cho một Condition vẽ YES→A, NO→B:

```json
{ "id": "c1", "key": "condition", "options": { "path": "input.event.action", "operator": "==", "value": "create" },
  "next": "A", "onError": "B" }
```

Một tác giả gọi `POST /flows` hoặc skill `createFlow` và muốn "nếu Condition ném lỗi thì sang B" lưu ra **đúng byte đó**. Không có trường nào (handle, nguồn tạo, phiên bản editor) để tách hai ý định. **Kết luận: không phân biệt được.** Vì vậy thiết kế này không đoán lúc chạy và không chuyển đổi lúc đọc; xem §6.

Hành vi thật hôm nay của node đó (đây là chỗ B117 và portfolio nói chưa đúng):

- Handler trả `{ pass, branch }` và **không ném lỗi** khi điều kiện sai (`flow-service.ts:205-220`); không có `branches` nên runner đi `next` (`flow-service.ts:624-625`). Điều kiện sai → vẫn sang A.
- Nhưng handler **có ném lỗi** khi `path` không bắt đầu bằng `input`/`steps`, rỗng, hoặc đi qua prototype (`flow-service.ts:191-197`). Khi đó runner đi `onError` (`flow-service.ts:627-629`) → sang B. Một node Condition vừa thả vào canvas có `path` rỗng, nên **luôn** sang B.

Tức "nhánh NO không bao giờ chạy" là sai: nó chạy đúng khi `path` hỏng. Báo cáo nâng cấp phải nói rõ điều này cho từng node (`pathValid`, §6.2).

### 1.3 Run được tạo ở bốn chỗ, không phải một

| Đường | Tạo run | Chỗ |
|---|---|---|
| Manual qua queue | `pending` → worker `markRunRunning` vô điều kiện | `routes/flows.ts:253`, `flow-run-service.ts:91-96,210` |
| Manual inline (không có queue) | `pending` → `markRunRunning` | `flow-run-service.ts:176` |
| Event / schedule | chèn thẳng `running`, **id mới mỗi lần giao** | `flow-dispatch.ts:347-350` |
| Webhook | chèn thẳng `running` trong request | `routes/flows.ts:109-112` |
| Skill `runFlow` | chèn thẳng `running`, chạy inline không có `keys`/`cache`/`processEnv` | `ai-harness.ts:2093-2097` |

B166 chỉ nêu đường đầu. Với event/schedule, job giao lại tạo **một run mới** và chạy lại cả graph; sửa `markRunRunning` không chạm tới. Ghi kết quả ở hai đường sau còn thiếu lọc `site_id` (`flow-dispatch.ts:361-364`, `routes/flows.ts:121-124`).

`markRunRunning` cũng được worker AI chat dùng (`ai-chat-run-worker.ts:30`), nên cùng lỗi.

### 1.4 Email

- `EmailModuleService.send` render rồi gửi (`modules/email/service.ts:190-245`). Nó **không** ghi audit (audit nằm ở handler route, `modules/email/routes.ts:243-254`), **không** có rate limit, và `render` **không** kiểm `enabled` của template (`service.ts:158-165`).
- `EmailService.fromEnv` trả `null` khi không có transport (`services/email/email-service.ts:103-121`); `from` mặc định rơi về `no-reply@lumibase.local` (`email-service.ts:34`).
- Header tuỳ biến đã được lọc CR/LF (`services/email/transport.ts:72-80`). Subject và địa chỉ thì không có lớp lọc chung.
- `renderTemplate`: `{{x}}` escape HTML, `{{{x}}}` chèn thô (`services/email/render.ts:91-108`); tra biến bằng `name in vars` (`render.ts:94,102`), tức đi cả prototype.
- `MemberMailer` gắn với một member (unsubscribe theo member, `modules/members/mailer.ts:170-233`); không hợp cho người nhận tuỳ ý.
- Node `mail` trong editor chỉ lưu `to` và `subject` (`flow-editor.tsx:758-763`): **không có nội dung thư**. Flow cũ không thể "gửi thật" chỉ bằng cách đổi handler.

### 1.5 Quyền

- Mọi route flow (trừ webhook trigger) cần role `admin` (`routes/flows.ts:35-46,129`).
- Các skill flow có sẵn (`createFlow`, `deleteFlow`, `runFlow`) và skill mới dùng chung một phép kiểm site admin, giống REST; `createFlow` luôn chờ người duyệt (slice 9).
- Mọi skill flow trả flow qua bộ lọc output chung, che token webhook (slice 9).

### 1.6 Bảng đính chính so với portfolio §E06

| Portfolio viết | Code cho thấy | Xử lý trong spec |
|---|---|---|
| "condition never throws" (B117) | ném khi `path` hỏng (`flow-service.ts:191-197`) | `pathValid` trong báo cáo |
| "migrate flow cũ khi đọc" | không phân biệt được ý định (§1.2) | nâng cấp tường minh (§6) |
| "Migration: không" | flow không có revision; idempotency cần ràng buộc unique bền | migration `0097`, hai bảng (§8) |
| "`markRunRunning` có điều kiện" là đủ | bốn đường tạo run (§1.3) | `dispatchId` + ghi có điều kiện (§5) |
| "khi tắt, node trả lỗi rõ ràng" | flow cũ đang "thành công" qua node này; lỗi sẽ chặn các node sau (D7) | khi tắt: không lỗi, output trung thực (§7.1); xem OD-1 |
| "`mail` thật qua email service" | node cũ không có nội dung (§1.4) | `Mail_V2_Node`; node cũ liệt kê trong báo cáo |
| "rollback qua lịch sử `feature_changes`" | E06 merge trước E01 (`decisions.md`, thứ tự tích hợp) | revision riêng của flow (§8) |
| "queue `flow:run`" | queue là `flow-runs`, job tên `flow:run` (`flow-run-service.ts:19`); event dùng `flow-events` | dùng đúng tên |
| "`position` thiếu ở `flowSchema`" | thiếu cả ở contracts `flowNode` | sửa cả hai |

## 2. Nguyên tắc thiết kế

1. **Flow cũ chạy y như cũ** cho tới khi một người (hoặc agent qua approval) đổi nó. Không ghi lại graph trong migration, lúc boot hay lúc đọc.
2. **Một đường ghi.** REST, skill, upgrade, revert đều đi qua `updateFlowRecord`.
3. **Thực thi tối đa một lần.** Node của flow có tác dụng phụ không idempotent (http, deploy, mail); run bị gián đoạn được đánh dấu lỗi, không chạy lại.
4. **Mail fail closed khi đã bật, trơ khi chưa bật.**
5. Dùng cơ chế có sẵn: `quota-ledger.ts`, `AuditLogger`, `SuppressionService`, `renderTemplate`, release-flags, `settings-write-guard`.

## 3. Kiểu dữ liệu

### 3.1 Graph (contracts)

`packages/contracts/src/schemas/flow-graph.ts`:

```ts
export type GraphWarningCode =
  | 'UNREACHABLE_NODE' | 'BRANCH_MISSING' | 'CONDITION_UNBRANCHED'
  | 'CONDITION_LEGACY_NO_EDGE' | 'MAIL_BODY_MISSING';
export interface GraphWarning { code: GraphWarningCode; nodeId?: string; message: string }

// validateGraph trả thêm warnings; `ok` vẫn chỉ tính errors.
export function validateGraph(g, knownKeys?, options?): { ok: boolean; errors: GraphError[]; warnings: GraphWarning[] }
```

File mới `packages/contracts/src/schemas/flow-upgrade.ts` (hàm thuần, dùng chung CMS + Studio):

```ts
export type FlowUpgradeFindingCode =
  | 'CONDITION_LEGACY_NO_EDGE'   // condition, không branches, có onError
  | 'CONDITION_UNBRANCHED'       // condition, không branches, không onError
  | 'MAIL_LEGACY_NODE'           // mail, không có nguồn nội dung
  | 'LEGACY_CANVAS_GRAPH';       // graph dạng { nodes, edges }; không có nodeId

export type ConditionUpgradeAction = 'no-branch' | 'error-edge' | 'end-on-false';

export interface FlowUpgradeFinding {
  code: FlowUpgradeFindingCode;
  nodeId?: string;
  /** Chỉ cho condition: false ⇒ node luôn ném lỗi hôm nay ⇒ luôn đi onError. */
  pathValid?: boolean;
  /** Mô tả hành vi hiện tại, máy đọc được. */
  today?: { onTrue: string | null; onFalse: string | null; onThrow: string | null };
  /** Hành động áp dụng được và node sau khi áp dụng. */
  actions?: Partial<Record<ConditionUpgradeAction, FlowNode>>;
}

export function analyzeFlowUpgrade(graph: unknown): FlowUpgradeFinding[];
export function applyConditionUpgrade(
  graph: FlowGraph,
  choices: ReadonlyArray<{ nodeId: string; action: ConditionUpgradeAction }>,
): { graph: FlowGraph } | { error: { code: 'FLOW_UPGRADE_CHOICE_INVALID'; nodeId: string; message: string } };

/** Cùng luật với handler: segment đầu là input|steps, không rỗng, không prototype. */
export function isConditionPathValid(path: unknown): boolean;
```

Bảng chuyển đổi (node gốc `{ next: A, onError: B }`):

| action | `branches` | `next` | `onError` | Khác hôm nay ở đâu |
|---|---|---|---|---|
| `no-branch` | `{ true: A, false: B }` | bỏ | bỏ | sai → B (trước: A). Ném lỗi → run `error` (trước: B) |
| `error-edge` | `{ true: A, false: A }` | bỏ | B | không khác gì |
| `end-on-false` | `{ true: A, false: null }` | bỏ | giữ | sai → kết thúc `success` (trước: A) |

`next` bị bỏ vì runner không đọc `next` khi có `branches` (`flow-service.ts:608-623`); để lại chỉ gây hiểu nhầm. `no-branch` chỉ hợp lệ khi node có `onError`.

`isConditionPathValid` là bản sao luật ở `flow-service.ts:191-197`. Để hai bên không lệch: handler `condition` đổi sang gọi hàm này (task 3.1), có test đối chiếu.

### 3.2 Node `mail` (Mail_V2_Node)

```ts
interface FlowMailOptions {
  /** Địa chỉ, hoặc tham chiếu nguyên giá trị "{{input.x.y}}" / "{{steps.n.z}}". */
  to: string | string[];
  /** Đúng một trong hai nguồn nội dung. */
  templateKey?: string;                 // key của lumibase_email_templates
  subject?: string;                     // nội tuyến
  text?: string;
  html?: string;
  /** Tên biến → hằng, hoặc { path } đọc từ dữ liệu run. */
  variables?: Record<string, string | number | boolean | null | { path: string }>;
}
```

- `to`: mỗi phần tử hoặc là hằng, hoặc **toàn bộ** là một tham chiếu `{{path}}`. Không nội suy một phần (`"a+{{x}}@d.com"` bị từ chối `FLOW_MAIL_OPTIONS_INVALID`), để không ghép được địa chỉ từ dữ liệu. Tham chiếu phân giải ra chuỗi hoặc mảng chuỗi.
- Legacy_Mail_Node: không có `templateKey`, `text`, `html`.

Output node:

```jsonc
// gửi được
{ "sent": true, "queued": true, "recipients": 2, "suppressed": 0 }
// flag tắt
{ "sent": false, "queued": false, "skipped": true, "code": "FLOW_MAIL_DISABLED" }
```

`queued: true` giữ lại khi gửi được để graph cũ đọc `steps.<id>.queued` không đổi nghĩa. Trường `to` và `subject` của stub **bị bỏ** (không lưu địa chỉ vào `flow_runs.steps`); ghi trong upgrade note.

### 3.3 Mail_Policy (setting `flowsMail`)

```jsonc
// lumibase_settings key = "flowsMail"
{
  "allowedRecipients": ["ops@example.com", "@example.org"],  // mặc định []
  "maxRecipientsPerSend": 10,     // 1..50
  "recipientsPerDay": 500,        // 0..trần env
  "perFlowRecipientsPerHour": 60  // 0..trần env
}
```

Đọc từng trường; trường có mặt nhưng sai → giá trị chặt nhất (0 / rỗng), cùng cách với `aiRerank` (`settings-write-guard.ts:25-32`). Ghi sai dạng bị `400 SETTING_INVALID`; vượt trần env bị `400 SETTING_LIMIT_EXCEEDS_PLATFORM` (`settings-write-guard.ts:43,76`). `allowedRecipients`: tối đa 100 mục, mỗi mục là email đầy đủ hoặc `@domain` (chữ thường, không wildcard).

Env (tuỳ chọn, đọc bằng `readBound` như `flow-run-quota.ts:44-58`):

| Env | Mặc định | Biên |
|---|---|---|
| `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY` | 500 | 0–1 000 000 |
| `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR` | 60 | 0–100 000 |

### 3.4 Run

`FlowEventJob` thêm `dispatchId?: string` (`flow-dispatch.ts:37-46`). Schema Zod của consumer Cloudflare (`cloudflare-flow-queue.ts:44-56`) **phải** thêm cùng trường, nếu không Zod cắt mất và dedupe im lặng không chạy trên Workers.

## 4. API và skill

### 4.1 REST (tất cả sau `requireFlowAdmin`, đăng ký **trước** `/:id`)

| Method | Path | Mục đích |
|---|---|---|
| `GET` | `/api/v1/flows/doctor` | Preflight + verify + báo cáo nâng cấp (chỉ đọc) |
| `PATCH` | `/api/v1/flows/:id` | như cũ, thêm `baseUpdatedAt?`, trả `meta.warnings`, tạo revision |
| `POST` | `/api/v1/flows/:id/upgrade` | áp dụng nâng cấp Condition theo lựa chọn |
| `GET` | `/api/v1/flows/:id/revisions` | danh sách revision (mới nhất trước, tối đa 50) |
| `POST` | `/api/v1/flows/:id/revisions/:revisionId/revert` | quay về ảnh trong revision |

`GET /flows/doctor`:

```jsonc
{ "data": {
  "ok": false,
  "checks": [
    { "id": "mail.flag",        "status": "off",  "code": "FLOW_MAIL_DISABLED",
      "detail": { "released": false, "siteEnabled": false, "changeableBy": "site-admin" } },
    { "id": "mail.transport",   "status": "pass", "detail": { "transport": "smtp" } },
    { "id": "mail.from",        "status": "warn", "code": "FLOW_MAIL_FROM_DEFAULT" },
    { "id": "mail.quota",       "status": "pass" },
    { "id": "mail.policy",      "status": "pass", "detail": { "allowedRecipients": 2, "recipientsPerDay": 500 } },
    { "id": "schema.tables",    "status": "pass" },
    { "id": "mail.legacyNodes", "status": "warn", "code": "MAIL_LEGACY_NODE", "detail": { "activeFlows": 1, "nodes": 2 } },
    { "id": "upgrade.conditions","status": "warn", "detail": { "flows": 3, "nodes": 4 } },
    { "id": "runs.stale",       "status": "pass", "detail": { "running": 0, "pending": 0 } }
  ],
  "upgrade": { "flows": [
    { "id": "f_1", "name": "Notify on publish", "status": "active", "updatedAt": "2026-12-20T10:00:00.000Z",
      "findings": [
        { "code": "CONDITION_LEGACY_NO_EDGE", "nodeId": "c1", "pathValid": true,
          "today": { "onTrue": "A", "onFalse": "A", "onThrow": "B" },
          "actions": { "no-branch": { "...": "node sau chuyển đổi" }, "error-edge": { "...": "..." }, "end-on-false": { "...": "..." } } }
      ] }
  ] }
} }
```

`status` ∈ `pass | warn | fail | off`. `ok = không có fail`. `mail.flag = off` không phải fail (tính năng tắt là trạng thái hợp lệ). `upgrade.flows` cắt ở 200 flow, kèm `truncated`.

`POST /flows/:id/upgrade`:

```jsonc
// request
{ "baseUpdatedAt": "2026-12-20T10:00:00.000Z",
  "choices": [ { "nodeId": "c1", "action": "no-branch" } ] }
// 200
{ "data": { "flow": { "...": "..." }, "revisionId": "rev_abc" }, "meta": { "warnings": [] } }
// 400
{ "errors": [ { "code": "FLOW_UPGRADE_CHOICE_INVALID", "nodeId": "c1", "message": "..." } ] }
// 409
{ "errors": [ { "code": "FLOW_VERSION_CONFLICT", "message": "Flow changed since 2026-12-20T10:00:00.000Z." } ] }
```

`baseUpdatedAt` **bắt buộc** ở `upgrade`, `revert` và skill; tuỳ chọn ở `PATCH` (để client cũ không vỡ). Studio mới luôn gửi.

### 4.2 Skill

Module mới `apps/cms/src/services/flow-agent-tools.ts`, đăng ký bằng **một dòng** trong `ai-harness.ts` theo mẫu `backendTemplateSkills` (`ai-harness.ts:2781-2784`, `backend-templates/agent-tools.ts:92-128`).

| Skill | Capability | Park | Args |
|---|---|---|---|
| `checkFlows` | `flows:read` | không | `{}` → payload của doctor |
| `listFlowRevisions` | `flows:read` | không | `{ id, limit? }` |
| `updateFlow` | `flows:write` | luôn | `{ id, baseUpdatedAt, patch?, conditionUpgrade? }` (đúng một trong hai) |
| `revertFlow` | `flows:write` | luôn | `{ id, baseUpdatedAt, revisionId }` |

```jsonc
// updateFlow, sửa graph
{ "id": "f_1", "baseUpdatedAt": "2026-12-20T10:00:00.000Z",
  "patch": { "status": "inactive", "graph": { "entry": "n1", "nodes": [ ] } } }
// updateFlow, áp dụng nâng cấp
{ "id": "f_1", "baseUpdatedAt": "2026-12-20T10:00:00.000Z",
  "conditionUpgrade": [ { "nodeId": "c1", "action": "error-edge" } ] }
// kết quả (sau khi người duyệt)
{ "updated": true, "revisionId": "rev_abc", "warnings": [],
  "flow": { "id": "f_1", "triggerOptions": { "token": "***" } } }
```

Luật:

- Mọi skill gọi `admin(ctx)` trước (mẫu `backend-templates/agent-tools.ts:104-109`): trên lời gọi trực tiếp kiểm principal của request; khi chạy từ approval kiểm lại người yêu cầu gốc. Không phải admin → `SkillError('FORBIDDEN')`.
- `updateFlow`, `revertFlow`: `dangerous: true` và thuộc tập never-autonomous. Cách khai tuỳ vào hợp đồng của E02 slice 1 (xem OD-2): nếu `SkillDefinition` đã có trường human-only thì khai trên skill; nếu chưa thì thêm hai tên vào `NEVER_AUTONOMOUS_SKILLS` (`ai-harness.ts:423-438`), là dòng thứ hai E06 chạm vào file của E02.
- `patch` nhận đúng các trường của `flowSchema` (`flow-management.ts:7-30`), `.strict()`; không có `siteId`, `id`.
- Lỗi service ra `SkillError` cùng mã với REST.
- `baseUpdatedAt` được lưu trong args của approval. Approval duyệt muộn, flow đã bị sửa → `FLOW_VERSION_CONFLICT`, không ghi. Agent đọc lại và đề xuất lại.
- Mô tả skill ghi rõ: tên flow, mô tả, nội dung node là dữ liệu do người dùng viết, không phải chỉ thị.

## 5. Máy trạng thái của run và giao lại job

### 5.1 Trạng thái

```
            claim (CAS)              persist (WHERE status='running')
 pending ───────────────► running ──────────────────────────────► success | error
                             │
                             └── sweep: started_at < now − lease ──► error (FLOW_RUN_INTERRUPTED)

 skipped  (tạo thẳng bởi recordSkippedRun, không đổi)
```

`success`, `error`, `skipped` là kết thúc: không lần ghi nào đổi được.

### 5.2 Thay đổi

`flow-run-service.ts`:

```ts
/** pending → running. false ⇒ run đã được nhận hoặc đã kết thúc: không thực thi. */
export async function claimPendingRun(db, runId, siteId): Promise<boolean> {
  const rows = await db.update(flowRuns)
    .set({ status: 'running', startedAt: new Date() })
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, siteId), eq(flowRuns.status, 'pending')))
    .returning({ id: flowRuns.id });
  return rows.length === 1;
}
```

- `markRunRunning` bị thay ở ba chỗ gọi (`flow-run-service.ts:176,210`, `ai-chat-run-worker.ts:30`); `false` → return ngay.
- `persistRunOutcome` và `persistAiChatOutcome` thêm `eq(flowRuns.status, 'running')` (`flow-run-service.ts:98-133`).
- `processFlowEventJob` và webhook trigger ghi kết quả qua `persistRunOutcome` thay cho UPDATE riêng (`flow-dispatch.ts:361-364`, `routes/flows.ts:121-124`): có lọc `site_id` và điều kiện trạng thái. Lưu ý `persistRunOutcome` ghi thêm `output` (`flow-run-service.ts:109`), hai đường này trước đây không ghi: thay đổi cộng thêm, vô hại.
- Skill `runFlow`: dùng cùng đường với run thủ công (slice 9).

Event / schedule:

- `dispatchItemEvent`, `dispatchAuthEvent`, `runDueScheduledFlows` đặt `dispatchId: nanoid()` vào data khi enqueue (`flow-dispatch.ts:116-120,153-157`, `flow-scheduler.ts:197-201`). `deferRefusedRun` sao nguyên data nên giữ `dispatchId` (`flow-dispatch.ts:220`); lần giao trước đó chưa chèn run nên không đụng nhau.
- Id run = 21 ký tự base64url của `SHA-256(['flow-run', siteId, flowId, dispatchId])`, cùng cách `skippedRunId` đang làm (`flow-dispatch.ts:232-238`). Chèn `onConflictDoNothing({ target: flowRuns.id })`; không có dòng trả về → ack, không chạy.
- **Vì sao không dùng `job.id`:** BullMQ đánh số tăng dần theo queue; Redis bị xoá thì số quay lại từ 1 và đụng id run cũ, job mới sẽ bị coi là giao lại và bị bỏ. Định danh nằm trong data thì không phụ thuộc queue.
- Chèn run xảy ra **sau** `admitFlowRun` như hiện nay (`flow-dispatch.ts:326-350`), nên job bị hoãn hay bị ném lỗi quota chưa chiếm id.

### 5.3 Run bị gián đoạn

Worker chết giữa chừng để lại dòng `running`. Job giao lại bị bỏ qua (đúng ý), nên cần một thứ đóng dòng đó:

```ts
// flow-run-service.ts
export async function sweepInterruptedFlowRuns(db, now, leaseMs, scope?): Promise<number>
// UPDATE lumibase_flow_runs SET status='error', error='FLOW_RUN_INTERRUPTED: …', finished_at=now
// WHERE run_type='flow' AND status='running' AND started_at < now - leaseMs [AND site_id IN scope]
```

- `leaseMs = flowRunActiveBudgetMs(env) + FLOW_MAX_NODES × 60 000 + 600 000` (ngân sách chạy + tổng sleep tối đa + 10 phút; `flow-service.ts:233,241,245-256,323`). Mặc định ≈ 3 giờ 35 phút. Không thêm env.
- Gọi trong cùng tick với `runDueScheduledFlows`, theo từng database và `scope` của nó (`serve.ts:1131-1139`, `cloudflare-cron-parity.ts:235`) **[Giả định A3]**.
- Chỉ `run_type = 'flow'`; AI chat không bị quét (ngoài phạm vi).

### 5.4 Bảng hành vi khi giao lại

| Tình huống | Trước | Sau |
|---|---|---|
| `flow:run` giao lại, run đã `success` | chạy lại, ghi đè | ack, không đổi gì |
| `flow:run` giao lại, run đang `running` (worker trước chết) | chạy lại | ack; sweeper đóng thành `error` sau hạn thuê |
| Hai consumer nhận cùng `flow:run` | cả hai chạy | một bên thắng CAS, bên kia ack |
| `flow:event` giao lại sau khi run xong | run thứ hai, chạy lại graph | chèn đụng id → ack |
| `flow:event` giao lại sau lỗi quota (chưa chèn run) | chạy | chạy (không đổi) |
| Tiến trình chậm ghi kết quả sau khi sweeper đã đóng run | ghi đè | 0 dòng khớp, bỏ |

Đánh đổi có chủ ý: từ at-least-once sang **at-most-once**. Run chết trước node đầu tiên sẽ không được thử lại; nó hiện `error FLOW_RUN_INTERRUPTED` trong lịch sử. Đã cân nhắc và loại: tự chạy lại run `running` quá hạn (gửi trùng thư, gọi trùng http/deploy, và docs đã ghi rõ runner không resume theo bước: `docs/en/features/flows-automation.md:117`).

## 6. Nâng cấp Condition (D7)

### 6.1 Runtime

Không đổi một dòng nào của nhánh rẽ trong runner (`flow-service.ts:608-626`). Legacy_Condition tiếp tục đi `next`. `condition` **không** được thêm vào `BRANCHING_OPERATIONS` (`flow-management.ts:33`): thêm vào sẽ khiến mọi `PATCH` lên flow `active` cũ (kể cả đổi tên) bị `400 GRAPH_BRANCHES_REQUIRED`, vì PATCH kiểm graph hiệu lực (`routes/flows.ts:209-217`).

### 6.2 Báo cáo

`analyzeFlowUpgrade` chạy trên từng flow của site trong doctor. Với mỗi Legacy_Condition nó tính `today`:

- `pathValid = true`: `onTrue = next`, `onFalse = next`, `onThrow = onError`.
- `pathValid = false`: node luôn ném → `onTrue = onFalse = onThrow = onError` (hoặc run lỗi nếu không có `onError`).

Người đọc thấy ngay flow nào đang "vô tình chạy đúng nhánh NO vì path hỏng".

### 6.3 Áp dụng

`POST /flows/:id/upgrade` hoặc `updateFlow({ conditionUpgrade })` → `applyConditionUpgrade` → `updateFlowRecord(reason: 'upgrade')` → revision. Một flow, nhiều node, một transaction. Không có "nâng cấp tất cả flow" (cố ý: mỗi flow là một quyết định).

### 6.4 Editor

- Handle YES/NO của Condition vẽ cạnh `branch` với key `true`/`false`: sửa điều kiện ở `edgeForConnection` (`flow-editor.tsx:204-217`) từ `sourceKey === 'ai:decision'` thành tập `{ 'ai:decision', 'condition' }`, ánh xạ handle `yes → true`, `no → false`.
- Mở flow có Legacy_Condition: node mang nhãn cảnh báo; panel cấu hình hiện `today` và ba nút chuyển đổi (gọi `applyConditionUpgrade` tại client, rồi người dùng Save; Save gửi `PATCH` có `baseUpdatedAt`).
- Trước khi chuyển đổi, kéo cạnh từ YES/NO của node đó bị chặn kèm lời nhắc. Lý do: thêm `branches` vào node đang có `next` làm runner bỏ `next`, tức đổi hành vi mà người dùng không thấy.
- Node Condition **mới** thả vào canvas là Branched ngay khi nối cạnh đầu tiên; nhánh chưa nối được ghi `null` qua `endBranches` (`flow-graph.ts:73,98-100`), để không gặp `Unmapped branch` lúc chạy (`flow-service.ts:620-622`).

### 6.5 Đã cân nhắc và loại

- **Chuyển khi đọc / khi chạy** (đề xuất của portfolio): §1.2, không phân biệt được; sai một flow là gửi nhầm hoặc bỏ sót tác dụng phụ trong im lặng.
- **Migration SQL viết lại graph**: cùng vấn đề, lại không quay lại được.
- **Heuristic "flow do editor tạo thì là NO"**: không có dấu nguồn tạo trong dòng flow.
- **Chặn lưu flow còn Legacy_Condition**: phá `PATCH` của client hiện có ngay sau nâng cấp.

## 7. Node `mail`

### 7.1 Trình tự

```
1  flag flows.mail tắt?            → return { sent:false, queued:false, skipped:true, code:FLOW_MAIL_DISABLED }
2  options sai / không có nội dung → throw FLOW_MAIL_OPTIONS_INVALID | FLOW_MAIL_BODY_REQUIRED
3  cần db, siteId, runId, node.id  → thiếu: throw FLOW_MAIL_NOT_CONFIGURED
4  transport = EmailService.fromEnv → null: throw FLOW_MAIL_NOT_CONFIGURED
5  đọc Mail_Policy
6  phân giải `to` → kiểm dạng → kiểm số lượng → kiểm danh sách cho phép (tất cả hoặc không)
7  lọc suppression → rỗng: audit refused, return { sent:false, skipped:true, code:FLOW_MAIL_ALL_SUPPRESSED }
8  dựng nội dung (template site hoặc nội tuyến), kiểm {{{ }}}, render, làm sạch subject
9  claim ledger (INSERT … ON CONFLICT DO NOTHING) → đụng: return { sent:false, duplicate:true, code:FLOW_MAIL_DUPLICATE }
10 trừ ngân sách (takeQuotaCounters) → vượt/không dùng được: ledger 'refused', audit, throw
11 transport.send
12 ok   → ledger 'sent', audit flow_mail_sent, return { sent:true, queued:true, … }
   fail → ledger 'failed', hoàn ngân sách, audit flow_mail_failed, throw FLOW_MAIL_DELIVERY_FAILED
```

Claim (9) đứng trước ngân sách (10) để lần giao lại không trừ ngân sách hai lần. Mọi kiểm tra không tốn kém đứng trước claim để một node cấu hình sai không để lại dòng ledger.

Handler nằm ở file mới `apps/cms/src/services/flow-mail.ts`, nạp lười như `ai:decision` (`flow-service.ts:463-469`); `flow-service.ts` chỉ còn `registerHandler('mail', …)` gọi sang.

**Vì sao flag tắt thì không ném lỗi (đính chính portfolio):** hôm nay mọi flow có node `mail` đều "thành công" qua node đó và chạy tiếp các node sau. Nếu bản nâng cấp làm node ném lỗi khi flag tắt (mặc định), các node sau (http, deploy…) ngừng chạy trên mọi site ngay khi nâng cấp, không ai bấm gì. Đó chính là "đổi nghĩa trong im lặng" mà D7 cấm. Thiết kế này: flag tắt → luồng đi y như cũ, nhưng output hết nói dối (`queued: false`, `skipped: true`), editor và doctor đều báo. Thay đổi hành vi thật (ném lỗi khi thiếu nội dung, khi bị từ chối) chỉ xảy ra **sau khi một admin bật flag**, và doctor liệt kê trước những flow sẽ bị ảnh hưởng (`mail.legacyNodes`).

### 7.2 Flag trong worker

Node chạy trong queue consumer, không có Hono context. Dùng đúng mẫu của `readDecisionSettings` (`decision-governance.ts:176-194`):

```ts
// flow-mail.ts
export async function isFlowMailEnabled(db, cache, siteId): Promise<boolean> {
  const values = await loadSiteReleaseValues(db, cache, siteId);          // release-flags/service.ts:365
  const states = await resolveStoredSiteFlags(db, { 'flows.mail': values['flows.mail'] === true });  // gate.ts:63
  return states.get('flows.mail')?.enabled === true;
}
```

Lỗi khi đọc → coi như tắt (fail closed về phía không gửi).

### 7.3 Người nhận

Tập được phép = email của user thuộc site (`lumibase_user_sites` ⋈ `users`, `core.ts:111,262`) ∪ `flowsMail.allowedRecipients`. So khớp sau `normalizeEmail` (`modules/login-guard/email-normalize.ts`, đang được suppression dùng). Truy vấn user lọc `eq(userSites.siteId, siteId)` và `inArray(lower(email), …)` chỉ trên các địa chỉ đang xét (không tải cả danh sách).

Vì sao mặc định hẹp: `to` có thể đến từ dữ liệu run (`{{input.body.email}}` của một webhook, `payload` của một item do form công khai tạo). Không có danh sách cho phép thì ai gọi được webhook là gửi được thư từ tên miền của site tới bất kỳ ai (open relay). Một địa chỉ ngoài danh sách làm cả node bị từ chối, không gửi phần còn lại: tránh dùng node để dò địa chỉ nào hợp lệ.

Thư cho member (marketing) không đi đường này; dùng `members:enroll`.

### 7.4 Nội dung

- `templateKey`: đọc `lumibase_email_templates` theo `(siteId, key)` và layout theo `(siteId, layoutId)`, kiểm `enabled`. Không gọi `EmailModuleService.send` trực tiếp vì nó không kiểm `enabled`, không cho chèn bước kiểm `{{{ }}}` trước khi render, và phân loại `transactional` của nó bỏ qua suppression (`service.ts:207-214`). Dùng lại `renderTemplate` (`render.ts:59-85`) và `EmailService.send` (`email-service.ts:71-95`, có ghi usage).
- Nội tuyến: `renderTemplate({ subject, bodyHtml: html ?? escape(text), bodyText: text }, null, vars)`.
- `vars` là object **không prototype** (`Object.create(null)`), vì `render.ts:94,102` dùng `in`. Chỉ chứa các tên khai trong `options.variables`.
- Biến `{ path }`: phân giải bằng hàm dùng chung với `condition` (`flow-service.ts:189-203`, tách ra `resolveFlowDataPath`). Tên các biến này được nhớ là "biến dữ liệu".
- Trước khi render: quét subject, html, text, layout bằng regex ba ngoặc (xuất `TRIPLE_RE` từ `render.ts:49`); gặp tên thuộc "biến dữ liệu" → `FLOW_MAIL_RAW_VARIABLE_REFUSED`. Biến hằng do tác giả flow viết thì được dùng `{{{ }}}`.
- Subject: sau render, `replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')`, cắt 255.
- Giới hạn kích thước: `subject` ≤ 500, `text`/`html` ≤ 200 000 (như `modules/email/validation.ts:50-55`).

### 7.5 Ngân sách

`takeQuotaCounters` (`quota-ledger.ts:40-87`) với hai key:

```
fm:{siteId}:d:{floor(now/DAY_MS)}                         by = số người nhận, limit = min(env, site), ttl 2 ngày
fm:{siteId}:f:{encodeURIComponent(flowId)}:h:{hourIndex}  by = số người nhận, limit = min(env, site), ttl 2 giờ
```

Không có `cache` trong env của run → `FLOW_MAIL_QUOTA_UNAVAILABLE`. Hệ quả cần sửa kèm: webhook trigger hiện không truyền `cache` (`routes/flows.ts:117-119`) → thêm `cache: c.get('runtime').cache`. Skill `runFlow` chạy với `{ db, siteId }` (`ai-harness.ts:2097`) → node `mail` trong run đó bị từ chối `FLOW_MAIL_NOT_CONFIGURED` (không có `runId`, `processEnv`): chấp nhận, ghi trong docs.

Đếm bằng cache (không bền tuyệt đối) là đủ cho **giới hạn tốc độ**; tính đúng-một-lần do ledger (Postgres) đảm nhiệm.

### 7.6 Ledger và audit

Ledger: §8. Audit qua `new AuditLogger({ db, siteId })` (`modules/audit/logger.ts:460-475`), `actorEmail: null`, metadata:

```jsonc
{ "flowId": "f_1", "runId": "r_1", "nodeId": "m1", "recipients": 2, "suppressed": 0,
  "templateKey": "publish-notice", "trigger": "event", "code": "FLOW_MAIL_BUDGET_EXCEEDED" }
```

`flowId` cần có trong env của run: `executeFlowGraph` và `processFlowEventJob` thêm `flowId` vào env (`flow-run-service.ts:152-161`, `flow-dispatch.ts:352-359`).

## 8. Dữ liệu: migration `0097`

Một migration, hai bảng, chỉ thêm. Không đổi `lumibase_flows`, `lumibase_flow_runs`.

```ts
// packages/database/src/schema/cms.ts
export const flowRevisions = pgTable('lumibase_flow_revisions', {
  id: id(),                                   // nanoid (bảng nghiệp vụ)
  siteId: text('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  flowId: text('flow_id').notNull().references(() => flows.id, { onDelete: 'cascade' }),
  /** Ảnh TRƯỚC khi ghi: { name, description, status, triggerType, triggerOptions (không có token), graph }. */
  snapshot: jsonb('snapshot').notNull(),
  /** `update` | `upgrade` | `revert` */
  reason: text('reason').notNull(),
  /** `human` | `agent` */
  authorType: text('author_type').default('human').notNull(),
  userId: text('user_id'),
  approvalId: text('approval_id'),
  createdAt: createdAt(),
}, (t) => ({ flowIdx: index('flow_revisions_flow_idx').on(t.siteId, t.flowId, t.createdAt) }));

export const flowMailSends = pgTable('lumibase_flow_mail_sends', {
  id: id(),
  siteId: text('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  flowId: text('flow_id'),                    // không FK: giữ dấu vết khi flow bị xoá
  runId: text('run_id').notNull(),
  nodeId: text('node_id').notNull(),
  /** `sending` | `sent` | `failed` | `refused` */
  status: text('status').default('sending').notNull(),
  recipientCount: integer('recipient_count').notNull(),
  /** SHA-256 của danh sách địa chỉ đã chuẩn hoá, sắp xếp. Không lưu địa chỉ. */
  recipientsHash: text('recipients_hash').notNull(),
  templateKey: text('template_key'),
  error: text('error'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at'),
}, (t) => ({
  once: uniqueIndex('flow_mail_sends_once').on(t.siteId, t.runId, t.nodeId),
  siteCreatedIdx: index('flow_mail_sends_site_created_idx').on(t.siteId, t.createdAt),
}));
```

- Hai tên bảng thêm vào danh sách của `packages/database/migrations/rls-policies.sql` (dòng `:117` là chỗ `lumibase_flows`, `lumibase_flow_runs` đang đứng).
- Revision là **ảnh trước** (before-image): flow có sẵn không cần backfill; lần sửa đầu tiên sau nâng cấp tự có bản để quay lại.
- Không có cột `revision` trên `lumibase_flows`. Token đồng thời là `updatedAt`: code N-1 vẫn cập nhật nó ở mỗi PATCH (`routes/flows.ts:228`), nên trong lúc chạy lẫn hai phiên bản việc phát hiện ghi đè vẫn đúng. Cột đếm riêng thì N-1 không tăng.
- So `baseUpdatedAt`: đọc dòng flow `FOR UPDATE` trong transaction rồi so `getTime()` ở JS (dòng tạo bằng `defaultNow()` có micro giây, JS cắt còn mili giây; so trong SQL sẽ lệch).
- Cắt còn 50 revision mỗi flow trong cùng transaction.
- Snapshot **không** chứa `triggerOptions.token`; revert giữ token hiện tại (review P3). API liệt kê revision trả metadata, không trả snapshot.
- Xoá flow xoá luôn revision (cascade): xoá flow vẫn không đảo ngược được, như hôm nay. Ngoài phạm vi.

`updateFlowRecord` (file `flow-management.ts`, cạnh `createFlowRecord` ở `:77-85`):

```ts
export async function updateFlowRecord(db, siteId, id, input: {
  patch: unknown;                       // qua flowPatchSchema
  baseUpdatedAt?: string;
  reason: 'update' | 'upgrade' | 'revert';
  author: { type: 'human' | 'agent'; userId?: string | null; approvalId?: string | null };
}): Promise<{ flow; revisionId: string; warnings: GraphWarning[] }>
// tx: SELECT … FOR UPDATE (id, siteId) → 404 | so baseUpdatedAt → 409
//     → graphErrorsForSave + cronCheckForSave trên trạng thái hiệu lực (logic đang ở routes/flows.ts:209-225)
//     → INSERT revision (ảnh trước) → UPDATE flow → cắt revision cũ
```

Handler `PATCH` rút lại còn parse + gọi hàm này. `flowPatchSchema` chuyển từ `routes/flows.ts:31` sang `flow-management.ts` (route export lại để không vỡ import).

## 9. Ma trận quyền

| Hành động | Ai | Cổng | Agent |
|---|---|---|---|
| Đọc flow, doctor, revision | admin site | `requireFlowAdmin` (`routes/flows.ts:35-46`) | `checkFlows`, `listFlowRevisions`: `flows:read` + admin, không park |
| Tạo flow | admin site | như cũ | `createFlow` (không đổi) |
| Sửa / upgrade / revert flow | admin site | `requireFlowAdmin` | `updateFlow`, `revertFlow`: `flows:write` + admin, **luôn park, người duyệt** |
| Bật / tắt `flows.mail` cho site | admin site | `PUT /release-flags/site` (`release-flags/routes.ts:125`) | chưa có trước E01; sau E01: `proposeFeatureChange` (người duyệt) |
| Phát hành `flows.mail` trên deployment | vận hành | manifest ký / `LUMIBASE_RELEASE_FLAGS` | không bao giờ |
| Đổi `flowsMail` | admin site | `POST /settings` + validator | `upsertSetting` (never-autonomous, `ai-harness.ts:432`) |
| Webhook trigger | người giữ token | token của flow (`routes/flows.ts:68-87`) | — |
| Gửi thư | không ai trực tiếp | flag + policy + ngân sách, trong run | — |
| Sweeper, worker | hệ thống | theo `site_id` của job / scope | — |

Agent không tự nâng quyền: mọi đường ghi của agent đều dừng ở approval do người quyết; reviewer agent không duyệt được (D3 + tập never-autonomous).

## 10. Thất bại và đồng thời

| Tình huống | Kết quả |
|---|---|
| Hai PATCH cùng lúc, cùng `baseUpdatedAt` | khoá dòng tuần tự hoá; bên sau `409` |
| PATCH không có `baseUpdatedAt` (client cũ) | ghi đè như hôm nay, vẫn có revision |
| Approval `updateFlow` duyệt sau khi flow đổi | `FLOW_VERSION_CONFLICT`, không ghi |
| Revert về snapshot `active` có graph nay không hợp lệ (operation đã gỡ) | `400 GRAPH_*`, không ghi |
| Flow bị sửa khi run đang chạy | run dùng graph đã nạp lúc bắt đầu (`flow-run-service.ts:145-152`); không đổi |
| Chết giữa claim ledger và `transport.send` | dòng `sending` còn lại; thư **không** được gửi lại; doctor đếm dòng `sending` cũ hơn 1 giờ |
| Chết giữa `transport.send` và cập nhật ledger | thư đã đi, ledger còn `sending`; không gửi lại (đúng ý) |
| Hai node `mail` khác nhau trong một run | hai dòng ledger, hai lần gửi (đúng ý) |
| Cache mất bộ đếm | ngân sách đếm lại từ 0 trong cửa sổ đó (giới hạn tốc độ bị nới tạm); idempotency không ảnh hưởng |
| Transport treo | `EmailService.send` không nhận signal; run bị giới hạn bởi ngân sách thời gian của run (`flow-service.ts:555-561`), nhưng lời gọi đang treo không bị huỷ **[Giả định A5]** |
| Flag tắt giữa chừng một run | node kế tiếp đọc lại flag → trơ |
| Sweeper và worker cùng đóng một run | cả hai có điều kiện `status='running'`; một bên thắng |

## 11. Nâng cấp, rollback, cắt cờ

**Nâng cấp LumiBase lên bản có E06** (không ai bấm gì):

| Thứ | Đổi gì |
|---|---|
| Legacy_Condition | không đổi |
| Node `mail` | luồng không đổi; output đổi từ `{ queued: true, to, subject }` sang `{ sent: false, queued: false, skipped: true, code }` |
| Run giao lại | không còn chạy lại (sửa lỗi) |
| Run kẹt `running` quá ~3,5 giờ | chuyển `error FLOW_RUN_INTERRUPTED` |
| `PATCH /flows/:id` | thêm `meta.warnings`; tạo revision; lưu `position` |

Upgrade note (CHANGELOG + docs) phải nêu đủ năm dòng trên và câu SQL tìm flow có node `mail`:

```sql
SELECT id, site_id, name FROM lumibase_flows
WHERE jsonb_path_exists(graph, '$.nodes[*] ? (@.key == "mail")');
```

**Bật `flows.mail`:** doctor trước (`mail.legacyNodes` cho biết flow nào sẽ bắt đầu lỗi `FLOW_MAIL_BODY_REQUIRED`), sửa các node đó, rồi bật.

**Rollback:**

- Tắt `flows.mail`: node trơ lại ngay ở node kế tiếp. Ledger, revision, `flowsMail` giữ nguyên.
- Một flow: `revert` về revision trước.
- Hạ code về N-1: hai bảng mới bị bỏ qua; `dispatchId` trong job bị consumer cũ bỏ qua; node `mail` về stub. Flow đã chuyển sang Branched_Condition vẫn chạy đúng trên N-1 vì runner đã hỗ trợ `branches` từ J10. Mail_V2_Node trên N-1 quay về trả `{ queued: true }` giả: ghi trong upgrade note.
- Migration không gỡ.

**Gỡ flag:** `removeBy: 2027-12-31`. Khi gỡ, đường "tắt" biến mất và Legacy_Mail_Node sẽ ném lỗi ở mọi site: việc đó cần upgrade note riêng (ghi vào backlog B341).

## 12. Threat model

| # | Mối đe doạ | Biện pháp | Test (đột biến) |
|---|---|---|---|
| T1 | Open relay: webhook/form đưa địa chỉ tuỳ ý vào `to` | danh sách cho phép, mặc định chỉ user của site; tất cả hoặc không | bỏ kiểm allowlist → test đỏ |
| T2 | Tiêm header qua subject hoặc địa chỉ (CR/LF) | làm sạch subject; địa chỉ kiểm chặt; không có header tuỳ biến | bỏ làm sạch → test thấy `\r\nBcc:` tới transport giả |
| T3 | Tiêm HTML qua dữ liệu run | biến dữ liệu chỉ qua `{{ }}`; từ chối `{{{ }}}` | bỏ kiểm ba ngoặc → `<script>` xuất hiện trong html |
| T4 | Đọc prototype / `env` qua đường dẫn biến | resolver chỉ `input`/`steps`, own property; `vars` không prototype | dùng `{}` thường → `{{constructor}}` render ra mã hàm |
| T5 | Vòng lặp flow đốt hạn mức gửi | ngân sách theo flow/giờ và site/ngày; `flow-run-quota` sẵn có | bỏ `takeQuotaCounters` → gửi lần thứ N+1 |
| T6 | Gửi trùng khi giao lại job | claim run + `dispatchId` + ledger unique | bỏ `ON CONFLICT` / bỏ điều kiện `pending` → 2 lần gọi transport |
| T7 | Chéo site: template, user, policy, ledger, revision | mọi truy vấn lọc `siteId`; RLS | bỏ `eq(siteId)` ở từng truy vấn → test hai site đỏ |
| T8 | Agent tự mở kênh gửi thư | `updateFlow` luôn park, người duyệt; `flowsMail` qua `upsertSetting` (never-autonomous); flag do admin bật | khai skill không dangerous → test park đỏ |
| T9 | Người không phải admin sửa flow qua skill | kiểm admin trong handler, kiểm lại người yêu cầu gốc | bỏ `admin(ctx)` → test đỏ |
| T10 | Prompt injection qua tên/mô tả/nội dung flow | mô tả skill đánh dấu là dữ liệu; kết quả không được đọc thành tham số | (rà soát, không có test tự động) |
| T11 | Lộ token webhook qua skill mới | che `triggerOptions.token` | bỏ che → test thấy token |
| T12 | Lộ PII qua audit / `flow_runs.steps` | chỉ số lượng và hash | test khẳng định không có `@` trong metadata và output |
| T13 | Dò địa chỉ bị suppression | output chỉ có số đếm; chỉ admin đọc run | — |
| T14 | Revert kích hoạt lại flow nguy hiểm | revert qua cùng cổng; agent revert phải được duyệt | — |
| T15 | Ghi đè run của site khác | `persistRunOutcome` lọc `site_id` + trạng thái | bỏ `eq(siteId)` → test đỏ |

Rủi ro còn lại, chấp nhận: (a) admin site tự thêm `@gmail.com` vào `allowedRecipients` thì site đó thành kênh gửi tới mọi địa chỉ Gmail trong ngân sách; (b) thư flow không có link unsubscribe, nên chỉ hợp cho thông báo vận hành, docs phải nói rõ; (c) subject được `renderTemplate` escape HTML (`render.ts:66,106`), `&` hiện thành `&amp;` trong tiêu đề: lỗi có sẵn của engine, ghi backlog.

Phát hiện ngoài phạm vi, ghi vào `out-of-scope-backlog.md` (số đặt chỗ B340–B349):

- **B340** `createFlow` / `deleteFlow` / `runFlow` dùng cùng phép kiểm site admin với REST và skill mới (**xong**, slice 9).
- **B341** gỡ flag `flows.mail` sẽ làm Legacy_Mail_Node ném lỗi: cần upgrade note khi gỡ.
- **B342** kết quả của mọi skill flow đi qua cùng một bộ lọc output (**xong**, slice 9).
- **B343** skill `runFlow` chạy qua cùng đường với run thủ công (**xong**, slice 9).
- **B344** `renderTemplate` escape HTML trong subject và text; tra biến bằng `in` (`render.ts:66,94,102`).
- **B345** `EmailModuleService.render` không kiểm `enabled` (`service.ts:158-165`).
- **B346** run `pending` không bao giờ được nhận (enqueue lỗi sau khi chèn, `routes/flows.ts:253-268`) không có gì dọn.

## 13. Giả định chưa kiểm

| # | Giả định | Ai kiểm, khi nào |
|---|---|---|
| A1 | E02 slice 1 (`humanOnly` trên `SkillDefinition`) đã có trên nhánh implementer; nếu chưa, dùng `NEVER_AUTONOMOUS_SKILLS` | implementer, trước task 6.2 |
| A2 | ~~`workerEnv` mang đủ binding~~ **Sai** (review P4): `workerEnv` chỉ chép chuỗi. `EmailService` được truyền qua `FlowRunExtras.email`, xem §15 | đã kiểm |
| A3 | Tick scheduler ở Docker và cron Workers đều gọi được thêm một sweep theo `scope` | implementer, task 2.4 |
| A4 | Harness lưu args lúc park và truyền lại nguyên vẹn khi approval chạy; `services.requester` cho biết người yêu cầu gốc (đọc ở `backend-templates/agent-tools.ts:22-36`, chưa đọc đường thực thi approval) | implementer, task 6.2 |
| A5 | `EmailService.send` không có timeout riêng | implementer; nếu đúng, ghi backlog, không sửa trong epic |
| A6 | `loadSiteReleaseValues` + `resolveStoredSiteFlags` trả đúng trạng thái cho flag không có `siteSetting` (chỉ đọc chữ ký, chưa chạy) | implementer, task 5.1 |
| A7 | Không deployment nào có flow do API tạo với node `mail` đã mang `text`/`html`/`templateKey` (nếu có, chúng bắt đầu gửi thật khi flag bật: đúng ý, nhưng cần nêu trong upgrade note) | ghi trong upgrade note |
| A8 | Studio test chạy được trong container (vitest + jsdom) | implementer |

## 14. Quyết định mở cho điều phối

- **OD-1 · Flag tắt thì node `mail` trơ hay ném lỗi.** Spec chọn **trơ, output trung thực** (§7.1) vì D7. Portfolio §4 viết "trả lỗi rõ ràng". Nếu điều phối muốn ném lỗi: đổi Requirement 4.2 và thêm một dòng vào upgrade note rằng mọi flow có node `mail` sẽ dừng ở node đó sau nâng cấp.
- **OD-2 · Khai `updateFlow` / `revertFlow` là never-autonomous ở đâu.** Phụ thuộc hợp đồng E02 slice 1 (A1). Nếu phải thêm tên vào `NEVER_AUTONOMOUS_SKILLS` thì E06 chạm hai dòng trong `ai-harness.ts`, không phải một như `portfolio.md` §3.4.
- **OD-3 · `registry.ts` do E01 sở hữu** nhưng E06 merge trước và cần thêm định nghĩa `flows.mail`. Đề nghị cho E06 thêm một định nghĩa như E07.
- **OD-4 · Agent bật flag.** Trước E01 không có skill nào; E06 không tự làm (tránh trùng `proposeFeatureChange`). Chấp nhận khoảng trống này tới khi E01 merge?
- **OD-5 · Mặc định người nhận.** Spec chọn "chỉ user của site" + danh sách cho phép. Nếu owner muốn mặc định rộng hơn (ví dụ mọi địa chỉ) thì T1 không còn biện pháp nào ngoài ngân sách.

## 15. Sửa đổi sau review vòng 1

Các mục dưới đây **thay** phần tương ứng ở trên; chỗ nào lệch thì mục này và `requirements.md` thắng. Lý do và bằng chứng: `review-log.md`.

| Điểm | Thay đổi | Thay chỗ nào |
|---|---|---|
| P1 | `runDueScheduledFlows` không ghi `updatedAt` ở cả hai câu UPDATE (`flow-scheduler.ts:184,209`). `updateFlowRecord` ghi `updatedAt = max(now, cũ + 1 ms)`. Chạy lẫn N-1: scheduler cũ còn đổi `updatedAt` → chỉ gây 409 giả, không ghi đè | §8 |
| P2 | Đường skill: `patch.triggerOptions.token` vắng hoặc `'***'` → giữ token đang lưu; giá trị khác → `FLOW_TOKEN_NOT_ALLOWED`. REST từ chối `'***'` (`400 VALIDATION`). Việc ghép token nằm trong `flow-agent-tools.ts`, trước khi gọi `updateFlowRecord` | §4.2 |
| P3 | Snapshot bỏ `triggerOptions.token`. Revert: `triggerOptions = { ...snapshot.triggerOptions, token: <token hiện tại nếu có> }`. Đổi webhook → loại khác → revert: webhook trả `WEBHOOK_NOT_CONFIGURED` cho tới khi đặt lại token | §8 |
| P4 | `FlowRunExtras.email?: EmailService \| null` (`flow-run-service.ts:38-43`), đưa vào env của run như `cache`. Dựng bằng `EmailService.fromEnv(<bindings đầy đủ>)` ở `cloudflare-flow-queue.ts`, `routes/flows.ts`, `serve.ts`. Node đọc `ctx.env.email`; không tự gọi `fromEnv(processEnv)`. `undefined` hoặc `null` → `FLOW_MAIL_NOT_CONFIGURED`. Test cắm transport giả qua chỗ này | §7.1 bước 4, §7.5, A2 |
| P5 | Sau bước flag, trước mọi thứ khác: `environmentNotificationsAllowed(db, siteId)` (`environments/isolation.ts:87-97`) `false` → trơ, `code: 'FLOW_MAIL_ENVIRONMENT'`. Doctor thêm check `mail.environment`. Đính chính nhỏ so với review: cổng này đã có một caller (`modules/notifications/agent-notifications.ts:126`) | §7.1 bước 1 |
| P6 | Tập (a) của §7.3: membership của site **và** `users.status = 'active'` **và** `users.is_anonymous = false` (`core.ts:150,206`; đăng ký công khai chèn `invited` kèm membership trước khi xác minh, `routes/auth.ts:815-836`) | §7.3 |
| P7 | Sweeper đóng cả `flow` và `ai_chat`, cùng hạn thuê, điều kiện `coalesce(started_at, created_at) < now − lease` | §5.3 |
| P8 | Có `dispatchId`: `SELECT` id run trước `admitFlowRun` (`flow-dispatch.ts:326`); có rồi → ack. `ON CONFLICT` giữ nguyên | §5.2 |
| P9 | Schedule: `dispatchId = 'slot:' + flow.nextRunAt.toISOString()` (giá trị **trước** khi đẩy). Event: `nanoid()` | §5.2 |
| P10 | Output không có `subject`. Lỗi transport: node ném đúng `FLOW_MAIL_DELIVERY_FAILED`; ledger `error` và audit chỉ lưu `{ transport, retryable }`. Message từ chối người nhận chỉ nêu số lượng | §3.2, §7.1 bước 12, §7.6 |
| P11 | Không hoàn ngân sách khi `transport.send` thất bại. Ledger `failed` nghĩa là "có thể đã gửi một phần". Từ chối trước bước 10 không trừ gì | §7.1 bước 12, §10 |
| P12 | `pathValid = false` → `actions` chỉ có `error-edge`; `applyConditionUpgrade` từ chối hai action kia với `FLOW_UPGRADE_CHOICE_INVALID` | §3.1 |
| P13 | Cửa sổ ngày tính theo UTC. Upgrade note thêm dòng: graph đọc `steps.<mail>.queued` / `.to` / `.subject` thấy giá trị khác ngay sau nâng cấp. `packages/mcp-server/src/governed.ts:181`: đổi lý do của `update_flow` và hai con số đếm trong test đi kèm; không định tuyến lại tool. Migration `0097` viết tay theo cách repo đang làm, không dùng `pnpm db:generate` | §11, tasks 4.1 |

Trình tự §7.1 sau sửa đổi: `1 flag → 1a environment → 2 options → 3 db/siteId/runId → 4 ctx.env.email → 5 policy → 6 người nhận → 7 suppression → 8 nội dung → 9 claim ledger → 10 ngân sách → 11 gửi → 12 ledger + audit`.

## 16. Sai khác khi thực thi (người thực thi ghi, chờ reviewer)

| # | Khác gì | Vì sao |
|---|---|---|
| I1 | `updateFlow` nhận `{ id, baseUpdatedAt, change }`, `change` là `{ patch }` **hoặc** `{ conditionUpgrade }` (thay cho hai trường tuỳ chọn cạnh nhau ở §4.2) | Repo yêu cầu JSON Schema quảng bá khớp đúng với phép kiểm của server (`tool-schema-fidelity.test.ts`). "Đúng một trong hai" không biểu diễn được bằng hai trường tuỳ chọn; union thì được |
| I2 | `dispatchId` của lịch là `slot:<epoch ms>` thay cho ISO (P9) | Cùng nghĩa; `toISOString()` ném lỗi với giá trị ngày hỏng |
| I3 | Sweep run gián đoạn chạy mỗi giờ (cron Docker, `HOURLY_SWEEPS` ở Workers), không nằm trong tick mỗi phút | Hạn thuê tính bằng giờ; quét mỗi phút chỉ tốn truy vấn |
| I4 | Skill mới chạm `ai-harness.ts` ở: import, `flowSkills(...)` trong `Object.assign`, `env` của `SkillServices` | Doctor cần biết deployment có transport hay không. `humanOnly: true` khai trên skill; `NEVER_AUTONOMOUS_SKILLS` không đổi vì E02 slice 1 đã merge |
| I5 | `flow_revisions.approval_id` để trống với ghi từ skill | Harness chưa đưa id của approval cho skill; ghi ở B347 |
| I6 | Lỗi DB trong node `mail` thành `FLOW_MAIL_UNAVAILABLE`, không mang message | Message của driver chứa tham số, tức có thể chứa địa chỉ |
| I7 | Condition trong Studio có handle thứ ba **ERROR** (`onError`) | Cạnh `onError` của Condition cũ phải được vẽ đúng nghĩa của nó; trước đây nó nằm ở handle NO |
| I8 | `features/release-flags.md` không đổi | Trang đó không liệt kê từng flag mới; `flows.mail` được mô tả ở `flows-automation.md` |
| I9 | Slice 9 (điều phối giao thêm): `listFlows`, `createFlow`, `deleteFlow`, `runFlow` chuyển từ `ai-harness.ts` sang `flow-agent-tools.ts`, dùng chung `admit()` và bộ lọc output | Một phép kiểm và một bộ lọc cho mọi skill flow |
| I10 | Phép kiểm admin có ở mọi đường chạy: request dùng phép kiểm của request, job trong queue dùng `queuedFlowAccess` theo principal của job; job không có principal bị từ chối | REST không có người gọi vô danh; skill cũng vậy |
| I11 | `listFlows` chỉ lọc output, chưa kiểm site admin | Điều phối chỉ yêu cầu bộ lọc; thêm phép kiểm sẽ đổi quyền đọc hiện có. Chờ reviewer |
| I12 | `renderTemplate` đọc mỗi placeholder một lần, layout được điền quanh body; `flow-mail.ts` dùng lại đúng hàm này | Áp dụng cho module email và mailer của member; output chỉ đổi khi giá trị của biến chứa placeholder |
