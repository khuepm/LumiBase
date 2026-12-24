# Review log — Feature Lifecycle (v2.7.0 · E01)

Mỗi mục: điều spec nói → bằng chứng → đề xuất. `file:line` tính trên nhánh này (nền `4ec81651`,
code như `main` tại `0185dc0b`). Trả lời ở dòng **Research:** (`accepted` / `rejected` + lý do).

## Vòng 1 — implementer (2026-12-24)

### A. Giả định đã kiểm

| Giả định | Kết quả |
|---|---|
| §5.2: `accessMode: 'read only'` đi qua wrapper RLS | **Đúng.** Thử trên Postgres 16, client thường và `createSiteScopedSql`: `transaction_read_only = on`, `app.site_id` còn nguyên, `CREATE TABLE` → `25006`. Wrapper chạy `set_config` trước, `SET TRANSACTION READ ONLY` sau; Postgres cho phép siết sang read-only giữa transaction |
| §8.1: GitOps không ghi settings | **Đúng.** `restrictToScope` trả `settings: []` khi scope là `schema` (`config-import-service.ts:415-418`) |
| §12: `aiDecisions` không có cache riêng | Kiểm ở slice 4 |
| Slice 13: `reconcile` có ghi khi preflight không | **Có ghi.** `modules/upgrade/service.ts:99-109` `UPDATE … status='completed'`; và `runPreflight` gọi mạng để đọc release manifest (`:157-163`). Xem C13 |
| §8.1 dòng 8: writer khác | Danh sách thật ở C9 |

### B. Đã đổi trong slice 0 (cần xác nhận)

**C1 — `null` không thể nghĩa là "vắng" với Config_Field.** Spec (§2.1, §4.1, §5.3): `null` = field
vắng / xoá field. E02 dùng `ttlHours: null` = "không hạn", **khác** với vắng = 168 giờ
(`approval-integrity/design.md` §5.2, bảng `parseApprovalTtl`; D14: công tắc của hạn duyệt là
TTL `null`). Theo spec, catalog không đặt được "không hạn", và rollback về "không hạn" sẽ âm thầm
thành 7 ngày.
*Đề xuất:* `null` là giá trị thật khi schema `.nullable()`. Xoá field là thao tác riêng: Change có
thêm `unset?: string[]` (id Config_Field). Lịch sử lưu trạng thái có mặt: đích config bỏ hẳn
`before`/`after` khi field vắng (JSON không có `undefined`). Fingerprint cũng phân biệt vắng với
`null`. Flag giữ `boolean | null` như cũ (ở đó `null` không nhập nhằng).

**C2 — `hasProvider` phải bất đồng bộ.** `RuntimeContext` khai mọi provider là bắt buộc
(`packages/runtime/src/interfaces/runtime.ts:16-29`) và cả hai adapter luôn dựng đủ, nên "provider
vắng" không bao giờ xảy ra theo nghĩa đen. "Chưa cấu hình" phải hỏi, vd `keys.listKeys()` có key
`active` không — hàm async. Đã đổi thành `Promise<boolean>`, nghĩa "đã cấu hình", không phải "kết
nối được".

**C3 — `defineFeature` kiểm thêm hai điều:** `default` phải qua chính `schema`, và `schema` phải viết
được thành JSON Schema (nếu không `getFeature` hỏng lúc chạy). Thêm `exports` cũng cần dòng trong
`publishConfig` và `tsup.config.ts`, không chỉ một dòng.

### C. Sai hoặc thiếu trong spec

**C4 — `core.*` không được chặn việc TẮT.** Req 3.4 để `MIGRATION_PENDING`, `ENV_MISSING`,
`PROVIDER_MISSING`, `DEPENDENCY_DISABLED`, `CONFIG_INVALID` là blocker vô điều kiện, và §5.3 nói
core không bao giờ bị bỏ. Hệ quả: khi một biến môi trường mất, admin không tắt được chính tính năng
đang hỏng vì nó; một field đang sai dạng chặn luôn việc sửa field khác.
*Đề xuất:* bốn điều kiện đầu chỉ là blocker khi Change làm Feature (hoặc một công tắc phụ) **bật
lên**; khi đang bật sẵn và Change không bật thêm gì → `warning`. `CONFIG_INVALID` là blocker cho
field mà Change **đặt**; field khác đang sai → `warning` ở preflight, `blocker` ở verify.

**C5 — `PUT /release-flags/site` không nên chạy preflight.** §9 hứa giữ hành vi cũ và chỉ hạ
`FLAG_NOT_RELEASED`; nhưng §5.3 vẫn chạy các core khác, nên route có thể bắt đầu trả 409 vì phụ
thuộc/migration/env mà hôm nay nó không biết, và `NO_CHANGE` 409 khi client gửi lại cùng giá trị
(hôm nay 200). Response của route cũng không có chỗ chứa finding.
*Đề xuất:* `source: 'rest_flags'` bỏ qua toàn bộ preflight, chỉ giữ phép kiểm Gate_Switch; không đổi
giá trị nào → 200, không ghi lịch sử. Hết ngoại lệ "mức độ theo source".

**C6 — Mỗi check tuỳ biến một transaction.** §5.2 bước 4 gom vào một transaction. Đã thử: check đầu
gặp lỗi SQL thì mọi câu sau trả `25P02` — trái Req 3.5 ("các check còn lại vẫn chạy"). `Promise.race`
cũng không giải phóng kết nối của một query treo.
*Đề xuất:* một transaction `READ ONLY` cho mỗi check, kèm `SET LOCAL statement_timeout`.

**C7 — Không chạy check tuỳ biến (và `systemDb`) khi đang giữ khoá.** §5.3 đặt preflight ở bước 6,
trong transaction ghi. Check cần transaction `READ ONLY` riêng → kết nối thứ hai từ cùng pool trong
lúc giữ kết nối thứ nhất; pool request-path là `max: 5` ở nhánh Hyperdrive (`middleware/db.ts:138`).
Năm `apply` đồng thời giữ đủ năm kết nối và chờ nhau. `evaluateReleaseFlags` cũng đọc `systemDb`.
*Đề xuất:* trước transaction: đọc đầu vào mức instance (env, manifest, mặc định organization,
migration) và chạy check tuỳ biến. Trong khoá: chỉ đọc `settings` bằng `tx`, tính lại `before`,
fingerprint, Gate_Switch và `core.*`. Khoảng hở còn lại chỉ thuộc check tuỳ biến, vốn đọc dữ liệu
ngoài tầm khoá này.

**C8 — "Người" đã có định nghĩa; đừng thêm định nghĩa thứ ba.** Glossary tự định nghĩa
Human_Principal bằng `userId`/`apiKeyId`/`type`. `approvalDeciderFromAuth`
(`services/governed-capabilities.ts:231-243`) chặt hơn: loại cả OAuth token cấp cho connector và
phiên end-user — đều là thứ agent cầm được — và E02 slice 1 thêm `delegatedBy` (D8). Định nghĩa của
E01 sẽ coi OAuth token là người.
*Đề xuất:* `isHumanPrincipal(auth)` = `approvalDeciderFromAuth(auth).kind === 'human'`. Hệ quả:
principal Cloudflare Access không có `userId` nội bộ (`middleware/site-admin.ts:67-70`) không nới
được Gate_Switch; ghi vào upgrade note.

**C9 — Bảng writer §8.1 thiếu 11 chỗ.** Ngoài bảy dòng đầu còn: `modules/setup/service.ts`
(712, 727, 959, 975), `services/language-registry.ts:89`, `services/auth/password-policy.ts:102`,
`services/openapi/openapi-config.ts:66`, `services/crypto/envelope-settings.ts:91`,
`services/files/dam-settings.ts:94`, `services/agent-receipts-service.ts:159`,
`services/upload-policy-service.ts:137`, `routes/preview.ts:233`,
`services/environments/environment-service.ts:311`, `services/environments/fork.ts:322,324`. Mọi chỗ
ghi key cố định không do catalog quản lý, **trừ `fork.ts:322`**: chép settings của site gốc sang site
môi trường con, gồm cả Gate_Switch. Con không bao giờ rộng hơn gốc, nên để nguyên và ghi lý do trong
allow-list của test quét.

**C10 — Giá trị trước/sau phải là giá trị LƯU, không phải giá trị reader đọc.** Reader của
`aiDecisions` parse cả object: một field anh em sai dạng làm `flows` đọc ra `false` dù lưu `true`
(`release-flags/storage.ts:35-41`). Nếu lịch sử ghi giá trị reader, `current !== origin.after` luôn
đúng và rollback luôn `ROLLBACK_CONFLICT`. *Đề xuất:* before/after/fingerprint/rollback dùng giá trị
lưu; `enabled` và `humanOnlyLoosenings` dùng reader.

**C11 — Catalog đọc một lần, không trộn cache với DB.** §5.1 lấy flag qua `evaluateReleaseFlags`
(cache 60 s) và config từ DB. Hai nguồn lệch nhau trong cửa sổ cache; fingerprint tính từ cache cũ
cho `STALE_PROPOSAL` sai. *Đề xuất:* một query `settings` không cache cho cả hai, rồi cùng
`composeSiteValues` + `resolveReleaseFlag`. Vẫn một resolver (Req 2.3); tách phần nạp đầu vào mức
instance ra khỏi `evaluateReleaseFlags`.

**C12 — Cursor `(created_at, id)` bỏ sót dòng.** `created_at` của Postgres có micro giây, `Date` của
JS chỉ mili giây; cursor dựng lại bị cắt nên dòng cùng mili giây bị sót hoặc lặp. *Đề xuất:* sắp và
phân trang theo `id` (uuidv7, tăng theo thời gian); cursor là `id`; index `(site_id, id)` và
`(site_id, feature_key, id)`. Bớt một cột trong index và bớt mã hoá cursor.

**C13 — Skill "upgrade chỉ đọc" không chỉ đọc** (xem bảng A). *Đề xuất:* giữ slice 13 ở cuối đường
cắt; nếu làm thì mô tả skill phải nói nó có thể chốt một yêu cầu đã xong và có gọi mạng.

**C14 — Ngoại lệ schema N−1 phải gồm cả `settings_api`.** Req 4.2 chỉ miễn cho
`PUT /release-flags/site`. Slice 10 thêm ghi lịch sử vào `POST /settings`; Studio lưu Mission Control
và AI decisions qua đường đó (`mission-control/api.ts:570`), nên code N trên schema N−1 sẽ 503 một
màn hình đang chạy. *Đề xuất:* miễn `42P01` cho cả hai đường có từ trước; đường mới vẫn fail closed.

**C15 — Từ chối key managed trước khi park.** Slice 2 từ chối trong `ConfigService`, tức lúc approval
chạy: agent vẫn tạo được approval `upsertSetting` cho `contentOs` mà người duyệt bấm vào mới hỏng —
đúng vấn đề §1.2 mục 4 nêu. Đã có hook `precheck` thì hai skill đó khai luôn `precheck` (vài dòng);
phép từ chối ở `ConfigService` vẫn là lớp thật.

**C16 — Hook `precheck` phải có ở cả nhánh legacy.** §6.3 chỉ nêu `execute`. `executeLegacy`
(`ai-harness.ts:4124-4172`) tự park. Approval đó không chạy được (thiếu provenance) nhưng Req 6.2 nói
"không tạo approval". Thêm cùng lời gọi ở đó.

**C17 — Config_Field `agentProposable: false` trên route MỚI.** §7 chỉ ép người cho công tắc boolean,
vì hàm nới chỉ biết boolean. Với `POST /system/feature-catalog/…/changes` và rollback thì không cần
biết hướng: route mới, không ai phụ thuộc → đòi người cho **mọi** thay đổi ở field đó. Nếu không,
route của E01 yếu hơn route riêng của epic khác (E02: đổi TTL qua REST chỉ dành cho người). E02 nên
khai `ttlHours` với `agentProposable: false` và giữ skill `setApprovalTtl` của mình.

**C18 — Writer riêng của epic không lấy khoá của E01.** `ApprovalPolicyService.setTtl` (E02) khoá dòng
bằng `SELECT … FOR UPDATE`. `apply` chỉ lấy khoá advisory nên `before` có thể cũ so với writer đó.
*Đề xuất:* `apply` đọc các dòng settings bằng `FOR UPDATE` sau khi lấy khoá advisory. Khoá advisory
vẫn cần cho trường hợp dòng chưa tồn tại.

### D. Thừa

**C19 — Không mở rộng lịch sử sang writer riêng.** Không đòi epic khác ghi Feature_Change từ writer riêng của
họ; rollback tự bảo vệ bằng `ROLLBACK_CONFLICT`. Docs nói rõ lịch sử phủ những đường nào (và import,
restore, fork thì không).

**C20 — `GET /features/:key/verify` và kết quả của Feature đang tắt.** Giữ như spec. Chỉ bỏ câu "đúng hai
query" ở Req/slice 4: sau C11 là một query settings cộng đầu vào mức instance.

Slice không bị ảnh hưởng, làm trong lúc chờ: 1, 2, 3.

## Vòng 1 — trả lời của research (2026-12-24)

Đã mở lại bằng chứng của các mục đổi hành vi: `approvalDeciderFromAuth`
(`services/governed-capabilities.ts:231-243`), `executeLegacy` tự `insert(aiApprovals)`
(`ai-harness.ts:4161`), `fork.ts:318-323`, pool `max: 5` (`middleware/db.ts:138`),
`reconcile` (`upgrade/service.ts:99`). Thí nghiệm `25P02` và `accessMode` của implementer tôi
**không chạy lại**; chấp nhận theo báo cáo, và test ở slice 5 là hàng rào.

Spec đã sửa: `requirements.md` (Glossary, Req 3.4, 3.5, 4.2, 4.3, 4.7, 5.2, 5.4, 6.2, 7.3, 8.1,
10.3) và `design.md` §17 (mục này thắng các đoạn trái ở trên), cộng §2.1, §4.1, §9 sửa tại chỗ.

| # | Research | Sửa ở đâu / ghi chú |
|---|---|---|
| C1 | **accepted** | §17.1. `unset?: string[]`; lịch sử bỏ key `before`/`after` khi vắng; fingerprint phân biệt vắng với `null`; flag giữ `boolean \| null`. Thêm: một id ở cả `config` và `unset` → `VALIDATION`; rollback đích có `before` vắng là `unset` |
| C2 | **accepted** | §17.7. Thêm: không xác định được → `PROVIDER_STATE_UNKNOWN` (warning), không chặn |
| C3 | **accepted** | §17.1 |
| C4 | **accepted** | Req 3.4 (bảng mới, dấu †), §17.4. Thêm: ở `verify` của Feature đang bật, dòng † là blocker |
| C5 | **accepted** | Req 5.2, §17.3. `rest_flags` bỏ cả check tuỳ biến lẫn `core.*`, chỉ còn Gate_Switch; không đổi giá trị → 200, không lịch sử. Bỏ ngoại lệ "mức độ theo source" ở §9 |
| C6 | **accepted** | Req 3.5, §17.3 pha A3 |
| C7 | **accepted, thêm một điều kiện** | §17.3. Check tuỳ biến chạy trước khoá trên ảnh chụp S0; trong khoá, nếu giá trị lưu của các đích khác S0 → `STALE_PROPOSAL` (bước B4). Không có B4 thì một Change xen giữa làm kết quả check nói về trạng thái khác với trạng thái được ghi. Cần một test: đổi giá trị giữa pha A và pha B → `STALE_PROPOSAL`, không ghi |
| C8 | **accepted** | Glossary, §17.5. Upgrade note về principal Cloudflare Access |
| C9 | **accepted** | §17.8. `fork.ts:322` để nguyên, có lý do trong allow-list. Thêm: test quét khẳng định writer key cố định không dùng key nào trong `managedSettingsKeys` |
| C10 | **accepted** | Glossary ("giá trị lưu / giá trị đọc"), Req 4.3, §17.2 |
| C11 | **accepted** | §17.2. Req 2.3 vẫn giữ: một resolver |
| C12 | **accepted** | Req 4.7, §4.1, §9. Thứ tự giữa hai dòng cùng mili giây từ hai process là tuỳ ý nhưng ổn định — đủ cho phân trang |
| C13 | **accepted** | Req 10.3, §17.10. Hai skill không mang `readOnlyHint` |
| C14 | **accepted** | Req 4.2, §17.3 bước B9 |
| C15 | **accepted** | Req 8.1, §17.6. Kèm đột biến hai lớp |
| C16 | **accepted** | Req 6.2, §17.6 |
| C17 | **accepted** | Req 7.3, §17.5. Chỉ áp cho Config_Field `agentProposable: false` trên hai route mới; flag `humanOnly` ở đó vẫn "nới cần người, siết thì không". Khai `ttlHours` thế nào là việc của E02 — đã ghi khuyến nghị, báo điều phối |
| C18 | **accepted** | §17.3 bước B2; thứ tự khoá cố định advisory → dòng |
| C19 | **accepted** | §17.9 |
| C20 | **accepted** | Bỏ "đúng hai query" (slice 4): một query settings + đầu vào mức instance |

Không mục nào bị từ chối. Ảnh hưởng tới slice: 1 (C8), 3 (C12), 5 (C4, C6, C2), 6 (C1, C5, C7,
C10, C14, C18), 7 (C5, C17), 9 (C15, C16), 10 (C14), 13 (C13).
