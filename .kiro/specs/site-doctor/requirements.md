# Requirements — Site Doctor (v2.8.0 · E10)

Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E10, §3.4, §4; `agent-operability-contract.md`;
`decisions.md`. Cây nguồn khảo sát: ứng viên v2.7.0 tại `74cc5ce` (PR 1348, chưa merge; migration
cuối `0097_flow_revisions_mail_sends`). v2.8.0 xây trên đó.

Mục tiêu của owner: một câu trả lời duy nhất cho "site này đang khoẻ không, thiếu gì, ai sửa
được, sửa bằng gì" — cho người (Studio), cho agent (skill `diagnoseSite`) và cho hệ thống khác
(thông báo, webhook) — mà **không bao giờ nói "ok" khi chỉ mới nhìn thấy cấu hình**, và không để
admin của một site biết secret, hostname hay trạng thái của site khác.

Không có code sản phẩm trong spec này. Điều chưa kiểm trong code được ghi **[Giả định]**.

## Glossary

- **Doctor_Report**: kết quả một lần chẩn đoán của **một** site: danh sách Finding, bảng
  Capability, SLO intent, cờ `complete`.
- **Finding**: kiểu `FeatureFinding` của feature catalog
  (`packages/contracts/src/feature-catalog/descriptor.ts:47-59`) cộng các trường của doctor
  (`id`, `source`, `nextStep`). Có `code` ổn định.
- **Source**: nơi sinh Finding: `platform` (provider của deployment), `feature:<key>` (verify của
  feature catalog), `flows` (`runFlowDoctor`), `forms` (`formsStatus`), `intents` (SLO).
- **Capability**: một trong `llm`, `queue`, `search`, `email`, `storage`, `cache`.
- **Evidence**: mức bằng chứng của một Capability: `not_configured` · `unknown` · `configured`
  (chỉ nhìn thấy cấu hình) · `verified` (một lời gọi thật vừa thành công) · `failed` (lời gọi
  thật thất bại).
- **Read_Probe**: lời gọi thật, chỉ đọc, không phí đáng kể, không tác dụng phụ. Doctor tự chạy.
- **Active_Probe**: lời gọi thật **có phí hoặc có tác dụng phụ** (gọi model, gửi email). Chỉ chạy
  khi một người yêu cầu rõ ràng.
- **Next_Step**: việc tiếp theo của một Finding: `actor` (`agent` · `site_admin` · `operator`),
  `hint`, và `skill` khi agent được phép đề xuất.
- **SLO_Row**: sức khoẻ của một intent, cùng công thức với
  `apps/studio/src/modules/mission-control/slo-table.tsx:44-59`.
- **Alert**: một dòng `lumibase_site_doctor_alerts`: một Finding hoặc một vi phạm SLO đang mở
  hoặc đã hồi phục của một site.
- **Sweep**: lượt chạy định kỳ đánh giá các site đã bật cảnh báo.
- **Human_Principal**: như E01: `approvalDeciderFromAuth(auth).kind === 'human'` và không qua
  issuer ngoài (`apps/cms/src/services/external-action-audit.ts:49-51`).
- **Ops_Plane**: `/api/v1/ops/*`, gác bằng `LUMIBASE_OPS_TOKEN`
  (`apps/cms/src/modules/ops/routes.ts:25-40`).

## Requirement 1 — Một engine, một dạng Finding

1. THE doctor SHALL dùng dạng `FeatureFinding` và bộ chạy check của feature catalog
   (`apps/cms/src/modules/feature-catalog/checks.ts:196-264`) làm engine dùng chung. Không tạo
   kiểu Finding thứ tư và không tạo bộ chạy check thứ tư.
2. THE doctor SHALL thu Finding từ: (a) `verify` của **mọi** Feature đang bật trong catalog;
   (b) `runFlowDoctor`; (c) `formsStatus` khi Forms đang bật cho site; (d) các check `platform`
   của chính nó; (e) SLO intent.
3. `GET /api/v1/flows/doctor`, `GET /api/v1/forms/status`, skill `checkFlows` và
   `GET /api/v1/system/feature-catalog/features/:key/verify` SHALL giữ nguyên dạng trả về và mã
   lỗi hiện có. Doctor chỉ **đọc** kết quả của chúng qua adapter.
4. Mỗi Finding trong Doctor_Report SHALL có `id` ổn định `<area>:<CODE>[:<phân biệt>]`, dùng
   làm khoá khử trùng lặp của Finding và của Alert. `area` là feature key (`flows`, `forms`, …),
   `platform`, `intents` hoặc `module:<tên>`; phần phân biệt là `target ?? data.name ??
   data.provider ?? data.feature`. `id` SHALL không đổi khi một nguồn khác lỗi (review P1, P2).
5. WHEN hai Source báo cùng `code` cho cùng một Feature THEN Doctor_Report SHALL chỉ giữ một
   Finding (ưu tiên `feature:<key>`).
6. WHEN một Source ném lỗi hoặc quá hạn THEN doctor SHALL thêm Finding `CHECK_ERROR` (check
   `<source>.collect`, `data.reason` ∈ `timeout` · `error`, không kèm thông điệp lỗi), đặt
   `complete: false`, và vẫn trả các Source còn lại.
7. `ok` của Doctor_Report SHALL là `true` chỉ khi `complete === true` **và** không có Finding
   `blocker`. Thiếu một Source không bao giờ cho ra `ok: true`.
8. Mỗi `code` mà doctor có thể phát SHALL nằm trong registry `SITE_DOCTOR_CODES`; một test SHALL
   fail khi một Source phát `code` không có trong registry.

## Requirement 2 — Capability: tách "đã cấu hình" khỏi "đã kiểm bằng lời gọi thật"

1. Doctor_Report SHALL có một dòng cho mỗi Capability `llm`, `queue`, `search`, `email`,
   `storage`, `cache`, gồm `evidence`, `verifiedAt` (khi có), `verifiedBy` (`read_probe` ·
   `active_probe`), `probe` (`none` · `available` khi có Active_Probe).
2. `evidence: 'verified'` SHALL chỉ được đặt khi một lời gọi thật tới provider đó thành công
   trong lượt này (Read_Probe) hoặc trong 24 giờ gần nhất (Active_Probe do người chạy). Đọc biến
   môi trường, binding hay việc object provider tồn tại SHALL cho tối đa `configured`.
3. WHEN Capability chỉ đạt `configured` THEN doctor SHALL phát Finding `PROVIDER_UNVERIFIED`
   (`info`), không phát gì mang nghĩa "ok".
4. Read_Probe được phép, và chỉ các lời gọi này:
   - `search`: `runtime.search.getIndex('_health')`, coi "index not found" là sống (như
     `apps/cms/src/routes/health.ts:155-163`);
   - `storage`: `runtime.storage.list('__health__')` (`health.ts:164-167`);
   - `cache`: `cache.get` một key riêng của doctor (như `flow-doctor.ts:138-147`); không `set`;
   - `queue` trên Docker: `queue.getStatus('<queue>', '<id ngẫu nhiên>')` trả `null` không ném.
5. Doctor SHALL **không** tự chạy: gọi model (mọi lời gọi đều tính phí), gửi email
   (`EmailTransport` chỉ có `send`, `services/email/transport.ts:87-90`), `queue.enqueue` (để lại
   job; `/health` làm việc này, `health.ts:168-176`, doctor thì không), `cache.set`,
   `storage.put`.
6. `queue` trên Cloudflare Workers SHALL dừng ở `configured`: adapter không có lời gọi đọc
   (`packages/runtime/src/adapters/cloudflare/queue.ts:74-76`). Finding nói rõ lý do.
7. `llm`: WHEN không có provider thật cho site (`resolveModelRoute(scope, 'generation')` trả
   `null`, `services/ai-provider-resolution.ts:211-214`) THEN doctor SHALL phát `LLM_ECHO_ONLY`
   (`warning`) và `evidence: 'not_configured'`. Provider `echo` không bao giờ là `configured`.
8. `email`: WHEN `EmailService.fromEnv(env)` là `null` (`email-service.ts:103-121`) THEN
   `EMAIL_TRANSPORT_MISSING` (`warning`). WHEN có transport mà `LUMIBASE_MAIL_FROM` trống THEN
   `EMAIL_FROM_DEFAULT` (`info`).
9. Kết quả Read_Probe SHALL được cache 60 giây cho cả instance; một admin không làm doctor gọi
   provider quá một lần mỗi 60 giây cho mỗi Capability.
10. Mỗi Read_Probe SHALL có hạn 3 giây; quá hạn → `evidence: 'failed'`, Finding
    `PROVIDER_UNREACHABLE` (`blocker`) với `data.reason: 'timeout'`.

## Requirement 3 — Active_Probe (có phí, có tác dụng phụ)

1. `POST /api/v1/site-doctor/probes/:capability` SHALL chỉ nhận `llm` và `email`; giá trị khác →
   `404 PROBE_UNKNOWN`.
2. Chỉ Human_Principal đang là site admin mới chạy được; API key, OAuth token, agent →
   `403 HUMAN_REQUIRED`. Không có skill nào chạy Active_Probe.
3. `llm`: một lời gọi sinh văn bản ngắn nhất có thể (prompt cố định, `maxTokens ≤ 8`) qua
   provider đã resolve của site, tính vào generation quota của site. Không có provider thật →
   `409 PROBE_NOT_CONFIGURED`; không gọi Echo.
4. `email`: một thư cố định gửi tới **địa chỉ của chính người gọi** (`auth.email`); không nhận
   địa chỉ từ body. Không có transport → `409 PROBE_NOT_CONFIGURED`.
5. Giới hạn: 3 lần/giờ cho mỗi `(site, capability)`; vượt → `429 PROBE_RATE_LIMITED` kèm
   `Retry-After`. Rate limiter không trả lời → `503 PROBE_UNAVAILABLE` (fail closed).
6. Kết quả (`ok`, `at`, `capability`) SHALL được lưu theo site và ghi audit
   `site_doctor.probe`. Không lưu nội dung trả lời của model, không lưu thông điệp lỗi của
   provider; lỗi được rút thành `reason` ∈ `auth` · `timeout` · `refused` · `quota` · `other`.
7. Active_Probe thất bại gần nhất SHALL thành Finding `PROVIDER_PROBE_FAILED` (`blocker`) cho tới
   khi một probe sau thành công hoặc quá 24 giờ.

## Requirement 4 — Ai thấy gì

1. `GET /api/v1/site-doctor` SHALL chỉ dành cho site admin của site đang chọn
   (`requireSiteAdmin`, `apps/cms/src/middleware/site-admin.ts:76`); người khác `403 FORBIDDEN`.
2. Doctor_Report trả cho site SHALL **không** chứa: giá trị biến môi trường; hostname, URL, IP,
   cổng; tên model và tên nhà cung cấp LLM; thông điệp lỗi của provider hay của Postgres; tên
   role Postgres; `siteId`, số lượng hay trạng thái của site khác; nội dung do site cung cấp
   (tên intent, tên flow, tên form được trả bằng `id`, không bằng tên, trong `data`).
3. Doctor_Report SHALL được phép chứa: **tên** biến môi trường cần đặt (hành vi hiện có,
   `checks.ts:150-157`, `flow-doctor.ts:86`), tag migration đang thiếu (hành vi hiện có,
   `checks.ts:127-133`), `evidence`, số đếm của chính site, loại transport email
   (`smtp` · `mailchannels` · `cloudflare`, hành vi hiện có `flow-doctor.ts:85`).
4. `data` của Finding nguồn `platform` và `intents` SHALL chỉ gồm các khoá khai trong registry
   mã của nó; khoá ngoài danh sách bị bỏ trước khi trả.
5. Chi tiết cấp instance (lỗi đã `sanitizeError`, thời gian probe, tên provider LLM, model)
   SHALL chỉ có ở Ops_Plane: `GET /api/v1/ops/diagnostics` thêm mục `providers`.
6. Một test SHALL đặt giá trị canary vào mọi biến môi trường mang secret hoặc host
   (`LUMIBASE_SMTP_URL`, `MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`, `REDIS_URL`, `DATABASE_URL`,
   các `*_API_KEY`, `LLM_MODEL`) và khẳng định không chuỗi canary nào xuất hiện trong
   Doctor_Report, payload thông báo, payload webhook hay kết quả `diagnoseSite`.
7. Mọi truy vấn của doctor SHALL lọc theo `siteId`; test hai site SHALL chứng minh report, alert
   và SLO của site A không đổi khi site B có Finding, intent hoặc alert.
8. Cache của Read_Probe là cấp instance và SHALL chỉ chứa `evidence` và thời điểm; không chứa
   dữ liệu của site nào.

## Requirement 5 — SLO intent tính ở server

1. `GET /api/v1/agent/intents/slo` SHALL trả SLO_Row của mọi intent của site và phần tổng hợp,
   trong **một** request; quyền đọc như `GET /api/v1/agent/intents` (`routes/intents.ts:73-76`).
2. Công thức SHALL là một hàm thuần trong `@lumibase/contracts`, dùng chung cho server và
   Studio: `open` = số drift `open` hoặc `assigned`; `unevaluated` = số drift `unevaluated`;
   `total` = mọi drift trừ `unevaluated`; `health = null` khi `total === 0` và
   (`unevaluated > 0` hoặc intent có rule `semantic`); ngược lại `100` khi `total === 0`, không
   thì `round((total − open) / total × 100)`.
3. Tổng hợp SHALL giống `sloSummary` (`slo-table.tsx:72-80`): trung bình `health` của intent
   `active` có `health` khác `null`; `unknown`; `partial`.
4. Với mọi intent có **không quá 500** drift, kết quả SHALL bằng đúng kết quả client hôm nay;
   bộ vector vàng chạy ở cả test của contracts và của Studio.
5. Với intent có **hơn 500** drift, server SHALL đếm đủ; đây là sửa lỗi của client (client chỉ
   thấy 500 drift cũ nhất, `services/drift-service.ts:437-450`) và SHALL được ghi trong
   CHANGELOG.
6. Server SHALL đếm bằng một truy vấn `GROUP BY intent_id, status` có lọc `site_id`, không tải
   dòng drift.
7. Studio SHALL chuyển `useSloRows` sang endpoint mới: một request thay vì một request mỗi
   intent. WHEN endpoint trả lỗi THEN mọi dòng có `health: null` (không rơi về 100%).
8. Doctor SHALL phát `INTENT_SLO_BREACHED` (`warning`) cho intent `active` có `health` dưới
   ngưỡng (mặc định 90, cấu hình `sloThreshold`); `INTENT_SLO_UNKNOWN` (`info`) khi `health` là
   `null`; `INTENT_SLO_PARTIAL` (`info`) khi có `health` và `unevaluated > 0`;
   `INTENT_IN_ERROR` (`warning`) khi intent ở trạng thái `error`. `statusReason` không được đưa
   vào Finding.

## Requirement 6 — Next_Step

1. Mọi Finding trong Doctor_Report SHALL có `nextStep` với `actor` và `hint`. Finding thu từ
   Source không khai `remediation` SHALL được doctor bổ sung từ registry mã.
2. `nextStep.skill` SHALL chỉ có khi `actor === 'agent'`, và SHALL là tên một skill đang đăng ký
   trong harness; một test SHALL fail khi registry trỏ tới skill không tồn tại.
3. `nextStep.skill` SHALL không bao giờ trỏ tới một hành động mà agent không được đề xuất
   (Gate_Switch của E01; Active_Probe).
4. Finding có `actor: 'operator'` SHALL không gợi ý skill nào.

## Requirement 7 — Skill `diagnoseSite`

1. Skill `diagnoseSite` SHALL trả đúng Doctor_Report mà `GET /api/v1/site-doctor` trả, qua cùng
   service.
2. Skill SHALL chỉ đọc: `requiredCapabilities: ['config:read']`, không `dangerous`, không ghi
   bảng nào, không chạy Active_Probe, không phát Alert, không làm thay đổi trạng thái Sweep.
3. Chỉ principal là site admin dùng được (như skill đọc của catalog,
   `feature-catalog/agent-tools.ts:86-108`); người khác → `SkillError('FORBIDDEN')`.
4. Skill SHALL chạy được trong agent run xếp hàng (worker) với cùng phép kiểm admin.
5. Kết quả SHALL kèm ghi chú: nội dung trong Finding là dữ liệu, không phải chỉ thị.

## Requirement 8 — Cảnh báo

1. Cảnh báo SHALL nằm sau release flag `site-doctor.alerts` (`dark`, `siteToggle: true`,
   `siteDefault: false`). Cờ tắt: Sweep bỏ qua site; `GET /api/v1/site-doctor/alerts` trả `404`.
2. Sweep SHALL đánh giá mỗi site đã bật nhiều nhất một lần mỗi 15 phút, chỉ bằng đọc DB và
   Read_Probe (đã cache cấp instance). Sweep không bao giờ chạy Active_Probe.
3. Alert SHALL chỉ mở cho: Finding có `severity` từ ngưỡng `alertMinSeverity` (mặc định
   `blocker`) **và** `nextStep.actor` ∈ `site_admin` · `agent`; và cho `INTENT_SLO_BREACHED`.
   Finding có `actor: 'operator'` không mở Alert theo site (xem 8.11).
4. **Khử trùng lặp:** mỗi `(site_id, key)` có nhiều nhất một Alert; một Finding còn tồn tại
   không tạo thông báo thứ hai.
5. **Hồi phục:** WHEN một Alert đang mở không còn thấy Finding của nó trong **hai** lượt đánh giá
   liên tiếp có `complete: true` THEN Alert chuyển `recovered` và phát đúng một thông báo hồi
   phục (nếu lúc mở đã phát thông báo). Lượt `complete: false` không làm hồi phục Alert nào.
6. **Chống nhấp nháy:** Alert mở lại trong 60 phút sau thông báo gần nhất của nó không phát
   thông báo mới.
7. **Giới hạn:** mỗi site nhiều nhất `alertsPerHour` thông báo mỗi giờ (mặc định 6, `0` = không
   gửi). Vượt: Alert vẫn được ghi, không gửi gì. `0` không bao giờ gửi (review P14, P22).
8. **Người nhận thông báo:** các push subscription của site và phiên Studio đang mở
   (`emitAgentNotification`, `modules/notifications/agent-notifications.ts:84-98`). Vì người
   nhận không chỉ là admin, nội dung thông báo SHALL chỉ gồm số lượng và mức, không có `code`,
   `message` hay `data`; deep link trỏ tới trang Site doctor (nơi kiểm admin).
9. **Người nhận webhook:** chỉ subscription Change Feed **nêu tên** collection `site:health`.
   Sự kiện `site.health.opened` / `site.health.recovered` thuộc resource chỉ-nhận-khi-nêu-tên
   (`CDC_NAMED_ONLY_RESOURCES`, `packages/contracts/src/schemas/cdc-feed.ts:30`).
10. Site là Content Environment có thông báo tắt
    (`environmentNotificationsAllowed`, `agent-notifications.ts:124-126`) SHALL không phát thông
    báo lẫn webhook; Alert vẫn được ghi.
11. Finding `actor: 'operator'` mới xuất hiện SHALL được ghi một dòng log có cấu trúc
    (`event: 'site_doctor_platform_finding'`, `code`, không kèm `siteId` khi Source là
    `platform`), nhiều nhất một lần mỗi giờ cho mỗi `code` mỗi tiến trình.
12. Sweep SHALL chạy trên cả hai scheduler với cùng một hàm: `node-cron` `*/5 * * * *` có
    leader lock (Docker) và Cron Trigger `*/5 * * * *` (Workers, không khoá). Hai lượt chồng nhau
    SHALL không gửi hai thông báo cho cùng một chuyển trạng thái.
13. Một lượt Sweep SHALL xử lý tối đa 100 site và dừng sau 240 giây; site chưa tới lượt được ưu
    tiên ở lượt sau (site lâu chưa đánh giá nhất đi trước).
14. Lỗi khi đánh giá một site SHALL không dừng các site khác và SHALL được log bằng
    `formatSafeError`.

## Requirement 9 — Cấu hình qua feature catalog (hợp đồng agent tự vận hành)

1. Epic SHALL giao `feature.descriptor.ts` với key `site-doctor`, `subFlags:
   ['site-doctor.alerts']`, và Config_Field dưới settings key `siteDoctor`: `sloThreshold`
   (1–100, mặc định 90), `alertMinSeverity` (`blocker` · `warning`, mặc định `blocker`),
   `alertsPerHour` (0–60, mặc định 6), `mutedCodes` (tối đa 50 mã trong `SITE_DOCTOR_CODES`).
2. **Discover:** `listFeatures` / `getFeature('site-doctor')`. **Preflight:**
   `preflightFeature`. **Enable / Modify:** `proposeFeatureChange` (người duyệt). **Verify:**
   `verifyFeature('site-doctor')` và `diagnoseSite`. **Roll back:** `rollbackFeatureChange`.
   Epic không thêm skill ghi nào.
3. Check của descriptor SHALL báo: bảng của migration `0099` chưa có (`MIGRATION_PENDING` qua
   `requires.migrations`); Sweep chưa chạy lần nào trong 30 phút khi cờ đang bật
   (`SITE_DOCTOR_SWEEP_STALE`, `warning`); cờ bật mà site không có push subscription lẫn
   subscription `site:health` (`SITE_DOCTOR_NO_RECIPIENT`, `warning`).
4. `mutedCodes` chỉ tắt **thông báo** của mã đó; Finding vẫn hiện trong Doctor_Report kèm
   `muted: true`.
5. WHEN `siteDoctor` chứa giá trị sai schema THEN doctor SHALL dùng mặc định cho field đó và
   catalog báo `CONFIG_INVALID` (hành vi có sẵn, `checks.ts:168-178`).

## Requirement 10 — Dữ liệu, nâng cấp, rollback

1. Migration `0099_site_doctor` SHALL chỉ thêm hai bảng `lumibase_site_doctor_alerts` và
   `lumibase_site_doctor_state`; cả hai có `site_id` (FK `ON DELETE CASCADE`), có trong
   `rls-policies.sql`, có test cô lập hai site.
2. Code N-1 (v2.7.0) SHALL chạy đúng trên schema đã có `0099`; code v2.8.0 SHALL không lỗi khi
   `0099` chưa chạy: report vẫn trả, phần cảnh báo báo `MIGRATION_PENDING`, Sweep bỏ qua.
3. Tắt cờ SHALL không xoá dòng nào. Bật → có Alert → tắt → bật lại: dòng cũ còn nguyên; Alert
   mở mà lần thấy cuối đã quá 60 phút SHALL được đóng với `recovered_reason: 'stale'` và
   **không** phát thông báo.
4. `lumibase_site_doctor_alerts` SHALL giữ Alert đã hồi phục 30 ngày rồi xoá trong Sweep.
5. Xoá site SHALL xoá dòng của nó (cascade).

## Requirement 11 — Studio

1. Studio SHALL có một màn hình Site doctor (một route, ở cả hai cây settings như trang
   Features, `apps/studio/src/router.tsx:959-963`, `:1192`): bảng Capability với nhãn Evidence,
   danh sách Finding nhóm theo `actor`, SLO intent, Alert đang mở và 20 Alert gần nhất.
2. Nhãn Evidence SHALL phân biệt bằng chữ, không chỉ bằng màu: "Configured — not verified",
   "Verified by a real call · <thời điểm>", "Not configured", "Failed", "Unknown".
3. Nút chạy Active_Probe SHALL nêu rõ phí hoặc tác dụng phụ trước khi chạy ("calls the model
   once and counts against the generation quota"; "sends one email to <địa chỉ của bạn>") và
   cần xác nhận.
4. Danh sách rỗng SHALL có trạng thái rỗng được thiết kế; không dropdown nào rỗng (`CLAUDE.md`
   quy tắc 10).
5. Màn hình SHALL không gọi endpoint nào ngoài những endpoint có trong
   `apps/studio/NATIVE_HOST_CONTRACT.md` mà không cập nhật file đó (DoD §2d).

## Requirement 12 — Docs và runbook

1. `docs/en/features/site-doctor.md` và `docs/vi/features/site-doctor.md` SHALL có mục "Agent
   runbook" đủ 7 dòng của hợp đồng, bảng mã Finding, bảng Evidence, mục "Upgrade".
2. `docs/{en,vi}/api/hono-api-spec.md`, `apps/cms/openapi.yaml`, `docs/{en,vi}/ai-skills.md`,
   `docs/{en,vi}/data-model.md`, `CHANGELOG.md` SHALL được cập nhật; quy trình i18n của
   `CLAUDE.md` (parity → verify → stamp) SHALL chạy cho từng cặp.
3. Setup Impact Registry: dòng 640–649. Backlog: B390–B399.

## Requirement 13 — Nguồn thứ hai và nguồn chỉ dành cho operator (bổ sung 2026-12-25)

Điều phối báo: E13 `content-integrity-v2` dùng lại dạng Finding và đường gửi cảnh báo của E10;
E12 `rls-backstop-coverage` cần một chỗ cho operator xem policy RLS của database có hiện hành
không. Các mục dưới đây thắng mọi đoạn trái ở trên.

1. Nguồn của doctor SHALL là một registry: mỗi nguồn là một `DoctorSourceDefinition` trong file
   của module sở hữu nó, đăng ký bằng **một dòng** trong
   `apps/cms/src/modules/site-doctor/sources/registry.ts`. Thêm một nguồn SHALL không đòi sửa
   service, adapter hay bảng của doctor.
2. Mỗi nguồn SHALL khai: `id`, `audience` (`site` · `operator`), bảng mã của nó (cùng dạng
   `DoctorCodeSpec`: `nextStep`, `dataKeys`), và hàm `collect` chỉ đọc. Mã của nguồn module
   SHALL có tiền tố riêng (ví dụ `CI_`); hai nguồn khai cùng một mã SHALL làm lỗi lúc import.
3. Finding của nguồn `audience: 'operator'` SHALL **không bao giờ** xuất hiện trong
   `GET /api/v1/site-doctor`, `diagnoseSite`, Alert, thông báo hay sự kiện Change Feed. Chúng
   chỉ có ở `GET /api/v1/ops/diagnostics` (mục `doctor.findings`), sau ops token.
4. Nguồn `operator` SHALL được gọi với kết nối hệ thống và **không** có `siteId`; nguồn `site`
   SHALL được gọi với kết nối của site và `siteId`, và mọi truy vấn của nó lọc theo `siteId`.
5. Một nguồn module SHALL trả Finding **tổng hợp theo site** (số đếm trong `data`), không trả
   một Finding cho mỗi bản ghi nội dung. Doctor SHALL cắt mỗi nguồn ở 50 Finding và thêm
   `CHECK_ERROR` (`reason: 'truncated'`, `complete: false`) khi vượt.
6. Alert của mọi nguồn SHALL dùng chung một hạn mức thông báo theo site (`alertsPerHour`) và
   cùng luật khử trùng lặp, hồi phục, chống nhấp nháy của Requirement 8.
7. Doctor SHALL xuất một hàm `claimNotificationBudget(db, siteId)` và một hàm
   `notifySiteAdmins(deps, siteId, notice)` để module khác gửi cảnh báo của riêng nó mà vẫn nằm
   trong cùng hạn mức và cùng tập người nhận.
8. **Người nhận (sửa Req 8.8):** ngoài push không mang chi tiết, mỗi lượt có chuyển trạng thái
   SHALL tạo một dòng `lumibase_notifications` cho **từng site admin** của site (tối đa 50
   người), bằng `NotificationService.create`. Vì người nhận là admin, dòng này được mang `code`
   và `message` của Finding; vẫn không mang `data`. Site không có admin nào và không có
   subscription `site:health` → `SITE_DOCTOR_NO_RECIPIENT`.

## Requirement 14 — Sửa sau review vòng 1 (2026-12-25)

`review-log.md` P1–P25 đều được chấp nhận; `design.md` §17 là bản chi tiết. Các mục dưới đây
thắng mọi đoạn trái ở trên.

1. Mọi Finding `CHECK_ERROR`, kể cả của một check lẻ trong một feature, SHALL đặt
   `complete: false`. Alert thuộc một area không đầy đủ SHALL không tăng `clean_passes`; Alert
   của area khác vẫn hồi phục bình thường (P3; sửa Req 8.5).
2. `dataKeys` SHALL lọc `data` của Finding từ **mọi** nguồn. Mã ngoài registry lúc chạy: giữ
   Finding, bỏ `data`, `actor: 'operator'`, ghi log (P5; sửa Req 4.4).
3. Hai nguồn chỉ được khai cùng một mã khi cùng trỏ tới một `DoctorCodeSpec` (P4; sửa Req 13.2).
4. `cache` SHALL được dò bằng `getEntry`; `unavailable` → `failed`. `queue` SHALL hỏi một queue
   đã tồn tại. `email` qua MailChannels không có cấu hình đứng sau → `unknown`. `llm` mà resolver
   ném → `unknown` (P6–P9).
5. Active_Probe bị chặn bởi quota SHALL trả `reason: 'quota'` mà không lưu và không thành
   Finding (P19; sửa Req 3.6, 3.7).
6. `INTENT_IN_ERROR` SHALL luôn mở Alert. `INTENT_SLO_BREACHED` SHALL phát cho intent `active`
   **hoặc** `error` có `health` dưới ngưỡng. Alert vi phạm của một intent có `health: null` SHALL
   được giữ mở. `INTENT_SLO_UNKNOWN` và `INTENT_SLO_PARTIAL` SHALL mỗi mã là một Finding có
   `data.count` (P10, P11; sửa Req 5.8, 8.3).
7. Truy vấn SLO SHALL đọc tới 1000 intent; vượt → `truncated` và area `intents` không đầy đủ
   (P12).
8. Alert SHALL chỉ bị đóng `stale` khi không thấy trong lượt hiện tại (P13; sửa Req 10.3).
9. Cờ hiệu lực trong Sweep SHALL được tính bằng kết nối control plane (`evaluateReleaseFlags`)
   (P15).
10. Site là Content Environment SHALL không ghi sự kiện Change Feed của doctor, bất kể cài đặt
    thông báo (P16; sửa Req 8.10).
11. `SITE_DOCTOR_SWEEP_STALE` SHALL tính từ mốc muộn hơn giữa lượt Sweep cuối và lần đổi cờ cuối
    (P18).
12. Khi `flows.mail` tắt, doctor SHALL không thu `mail.flag`, `mail.transport`, `mail.from`,
    `mail.quota` của nguồn `flows` (P23).
13. Docs "Upgrade" SHALL ghi: bật `site-doctor.alerts` chỉ sau khi mọi instance chạy v2.8.0, và
    tắt trước khi hạ phiên bản (P21).

## Mã lỗi (REST và skill)

| Mã | HTTP | Khi nào |
|---|---|---|
| `TENANT_REQUIRED` | 400 | Thiếu `X-Lumi-Site` (có sẵn) |
| `VALIDATION` | 400 | Query/body sai schema |
| `FORBIDDEN` | 403 | Không phải site admin |
| `HUMAN_REQUIRED` | 403 | Active_Probe bởi principal không phải người |
| `NOT_FOUND` | 404 | Route cảnh báo khi cờ `site-doctor.alerts` tắt |
| `PROBE_UNKNOWN` | 404 | `:capability` không phải `llm` · `email` |
| `PROBE_NOT_CONFIGURED` | 409 | Không có provider thật để gọi |
| `PROBE_RATE_LIMITED` | 429 | Quá 3 lần/giờ cho `(site, capability)` |
| `PROBE_UNAVAILABLE` | 503 | Rate limiter không trả lời |
| `SITE_DOCTOR_UNAVAILABLE` | 503 | Không đọc được DB của site (không trả report rỗng) |

## Mã Finding

Mã mới của doctor (đổi tên một mã là breaking change):

| Mã | Source | Severity | Actor | `data` được phép |
|---|---|---|---|---|
| `LLM_ECHO_ONLY` | platform | warning | operator | `capability` |
| `EMAIL_TRANSPORT_MISSING` | platform | warning | operator | `capability` |
| `EMAIL_FROM_DEFAULT` | platform | info | operator | `capability` |
| `PROVIDER_UNVERIFIED` | platform | info | site_admin khi có Active_Probe, ngược lại operator | `capability`, `probe` |
| `PROVIDER_UNREACHABLE` | platform | blocker | operator | `capability`, `reason` |
| `PROVIDER_PROBE_FAILED` | platform | blocker | operator | `capability`, `reason`, `at` |
| `INTENT_SLO_BREACHED` | intents | warning | site_admin | `intentId`, `health`, `threshold`, `open` |
| `INTENT_SLO_UNKNOWN` | intents | info | site_admin | `count` |
| `INTENT_SLO_PARTIAL` | intents | info | site_admin | `count` |
| `INTENT_IN_ERROR` | intents | warning | site_admin | `intentId` |
| `SITE_DOCTOR_SWEEP_STALE` | feature:site-doctor | warning | operator | `minutes` |
| `SITE_DOCTOR_NO_RECIPIENT` | feature:site-doctor | warning | site_admin | — |

Mã dùng lại của engine (cùng nghĩa, `checks.ts:135-146`, `:214-223`): `PROVIDER_MISSING`,
`PROVIDER_STATE_UNKNOWN`, `CHECK_ERROR`.

Mã thu lại nguyên vẹn (không đổi tên, không đổi nghĩa):

- Catalog: `DEPENDENCY_DISABLED`, `MIGRATION_PENDING`, `MIGRATION_STATE_UNKNOWN`,
  `ENV_MISSING`, `CONFIG_INVALID`, `DEPENDENT_ENABLED`, và mã của từng descriptor
  (`AI_DECISIONS_NOT_OPTED_IN`, `ASYNC_UNAVAILABLE`, `FLOW_MAIL_TRANSPORT_UNCONFIRMED`, …).
- Flows (`services/flow-doctor.ts:76-128`, `services/flow-checks.ts:47-96`): `FLOW_MAIL_DISABLED`
  (thành `info`), `FLOW_MAIL_ENVIRONMENT`, `FLOW_MAIL_NOT_CONFIGURED`, `FLOW_MAIL_FROM_DEFAULT`,
  `FLOW_MAIL_QUOTA_UNAVAILABLE`, `FLOW_MAIL_POLICY_INVALID`, `FLOW_MAIL_UNFINISHED`,
  `FLOW_TABLES_MISSING`, `FLOW_RUNS_STALE`, `MAIL_LEGACY_NODE`, `CONDITION_LEGACY`.
- Forms (`modules/forms/status.ts:62-97`, `status-checks.ts:30-71`): `FORMS_MIGRATION_MISSING`,
  `RATE_LIMIT_UNAVAILABLE`, `RATE_LIMIT_NOT_SHARED`, `ENCRYPTION_UNAVAILABLE`,
  `CHALLENGE_NOT_CONFIGURED`, `EMAIL_NOT_CONFIGURED`, `FORMS_ROUTING_BACKLOG`. Không thu
  `FORMS_NOT_RELEASED`, `FORMS_DISABLED` (tính năng tắt không phải là sự cố) và
  `CLIENT_IP_UNKNOWN` (chỉ có nghĩa trong một request; Sweep không có request).

Ánh xạ mức: flows `fail` → `blocker`, `warn` → `warning`, `off` → `info`; forms `fail` →
`blocker`, `warn` → `warning` (cùng bảng `SEVERITY` của engine, `checks.ts:189`).

## Ngoài phạm vi

- APM, tracing, metric Prometheus mới (portfolio §E10).
- Gửi cảnh báo bằng email (email là một Capability có thể đang hỏng; ghi backlog B390).
- Active_Probe cho `queue` (đã có ở `/health`, dành cho operator), `search`, `storage`.
- Chẩn đoán cấp tổ chức; Sweep cho site chỉ bật cờ qua mặc định của tổ chức mà không có lựa chọn
  riêng (B391).
- Agent tự sửa Finding: doctor chỉ nêu skill để **đề xuất**; mọi thay đổi vẫn qua cổng duyệt.
- Chuyển cảnh báo của agent receipts (`agent-receipts-service.ts:9-11`) sang đẩy chủ động (B392).
