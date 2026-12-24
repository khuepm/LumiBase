# Requirements Document — Forms landing (E07, epic #870)

## Introduction

Forms đã được viết xong trên nhánh `epic/870-forms` (đầu nhánh `3d06d20d`, ADR-870): ba bảng
riêng, một endpoint ghi công khai, inbox, export, quyền riêng, mã hoá câu trả lời, erasure / SAR /
retention, Change Feed, Flow trigger, Studio, SDK và ba adapter framework. Nhánh đi sau `main`
(`0185dc0b`, v2.6.0) 360 commit và **chưa** có: release flag, agent skill, phép kiểm chỉ đọc cho
agent, runbook, và vòng security review mà ADR-870 đòi trước khi merge.

Spec này không thiết kế lại Forms. Nó mô tả **phần còn thiếu để đưa Forms lên `main` một cách an
toàn**: merge, đánh lại số migration thành `0094`, các sửa bảo mật bắt buộc từ vòng review thứ
nhất (`design.md` §3), cờ `forms` (`dark`, bật theo site), bốn agent skill, bước verify, đường
nâng cấp và rollback. Nguyên tắc: thay đổi nhỏ nhất đủ an toàn.

Độ tin cậy của tài liệu:

- **Đã chạy**: trial merge `main` → `epic/870-forms` trong worktree tạm (không đẩy), `pnpm db:migrate`
  trên Postgres 16 sạch (95 migration, gồm `0094_forms`), `tsc` của `@lumibase/cms` và
  `@lumibase/studio`, các suite `modules/forms` + wiring test (12 file, 177 test xanh), test Studio
  của `modules/forms` và `modules/access` (52 test xanh). Chi tiết: `design.md` §2.
- **Chỉ đọc code**: mọi finding bảo mật ở `design.md` §3. Chưa có finding nào được chứng minh bằng
  một lần tấn công thật; việc đó thuộc Phase 3.
- **[Giả định]** đánh dấu điều chưa kiểm.

### Chỗ portfolio sai so với code (đã sửa trong spec này)

| Portfolio nói | Code thật | Hệ quả |
|---|---|---|
| "Định nghĩa form có version" (`portfolio.md` §4, E07 · Nâng cấp) | Chỉ **consent text** có version (`lumibase_form_consent_versions`). Định nghĩa form không có version, không có lịch sử | "Nâng cấp tính năng" với Forms = migration `0094` + settings đọc qua `FormSettingsSchema.parse` (khoá thiếu nhận mặc định). Không có bước nâng cấp schema của form |
| "`verifyFeature` gửi một submission thử vào form nháp rồi xoá" | Form `draft` trả `404` cho mọi submission (`public-routes.ts:69`); hợp đồng agent đòi verify **chỉ đọc** | Verify là `GET /api/v1/forms/status` (R6), không ghi gì |
| Slice 2 liệt kê "tenant-state guard" như việc phải làm lại | Nhánh đã merge `main` một lần (`f31bb63c`): `withPublicTenantState`, `batchForOpenSites`, `perDatabase`, `ROUTED_DOCKER_CRON_TASKS` đã có | Chỉ cần giữ nguyên qua merge và có test; không viết lại |
| "Challenge/captcha dùng stub" là giả định | Đúng: `verifyChallenge(config, token, fetchImpl)` nhận `fetch` giả, test không cần mạng | Giả định được xác nhận |
| E07 khai descriptor cho Feature Catalog | E01 merge **sau** E07, nhưng "contract commit" của E01 (kiểu + `defineFeature`) vào Integration_Branch trước | E07 thêm đúng một file `forms/feature.descriptor.ts` (R10); không sửa registry của catalog |
| Setup Impact của Forms | Nhánh dùng các row 448–453, trùng row của `main` | Đánh lại vào dải đặt chỗ 560–569 |

## Glossary

- **Forms_Flag**: release flag `forms` trong `apps/cms/src/modules/release-flags/registry.ts`.
- **Released**: Forms_Flag được phát hành trên deployment (manifest ký hoặc `LUMIBASE_RELEASE_FLAGS`).
- **Enabled**: Released **và** site admin đã bật cho site (`release.flags`).
- **Public_Plane**: `GET /api/v1/forms/:formId/public` và `POST /api/v1/forms/:formId/submissions`.
- **Staff_Plane**: mọi route còn lại dưới `/api/v1/forms`.
- **Data_Rights_Paths**: `sweepFormRetention`, erasure và SAR với scope `forms:submissions`, `rewrapSubmissions`.
- **Routing**: phát Change Feed event, chạy Flow, gửi email thông báo cho một submission đã lưu.
- **Status_Check**: phép kiểm chỉ đọc của R6.
- **Integration_Branch**: nhánh điều phối tích hợp năm epic. Tại thời điểm viết, nó bằng `main` + các commit spec.

## Requirements

### Requirement 1: Merge và migration

**User Story:** Là maintainer, tôi muốn Forms nằm trên `main` hiện tại với một migration không trùng số, để instance đang chạy v2.6.0 nâng cấp được mà không phải can thiệp tay.

#### Acceptance Criteria

1. THE nhánh làm việc SHALL chứa toàn bộ Integration_Branch; mọi conflict được xử lý đúng bảng `design.md` §2.1.
2. THE migration SHALL có tên `0094_forms.sql`, `idx` 94 trong `_journal.json`, và `when` lớn hơn `when` của `0093`. File `0085_forms.sql` SHALL không còn tồn tại, và dòng chú thích đầu file SHALL ghi `0094_forms`.
3. THE migration SHALL chỉ thêm (ba bảng mới, không `ALTER` bảng có sẵn), chạy lại được (`IF NOT EXISTS`), và an toàn khi code N-1 (v2.6.0) chạy trên schema đã có nó.
4. WHEN `pnpm db:migrate` chạy trên database sạch và trên database ở `0093`, THE lệnh SHALL kết thúc thành công và tạo đủ ba bảng `lumibase_form_*`.
5. THE ba bảng SHALL có trong mảng `tables` của `packages/database/migrations/rls-policies.sql`, và `rls-policies.db.integration.test.ts` SHALL xanh.
6. THE Setup Impact Registry SHALL ghi các row của Forms trong dải 560–569; `pnpm registry:check` SHALL xanh.
7. THE `pnpm typecheck` và `pnpm test` SHALL xanh trên nhánh sau merge; test có sẵn không bị sửa, bỏ qua hay nới để xanh.

### Requirement 2: Release flag `forms`

**User Story:** Là operator, tôi muốn Forms có mặt trong bản phát hành nhưng không chạy cho tới khi tôi phát hành nó và site admin bật nó, để một endpoint ghi không xác thực không tự mở trên mọi deployment.

#### Acceptance Criteria

1. THE registry SHALL khai `{ key: 'forms', stage: 'dark', siteToggle: true, siteDefault: false, owner: '#870', removeBy: <ngày> }`, không có `siteSetting`.
2. WHILE Forms_Flag không Enabled cho site của request, THE Public_Plane và Staff_Plane SHALL trả đúng body và status của một route không tồn tại (`404`, `{ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] }`), và SHALL không đọc hay ghi bảng `lumibase_form_*` nào.
3. WHILE Forms_Flag không Enabled, THE `GET …/public` SHALL không phục vụ bản cache phía origin: phép kiểm cờ chạy trước khi đọc cache.
4. WHEN site admin tắt Forms_Flag, THE bản cache công khai của site SHALL bị purge theo tag `forms:<siteId>` **[Giả định: cần một hook sau `saveSiteReleaseValues`; nếu không có hook thì chấp nhận bản cache dùng chung sống tối đa 300 giây và ghi điều đó vào docs]**.
5. THE `GET /api/v1/release-flags` SHALL liệt kê `forms` cho site admin, và chỉ liệt kê cho thành viên thường khi đã Released (hành vi sẵn có của router, không sửa).
6. THE `security-guards.wiring.test.ts` SHALL khẳng định cả hai route của Public_Plane và router của Staff_Plane đều qua `requireReleaseFlag('forms')`.
7. THE test SHALL chạy cả hai trạng thái: Enabled (route trả lời như trước) và không Enabled (`404`).

### Requirement 3: Tắt cờ không dừng quyền dữ liệu cá nhân

**User Story:** Là người chịu trách nhiệm dữ liệu, tôi muốn dữ liệu cá nhân đã thu vẫn được xoá đúng hạn và vẫn tra cứu, xoá được theo yêu cầu khi Forms bị tắt, để việc tắt một tính năng không biến thành giữ dữ liệu quá hạn.

#### Acceptance Criteria

1. WHILE Forms_Flag không Enabled (kể cả không Released), THE `sweepFormRetention` SHALL vẫn xoá submission quá hạn của site đó.
2. WHILE Forms_Flag không Enabled, THE erasure với scope `forms:submissions` SHALL vẫn tạo, xác nhận và thực thi được, và xoá đúng các submission mang địa chỉ.
3. WHILE Forms_Flag không Enabled, THE `POST /api/v1/admin/sar/export` với scope `forms:submissions` SHALL vẫn trả các submission mang địa chỉ.
4. WHILE Forms_Flag không Enabled, THE `rewrapSubmissions` SHALL vẫn chuyển submission sang key đang hoạt động.
5. THE Data_Rights_Paths SHALL không import hay gọi phép kiểm release flag nào; một wiring test SHALL fail nếu `modules/forms/privacy.ts`, `erasure-service.ts`, `admin-sar.ts`, `rewrap-worker.ts` hoặc `scheduler-worker.ts` tham chiếu `release-flags` cho Forms.
6. WHEN Forms_Flag chuyển Enabled → tắt → Enabled, THE định nghĩa form, consent version và submission chưa quá hạn SHALL còn nguyên.

### Requirement 4: Routing khi cờ tắt

**User Story:** Là operator, tôi muốn rút cờ là dừng được email và Flow do Forms phát ra, để cờ dùng được như công tắc khẩn cấp.

#### Acceptance Criteria

1. WHILE Forms_Flag không Enabled cho một site, THE `sweepFormRouting` SHALL không phát Change Feed event, không enqueue Flow và không gửi email cho submission của site đó.
2. THE submission chưa routing của site bị tắt SHALL được giữ nguyên (không ghi gì lên row) và SHALL không chiếm chỗ trong batch của các site khác, với bất kỳ số site bị tắt nào.
3. WHEN Forms_Flag Enabled trở lại, THE submission còn hạn SHALL được routing ở tick kế tiếp (một phút).
4. THE retention (R3.1) SHALL vẫn xoá submission chưa routing khi quá hạn.

### Requirement 5: Sửa bảo mật bắt buộc trước khi merge

**User Story:** Là reviewer bảo mật, tôi muốn các lỗ được tìm thấy ở vòng một được đóng bằng code và test, để Phase 3 kiểm lại trên code thật.

Mỗi tiêu chí ứng với một finding ở `design.md` §3.

#### Acceptance Criteria

1. (SEC-01) THE `POST …/submissions` SHALL áp một trần số submission **được lưu** theo site trong một ngày (mặc định 5 000, `LUMIBASE_FORMS_SITE_DAILY_LIMIT`, `0` = tắt), trừ ngay trước khi mã hoá và `INSERT`: sau challenge, sau validate, sau nhánh spam `drop`. Trước nó, THE route SHALL trừ phần chia theo IP trong ngày, bằng 1/10 trần site (làm tròn lên, cùng biến môi trường). Vượt một trong hai trả `429 RATE_LIMITED` kèm `Retry-After`. Request không dẫn tới lưu SHALL không trừ hai trần này.
2. (SEC-01) THE trần kích thước body mặc định SHALL là 64 KiB, chỉnh được bằng `LUMIBASE_FORMS_MAX_BODY_BYTES` (tối đa 256 KiB).
3. (SEC-02) WHEN rate limiter không khả dụng (`status: 'unavailable'`), THE `POST …/submissions` SHALL trả `503 RATE_LIMIT_UNAVAILABLE` bất kể `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. Giới hạn đã biết: limiter của adapter Cloudflare tự chuyển sang bộ đếm trong bộ nhớ của từng isolate và không báo `unavailable`; trường hợp đó do R6.5 phát hiện, không do đường ghi.
4. (SEC-03) THE Routing SHALL gửi tối đa N email thông báo cho một form trong một giờ (mặc định 60, `LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT`); submission vượt trần SHALL được ghi `notify_status = 'suppressed'` và vẫn có trong inbox; SHALL không có retry cho trạng thái này. Trần SHALL chỉ bị trừ ở lần thử đầu của một submission (`notify_attempts = 0`), không trừ ở lần thử lại.
5. (SEC-04) WHEN form có `requireChallenge` và `allowedOrigins` không rỗng, THE phép kiểm challenge SHALL từ chối token mà provider báo đã giải trên hostname ngoài `allowedOrigins`. WHEN `allowedOrigins` không rỗng mà provider không trả `hostname`, THE phép kiểm SHALL từ chối. Hostname so không kèm cổng, chữ thường. WHEN provider trả `action` không rỗng, THE phép kiểm SHALL từ chối token có `action` khác `lumibase-form`; `action` vắng hoặc rỗng thì cho qua.
6. (SEC-05) THE `GET …/public` SHALL áp trần theo IP (mặc định 120/phút, `LUMIBASE_FORMS_READ_RATE_LIMIT`) trước khi đọc bảng `lumibase_form_*` và cache công khai; limiter không khả dụng thì cho qua (đây là đường đọc).
7. (SEC-09) THE `PATCH …/submissions/:id` SHALL ghi audit `form_submission_status_changed` với `formId`, `submissionId`, `status`.
8. (SEC-10) THE mọi `JOIN` tới `lumibase_form_consent_versions` và `lumibase_form_definitions` trong `inbox.ts` và `privacy.ts` SHALL mang điều kiện `site_id`.
9. (SEC-11) THE `notify.error` SHALL chỉ được trả cho site admin; người khác nhận `null`.
10. Mỗi test của tiêu chí 1–6 và 11 SHALL qua kiểm đột biến: gỡ phép kiểm tương ứng thì test đỏ. Kết quả đột biến được ghi trong báo cáo của slice.
11. (P6) THE mọi đường trả câu trả lời đã che (inbox và export không `reveal`, Change Feed event, Flow event, email thông báo, `listFormSubmissions`) SHALL che hợp của `sensitive_fields` lưu trên row và các field đang được phân loại `pii`/`phi` (hoặc có rule `email`) trong định nghĩa hiện tại của form. Dữ liệu cũ không được mã hoá hồi tố.

### Requirement 6: Status_Check (preflight và verify)

**User Story:** Là agent, tôi muốn một phép kiểm chỉ đọc cho biết Forms có bật được và có đang chạy đúng không, để tôi không phải suy ra từ docs.

#### Acceptance Criteria

1. THE `GET /api/v1/forms/status` SHALL chỉ dành cho site admin và SHALL không ghi gì.
2. WHILE Forms_Flag chưa Released, THE route SHALL trả `404` như route không tồn tại. WHILE đã Released nhưng site chưa bật, THE route SHALL vẫn trả lời (để preflight trước khi bật).
3. THE response SHALL là `{ data: { released, enabled, status: 'ok' | 'warn' | 'fail', checks: [{ id, status, code, message }] , counts } }`, với các `id` cố định ở `design.md` §6. WHILE site chưa bật, THE check `routing` SHALL là `ok`.
4. WHEN bảng `lumibase_form_definitions` không tồn tại, THE check `migration` SHALL là `fail` với `code: 'FORMS_MIGRATION_MISSING'`, các check đọc bảng SHALL bị bỏ qua, `counts` SHALL là `null`, và route SHALL vẫn trả `200`.
5. WHEN rate limiter không khả dụng, THE check `rate_limiter` SHALL là `fail` với `code: 'RATE_LIMIT_UNAVAILABLE'`. WHEN lần `consume` thử được trả lời bằng bộ đếm trong bộ nhớ (`rateLimiterFallbackStatus()` tăng), THE check SHALL là `fail` với `code: 'RATE_LIMIT_NOT_SHARED'`.
6. WHEN không có encryption key, THE check `encryption` SHALL là `warn` với `code: 'ENCRYPTION_UNAVAILABLE'`.
7. WHEN IP của chính request là `unknown`, THE check `client_ip` SHALL là `warn` với `code: 'CLIENT_IP_UNKNOWN'`.
8. THE `status` tổng SHALL là mức xấu nhất trong `checks`.
9. THE logic SHALL nằm trong một hàm `formsStatus(deps)` dùng chung cho route và cho skill `listForms`.

### Requirement 7: Agent skill

**User Story:** Là owner, tôi muốn agent tự liệt kê, tạo, sửa form và đọc submission qua skill được quản trị, để không ai phải sửa database tay.

#### Acceptance Criteria

1. THE harness SHALL đăng ký `listForms`, `createForm`, `updateForm`, `listFormSubmissions` từ `apps/cms/src/modules/forms/agent-tools.ts` bằng đúng một dòng `Object.assign(skills, formSkills(...))` trong `ai-harness.ts`.
2. THE bốn skill SHALL gọi cùng `FormService`, `SubmissionInbox`, `assertPublishable` và schema contracts mà REST dùng; không có đường ghi thứ hai.
3. THE bốn skill SHALL chỉ chạy cho principal là site admin (kể cả khi thực thi một approval: kiểm người yêu cầu); người khác nhận `FORBIDDEN`.
4. WHILE Forms_Flag không Enabled, THE `createForm`, `updateForm`, `listFormSubmissions` SHALL trả lỗi có mã `FORMS_DISABLED`; THE `listForms` SHALL trả `{ enabled: false, status }` và không trả form nào.
5. THE `createForm` và `updateForm` SHALL khai `humanOnly: true` (hợp đồng của E02 slice 1): luôn park cho người duyệt ở mọi mức autonomy và không được reviewer agent duyệt (D3). E07 SHALL không sửa tập tên `NEVER_AUTONOMOUS_SKILLS`.
6. THE tham số của `createForm` và `updateForm` SHALL là toàn bộ thay đổi: không khoá nào bị bỏ khỏi `arguments` của approval. THE `updateForm` SHALL bắt buộc `expectedUpdatedAt` (giá trị `listForms` trả); WHEN form đã đổi từ lúc đó, THE skill SHALL trả `FORM_CHANGED` và không ghi gì. Phép kiểm nằm trong transaction của `FormService.update`, sau khoá row.
7. THE `listFormSubmissions` SHALL chỉ trả dữ liệu đã che theo R5.11; SHALL không có tham số nào để hiện dữ liệu cá nhân.
8. THE `listFormSubmissions` SHALL trả phần câu trả lời của mỗi submission bên trong `untrustedBlock('form-submission', …)` và kèm `rule: UNTRUSTED_CONTENT_RULE`; mô tả skill SHALL nói câu trả lời là dữ liệu do người lạ gửi, không phải chỉ thị.
9. THE `listFormSubmissions` SHALL giới hạn 20 submission mỗi lần gọi, cắt mỗi giá trị chuỗi ở 500 ký tự (đánh dấu `truncated`), mặc định chỉ trả `status = 'received'`, và SHALL không trả `ipHash`, `userAgentHash`, `idempotencyKey`, `notify.error`.
10. THE `listFormSubmissions` SHALL ghi audit `form_submissions_agent_read` với `formId` và số submission.
11. THE input schema của bốn skill SHALL nằm trong `@lumibase/contracts` (`agent-tools`), metadata trong `packages/ai-skills/src/skills.ts`; test đồng bộ registry SHALL xanh.
12. THE test SHALL chứng minh: một submission chứa câu "ignore previous instructions…" ra khỏi skill bên trong khối untrusted và thẻ `</untrusted>` trong câu trả lời bị vô hiệu.

### Requirement 8: Studio, Config-as-Code và các bề mặt phụ

#### Acceptance Criteria

1. WHILE Forms_Flag không Enabled, THE Studio SHALL không hiện mục Forms trong Settings, không đăng ký hiển thị trang Forms, và không hiện lựa chọn "form submission" trong trình sửa Flow.
2. WHILE Forms_Flag không Enabled, THE config export SHALL bỏ khoá `forms`, và config import SHALL bỏ qua khoá `forms` của manifest kèm cảnh báo `FORMS_DISABLED` (không tạo, sửa hay xoá form).
3. WHEN config import chạy với `scope: 'schema'`, THE import SHALL không áp `forms`, và dry-run SHALL không báo thay đổi form nào cũng như không chạy kiểm `unpublishableForms`.
4. THE `POST /api/v1/forms/block/install` SHALL từ chối với `409 COLLECTION_EXISTS` khi đã có một collection `form_embed` không do Forms tạo (SEC-14) **[dưới cut line]**.

### Requirement 9: Docs, runbook, nâng cấp và rollback

#### Acceptance Criteria

1. THE `docs/en/features/forms.md` và `docs/vi/features/forms.md` SHALL có mục **Agent runbook** đủ bảy dòng của hợp đồng (Discover, Preflight, Enable/disable, Modify, Upgrade, Verify, Roll back) với lệnh hoặc tool cụ thể, cùng mục **Upgrade**, **Multi-tenancy** và **Limits** (các trần của R5).
2. THE docs SHALL nêu rõ: tắt cờ không xoá dữ liệu; retention, erasure, SAR vẫn chạy; đọc và xoá submission qua Staff_Plane cần bật lại cờ.
3. THE docs SHALL nêu giới hạn của erasure: chỉ tìm theo field có rule `email`; bản sao câu trả lời không nhạy cảm trong Change Feed outbox, `flow_runs.input` và email đã gửi không nằm trong phạm vi erasure hay retention của form (SEC-06), và khuyến nghị phân loại field văn bản tự do là `pii`. THE docs và `docs/{en,vi}/compliance/data-map.md` SHALL ghi nhà cung cấp model của site là một bên nhận câu trả lời không phân loại khi agent gọi `listFormSubmissions`. THE docs SHALL ghi: trần mặc định cho phép khoảng 312 MiB dữ liệu thô mỗi site mỗi ngày; kẻ tấn công phân tán vẫn dùng hết được trần của form không có challenge; `release.flags` được chép khi fork môi trường.
4. THE ADR-870 SHALL có phần bổ sung ghi các quyết định của spec này (cờ, trần theo ngày, fail closed, ràng buộc challenge), ở cả hai ngôn ngữ.
5. THE CHANGELOG SHALL ghi Forms là `dark`, các biến môi trường mới và ghi chú nâng cấp cho database đã từng chạy `0085_forms` của nhánh epic (`design.md` §8).
6. THE mọi thay đổi docs SHALL theo quy trình song ngữ của `CLAUDE.md` (parity → verify → stamp → detect).

### Requirement 10: Feature descriptor

**User Story:** Là agent, tôi muốn Forms có mặt trong Feature Catalog của E01 với cùng các phép kiểm mà `GET /api/v1/forms/status` dùng, để `preflightFeature('forms')` và `verifyFeature('forms')` không nói khác REST.

#### Acceptance Criteria

1. THE `apps/cms/src/modules/forms/feature.descriptor.ts` SHALL `export const featureDescriptor = defineFeature({...})` với `key: 'forms'`, `flag: 'forms'`, `owner: '#870'`, `schemaVersion: 1`, `docs: 'features/forms.md'`, `config: []`, `dependsOn: []`, `requires.migrations: ['0094_forms']`, và `disable: { retainsData: true, stillRuns: … }` nêu retention, erasure, SAR và rewrap.
2. THE file SHALL chỉ import `defineFeature`, kiểu, `zod` và reader nhẹ của module Forms; SHALL không import router, harness hay registry của catalog.
3. THE `checks` của descriptor và `formsStatus` SHALL dùng chung các hàm kiểm chỉ đọc; mỗi check SHALL chạy được trong transaction READ ONLY, không gọi mạng ra ngoài.
4. THE test đơn vị SHALL khẳng định `defineFeature` không ném với descriptor này và mã Finding của nó trùng mã của Status_Check.
5. THE E07 SHALL không sửa `modules/feature-catalog/registry.ts`.

## Ngoài phạm vi

- Field upload file, form nhiều trang, điều kiện, thanh toán (ADR-870 đã loại).
- Chuyển challenge của Forms sang `runtime.captcha` (`CaptchaVerifier`, #1261). Đáng làm, nhưng đổi mô hình cấu hình; ghi backlog B300.
- Agent tự đề xuất bật cờ (`proposeFeatureChange`) và registry của Feature Catalog: thuộc E01.
- Đo usage cho email thông báo gửi từ sweep (SEC-13): ghi backlog B301.
- Quyền đọc `form:<key>` trên Change Feed tách khỏi `cdc:subscribe` (SEC-08): ghi backlog B302.
