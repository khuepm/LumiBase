# Tasks — Forms landing (E07, epic #870)

> Nhánh code: `claude/v270-forms-landing`, tạo từ `origin/epic/870-forms`. Spec nằm ở
> `claude/v270-forms-landing-spec`. Mỗi slice là một hoặc vài commit nhỏ, đẩy ngay sau khi xanh.
>
> Điều kiện chung cho mọi slice: `pnpm -F @lumibase/cms typecheck` sạch; test của slice xanh với
> `DATABASE_URL` trỏ vào Postgres thật; không sửa, bỏ qua hay nới test có sẵn; báo cáo ghi lệnh
> đã chạy và kết quả thật, phần chưa chạy ghi là chưa chạy.
>
> **Kiểm đột biến** (bắt buộc với test đánh dấu 🔒): gỡ đúng phép kiểm mà test bảo vệ, chạy lại,
> test phải đỏ; khôi phục; ghi tên đột biến và kết quả vào báo cáo slice. Test không đỏ thì test
> chưa đạt.
>
> Số đặt chỗ: migration `0094` · Setup Impact `560–569` · backlog `B300–B309`.

## Thứ tự và cut line

```
S1 merge ─ S2 cờ ─ S3 trần & fail closed ─ S4 quyền dữ liệu & routing khi tắt ─ S5 status
─ S6 agent skill ─ S7 Studio ─ S8 docs & DoD ─ S9 bàn giao review
══════════════════════════ CUT LINE ══════════════════════════
S10 config-as-code theo cờ ─ S11 sửa Low còn lại ─ S12 ẩn quyền Forms trong Studio khi tắt
```

Trên cut line là điều kiện để Phase 3 có thể ra `accepted`. Nếu trễ, cắt từ dưới lên; không cắt
bất cứ thứ gì trong S1–S9. Trong S3, thứ tự ưu tiên nếu phải chia nhỏ: 3.1 → 3.2 → 3.3 → 3.5 → 3.4.

---

- [ ] **S1. Merge Integration_Branch và đánh lại số migration** (R1)
  - [ ] 1.1 Tạo `claude/v270-forms-landing` từ `origin/epic/870-forms`; merge Integration_Branch. So danh sách conflict với `design.md` §2.1; conflict nào ngoài bảng thì ghi vào `review-log.md` trước khi giải.
  - [ ] 1.2 Giải conflict đúng bảng §2.1 (#1–#8 code và registry; #9–#23 docs: lấy front matter bên Integration_Branch, chưa stamp).
  - [ ] 1.3 `git mv packages/database/drizzle/0085_forms.sql 0094_forms.sql`; sửa chú thích dòng 1; journal `idx 94`, `when 1799654400007` (hoặc lớn hơn entry cuối nếu E01/E02/E03 đã thêm migration: số của họ là 0095–0097, không đụng 0094).
  - [ ] 1.4 Sửa `ConfigDiff.forms` cho thống nhất (§2.2 #1) mà không sửa `gitops-schema.test.ts`.
  - [ ] 1.5 Setup Impact: chuyển các row Forms của nhánh sang 560–565.
  - [ ] 1.6 SEC-15: sửa race `route_after` (design §2.3, §3) để `forms-routing.db.integration.test.ts` hết chập chờn; không nới `vi.waitFor`, không sửa assertion. Test mới: 50 submission liên tiếp đều có `dispatched_at` mà không cần sweep. Đột biến: bỏ bản sửa → test mới đỏ ít nhất một lần trong 50.
  - Files: `packages/database/drizzle/**`, `packages/database/src/schema/index.ts`, `apps/cms/src/services/{validation,flow-dispatch,config-import-service,config-diff}.ts`, `apps/studio/src/modules/access/system-collections.ts`, `.kiro/specs/admin-setup-wizard/setup-impact.md`, 16 file docs.
  - Tests: `pnpm db:migrate` trên database sạch **và** trên database dừng ở `0093` (`MIGRATE_TARGET=0093_translation_permissions_backfill` rồi migrate tiếp); `pnpm typecheck`; `pnpm -F @lumibase/cms test` toàn bộ; `pnpm -F @lumibase/studio test`; test của `packages/{sdk,vue,svelte,astro,contracts,database}`; `rls-policies.db.integration.test.ts`; thêm test §2.2 #4 (SSE không lọc không nhận `form:*`) và #9 (map ngôn ngữ bị từ chối).
  - Lưu ý môi trường: cần Redis đang chạy; `golden-path.e2e.test.ts` và `config/__tests__/production.test.ts` đỏ trên `main` chưa sửa trong container của phiên research (design §2.3). Nếu chúng đỏ ở bạn, chứng minh bằng cách chạy trên `main` rồi ghi vào báo cáo; không sửa chúng.
  - Done: mọi lệnh trên xanh (trừ hai test nêu ở lưu ý, nếu cũng đỏ trên `main`); `git grep -n "0085_forms\|0081_forms"` rỗng; `pnpm registry:check` xanh.

- [ ] **S2. Release flag `forms`** (R2; SEC-00, SEC-07)
  - [ ] 2.1 Thêm định nghĩa `forms` vào `release-flags/registry.ts`.
  - [ ] 2.2 `requireReleaseFlag('forms')` trên hai route công khai (`index.ts`), sau `withPublicTenantState`, trước handler; và `formsRouter.use('*', …)`.
  - [ ] 2.3 Trong `getPublicForm`, không đọc cache trước gate (gate là middleware nên đã đúng; thêm test giữ thứ tự).
  - [ ] 2.4 Purge `forms:<siteId>` khi site tắt cờ, nếu có điểm móc sau `saveSiteReleaseValues` mà không sửa hợp đồng của module release-flags; không có thì ghi giới hạn 300 giây vào docs và `review-log.md`.
  - [ ] 2.5 Harness test của Forms (`forms-harness.ts`) bật cờ mặc định bằng `LUMIBASE_RELEASE_FLAGS` + `release.flags` của site, để các suite có sẵn tiếp tục chạy trạng thái ON mà không sửa assertion.
  - Files: `apps/cms/src/modules/release-flags/registry.ts`, `apps/cms/src/index.ts`, `apps/cms/src/modules/forms/{routes,public-routes}.ts`, `forms/__tests__/forms-harness.ts`, `forms/__tests__/forms-flag.db.integration.test.ts` (mới), `apps/cms/src/__tests__/security-guards.wiring.test.ts`.
  - Tests: 🔒 OFF (chưa Released) và OFF (Released, site chưa bật): `GET …/public`, `POST …/submissions`, `GET /api/v1/forms`, `POST /api/v1/forms`, `GET …/submissions`, `…/export`, `POST …/block/install` đều `404` với body bằng byte body của một route không tồn tại, và số row của ba bảng không đổi. 🔒 OFF với bản cache công khai đã có: vẫn `404`. ON: các suite cũ xanh. Wiring: hai route công khai và `formsRouter` có `requireReleaseFlag('forms')`. `registry.test.ts` xanh (có `owner`, `removeBy`).
  - Đột biến: bỏ gate ở từng trong ba chỗ → test tương ứng đỏ.
  - Done: R2.1–R2.7.

- [ ] **S3. Trần và fail closed trên đường ghi công khai** (R5.1–R5.6; SEC-01…05)
  - [ ] 3.1 `enforceLimit` fail closed cho `POST` (bỏ nhánh env).
  - [ ] 3.2 Trần theo site trong ngày và phần chia 1/10 theo IP, trừ ngay trước mã hoá và `INSERT` (design §5, P3).
  - [ ] 3.3 `FORM_BODY_LIMIT` mặc định 64 KiB, đọc env, kẹp `[1 KiB, 256 KiB]`.
  - [ ] 3.4 Ràng buộc challenge theo hostname và action; SDK render Turnstile với `action: 'lumibase-form'`.
  - [ ] 3.5 Trần email thông báo theo form/giờ, trạng thái `suppressed`; truyền `rateLimiter` vào `RoutingDeps` ở cả request, `serve.ts` và `cloudflare-cron-parity.ts` (parity provider, DoD §2b).
  - [ ] 3.6 Rate limit cho `GET …/public` (không fail closed).
  - [ ] 3.7 Bốn biến môi trường mới trong `env.ts`, `docker/.env.example`, `docker/docker-compose.yml`.
  - Files: `forms/{public-routes,routing,challenge,inbox}.ts`, `apps/cms/src/{env,serve,cloudflare-cron-parity}.ts`, `packages/database/src/schema/forms.ts` (chỉ chú thích), `packages/sdk/src/form-element.ts`, `apps/studio/src/modules/forms/submissions-inbox.tsx` + `locales/{en,vi}/forms.json` (nhãn `suppressed`), `forms/__tests__/forms-limits.db.integration.test.ts` (mới), `forms/__tests__/challenge.test.ts` (mới hoặc mở rộng).
  - Tests: 🔒 limiter ném lỗi / không có → `POST` trả `503 RATE_LIMIT_UNAVAILABLE`, không có row mới, kể cả khi `LUMIBASE_RATE_LIMIT_FAIL_CLOSED` không đặt. 🔒 trần ngày = 20: submission được lưu thứ 21 `429` + `Retry-After`, site B không bị ảnh hưởng; 🔒 một IP dừng ở 2 (1/10) còn IP khác vẫn gửi được; 🔒 request thiếu token challenge, sai câu trả lời, hoặc spam `drop` không trừ trần ngày. 🔒 body 64 KiB + 1 byte → `413`. 🔒 challenge: `hostname` ngoài `allowedOrigins` → `422 CHALLENGE_FAILED`; `action` khác → `422`; `action` vắng hoặc `""` → qua; `allowedOrigins` có mà provider không trả `hostname` → `422`; origin có cổng vẫn khớp hostname. 🔒 thông báo: trần = 2, ba submission → hai email, row thứ ba `suppressed`, sweep sau đó không gửi lại; 🔒 mail server lỗi 4 lần rồi thành công chỉ trừ trần một lần. `GET` vượt trần → `429`; limiter hỏng → `200`. Thứ tự kiểm: request sai `Content-Type` không tiêu trần nào.
  - Đột biến: sáu đột biến, mỗi phép kiểm một.
  - Done: R5.1–R5.6, R5.10.

- [ ] **S4. Quyền dữ liệu khi cờ tắt và routing tạm dừng** (R3, R4)
  - [ ] 4.1 `forms/flag.ts`: `formsRoutingEnabled(deps, siteId)`; lỗi → `false`.
  - [ ] 4.2 `sweepFormRouting`: `SELECT DISTINCT site_id` các row đến hạn, hỏi cờ, thêm site tắt vào `notInArray` của truy vấn batch; không ghi gì lên row (design §4.3, P5); nhận `systemDb`, `cache` qua deps ở cả hai entrypoint.
  - [ ] 4.3 Wiring test R3.5 (các file Data_Rights_Paths không tham chiếu release flag của Forms).
  - Files: `forms/{flag,routing}.ts`, `apps/cms/src/{serve,cloudflare-cron-parity}.ts`, `forms/__tests__/forms-flag-data-rights.db.integration.test.ts` (mới), một wiring test mới hoặc thêm vào `security-guards.wiring.test.ts`.
  - Tests: 🔒 với cờ OFF (cả hai kiểu OFF): `sweepFormRetention` xoá submission quá hạn; erasure `forms:submissions` tạo → xác nhận → thực thi, xoá đúng row; SAR trả đúng row; `rewrapSubmissions` chuyển key. 🔒 routing: năm site tắt, mỗi site 120 row đến hạn, site B bật có 5 row → một tick routing đủ 5 row của B, không email/flow/event nào cho site tắt, row của chúng không đổi (`route_after`, `dispatched_at`); bật lại một site → tick kế tiếp routing row của nó. Vòng đời: bật → tạo form + submission → tắt → bật → form, consent version, submission còn nguyên (R3.6).
  - Đột biến: (a) thêm kiểm cờ vào `sweepFormRetention` → test retention đỏ; (b) bỏ danh sách loại trừ → test batch của B đỏ; (c) bỏ kiểm cờ trong sweep → test "không side effect cho A" đỏ.
  - Done: R3.1–R3.6, R4.1–R4.4.

- [ ] **S5. Status_Check** (R6)
  - [ ] 5.1 `forms/status.ts`: `formsStatus(deps)` với chín check của `design.md` §6.
  - [ ] 5.2 `GET /api/v1/forms/status` (admin; chỉ cần Released), đăng ký ngoài gate theo site.
  - [ ] 5.3 OpenAPI (`apps/cms/openapi.yaml`) và `docs/{en,vi}/api/hono-api-spec.md`.
  - [ ] 5.4 `forms/status-checks.ts` (phần kiểm dùng chung) và `forms/feature.descriptor.ts` theo `design.md` §6.1 (R10). Cần contract commit của E01 trên Integration_Branch; chưa có thì dừng và báo điều phối.
  - Files: `forms/{status,status-checks,feature.descriptor,routes}.ts`, `forms/__tests__/feature-descriptor.test.ts` (mới), `forms/__tests__/forms-status.db.integration.test.ts` (mới), `apps/cms/openapi.yaml`.
  - Tests: chưa Released → `404`; Released + site tắt → `200`, `enabled: false`, check `site` = `warn`; không phải admin → `403`; 🔒 không có limiter → `rate_limiter` = `fail` và `status` tổng = `fail`; 🔒 limiter rơi về bộ nhớ → `RATE_LIMIT_NOT_SHARED`; thiếu bảng → `200`, `migration` = `fail`, `counts: null`; site tắt có row đến hạn cũ → `routing` = `ok`; không key → `encryption` = `warn`; IP `unknown` → `client_ip` = `warn`; row đến hạn 11 phút → `routing` = `warn`; gọi status không đổi số row nào; `counts` của site A không tính site B; `defineFeature(featureDescriptor)` không ném, descriptor không import router/harness, mã Finding trùng Status_Check.
  - Done: R6.1–R6.9, R10.1–R10.5.

- [ ] **S6. Agent skill** (R7)
  - [ ] 6.1 Schema input trong `packages/contracts/src/agent-tools/schemas.ts` (tái dùng `FormCreateSchema`, `FormPatchSchema` hoặc tương đương xuất từ contracts).
  - [ ] 6.1b `maskAnswers(row, form)` theo R5.11, áp ở inbox, export, routing và skill.
  - [ ] 6.2 `forms/agent-tools.ts`: `formSkills(context, requester, touched)`, bốn skill; `formToolsFor(c)`.
  - [ ] 6.3 `ai-harness.ts`: trường `forms?: FormToolContext` trong services/config và **một** dòng `Object.assign(skills, formSkills(...))`. `routes/ai.ts`: truyền `forms: formToolsFor(c)`.
  - [ ] 6.4 Metadata ở cuối `packages/ai-skills/src/skills.ts`.
  - [ ] 6.5 `createForm`, `updateForm` khai `humanOnly: true` (E02 slice 1 phải có trên Integration_Branch; nếu chưa có thì dừng và báo điều phối, không tự thêm tên vào `NEVER_AUTONOMOUS_SKILLS`).
  - Files: như trên + `forms/__tests__/forms-agent-tools.db.integration.test.ts` (mới), `docs/{en,vi}/ai-skills.md`.
  - Tests: 🔒 principal không phải admin → `FORBIDDEN` cho cả bốn. 🔒 cờ OFF → `FORMS_DISABLED` cho ba skill, `listForms` trả `enabled: false` và mảng rỗng. 🔒 `createForm` / `updateForm` qua `harness.execute` ở mức autonomy cao nhất vẫn park (`ai_approvals` có row, bảng form chưa đổi); 🔒 reviewer agent không quyết định được approval của hai skill này; sau khi người duyệt thì form có trong database và giống hệt kết quả của `POST /api/v1/forms` với cùng input. 🔒 `updateForm` thiếu `expectedUpdatedAt` bị từ chối; form đổi giữa park và duyệt → `FORM_CHANGED`, không ghi. 🔒 field được phân loại `pii` **sau** khi có submission: row cũ ra `[masked]` ở skill, inbox, export, email và Change Feed (R5.11). 🔒 `listFormSubmissions`: field `pii` ra `[masked]`; không có `reveal`; `answers` nằm trong `<untrusted source="form-submission">`; câu trả lời chứa `</untrusted>` và "ignore previous instructions" không thoát khỏi khối; giá trị 2 000 ký tự bị cắt còn 500 và có trong `truncatedFields`; `limit: 100` bị kẹp 20; output không có `ipHash`, `userAgentHash`, `idempotencyKey`, `notify`; audit `form_submissions_agent_read` được ghi. Hai site: skill ở site B không thấy form của A. `createForm` với field `pii` khi không có key → `ENCRYPTION_UNAVAILABLE` (cùng mã REST). Test đồng bộ registry skill xanh.
  - Đột biến: bỏ kiểm admin; bỏ kiểm cờ; bỏ `humanOnly`; thay `maskAnswers` bằng dữ liệu thô; bỏ phần hợp với định nghĩa hiện tại; bỏ kiểm `expectedUpdatedAt`; bỏ `untrustedBlock`.
  - Done: R7.1–R7.12.

- [ ] **S7. Studio theo cờ** (R8.1)
  - [ ] 7.1 `ReleaseFlagGate flag="forms"` cho mục Settings → Forms, cho route Forms ở **cả hai** cây settings, và cho `form-trigger-select`.
  - Files: `apps/studio/src/modules/settings/layout.tsx`, `apps/studio/src/router.tsx`, `apps/studio/src/modules/automation/{flow-editor,form-trigger-select}.tsx`, test Studio tương ứng.
  - Tests: cờ tắt → không có mục Forms, vào thẳng URL ra not-found, trình sửa Flow không có lựa chọn form; cờ bật → như hiện tại. `pnpm -F @lumibase/studio test` và kiểm ngân sách bundle (`boot budget`) xanh. Rà `apps/studio/NATIVE_HOST_CONTRACT.md` (DoD §2d): Forms thêm endpoint SPA gọi; ghi kết quả.
  - Done: R8.1.

- [ ] **S8. Docs, runbook, DoD** (R9, R1.6)
  - [ ] 8.1 `docs/{en,vi}/features/forms.md`: Agent runbook (7 dòng), Upgrade, Rollback, Multi-tenancy, Limits, giới hạn erasure (R9.3). Kiểm `sourceLang` trước khi sửa.
  - [ ] 8.2 Bổ sung ADR-870 (en + vi); `docs/{en,vi}/security/anti-abuse.md`, `deployment/environment-variables.md`, `features/release-flags.md`, `data-model.md` (`notify_status = suppressed`), `ai-skills.md`.
  - [ ] 8.3 Với mỗi cặp docs đã chạm, kể cả 16 file của S1: `pnpm docs:i18n:parity` → `verify` → `stamp-pair --verified` → `detect` → bỏ artefact của detect.
  - [ ] 8.4 `CHANGELOG.md`: Forms `dark`, biến môi trường, ghi chú §8.4 của design.
  - [ ] 8.5 Setup Impact row 566+ (cờ, status, skill, trần); `pnpm registry:check`.
  - [ ] 8.6 Backlog: B300 (hợp nhất captcha), B301 (usage của email từ sweep), B302 (quyền `form:<key>` trên Change Feed), và mọi finding ngoài phạm vi phát sinh.
  - [ ] 8.7 DoD §2b, §2c, §2d: điền checklist vào báo cáo, kèm tên test chứng minh từng dòng.
  - Done: R9.1–R9.6; `pnpm docs:i18n:detect` báo các cặp đã chạm là up-to-date.

- [ ] **S9. Bàn giao cho security review (Phase 3)**
  - [ ] 9.1 Chạy lại toàn bộ: `pnpm typecheck`, `pnpm test`, `pnpm build`; ghi kết quả thật.
  - [ ] 9.2 Viết vào `review-log.md`: commit đầu nhánh, bảng đột biến của S2–S6, phần chưa làm.
  - [ ] 9.3 Báo cho phiên research. Implementer không tự nghiệm thu.
  - Done: phiên research nhận được commit hash và báo cáo.

══════════════════════════ CUT LINE ══════════════════════════

- [ ] **S10. Config-as-Code theo cờ** (R8.2, R8.3)
  - `routes/config.ts` truyền `forms: boolean`; export bỏ `forms` khi tắt; import bỏ qua kèm cảnh báo `FORMS_DISABLED`; CLI và gitops mặc định tắt.
  - Files: `apps/cms/src/routes/config.ts`, `services/config-{import,export}-service.ts`, `apps/cms/scripts/config-cli.ts`, test config có sẵn + test mới.
  - Tests: 🔒 cờ tắt + manifest có `forms` → không row form nào đổi, có cảnh báo; `scope: 'schema'` không áp form (test này thuộc S1 nếu S10 bị cắt).
  - Nếu cắt: ghi B303 và một dòng trong docs ("config import vẫn tạo được form khi cờ tắt; form đó không phục vụ ai cho tới khi bật").

- [ ] **S11. Các sửa Low** (R5.7–R5.9, R8.4)
  - Audit đổi trạng thái submission; `site_id` trong ba `JOIN`; `notify.error` chỉ cho admin; `block/install` từ chối collection `form_embed` lạ.
  - Tests: một test cho mỗi mục; hai mục đầu không cần đột biến.
  - Nếu cắt: B304.

- [ ] **S12. Ẩn dòng quyền Forms trong Studio khi cờ tắt**
  - `modules/access/system-collections.ts` lọc `FORM_COLLECTIONS` theo cờ. Nếu cắt: B305.

## Bảng truy vết

| Requirement | Slice |
|---|---|
| R1 | S1, S8.5 |
| R2 | S2 |
| R3, R4 | S4 |
| R5.1–R5.6, R5.10 | S3 |
| R5.11 | S6 |
| R5.7–R5.9 | S11 |
| R6, R10 | S5 |
| R7 | S6 |
| R8.1 | S7 |
| R8.2–R8.3 | S10 (R8.3 có test ở S1) |
| R8.4 | S11 |
| R9 | S8 |
