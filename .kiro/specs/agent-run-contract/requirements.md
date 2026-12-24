# Requirements Document — `agent-run-contract`: hợp đồng run cho orchestrator bên ngoài

> Status: **Draft — đã qua phản biện vòng 1** ([review-log.md](review-log.md)) (epic E03 v2.7.0, issue #1116).
> Design: [design.md](design.md). Tasks: [tasks.md](tasks.md).
> Quyết định áp dụng: D5 (`.kiro/specs/v2.7.0-portfolio/decisions.md`) — credential phạm vi agent ship sau flag, mặc định tắt, fail closed.

## Introduction

Một orchestrator bên ngoài ("Orchestra", #1116) nộp mỗi lần chạy một goal qua HTTP API. Đọc code tại `0185dc0b` cho thấy nó không thể hoàn tất một tác vụ từ đầu đến cuối:

- chỉ có `GET /api/v1/agent/runs` trả 50 dòng mới nhất của cả site, không lọc, không có `GET /runs/:id` (`apps/cms/src/routes/agent.ts:655`, `apps/cms/src/services/agent-run-service.ts:1293`);
- kết quả của skill nằm trong `lumibase_agent_tool_calls.output` (`packages/database/src/schema/ai.ts:407`) và không route nào trả nó ra;
- usage lưu theo run là thứ skill tự báo (`skillUsage(result.data)` đọc `data.meta`, `apps/cms/src/services/ai-harness.ts:543-552`), không phải số đo của Core;
- một API key phạm vi site **không vào được** `/api/v1/agent/*` bằng bất kỳ cách nào (hai guard chặn, xem design §1), nên orchestrator phải cầm phiên admin hoặc key tổ chức.

Spec này thêm: đọc một run, danh sách có lọc và phân trang cursor, payload kết quả có phiên bản, usage do Core đo, chống nộp trùng bằng dispatch key, và một **credential phạm vi agent** chỉ nộp, đọc và huỷ goal/run của chính nó.

**Ngoài phạm vi:** mục 4 của #1116 (collection làm state của orchestrator — câu hỏi hướng dẫn); SSE và event log (design §11.3); cho credential phạm vi agent retry run, quyết định approval hay trả lời question; checkpoint theo từng tool call (B82c).

## Glossary

- **Scoped key**: dòng `lumibase_api_keys` có `agent_scope` khác null.
- **Agent scope**: tên do admin đặt cho scoped key, ví dụ `orchestra`. Tên agent ghi trên goal và run là `ext:<scope>`.
- **Owned goal**: goal có `owner_agent = <scope>`. **Owned run**: run mà goal của nó là owned goal.
- **Own-executed run**: run có `principal_agent_scope = <scope>` — nó đã thực thi dưới quyền của chính scoped key đó.
- **Flag**: release flag `agent-runs.scoped-credentials`.
- **Admin**: principal qua được `withControlPlaneAccessGuard` như hôm nay.
- **Result payload**: thân của `GET /runs/:id/result`, có `schemaVersion`.

## Requirements

### Requirement 1: Đọc một run và danh sách run

**User Story:** Là orchestrator, tôi muốn đọc đúng run tôi đang chờ và duyệt danh sách mà không mất dòng, để việc poll không phụ thuộc vào lưu lượng của site.

#### Acceptance Criteria

1. `GET /api/v1/agent/runs/:id` SHALL trả `{ data: RunSummary }` (design §4.1) cho run thuộc site đang chọn; run không tồn tại, thuộc site khác, hoặc không phải owned run của scoped key đang gọi SHALL trả cùng một phản hồi `404 NOT_FOUND`.
2. `GET /api/v1/agent/runs` SHALL nhận `goalId`, `status` (lặp lại được), `stopReason`, `limit` (1–200, mặc định 50) và `cursor`; giá trị sai SHALL trả `400 VALIDATION` trước khi truy vấn.
3. THE danh sách SHALL sắp theo `(created_at desc, id desc)` và trả `meta.nextCursor` (null khi hết); duyệt hết bằng cursor SHALL trả mỗi run có sẵn lúc bắt đầu duyệt **đúng một lần**, kể cả khi nhiều run có cùng `created_at` tới mili giây và có run mới được thêm trong lúc duyệt.
4. WHEN `cursor` không giải mã được, trỏ tới run không còn tồn tại, hoặc trỏ tới run mà người gọi không được thấy THEN THE route SHALL trả `400 INVALID_CURSOR` với cùng một thân phản hồi cho cả ba trường hợp.
5. WHEN gọi không có tham số THEN THE route SHALL vẫn trả `{ data: [...] }` 50 dòng mới nhất với mọi field hiện có của dòng run; `meta` là phần thêm (tương thích ngược với Studio, `apps/studio/src/modules/mission-control/api.ts:395`).
6. Mọi truy vấn của Requirement này SHALL mang `site_id` của request.

### Requirement 2: Đọc goal

**User Story:** Là orchestrator, tôi muốn tìm goal theo khoá điều phối của tôi để đối soát mà không quét.

#### Acceptance Criteria

1. `GET /api/v1/agent/goals/:id` SHALL trả goal kèm `latestRun` (`RunSummary` hoặc null); quy tắc `404` như Req 1.1.
2. `GET /api/v1/agent/goals` SHALL nhận `dispatchKey`, `status`, `limit` (1–200, mặc định 100), `cursor`; phân trang và `INVALID_CURSOR` như Req 1.3–1.4.
3. WHEN gọi không có tham số THEN `GET /goals` SHALL giữ hành vi hiện tại (100 dòng mới nhất, `{ data }`).

### Requirement 3: Result payload có phiên bản

**User Story:** Là orchestrator, tôi muốn lấy kết quả có cấu trúc của một run theo một hợp đồng ổn định, để parse không vỡ khi Core thêm field.

#### Acceptance Criteria

1. `GET /api/v1/agent/runs/:id/result` SHALL trả `{ data: RunResult }` có `schemaVersion: 1` (design §4.3) gồm: run, goal rút gọn, tool calls theo thứ tự thời gian, approvals và questions của run, artifacts, `usage`, và `complete` (true khi run ở trạng thái kết thúc).
2. WHEN run chưa kết thúc THEN THE route SHALL vẫn trả `200` với `complete: false` và những gì đã ghi tới lúc đó.
3. THE payload SHALL giới hạn 200 tool call và 100 artifact; khi cắt bớt SHALL đặt `truncated.toolCalls` / `truncated.artifacts` là `true`.
4. Mỗi `input`, `output` của tool call và `content` của artifact SHALL đi qua `maskSecrets` lúc đọc và bị thay bằng `{ "truncated": true, "bytes": n }` khi vượt 64 KiB sau khi serialize.
5. Thêm field vào `RunResult` SHALL không đổi `schemaVersion`; đổi nghĩa hoặc bỏ field SHALL tăng `schemaVersion` và bản cũ còn được phục vụ qua `?schemaVersion=` trong ít nhất một minor release.
6. WHEN `?schemaVersion=` nêu phiên bản không hỗ trợ THEN THE route SHALL trả `400 UNSUPPORTED_SCHEMA_VERSION` kèm danh sách phiên bản hỗ trợ.

### Requirement 4: Usage do Core đo

**User Story:** Là orchestrator, tôi muốn biết run đã tiêu bao nhiêu theo số đo của Core, không theo lời skill tự khai.

#### Acceptance Criteria

1. THE worker `agent-runs` SHALL đếm token của mọi lời gọi model mà run thực hiện, tại ranh giới provider, và ghi vào `metrics.usage` của run khi run rời worker: `{ source: 'meter', modelCalls, inputTokens, outputTokens, unreportedCalls }`.
2. THE result payload SHALL trả `usage.metered` (giá trị trên, hoặc `null` khi run không đi qua worker có meter) **tách khỏi** `usage.reported` (tổng `cost` các tool call, ghi rõ `source: 'skill_report'`).
3. Một skill hoặc external tool trả `data.meta` bịa SHALL không làm đổi `usage.metered`.
4. Lời gọi model mà provider không báo usage SHALL được đếm trong `unreportedCalls`, không được ước lượng thành token.
5. WHEN ghi usage thất bại THEN trạng thái kết thúc của run SHALL không bị ảnh hưởng (best-effort, có log).

### Requirement 5: Dispatch key — nộp goal không trùng

**User Story:** Là orchestrator, tôi muốn nộp lại cùng một yêu cầu sau khi timeout mà không tạo run thứ hai.

#### Acceptance Criteria

1. `POST /api/v1/agent/goals` SHALL nhận `dispatchKey` tuỳ chọn (8–128 ký tự, `[A-Za-z0-9._:-]`).
2. WHEN một goal cùng `(site, owner, dispatchKey)` đã tồn tại và yêu cầu trùng dấu vân tay THEN THE route SHALL trả `200` với goal cũ, `runId`, `status` và `stopReason` của run mới nhất và `replayed: true`; không ghi goal, run hay job nào. Phép tra replay SHALL chạy trước phép kiểm freeze, queue và giới hạn in-flight, nên một lần gọi lại luôn nhận lại goal đã được nhận.
3. WHEN dispatch key đã tồn tại nhưng yêu cầu khác dấu vân tay THEN THE route SHALL trả `409 DISPATCH_KEY_CONFLICT` và không ghi gì.
4. Hai yêu cầu đồng thời cùng dispatch key SHALL tạo đúng một goal và đúng một run; tính duy nhất do unique index bảo đảm, không do đọc-rồi-ghi. Goal và run đầu tiên của nó SHALL được ghi trong **một** transaction ở mọi cấu hình (kể cả khi không có entitlement resolver): không bao giờ tồn tại goal mang dispatch key mà không có run.
6. Dấu vân tay SHALL phủ toàn bộ thân yêu cầu trừ `dispatchKey`, và SHALL không xuất hiện trong bất kỳ response nào.
5. Dispatch key SHALL được đặt tên miền theo owner: hai scoped key khác scope, hoặc một scoped key và một admin, dùng cùng một chuỗi SHALL không thấy và không va vào goal của nhau.

### Requirement 6: Credential phạm vi agent — cấp phát

**User Story:** Là admin, tôi muốn cấp cho executor bên ngoài một key chỉ làm được việc của nó, để không phải đưa token đặc quyền.

#### Acceptance Criteria

1. `POST /api/v1/api-keys` và skill `createApiKey` SHALL nhận `agentScope` (`^[a-z][a-z0-9_-]{2,47}$`) và ghi vào cột `agent_scope`; cả hai đường SHALL gọi chung một hàm kiểm tra.
2. WHILE Flag tắt cho site THE hai đường trên SHALL từ chối `agentScope` bằng `400 VALIDATION` như một field không được nhận, và không tạo key.
3. `agentScope` SHALL bị từ chối `400 AGENT_SCOPE_INVALID` khi đi cùng `publishable: true` hoặc key phạm vi tổ chức.
4. `agent_scope` SHALL bất biến sau khi tạo: rotate giữ nguyên, không route hay skill nào sửa hoặc xoá nó.
5. `metadata` do người tạo gửi lên SHALL không bao giờ được đọc như nguồn của agent scope.
6. Gắn role **hoặc policy** có quyền admin vào scoped key (`POST /api-keys/:id/roles`, `POST /api-keys/:id/policies`) SHALL bị từ chối `409 AGENT_SCOPE_ADMIN_ROLE`.
7. Tạo scoped key SHALL ghi audit `api_key_created` có `agentScope`; `createApiKey` vẫn thuộc `NEVER_AUTONOMOUS_SKILLS` (`ai-harness.ts:423-438`), nên agent chỉ đề xuất, người duyệt.
8. THE response tạo và liệt kê key SHALL trả `agentScope`.

### Requirement 7: Credential phạm vi agent — được vào đâu

**User Story:** Là owner, tôi muốn scoped key chỉ mở đúng các route của hợp đồng run, để principal mới không nới control plane.

#### Acceptance Criteria

1. WHILE Flag bật THE scoped key SHALL được vào đúng các cặp method + path trong bảng allow-list (design §5.1) và không route nào khác dưới `CONTROL_PLANE_PATHS` hoặc `STUDIO_ACCESS_PATH_PREFIXES`.
2. WHILE Flag tắt THE scoped key SHALL nhận trên mọi route control plane đúng phản hồi mà một API key site thường nhận hôm nay (`403 APP_ACCESS_DENIED`), không khác một byte ở mã lỗi.
3. Scoped key có bundle admin, key publishable, key phạm vi tổ chức và phiên người dùng SHALL không bao giờ được hưởng allow-list của scoped key.
4. THE allow-list SHALL so khớp **chính xác** method và path (không theo tiền tố); path có dấu `/` cuối, đoạn thừa hoặc method khác SHALL bị từ chối.
5. `agentRouter` SHALL có cổng thứ hai trong router: principal mang agent scope tới một route ngoài allow-list SHALL nhận `403 AGENT_SCOPE_FORBIDDEN` kể cả khi hai guard ngoài bị nới nhầm.
6. Một test SHALL liệt kê mọi route đăng ký trên `agentRouter` từ mã nguồn và khẳng định scoped key bị từ chối ở mọi route không có trong allow-list; thêm route mới mà không phân loại SHALL làm test đỏ.
7. Scoped key SHALL không quyết định approval, không trả lời question, không retry run, không đổi kill switch, constitution, autonomy, roles, tool secrets, receipts, memory, artifacts.
8. Trên content plane, scoped key SHALL hành xử đúng như một API key site có cùng role; spec này không thêm và không bớt quyền ở đó.

### Requirement 8: Credential phạm vi agent — chỉ thấy cái của mình

**User Story:** Là owner, tôi muốn một key không bao giờ chạm được run, goal hay approval của agent khác hay của người.

#### Acceptance Criteria

1. WHEN scoped key nộp goal THEN THE route SHALL ghi `owner_agent = <scope>`, ép `assigneeAgent = 'ext:<scope>'` và `source = 'api'`, bỏ qua giá trị client gửi cho hai field này; `execution` khác `async` SHALL bị từ chối `400 AGENT_SCOPE_ASYNC_ONLY`.
2. Mọi lệnh đọc, liệt kê và huỷ của scoped key SHALL lọc theo `owner_agent = <scope>` **trong câu SQL** (cùng với `site_id`), không lọc sau khi đọc.
3. Run hoặc goal không phải của scoped key SHALL trả `404 NOT_FOUND` giống hệt id không tồn tại (thân, status, và không có khác biệt quan sát được về việc ghi audit).
4. `POST /runs/:id/cancel` bởi scoped key trên run không phải của nó SHALL trả `409 NOT_CANCELLABLE` giống hệt id không tồn tại, và không đổi dòng nào.
5. Goal tạo trước migration, goal do người/flow/reconciler tạo, và goal transient của harness có `owner_agent` null SHALL không bao giờ thuộc về scoped key nào, kể cả khi `assignee_agent` của chúng trùng chuỗi.
6. Approval và question SHALL chỉ tới scoped key dưới dạng bản tóm tắt trong result payload của owned run (id, kind, status, các mốc thời gian); không có `decisionReason`, không có `requestedByPrincipal`, không có nội dung câu trả lời.
7. Hai site A và B: scoped key của A dùng id run/goal của B SHALL nhận `404`; token của A gửi kèm header site B SHALL bị `withAuth` từ chối như hôm nay (`middleware/auth.ts:357-363`).
8. Key bị thu hồi hoặc hết hạn SHALL bị từ chối `401` ở mọi route của hợp đồng; run đang xếp hàng của nó SHALL thất bại `capabilities_denied` khi worker nhận (hành vi sẵn có, `agent-run-worker.ts`, #472).
9. `budget` do scoped key gửi SHALL chỉ chứa `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs`; khoá khác SHALL bị từ chối `400 VALIDATION` và không ghi gì (scoped key không tự nới trần publish hay cửa sổ veto của mình).

### Requirement 9: Scoped key được đọc gì trong kết quả

**User Story:** Là owner, tôi muốn output của tool call — có thể chứa dữ liệu cá nhân hoặc đã giải mã — chỉ tới đúng principal đã được phép tạo ra nó.

#### Acceptance Criteria

1. Scoped key SHALL nhận `input` và `output` của tool call **chỉ** với own-executed run; nội dung đó SHALL không rộng hơn thứ chính key nhận được khi gọi cùng skill qua MCP hoặc content API (`principal_agent_scope` bằng scope của key đang gọi).
2. WHEN owned run đã thực thi dưới principal khác (ví dụ admin retry) THEN THE payload SHALL trả tool call với `output: null`, `input: null`, `outputWithheld: 'executed_by_other_principal'`; trạng thái, tên tool, thời gian và usage vẫn được trả.
3. Output trả cho scoped key SHALL luôn qua `maskSecrets` lúc đọc và giới hạn kích thước của Req 3.4.
4. `content` của artifact SHALL tuân cùng quy tắc với output (Req 9.1–9.2).
5. Admin SHALL nhận output đã mask của mọi run trong site.
6. Phép giải capability cho một API key có `agent_scope` SHALL từ chối (`AGENT_SCOPE_ADMIN_FORBIDDEN`) khi bundle của key là admin, ở **mọi** đường dùng chung resolver (worker, thực thi sau duyệt, MCP, chat); run đang chờ của key đó SHALL thất bại `capabilities_denied` thay vì thực thi.
7. `run.error` và `toolCall.error` SHALL được trả như đã lưu (đã qua `runErrorMessage`, `agent-run-service.ts:159`).
8. Với scoped key, tool call **đã qua duyệt** (`approval_id` khác null) SHALL chỉ trả `input`/`output` khi `toolName` thuộc danh sách core skill; mọi tên khác SHALL bị withheld (`outputWithheld: 'approved_non_core_tool'`).

### Requirement 10: Giới hạn cho scoped key

#### Acceptance Criteria

1. WHEN số owned run đang in-flight của một scope đạt 20 THEN `POST /goals` của scoped key đó SHALL trả `429 AGENT_RUN_LIMIT` và không ghi gì; giới hạn giữ đúng cả khi các request đua nhau.
2. Site bị kill switch đóng băng SHALL từ chối goal mới của scoped key bằng `423 FROZEN` như với mọi principal (`routes/agent.ts:109-117`).

### Requirement 11: Run `stale_unverified` (B82)

> AC 2–4 nằm **dưới vạch cắt** (tasks S11–S12): làm khi còn thời gian. AC 1 thuộc phần bắt buộc.

**User Story:** Là operator, tôi muốn tách các run bị bỏ rơi ra khỏi failure thường và mở khoá retry sau khi đã tự kiểm tra.

#### Acceptance Criteria

1. `GET /runs?stopReason=stale_unverified` SHALL chỉ trả các run có `metrics.stopReason` đó (Req 1.2).
2. `POST /api/v1/agent/runs/:id/settle` SHALL, với run đã kết thúc, chuyển mọi tool call còn `running` sang `failed` (`error: 'settled_by_operator'`), đặt `metrics.outcomeUnknown = false`, và ghi `activity` `agent_run.settled` kèm người quyết định; sau đó `retry` không còn bị `RUN_OUTCOME_UNKNOWN` chặn.
3. `settle` SHALL chỉ nhận phiên người là admin (`approvalDeciderFromAuth` trả `human`); API key mọi loại SHALL bị từ chối `403 HUMAN_REQUIRED`; run chưa kết thúc SHALL bị từ chối `409 RUN_ACTIVE`.
4. Studio Mission Control SHALL có bộ lọc `stale_unverified` và nút "Settle & retry" với hộp xác nhận nêu rõ side effect chưa được kiểm chứng.

### Requirement 12: Agent tự vận hành (hợp đồng operability)

#### Acceptance Criteria

1. THE Flag SHALL được khai trong `release-flags/registry.ts` với `stage: 'dark'`, `siteToggle: true`, `siteDefault: false`, `owner: '#1116'`, `removeBy` hợp lệ; `GET /api/v1/release-flags` trả nó.
2. `GET /api/v1/agent/run-contract` SHALL trả tài liệu máy đọc được (design §4.5): phiên bản payload hỗ trợ, giới hạn phân trang, trạng thái Flag, loại principal đang gọi, và danh sách `checks` (migration đã áp, queue khả dụng) mỗi cái có `ok` và mã lỗi.
3. *(Dưới vạch cắt, tasks S10.)* Skill đọc `getAgentRun` và `listAgentRuns` SHALL gọi chung service với route REST và áp cùng phạm vi sở hữu; khi transport không cung cấp ngữ cảnh SHALL trả `NOT_CONFIGURED`.
4. Migration SHALL chỉ thêm cột nullable và index; code N-1 chạy trên schema mới và code mới chạy khi Flag tắt SHALL không đổi hành vi hiện có. Thứ tự nâng cấp là migration trước, code sau: code mới trên schema cũ không xác thực được API key nào (`middleware/auth.ts:346` đọc mọi cột) — SHALL ghi trong upgrade note.
5. Test SHALL chứng minh: bật → nộp goal → tắt → scoped key bị từ chối, admin vẫn đọc được run → bật lại → scoped key đọc lại được đúng dữ liệu cũ.
6. Docs `docs/{en,vi}/features/agent-run-contract.md` SHALL có mục "Agent runbook" đủ bảy dòng Discover / Preflight / Enable / Modify / Upgrade / Verify / Roll back với lệnh cụ thể, và mục Multi-tenancy.

### Requirement 13: An toàn và kiểm chứng

#### Acceptance Criteria

1. Mỗi phép kiểm bảo mật ở Req 7–9 SHALL có test mà khi gỡ phép kiểm đó thì đỏ (mutation check, ghi lại trong báo cáo của implementer).
2. `security-guards.wiring.test.ts` SHALL ghim: thứ tự guard không đổi, lời gọi admission nằm trong cả hai guard, và bảng allow-list chỉ chứa path dưới `/api/v1/agent/`.
3. Không test có sẵn nào bị sửa, bỏ qua hay nới để xanh.

## Mã lỗi

| Mã | HTTP | Khi nào |
|---|---|---|
| `NOT_FOUND` | 404 | Run/goal không tồn tại, khác site, hoặc không thuộc scoped key (Req 1.1, 2.1, 8.3) |
| `VALIDATION` | 400 | Tham số sai; `agentScope` khi Flag tắt (Req 6.2) |
| `INVALID_CURSOR` | 400 | Req 1.4 |
| `UNSUPPORTED_SCHEMA_VERSION` | 400 | Req 3.6 |
| `DISPATCH_KEY_CONFLICT` | 409 | Req 5.3 |
| `AGENT_SCOPE_INVALID` | 400 | Req 6.3, tên sai mẫu |
| `AGENT_SCOPE_ADMIN_ROLE` | 409 | Req 6.6 |
| `AGENT_SCOPE_ASYNC_ONLY` | 400 | Req 8.1 |
| `AGENT_SCOPE_FORBIDDEN` | 403 | Cổng trong router (Req 7.5) |
| `AGENT_SCOPE_ADMIN_FORBIDDEN` | — (mã từ chối của resolver; `metrics.code` của run) | Req 9.6 |
| `AGENT_RUN_LIMIT` | 429 | Req 10.1 |
| `NOT_CANCELLABLE` | 409 | Sẵn có; cũng dùng cho run không thuộc scoped key (Req 8.4) |
| `HUMAN_REQUIRED` | 403 | Req 11.3 |
| `RUN_ACTIVE` | 409 | Sẵn có (retry); cũng dùng cho settle (Req 11.3) |
| `APP_ACCESS_DENIED` / `CONTROL_PLANE_FORBIDDEN` | 403 | Sẵn có; scoped key khi Flag tắt hoặc ngoài allow-list ở guard ngoài |
| `FROZEN`, `ASYNC_UNAVAILABLE`, `ENQUEUE_FAILED`, `UNAUTHENTICATED` | 423 / 400 / 503 / 401 | Sẵn có, không đổi |
