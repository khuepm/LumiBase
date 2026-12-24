# Requirements Document — Flows Reliability (E06, v2.7.0)

## Introduction

Epic E06 của `.kiro/specs/v2.7.0-portfolio/portfolio.md`: flow phải **chạy đúng như nó vẽ**.
Bốn lỗi im lặng đang có trên `main` (`0185dc0b`):

1. Node `mail` là stub trả `{ queued: true }` và không gửi gì (`apps/cms/src/services/flow-service.ts:329-332`, B243).
2. Handle NO của node Condition được lưu thành cạnh `onError` (`apps/studio/src/modules/automation/flow-editor.tsx:204-217`, B117), nên điều kiện sai vẫn đi tiếp theo `next`.
3. Toạ độ node bị Zod cắt khi lưu (`apps/cms/src/services/flow-management.ts:17-25`, B116).
4. Một run đã kết thúc bị chạy lại khi job được giao lại (`apps/cms/src/services/flow-run-service.ts:91-96`, B166).

Thêm vào đó, agent chưa sửa được flow (không có skill `updateFlow`), và flow không có lịch sử phiên bản nên mọi lần sửa là không đảo ngược được.

Epic này chịu ràng buộc **D7** (`decisions.md`): đổi hành vi đang chạy phải có đường nâng cấp và upgrade note; flow cũ không được đổi nghĩa trong im lặng. Và chịu `agent-operability-contract.md`: agent tự Discover / Preflight / Enable / Modify / Upgrade / Verify / Roll back được.

Chi tiết thiết kế, bằng chứng `file:line` và các chỗ portfolio sai so với code: xem `design.md` §1.

## Glossary

- **Flow**, **Flow_Run**, **Graph_BE** (canonical): như `.kiro/specs/visual-flow-builder/requirements.md`.
- **Legacy_Condition**: node `key = 'condition'` **không có** `branches`. Chạy theo ngữ nghĩa cũ: kết quả đúng hay sai đều đi `next`; chỉ khi handler ném lỗi mới đi `onError`.
- **Branched_Condition**: node `condition` có `branches.true` và `branches.false`.
- **Legacy_NO_Edge**: cạnh `onError` trên một Legacy_Condition. Không phân biệt được nó do editor cũ vẽ từ handle NO hay do tác giả viết qua API làm cạnh lỗi thật.
- **Mail_V2_Node**: node `mail` có nguồn nội dung: `templateKey`, hoặc `subject` kèm `text`/`html`.
- **Legacy_Mail_Node**: node `mail` không có nguồn nội dung (editor cũ chỉ lưu `to`, `subject`).
- **Flow_Mail_Flag**: release flag `flows.mail` (`dark`, `siteToggle`, mặc định tắt).
- **Mail_Policy**: setting site `flowsMail` (danh sách người nhận được phép, ngân sách).
- **Mail_Ledger**: bảng `lumibase_flow_mail_sends`, một dòng cho mỗi (run, node) đã thử gửi.
- **Flow_Revision**: một dòng `lumibase_flow_revisions`, là ảnh **trước khi ghi** (before-image) của một flow.
- **Dispatch_Id**: định danh do bên enqueue sinh ra cho một job `flow:event` / `flow:scheduled`, không đổi qua các lần giao lại.
- **Flows_Doctor**: phép kiểm chỉ đọc `GET /api/v1/flows/doctor`.

## Requirements

### Requirement 1: Lưu toạ độ node (B116)

**User Story:** Là người dựng flow, tôi muốn mở lại flow và thấy node ở đúng chỗ tôi đặt.

#### Acceptance Criteria

1. THE `flowSchema` (REST) và schema `createFlow`/`updateFlow` trong `@lumibase/contracts` SHALL nhận `position: { x: number, y: number }` tuỳ chọn trên mỗi node, với `x`, `y` hữu hạn và `|x|, |y| ≤ 1_000_000`.
2. WHEN một flow được `POST` rồi `GET`, hoặc `PATCH` rồi `GET`, THE `graph.nodes[i].position` SHALL bằng giá trị đã gửi.
3. WHEN `position` không hợp lệ (NaN, Infinity, ngoài biên, sai kiểu), THE request SHALL bị từ chối `400` với `code: 'VALIDATION'`.
4. THE runner SHALL bỏ qua `position` (không ảnh hưởng thực thi).
5. THE node không có `position` SHALL vẫn hợp lệ (flow cũ và flow do API tạo).

### Requirement 2: Run không chạy lại và không bị ghi đè (B166)

**User Story:** Là người vận hành, tôi muốn mỗi run thực thi tối đa một lần, kể cả khi queue giao lại job.

#### Acceptance Criteria

1. THE worker `flow:run` SHALL nhận run bằng một câu UPDATE có điều kiện `status = 'pending'` (compare-and-set) và chỉ thực thi graph khi đúng một dòng được cập nhật.
2. WHEN job `flow:run` (hoặc `ai:chat`) được giao lại cho một run không còn `pending`, THE worker SHALL ack job, không thực thi gì và không đổi dòng run.
3. THE việc ghi kết quả run SHALL có điều kiện `status = 'running'`; một lần ghi tới run đã ở trạng thái kết thúc SHALL không đổi `status`, `steps`, `output`, `error`, `finishedAt`.
4. THE job `flow:event` và `flow:scheduled` SHALL mang `dispatchId` do bên enqueue sinh: ngẫu nhiên cho event, và `slot:<next_run_at ISO của slot đang bắn>` cho schedule (để hai lần enqueue của cùng một slot trùng id). THE consumer SHALL suy ra id run từ `(siteId, flowId, dispatchId)`; WHEN run với id đó đã tồn tại, THE consumer SHALL ack **trước khi** trừ quota run (`admitFlowRun`), không hoãn, không ghi `skipped`. THE lần chèn SHALL vẫn dùng `ON CONFLICT DO NOTHING` làm chốt cuối cho hai consumer song song; không dòng nào được chèn → ack, không thực thi.
5. WHEN job không có `dispatchId` (enqueue trước khi nâng cấp), THE consumer SHALL chạy như trước (id ngẫu nhiên).
6. THE hệ thống SHALL đánh dấu run (cả `run_type = 'flow'` lẫn `'ai_chat'`) kẹt ở `running` quá thời hạn thuê (`design.md` §5.3), tính từ `coalesce(started_at, created_at)`, thành `error` với `error` bắt đầu bằng `FLOW_RUN_INTERRUPTED`, và SHALL không thực thi lại run đó.
7. THE mọi câu UPDATE lên `lumibase_flow_runs` trong các đường chạy flow SHALL lọc theo `site_id`.
8. THE thay đổi SHALL có test trên Postgres thật cho: giao lại sau khi run kết thúc; hai consumer tranh một run `pending`; giao lại job event cùng `dispatchId`.

### Requirement 3: Condition rẽ nhánh đúng, flow cũ không đổi nghĩa (B117, D7)

**User Story:** Là người dựng flow, tôi muốn nhánh NO chạy khi điều kiện sai; là người vận hành, tôi không muốn flow đang chạy đổi hành vi khi tôi nâng cấp LumiBase.

#### Acceptance Criteria

1. THE editor SHALL lưu kết nối từ handle YES/NO của node Condition thành `branches.true` / `branches.false`, không thành `next` / `onError`.
2. WHEN một Branched_Condition chạy, THE runner SHALL đi theo `branches[branch]` (hành vi đã có ở `flow-service.ts:608-623`); nhánh sai với `branches.false = null` SHALL kết thúc run `success`.
3. THE runner SHALL **không** đổi cách chạy một Legacy_Condition: không suy đoán, không chuyển đổi khi đọc, không chuyển đổi khi chạy.
4. THE hệ thống SHALL **không** tự ghi lại graph của flow nào trong migration hay lúc khởi động.
5. THE Flows_Doctor SHALL liệt kê, theo từng flow và từng node, các phát hiện nâng cấp với mã: `CONDITION_LEGACY_NO_EDGE`, `CONDITION_UNBRANCHED`, `MAIL_LEGACY_NODE`, `LEGACY_CANVAS_GRAPH`; mỗi phát hiện Condition kèm `pathValid` (đường dẫn hiện tại có khiến node luôn ném lỗi hay không) và graph đề xuất cho từng lựa chọn.
6. THE hệ thống SHALL cho một admin (REST) hoặc agent (skill `updateFlow`, luôn chờ duyệt) áp dụng nâng cấp Condition **theo từng node** với một lựa chọn tường minh:
   - `no-branch`: `branches = { true: next ?? null, false: onError ?? null }`, bỏ `onError`, bỏ `next`;
   - `error-edge`: `branches = { true: next ?? null, false: next ?? null }`, giữ `onError` (đúng hành vi hôm nay, viết tường minh);
   - `end-on-false`: `branches = { true: next ?? null, false: null }`, giữ `onError`.
   WHEN `pathValid = false` (node luôn ném lỗi), chỉ `error-edge` được đề xuất và được chấp nhận: hai action kia sẽ tạo flow luôn lỗi hoặc vô nghĩa; người dùng sửa `path` trước.
7. WHEN lựa chọn không áp dụng được cho node (node không tồn tại, không phải Legacy_Condition, `no-branch` trên node không có `onError`, `no-branch` / `end-on-false` trên node có `pathValid = false`), THE request SHALL bị từ chối `400 FLOW_UPGRADE_CHOICE_INVALID` kèm `nodeId`, và không ghi gì.
8. THE mỗi lần áp dụng nâng cấp SHALL tạo một Flow_Revision (Requirement 6) để quay lại được.
9. THE editor SHALL hiện cảnh báo trên mỗi Legacy_Condition, giải thích hành vi hiện tại, và SHALL không cho vẽ cạnh nhánh từ node đó trước khi người dùng chọn một cách chuyển đổi.
10. THE CHANGELOG và docs (en, vi) SHALL có mục Upgrade nêu: hành vi Legacy_Condition không đổi; cách đọc báo cáo; cách áp dụng và cách quay lại.

### Requirement 4: Node `mail` gửi thật, có kiểm soát (B243, D7)

**User Story:** Là người dựng flow, tôi muốn node Send Mail gửi email thật; là chủ site, tôi không muốn flow trở thành kênh phát tán thư.

#### Acceptance Criteria

**Bật, tắt**

1. THE Flow_Mail_Flag `flows.mail` SHALL được khai trong `release-flags/registry.ts` với `stage: 'dark'`, `siteToggle: true`, `siteDefault: false`.
2. WHILE Flow_Mail_Flag tắt cho site, THE node `mail` SHALL không gửi gì, không ném lỗi, và trả `{ sent: false, queued: false, skipped: true, code: 'FLOW_MAIL_DISABLED' }`; run đi tiếp theo `next` như hôm nay.
2a. WHILE site là một Content Environment chưa bật thông báo (`environmentNotificationsAllowed` trả `false`), THE node `mail` SHALL trơ như 4.2 với `code: 'FLOW_MAIL_ENVIRONMENT'`, kể cả khi flag bật.
3. WHILE Flow_Mail_Flag bật, WHEN một Legacy_Mail_Node chạy, THE node SHALL ném `FLOW_MAIL_BODY_REQUIRED`.
4. WHILE Flow_Mail_Flag bật, WHEN transport email chưa cấu hình, THE node SHALL ném `FLOW_MAIL_NOT_CONFIGURED`.

**Người nhận**

5. THE node SHALL chấp nhận tối đa `maxRecipientsPerSend` người nhận (mặc định 10, trần nền tảng 50); vượt → `FLOW_MAIL_TOO_MANY_RECIPIENTS`.
6. THE mỗi địa chỉ sau khi phân giải SHALL là một địa chỉ email đơn, tối đa 254 ký tự, không chứa ký tự điều khiển, dấu phẩy, dấu chấm phẩy, `<`, `>` hay khoảng trắng; sai → `FLOW_MAIL_RECIPIENT_INVALID`. Không có `cc`, `bcc`, `from`, `replyTo` tuỳ biến.
7. THE mỗi địa chỉ SHALL thuộc ít nhất một trong hai: (a) email của một user là thành viên của **site này**, có `status = 'active'` và `is_anonymous = false` (tài khoản tự đăng ký chưa xác minh là `invited`, không tính); (b) khớp một mục trong `flowsMail.allowedRecipients` (địa chỉ đầy đủ hoặc `@domain`). Không khớp → `FLOW_MAIL_RECIPIENT_NOT_ALLOWED`, và **không** địa chỉ nào trong node được gửi.
8. THE node SHALL loại các địa chỉ nằm trong danh sách suppression của site; WHEN mọi địa chỉ bị loại, THE node SHALL trả `{ sent: false, skipped: true, code: 'FLOW_MAIL_ALL_SUPPRESSED' }` và không ném lỗi.

**Nội dung và chống tiêm**

9. THE Mail_V2_Node SHALL có đúng một nguồn nội dung: `templateKey` (template email của site, phải `enabled`), hoặc nội tuyến `subject` + (`text` và/hoặc `html`). Cả hai hoặc không có → `FLOW_MAIL_BODY_REQUIRED` / `FLOW_MAIL_OPTIONS_INVALID`. Template không tồn tại → `FLOW_MAIL_TEMPLATE_NOT_FOUND`; bị tắt → `FLOW_MAIL_TEMPLATE_DISABLED`.
10. THE biến lấy từ dữ liệu run (`input.*`, `steps.*`) SHALL chỉ được chèn qua `{{ name }}` (đã escape HTML). WHEN template, layout hoặc nội dung nội tuyến tham chiếu một biến như vậy bằng `{{{ name }}}`, THE node SHALL ném `FLOW_MAIL_RAW_VARIABLE_REFUSED`.
11. THE đường dẫn biến SHALL chỉ đọc `input` và `steps`, chỉ qua thuộc tính riêng (own property), không đi qua `__proto__`, `constructor`, `prototype`; không đọc được `env`. Giá trị không phải chuỗi, số, boolean SHALL được coi là thiếu.
12. THE subject sau khi render SHALL được thay mọi ký tự điều khiển (gồm CR, LF) bằng một dấu cách và cắt ở 255 ký tự trước khi đưa cho transport.
13. THE node SHALL không cho graph đặt header tuỳ ý.

**Ngân sách**

14. THE mỗi lần gửi SHALL trừ số người nhận vào hai bộ đếm theo site: theo ngày UTC của site (`FLOW_MAIL_SITE_RECIPIENTS_PER_DAY`, mặc định 500) và theo giờ của từng flow (`FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR`, mặc định 60). Vượt → `FLOW_MAIL_BUDGET_EXCEEDED`, không gửi.
15. THE setting `flowsMail` SHALL chỉ **siết** được hai giới hạn trên (giá trị lớn hơn trần nền tảng bị từ chối `400 SETTING_LIMIT_EXCEEDS_PLATFORM`); giá trị `0` là công tắc tắt.
16. WHEN bộ đếm không dùng được (không có cache, cache lỗi), THE node SHALL ném `FLOW_MAIL_QUOTA_UNAVAILABLE` và không gửi (fail closed).
17. THE bộ đếm SHALL khoá theo `siteId`; lượt gửi của site A không trừ ngân sách của site B.

**Idempotency và audit**

18. THE node SHALL ghi nhận (claim) một dòng Mail_Ledger duy nhất theo `(site_id, run_id, node_id)` **trước khi** gọi transport. WHEN dòng đã tồn tại, THE node SHALL không gọi transport và trả `{ sent: false, duplicate: true, code: 'FLOW_MAIL_DUPLICATE' }`.
19. WHEN một job được giao lại, THE tổng số lần gọi transport cho cùng `(run, node)` SHALL là tối đa 1.
20. WHEN transport báo thất bại, THE node SHALL cập nhật ledger `failed` và ném `FLOW_MAIL_DELIVERY_FAILED`; không tự gửi lại và **không hoàn ngân sách** (SMTP gửi từng người, thất bại có thể là đã gửi một phần). THE message lỗi của node, ledger và audit SHALL chỉ chứa mã cố định và phân loại (`transport`, `retryable`), không chứa chuỗi lỗi gốc của nhà cung cấp.
21. THE mỗi lần gửi, bị từ chối hoặc thất bại SHALL ghi audit (`flow_mail_sent`, `flow_mail_refused`, `flow_mail_failed`) với `flowId`, `runId`, `nodeId`, số người nhận, `templateKey`, mã lỗi; **không** ghi địa chỉ hay nội dung thư.
22. THE output của node lưu vào `flow_runs.steps` SHALL không chứa địa chỉ người nhận hay nội dung thư (kể cả subject): `{ sent, queued, recipients, suppressed }`. THE message của `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` / `_INVALID` SHALL chỉ nêu số lượng.

**Cô lập**

23. THE template, layout, danh sách user, suppression, Mail_Policy và ledger SHALL đều đọc theo `siteId` của run; một flow của site A không đọc được template hay danh sách user của site B.

### Requirement 5: Skill `updateFlow` và các skill đi kèm

**User Story:** Là agent vận hành site, tôi muốn đề xuất sửa một flow và để người duyệt, thay vì nhờ người sửa DB.

#### Acceptance Criteria

1. THE hệ thống SHALL có các skill: `updateFlow`, `revertFlow` (ghi, `flows:write`), `listFlowRevisions`, `checkFlows` (đọc, `flows:read`). Schema nằm trong `@lumibase/contracts`, metadata trong `packages/ai-skills`.
2. THE `updateFlow` và `revertFlow` SHALL luôn chờ người duyệt ở mọi mức autonomy (cùng hạng với `createFlow`), và reviewer agent SHALL không duyệt được chúng.
3. THE bốn skill SHALL kiểm người yêu cầu là **admin của site**, như REST (`requireFlowAdmin`); khi chạy từ một approval, kiểm lại **người yêu cầu gốc** tại thời điểm thực thi. Không phải admin → `FORBIDDEN`.
4. THE `updateFlow` SHALL gọi cùng một service ghi với `PATCH /flows/:id` (cùng kiểm tra graph, cron, cùng tạo revision).
5. THE `updateFlow` và `PATCH /flows/:id` SHALL nhận `baseUpdatedAt` tuỳ chọn; WHEN có và khác `updatedAt` hiện tại của flow, THE lần ghi SHALL bị từ chối `409 FLOW_VERSION_CONFLICT` và không ghi gì. THE `updateFlow` SHALL **bắt buộc** `baseUpdatedAt`. THE scheduler SHALL không ghi `updated_at` khi đẩy hoặc trả `next_run_at`; THE mỗi lần ghi qua `updateFlowRecord` SHALL đặt `updated_at = max(now, cũ + 1 ms)`.
6. THE kết quả của mọi skill flow mới SHALL che `triggerOptions.token` (`'***'`). Trên đường skill, WHEN `patch.triggerOptions` vắng `token` hoặc `token = '***'`, THE lần ghi SHALL giữ token đang lưu; giá trị khác → `FLOW_TOKEN_NOT_ALLOWED` (token do người đổi qua REST/Studio). THE REST SHALL từ chối `token = '***'` với `400 VALIDATION`.
7. THE `updateFlow` SHALL không cho đổi `siteId`, `id`; flow của site khác → `FLOW_NOT_FOUND`.
8. THE skill SHALL có test: thiếu quyền, không phải admin, khác site, xung đột phiên bản, và test đồng bộ registry.

### Requirement 6: Lịch sử phiên bản, sửa flow đảo ngược được

**User Story:** Là người vận hành, tôi muốn quay flow về bản trước khi một lần sửa (của người hoặc agent) làm hỏng nó.

#### Acceptance Criteria

1. WHEN một flow được sửa qua `PATCH`, `updateFlow`, upgrade hoặc revert, THE hệ thống SHALL chèn một Flow_Revision chứa ảnh trước khi ghi (`name`, `description`, `status`, `triggerType`, `triggerOptions` **không có `token`**, `graph`) **trong cùng transaction** với lần ghi.
2. THE Flow_Revision SHALL ghi `reason` (`update` | `upgrade` | `revert`), `authorType` (`human` | `agent`), `userId`, `approvalId` khi có.
3. THE hệ thống SHALL có `GET /api/v1/flows/:id/revisions` và `POST /api/v1/flows/:id/revisions/:revisionId/revert` (admin).
4. WHEN revert, THE token webhook hiện tại của flow SHALL được giữ nguyên (token là credential, không phải nội dung; revert không làm sống lại token đã xoay); flow hiện không có token thì sau revert cũng không có. THE trạng thái sau revert SHALL qua cùng các cổng kiểm với PATCH (graph của flow `active`, cron); không qua → `400`, không ghi.
5. THE revert SHALL tự tạo một Flow_Revision, nên revert cũng đảo ngược được.
6. THE hệ thống SHALL giữ tối đa 50 revision mới nhất cho mỗi flow.
7. THE bảng `lumibase_flow_revisions` và `lumibase_flow_mail_sends` SHALL có `site_id`, có trong `rls-policies.sql`, có test cô lập hai site.
8. THE revision của site khác SHALL trả `404`.
9. THE migration SHALL chỉ thêm (additive), an toàn khi code N-1 chạy trên schema mới.

### Requirement 7: Kiểm tra flow trước khi lưu

**User Story:** Là người dựng flow, tôi muốn được báo khi graph có node mồ côi hoặc nhánh thiếu, trước khi nó chạy sai.

#### Acceptance Criteria

1. THE `validateGraph` SHALL trả thêm `warnings[]` với các mã: `UNREACHABLE_NODE`, `BRANCH_MISSING`, `CONDITION_UNBRANCHED`, `CONDITION_LEGACY_NO_EDGE`, `MAIL_BODY_MISSING`.
2. THE warning SHALL **không** chặn lưu, kể cả flow `active` (để `PATCH` lên flow cũ không bắt đầu thất bại sau nâng cấp).
3. THE `POST /flows`, `PATCH /flows/:id` SHALL trả `meta.warnings`.
4. THE editor SHALL hiện warning ngay trên node liên quan, phân biệt với error.
5. THE tập lỗi hiện có (`DANGLING_EDGE`, `CYCLE`, `NO_ENTRY`, `UNKNOWN_OPERATION`, `INVALID_BRANCH`, `BRANCHES_REQUIRED`) và điều kiện chặn lưu hiện có SHALL không đổi.

### Requirement 8: Agent tự vận hành (hợp đồng v2.7.0)

#### Acceptance Criteria

1. **Discover:** `GET /api/v1/release-flags` SHALL trả `flows.mail`; `checkFlows` / Flows_Doctor SHALL trả trạng thái flag và ai bật được.
2. **Preflight:** Flows_Doctor SHALL kiểm bằng code và trả mã máy đọc được: transport email, địa chỉ `from` mặc định, bộ đếm ngân sách dùng được, hai bảng mới tồn tại, số Legacy_Mail_Node trong flow `active`, số Legacy_Condition.
3. **Enable / disable:** test SHALL chạy cả ON và OFF; với flag OFF node không gửi (Requirement 4.2).
4. **Modify:** `updateFlow` cho flow; Mail_Policy đổi qua skill `upsertSetting` có sẵn (luôn chờ duyệt) với validator cho key `flowsMail`.
5. **Upgrade:** docs có mục Upgrade; báo cáo nâng cấp trong Flows_Doctor.
6. **Verify:** Flows_Doctor chỉ đọc, kết quả `{ ok, checks[] }`.
7. **Roll back:** test bật → gửi → tắt → bật lại: ledger, revision và Mail_Policy còn nguyên.
8. THE docs `docs/{en,vi}/features/flows-automation.md` SHALL có mục **Agent runbook** đủ 7 dòng với lệnh hoặc tool cụ thể.

### Requirement 9: Chất lượng và tương thích

#### Acceptance Criteria

1. THE manual run, event run, schedule run, webhook trigger hiện có SHALL tiếp tục chạy; test hiện có không bị sửa hay nới để xanh.
2. THE mỗi test bảo mật SHALL được kiểm bằng đột biến: bỏ phép kiểm thì test đỏ (ghi trong báo cáo).
3. `pnpm typecheck`, `pnpm -F @lumibase/cms test`, `pnpm -F @lumibase/studio test`, `pnpm -F @lumibase/contracts test` pass.
4. THE Definition of Done SHALL được rà: Setup Impact Registry (dòng 600), §2b multi-tenant, §2c route-guard, §2d native host, docs song ngữ.

## Mã lỗi

| Mã | Nơi | HTTP (REST) | Ý nghĩa |
|---|---|---|---|
| `FLOW_VERSION_CONFLICT` | PATCH, updateFlow, upgrade, revert | 409 | `baseUpdatedAt` không khớp |
| `FLOW_UPGRADE_CHOICE_INVALID` | upgrade | 400 | lựa chọn không áp dụng được cho node |
| `FLOW_REVISION_NOT_FOUND` | revert | 404 | revision không thuộc flow/site này |
| `FLOW_NOT_FOUND` | skill | — | flow không thuộc site |
| `FORBIDDEN` | REST, skill | 403 | không phải admin của site |
| `FLOW_RUN_INTERRUPTED` | `flow_runs.error` | — | run kẹt `running` quá hạn thuê |
| `FLOW_TOKEN_NOT_ALLOWED` | skill | — | skill không được đặt token webhook |
| `FLOW_MAIL_DISABLED` | output node | — | flag tắt; không gửi, không lỗi |
| `FLOW_MAIL_ENVIRONMENT` | output node | — | Content Environment chưa bật thông báo |
| `FLOW_MAIL_ALL_SUPPRESSED` | output node | — | mọi người nhận bị suppression |
| `FLOW_MAIL_DUPLICATE` | output node | — | (run, node) đã có trong ledger |
| `FLOW_MAIL_BODY_REQUIRED` | lỗi node | — | không có nguồn nội dung |
| `FLOW_MAIL_OPTIONS_INVALID` | lỗi node | — | options sai dạng |
| `FLOW_MAIL_NOT_CONFIGURED` | lỗi node | — | không có transport |
| `FLOW_MAIL_TOO_MANY_RECIPIENTS` | lỗi node | — | vượt `maxRecipientsPerSend` |
| `FLOW_MAIL_RECIPIENT_INVALID` | lỗi node | — | địa chỉ sai dạng |
| `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` | lỗi node | — | ngoài danh sách được phép |
| `FLOW_MAIL_TEMPLATE_NOT_FOUND` / `_DISABLED` | lỗi node | — | template |
| `FLOW_MAIL_RAW_VARIABLE_REFUSED` | lỗi node | — | biến dữ liệu trong `{{{ }}}` |
| `FLOW_MAIL_BUDGET_EXCEEDED` | lỗi node | — | hết ngân sách |
| `FLOW_MAIL_QUOTA_UNAVAILABLE` | lỗi node | — | bộ đếm không dùng được |
| `FLOW_MAIL_DELIVERY_FAILED` | lỗi node | — | transport từ chối |
| `SETTING_INVALID`, `SETTING_LIMIT_EXCEEDS_PLATFORM` | ghi `flowsMail` | 400 | có sẵn trong `settings-write-guard.ts` |

"Lỗi node" là `Error` có message bắt đầu bằng mã; runner ghi vào `steps[nodeId].error` và đi `onError` nếu có (`flow-service.ts:627-636`).

## Ngoài phạm vi

- Gửi thư marketing cho member từ flow: dùng `members:enroll` (đã có unsubscribe, DKIM qua `MemberMailer`).
- `cc`, `bcc`, `replyTo`, `from` tuỳ biến, file đính kèm, tự gửi lại khi thất bại.
- `Idempotency-Key` cho webhook trigger.
- Resume run theo từng bước.
- Thêm kiểm admin cho skill `createFlow` / `deleteFlow` / `runFlow` hiện có (ghi backlog, `design.md` §12).
- Skill đề xuất bật flag: thuộc E01 (`proposeFeatureChange`).
