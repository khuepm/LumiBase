# Implementation Plan — `governed-mcp-parity` (v2.8.0 · E04)

> Đọc `requirements.md` và `design.md` trước. Mỗi mục `- [ ]` là **một commit**: build và test xanh
> sau commit đó. Nhánh của implementer do điều phối cấp. Đường dẫn rút gọn như design
> (`mcp/` = `packages/mcp-server/src/`, `cms/` = `apps/cms/src/`).

## Quy ước chung cho mọi slice

- **Trước khi viết code:** phản biện spec vào `review-log.md` (hợp đồng §3). Đặc biệt kiểm các
  **[Giả định]** của design §2 cho cụm mình sắp làm; cái nào sai thì ghi lại, research sửa spec.
- **Hai commit cho mỗi route có logic trong handler** (design §5.3): (1) chuyển nguyên vẹn ra service,
  test REST sẵn có xanh **không sửa**; (2) thêm operation + handler + fixture.
- **Test bảo mật kiểm bằng đột biến:** với mỗi test đánh dấu ⚠, tạm bỏ phép kiểm nêu trong cột "Đột
  biến", chạy, thấy đỏ, khôi phục. Ghi lệnh và kết quả thật vào `report.md`. Không commit đột biến.
- **Không sửa, bỏ qua hay nới test sẵn có để xanh.** Số đếm trong `S16` đổi là có chủ ý và nằm trong
  commit làm nó đổi.
- **File dùng chung:** `ai-harness.ts` — đúng một dòng `Object.assign` + một trường `SkillServices` +
  một dòng chuyển tiếp ở constructor, tất cả trong slice 0. Không cụm nào đụng lại file đó.
  `approval-human-only.ts` không sửa. `effective-capability-service.ts` không sửa.
- **Lệnh:** `pnpm -F @lumibase/contracts test`, `pnpm -F @lumibase/mcp-server test`,
  `pnpm -F @lumibase/cms test`, `pnpm typecheck`, `pnpm check:all`. Test `*.db.integration.test.ts`
  cần Postgres (`docker compose -f docker/docker-compose.yml up -d`).
- **Xong một slice** = mọi ô của slice đánh dấu, lệnh trên xanh, đột biến đã chạy, docs en + vi cùng
  commit với hành vi mà chúng mô tả.

---

## Slice 0 — Nền (phải xong trước mọi cụm)

### 0a. Bảng khai báo và factory, chưa có operation nào

- [ ] **0a.1 Kiểu và bảng rỗng.** `packages/contracts/src/agent-tools/operations/{types,index}.ts`:
  `OperationClass`, `OperationGate`, `GovernedOperation`, `GOVERNED_OPERATIONS = []`,
  `operationByTool`, `operationBySkill`, `OPERATION_SKILL_NAMES`; xuất từ
  `packages/contracts/src/agent-tools/index.ts`. Nối `input` của bảng vào `AgentToolSchemas`.
  - Test: `operations.test.ts` — tên skill và tên tool duy nhất; `input` là object `.strict()`;
    `gate`, `class`, `reversible` có mặt (kiểm cả lúc chạy, không chỉ kiểu); skill không trùng tên
    schema sẵn có trừ danh sách "mở rộng" tường minh (5 tên, design §2.5).
  - Xong khi: bảng rỗng biên dịch được ở cả ba gói; `pnpm typecheck` xanh.
  - _Requirements: 1.1, 1.2_
- [ ] **0a.2 `authorize(gate, principal)`.** `cms/modules/governed-operations/authorize.ts`, một hàm
  cho mỗi `kind` (design §4.2), nhận `MagicContext`, không nhận `c`.
  - Test ⚠ `authorize.db.integration.test.ts`, hai site: admin người / thành viên có quyền / thành
    viên không quyền / API key / principal site khác, cho từng `kind`.
  - Đột biến: cho `site-admin` trả `true` → đỏ; bỏ `siteId` khỏi context → đỏ.
  - _Requirements: 2.1, 2.6_
- [ ] **0a.3 Factory và context.** `cms/modules/governed-operations/{factory,context}.ts`:
  `operationSkills(context, requester, touched)`, `governedOperationsFor(c)`, `HANDLERS = {} satisfies …`.
  Chuỗi năm bước của design §4.3; `precheck` = gate + đích tồn tại.
  - Test: với một operation giả trong test (không vào bảng thật): thứ tự bước; `NOT_CONFIGURED` khi
    vắng context; `FORBIDDEN` khi vắng principal; `touched()` chỉ gọi sau gate.
  - Test ⚠ đột biến: bỏ bước `authorize` → đỏ; dùng `context.caller()` khi `requester()` có giá trị → đỏ.
  - _Requirements: 2.1, 2.2, 2.3, 2.7; B354 (fail closed)_
- [ ] **0a.4 Đăng ký.** Một dòng trong `buildCoreSkills` (`cms/services/ai-harness.ts`, cạnh dòng
  forms `:2740`), trường `governedOperations?` trong `SkillServices`, chuyển tiếp ở constructor
  (cạnh `:3105`); `cms/routes/mcp.ts` (cạnh `:226`, và `adminToolNames` `:176`); harness của đường
  duyệt ở `cms/routes/ai.ts` (cạnh `:245`).
  - Việc kèm theo: liệt kê 8 nơi `new AISecureHarness(` (design §5.1) trong `report.md`, ghi nơi nào
    có context và vì sao nơi còn lại không. Nếu đường duyệt của `/agent/approvals/:id/decide` không
    đi qua harness có context → **dừng, báo research** (design giả định là có).
  - Test: `cms/modules/governed-operations/__tests__/registry.test.ts` — mọi skill của bảng có trong
    `CORE_SKILLS`; class hiệu lực = class khai báo; capability có hậu tố ghi; `autonomous-capable`
    không mang tên `delete*` (Requirement 1.3–1.5). Với bảng rỗng test vẫn phải chạy (không `skip`).
  - _Requirements: 1.3, 1.4, 1.5_
- [ ] **0a.5 Golden class.** `operations/__golden__/classes.json` + test so với bảng; script nhỏ sinh
  bảng markdown cho docs từ golden.
  - _Requirements: 1.6; B352 (dễ đổi)_

### 0b. Parity harness và registry test

- [ ] **0b.1 `parity-harness.ts`.** `cms/modules/governed-operations/__tests__/parity-harness.ts`:
  nhận `(operation, fixture)`; dựng hai site và bộ principal của design §6; chạy REST (qua app thật)
  và skill (qua `harness.execute` với capability giải từ principal); khẳng định P1–P5.
  Test "mọi operation có fixture".
  - Xong khi: harness chạy được với operation giả của 0a.3 và đỏ đúng chỗ khi đột biến 0a.3 bật.
  - _Requirements: 2.8_
- [ ] **0b.2 Registry test theo hành vi.** `mcp/__tests__/governed-registry.test.ts` + helper
  `mcp/__tests__/fidelity/behaviour.ts` (client giả ghi `(method, path)`, bộ sinh args từ
  `inputSchema`). Khẳng định (a)–(e) của design §9. `S16` chuyển sang dùng chung helper, giữ số đếm.
  - Test ⚠ đột biến: xoá `pause_intent` khỏi `MUTATION_EXCEPTIONS` (`mcp/governed.ts:218-228`) → đỏ;
    thêm một tool giả `mark_done` gọi `POST` → đỏ; xoá một dòng khỏi `UNGOVERNED_MUTATIONS` → đỏ.
  - Xong khi: danh sách ngoại lệ "không sinh được args" rỗng, hoặc mỗi dòng có lý do.
  - _Requirements: 8.1–8.6_

### 0c. Bỏ F1 và gắn mã cho lời từ chối

- [ ] **0c.1 `GOVERNANCE_UNAVAILABLE`.** `mcp/governed.ts`: `dispatch` không còn trả `undefined` ở
  chế độ khác `off`; probe giữ lại lý do (`MCP_DISABLED` / thông điệp lỗi); thông báo theo design
  §7.2; `structuredContent` có `code`. `mcp/tools/index.ts:99-101`: bỏ `?? handler` cho nhánh đó.
  `harnessOnly` (`mcp/tools/_shared.ts:35-42`) dùng cùng mã.
  - Test: sửa **có chủ ý** các ca của `governed-fail-closed.test.ts` và `g2-transport-contract-repro`
    đang chốt hành vi fallback của `auto` (ví dụ S15) sang hành vi mới; liệt kê từng ca đổi trong
    commit message. Thêm: `auto` + site tắt MCP → không có request ghi nào; `auto` + probe 5xx → như
    vậy; lần gọi sau khi site bật → qua harness (không cache "không khả dụng").
  - Test ⚠ đột biến: trả `undefined` khi probe thất bại → đỏ.
  - _Requirements: 7.1, 7.2, 7.4, 7.7_
- [ ] **0c.2 `UNGOVERNED_TOOL` và dòng F2.** `refuseUngoverned` (`mcp/governed.ts:332-350`) mang mã;
  ở `auto`, mutation tool chưa có binding chạy REST và kết quả có thêm dòng
  `Note: executed over REST without agent governance (no governed mapping yet).`
  - Test: kết quả có dòng đó và vẫn là kết quả REST; `on` từ chối với mã; `off` không đổi.
  - _Requirements: 7.5_
- [ ] **0c.3 Banner và `instructions`.** `mcp/index.ts`: probe lúc khởi động (không chặn), dòng stderr
  khi không khả dụng; banner ở `off`; `instructions` của `initialize` nêu chế độ.
  - Test: stdout không bị ghi (stdout là transport); `instructions` theo từng chế độ.
  - _Requirements: 7.3, 7.8_
- [ ] **0c.4 Docs + CHANGELOG.** Trang MCP server (en + vi): bảng chế độ, hai mã lỗi mới, mục
  "Upgrade", đoạn "phạm vi bảo đảm" (Requirement 9). README của gói. CHANGELOG "Changed".
  Quy trình i18n của `CLAUDE.md` (parity → verify → stamp → detect).
  - _Requirements: 7.9, 9.1_

**Xong slice 0 khi:** không còn đường nào từ tool có binding tới REST ở chế độ khác `off`; registry
test xanh với 41 binding / 53 ungoverned; bảng operation rỗng nhưng mọi test của nó chạy.

---

## Slice 1 — Cụm A: mặt phẳng phân quyền (18 tool) — rủi ro cao nhất

Thứ tự trong cụm: việc ít logic route trước, để parity harness được dùng thật sớm.

- [ ] **1.1 Mở rộng `createRole`, `createPolicy`.** Schema chuẩn nhận `systemKey`; `enforceTfa`,
  `ipAllow`, `ipDeny`, `validFrom`, `validUntil`; handler sẵn có (`ai-harness.ts:1930`, `:1974`) được
  **thay** bằng handler operation gọi hàm service tách từ `roles.ts:119` / `policies.ts:117`, để phép
  sàng role public và `parentRefusal` áp dụng cho skill (hôm nay skill gọi `AccessService` — kiểm
  xem nó có đủ các phép đó không; nếu thiếu, đó là `skill-weaker-than-rest` có thật: báo riêng cho
  điều phối, không ghi chi tiết vào file đẩy lên).
  Chuyển hai tool sang binding sinh từ bảng; xoá hai dòng `UNGOVERNED_MUTATIONS`.
  - Test: parity fixture ⚠; test mã lỗi cho từng phép từ chối nghiệp vụ; cập nhật
    `canonical-agent-tool-schemas.json`.
  - Đột biến: bỏ phép sàng role public trong hàm service → đỏ.
  - _Requirements: 4.2, 2.4, 2.5_
- [ ] **1.2 Tách `roles.ts`** → `cms/services/role-operations.ts` (update, attach/detach policy,
  assign/remove user). Chỉ refactor. Test REST sẵn có xanh không sửa.
- [ ] **1.3 Operation: `updateRole`, `attachRolePolicy`, `detachRolePolicy`, `assignRoleUser`,
  `removeRoleUser`.** Bảng + handler + fixture. `bumpPermissionVersion` sau mỗi thao tác.
  - Test ⚠ parity P1–P5; test "permission version tăng" (Requirement 4.4).
  - Đột biến: bỏ kiểm policy managed; bỏ quy tắc uỷ quyền khi gán role (#1067) → đỏ.
- [ ] **1.4 Tách `policies.ts`** → `cms/services/policy-operations.ts`. Chỉ refactor.
- [ ] **1.5 Operation: `updatePolicy`, `add/update/deletePolicyPermission`, `attach/detachPolicyUser`.**
  - Test ⚠ parity; mã lỗi `screenPublicAction`, managed, xung đột.
- [ ] **1.6 Tách phần binding của `api-keys.ts`** (`:568-…`) → `cms/services/api-key-binding-operations.ts`.
- [ ] **1.7 Operation: `attach/detachApiKeyRole`, `attach/detachApiKeyPolicy`.** Gate
  `[site-admin, user-principal]`.
  - Test ⚠ parity; Requester là API key → `FORBIDDEN`.
- [ ] **1.8 `applyAccessImport`.** Gate `site-admin`; giới hạn kích thước manifest ở schema;
  `precheck` chạy `AccessImportService.dryRun` và từ chối manifest không hợp lệ trước khi park;
  tóm tắt dry-run đi vào thông tin của approval (dùng trường sẵn có của `parkForApproval` —
  **[Giả định]** `riskReason` / `contextMessage` đủ; nếu không, ghi B374 và chỉ hiện args).
  - Test ⚠ parity; manifest không hợp lệ → không approval.
- [ ] **1.9 Docs + sổ.** `ai-skills.md` (en + vi) bảng cụm A sinh từ golden; Setup Impact 621;
  CHANGELOG "Added". Cập nhật số đếm của registry test: 59 binding / 35 ungoverned.

**Xong cụm A khi:** 18 tool không còn trong `UNGOVERNED_MUTATIONS`; P1–P5 xanh cho cả 18; mọi đột
biến đã chạy và đỏ; không skill nào của cụm duyệt được bằng API key hay agent reviewer.

---

## Slice 2 — Cụm B: schema, dữ liệu, hệ thống (19 tool)

- [ ] **2.1 `createCollection` mở rộng + `updateCollection`, `upsertField`.** Gate `permission`
  (`schema:create` / `schema:update`). Đóng B91 (mô tả Copilot ↔ schema).
  - Test ⚠ parity với principal có `schema:update` nhưng không admin (bị backstop chặn — khẳng định
    đúng mã `CONTROL_PLANE_FORBIDDEN`, K-1).
- [ ] **2.2 `applySchema`.** Gate `schema:migrate`; `human-only`; giữ guard thay đổi rủi ro của route
  (`migrationPlan`) — cùng hàm service.
  - Test ⚠ parity; thay đổi rủi ro không có `migrationPlan` → cùng mã lỗi REST trả.
  - Đột biến: bỏ guard → đỏ.
- [ ] **2.3 Tách `materialize.ts`** → service; **2.4** operation `register/refresh/dropMaterialization`.
- [ ] **2.5 `restoreBackup`.** Đo giới hạn kích thước args của approval trước (cột, body limit của
  `/mcp`); chốt giới hạn trong schema và ghi số đo vào `report.md`. Vượt giới hạn → `VALIDATION` nêu
  đường thay thế.
  - Test ⚠ parity; test giới hạn.
- [ ] **2.6 `deleteMedia`.** Tách phần xoá của `media.ts:559` nếu cần. Gate `permission`
  (`media`, `delete`). Kiểm **[Giả định]** "không có thùng rác"; nếu có, `reversible: true` và báo
  research để xét lại class.
- [ ] **2.7 `installMarketplaceExtension`, `publishExtension`.** Tách hai handler của
  `marketplace.ts`. `publishExtension` ghi dữ liệu `site_id` null: fixture phải khẳng định một site
  không có `extensions:configure` không ghi được catalog chung (P1) và hai site không ghi đè của nhau
  ngoài quy tắc REST đã có.
- [ ] **2.8 `updateCdcSubscription` + mở rộng `replayCdcSubscription` (`cursor`).** Kiểm **[Giả định]**
  về guard của router change-feed (`cms/index.ts:632`).
- [ ] **2.9 `update_flow` gửi `base_updated_at`.** Chỉ sửa tool stdio (`mcp/tools/agent.ts:141-…`) và
  binding; skill không đổi. **Breaking** → CHANGELOG + upgrade note.
- [ ] **2.10 `updateIntent`, `pauseIntent`, `resumeIntent`, `scanIntent`.** Gate `site-admin`.
  - Test ⚠ P5 cho `updateIntent`: agent không tự nâng `autonomyCap` / ngân sách của intent đang chạy nó.
- [ ] **2.11 `updateTeam`.**
- [ ] **2.12 Docs + sổ.** Setup Impact 622; số đếm: 78 binding / 16 ungoverned.

**Xong cụm B khi:** như cụm A, cho 19 tool; `contract-narrower-than-tool` còn 0.

---

## Slice 3 — Cụm C: biên tập và nội dung (16 tool)

- [ ] **3.0 Chốt gate (O-5).** Đọc hết `release-service.ts` và `editorial-service.ts`; ghi vào
  `review-log.md` phép kiểm thật của từng thao tác; điều phối chốt gate của skill. Không bắt đầu
  3.1–3.2 trước khi có câu trả lời.
- [ ] **3.1 Release: `create/update/publish/deleteRelease`.** `publishRelease` dùng item service gắn
  **Requester** (`context.for(principal).itemService`).
  - Test ⚠ P3 riêng: Requester không có quyền publish một item trong release; admin duyệt → item đó
    không được publish (kết quả giống hệt REST với cùng Requester).
  - Đột biến: dùng item service của request hiện tại → đỏ.
- [ ] **3.2 Biên tập: `submitReview`, `approveContent`, `rejectContent`.** Gate theo kết quả 3.0 (mặc định của design §2.4).
- [ ] **3.3 Tách `presets.ts`** → service (`assertScopeAllowed` thành hàm nhận principal);
  **3.4** operation `create/update/deletePreset`, gate `owner-or-admin`.
  - Test ⚠: Requester sửa preset của người khác → `FORBIDDEN`; sửa theo chủ **hiện tại** của preset,
    không theo body (`presets.ts:242-245`).
- [ ] **3.5 Share: `createShare`, `revokeShare`.** Gate `user-principal`.
- [ ] **3.6 TM: `upsertTm`, `updateTm`, `deleteTm`, `translateText`.** Gate `permission` theo
  `translation-access.ts:45-51`; `translateText` tính vào ngân sách sinh nội dung như route.
  - Test ⚠ parity; publishable key và phiên frontend → từ chối (`translationAccessRefusal`).
- [ ] **3.7 Docs + sổ.** Setup Impact 623; số đếm: 94 binding / 0 ungoverned.

---

## Slice 4 — Dọn (chỉ khi cụm A, B, C đều xong)

- [ ] **4.1 Xoá `UNGOVERNED_MUTATIONS`**, ba lý do, nhánh F2, dòng "ungoverned" của 0c.2, và
  `REST_BODIES` cho tool đã chuyển. Registry test: mọi mutation tool có binding, không ngoại lệ.
  `auto` ≡ `on` (giữ cả hai tên).
  - _Requirements: 7.6, 8.3_
- [ ] **4.2 `feature.descriptor.ts`** cho `governed-operations` (D16) với check chỉ đọc của
  Requirement 10.2; điều phối đăng ký vào catalog khi tích hợp.
- [ ] **4.3 "Agent runbook"** (en + vi), bảy dòng của hợp đồng; đóng B70 trong backlog; thêm B370–B376.
- [ ] **4.4 `report.md`:** lệnh đã chạy, kết quả thật, đột biến đã thử, phần chưa chạy được.

---

## Đường cắt

Cắt từ dưới lên; mỗi mức vẫn là một bản giao được.

| Giữ đến | Giao được gì | Còn lại |
|---|---|---|
| **Slice 0** (tối thiểu) | 40 tool cũ hết rơi im lặng; registry test theo hành vi; nền cho các cụm | 53 tool vẫn REST, có dòng "ungoverned" |
| + **Cụm A** | Agent không tự cấp quyền qua stdio | 35 tool |
| + **Cụm B** | Hết đường mất dữ liệu / code mới / kênh ra ngoài ngoài quản trị | 16 tool nội dung |
| + **Cụm C** + slice 4 | Đủ epic; B70 đóng | — |

Trong một cụm, nếu thiếu thời gian: giao những operation đã đủ parity test, để phần còn lại trong
`UNGOVERNED_MUTATIONS` với lý do `no-skill`. **Không** giao operation thiếu parity test hoặc chưa
chạy đột biến. Nếu cắt trước slice 4 thì 4.2–4.4 vẫn làm cho phần đã giao.

Không cắt được: 0a.2, 0a.3, 0b.1, 0b.2, 0c.1 — thiếu chúng thì các cụm không có gì bảo đảm.

## Ước lượng

Slice 0: 1 implementer. Cụm A: 1 implementer (nhiều refactor route nhất). Cụm B và C chạy song song
được sau slice 0 nếu có hai implementer, vì chúng không chung file ngoài bảng `index.ts` (mỗi cụm
một file `operations/<cụm>.ts`, `handlers/<cụm>.ts`). Số đếm trong registry test là điểm xung đột
duy nhất khi merge: người merge sau cập nhật số.
