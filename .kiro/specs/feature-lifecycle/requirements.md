# Requirements — Feature Lifecycle (v2.7.0 · E01)

Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E01, §3.4, §4;
`agent-operability-contract.md`; `decisions.md` (D4). Cây nguồn khảo sát: `main` tại `0185dc0b`
(v2.6.0, migration cuối `0093`).

Mục tiêu của owner: agent tự biết **khám phá, kiểm điều kiện, đề xuất bật/đổi, kiểm lại và
rollback** từng tính năng mà không cần người giải thích lại — trong khi mọi thay đổi vẫn do
**người** duyệt, và agent không bao giờ tự nới cổng của chính nó.

Không có code sản phẩm trong spec này. Điều chưa kiểm trong code được ghi **[Giả định]**.

## Glossary

- **Feature**: một năng lực của CMS có vòng đời vận hành riêng (bật/tắt, cấu hình, kiểm tra).
  Không phải "feature" của feature gate nền tảng (`apps/cms/src/platform/features.ts`) — xem
  design §1.3.
- **Feature_Descriptor**: khai báo tĩnh của một Feature (kiểu `FeatureDescriptor`).
- **Feature_Catalog**: tập mọi Feature_Descriptor của bản build, cộng trạng thái theo site.
- **Switch**: một Release_Flag mà Feature sở hữu (`.kiro/specs/release-flags/requirements.md`).
- **Config_Field**: một field cấp một của một object trong `lumibase_settings` mà Feature khai báo,
  có Zod schema.
- **Gate_Switch**: Switch hoặc Config_Field mà nới ra thì nới chính cổng duyệt của agent
  (D4). Đánh dấu `humanOnly` / `agentProposable: false`.
- **Change**: một lần ghi nguyên tử vào một hay nhiều Switch/Config_Field của **một** Feature.
- **Feature_Change**: dòng lịch sử bất biến của một Change (`lumibase_feature_changes`).
- **Finding**: kết quả máy đọc được của một phép kiểm, có `code` ổn định.
- **Unset**: xoá hẳn một Config_Field khỏi settings object. Khác với đặt `null`: `null` là một
  giá trị thật khi schema cho phép (review C1).
- **Giá trị lưu / giá trị đọc**: cái nằm trong `lumibase_settings` so với cái reader của tính
  năng diễn giải ra. Lịch sử, Fingerprint và rollback dùng giá trị lưu; `enabled` và phép kiểm
  nới Gate_Switch dùng giá trị đọc (review C10).
- **Fingerprint**: băm trạng thái hiện tại của các đích mà một Change chạm tới; gắn đề xuất với
  trạng thái lúc preflight.
- **Human_Principal**: `approvalDeciderFromAuth(auth).kind === 'human'`
  (`apps/cms/src/services/governed-capabilities.ts:231-243`): nhân viên đã đăng nhập; không
  phải API key, OAuth token của connector, phiên end-user hay principal ẩn danh. E01 không tự
  định nghĩa lại (review C8). Principal Cloudflare Access không có `userId` nội bộ không phải
  Human_Principal.
- **Governed_Path**: mọi lời gọi đi qua `AISecureHarness` (Copilot, `/api/v1/mcp`, agent run,
  MCP stdio ở chế độ governed).

## Requirement 1 — Feature_Descriptor và đăng ký

1. THE CMS SHALL định nghĩa kiểu `FeatureDescriptor` ở `@lumibase/contracts/feature-catalog`,
   thuần dữ liệu + Zod, không phụ thuộc `apps/cms`.
2. Mỗi Feature SHALL được khai trong **một file riêng** tên `feature.descriptor.ts` nằm trong
   thư mục của module sở hữu nó; thêm một Feature SHALL không đòi sửa file nào khác ngoài file
   registry của catalog.
3. File registry (`apps/cms/src/modules/feature-catalog/registry.ts`) SHALL là nơi duy nhất
   import các descriptor. Một test quét cây nguồn SHALL fail khi tồn tại file
   `feature.descriptor.ts` chưa được registry import.
4. Descriptor sai dạng SHALL làm lỗi ngay khi import (như `defineReleaseFlags`,
   `registry.ts:168-204`): key sai mẫu hoặc trùng; `flag`/`subFlags` không có trong
   `RELEASE_FLAGS`; hai descriptor cùng nhận một flag; hai Config_Field cùng
   `(settingsKey, field)`; Config_Field trùng vị trí `siteSetting` của một flag; `settingsKey`
   là key dành riêng (`environment*`) hoặc `release.flags`; `dependsOn` trỏ tới Feature không
   tồn tại hoặc tạo vòng; `id` check trùng trong một Feature.
5. Mọi Release_Flag trong `RELEASE_FLAGS` SHALL thuộc đúng một descriptor; test đồng bộ SHALL
   fail khi có flag mồ côi (catalog không thành nguồn sự thật thứ hai).
6. Descriptor SHALL không chứa secret và SHALL không khai Config_Field cho giá trị bí mật.
7. Catalog ban đầu SHALL gồm: 8 flag hiện có (gom thành 7 Feature), Feature `feature-lifecycle`,
   và descriptor do E02/E03/E06/E07 giao (`approvals`, `agent-runs`, `flows`, `forms`).
   **Đạt một phần ở v2.7.0:** `approvals` có trong catalog với hai check, nhưng hạn duyệt
   (`agentApprovals.ttlHours`) chưa là Config_Field, vì đường ghi riêng của nó chưa ghi lịch sử
   catalog (Req 4.1). Phần còn lại thuộc **B441** (v2.8.0).

## Requirement 2 — Đọc catalog (Discover)

1. `GET /api/v1/system/feature-catalog` SHALL trả mọi Feature kèm trạng thái theo site hiện
   tại: `enabled`, từng Switch (`ReleaseFlagState` + `siteToggle`, `humanOnly`), giá trị hiện
   tại của từng Config_Field, `agentProposable`, phụ thuộc. Chỉ site admin; người khác `403
   FORBIDDEN`.
2. `GET /api/v1/system/feature-catalog/features/:key` SHALL trả một Feature kèm JSON Schema của
   từng Config_Field và danh sách check; key không tồn tại → `404 FEATURE_NOT_FOUND`.
3. Trạng thái Switch SHALL lấy từ resolver của release flags (`evaluateReleaseFlags`), không
   tính lại theo cách riêng.
4. Route catalog SHALL nằm trong `CONTROL_PLANE_PATHS` và có assertion trong
   `security-guards.wiring.test.ts`.
5. Skill `listFeatures` và `getFeature` SHALL trả cùng dữ liệu, qua cùng service, chỉ cho
   requester là site admin (`FORBIDDEN` nếu không).
6. Catalog SHALL không đọc feature gate nền tảng (`featureEnabledFor`, `listFeaturesFor`,
   `/system/features`); `feature-gate.architecture.test.ts` SHALL vẫn xanh mà không thêm
   allow-list.
7. Văn bản trong descriptor (title, description, message của check) là dữ liệu do code cung
   cấp; giá trị Config_Field do site cung cấp SHALL được trả như dữ liệu, kèm ghi chú
   "untrusted" trong output của skill.

## Requirement 3 — Preflight và Verify

1. `preflightFeature(key, change?)` SHALL chạy các check pha `preflight` và trả
   `{ ok, findings[], fingerprint, effective }`; `ok` là `false` khi có Finding `blocker`.
2. `verifyFeature(key)` SHALL chạy các check pha `verify` và trả `{ ok, findings[], checkedAt }`.
3. Cả hai SHALL **chỉ đọc**: không ghi DB, không gọi mạng ra ngoài, không đổi cache ngoài cache
   đọc sẵn có. Check tuỳ biến SHALL chạy trong transaction `READ ONLY`.
4. Engine SHALL tự sinh các Finding sau từ descriptor, không cần epic viết tay. "Bật lên" =
   Change làm Feature hoặc một công tắc phụ chuyển sang bật. Một Change chỉ tắt, xoá lựa chọn
   hoặc sửa cấu hình SHALL không bao giờ bị các dòng có đánh dấu † chặn (review C4):

   | code | severity | khi nào |
   |---|---|---|
   | `FLAG_NOT_RELEASED` | blocker | Change đặt `true` cho Switch mà Release_Gate đang tắt; `data.releasedBy`, `remediation.actor = 'operator'` |
   | `FLAG_NOT_SITE_TOGGLE` | blocker | Change chạm Switch không `siteToggle` |
   | `HUMAN_ONLY_SWITCH` | blocker (đường agent) | Change chạm Gate_Switch |
   | `DEPENDENCY_DISABLED` † | blocker khi bật lên; warning khi đang bật sẵn | Feature trong `dependsOn` đang tắt ở site |
   | `DEPENDENT_ENABLED` | warning | tắt một Feature mà Feature khác đang bật phụ thuộc vào |
   | `MIGRATION_PENDING` † | blocker khi bật lên; warning khi đang bật sẵn | tag trong `requires.migrations` chưa áp |
   | `ENV_MISSING` † | blocker khi bật lên; warning khi đang bật sẵn | biến trong `requires.env` vắng (chỉ nêu **tên**) |
   | `PROVIDER_MISSING` † | blocker khi bật lên; warning khi đang bật sẵn | provider trong `requires.providers` chưa cấu hình |
   | `CONFIG_INVALID` | blocker cho field mà Change **đặt**; field khác đang sai: warning (preflight), blocker (verify) | giá trị không qua schema; `data.path` |
   | `UNKNOWN_TARGET` | blocker | Change nêu flag/field không thuộc Feature |
   | `NO_CHANGE` | blocker | Change không đổi giá trị lưu nào |
   | `CHECK_ERROR` | warning (preflight) / blocker (verify) | một check ném lỗi hoặc quá hạn; không lộ chi tiết lỗi |

   Ở `verify` (không có Change), các dòng † là blocker khi Feature đang bật.
5. Mỗi check SHALL có hạn 2 giây; cả lượt SHALL có hạn 10 giây; quá hạn → `CHECK_ERROR` cho
   check đó, các check còn lại vẫn chạy. Mỗi check tuỳ biến SHALL chạy trong transaction
   `READ ONLY` **riêng** có `statement_timeout`, để một check hỏng không làm hỏng check sau
   (review C6).
6. `code` của Finding là hợp đồng ổn định: đổi tên một code là breaking change, phải ghi
   CHANGELOG.
7. Một check của Feature SHALL không đọc dữ liệu của site khác; test hai site SHALL chứng minh.

## Requirement 4 — Lịch sử thay đổi

1. Mọi Change được áp SHALL ghi đúng một Feature_Change trong **cùng transaction** với việc
   ghi giá trị; ghi lịch sử thất bại SHALL làm cả Change thất bại (`HISTORY_UNAVAILABLE`).
2. Ngoại lệ: hai đường ghi có từ trước v2.7.0 — `PUT /api/v1/release-flags/site` và
   `POST`/`DELETE /api/v1/settings` — gặp lỗi "bảng chưa tồn tại" (code N trên schema N−1) SHALL
   vẫn ghi giá trị như trước và log cảnh báo. Mọi đường mới fail closed (review C14).
3. Feature_Change SHALL lưu cho từng đích: **giá trị lưu** trước và sau. Với flag, `null` = site chưa
   chọn. Với Config_Field, field vắng được ghi là **vắng** (không có `before`/`after`), không
   phải `null`, cùng `source`, actor, agent đề xuất, `approvalId`, `reason`,
   `schemaVersion` của descriptor, phiên bản CMS.
4. Bảng SHALL chỉ thêm (append-only): không route, skill hay service nào sửa hoặc xoá dòng.
5. `PUT /api/v1/release-flags/site` SHALL ghi Feature_Change (`source: 'rest_flags'`), mỗi
   Feature bị chạm một dòng, trong một transaction.
6. `POST /api/v1/settings` và `DELETE /api/v1/settings/:key` trên một settings key do catalog
   quản lý SHALL ghi Feature_Change (`source: 'settings_api'`) cho các đích thực sự đổi giá trị.
7. `GET /api/v1/system/feature-catalog/changes` và skill `listFeatureChanges` SHALL liệt kê theo
   `id` (uuidv7) giảm dần, lọc `feature`, phân trang cursor là `id` (`limit` ≤ 100; review C12), chỉ site admin.
8. Bảng SHALL có `site_id`, có trong `rls-policies.sql`, id `uuidv7`, và có test cô lập hai site.

## Requirement 5 — Áp Change (Enable / Disable / Modify)

1. Mọi đường ghi (REST, skill, `PUT /release-flags/site`) SHALL gọi chung
   `FeatureChangeService.apply`; skill không được có ít phép kiểm hơn REST.
2. `apply` SHALL: chạy check tuỳ biến và đọc đầu vào mức instance **trước** khi lấy khoá; rồi
   trong một transaction: khoá theo site, đọc giá trị lưu hiện tại (`FOR UPDATE`), kiểm
   Fingerprint (khi có), chạy check `core.*`, từ chối khi có `blocker`, ghi **merge theo field**
   (không thay cả object), ghi Feature_Change; rồi làm mới cache sau commit. Không query nào
   ngoài transaction đó được chạy trong lúc giữ khoá (review C7, C18).
   `PUT /release-flags/site` SHALL không chạy preflight: chỉ phép kiểm Gate_Switch; gửi lại
   cùng giá trị SHALL trả 200 và không ghi lịch sử (review C5).
3. Ghi một Config_Field SHALL không làm mất field anh em trong cùng settings object; ghi một
   Switch SHALL không làm mất Switch khác. Test SHALL chứng minh bằng hai Change đồng thời vào
   hai field của cùng object.
4. `POST /api/v1/system/feature-catalog/features/:key/changes` SHALL chỉ cho site admin; body
   `{ flags?, config?, unset?, reason, expectedFingerprint? }`.
5. Lỗi có mã:

   | code | HTTP | nghĩa |
   |---|---|---|
   | `FEATURE_NOT_FOUND` | 404 | key không có trong catalog |
   | `VALIDATION` | 400 | body sai dạng |
   | `PREFLIGHT_FAILED` | 409 | có Finding `blocker`; `meta.findings` |
   | `STALE_PROPOSAL` | 409 | Fingerprint không khớp trạng thái hiện tại |
   | `NO_CHANGE` | 409 | không đích nào đổi giá trị |
   | `HUMAN_REQUIRED` | 403 | nới một Gate_Switch mà người gọi không phải Human_Principal |
   | `FORBIDDEN` | 403 | không phải site admin |
   | `HISTORY_UNAVAILABLE` | 503 | không ghi được Feature_Change |

6. Sau khi `apply` trả về, request kế tiếp của cùng site SHALL thấy trạng thái mới (cache theo
   site được ghi đè sau commit).
7. Site SHALL không bật được Switch mà Release_Gate đang tắt bằng bất kỳ đường nào của E01
   (`FLAG_NOT_RELEASED`); giá trị vẫn có thể **xoá** (`null`) hoặc **tắt**.

## Requirement 6 — Skill ghi cho agent

1. `proposeFeatureChange` và `rollbackFeatureChange` SHALL luôn park vào `ai_approvals` /
   `agent_approvals`; không bao giờ chạy trực tiếp, ở mọi mức autonomy. Chúng thuộc
   `NEVER_AUTONOMOUS_SKILLS` và khai `humanOnly: true` (E02 slice 1).
2. Trước khi park, harness SHALL chạy `precheck` của skill; `precheck` thất bại → `denied` kèm
   mã, **không** tạo approval — ở cả `execute` lẫn nhánh legacy (review C16). `precheck` kiểm: flag `feature-lifecycle.agent-writes` đang bật
   cho site (`FEATURE_DISABLED`), requester là site admin (`FORBIDDEN`), Feature tồn tại,
   không chạm Gate_Switch (`HUMAN_ONLY_SWITCH`), preflight không có `blocker`
   (`PREFLIGHT_FAILED`), Fingerprint khớp (`STALE_PROPOSAL`).
3. Khi approval được duyệt, handler SHALL kiểm lại **tất cả** các điều trên tại thời điểm chạy,
   cộng: người quyết định là Human_Principal và là site admin (`HUMAN_APPROVAL_REQUIRED`);
   requester ban đầu **vẫn** là site admin (`FORBIDDEN`); handler đang chạy trong một approval
   (`APPROVAL_REQUIRED` khi gọi trực tiếp).
4. Reviewer agent và API key SHALL không duyệt được hai skill này (kiểm ở `ReviewerService`
   qua `human_required`, ở `executeApproved`, và trong handler).
5. `proposeFeatureChange` SHALL đòi `fingerprint` do `preflightFeature` trả về; schema từ chối
   khi vắng.
6. Schema đầu vào trong `@lumibase/contracts` SHALL từ chối tĩnh mọi flag key thuộc
   `HUMAN_ONLY_FLAG_KEYS` — trước cả `precheck`. Test đồng bộ SHALL fail khi danh sách này lệch
   với `humanOnly` trong registry.
7. Khi flag `feature-lifecycle.agent-writes` tắt, hai skill ghi SHALL bị từ chối
   `FEATURE_DISABLED` và không tạo approval; các skill đọc và mọi route REST không đổi.
8. `requiredCapabilities`: đọc `config:read`; ghi `config:write`.

## Requirement 7 — Gate_Switch (D4)

1. `content-os.agent-review`, `content-os.veto-window`, `feature-lifecycle.agent-writes` SHALL
   khai `humanOnly: true` trong `RELEASE_FLAGS`. Config_Field
   `contentOs.agentReviewMinConfidence` SHALL khai `agentProposable: false`.
2. Không Governed_Path nào SHALL đề xuất hoặc ghi được một Gate_Switch, theo **cả hai chiều**
   (bật lẫn tắt): `proposeFeatureChange`, `rollbackFeatureChange` (rollback một Change có chạm
   Gate_Switch bị từ chối `HUMAN_ONLY_SWITCH`), `upsertSetting`, `deleteSetting`.
3. Trên REST, **nới** một Gate_Switch (đặt `true`) bởi principal không phải Human_Principal
   SHALL bị từ chối `403 HUMAN_REQUIRED` ở: `PUT /release-flags/site`,
   `POST /system/feature-catalog/features/:key/changes`,
   `POST /system/feature-catalog/changes/:id/rollback`, `POST /settings`. Siết (đặt `false`,
   `null`, hoặc xoá key) vẫn cho mọi admin principal. Trên hai route **mới** của catalog, mọi
   thay đổi (bất kể hướng) vào Config_Field `agentProposable: false` SHALL đòi Human_Principal
   (review C17).
4. Flag `humanOnly` SHALL không đặt được mặc định cấp organization
   (`organizationDefaultable` trả `false`).
5. Config import (`POST /config/import`, GitOps) và `POST /admin/restore` do principal không
   phải người thực hiện SHALL **giữ nguyên** giá trị hiện tại của mọi Gate_Switch thay vì nới
   nó, và trả cảnh báo `SETTING_HUMAN_ONLY_FIELD`; phần còn lại của import/restore không đổi.
6. Agent SHALL không có skill nào đặt `LUMIBASE_RELEASE_FLAGS`, ký hoặc nộp release manifest.
7. Mỗi phép kiểm ở 7.2–7.5 SHALL có test được kiểm bằng đột biến (bỏ phép kiểm → test đỏ).

## Requirement 8 — Đóng đường vòng `upsertSetting`

1. `ConfigService.upsertSetting` / `deleteSetting` SHALL từ chối mọi settings key do catalog
   quản lý với `SETTING_MANAGED` (403), thông điệp trỏ sang `proposeFeatureChange`. Tập key
   gồm ít nhất `release.flags`, `contentOs`, `aiDecisions` — sinh từ registry, không chép tay. Skill `upsertSetting` /
   `deleteSetting` SHALL khai `precheck` từ chối các key này trước khi park (review C15).
2. Phép từ chối SHALL mặc định bật (fail closed): một call site mới dựng `ConfigService` mà
   không truyền gì vẫn bị từ chối ba key trên.
3. `assertSettingWritable` SHALL **không** từ chối các key này: `POST /settings` (Studio:
   `mission-control/api.ts:570-574`, `settings/ai-decisions-settings.tsx:165`), config import
   (`config-import-service.ts:353`) và restore (`routes/admin.ts:212`) tiếp tục ghi được.
4. Test hồi quy SHALL chứng minh: Studio lưu `contentOs` và `aiDecisions` qua `POST /settings`
   vẫn 200; config import có `contentOs` vẫn áp; `DeploymentEnvironmentStore`
   (`services/deployment/environments.ts:125-127`) vẫn ghi được key của nó.
5. Thay đổi hành vi này SHALL có dòng CHANGELOG và upgrade note.

## Requirement 9 — Rollback

1. `rollbackFeatureChange(changeId, reason)` và
   `POST /system/feature-catalog/changes/:id/rollback` SHALL áp lại giá trị **trước** của mọi
   đích trong Change đó, qua `FeatureChangeService.apply`, và ghi Feature_Change mới
   `kind: 'rollback'`, `revertsChangeId`.
2. Rollback SHALL bị từ chối `ROLLBACK_CONFLICT` (409) khi giá trị hiện tại của bất kỳ đích nào
   khác giá trị **sau** của Change gốc; `meta.targets` liệt kê đích lệch.
3. Một Change SHALL chỉ rollback được một lần (`ALREADY_ROLLED_BACK`, 409), kể cả khi hai yêu
   cầu chạy đồng thời — bảo đảm bằng ràng buộc DB, không bằng đọc-rồi-ghi.
4. Change không tồn tại hoặc thuộc site khác → `404 CHANGE_NOT_FOUND` (không phân biệt hai
   trường hợp).
5. Rollback SHALL không gỡ migration, không xoá dữ liệu của Feature. Test: bật → ghi dữ liệu →
   tắt → bật lại, dữ liệu còn nguyên.
6. Rollback một Change bật một Switch SHALL vẫn làm được khi Release_Gate đã tắt Switch đó
   (rollback chỉ tắt/xoá lựa chọn).
7. Lịch sử và rollback qua REST SHALL không phụ thuộc flag `feature-lifecycle.agent-writes`.

## Requirement 10 — Upgrade

1. Migration `0095` SHALL chỉ thêm (một bảng, các index), an toàn khi flag tắt và khi code N−1
   chạy trên schema N.
2. Descriptor SHALL mang `schemaVersion`; mỗi Feature_Change lưu version lúc ghi. v2.7.0
   **không** có normaliser/migrator cấu hình (ngoài phạm vi, xem design §12).
3. Skill `getUpgradeStatus` và `preflightUpgrade` SHALL không yêu cầu upgrade; mô tả của chúng
   SHALL nói rõ chúng có thể chốt một yêu cầu đã xong và có đọc release manifest qua mạng
   (review C13). Chúng gọi cùng service với
   `GET /system/upgrade` và `/preflight`, và chỉ cho requester là bootstrap admin dạng người
   (`FORBIDDEN` với mọi principal khác, kể cả API key) — giống `modules/upgrade/routes.ts:44-52`.
4. Không skill nào SHALL yêu cầu upgrade (`POST /system/upgrade` vẫn chỉ dành cho người).
5. Docs của tính năng SHALL có mục "Upgrade" và mục "Agent runbook" đủ 7 dòng của hợp đồng, cả
   `docs/en/` và `docs/vi/`.

## Requirement 11 — Studio

1. Trang **Settings → System → Features** SHALL có ở cả hai cây route settings
   (`router.tsx:936`, `router.tsx:1154`), chỉ site admin thấy.
2. Trang SHALL hiện: danh mục, trạng thái từng Switch và nguồn quyết định, kết quả verify, lịch
   sử, nút rollback (có xác nhận và `reason`).
3. Gate_Switch SHALL hiện nhãn "chỉ người đổi"; Switch mà Release_Gate tắt SHALL bị khoá kèm
   lý do.
4. Mọi select SHALL có empty state theo quy tắc "No empty dropdowns" (`CLAUDE.md` rule 10).
5. Trang SHALL không phá các contract ở `apps/studio/NATIVE_HOST_CONTRACT.md` (DoD §2d).

## Requirement 12 — Phi chức năng

1. Mọi query SHALL lọc `site_id`; test cô lập hai site cho catalog, lịch sử, apply, rollback.
2. Worker (`agent-run-worker.ts`) SHALL nhận đủ provider để các skill **đọc** chạy trong run
   xếp hàng giống request path (DoD §2b "parity").
3. Không secret, token hay giá trị biến môi trường nào xuất hiện trong response, Finding,
   Feature_Change hoặc log.
4. Test bảo mật SHALL được kiểm bằng đột biến và ghi lại trong `tasks.md` (đột biến nào, test
   nào đỏ).
5. Không sửa, bỏ qua hoặc nới test có sẵn để xanh; golden (`http-tools-list.json`,
   `canonical-agent-tool-schemas.json`) chỉ cập nhật bằng lệnh `-u` và review diff.

## Ngoài phạm vi (v2.7.0)

- Agent tự thực thi upgrade instance; agent phát hành flag `dark` (cần manifest ký, #897).
- Mặc định cấp organization cho Change; lịch sử cấp organization.
- Normaliser cấu hình theo `schemaVersion`; tắt check theo site.
- Chuyển mọi module sang catalog; công tắc cho personalisation/experiments/commerce/Figma.
- Yêu cầu Human_Principal cho **mọi** thao tác control-plane của API key (thuộc E04).
- MCP resource cho catalog.
