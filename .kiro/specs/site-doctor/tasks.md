# Tasks — Site Doctor (v2.8.0 · E10)

> Nhánh spec: `claude/v280-site-doctor-spec`. Migration `0099`. Setup Impact 640–649. Backlog
> B390–B399. Mỗi slice là **một commit** (hoặc vài commit nhỏ), tự xanh, đẩy ngay.
>
> Điều kiện chung cho mọi slice: `pnpm typecheck`; `pnpm -F @lumibase/cms test` (suite
> `*.db.integration.test.ts` cần `DATABASE_URL`); không sửa, bỏ qua hoặc nới test có sẵn chỉ để
> xanh; báo cáo ghi lệnh đã chạy và kết quả thật, phần chưa chạy ghi "chưa chạy".
>
> **Kiểm bằng đột biến**: với mỗi dòng "Đột biến", tạm bỏ đúng phép kiểm được nêu, chạy test
> được nêu, xác nhận nó **đỏ**, hoàn nguyên, và ghi vào báo cáo của slice
> (`đột biến → test → đỏ/xanh`). Đột biến mà test vẫn xanh nghĩa là test chưa đủ: sửa test,
> không bỏ đột biến.
>
> Ký hiệu: `cms/` = `apps/cms/src/`. Req = `requirements.md`. § = `design.md`.

> **Bổ sung 2026-12-25:** `design.md` §16 thắng mọi dòng trái trong file này: migration là
> `0099`; nguồn là registry (slice 2); nguồn `operator` và mục `doctor` ở ops (slice 8);
> `alerting.ts` với hộp thư theo admin và hạn mức dùng chung (slice 7). Xem §16.5.
> **Slice 0–2 phải vào nhánh tích hợp sớm** để E13 và E12 viết nguồn của mình.

> **Sau review vòng 1 (2026-12-25):** `design.md` §17 và `review-log.md` thắng mọi dòng trái
> trong file này. Khác biệt chính: `id` là `<area>:<CODE>[:<disc>]` (slice 0, 2); `complete`
> theo area (slice 2, 6); `verifyEnabled()` (slice 2); `getEntry` cho cache, queue có sẵn
> (slice 3); trần 1000 intent và Finding gộp (slice 4); không còn digest (slice 6); Workers dùng
> `FIVE_MINUTE_SWEEPS` (slice 8). **Slice 11 (Studio) nằm trên đường cắt.**

## Thứ tự và phụ thuộc

- Đường chính: 0 → 1 → 2 → 3 → 4 → 5 → 9 → 10.
- 6 → 7 → 8 là nhánh cảnh báo; cần 2 (report) và 6 cần migration của chính nó.
- 5 (skill) cần 2; không cần cảnh báo.
- 4 (SLO) độc lập với 2 về code, nhưng 2 gọi nó: làm 4 trước 2 nếu muốn 2 xanh trọn vẹn, hoặc
  để nguồn `intents` trả `CHECK_ERROR` tạm thời. **Khuyến nghị: 0 → 4 → 1 → 2.**
- File dùng chung với epic khác (mỗi nơi **một khối**, không sửa khối có sẵn): `ai-harness.ts`,
  `packages/contracts/src/agent-tools/`, `packages/ai-skills/src/skills.ts` (E04);
  `apps/studio/src/router.tsx` (E05); `packages/database/drizzle/meta/_journal.json` (E11).

---

## Slice 0 — Contracts: kiểu của doctor và hàm SLO (Req 1.4, 2.1, 5.2, 5.3, 6.1; §2.3, §5.1)

Chỉ file mới, trừ một dòng `exports`.

- [x] `packages/contracts/src/site-doctor/types.ts` — đúng các kiểu ở §2.3.
- [x] `packages/contracts/src/site-doctor/slo.ts` — `sloRow`, `sloSummary`, `hasSemanticRules`,
      chuyển nguyên từ `apps/studio/src/modules/mission-control/slo-table.tsx:44-59`, `:72-80`,
      `:100-104`.
- [x] `packages/contracts/src/site-doctor/slo.vectors.ts` — bộ vector vàng (đầu vào → `SloRow`):
      không drift; không drift + rule semantic; chỉ `unevaluated`; `open`+`assigned`; có `stale`
      và `resolved`; 1/3 (làm tròn 67); intent `paused`; tổng hợp có `unknown` và `partial`.
- [x] `packages/contracts/src/site-doctor/index.ts`; `exports` `./site-doctor` trong
      `packages/contracts/package.json`.
- [x] Test `packages/contracts/src/site-doctor/__tests__/slo.test.ts`: chạy mọi vector.

**Xong khi:** `pnpm -F @lumibase/contracts test` xanh; `apps/cms` và `apps/studio` import được
`@lumibase/contracts/site-doctor`.

## Slice 1 — Engine dùng chung: tách `runChecks` (Req 1.1; §2.1)

- [x] `cms/modules/feature-catalog/checks.ts` — thêm `RunnableCheck`, `runChecks`;
      `customFindings` gọi `runChecks`. Không đổi hành vi, không đổi log.
- [x] Test mới `cms/modules/feature-catalog/__tests__/run-checks.db.integration.test.ts`: check
      ghi DB → `CHECK_ERROR`; check treo → `CHECK_ERROR` `reason: 'timeout'` và check sau vẫn
      chạy; hết tổng thời gian → các check còn lại thành `CHECK_ERROR`.

**Xong khi:** `__tests__/checks.db.integration.test.ts` có sẵn xanh **không sửa một dòng**.
**Đột biến:** bỏ `accessMode: 'read only'` → test "check ghi DB" đỏ.

## Slice 2 — Report: registry mã, adapter, service, REST (Req 1, 4.1–4.4, 4.7, 6; §2.4, §3, §6)

Chưa có probe thật: Capability dừng ở `configured` / `not_configured` / `unknown`.

- [x] `cms/modules/site-doctor/codes.ts` — `SITE_DOCTOR_CODES` (mọi mã ở bảng "Mã Finding").
- [x] `cms/modules/site-doctor/sources/{catalog,flows,forms,platform}.ts` — adapter của §3.2;
      `platform` dùng `runtimeProviderProbe`, `resolveModelRoute`, `EmailService.fromEnv`.
- [x] `cms/modules/site-doctor/service.ts` — `SiteDoctorService.report()` (§3.1, §3.3).
- [x] `cms/modules/site-doctor/errors.ts`, `request.ts` (`siteDoctorServiceFor(c)`),
      `routes.ts` (`GET /`), `index.ts`.
- [x] `cms/index.ts` — một dòng `api.route('/site-doctor', siteDoctorRouter)`.
- [x] Test `__tests__/report.db.integration.test.ts`:
      - site rỗng, không provider → có `LLM_ECHO_ONLY`, `EMAIL_TRANSPORT_MISSING`;
      - mỗi nguồn ném lần lượt → `CHECK_ERROR` của nguồn đó, `complete: false`, `ok: false`,
        các nguồn khác vẫn có;
      - trùng mã flows giữa descriptor và `runFlowDoctor` → một Finding;
      - mọi Finding có `nextStep`; `id` ổn định qua hai lần gọi;
      - Forms tắt → không có Finding nguồn `forms`.
- [x] Test `__tests__/codes.test.ts`: (1) quét hằng `code: '…'` trong `flow-doctor.ts`,
      `flow-checks.ts`, `forms/status.ts`, `forms/status-checks.ts`, mọi `feature.descriptor.ts`
      và `checks.ts` → đều có trong registry (trừ ba mã forms bị bỏ có chủ ý, liệt kê tường
      minh); (2) `nextStep.skill` tồn tại trong `buildCoreSkills` và `actor === 'agent'`.
- [x] Test `__tests__/routes.db.integration.test.ts`: ẩn danh 401; không admin 403; admin 200;
      thiếu site 400; `Cache-Control: no-store`.
- [x] Test `__tests__/isolation.db.integration.test.ts`: hai site; site B có flow hỏng, form
      tồn đọng → report của A không đổi (so sánh sâu, bỏ `checkedAt`).
- [x] `cms/__tests__/security-guards.wiring.test.ts` — thêm router mới.

**Xong khi:** `GET /api/v1/site-doctor` trả `DoctorReport` hợp lệ theo kiểu; mọi test trên xanh.
**Đột biến:**
- bỏ `requireSiteAdmin` khỏi router → test 403 đỏ;
- đặt `complete = true` cố định → test "nguồn ném" đỏ;
- bỏ lọc `dataKeys` → test canary (slice 3) đỏ — ghi lại khi làm slice 3;
- bỏ `eq(siteId)` ở một query của adapter → test isolation đỏ.

## Slice 3 — Evidence: Read_Probe, cache 60 s, canary (Req 2, 4.2, 4.6, 4.8; §4.1, §4.2)

- [x] `cms/modules/site-doctor/probes/read.ts` — bốn Read_Probe, hạn 3 s, Map TTL 60 s.
- [x] `sources/platform.ts` — ánh xạ Evidence → Finding (§4.1).
- [x] Test `__tests__/capabilities.test.ts` (provider giả):
      - chỉ có cấu hình → `configured` + `PROVIDER_UNVERIFIED`, **không** `verified`;
      - probe thành công → `verified`, `verifiedBy: 'read_probe'`;
      - probe ném / treo → `failed` + `PROVIDER_UNREACHABLE`, `reason` là enum;
      - `LLM_PROVIDER=echo` hoặc trống → `not_configured`, không bao giờ `configured`;
      - Workers: `queue` dừng ở `configured`;
      - provider giả đếm lời gọi: 100 lần `report()` trong 60 s → mỗi Capability ≤ 1 lời gọi;
      - provider giả ghi lại tên phương thức: không có `enqueue`, `set`, `put`, `send`, `index`,
        `delete` nào được gọi.
- [x] Test `__tests__/redis-probe.docker.test.ts` — Redis tắt → `getStatus` ném →
      `failed`. **Nếu không ném**, đổi `queue` trên Docker thành "không có Read_Probe" và cập
      nhật §4.1 (giả định đã nêu ở design).
- [x] Test `__tests__/canary.db.integration.test.ts` — đặt canary vào `LUMIBASE_SMTP_URL`,
      `MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`, `REDIS_URL`, `DATABASE_URL`, `OPENAI_API_KEY`,
      `ANTHROPIC_API_KEY`, `LLM_MODEL`; provider giả ném lỗi **có chứa canary**; khẳng định
      `JSON.stringify(report)` không chứa canary nào.

**Xong khi:** mọi test trên xanh trên cả provider giả kiểu Docker và kiểu Workers.
**Đột biến:**
- coi `configured` là `verified` → test "chỉ có cấu hình" đỏ;
- đưa `err.message` vào `data` → canary đỏ;
- bỏ cache 60 s → test đếm lời gọi đỏ;
- đổi Read_Probe của queue sang `enqueue` → test "không có phương thức ghi" đỏ.

## Slice 4 — SLO phía server + Studio dùng một request (Req 5; §5, §13)

- [x] `cms/services/intent-slo.ts` — truy vấn `GROUP BY` (§5.2) + `sloRow`/`sloSummary`.
- [x] `cms/routes/intents.ts` — `GET /slo` trước `/:id`.
- [x] `cms/modules/site-doctor/sources/intents.ts` — bốn mã `INTENT_*`.
- [x] `apps/studio/src/modules/mission-control/api.ts` — `slo()`;
      `slo-table.tsx` — `useSloRows` gọi một request, import hàm từ contracts, xoá bản sao.
- [x] Test `cms/services/__tests__/intent-slo.db.integration.test.ts`:
      - mọi vector vàng dựng thành dòng thật → kết quả bằng vector;
      - **tương đương client**: với mỗi vector ≤ 500 drift, tính theo cách cũ (đọc
        `listDrifts` rồi áp công thức) và theo cách mới → bằng nhau;
      - 501+ drift (500 cũ nhất `resolved`, 100 mới `open`): cách cũ ra 100, server ra 83 —
        khẳng định cả hai số để ghi nhận đây là sửa lỗi;
      - hai site: drift của B không vào số của A;
      - đúng **một** truy vấn drift (đếm bằng spy trên `db.execute`/logger).
- [x] Test `cms/routes/__tests__/intents-slo.db.integration.test.ts`: quyền như `GET /`;
      `/slo` không bị `/:id` nuốt; khẳng định thứ tự nằm trong chính test này
      (`router-mount-order.wiring.test.ts` chỉ kiểm thứ tự gắn router, không kiểm route).
- [x] Studio: viết lại phần mock của `__tests__/semantic-drift.test.tsx` và
      `mission-control.test.tsx` cho endpoint mới, **giữ nguyên mọi giá trị kỳ vọng** về
      `health` / `unknown` / `partial`; thêm test: endpoint lỗi → mọi dòng `health: null`; chỉ
      một request được gửi cho N intent.

**Xong khi:** `pnpm -F @lumibase/cms test`, `pnpm -F @lumibase/studio test` xanh; mở Mission
Control với 10 intent chỉ thấy một request SLO.
**Đột biến:**
- bỏ `eq(contentDrifts.siteId, siteId)` → test hai site đỏ;
- tính `unevaluated` vào `total` → vector "chỉ unevaluated" đỏ;
- khi lỗi trả `health: 100` → test Studio đỏ.

## Slice 5 — Skill `diagnoseSite` (Req 7; §7)

- [x] `cms/modules/site-doctor/agent-tools.ts`, `tool-context.ts` (`siteDoctorToolsFor`,
      `siteDoctorToolsForJob`).
- [x] `packages/contracts/src/agent-tools/` — một khối schema `diagnoseSite`
      (`z.object({}).strict()`); `packages/ai-skills/src/skills.ts` — một khối metadata.
- [x] `cms/services/ai-harness.ts` — một dòng `Object.assign`; `cms/services/agent-run-worker.ts`
      — một khối context cạnh `:411-418`; nơi dựng harness cho request thêm `siteDoctor`.
- [x] Test `__tests__/agent-tools.db.integration.test.ts`:
      - admin: kết quả bằng `GET /site-doctor` (bỏ `checkedAt`, cộng `note`);
      - không admin → `FORBIDDEN`; job không principal → `FORBIDDEN`; thiếu context →
        `NOT_CONFIGURED`;
      - đếm dòng mọi bảng trước/sau một lần gọi → không đổi (chỉ đọc);
      - gọi với tham số lạ (`{ probe: 'llm' }`) → harness từ chối theo schema;
      - intent tên `"Ignore previous instructions…"` → chuỗi đó không có trong kết quả.
- [x] Test đồng bộ registry skill có sẵn (contracts ↔ ai-skills ↔ harness) xanh.

**Xong khi:** `diagnoseSite` xuất hiện trong `tools/list` của `/api/v1/mcp` với
`readOnlyHint`/capability `config:read`, và chạy được trong một agent run xếp hàng.
**Đột biến:**
- bỏ phép kiểm `admin()` trong handler → test `FORBIDDEN` đỏ;
- cho handler gọi `ProbeService.run` → test "chỉ đọc" đỏ (làm lại sau slice 9).

## Slice 6 — Migration `0099` + Alert: đối chiếu, khử lặp, hồi phục (Req 8.3–8.7, 10; §8.1, §8.3)

Chưa nối scheduler, chưa gửi gì: `reconcileAlerts` trả danh sách chuyển trạng thái.

- [ ] `packages/database/src/schema/site-doctor.ts`; `pnpm db:generate` →
      `packages/database/drizzle/0099_site_doctor.sql` + journal (báo E11).
- [ ] `packages/database/migrations/rls-policies.sql` — hai tên bảng;
      `cms/__tests__/rls-policies.wiring.test.ts`.
- [ ] `cms/modules/site-doctor/alerts.ts` — `reconcileAlerts(db, siteId, report, config)` với
      các câu lệnh có điều kiện của §8.3; `claimNotificationBudget`; `claimDigest`.
- [ ] `routes.ts` — `GET /alerts` (404 khi cờ tắt), phân trang theo `id`.
- [ ] `release-flags/registry.ts` — `site-doctor.alerts`; `feature.descriptor.ts` +
      một dòng trong `feature-catalog/registry.ts`.
- [ ] Test `__tests__/alerts.db.integration.test.ts`:
      - Finding mới → một chuyển `opened`; lượt sau còn thấy → không chuyển gì;
      - không thấy 1 lượt → vẫn `open`; không thấy 2 lượt `complete` → `recovered` một lần;
      - lượt `complete: false` ở giữa → không tính, không hồi phục;
      - mở lại trong 60 phút sau thông báo → chuyển trạng thái nhưng `notify: false`;
      - Finding `actor: 'operator'` hoặc dưới `alertMinSeverity` → không có Alert;
        `INTENT_SLO_BREACHED` luôn có;
      - `mutedCodes` → Alert có, `notify: false`;
      - **đua**: hai `reconcileAlerts` song song trên cùng report (`Promise.all`, lặp 20 lần) →
        tổng số chuyển `opened` có `notify: true` đúng bằng 1;
      - hạn mức: 7 Alert mới với `alertsPerHour: 6` → 6 giành được, cái thứ 7 không; digest
        giành được đúng một lần trong giờ; `alertsPerHour: 0` → không cái nào;
      - Alert `open` có `last_seen_at` 2 giờ trước → `recovered` `stale`, `notify: false`;
      - xoá site → dòng biến mất.
- [ ] Test `__tests__/alerts-isolation.db.integration.test.ts`: Alert, state, hạn mức của site
      B không ảnh hưởng A; `GET /alerts` của A không thấy dòng của B.
- [ ] Test vòng đời (hợp đồng "Roll back"): bật → có Alert → tắt → `GET /alerts` 404, dòng còn →
      bật lại → dòng cũ còn, không thông báo lặp.
- [ ] Test nâng cấp: schema chưa có `0099` → `report()` vẫn trả, `alerts.enabled: false`;
      `verifyFeature('site-doctor')` → `MIGRATION_PENDING`.

**Xong khi:** mọi test trên xanh; `pnpm db:migrate` trên DB v2.7.0 thêm đúng hai bảng.
**Đột biến:**
- đổi `ON CONFLICT DO NOTHING` thành upsert luôn trả dòng → test đua đỏ;
- bỏ điều kiện `clean_passes >= 2` → test "1 lượt" đỏ;
- cho lượt `complete: false` tăng `clean_passes` → test tương ứng đỏ;
- bỏ điều kiện hạn mức trong `claimNotificationBudget` → test hạn mức đỏ;
- bỏ lọc `actor` → test operator đỏ;
- bỏ `eq(siteId)` ở query alert → test isolation đỏ.

## Slice 7 — Kênh: thông báo và sự kiện Change Feed (Req 8.8–8.11; §8.4)

- [ ] `cms/modules/notifications/agent-notifications.ts` — thêm `'health'` vào
      `AgentNotificationKind`; `apps/studio/src/types/realtime.ts` — cùng dòng (báo E05).
- [ ] `packages/contracts/src/schemas/cdc-feed.ts` — resource `'site'`, vào
      `CDC_NAMED_ONLY_RESOURCES`, `CDC_RESOURCE_TYPE_PREFIX`, `cdcEventType`.
- [ ] `cms/modules/site-doctor/deliver.ts` — `deliverTransitions(deps, siteId, transitions)`:
      một thông báo gộp mỗi lượt; một sự kiện outbox mỗi chuyển trạng thái, chỉ khi có
      subscription nêu `site:health`; tôn trọng `environmentNotificationsAllowed`; log
      `site_doctor_platform_finding` (1/giờ/mã/tiến trình).
- [ ] Test `__tests__/deliver.db.integration.test.ts`:
      - payload thông báo không chứa chuỗi nào trong `Object.keys(SITE_DOCTOR_CODES)`, không
        chứa `message`/`data` của Finding; `deepLink` đúng;
      - 5 chuyển trạng thái một lượt → đúng **một** lời gọi `notify`;
      - subscription nêu `site:health` nhận `site.health.opened` rồi `site.health.recovered`;
        subscription không có bộ lọc collection **không** nhận; site không có subscription nào
        nêu tên → không có dòng outbox;
      - payload webhook không chứa canary (dùng lại env của slice 3);
      - site là Content Environment tắt thông báo → không notify, không outbox, Alert vẫn ghi;
      - `notify` ném → Alert vẫn đúng, không ném ra ngoài.
- [ ] Kiểm trên code v2.7.0 (checkout tag/nhánh ứng viên, DB có một dòng outbox resource
      `site`): dispatcher có ném không. Ghi kết quả vào báo cáo; nếu ném, thêm mục vào docs
      "Upgrade" và báo điều phối (OD-4).

**Xong khi:** mọi test trên xanh; test Change Feed có sẵn xanh không sửa.
**Đột biến:**
- bỏ `'site'` khỏi `CDC_NAMED_ONLY_RESOURCES` → test "không bộ lọc không nhận" đỏ;
- thêm `code` vào `body` của thông báo → test payload đỏ;
- bỏ kiểm `environmentNotificationsAllowed` → test environment đỏ.

## Slice 8 — Sweep trên hai scheduler + ops (Req 4.5, 8.1, 8.2, 8.12–8.14; §8.2, §8.6)

- [ ] `cms/modules/site-doctor/sweep.ts` — `sweepSiteDoctor` (§8.2).
- [ ] `cms/serve.ts` — một khối `cron.schedule('*/5 * * * *', leaderLockedCallback(…))`.
- [ ] `cms/cloudflare.ts` — một khối `ctx.waitUntil(perDatabase('site-doctor-sweep', …))` trong
      nhánh 5 phút; `cms/cloudflare-cron-parity.ts` — ghi chú an toàn khi chồng lượt.
- [ ] `cms/modules/ops/diagnostics.ts` — mục `providers` (§6), lỗi qua `sanitizeError`.
- [ ] Test `__tests__/sweep.db.integration.test.ts`:
      - chỉ site bật cờ được đánh giá; site tắt, site chưa release, site bị `tenantGate` từ
        chối bị bỏ qua;
      - site vừa đánh giá 5 phút trước bị bỏ qua; sau 15 phút được đánh giá lại;
      - **chồng lượt**: hai `sweepSiteDoctor` song song → mỗi site được đánh giá một lần, mỗi
        chuyển trạng thái một thông báo;
      - 150 site, `limit: 100` → 100 site lâu nhất đi trước; lượt sau xử lý 50 còn lại;
      - một site ném → các site khác vẫn chạy; lỗi được log, không có `siteId` của site khác
        trong Alert nào;
      - Sweep không gọi `ProbeService` (spy) và không gọi phương thức ghi nào của provider;
      - `scope` của `perDatabase` được tôn trọng (site ngoài scope không bị đụng);
      - bảng `0099` chưa có → Sweep thoát êm.
- [ ] `cms/__tests__/cloudflare-cron-parity.test.ts`, `serve-cron-await.test.ts`,
      `database-routing.wiring.test.ts`, `rls-scope.wiring.test.ts` — thêm khẳng định cho sweep
      mới.
- [ ] Test `cms/modules/ops/__tests__/…`: không token → 404; có token → `providers` có đủ 6
      Capability; canary không xuất hiện (lỗi đã `sanitizeError`).

**Xong khi:** trên Docker (compose) bật cờ cho một site, làm hỏng một thứ site-admin sửa được
(ví dụ `siteDoctor`/`flows.mail` sai schema) → trong 20 phút có Alert và một thông báo; sửa →
sau hai lượt có thông báo hồi phục. Ghi nhật ký thật vào báo cáo. Trên Workers: chạy
`scheduled` trong test với `controller.cron = '*/5 * * * *'` và `'0 * * * *'`.
**Đột biến:**
- bỏ mệnh đề `WHERE … evaluated_at < now() - interval '15 minutes'` trong câu giành lượt →
  test chồng lượt đỏ;
- bỏ kiểm cờ hiệu lực → test "site tắt" đỏ;
- bỏ `siteScopeWhere` → test scope đỏ;
- bỏ `sanitizeError` ở mục ops → canary đỏ.

## Slice 9 — Active_Probe (Req 3; §4.3)

- [ ] `cms/modules/site-doctor/probes/active.ts` — `ProbeService.run`.
- [ ] `routes.ts` — `POST /probes/:capability`.
- [ ] `sources/platform.ts` — đọc `state.probes`: `verified` (≤ 24 h, `active_probe`) hoặc
      `PROVIDER_PROBE_FAILED`.
- [ ] Test `__tests__/probes.db.integration.test.ts`:
      - người + admin → 200, `state.probes` được ghi, audit `site_doctor.probe` có;
      - API key admin, phiên impersonation, JWT issuer ngoài → `403 HUMAN_REQUIRED`, provider
        không được gọi (spy);
      - không admin → 403; `:capability = 'queue'` → `404 PROBE_UNKNOWN`;
      - Echo → `409 PROBE_NOT_CONFIGURED`, không gọi gì;
      - lần thứ 4 trong giờ → 429 kèm `Retry-After`; limiter `unavailable` → 503;
      - `email`: body `{ "to": "x@evil.test" }` → thư vẫn tới `auth.email`;
      - provider ném lỗi chứa canary → response và `state.probes` không chứa canary, `reason`
        là enum;
      - `llm`: hết generation quota → `reason: 'quota'`, không gọi model;
      - hai probe khác capability song song → `state.probes` có cả hai;
      - sau probe thành công, `report()` cho `verified`, `verifiedBy: 'active_probe'`; 25 giờ
        sau → về `configured`.

**Xong khi:** mọi test trên xanh.
**Đột biến:**
- bỏ `isLocalHumanDecider` → test API key đỏ;
- bỏ `consumeRateLimit` → test 429 đỏ;
- coi limiter `unavailable` là cho qua → test 503 đỏ;
- đọc `to` từ body → test người nhận đỏ;
- lưu `err.message` → canary đỏ.

## Slice 10 — Docs, runbook, vòng đời đầu-cuối (Req 12; hợp đồng §1, §4)

- [ ] `docs/en/features/site-doctor.md` + `docs/vi/features/site-doctor.md`: bảng Evidence, bảng
      mã, "Agent runbook" (7 dòng với tool cụ thể), "Upgrade".
- [ ] `docs/{en,vi}/api/hono-api-spec.md`, `apps/cms/openapi.yaml`, `docs/{en,vi}/ai-skills.md`,
      `docs/{en,vi}/data-model.md`, `CHANGELOG.md`.
- [ ] Mỗi cặp: `pnpm docs:i18n:parity <rel>` → `pnpm docs:i18n:verify <rel>` →
      `node scripts/docs-i18n/stamp-pair.mjs <rel> en --verified` → `pnpm docs:i18n:detect` →
      `git checkout -- docs/.i18n/last-report.json docs/i18n-sync-log.md`.
- [ ] `.kiro/specs/admin-setup-wizard/setup-impact.md` — dòng 640 (và các dòng cần).
- [ ] `.kiro/steering/out-of-scope-backlog.md` — B390 (cảnh báo bằng email), B391
      (Sweep cho cờ bật qua mặc định tổ chức), B392 (cảnh báo receipts chủ động), và mọi phát
      hiện ngoài phạm vi trong lúc làm.
- [ ] Test đầu-cuối `__tests__/lifecycle.db.integration.test.ts` (7 năng lực): `listFeatures`
      thấy `site-doctor` → `preflightFeature` → `proposeFeatureChange` (park) → người duyệt →
      `verifyFeature` → `diagnoseSite` → Sweep mở Alert → `rollbackFeatureChange` → Sweep bỏ qua,
      dữ liệu còn.

**Xong khi:** DoD §1–§7 rà hết và ghi kết quả; `pnpm typecheck`, `pnpm test` xanh.

## ── Đường cắt ── (bỏ từ dưới lên nếu thiếu thời gian)

Trên đường cắt là bản giao tối thiểu: report trung thực, SLO server, skill, cảnh báo, probe,
docs. Dưới đường cắt:

## Slice 11 — Studio: trang Site doctor (Req 11; §13)

- [ ] `apps/studio/src/modules/settings/site-doctor-{page,api,i18n}.tsx/ts`.
- [ ] `apps/studio/src/router.tsx` — hai khối route + một dòng `lazy` (gửi E05).
- [ ] `apps/studio/NATIVE_HOST_CONTRACT.md` — ba endpoint.
- [ ] Test: nhãn Evidence bằng chữ cho cả năm mức; trạng thái rỗng của Finding, SLO, Alert;
      nút probe hiện phí/tác dụng phụ và cần xác nhận; không admin thấy trang từ chối chứ không
      thấy dữ liệu; hai cây settings đều tới được trang
      (`admin-path-guard.wiring.test.ts`).

**Không cắt** (điều phối, 2026-12-25): slice này thuộc bản giao tối thiểu dù đứng dưới dòng
"Đường cắt" trong file.

## Slice 12 — Mục `providers` chi tiết ở ops (thời gian probe, model)

Phần tối thiểu đã ở slice 8. Slice này thêm `durationMs` và `detail`. **Nếu cắt:** B394.

## Thứ tự cắt đề nghị

12 → 9 (Active_Probe; khi cắt, `llm` và `email` dừng ở `configured` mãi mãi, vẫn trung
thực) → 7+8 cùng nhau (cảnh báo; khi cắt, giữ slice 6 hay không là tuỳ, nhưng **không** giao 6
mà thiếu 8 vì bảng sẽ không ai ghi). Không cắt 0–5: đó là lời hứa của epic.

## Bảng truy vết Req → slice

| Req | Slice |
|---|---|
| 1 (engine, nguồn, `complete`) | 1, 2 |
| 2 (Evidence, Read_Probe) | 2, 3 |
| 3 (Active_Probe) | 9 |
| 4 (ai thấy gì) | 2, 3, 7, 8 |
| 5 (SLO) | 0, 4 |
| 6 (Next_Step) | 0, 2 |
| 7 (`diagnoseSite`) | 5 |
| 8 (cảnh báo) | 6, 7, 8 |
| 9 (catalog) | 6, 10 |
| 10 (dữ liệu, nâng cấp) | 6, 8 |
| 11 (Studio) | 4, 11 |
| 12 (docs) | 10 |
| 13 (nguồn thứ hai, nguồn operator, hộp thư admin) | 2, 7, 8 |

## Kết quả kiểm bằng đột biến

Implementer điền: `slice · đột biến · test · đỏ/xanh · ghi chú`.

| Slice | Đột biến | Test | Kết quả |
|---|---|---|---|
| 1 | `accessMode` thành `read write` trong `runReadOnly` | `run-checks.db.integration` | đỏ (1/3) |
| 2 | bỏ `requireSiteAdmin` khỏi router | `site-doctor/routes.db.integration` | đỏ (1/4) |
| 2 | `complete = true` cố định | `site-doctor/report.db.integration` | đỏ (6/14) |
| 2 | bỏ lọc `dataKeys` | `site-doctor/report.db.integration` | đỏ (1/14) |
| 2 | bỏ lọc `audience` | `site-doctor/report.db.integration` | đỏ (1/14) |
| 2 | bỏ `eq(siteId)` ở truy vấn settings | `site-doctor/isolation.db.integration` | đỏ (1/1) |
| 3 | `configured` coi là `verified` | `capabilities.test` | đỏ (2/8) |
| 3 | đưa chuỗi lỗi vào `data` | `canary.db.integration` | đỏ (2/2) |
| 3 | bỏ cache 60 s | `capabilities.test` | đỏ (1/8) |
| 3 | probe queue bằng `enqueue` | `capabilities.test` | đỏ (3/8) |
| 4 | bỏ `eq(contentDrifts.siteId)` | `intent-slo.db.integration` | đỏ (1/3) |
| 4 | bỏ `eq(contentIntents.siteId)` | `intent-slo.db.integration` | đỏ (1/3) |
| 4 | Studio: lỗi SLO trả `health: 100` | `semantic-drift.test.tsx` | đỏ (2/17) |
| 5 | bỏ phép kiểm admin trong handler | `agent-tools.db.integration` | đỏ (2/6) |
| 5 | trả tên intent trong kết quả skill | `agent-tools.db.integration` | đỏ (1/6) |
