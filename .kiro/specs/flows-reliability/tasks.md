# Implementation Plan — Flows Reliability (E06, v2.7.0)

## Overview

Nhánh implementer: `claude/v270-flows-reliability`. Số đặt chỗ (`decisions.md`): migration `0098`, Setup Impact `600–609`, backlog `B340–B349`.

Thứ tự: sửa lỗi không đổi hành vi trước (position, run), rồi tới nền dữ liệu (revision), rồi những thứ đổi hành vi sau cổng (Condition, mail), cuối cùng là bề mặt cho agent và docs. Mỗi slice là **một commit** tự đứng được: typecheck và test xanh sau từng commit.

Quy ước cho mọi slice:

- Không sửa, bỏ qua hay nới test có sẵn để xanh. Test có sẵn đỏ vì hành vi đổi có chủ ý thì nêu trong báo cáo kèm lý do.
- Test bảo mật đánh dấu **[M]** phải qua kiểm đột biến: tạm bỏ phép kiểm trong code, chạy test, xác nhận đỏ, khôi phục. Ghi tên đột biến và kết quả vào báo cáo.
- Test DB thật đặt tên `*.db.integration.test.ts` như `flow-skipped-run.db.integration.test.ts`. Fake db không bắt được CAS (B81).
- File dùng chung: chỉ chạm đúng phần ghi ở cột "File" (`portfolio.md` §3.4).
- Báo cáo ghi lệnh đã chạy và kết quả thật; phần chưa chạy ghi là chưa chạy.

Lệnh kiểm chung:

```bash
pnpm typecheck
pnpm -F @lumibase/contracts test
pnpm -F @lumibase/cms test
pnpm -F @lumibase/studio test
```

## Tasks

### Slice 1 — Lưu toạ độ node (B116)

- [x] 1.1 Thêm `position` vào node của `flowSchema` và `flowNode` của contracts
  - File: `apps/cms/src/services/flow-management.ts` (`:17-25`), `packages/contracts/src/agent-tools/schemas.ts` (`:115-125`; sửa luôn chú thích sai ở `:300-301`)
  - Schema: `z.object({ x, y })` với `z.number().finite().min(-1e6).max(1e6)`, `.optional()`
  - Test: `flow-management` — POST → GET và PATCH → GET giữ `position`; `position` NaN / ngoài biên / sai kiểu → 400 `VALIDATION`; node không có `position` vẫn hợp lệ. Contracts — `createFlow` parse giữ `position`. Studio — `canvasToCanonical` → body → `graphToCanvas` giữ toạ độ (test thuần, không cần server)
  - Xong khi: test trên xanh; test golden schema MCP (#716) cập nhật theo đúng thay đổi (không nới)
  - _Requirements: 1.1–1.5_

### Slice 2 — Run thực thi tối đa một lần (B166)

- [x] 2.1 `claimPendingRun` + ghi kết quả có điều kiện
  - File: `apps/cms/src/services/flow-run-service.ts` (`:91-133,176,210`), `apps/cms/src/services/ai-chat-run-worker.ts` (`:30`)
  - Thay `markRunRunning` bằng `claimPendingRun` (trả boolean); `false` → return. `persistRunOutcome`, `persistAiChatOutcome` thêm `status = 'running'`
  - Test (DB thật): giao lại `flow:run` sau `success` → handler của node không chạy lần hai, dòng run không đổi **[M: bỏ điều kiện `pending`]**; hai `processFlowRunJob` song song trên một run → node chạy đúng 1 lần; ghi kết quả lên run đã `error` → không đổi **[M: bỏ điều kiện `running`]**; `ai:chat` giao lại → không chạy lại
  - _Requirements: 2.1–2.3, 2.7, 2.8_
- [x] 2.2 Event, schedule, webhook ghi kết quả qua `persistRunOutcome`
  - File: `apps/cms/src/services/flow-dispatch.ts` (`:361-364`), `apps/cms/src/routes/flows.ts` (`:121-124`)
  - Test: run của site A không bị UPDATE khi gọi với `siteId` của site B **[M: bỏ `eq(siteId)`]**
  - _Requirements: 2.3, 2.7_
- [x] 2.3 `dispatchId` và id run tất định cho `flow:event` / `flow:scheduled`
  - File: `apps/cms/src/services/flow-dispatch.ts` (`:37-46,116-120,153-157,232-238,346-350`), `apps/cms/src/services/flow-scheduler.ts` (`:197-201`), `apps/cms/src/cloudflare-flow-queue.ts` (`:44-56`)
  - Test (DB thật): cùng job giao hai lần → 1 run, node chạy 1 lần **[M: bỏ `onConflictDoNothing`]**; job không có `dispatchId` → chạy như cũ; job bị hoãn rồi chạy → 1 run; schema Cloudflare giữ `dispatchId` (test parse); hai site, cùng `flowId` giả và `dispatchId` → hai id khác nhau; job đã chạy xong được giao lại → **không** gọi `admitFlowRun`, không dòng `skipped` (review P8); schedule: hai job cùng slot → 1 run (review P9)
  - _Requirements: 2.4, 2.5, 2.8_
- [x] 2.4 `sweepInterruptedFlowRuns` gắn vào tick scheduler
  - File: `apps/cms/src/services/flow-run-service.ts`, `apps/cms/src/serve.ts` (`:1131-1139`), `apps/cms/src/cloudflare-cron-parity.ts` (theo mẫu sweep có `scope`)
  - Kiểm giả định A3 trước; nếu Workers không gắn được, làm Docker và ghi backlog
  - Đóng cả `flow` và `ai_chat`; so `coalesce(started_at, created_at)` (review P7)
  - Test (DB thật): run `running` quá hạn (cả hai loại, và dòng không có `started_at`) → `error` với `FLOW_RUN_INTERRUPTED`; run `running` còn hạn, run site ngoài `scope` → không đổi
  - _Requirements: 2.6_
  - Xong slice 2 khi: bốn task xanh; `flow-dispatch.test.ts`, `flow-run-deferral.test.ts`, `flow-skipped-run.db.integration.test.ts`, `cloudflare-flow-queue.test.ts` có sẵn vẫn xanh không sửa

### Slice 3 — Cảnh báo graph và hàm nâng cấp (contracts, thuần)

- [x] 3.1 `validateGraph` trả `warnings`; `flow-upgrade.ts`
  - File: `packages/contracts/src/schemas/flow-graph.ts`, mới `packages/contracts/src/schemas/flow-upgrade.ts`, `packages/contracts/src/schemas/index.ts`; `apps/cms/src/services/flow-service.ts` (`:183-203`: handler `condition` gọi `isConditionPathValid` và resolver dùng chung, hành vi không đổi)
  - Test: mỗi mã warning một ca dương và một ca âm; `ok` không đổi khi chỉ có warning; `analyzeFlowUpgrade` cho bốn mã; `applyConditionUpgrade` cho ba action + các ca `FLOW_UPGRADE_CHOICE_INVALID` (gồm `no-branch` / `end-on-false` khi `pathValid = false`, review P12); **test tương đương**: với graph gốc và graph sau `error-edge`, `runFlow` cho cùng đường đi ở cả ba ca (đúng, sai, ném lỗi); `flow-condition-security.test.ts` có sẵn vẫn xanh không sửa
  - Xong khi: `pnpm -F @lumibase/contracts test` và `pnpm -F @lumibase/cms test` xanh
  - _Requirements: 3.5–3.7, 7.1, 7.5_

### Slice 4 — Revision và một đường ghi

- [x] 4.1 Migration `0098`: `lumibase_flow_revisions`, `lumibase_flow_mail_sends`
  - File: `packages/database/src/schema/cms.ts`, `packages/database/drizzle/0098_*.sql` + `meta/_journal.json` (viết tay theo cách repo đang làm; điều phối dồn số khi tích hợp), `packages/database/migrations/rls-policies.sql` (thêm hai tên bảng)
  - Test: test cô lập hai site cho cả hai bảng (theo mẫu test RLS có sẵn); migration chạy được trên DB có dữ liệu flow cũ
  - _Requirements: 6.7, 6.9_
- [x] 4.2 `updateFlowRecord`; `PATCH` đi qua nó; `baseUpdatedAt`; `meta.warnings`
  - File: `apps/cms/src/services/flow-management.ts`, `apps/cms/src/routes/flows.ts` (`:31,156-234`)
  - Test (DB thật): PATCH tạo revision là ảnh trước; `baseUpdatedAt` lệch → 409, không ghi, không revision **[M: bỏ phép so]**; hai PATCH đồng thời cùng `baseUpdatedAt` → một 200, một 409; PATCH không có `baseUpdatedAt` vẫn ghi; cắt còn 50; POST/PATCH trả `meta.warnings`; flow site khác → 404 **[M]**; mọi test PATCH có sẵn vẫn xanh; tick scheduler không đổi `updated_at`; hai lần ghi liên tiếp cho hai `updatedAt` khác nhau (review P1); REST từ chối `token = '***'`
  - _Requirements: 5.4, 5.5, 6.1, 6.2, 6.6, 7.2, 7.3_
- [x] 4.3 `GET /:id/revisions`, `POST /:id/revisions/:revisionId/revert`
  - File: `apps/cms/src/routes/flows.ts` (đăng ký trước `/:id/runs`; sau `requireFlowAdmin`)
  - Test: revert khôi phục đúng sáu trường trừ `triggerOptions.token`, token hiện tại được giữ, snapshot không chứa token **[M: lưu nguyên `triggerOptions`]** (review P3); revert tạo revision (revert của revert quay lại); revert về snapshot `active` với graph không hợp lệ → 400, không ghi; revision của flow khác hoặc site khác → 404 **[M: bỏ `eq(siteId)`]**; không phải admin → 403 **[M]**; danh sách không trả `snapshot`
  - Cập nhật `apps/cms/src/__tests__/security-guards.wiring.test.ts` nếu test đó liệt kê route theo đường dẫn (`:189`)
  - _Requirements: 6.3–6.5, 6.8_

### Slice 5 — Node `mail` thật

- [x] 5.1 Flag `flows.mail` + `isFlowMailEnabled` + node trơ khi tắt
  - File: `apps/cms/src/modules/release-flags/registry.ts` (**một** định nghĩa; file của E01, xem OD-3), mới `apps/cms/src/services/flow-mail.ts`, `apps/cms/src/services/flow-service.ts` (`:86,329-332`: handler gọi lười sang `flow-mail.ts`; cập nhật `OPERATION_DOCS.mail`)
  - `FlowRunExtras.email` dựng ở `cloudflare-flow-queue.ts`, `routes/flows.ts`, `serve.ts` (review P4); cổng `environmentNotificationsAllowed` (review P5)
  - Test: Content Environment chưa bật thông báo → `FLOW_MAIL_ENVIRONMENT`, transport không được gọi **[M: bỏ cổng]**; flag tắt → output `FLOW_MAIL_DISABLED`, transport giả không được gọi, run đi tiếp `next`; đọc flag lỗi → coi như tắt; `GET /release-flags` có `flows.mail`; `registry.test.ts` xanh
  - _Requirements: 4.1, 4.2, 8.1, 8.3_
- [x] 5.2 Mail_Policy: đọc, validator ghi, env trần
  - File: `apps/cms/src/services/flow-mail.ts`, `apps/cms/src/services/settings-write-guard.ts` (thêm validator cho key `flowsMail`)
  - Test: mặc định; trường sai → giá trị chặt nhất; ghi sai dạng → `SETTING_INVALID`; vượt trần env → `SETTING_LIMIT_EXCEEDS_PLATFORM`; `allowedRecipients` có wildcard → từ chối
  - _Requirements: 4.15, 8.4_
- [x] 5.3 Người nhận: phân giải, kiểm dạng, danh sách cho phép, suppression
  - Test: địa chỉ ngoài danh sách → `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` và **không** địa chỉ nào được gửi **[M: bỏ allowlist]**; user của site B không hợp lệ cho flow của site A **[M: bỏ `eq(userSites.siteId)`]**; user `invited`, `suspended`, ẩn danh → `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` **[M: bỏ điều kiện status]** (review P6); message lỗi không chứa `@`; `@domain` khớp đúng domain, không khớp `evil-example.org` hay `a@x.example.org`; `"a@b.c\r\nBcc: x@y.z"`, `"a@b.c,x@y.z"`, `"A <a@b.c>"` → `FLOW_MAIL_RECIPIENT_INVALID` **[M]**; nội suy một phần trong `to` → `FLOW_MAIL_OPTIONS_INVALID`; vượt số lượng → `FLOW_MAIL_TOO_MANY_RECIPIENTS`; tất cả bị suppression → output `FLOW_MAIL_ALL_SUPPRESSED`, không gọi transport **[M: bỏ lọc]**
  - _Requirements: 4.5–4.8, 4.23_
- [x] 5.4 Nội dung: template site, nội tuyến, biến, chống tiêm
  - File: `apps/cms/src/services/flow-mail.ts`, `apps/cms/src/services/email/render.ts` (chỉ `export` regex ba ngoặc; không đổi hành vi)
  - Test: biến dữ liệu chứa `<script>` → bị escape trong html **[M]**; template dùng `{{{ name }}}` cho biến `{ path }` → `FLOW_MAIL_RAW_VARIABLE_REFUSED` **[M: bỏ quét]**; cùng phép kiểm áp cho layout; `{{constructor}}`, `{{__proto__}}` → rỗng **[M: dùng `{}` thay `Object.create(null)`]**; `path` trỏ `env.*` hoặc qua prototype → coi là thiếu **[M]**; subject có `\r\nBcc:` → transport nhận subject một dòng **[M: bỏ làm sạch]**; template site khác → `FLOW_MAIL_TEMPLATE_NOT_FOUND` **[M]**; template tắt → `_DISABLED`; cả `templateKey` lẫn nội tuyến → `FLOW_MAIL_OPTIONS_INVALID`; Legacy_Mail_Node khi flag bật → `FLOW_MAIL_BODY_REQUIRED`
  - _Requirements: 4.3, 4.9–4.13, 4.23_
- [x] 5.5 Ledger, ngân sách, gửi, audit
  - File: `apps/cms/src/services/flow-mail.ts`; `apps/cms/src/services/flow-run-service.ts` (`:152-161`) và `flow-dispatch.ts` (`:352-359`) thêm `flowId` vào env; `apps/cms/src/routes/flows.ts` (`:117-119`) truyền `cache`
  - Test (DB thật, transport giả): gọi handler hai lần cùng `(runId, nodeId)` → transport 1 lần, lần hai `FLOW_MAIL_DUPLICATE` **[M: bỏ `ON CONFLICT`]**; **đầu-cuối**: job `flow:event` giao hai lần → 1 thư; `flow:run` giao lại → 1 thư; vượt ngân sách flow/giờ và site/ngày → `FLOW_MAIL_BUDGET_EXCEEDED`, không gửi **[M: bỏ `takeQuotaCounters`]**; site B không bị trừ **[M: bỏ `siteId` trong key]**; không có cache → `FLOW_MAIL_QUOTA_UNAVAILABLE`; lần giao lại không trừ ngân sách lần hai; transport lỗi (chuỗi lỗi giả có chứa một địa chỉ) → ledger `failed`, ngân sách **không** hoàn, audit `flow_mail_failed`, và địa chỉ đó không xuất hiện trong lỗi node, ledger hay audit (review P10, P11); audit và output không chứa `@` **[M: thêm `to` vào output → test đỏ]**; không có transport → `FLOW_MAIL_NOT_CONFIGURED`
  - Test ON/OFF/ON: bật → gửi → tắt (node trơ) → bật lại: ledger và `flowsMail` còn nguyên
  - _Requirements: 4.4, 4.14, 4.16–4.22, 8.3, 8.7_
  - Xong slice 5 khi: năm task xanh; `flow-service.test.ts` có sẵn chỉ đổi ở phép khẳng định về stub `mail` (nêu trong báo cáo)

### Slice 6 — Doctor, upgrade, skill

- [x] 6.1 `GET /flows/doctor`, `POST /flows/:id/upgrade`
  - File: mới `apps/cms/src/services/flow-doctor.ts`, `apps/cms/src/routes/flows.ts` (đăng ký `doctor` trước `/:id`)
  - Test: mỗi check một ca pass và một ca không pass; `upgrade.flows` đúng cho flow mẫu của §1.2; upgrade `no-branch` → revision + graph đúng + sau đó điều kiện sai chạy nhánh B (chạy `runFlow` thật); lựa chọn sai → 400, không ghi; thiếu `baseUpdatedAt` → 400; site khác không thấy flow của nhau **[M]**; không phải admin → 403 **[M]**; flow **không** nâng cấp chạy y như trước (khẳng định D7)
  - _Requirements: 3.3–3.8, 8.1, 8.2, 8.5, 8.6_
- [x] 6.2 Skill `checkFlows`, `listFlowRevisions`, `updateFlow`, `revertFlow`
  - File: mới `apps/cms/src/services/flow-agent-tools.ts`; `packages/mcp-server/src/governed.ts` (`:181`, chỉ đổi lý do + hai số đếm trong test, review P13); `apps/cms/src/services/ai-harness.ts` (**một** dòng `Object.assign`; cách khai never-autonomous theo OD-2 / A1); `packages/contracts/src/agent-tools/schemas.ts`, `packages/ai-skills/src/skills.ts` (khối mới ở cuối file)
  - Kiểm giả định A4 trước
  - Test: `updateFlow` luôn park ở L4 **[M: bỏ khai dangerous / never-autonomous]**; reviewer agent không duyệt được; thiếu `flows:write` → từ chối; người yêu cầu không phải admin → `FORBIDDEN`, kể cả khi approval đã được duyệt **[M: bỏ `admin(ctx)`]**; flow site khác → `FLOW_NOT_FOUND` **[M]**; approval duyệt sau khi flow đổi → `FLOW_VERSION_CONFLICT`, flow không đổi; kết quả che token **[M]**; `patch.triggerOptions` vắng token hoặc `'***'` → token cũ còn nguyên; token khác → `FLOW_TOKEN_NOT_ALLOWED` **[M]** (review P2); `patch` có `siteId`/`id` → schema từ chối; `updateFlow` và `PATCH` cho cùng kết quả + cùng revision trên cùng input; test đồng bộ registry xanh
  - _Requirements: 5.1–5.8, 8.4_

### Slice 7 — Studio

- [x] 7.1 Condition vẽ `branches`; cảnh báo và chuyển đổi Legacy_Condition; warning trên node
  - File: `apps/studio/src/modules/automation/flow-editor.tsx` (`:204-220`, panel `:714-733`), `flow-node-types.tsx` (`:65-82`), locale en + vi
  - Test (vitest, theo mẫu `flow-editor-decision.test.tsx`): nối YES/NO → canonical có `branches.true/false`, không có `onError`; nhánh chưa nối → `null`; mở Legacy_Condition → có cảnh báo, kéo cạnh bị chặn; bấm chuyển đổi → canonical bằng `applyConditionUpgrade`; warning hiện trên đúng node
  - §2d native host: không thêm lời gọi `fetch` tương đối; dùng `studioFetch` như `flowsApi` (`flow-editor.tsx:94-108`)
  - _Requirements: 3.1, 3.9, 7.4_
- [x] 7.2 Node Send Mail: form mới; Save gửi `baseUpdatedAt`; danh sách revision + Revert
  - File: `flow-editor.tsx` (`:758-763`), `run-history-panel.tsx` (hiện bước `skipped`), locale
  - Dropdown template: trạng thái rỗng có thiết kế + liên kết tạo template (luật "No empty dropdowns", `CLAUDE.md` §10)
  - Test: form ghi đúng `FlowMailOptions`; 409 hiện thông báo tải lại; revert gọi đúng endpoint
  - _Requirements: 4.9, 5.5, 6.3_

### Slice 8 — Docs và sổ sách

- [x] 8.1 Docs song ngữ, CHANGELOG, registry
  - File: `docs/vi/features/flows-automation.md` (**nguồn là VI**, `sourceLang: vi`) rồi `docs/en/features/flows-automation.md`; `docs/{en,vi}/api/hono-api-spec.md`, `docs/{en,vi}/ai-skills.md`, `docs/{en,vi}/data-model.md`, `docs/{en,vi}/features/release-flags.md` (chỉ thêm dòng); `CHANGELOG.md`; `.kiro/specs/admin-setup-wizard/setup-impact.md` (dòng 600); `.kiro/steering/out-of-scope-backlog.md` (B116, B117, B166, B243 → `fixed`; thêm B340–B346 theo `design.md` §12)
  - Nội dung bắt buộc: mục **Upgrade** (năm dòng của `design.md` §11 + câu SQL + lưu ý N-1); mục **Agent runbook** đủ 7 dòng; mục Send Mail (chỉ cho thông báo vận hành, không có unsubscribe, người nhận, ngân sách, mã lỗi); sửa dòng "send email via Resend/SMTP" (`docs/en/features/flows-automation.md:46`) cho đúng
  - Quy trình i18n của `CLAUDE.md`: `parity` → `verify` → `stamp-pair --verified` → `detect` → bỏ artifact
  - _Requirements: 3.10, 8.5, 8.8, 9.4_

### Slice 9 — Skill flow có sẵn và bộ render email (điều phối giao thêm)

- [x] 9.1 `createFlow`, `deleteFlow`, `runFlow` dùng phép kiểm site admin chung; kiểm lại người yêu cầu khi approval chạy (B340); `runFlow` đi cùng đường với run thủ công (B343)
- [x] 9.2 `listFlows` và `createFlow` trả flow qua bộ lọc output chung (B342)
- [x] 9.3 `renderTemplate`: điền layout quanh body, mỗi placeholder đọc một lần
  - Test: `flow-agent-tools.db.integration.test.ts`, `email/__tests__/render.test.ts`, `modules/email/__tests__/render.db.integration.test.ts`; chín đột biến, gồm cách ly hai site **[M]**

## Agent runbook (nội dung tối thiểu của docs)

| Năng lực | Lệnh / tool |
|---|---|
| Discover | `GET /api/v1/release-flags` (tìm `flows.mail`); skill `checkFlows` |
| Preflight | `checkFlows` → `checks[]`; `fail` nào cũng phải xử lý trước |
| Enable / disable | Người: `PUT /api/v1/release-flags/site { "flags": { "flows.mail": true } }`. Agent: `proposeFeatureChange` khi E01 có |
| Modify | `updateFlow { id, baseUpdatedAt, patch }`; `upsertSetting { key: "flowsMail", value }` |
| Upgrade | `checkFlows` → `upgrade.flows[]` → `updateFlow { conditionUpgrade }` cho từng flow, sau khi người duyệt |
| Verify | `checkFlows` → `ok: true`; chạy thử flow và đọc `steps` của run |
| Roll back | Tắt `flows.mail`; `listFlowRevisions` → `revertFlow` |

## Đường cắt nếu hết thời gian

Bỏ theo thứ tự này, từ trên xuống. Mỗi thứ bỏ phải ghi vào backlog.

1. **7.2** danh sách revision + Revert trong Studio (REST và skill vẫn có).
2. **2.4** sweeper (run chết vẫn kẹt `running` như hôm nay; ghi B347).
3. **7.1** phần hiện warning trên node (giữ phần Condition vẽ `branches` và cảnh báo Legacy_Condition).
4. Skill `revertFlow` và `listFlowRevisions` trong 6.2 (giữ `updateFlow`, `checkFlows`; revert qua REST).
5. Nguồn nội dung `templateKey` trong 5.4 (chỉ còn nội tuyến).

**Không được cắt** (thiếu là epic chưa xong): slice 1; 2.1–2.3; 3.1; 4.1–4.2; 5.1–5.3, phần chống tiêm của 5.4, 5.5; 6.1; `updateFlow` trong 6.2; phần Condition của 7.1; 8.1. Nếu slice 5 không kịp trọn vẹn thì **không** ship một nửa: để node `mail` trơ (5.1) và ghi rõ trong CHANGELOG rằng gửi thật chưa có.
