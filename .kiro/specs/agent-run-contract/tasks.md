# Tasks — `agent-run-contract` (epic E03, issue #1116)

> Status: **S1–S10 đã ship trong v2.7.0** (verdict `accepted`, [review-verdict.md](review-verdict.md)); S11–S13 không xây, xem "Dưới vạch cắt". Requirements: [requirements.md](requirements.md). Design: [design.md](design.md).
> Nhánh implementer: `claude/v270-agent-run-contract`. Migration `0096`. Setup Impact 580–589. Backlog B320–B329.

## Quy ước cho mọi slice

- Mỗi slice là **một commit** build được, typecheck được, test của slice xanh. Thứ tự dưới đây là thứ tự commit.
- Đường dẫn tính từ `apps/cms/src/` trừ khi ghi đủ.
- Test DB đặt tên `*.db.integration.test.ts` theo mẫu sẵn có; chạy bằng `pnpm -F @lumibase/cms test <path>`. Không chạy toàn bộ suite trên DB dùng chung (AGENTS.md).
- **Mutation check** (hợp đồng operability §4): với mỗi test đánh dấu 🔒, implementer tạm gỡ đúng phép kiểm nêu trong cột "Gỡ gì", chạy lại, xác nhận **đỏ**, khôi phục, và ghi một dòng `đã gỡ X → test Y đỏ` vào `review-log.md`. Test 🔒 nào vẫn xanh khi gỡ là test hỏng, không phải việc xong.
- Không sửa, bỏ qua hay nới test có sẵn. Nếu một test có sẵn đỏ vì thay đổi của slice, dừng và ghi vào `review-log.md`.
- Báo cáo cuối ghi lệnh đã chạy và kết quả thật; phần chưa chạy ghi là chưa chạy.

## Vạch cắt

Nếu hết thời gian, bỏ **từ dưới lên**: S13 → S12 → S11 → S10. **S1–S9 là hợp đồng tối thiểu**; thiếu một slice trong đó thì epic chưa xong. Trong S1–S9, nếu buộc phải cắt nữa thì S4 (usage do Core đo) rời được mà không làm hỏng phần còn lại: payload trả `usage.metered: null` — nhưng phải báo điều phối vì đó là một nửa mục 1 của #1116.

Không bao giờ cắt: test 🔒 của slice đã làm, S8 (ma trận route) nếu S5 đã vào, và mục docs "Agent runbook" nếu S5 đã vào.

---

## S1 — Migration và schema

**Files:** `packages/database/src/schema/access.ts` (`agentScope` + CHECK), `packages/database/src/schema/ai.ts` (`ownerAgent`, `dispatchKey`, `principalAgentScope`, ba index), `packages/database/drizzle/0096_agent_run_contract.sql`, `packages/database/drizzle/meta/_journal.json`.

- [x] 1.1 Thêm cột/index/CHECK đúng design §3.1. Viết migration **bằng tay**, idempotent (`IF NOT EXISTS`), không snapshot (C12: `meta/` chỉ có `0000_snapshot.json`, `db:generate` sẽ sinh lại toàn bộ schema).
- [x] 1.2 Đầu file SQL có chú thích khoá và thời lượng (mẫu `0080_identity_pools.sql:50-58`): `agent_runs_site_created_idx` quét toàn bảng.
- [x] 1.3 Xác nhận `lumibase_agent_goals`/`_runs`/`_tool_calls` không có trong `rls-policies.sql` (design §3.1) và ghi backlog B320.

**Tests:**
- `packages/database` — test migration sẵn có: `migration-journal.test.ts` **sẽ đỏ trên nhánh này** vì `idx` nhảy từ 0093 sang 0096 (C13). Giữ 0096, không sửa test, báo đỏ có lý do; điều phối dồn số lúc tích hợp.
- `__tests__/agent-run-contract.schema.db.integration.test.ts`: (a) insert key `agent_scope='orchestra'` với prefix `lbk_pub_…` ⇒ vi phạm CHECK; (b) key `scope='organization'` + `agent_scope` ⇒ vi phạm; (c) `agent_scope='Ab'`/`'ab'` ⇒ vi phạm; (d) hai goal cùng `(site, owner_agent, dispatch_key)` ⇒ unique violation; cùng key khác owner ⇒ được; cùng key, một owner null một owner `'x-y'` ⇒ được; (e) chạy file migration **hai lần** ⇒ không lỗi.

**Done:** `pnpm db:migrate` trên DB trống và trên DB ở `0093` đều qua; `pnpm typecheck` xanh; code hiện tại (chưa slice nào khác) chạy test agent sẵn có xanh trên schema mới (chứng minh N-1, Req 12.4).

## S2 — Contracts và service đọc (admin)

**Files:** `packages/contracts/src/agent-runs.ts` (+ export ở `index.ts`), `services/agent-run-read-service.ts`, `routes/agent.ts` (thêm `GET /runs/:id`, `GET /goals/:id`; `GET /runs`, `GET /goals` đọc query), `services/agent-run-service.ts` (`listRuns` uỷ quyền sang service mới hoặc bị xoá nếu không còn nơi gọi).

- [x] 2.1 Zod: `RunListQuery`, `GoalListQuery`, `RunSummary`, cursor codec (`encodeCursor`/`decodeCursor`, base64url của `{v:1,id}`; giải mã lỗi ⇒ `null`).
- [x] 2.2 `AgentRunReadService` nhận `(db, siteId)`; mọi method nhận `access: RunAccess`. Ở slice này chỉ nhánh `admin` có người gọi, nhưng **chữ ký đã có `access`** và nhánh `agent` đã thêm điều kiện `owner_agent` — để S6 không phải mở lại SQL.
- [x] 2.3 Keyset bằng subquery theo dòng cursor (design §4.2). Tra dòng cursor trước; không thấy ⇒ ném `InvalidCursorError`.
- [x] 2.4 Route: không tham số ⇒ `data` y như hôm nay + `meta` (Req 1.5, 2.3).

**Tests** (`__tests__/agent-run-read.db.integration.test.ts`):
- `GET /runs/:id` đúng site ⇒ 200; id site khác ⇒ 404 🔒 *(gỡ `eq(siteId)` trong `getRun`)*.
- Phân trang: chèn 7 run với **cùng** `created_at` (ghi tay timestamp) + 5 run khác; duyệt `limit=3` tới hết ⇒ đủ 12 id, không lặp, đúng thứ tự 🔒 *(đổi so sánh thành chỉ `created_at <`)*.
- Chèn thêm 2 run giữa hai trang ⇒ các trang sau không chứa chúng, không mất dòng cũ.
- `cursor` rác / id không tồn tại / id của site khác ⇒ cùng `400 INVALID_CURSOR`, so sánh `toEqual` thân phản hồi 🔒 *(gỡ `site_id` trong truy vấn cursor)*.
- `status=failed&status=cancelled`, `goalId`, `stopReason=stale_unverified` lọc đúng; `limit=0`, `limit=201`, `status=bogus` ⇒ `400 VALIDATION`.
- Tương thích: không tham số ⇒ `data` có đúng các khoá của dòng run hiện tại (snapshot khoá), tối đa 50.
- `GET /goals?dispatchKey=` (cột có sẵn từ S1, ghi tay trong test) trả đúng một goal.

**Done:** Studio Mission Control (`missionControlApi.runs`) không cần sửa; test `routes/agent` sẵn có xanh.

## S3 — Result payload v1

**Files:** `packages/contracts/src/agent-runs.ts` (`RunResultV1`), `services/agent-run-read-service.ts` (`runResult`), `routes/agent.ts` (`GET /runs/:id/result`).

- [x] 3.1 Dựng payload theo design §4.3; **đọc run sau cùng** (design §7.5).
- [x] 3.2 `maskSecrets` lúc đọc; giới hạn 64 KiB ⇒ `{truncated:true,bytes}`; 200 tool call / 100 artifact ⇒ `truncated.*`.
- [x] 3.3 `?schemaVersion=`; phiên bản lạ ⇒ `400 UNSUPPORTED_SCHEMA_VERSION` kèm `supported`.
- [x] 3.4 Tách approvals / questions theo `QUESTION_KIND`.
- [x] 3.5 Quy tắc che theo `access` (design §8) viết ngay ở đây dù người gọi `agent` chưa tồn tại: `access.kind==='agent' && run.principalAgentScope !== access.scope` ⇒ withheld.

**Tests** (`__tests__/agent-run-result.db.integration.test.ts`):
- Run kết thúc: payload khớp `RunResultV1.parse`, `complete: true`, tool call theo thứ tự thời gian.
- Run `awaiting_approval`: 200, `complete: false`, có approval `pending`.
- Output chứa `{ apiKey: 'x', nested: { password: 'y' } }` ghi tay thẳng vào DB (bỏ qua mask lúc ghi) ⇒ trả `[masked]` 🔒 *(gỡ `maskSecrets` lúc đọc)*.
- Output 70 KiB ⇒ `{truncated:true}`; 201 tool call ⇒ 200 dòng + `truncated.toolCalls`.
- `usage.reported` = tổng `cost`; `usage.metered` null khi `metrics.usage` vắng.
- `schemaVersion=2` ⇒ 400 với `supported: [1]`.
- Site khác ⇒ 404 🔒 *(gỡ `site_id` ở truy vấn tool call — test phải chèn tool call cùng `run_id` giả ở site B để thấy rò)*.
- Unit: `runResult` với `access={kind:'agent',scope:'a'}` và run có `principal_agent_scope` = `'a'` / `null` / `'b'` ⇒ output có / withheld / withheld 🔒 *(gỡ phép so)*.

**Done:** một snapshot JSON mẫu của payload được đưa vào docs ở S9.

## S4 — Usage do Core đo

**Files:** `services/agent-run-usage-meter.ts`, `services/agent-run-worker.ts` (bọc `llm`, ghi trong `finally`), `services/agent-run-service.ts` (`recordMeteredUsage`).

- [x] 4.1 `meterLLM` theo design §6.
- [x] 4.2 Worker ghi `metrics.usage` trong `finally`; lỗi ghi ⇒ `console.warn`, không ném.
- [x] 4.3 (C8 rút lại) `cancelRun` giữ nguyên; meter ghi sau mỗi lời gọi model và lần cuối trong `finally` (design §6). Test cho đúng cuộc đua cancel/usage.

**Tests:**
- Unit `services/__tests__/agent-run-usage-meter.test.ts`: hai lời gọi có usage + một không ⇒ `{modelCalls:3, inputTokens, outputTokens, unreportedCalls:1}`; lời gọi ném ⇒ không đếm; `llm=null` ⇒ số không.
- DB `__tests__/agent-run-usage.db.integration.test.ts`: chạy `processAgentRunJob` với provider stub báo usage cố định và một skill stub trả `data.meta = { tokens: 999999, usd: 500 }` ⇒ `metrics.usage` = số của stub provider, `usage.reported.tokens` = 999999, hai số **khác nhau** 🔒 *(cho meter đọc `data.meta`)*.
- Run bị cancel giữa chừng ⇒ `metrics.usage` vẫn có, `stopReason` vẫn đúng.
- `recordMeteredUsage` ném ⇒ run vẫn `succeeded`.
- Tripwire `ai-harness-keys-context.test.ts` sẵn có vẫn xanh (không làm rơi provider nào của worker, DoD §2b).

**Done:** `usage.metered` xuất hiện trong payload của S3 cho run async.

## S5 — Flag, cột trên principal, admission ở hai guard, cổng trong router

> Slice bảo mật trung tâm. Sau slice này **chưa route nào** phục vụ scoped key đúng nghĩa (handler chưa lọc owner) — vì vậy `AGENT_SCOPED_ROUTES` ở slice này **rỗng**, và được điền từng dòng ở S6/S7 cùng lúc với handler tương ứng.

**Files:** `modules/release-flags/registry.ts` (một định nghĩa), `middleware/auth.ts` (`agentScope` trong `apiKeySnapshot`), `services/agent-scoped-credential.ts`, `middleware/studio-access.ts` (một dòng), `middleware/control-plane-access-guard.ts` (một dòng), `routes/agent.ts` (cổng 2 ở đầu router), `__tests__/security-guards.wiring.test.ts`.

- [x] 5.1 Flag `agent-runs.scoped-credentials`: `stage:'dark'`, `siteToggle:true`, `siteDefault:false`, `owner:'#1116'`, `removeBy:'2027-12-31'`.
- [x] 5.2 `agentScopeOf`, `matchAgentScopedRoute`, `agentScopeAdmission(c,{requireRoute})`, `admitsAgentScopedRequest`, `runAccessFor`, `runAccessForTransport` (design §3.3, §5.2, §5.3).
- [x] 5.3 Hai dòng admit, đúng vị trí design §5.2.
- [x] 5.4 Cổng 2: principal có `apiKey.agentScope != null` mà không qua admission ⇒ `403 AGENT_SCOPE_FORBIDDEN`.
- [x] 5.5 Kiểm **[Giả định]** `attachAccessBundle` luôn đặt `access` cho API key; nếu sai, ghi vào `review-log.md` trước khi tiếp.

**Tests:**
- Unit `services/__tests__/agent-scoped-credential.test.ts` (bảng): `agentScopeOf` trả null cho user, anonymous, key org, key publishable, key không scope, scope sai mẫu, principal có cả `userId` 🔒 *(gỡ từng điều kiện, mỗi điều kiện một ca)*. `matchAgentScopedRoute` (dùng bảng tạm trong test) từ chối `/runs/`, `/runs/x/retry`, `//runs`, `/runs/a%2Fb`, `/runs/..`, method chữ thường, `HEAD`.
- DB `__tests__/agent-scoped-admission.db.integration.test.ts`, app thật với chuỗi middleware thật:
  - Flag **tắt**, scoped key, mọi path control plane (lặp qua `CONTROL_PLANE_PATHS` và qua mọi route `agentRouter`) ⇒ thân phản hồi **bằng** thân mà một API key site thường nhận trên cùng request (so `toEqual` cả status lẫn JSON) 🔒 *(gỡ dòng flag trong admission — cần một route tạm trong allow-list của test)*.
  - Flag bật, allow-list rỗng ⇒ vẫn như trên.
  - Scoped key + role admin gắn tay ⇒ từ chối 🔒 *(gỡ `access.admin`)*.
  - Flag evaluator ném ⇒ từ chối (fail closed) 🔒 *(gỡ `try/catch` trả false)*.
  - Cổng 2: gọi thẳng `agentRouter` (không qua guard ngoài) bằng principal scoped ⇒ `AGENT_SCOPE_FORBIDDEN` ở mọi route 🔒 *(xoá cổng 2)*.
  - Key thu hồi / hết hạn ⇒ 401 (hợp đồng, không 🔒 — phép kiểm ở `withAuth`).
- `security-guards.wiring.test.ts`, khối mới: (a) cả hai guard chứa đúng một lời gọi `admitsAgentScopedRequest(c)`; (b) trong `control-plane-access-guard.ts` lời gọi đứng **sau** dòng `resolveSiteAdminAccess` và trước `auditSecurityGuardDenied`; (c) mọi `pattern.source` của `AGENT_SCOPED_ROUTES` bắt đầu bằng `^\/api\/v1\/agent\/` và kết thúc bằng `$`; (d) `agentRouter.use('*'` xuất hiện trước `agentRouter.get(` đầu tiên trong `routes/agent.ts`; (e) regex chuỗi guard của `index.ts` không đổi.
- `registry.test.ts` sẵn có xanh (ngày `removeBy`, khoá hợp lệ).
- Đo và ghi vào `review-log.md`: sau khi tắt Flag, bao lâu thì request kế tiếp bị từ chối (cache của `evaluateReleaseFlags`).

**Done:** `GET /api/v1/release-flags` trả flag mới; không hành vi nào của principal hiện có thay đổi (toàn bộ test `middleware/__tests__` và `routes` liên quan xanh).

## S6 — Scoped key nộp goal; dispatch key

**Files:** `routes/agent.ts` (`POST /goals`), `services/agent-run-service.ts` (`AgentRunEnvelope.principalAgentScope`, `createRun` ghi cột; xuất `isUniqueViolation` kèm tên constraint), `services/agent-scoped-credential.ts` (thêm dòng `goal.submit` vào allow-list), `packages/contracts/src/agent-runs.ts` (`dispatchKey`).

- [x] 6.1 `dispatchKey` cho **mọi** người gọi: tra → replay / `DISPATCH_KEY_CONFLICT`; unique violation ⇒ tra lại (design §4.4). Vân tay = toàn bộ thân trừ `dispatchKey`, tính trước `maskSecrets`, chỉ lưu hash, gỡ khỏi mọi response (C2). Goal + run trong **một** transaction kể cả khi `admit` trả `tx` null (C1). Thứ tự kiểm theo design §7.1 bước 2 (C3). Replay trả `stopReason` (C4).
- [x] 6.2 Scoped key: `async` bắt buộc; ép `assigneeAgent`, `source`; allow-list khoá `budget` (C5); ghi `owner_agent`, `principal_agent_scope`.
- [x] 6.3 Giới hạn 20 in-flight theo scope ⇒ `429 AGENT_RUN_LIMIT` (design §7.4).
- [x] 6.4 `EffectiveCapabilityService.resolveApiKey`: key có `agent_scope` + bundle admin ⇒ deny `AGENT_SCOPE_ADMIN_FORBIDDEN` (design §7.3, C6). Không thêm code ở worker.
- [x] 6.5 Kiểm **[Giả định]** design §3.4: không nơi nào từ chối `agent_name` chứa `:`.

**Tests** (`__tests__/agent-scoped-submit.db.integration.test.ts`):
- Scoped key nộp `{assigneeAgent:'lumibase-copilot', source:'user'}` ⇒ dòng goal có `assignee_agent='ext:orchestra'`, `source='api'`, `owner_agent='orchestra'`; dòng run có `agent_name='ext:orchestra'`, `principal_agent_scope='orchestra'` 🔒 *(gỡ phép ghi đè `assigneeAgent`)*.
- `execution:'sync'` ⇒ `400 AGENT_SCOPE_ASYNC_ONLY`, không dòng nào được ghi.
- Chạy hết worker với skill đọc ⇒ run `succeeded` (chứng minh `ext:` không vỡ harness).
- Tạo agent role `orchestra` có grant autonomy cao; scoped key scope `orchestra` nộp skill nguy hiểm ⇒ run **park chờ duyệt**, không tự thực thi 🔒 *(đổi `agentNameForScope` thành trả nguyên scope)*.
- Dispatch key: gọi hai lần cùng thân ⇒ lần hai `200 replayed`, đếm goal = 1, run = 1, queue nhận 1 job 🔒 *(gỡ phép tra)*. Thân khác ⇒ 409. `Promise.all` 10 request cùng key ⇒ 1 goal, 1 run, và không lần nào trả `runId` null 🔒 *(mutation tay, ghi vào bảng của `review-log.md`: gỡ unique index trong một DB riêng rồi chạy ca này — không `DROP INDEX` trong test, C15; gỡ `db.transaction` của route ⇒ ca "lỗi giữa goal và run" đỏ)*. Ca lỗi giữa chừng: `ensureRun` ném sau khi goal insert, cấu hình **không** resolver ⇒ không còn goal nào mang dispatch key đó 🔒. Replay khi site đóng băng và khi đã đủ 20 in-flight ⇒ vẫn `200 replayed`. Lần enqueue đầu hỏng ⇒ replay trả `status:'failed'`, `stopReason:'enqueue_failed'`. Thân khác ở `description` / `budget` / `priority` ⇒ 409 🔒 *(băm lại chỉ bốn field cũ)*. `dispatchFingerprint` không có trong `GET /goals` của admin.
- Tên miền: scoped key `a` và `b` và admin dùng cùng `dispatchKey` ⇒ ba goal; `a` gọi lại không nhận goal của `b` 🔒 *(gỡ `owner` khỏi truy vấn tra)*.
- 20 run in-flight ⇒ request 21 nhận 429, không ghi.
- Site đóng băng ⇒ 423.
- Sửa policy đã gắn thành admin sau khi nộp ⇒ run `failed`, `metrics.code='AGENT_SCOPE_ADMIN_FORBIDDEN'`, không tool call nào được tạo 🔒 *(gỡ nhánh deny ở resolver)*. Cùng thao tác trong lúc run **đang chờ duyệt** rồi admin duyệt ⇒ không thực thi 🔒 *(cùng mutation; ca này là lý do phép kiểm nằm ở resolver)*.
- Scoped key gửi `budget:{maxPublishesPerHour:999}` hoặc `{vetoWindowMs:60000}` ⇒ `400 VALIDATION`, không ghi 🔒 *(gỡ allow-list)*; `{maxToolCalls:3}` ⇒ được. Admin gửi `budget` tự do như cũ.
- Thu hồi key sau khi nộp ⇒ run `failed` `capabilities_denied` (hợp đồng).
- Scoped key nộp `task.skillName='createApiKey'` ⇒ run kết thúc `denied`, không key nào được tạo (T15).
- Admin nộp goal như cũ ⇒ `owner_agent` null, `principal_agent_scope` null, response không đổi.

**Done:** scoped key nộp được goal và chỉ thế — mọi route đọc vẫn từ chối nó (S7 chưa vào).

## S7 — Scoped key đọc và huỷ cái của mình

**Files:** `routes/agent.ts` (`GET /goals`, `GET /goals/:id`, `GET /runs`, `GET /runs/:id`, `GET /runs/:id/result`, `POST /runs/:id/cancel` dùng `runAccessFor`), `services/agent-run-service.ts` (`cancelRun(…, access?)`), `services/agent-scoped-credential.ts` (thêm sáu dòng allow-list).

- [x] 7.1 Mỗi handler: `const access = await runAccessFor(c); if (!access) → 403 FORBIDDEN`.
- [x] 7.2 `cancelRun` thêm điều kiện owner ở **cả** lần đọc lẫn `UPDATE` (design §7.2).
- [x] 7.3 Hình dạng cho scoped key: `RunSummary` không `metrics`/`budget`; goal rút gọn (design §4.1, §4.4).
- [x] 7.4 Tool call đã duyệt (design §8 dòng 2, C10): với scoped key, chỉ trả input/output khi `toolName` thuộc danh sách tên core skill; khác ⇒ `outputWithheld:'approved_non_core_tool'`. Danh sách lấy từ registry core (không chép tay). Test: core skill đã duyệt ⇒ có output và output không chứa field ngoài quyền của key; tool call đã duyệt với tên external/tên lạ ⇒ withheld 🔒 *(gỡ phép kiểm tên)*; admin vẫn thấy.

**Tests** (`__tests__/agent-scoped-isolation.db.integration.test.ts`) — dựng: site A có scoped key `a1`, `a2` (scope khác nhau), một admin; site B có scoped key `b1` **cùng scope với `a1`**:
- `a1` đọc run của `a2`, run của admin, run transient của harness (`owner_agent` null, `assignee_agent='ext:<scope a1>'` ghi tay) ⇒ 404, và thân **bằng** thân của id không tồn tại 🔒 *(gỡ `owner_agent` khỏi `getRun`; ca "ghi tay assignee" bắt mutation đổi sang lọc theo `assignee_agent`)*.
- `GET /runs`, `GET /goals` của `a1` chỉ chứa dòng của nó; cursor là id run của `a2` ⇒ `INVALID_CURSOR` 🔒 *(gỡ lọc owner khỏi list; khỏi truy vấn cursor — hai mutation)*.
- `a1` cancel run của `a2` ⇒ `409 NOT_CANCELLABLE`, dòng không đổi (so `status`, `metrics`, `finished_at` trước/sau) 🔒 *(gỡ điều kiện owner khỏi `UPDATE` nhưng giữ ở lần đọc, rồi ngược lại — hai mutation, cả hai phải đỏ; ca thứ hai cần test đua: đổi `owner_agent` của goal giữa đọc và ghi bằng hook)*.
- `a1` cancel run của chính nó ⇒ 200, `stopReason='cancelled_by_agent'`.
- Chéo site: `b1` (cùng scope chuỗi) với header site B dùng id run của `a1` ⇒ 404 🔒 *(gỡ `site_id`)*; token `a1` + header site B ⇒ 401 (hợp đồng).
- Result của `a1` trên run own-executed ⇒ có `output`. Admin retry run đó (run mới chạy bằng quyền admin, skill trả field mà role của `a1` không đọc được) ⇒ `a1` đọc result run retry: `output:null`, `outputWithheld:'executed_by_other_principal'`, còn `status`/`toolName`/`usage` 🔒 *(gỡ phép so `principal_agent_scope`)*.
- Run của `a1` park → admin duyệt → thực thi: output mà `a1` đọc **không** chứa field ngoài quyền của `a1` (kiểm giả định 7.4).
- Payload của `a1` không có `decisionReason`, `requestedByPrincipal`, `metrics`, `goal.metadata`, `createdBy` (kiểm bằng tìm chuỗi khoá trong JSON) 🔒 *(trả dòng approval thô)*.
- Admin đọc mọi run của cả `a1`, `a2` ⇒ 200, có output.
- **Bật → ghi → tắt → bật** (Req 12.5): `a1` nộp và đọc; tắt Flag ⇒ `a1` 403 ở cả tám route, admin vẫn đọc được run đó; bật lại ⇒ `a1` đọc lại, payload `toEqual` lần đầu.

**Done:** hợp đồng của #1116 mục 1–3 chạy được đầu-cuối bằng scoped key trong một test "happy path" duy nhất: tạo key → nộp với dispatch key → poll `GET /runs/:id` tới `terminal` → `GET /result`.

## S8 — Ma trận route (tripwire)

**Files:** `__tests__/agent-scoped-route-matrix.db.integration.test.ts`, `services/agent-scoped-credential.ts` (xuất `AGENT_SCOPE_DENIED_ROUTES` — danh sách tường minh các route đã phân loại là từ chối).

- [x] 8.1 Test đọc `routes/agent.ts`, trích mọi `agentRouter.<method>('<path>'`. Mỗi route phải thuộc **đúng một** trong hai danh sách: allow-list hoặc denied-list. Route không thuộc danh sách nào ⇒ đỏ với thông báo "phân loại route mới cho scoped key".
- [x] 8.2 Với mỗi route trong denied-list: gửi request thật bằng scoped key, Flag bật ⇒ status 403, và **không dòng nào** trong `agent_goals`, `agent_runs`, `agent_approvals`, `kill_switch`, `settings` thay đổi (đếm trước/sau).
- [x] 8.3 Với mỗi tiền tố trong `CONTROL_PLANE_PATHS` trừ `/api/v1/agent`: `GET` và `POST` bằng scoped key ⇒ 403.
- [x] 8.4 `GET /api/v1/permissions/me` bằng scoped key ⇒ đúng phản hồi của API key site thường (không đổi).

🔒 *(thêm một route giả `agentRouter.get('/__probe'` trong bản sao nguồn mà test đọc ⇒ đỏ; đổi một `pattern` allow-list bỏ `$` ⇒ ca 8.2 của `/runs/:id/retry` đỏ)*.

**Done:** số route test thấy = số route trong bảng design §5.4 (ghi con số thật vào `review-log.md`; lúc viết spec là 48 route cũ + 5 mới).

## S9 — Cấp key, run-contract, docs, bookkeeping

**Files:** `routes/api-keys.ts`, `services/access-service.ts`, `packages/contracts/src/agent-tools/schemas.ts` (`agentScope` trong `createApiKey`), `routes/agent.ts` (`GET /run-contract`, thêm dòng allow-list cuối), `docs/{en,vi}/features/agent-run-contract.md`, `docs/{en,vi}/api/hono-api-spec.md`, `docs/{en,vi}/data-model.md`, `docs/{en,vi}/security/route-guards.md`, `apps/cms/openapi.yaml`, `CHANGELOG.md`, `.kiro/specs/admin-setup-wizard/setup-impact.md`, `.kiro/steering/out-of-scope-backlog.md`.

- [x] 9.1 `validateAgentScopeInput({ agentScope, publishable, scope, flagEnabled })` dùng chung cho route và `AccessService.createApiKey`. `AccessServiceDeps` thêm `agentScopesEnabled?: () => Promise<boolean>`, truyền từ `routes/ai.ts` và `routes/mcp.ts`; vắng ⇒ từ chối (C11). Flag tắt ⇒ `VALIDATION` "Unrecognized key"; publishable/org ⇒ `AGENT_SCOPE_INVALID`.
- [x] 9.2 `publicApiKey` (cả hai bản: `routes/api-keys.ts:188` và `access-service.ts`) trả `agentScope`; audit `api_key_created` có `agentScope`.
- [x] 9.3 `POST /api-keys/:id/roles` **và** `/:id/policies` (C7; mẫu `screenPublishableAttachment`, `routes/api-keys.ts:97`): quyền admin + key có `agent_scope` ⇒ `409 AGENT_SCOPE_ADMIN_ROLE`. Rotate không đổi `agent_scope` (test).
- [x] 9.4 `GET /run-contract` theo design §4.5 (check `migration` qua `information_schema`, C14). Upgrade note: migration trước, code sau.
- [x] 9.5 Docs feature (en + vi cùng commit; nêu `maskSecrets` che cả `email`/`phone`/`address`, và cách xử lý run `enqueue_failed`): tổng quan, ví dụ request/response, bảng mã lỗi, "payload là dữ liệu không tin cậy", giới hạn của meter, Multi-tenancy (shared vs isolated + cách verify), Upgrade, **Agent runbook** bảy dòng:

  | Năng lực | Lệnh / tool |
  |---|---|
  | Discover | `GET /api/v1/release-flags` → `agent-runs.scoped-credentials`; `GET /api/v1/agent/run-contract` |
  | Preflight | `run-contract.checks[]` (`migration`, `queue`, `scoped-credentials-flag`) |
  | Enable / disable | `PUT /api/v1/release-flags/site/agent-runs.scoped-credentials` (admin; **người**, theo D4) — implementer ghi đúng route thật của module flags |
  | Modify | skill `createApiKey { agentScope }` (park, người duyệt) → `revokeApiKey`; không sửa scope tại chỗ |
  | Upgrade | `resultSchemaVersions`; mục Upgrade của docs; migration `0096` |
  | Verify | `GET /run-contract` bằng scoped key ⇒ `principal.kind='agent'`; skill `getAgentRun` |
  | Roll back | tắt Flag; `revokeApiKey` (cách duy nhất dừng **mọi** đường, kể cả MCP — ở đó key chạy dưới tên `lumibase-copilot`); dữ liệu giữ nguyên |
- [x] 9.6 Docs i18n: chạy đủ quy trình CLAUDE.md (`docs:i18n:parity` → `verify` → `stamp-pair … --verified` → `detect` → bỏ artefact).
- [x] 9.7 Setup Impact: một dòng (số lấy bằng `pnpm registry:check` ngay trước khi merge; khoảng 580–589), kết quả dự kiến `n/a` kèm lý do.
- [x] 9.8 Ghi backlog (xem dưới). CHANGELOG mục Added + upgrade note về index trên `lumibase_agent_runs`.
- [x] 9.9 DoD §2d: đối chiếu `apps/studio/NATIVE_HOST_CONTRACT.md`, ghi kết quả.
- [x] 9.10 Ghi chú tích hợp cho E01 trong `review-log.md`: flag này phải nằm trong danh sách "chỉ người đổi" (D4, design T16); catalog mục `agent-runs` đọc `GET /run-contract`.

**Tests** (`__tests__/agent-scoped-keys.db.integration.test.ts`):
- Flag tắt: `POST /api-keys {agentScope}` ⇒ 400, không key nào được tạo 🔒 *(gỡ nhánh flag ⇒ key được tạo)*. Skill `createApiKey {agentScope}` qua `executeApproved` khi Flag tắt ⇒ lỗi, không key.
- Flag bật: tạo ⇒ cột có giá trị; `metadata:{agentScope:'evil'}` không kèm field thật ⇒ cột null và key **không** qua admission 🔒 *(cho `agentScopeOf` đọc metadata)*.
- `publishable:true` + `agentScope` ⇒ `AGENT_SCOPE_INVALID`; scope `'Ab'`, `'a'`, `'ext:x'` ⇒ `AGENT_SCOPE_INVALID`.
- Gắn role admin ⇒ 409 🔒. Rotate ⇒ scope giữ nguyên, token cũ 401, token mới qua admission.
- Không có route/skill nào `UPDATE … agent_scope` (source-scan: chuỗi `agentScope:` chỉ xuất hiện trong `insert` của hai nơi tạo key).
- `GET /run-contract`: admin ⇒ `principal.kind='admin'`; scoped key ⇒ `agent`; queue vắng ⇒ `checks.queue.ok=false, code='ASYNC_UNAVAILABLE'`; không ghi dòng nào.
- OpenAPI test sẵn có xanh.

**Done:** `pnpm typecheck`, `pnpm lint`, các file test của S1–S9 xanh; docs cặp en/vi đọc `up-to-date` ở `docs:i18n:detect`.

---

## Dưới vạch cắt

> **Trạng thái khi phát hành v2.7.0 (rà 2026-12-25, phiên quality):** S1–S9 đã ship và đã được tick ở trên; mỗi
> acceptance criterion có test trong [`test-catalog.json`](test-catalog.json) (`pnpm test:catalog E03`).
> **S10 đã ship** (`7eaf3164`: `getAgentRun`, `listAgentRuns`; Req 12.3). **S11, S12, S13 không được xây**:
> Req 11.2–11.4 (`POST /runs/:id/settle`, bộ lọc và nút "Settle & retry" trong Studio) còn mở ở **B329** (gốc: B82), đo usage
> ở đoạn resume sau duyệt còn mở ở **B322**. Không docs, CHANGELOG hay descriptor nào nói các phần này đã có.


## S10 — Skill đọc `getAgentRun`, `listAgentRuns` — **đã ship**

**Files:** `services/agent-run-tools.ts`, `services/ai-harness.ts` (một field + một dòng, design §12 — **thống nhất với E02 trước**), `routes/mcp.ts` (dựng `agentRuns` context bằng `runAccessForTransport`), `packages/contracts/src/agent-tools/schemas.ts` + `packages/ai-skills/src/skills.ts` (khối cuối file), fixture `packages/mcp-server` nếu test đồng bộ registry yêu cầu.

**Tests:** editor có `items:read` gọi skill ⇒ `FORBIDDEN` 🔒 *(gỡ `access()`)*; scoped key qua MCP đọc run của mình ⇒ được, của người khác ⇒ `NOT_FOUND` 🔒; Flag tắt ⇒ scoped key `FORBIDDEN`; worker path ⇒ `NOT_CONFIGURED`; test đồng bộ registry skill xanh.

**Done:** docs ghi cảnh báo "mỗi tools/call tạo một run" (design §4.7).

## S11 — Settle run `stale_unverified` (API) — **không xây trong v2.7.0 (B329)**

**Files:** `services/agent-run-service.ts` (`settleUnknownExecution`), `routes/agent.ts` (`POST /runs/:id/settle`), denied-list của S8.

**Tests:** run `failed` + tool call `running` ⇒ retry `RUN_OUTCOME_UNKNOWN`; settle bằng phiên admin ⇒ tool call `failed`, `metrics.outcomeUnknown=false`, `activity` có `agent_run.settled`; retry sau đó 201. API key org (admin) ⇒ `403 HUMAN_REQUIRED` 🔒 *(đổi sang kiểm `controlPlaneAdmin`)*; scoped key ⇒ 403 ở guard; run đang chạy ⇒ `409 RUN_ACTIVE` 🔒; hai settle đồng thời ⇒ một dòng activity.

## S12 — Studio: lọc `stale_unverified`, "Settle & retry" — **không xây trong v2.7.0 (B329)**

**Files:** `apps/studio/src/modules/mission-control/api.ts`, trang hiển thị run (implementer xác định: `activity-feed.tsx` hoặc `goals-page.tsx`), `apps/studio/src/locales/*` (chỉ khoá trong namespace mission-control).

**Tests:** component test: bộ lọc gọi `?stopReason=stale_unverified`; danh sách rỗng có empty state thiết kế (rule #10 — bộ lọc là select); nút cần xác nhận; lỗi `HUMAN_REQUIRED` hiển thị thông báo.

## S13 — Đo usage ở đoạn resume sau duyệt — **không xây trong v2.7.0 (B322)**

**Files:** handler `POST /approvals/:id/decide` trong `routes/agent.ts` (**vùng của E02** — chỉ làm khi E02 đã merge và đồng ý vùng dòng).

**Tests:** run park → duyệt → `usage.metered` cộng thêm token của đoạn resume.

---

## Ghi backlog (S9.8)

| Id | Nội dung |
|---|---|
| B320 | `lumibase_agent_goals` / `_runs` / `_tool_calls` / `_approvals` không có trong `rls-policies.sql` (thuộc B127/E12) |
| B321 | Event log theo run + `GET /runs/:id/events` + SSE (design §11.3), gắn với B82(c) |
| B322 | Meter không đo embedding, MT, lời gọi model ném lỗi, và đoạn resume sau duyệt (nếu S13 bị cắt) |
| B323 | Poll bằng MCP tool tạo một run mỗi lần (mọi skill đọc đều thế, `ai-harness.ts:3446`) |
| B324 | `stopReason` lọc bằng JSONB không index |
| B325 | Scoped key không đọc được `GET /agent/tools`; orchestrator phải dùng MCP `tools/list` hoặc docs |
| B326 | Output cũ vẫn đọc được sau khi quyền của key bị thu hẹp (design §8, T9) |
| B327–B329 | Dự phòng cho phát hiện trong lúc làm |

## Kiểm tra cuối (implementer chạy, ghi kết quả thật)

```bash
pnpm typecheck
pnpm lint
pnpm -F @lumibase/database test
pnpm -F @lumibase/cms test src/__tests__/security-guards.wiring.test.ts
pnpm -F @lumibase/cms test src/__tests__/agent-run-contract.schema.db.integration.test.ts \
  src/__tests__/agent-run-read.db.integration.test.ts src/__tests__/agent-run-result.db.integration.test.ts \
  src/__tests__/agent-run-usage.db.integration.test.ts src/__tests__/agent-scoped-admission.db.integration.test.ts \
  src/__tests__/agent-scoped-submit.db.integration.test.ts src/__tests__/agent-scoped-isolation.db.integration.test.ts \
  src/__tests__/agent-scoped-route-matrix.db.integration.test.ts src/__tests__/agent-scoped-keys.db.integration.test.ts
pnpm -F @lumibase/cms test src/routes src/middleware src/services/__tests__   # hồi quy vùng chạm
pnpm docs:i18n:detect
```

Suite đầy đủ `pnpm -F @lumibase/cms test` do điều phối chạy lại khi tích hợp.
