# Requirements Document — Language Management (quản lý ngôn ngữ)

> Status: **Proposal / Epic** — [khuepm/LumiBase#1164](https://github.com/khuepm/LumiBase/issues/1164). Đối chiếu trên `main` `d678dff72` (2026-12-12).
> Hấp thụ và thay thế phần locale của [`tenant-localization-config`](../tenant-localization-config/requirements.md)
> (0/18 task đã làm); phần Identity/Admin_Path của spec đó giữ nguyên ở đó.
> Xây tiếp trên [`translation-memory-ui`](../translation-memory-ui/requirements.md) (đã xong) và locale generator (#714).

## Introduction

LumiBase đã có nhiều mảnh đa ngôn ngữ (translation memory, glossary, side-by-side editing,
locale generator, RTL, bảng `lumibase_translations`) nhưng thiếu **xương sống**: không có nơi
quản lý danh sách ngôn ngữ của site, field không có cờ "dịch được", và API đọc không biết
chọn ngôn ngữ. Epic này học mô hình đa ngôn ngữ của Directus, áp dụng toàn bộ tính năng tương
ứng cho LumiBase, và sửa luôn những điểm cộng đồng Directus phàn nàn.

## Directus làm đa ngôn ngữ thế nào (tóm tắt nghiên cứu)

Nguồn: `directus.com/docs` (guides/content/translations, guides/data-model/*, guides/ai/translations,
api/translations, configuration/translations) và mã nguồn `directus/directus`.

| # | Tính năng Directus | Cơ chế |
|---|---|---|
| D1 | Field `translations` trong data model | Alias O2M → junction `<collection>_translations` → M2O `languages`. Field dịch nằm ở junction, field không dịch ở collection cha. |
| D2 | Wizard "Enable Translations" | Trong Data Model: chọn field cần dịch, tự sinh `languages` (`code` PK, `name`, `direction` ltr/rtl), junction, relations; "Add Fields" để mở rộng sau. |
| D3 | Tuỳ chọn interface Translations | Language indicator field, direction field, default language, "use current user language", split view (mở sẵn được). |
| D4 | Chỉ báo hoàn thành | % field đã điền theo từng ngôn ngữ, hiện trong bộ chọn ngôn ngữ và display. |
| D5 | Truy vấn | `fields=translations.*` + `deep[translations][_filter][languages_code][_eq]=…`; nhiều ngôn ngữ qua `alias`. |
| D6 | Dịch metadata schema | Tên collection (theo ngôn ngữ, singular/plural), tên field, note, nhãn lựa chọn; tham chiếu `$t:key`. |
| D7 | Translation Strings | `directus_translations` (`key`, `language`, `value`), `/translations` CRUD + SDK, dùng lại qua `$t:key`. |
| D8 | Ngôn ngữ giao diện app | `default_language` của project, `language` của user, ~80 locale cộng đồng (Crowdin), RTL tự động, user chọn text direction. |
| D9 | Collection `languages` | Collection thường: thêm/bớt ngôn ngữ = CRUD item; thứ tự qua sort field. |
| D10 | "Translate with AI" | Nút trong interface: chọn ngôn ngữ nguồn, các ngôn ngữ đích, field; stream kết quả, chạy song song, retry theo ngôn ngữ, huỷ được; áp vào form nhưng **chưa lưu**. Bỏ qua boolean/date/file/select; slug được dịch URL-safe; giữ cấu trúc markdown/HTML. Admin cấu hình model, glossary (≤200 mục), style guide. Tôn trọng quyền ghi theo ngôn ngữ. |
| D11 | Flow operation dịch | Extension `ai-translator-operation` (DeepL): text + ngôn ngữ đích → chuỗi. |
| D12 | Phân quyền theo ngôn ngữ | Role translator: đọc ngôn ngữ gốc, chỉ sửa ngôn ngữ của mình (rule trên junction). |

**Hạn chế đã biết của Directus — LumiBase không lặp lại:**

- L1. Không có fallback locale ở API; client phải tự fetch nhiều locale rồi merge.
- L2. `search` không tìm trong field đã dịch (directus/directus#22709).
- L3. Thiết lập nặng: phải dời field sang junction, mỗi block M2A phải cấu hình riêng.
- L4. Truy vấn dài dòng (`deep` + `alias`).
- L5. Translation string thiếu thì hiện raw key, không fallback (directus/directus#23501).
- L6. `languages` không validate mã, không có cờ default, không giới hạn theo tenant.
- L7. Live preview không có biến locale.

## Hiện trạng LumiBase (đã kiểm tại nguồn)

| Mảng | Đã có | Thiếu |
|---|---|---|
| Danh sách ngôn ngữ site | `sites.default_language`; settings key `locales` = `{ supported: string[] }` | Không Zod schema, không route riêng, không UI; Studio fallback hard-code `['en','vi']` ở 3 file (`use-site-locales.ts:26`, `translatable-text.tsx:29`, `translations/index.tsx:35`) |
| Field dịch được | Interface `translatable-text` lưu `data[field] = { en, vi }` | Không có cờ `translatable` trên field; chỉ áp cho text; tên interface bị lặp cứng ở export, duplicate, typegen, locale generator |
| API đọc | — | `item-service.ts` không có logic locale; items REST/GraphQL không có `?locale`/`?fallback`; `deliver.ts:648` chỉ đưa `locale` vào cache key |
| Search | — | `search-document.ts` không tách theo locale |
| Editor | `translation-mode.tsx` (side-by-side), `completionPct`, TM suggest | Không có badge % ở list view, không có ma trận item × locale |
| Metadata schema | Cột JSONB `collections.translations`, `fields.translations` (`schema/cms.ts:77,123`) | Chỉ có raw JSON editor; không nơi nào hiển thị nhãn theo ngôn ngữ; không có `$t:key` |
| Translation strings | `lumibase_translations` (namespace `ui\|field\|content`, status), `/api/v1/translations` | Bulk upsert, import/export, fallback chain; backlog B26 (auth), B88 (patch không schema) |
| Dịch máy | TM + glossary, locale generator (#714), skill `repairTranslation` | 3 MT provider là stub trả `[deepl:vi] …` (`translation-memory.ts:87-122`); không có flow operation dịch |
| Giao diện Studio | i18next, `en`/`vi`, RTL, `users.preferences.language` | Phần lớn Studio chưa dịch (B112) |
| Docs | `translations-i18n.md` | Mô tả tính năng chưa tồn tại (`locales.available`, Settings → Locales, `/translations/bulk`, `/translations/auto`, junction pattern) |

## Quyết định thiết kế đề xuất (chốt ở ADR — LM1)

1. **Giữ JSONB locale map** (`data[field][locale]`), **không** áp mô hình junction của Directus.
   Lý do: tránh L3/L4; drift detection, three-way merge của environments, co-editing, export
   và typegen đều đã dựa trên map theo field + locale. Junction chỉ xem xét nếu ADR tìm ra
   use case map không đáp ứng được.
2. **`translatable` là cờ hạng nhất trên field**, độc lập với interface, áp cho mọi kiểu có
   nghĩa (text, richtext, slug, json, seo, file…). `translatable-text` trở thành một cách hiển thị.
3. **Language registry theo site** là nguồn truth duy nhất, mã BCP-47 có validate, có thứ tự,
   một default, fallback chain theo từng ngôn ngữ (sửa L6).
4. **Fallback xử lý ở server** (sửa L1, L5), bật/tắt theo request.

## Glossary

- **Site_Language**: một ngôn ngữ site bật — `{ code (BCP-47), name, direction, enabled, sort, fallback[] }`.
- **Default_Language**: `sites.default_language`; luôn thuộc danh sách Site_Language.
- **Translatable_Field**: field có `translatable = true`; giá trị lưu dạng locale map.
- **Locale_Resolution**: quy tắc server chọn giá trị theo `locale` yêu cầu rồi đi theo fallback chain.

## Requirements

### Requirement 1 — Language registry (D9, L6)

**User Story:** Là admin, tôi muốn khai báo site hỗ trợ ngôn ngữ nào, thứ tự, hướng chữ, mặc định và fallback.

1. THE hệ thống SHALL lưu Site_Language theo site với Zod schema dùng chung ở `packages/shared`.
2. THE API SHALL cung cấp đọc/thêm/sửa/sắp xếp/tắt/xoá ngôn ngữ, validate mã BCP-47 và từ chối trùng.
3. THE Default_Language SHALL luôn nằm trong danh sách; không xoá/tắt được khi chưa đổi default.
4. WHEN xoá ngôn ngữ đang có nội dung hoặc translation strings, THE hệ thống SHALL báo số lượng bị ảnh hưởng và yêu cầu xác nhận; nội dung không bị xoá ngầm.
5. THE fallback chain SHALL không chứa vòng lặp và chỉ trỏ tới ngôn ngữ đang bật.
6. THE setup wizard SHALL seed registry từ ngôn ngữ chọn lúc cài đặt.
7. THE Studio SHALL bỏ mọi fallback hard-code `['en','vi']`, đọc từ một hook duy nhất.
8. THE MCP server SHALL có tool đọc/ghi registry (ghi theo quy tắc HITL hiện hành).

### Requirement 2 — Màn hình Settings → Languages (D9)

1. THE Studio SHALL có màn hình thêm (từ danh mục BCP-47 có tìm kiếm), kéo-thả sắp xếp, bật/tắt, đặt default, sửa fallback chain, xoá.
2. THE màn hình SHALL hiển thị % hoàn thành nội dung theo từng ngôn ngữ.
3. WHEN thêm ngôn ngữ mới, THE màn hình SHALL đề xuất chạy locale generator (#714).

### Requirement 3 — Translatable field trong data model (D1, D2, L3)

1. THE field definition SHALL có cờ `translatable`, bật được cho mọi kiểu field có nghĩa.
2. THE Data Model SHALL có wizard "Enable translations": chọn nhiều field của collection để bật một lần; thêm field sau được.
3. WHEN bật cờ trên field đã có dữ liệu, THE hệ thống SHALL chuyển giá trị hiện có thành `{ [Default_Language]: value }`; khi tắt, giữ giá trị của Default_Language. Cả hai chiều SHALL có preview số item ảnh hưởng.
4. THE field dùng `translatable-text` hiện có SHALL được migrate sang cờ mới mà không đổi dữ liệu.
5. THE export, duplicate, typegen, OpenAPI, drift, locale generator SHALL nhận diện qua cờ thay vì tên interface.
6. THE block/repeater lồng nhau SHALL hỗ trợ field translatable mà không cần cấu hình riêng từng block.

### Requirement 4 — Validation theo ngôn ngữ

1. THE `required` SHALL cấu hình được: chỉ Default_Language, hoặc mọi ngôn ngữ đang bật.
2. THE `unique` trên Translatable_Field (vd slug) SHALL kiểm theo từng locale.
3. THE lỗi validation SHALL trả kèm locale để Studio đánh dấu đúng tab ngôn ngữ.
4. THE ghi với locale ngoài registry SHALL bị từ chối.

### Requirement 5 — Locale resolution ở API đọc (D5, L1, L4)

1. THE items REST, GraphQL và delivery SHALL nhận `locale`; khi có, Translatable_Field trả về giá trị phẳng của locale đó.
2. THE `fallback` SHALL mặc định bật theo fallback chain của registry; tắt được (`fallback=false`) hoặc ghi đè danh sách.
3. THE response SHALL cho biết field nào đã dùng fallback và từ locale nào (meta).
4. WHEN không truyền `locale`, THE API SHALL giữ hành vi hiện tại (trả nguyên locale map) — không breaking.
5. THE filter và sort trên Translatable_Field SHALL chạy theo `locale` yêu cầu.
6. THE delivery cache key SHALL khớp đúng locale đã resolve; locale ngoài registry SHALL trả lỗi thay vì tạo biến thể cache mới.
7. THE SDK SHALL có tuỳ chọn `locale`/`fallback` và typegen trả kiểu phẳng khi có `locale`.

### Requirement 6 — Search theo ngôn ngữ (L2)

1. THE search index SHALL chứa giá trị của Translatable_Field theo từng locale.
2. THE search SHALL lọc/ưu tiên theo `locale` yêu cầu, có fallback.

### Requirement 7 — Trải nghiệm biên tập (D3, D4)

1. THE item editor SHALL có bộ chọn ngôn ngữ cấp item, đổi đồng thời mọi Translatable_Field.
2. THE ngôn ngữ mở đầu SHALL theo: tuỳ chọn "dùng ngôn ngữ của user" → Default_Language.
3. THE split view SHALL có tuỳ chọn mở sẵn theo collection.
4. THE bộ chọn ngôn ngữ SHALL hiện % hoàn thành từng ngôn ngữ; list view SHALL có badge tương ứng.
5. THE module Translations SHALL có ma trận item × locale; bấm ô mở editor đúng locale.
6. THE field có direction RTL SHALL hiển thị đúng hướng theo `direction` của Site_Language.

### Requirement 8 — Dịch metadata schema (D6)

1. THE collection SHALL có tên theo ngôn ngữ (singular/plural); field SHALL có nhãn, note, placeholder, nhãn lựa chọn theo ngôn ngữ.
2. THE Studio SHALL hiển thị các nhãn này theo ngôn ngữ giao diện của user, fallback về tên gốc.
3. THE Data Model SHALL thay raw JSON editor bằng form nhập theo ngôn ngữ.
4. THE mọi ô nhập nhãn SHALL chấp nhận tham chiếu `$t:key` tới translation string, có picker.

### Requirement 9 — Translation strings (D7, L5)

1. THE chuỗi thiếu SHALL fallback theo chain của registry trước khi trả key.
2. THE API SHALL có bulk upsert và import/export (JSON, CSV; XLIFF nếu ADR chấp nhận).
3. THE trang Translations SHALL có lọc "chỉ chuỗi thiếu" theo ngôn ngữ.
4. THE B26 (auth của `/api/v1/translations`) và B88 (patch không schema) SHALL được đóng trong slice này.

### Requirement 10 — Dịch máy & AI (D10, D11)

1. THE MT provider SHALL là thật, đi qua provider seam chung (#1035); stub SHALL bị gỡ, thiếu cấu hình thì báo lỗi rõ chứ không trả chuỗi giả.
2. THE editor SHALL có "Translate with AI": chọn nguồn, nhiều đích, field; stream, song song, retry theo ngôn ngữ, huỷ được; kết quả áp vào form, **không tự lưu**.
3. THE dịch SHALL bỏ qua kiểu không phải văn bản, giữ cấu trúc richtext/markdown, sinh slug URL-safe.
4. THE dịch SHALL dùng TM + glossary hiện có và style guide cấu hình theo site.
5. THE ngôn ngữ user không có quyền ghi SHALL bị vô hiệu trong hộp thoại.
6. THE Flows SHALL có operation `translate`.
7. THE dịch do agent chạy SHALL theo autonomy level và ghi provenance như các skill khác.

### Requirement 11 — Phân quyền & trạng thái theo ngôn ngữ (D12)

1. THE permission SHALL giới hạn được quyền ghi theo locale (role translator: đọc mọi ngôn ngữ, chỉ ghi ngôn ngữ được giao); enforce ở server.
2. THE mỗi giá trị dịch SHALL có trạng thái `missing | machine | draft | review | approved`; delivery cấu hình được chỉ trả `approved`.
3. THE revisions/audit SHALL ghi locale bị thay đổi.

### Requirement 12 — Preview theo ngôn ngữ (L7)

1. THE preview URL template SHALL có biến locale; Studio preview SHALL có bộ chọn ngôn ngữ.

### Requirement 13 — Ngôn ngữ giao diện Studio (D8)

1. THE Studio SHALL dịch đủ các namespace còn thiếu cho `en` và `vi` (đóng B112).
2. THE repo SHALL có quy trình thêm một ngôn ngữ giao diện mới (file locale, kiểm tra key thiếu trong CI).
3. THE user SHALL chọn được text direction (auto/ltr/rtl).

### Requirement 14 — Docs & DoD

1. THE `docs/en|vi/features/translations-i18n.md` SHALL được viết lại cho khớp code, theo quy trình docs i18n (parity → verify → stamp).
2. THE mỗi slice SHALL ghi Setup Impact Registry và rà `NATIVE_HOST_CONTRACT.md` khi thêm endpoint Studio gọi.

## Slices

| ID | Slice | Requirement | Phụ thuộc |
|---|---|---|---|
| LM1 (#1166) | ADR: mô hình lưu trữ, cờ `translatable`, registry, fallback | — | — |
| LM2 (#1167) | Language registry: schema, API, seed setup, MCP, bỏ hard-code | 1 | LM1 |
| LM3 (#1168) | Studio: Settings → Languages | 2 | LM2 |
| LM4 (#1169) | Cờ `translatable` + wizard Enable translations + migrate | 3 | LM1 |
| LM5 (#1170) | Validation theo ngôn ngữ | 4 | LM2, LM4 |
| LM6 (#1171) | Locale resolution: REST, GraphQL, delivery, SDK, typegen | 5 | LM2, LM4 |
| LM7 (#1172) | Search theo ngôn ngữ | 6 | LM6 |
| LM8 (#1173) | Editor: bộ chọn ngôn ngữ, % hoàn thành, ma trận item × locale | 7 | LM3, LM4 |
| LM9 (#1174) | Dịch metadata schema + `$t:key` | 8 | LM2 |
| LM10 (#1175) | Translation strings: fallback, bulk, import/export, B26/B88 | 9 | LM2 |
| LM11 (#1176) | MT provider thật + Translate with AI + flow operation | 10 | LM4, #1035 |
| LM12 (#1177) | Phân quyền và trạng thái theo ngôn ngữ | 11 | LM4, LM6 |
| LM13 (#1178) | Preview theo ngôn ngữ | 12 | LM6 |
| LM14 (#1179) | Ngôn ngữ giao diện Studio (B112) | 13 | — |
| LM15 (#1180) | Docs song ngữ + Setup Impact | 14 | mọi slice |

Thứ tự đề xuất: LM1 → LM2 + LM4 → LM3, LM5, LM6 → phần còn lại song song.

## Ngoài phạm vi

- i18n của site docs (`apps/docs`) — đã xong ở `lumibase-docs-i18n`.
- Identity/Admin_Path — ở lại `tenant-localization-config`.
- Định dạng ngày/số/tiền tệ theo vùng (tách khỏi ngôn ngữ) — ghi backlog nếu cần.
- Tích hợp TMS bên thứ ba (Crowdin/Localazy sync cho nội dung).

## Release

Epic **không** thuộc `allowedEpics` của freeze v2.5.0 (#1139): feature PR nhắm vào nhánh `epic/1164-language-management`, không vào `main`.

## Implementation status (2026-12-19)

Mọi slice LM1–LM15 đã có PR vào nhánh `epic/1164-language-management`. Nguồn sự thật là code và các PR, không phải các ô đánh dấu ở trên.

| Slice | PR | Setup Impact |
|---|---|---|
| LM1 ADR | #1272 | n/a |
| LM2 danh mục ngôn ngữ | #1276 | 480 |
| LM3 Studio Settings → Languages | #1295 | 481 |
| LM4 cờ `translatable` | #1301 | 482 |
| LM5 validation theo ngôn ngữ | #1305 | 483 |
| LM6 đọc theo `locale` | #1306 | 484 |
| LM7 search theo ngôn ngữ | #1307 | 485 |
| LM8 bộ chọn ngôn ngữ và ma trận | #1308 | 486 |
| LM9 metadata theo ngôn ngữ | #1309 | 487 |
| LM10 translation strings | #1310 | 488 |
| LM11 dịch máy | #1311 | 489 |
| LM12 quyền ghi và trạng thái | #1312 | 490 |
| LM13 ngôn ngữ của preview | #1313 | 491 |
| LM14 ngôn ngữ giao diện Studio | #1314 | 492 |
| LM15 docs | PR của slice này | n/a (chỉ docs) |

Hoãn có lý do (ghi ở issue #1164):

- Tool MCP riêng cho danh mục ngôn ngữ: agent dùng REST `/api/v1/languages`; `packages/mcp-server` thuộc epic #361.
- Badge hoàn thành và nhãn cột ở list view của collection: `items-list.tsx` thuộc epic #1256.
- XLIFF cho translation string.
- Trạng thái bản dịch cho giá trị nằm trong blocks.
- Chuyển các màn hình Studio còn viết chuỗi tiếng Anh trong component vào namespace (backlog B112/B26).

Số migration (0085–0087) và ID Setup Impact (480–492) là số trống trên nhánh epic và có thể được đánh số lại khi merge `main`.
