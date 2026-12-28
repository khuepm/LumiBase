---
version: 17
lastUpdated: 2026-12-26T20:24:34.838Z
sourceLang: vi
contentHash: 5623251da957b3e2
codeVerified: 2026-12-26T20:24:34.838Z
codeVerifiedHash: 5623251da957b3e2
codeVerifiedClaims: 50
---

# Translations & i18n

Trang này mô tả những gì đang chạy trong code. Epic #1164 (quản lý ngôn ngữ) đang bổ sung dần; phần chưa có được liệt kê ở mục 7. Các quyết định thiết kế nằm ở [ADR-1164](../architecture/decisions/adr-1164-language-management.md).

## 1. Ba lớp i18n

1. **UI strings** — giao diện Studio, dịch qua bảng `lumibase_translations` (namespace `ui`) cộng với các gói ngôn ngữ đi kèm bundle.
2. **Schema labels** — cột JSONB `translations` của `lumibase_collections` và `lumibase_fields`. Studio hiển thị tên collection, label, note, placeholder và nhãn lựa chọn theo ngôn ngữ giao diện của người dùng, xem [Schema labels theo ngôn ngữ giao diện](#schema-labels-theo-ngôn-ngữ-giao-diện).
3. **Content** — giá trị field được lưu thành map theo ngôn ngữ ngay trong item: `data[field][locale]`, ví dụ `{ "en": "Hello", "vi": "Xin chào" }`. Field có cờ `translatable` lưu theo dạng này. LumiBase không dùng collection junction.

### Schema labels theo ngôn ngữ giao diện

Cột `translations` của collection và field lưu một entry cho mỗi ngôn ngữ giao diện:

```json
{
  "vi": {
    "label": "Trạng thái",
    "note": "Item đang ở bước nào",
    "placeholder": "Chọn một",
    "choices": { "draft": "Nháp" }
  }
}
```

- Field dùng `label`, `note`, `placeholder` và `choices` (giá trị của lựa chọn → nhãn). Collection dùng `label` (tên số ít), `pluralLabel` và `note`.
- Studio chọn chữ theo ngôn ngữ giao diện của người dùng: mã đầy đủ trước (`pt-BR`), rồi ngôn ngữ gốc (`pt`), rồi chữ gốc của field hoặc collection. Khi không có gì, Studio hiển thị tên API.
- Tên API, key trong `data` và response của API không đổi. Server lưu `translations` nguyên trạng.
- Một nhãn có thể là tham chiếu `$t:<key>` tới translation string trong namespace `field`. Studio đọc chuỗi đó theo ngôn ngữ giao diện. Khi chuỗi không tồn tại, Studio dùng bước fallback kế tiếp và không hiển thị tham chiếu thô.
- Trình sửa item, form tạo item và trang danh sách collection của module Content hiển thị theo cách này. Tiêu đề cột ở list view của collection vẫn dùng chữ gốc.

### Cờ `translatable` trên field

Cột `translatable` của `lumibase_fields` đánh dấu field lưu một giá trị cho mỗi ngôn ngữ. `type` của field mô tả giá trị của **một** ngôn ngữ: field `string` có cờ lưu map các chuỗi, field `richtext` có cờ lưu map các tài liệu rich text.

- Cờ bật được trên các kiểu `string`, `text`, `richtext`, `json` và `file`. Server từ chối cờ trên relation, số, ngày giờ, boolean, field hệ thống, field mã hoá và field phân loại `pii` hoặc `phi`. Mã lỗi: `TRANSLATABLE_TYPE_UNSUPPORTED`, `TRANSLATABLE_RELATION`, `TRANSLATABLE_ENCRYPTED`, `TRANSLATABLE_PRIMARY_KEY`.
- Field dùng interface `translatable-text` luôn có cờ. Migration `0090_fields_translatable` đặt cờ cho các field đã có và không đổi dữ liệu.
- `POST /api/v1/collections/:name/translatable/preview` nhận `{ enable, disable }` (tên field) và trả về số item bị ghi lại cho từng field, không ghi gì. `POST /api/v1/collections/:name/translatable` áp dụng thay đổi. Cần quyền `schema:read` để xem trước và `schema:update` để áp dụng.
- Khi bật, mỗi giá trị hiện có được bọc thành `{ [defaultLanguage]: value }`. Khi tắt, field giữ giá trị của ngôn ngữ mặc định và bỏ các ngôn ngữ khác; bản xem trước báo số item có ngôn ngữ khác trong `losingTranslations`. Item đã xoá mềm cũng được chuyển đổi. Các revision đã lưu giữ nguyên dạng lúc lưu.
- Tắt cờ trên field `translatable-text` đổi field thành interface `input`, kiểu `string`.
- Cập nhật field qua `PUT /api/v1/collections/:name/fields/:field` với `translatable` khác giá trị đang lưu cũng chuyển đổi dữ liệu trong cùng transaction. Không đổi tên field và đổi cờ trong cùng một lần cập nhật (`409 TRANSLATABLE_CHANGE_WITH_RENAME`).
- `required` trên field có cờ yêu cầu giá trị không rỗng ở ngôn ngữ mặc định. Đặt `options.translatableRequired` thành `all` để yêu cầu mọi ngôn ngữ đang bật; giá trị mặc định là `default`. Lỗi có mã `required`.
- `unique` trên field có cờ được kiểm tra theo từng ngôn ngữ: hai item không được có cùng giá trị ở cùng một ngôn ngữ, nhưng cùng giá trị ở hai ngôn ngữ khác nhau thì được. Lỗi là `409 RECORD_NOT_UNIQUE`.
- Ghi giá trị ở một ngôn ngữ không có trong danh mục của site bị từ chối với mã `locale_not_supported`. Ngôn ngữ đang tắt vẫn ghi được. Giá trị rỗng của ngôn ngữ không có trong danh mục bị bỏ khỏi map.
- Khi một lần ghi bị từ chối, phần tử lỗi có thêm mảng `issues`, mỗi phần tử gồm `field`, `code`, `message` và `locale` nếu lỗi thuộc về một ngôn ngữ. Studio dùng `locale` để mở và đánh dấu đúng tab ngôn ngữ.
- Khi ghi item, giá trị của field có cờ phải là object có khoá là mã ngôn ngữ, hoặc `null`. Kiểu, rule và option của field được kiểm tra trên từng ngôn ngữ. Giá trị phẳng bị từ chối với mã `translatable_map_expected`, khoá không phải mã ngôn ngữ bị từ chối với mã `invalid_language_code`. Field trong block được kiểm tra theo cùng cách.
- `PATCH` một item gộp map ngôn ngữ vào giá trị đang lưu: `{ "title": { "vi": "…" } }` chỉ đổi bản tiếng Việt và giữ các ngôn ngữ khác. `null` cho một ngôn ngữ xoá ngôn ngữ đó; `null` cho cả field xoá cả field. `PUT` và khôi phục revision ghi map đúng như được gửi.
- Export, nhân bản item, typegen, OpenAPI, promote giữa các environment và locale generator nhận biết field qua cờ. Typegen sinh `Partial<Record<Locale, T>>` với `T` là kiểu của một ngôn ngữ. Locale generator chỉ dịch field có giá trị là chuỗi.

## 2. Danh mục ngôn ngữ

Mỗi site có một danh mục ngôn ngữ, lưu trong setting `locales`:

```json
{
  "version": 1,
  "languages": [
    { "code": "en", "name": "English", "direction": "ltr", "enabled": true, "fallback": [] },
    { "code": "pt-BR", "name": "Português (Brasil)", "direction": "ltr", "enabled": true, "fallback": ["pt"] }
  ],
  "supported": ["en", "pt-BR"]
}
```

- `code` là tag BCP-47. Server kiểm tra cấu trúc và lưu dạng chuẩn (`pt-br` thành `pt-BR`).
- Thứ tự của `languages` là thứ tự hiển thị.
- `supported` là mã của các ngôn ngữ đang bật, được tính lại ở mỗi lần ghi.
- `enabled: false` đánh dấu ngôn ngữ đang chuẩn bị. Biên tập viên vẫn ghi được.
- `fallback` là danh sách ngôn ngữ được thử khi ngôn ngữ này thiếu giá trị. Chuỗi không được chứa chính nó, mã ngoài danh mục, ngôn ngữ đang tắt hoặc vòng lặp.
- Ngôn ngữ mặc định nằm ở `sites.default_language`. Nó luôn có trong danh mục và luôn bật.
- Site chưa có setting `locales` có đúng một ngôn ngữ: ngôn ngữ mặc định.
- Một site đăng ký tối đa 100 ngôn ngữ.

API:

| Method | Path | Mô tả |
|---|---|---|
| `GET` | `/api/v1/languages` | Danh mục của site: `{ version, defaultLanguage, languages, supported }`. Mọi thành viên của site đọc được. |
| `GET` | `/api/v1/languages/catalog` | Danh sách ngôn ngữ gợi ý cho bộ chọn. |
| `POST` | `/api/v1/languages` | Thêm ngôn ngữ. Body `{ code, name?, direction?, enabled?, fallback? }`. |
| `PATCH` | `/api/v1/languages/:code` | Sửa `name`, `direction`, `enabled`, `fallback`. Khóa không gửi thì giữ nguyên. |
| `PUT` | `/api/v1/languages/order` | Sắp xếp lại. Body `{ codes }` phải liệt kê đủ mọi ngôn ngữ, mỗi mã một lần. |
| `PUT` | `/api/v1/languages/default` | Đổi ngôn ngữ mặc định. Body `{ code }`. |
| `GET` | `/api/v1/languages/:code/usage` | Số item và số translation string đang có giá trị ở ngôn ngữ đó. Site admin. |
| `GET` | `/api/v1/languages/completeness` | Mức hoàn thành nội dung theo từng ngôn ngữ: `{ code, filled, total, percent }`. Site admin. |
| `DELETE` | `/api/v1/languages/:code` | Xóa ngôn ngữ khỏi danh mục. |

Các lệnh ghi cần quyền site admin. Xóa ngôn ngữ không xóa nội dung: khi ngôn ngữ còn nội dung, server trả `409 LANGUAGE_IN_USE` kèm số lượng, và chỉ xóa khi gọi lại với `?confirm=true`. Giá trị vẫn nằm trong item.

Ghi khóa `locales` qua `POST /api/v1/settings` cũng được kiểm tra theo cùng quy tắc và trả `400 SETTING_INVALID` nếu sai.

SDK: `client.languages.get()`, `add()`, `update()`, `reorder()`, `setDefault()`, `usage()`, `completeness()`, `remove()`.

`completeness` tính trên mọi field dịch được của mọi item chưa bị xóa: `total` là số item nhân số field dịch được, `filled` là số giá trị không rỗng ở ngôn ngữ đó.

MCP: danh mục đọc và ghi được qua hai tool sẵn có `get_setting` và `upsert_setting` với khóa `locales`. `upsert_setting` đi qua harness nên tuân theo mức tự chủ và bước duyệt của site.

### Đọc theo một ngôn ngữ: `locale` và `fallback`

Không có `locale`, API đọc trả về field `translatable` đúng như đã lưu: cả map `{ "<code>": value }`. Đây là hành vi cũ và không đổi.

Có `locale`, mỗi field `translatable` trả về một giá trị duy nhất:

1. Giá trị của ngôn ngữ được yêu cầu, nếu không rỗng.
2. Nếu rỗng: ngôn ngữ đầu tiên có giá trị trong chuỗi fallback của ngôn ngữ đó, rồi tới ngôn ngữ mặc định của site.
3. Nếu không ngôn ngữ nào có giá trị: `null`.

| Tham số | Ý nghĩa |
|---|---|
| `locale=vi` | Ngôn ngữ cần đọc. Phải là ngôn ngữ đang bật của site. Cách viết hoa thường không quan trọng: `fr-ca` được hiểu là `fr-CA`. |
| `fallback=true` hoặc bỏ trống | Dùng chuỗi fallback trong danh mục, rồi ngôn ngữ mặc định. |
| `fallback=false` | Không fallback. Ngôn ngữ thiếu giá trị trả về `null`. |
| `fallback=fr,en` | Thay chuỗi fallback bằng danh sách này, theo đúng thứ tự. |

Ngôn ngữ không có trong danh mục, đang tắt, hoặc sai định dạng trả về `400 LOCALE_NOT_SUPPORTED`. `fallback` không kèm `locale` trả về `400 VALIDATION`.

Phản hồi cho biết field nào đã fallback và lấy từ ngôn ngữ nào:

```json
{
  "data": [{ "id": "p2", "data": { "title": "Pomme" } }],
  "meta": {
    "total": 1,
    "limit": 25,
    "offset": 0,
    "locale": { "locale": "fr-CA", "fallback": ["fr", "en"], "fallbacks": { "p2": { "title": "fr" } } }
  }
}
```

`fallbacks` có khóa là id của item, giá trị là map từ đường dẫn field tới ngôn ngữ đã dùng. Field trong block có đường dẫn dạng `body.0.data.heading`. Item không fallback field nào thì không có trong `fallbacks`.

Các điểm cần biết:

- **Lọc và sắp xếp.** Điều kiện `filter` và `sort` trên field `translatable` chạy trên giá trị của ngôn ngữ được yêu cầu. Chuỗi fallback không áp dụng cho lọc và sắp xếp: item thiếu ngôn ngữ đó có giá trị `null` khi so sánh.
- **Quan hệ.** Item liên quan lấy qua `fields=alias.*` hoặc `deep` cũng được làm phẳng theo cùng ngôn ngữ, và fallback của chúng được ghi dưới id của item liên quan.
- **REST.** `GET /api/v1/items/:collection` và `GET /api/v1/items/:collection/:id` nhận `locale` và `fallback`. Khi có `locale`, `GET /items/:collection/:id` không gửi `ETag`, vì bản đã làm phẳng không dùng làm cơ sở cho `If-Match` khi ghi.
- **GraphQL.** `<collection>` và `<collection>_by_id` nhận hai tham số `locale: String` và `fallback: String`. Chúng áp dụng cho cả quan hệ lồng bên dưới. Field `translatable` có kiểu `JSON`: map khi không có `locale`, một giá trị khi có. Field `_locale` của mỗi item trả về `{ locale, fallbacks }`, hoặc `null` khi truy vấn không có `locale`.
- **Delivery.** `GET /api/v1/deliver/page/:site_id/:slug` nhận `locale` và `fallback`. Payload có thêm khóa `locale` cùng cấu trúc với `meta.locale`. Khóa cache và `ETag` dùng chuỗi ngôn ngữ đã phân giải, nên `fr-ca` và `fr-CA` dùng chung một bản, còn `fallback=false` là bản khác. Ngôn ngữ không hợp lệ trả về `400` với `Cache-Control: no-store` trước mọi tầng cache, nên không tạo ra biến thể cache mới. Thông báo lỗi ở endpoint công khai này không liệt kê các ngôn ngữ của site.
- **SDK.** `items(name).list({ locale, fallback })`, `items(name).detail(id, fields, { locale, fallback })`, `readItems` và `readItem` gửi hai tham số này. `fallback` nhận `false` hoặc một mảng mã ngôn ngữ.
- **Search.** `GET /api/v1/search?locale=vi` tìm và trả về field `translatable` theo một ngôn ngữ, xem [Search](./search.md).
- **Typegen.** Với mỗi collection có field `translatable`, `lumibase types` sinh thêm kiểu `<Collection>Localized`, trong đó field `translatable` là một giá trị. Truyền kiểu đó khi đọc có `locale`: `list<PostsLocalized>({ locale: "vi" })`. Field `translatable` nằm trong block vẫn giữ kiểu map trong kiểu sinh ra.

### Quyền ghi theo ngôn ngữ

Một dòng permission `create` hoặc `update` có thể giới hạn các ngôn ngữ được ghi trong field `translatable` bằng `locales`, ví dụ `["vi", "fr"]`. `null` hoặc không có nghĩa là mọi ngôn ngữ. Việc đọc không bao giờ bị giới hạn theo ngôn ngữ, nên một translator đọc được ngôn ngữ nguồn và chỉ ghi được ngôn ngữ được giao.

- Server so sánh dữ liệu trước và sau lần ghi. Thay đổi hoặc xóa giá trị của một ngôn ngữ ngoài danh sách bị từ chối với `403 LOCALE_FORBIDDEN`, kèm `issues` nêu field và ngôn ngữ. Gửi lại nguyên giá trị của ngôn ngữ khác không bị coi là ghi.
- Quy tắc nằm trong lớp item dùng chung, nên REST, GraphQL và các tool MCP áp dụng như nhau.
- Quyền cộng dồn: nếu một policy khác của người dùng cấp cùng action mà không giới hạn ngôn ngữ thì giới hạn không còn.
- Đặt `locales` qua `POST` hoặc `PATCH /api/v1/policies/:id/permissions`, hoặc ô "Writable languages" trên dòng permission trong Studio.

### Trạng thái của bản dịch

Mỗi giá trị của một field `translatable` có một trạng thái: `missing`, `machine`, `draft`, `review` hoặc `approved`. Trạng thái được lưu cạnh dữ liệu của item, không nằm trong map `{ "<code>": value }`.

- `missing` (ngôn ngữ chưa có giá trị) và `draft` (có giá trị, chưa có trạng thái nào được đặt) được suy ra, không được lưu. Item có từ trước đọc ra là `draft`.
- Khi một giá trị thay đổi, trạng thái của nó trở về `draft`. Một lần duyệt không bao giờ đi theo văn bản khác.
- `GET /api/v1/items/:collection/:id/translation-status` trả về `fields` (theo field và ngôn ngữ), `languages` (một trạng thái cho mỗi ngôn ngữ: trạng thái thấp nhất trong các giá trị của nó) và `writableLanguages` (`null` là mọi ngôn ngữ).
- `PATCH /api/v1/items/:collection/:id/translation-status` với `{ language, status, fields? }` đặt trạng thái cho các giá trị đang có của một ngôn ngữ. Cần quyền `update` trên item và quyền ghi ngôn ngữ đó. Dữ liệu và version của item không đổi.
- Đọc với `locale` và `translations=approved` chỉ trả về bản dịch đã `approved`: giá trị khác được coi như thiếu và đi theo chuỗi fallback. Tham số này dùng được trên API items và delivery, và là một phần của cache key. Giá trị nằm trong blocks không có trạng thái và không bị lọc.
- Revision của một lần ghi có `delta.locales`: các ngôn ngữ mà lần ghi đó thay đổi.

### Multi-tenancy

Danh mục là một dòng `lumibase_settings` theo từng site. Mọi truy vấn đọc, ghi và đếm đều lọc theo `site_id`. Không có tài nguyên nào dùng chung giữa các site. Kiểm chứng: `apps/cms/src/services/__tests__/language-registry.db.integration.test.ts` tạo hai site và xác nhận thay đổi ở site này không xuất hiện ở site kia.

## 3. Translation memory và glossary

Xem [Translation memory](./translation-memory.md). API nằm dưới `/api/v1/tm`.

## 4. Dịch máy

[Locale generator](./locale-generator.md) dịch các giá trị còn thiếu của một ngôn ngữ mới vào hàng đợi duyệt, theo thứ tự translation memory, glossary rồi provider dịch máy.

Có hai provider dịch, cả hai đều thật: `llm` là mô hình ngôn ngữ của site, đi qua cùng cấu hình AI provider, quota và đo đếm như mọi lệnh gọi AI khác; `deepl` là DeepL API khi instance có `DEEPL_API_KEY`. Không cấu hình provider nào thì API trả về `503 MT_NOT_CONFIGURED`, không có bản dịch giả. Chi tiết ở [Translation memory](./translation-memory.md).

Có ba cách dịch nội dung:

- **Trong trình sửa item.** Nút "Translate with AI" mở hộp thoại để chọn ngôn ngữ nguồn, các ngôn ngữ đích và các field. Mỗi ngôn ngữ đích là một request riêng tới `POST /api/v1/tm/translate-item`, nên từng ngôn ngữ có thể lỗi, được thử lại hoặc bị hủy riêng. Bản dịch được điền vào biểu mẫu; không có gì được lưu cho đến khi bạn lưu item. Mặc định chỉ những field chưa có bản dịch được điền.
- **Trong một Flow.** Operation `translate` dịch các field `translatable` của một item và trả về `translations` theo từng ngôn ngữ làm output của bước. Nó không ghi item. Tùy chọn: `collection`, `itemId`, `from`, `to`, `fields`, `provider`.
- **Do agent thực hiện.** Skill `repairTranslation` dịch vào một nhánh phiên bản dưới cơ chế autonomy và provenance sẵn có.

## 5. Translation strings

| Method | Path | Mô tả |
|---|---|---|
| `GET` | `/api/v1/translations` | Lọc bằng `?namespace=ui&language=vi`. Thêm `fallback=true` để lấy key còn thiếu từ chuỗi fallback của ngôn ngữ. `?missing=vi` liệt kê các chuỗi mà ngôn ngữ đó còn thiếu. |
| `POST` | `/api/v1/translations/bulk` | Tạo hoặc cập nhật tối đa 2000 chuỗi trong một lần gọi. |
| `GET` | `/api/v1/translations/export` | Trả về toàn bộ chuỗi dưới dạng một tài liệu `json` hoặc `csv`, hoặc chuỗi của một ngôn ngữ dưới dạng XLIFF `xliff12` / `xliff20` (`?format=`). |
| `POST` | `/api/v1/translations/import` | Upsert các chuỗi của một tài liệu `json`, `csv` hoặc XLIFF. |
| `POST` | `/api/v1/translations` | Tạo một chuỗi. |
| `PATCH` | `/api/v1/translations/:id` | Sửa một chuỗi. |
| `DELETE` | `/api/v1/translations/:id` | Xóa một chuỗi. |

Namespace là `ui`, `field` hoặc `content`. Mỗi chuỗi có `status`: `missing`, `machine`, `draft`, `review` hoặc `approved`.

- **Fallback**: với `language=pt-BR&fallback=true`, key mà `pt-BR` không có, hoặc có giá trị rỗng, được lấy từ ngôn ngữ kế tiếp trong chuỗi fallback của danh mục, cuối cùng là ngôn ngữ mặc định. Mỗi dòng giữ `language` của chính nó nên client biết dòng nào là fallback. `meta` trả về `language` và `fallback`. Không có `fallback`, danh sách chỉ gồm chuỗi của đúng ngôn ngữ được hỏi.
- **Còn thiếu**: `?missing=vi` trả về các key đã có chuỗi ở một ngôn ngữ khác nhưng `vi` chưa có, có giá trị rỗng, hoặc có status `missing`. Mỗi dòng là chuỗi dùng để dịch, ưu tiên chuỗi của ngôn ngữ mặc định.
- **Upsert hàng loạt**: body là `{ "entries": [{ "language", "namespace", "key", "value", "status" }] }`. Chuỗi được xác định bằng `language` + `namespace` + `key`. Entry không có `status` giữ status của chuỗi đã có. Một entry không hợp lệ làm cả lần gọi bị từ chối và không có gì được ghi. Response là `{ created, updated, total }`.
- **Export**: response là `{ format, filename, count, content }`. Dạng `json` nhóm theo ngôn ngữ rồi namespace. Dạng `csv` có các cột `namespace,key,language,value,status`.
- **Import**: body là `{ "format": "json" | "csv" | "xliff" | "xliff12" | "xliff20", "content": "…", "dryRun": false }`. JSON lồng nhau dưới một namespace được chuyển thành key có dấu chấm. `dryRun: true` kiểm tra và đếm mà không ghi. Khi có dòng sai, response `400` nêu số dòng và không có gì được import.
- **XLIFF 1.2 và 2.0**: XLIFF là định dạng song ngữ, nên export cần `?language=` (ngôn ngữ đích) và đọc `?source=` (mặc định là ngôn ngữ mặc định của site); hai ngôn ngữ phải khác nhau, nếu không response là `400`. Mỗi namespace là một `<file>`, mỗi key là một unit có chuỗi của ngôn ngữ nguồn trong `<source>` và chuỗi của ngôn ngữ đích, khi có, trong `<target>`. Ở 1.2 key nằm trong `id` và `resname` của `<trans-unit>`; ở 2.0 key nằm trong `name` của `<unit>`. Tên file là `translations.<source>-<language>.xlf` (1.2) hoặc `.xliff` (2.0). Import chỉ ghi chuỗi `<target>`; `<source>` là văn bản tham khảo và không bao giờ được lưu. `format: "xliff"` đọc cả 1.2 lẫn 2.0; `xliff12` và `xliff20` từ chối file của phiên bản kia. Unit không có `<target>` là chưa dịch và được bỏ qua. Số dòng trong lỗi là vị trí của unit trong file. Văn bản trong `<g>`, `<mrk>` và `<pc>` được giữ, còn placeholder như `<x/>` hay `<ph/>` làm unit đó bị từ chối vì translation string là văn bản thuần. File có DOCTYPE bị từ chối.

| `status` | XLIFF 1.2 `state` | XLIFF 2.0 `state` |
|---|---|---|
| `missing` | `new` | `initial` |
| `machine` | `needs-review-translation` + `state-qualifier="mt-suggestion"` | `initial` |
| `draft` | `translated` | `translated` |
| `review` | `needs-review-translation` | `reviewed` |
| `approved` | `final` | `final` |

Ở 2.0, export còn ghi `subState="lumibase:<status>"` và import đọc nó trước `state`, nên status đi vòng không đổi. Khi import, `signed-off` của 1.2 cũng là `approved`. Unit không có `state` giữ status của chuỗi đã có.

```json
{ "vi": { "ui": { "save": "Lưu", "nav.home": "Trang chủ" } } }
```

## 6. Studio

- **Settings → Languages**: thêm ngôn ngữ từ danh sách gợi ý có tìm kiếm hoặc bằng mã BCP-47, kéo thả hoặc dùng nút mũi tên để sắp xếp, bật và tắt, chọn ngôn ngữ mặc định, sửa chuỗi fallback, xóa. Mỗi dòng hiển thị mức hoàn thành nội dung. Trước khi xóa, màn hình báo số item và số translation string đang dùng ngôn ngữ đó. Sau khi thêm ngôn ngữ, màn hình gợi ý chạy locale generator. Người không phải site admin chỉ xem được.
- **Data Model → field → tab Storage → Names per language**: form nhập label, note, placeholder và nhãn từng lựa chọn cho mỗi ngôn ngữ giao diện, thay cho trình soạn JSON. Tab **Display template** của collection có form tương tự cho tên số ít, tên số nhiều và note. Mỗi ô nhập có nút chọn một translation string và ghi tham chiếu `$t:<key>`.
- **Data Model → Fields → Translations**: chọn nhiều field của một collection để bật hoặc tắt bản dịch trong một lần. Field không bật được bị làm mờ kèm lý do. Bước xem lại hiển thị số item bị ghi lại và cảnh báo khi có bản dịch bị xoá, trước khi ghi.
- Trình sửa item hiển thị field có cờ bằng interface của chính field đó, mỗi lần một ngôn ngữ, với một tab cho mỗi ngôn ngữ của site. Field trong block và repeater dùng cùng cách hiển thị.
- **Ngôn ngữ của item**: phía trên form có một bộ chọn ngôn ngữ cho cả item. Chọn một ngôn ngữ ở đó, hoặc ở tab của bất kỳ field nào, sẽ đổi mọi field `translatable` sang ngôn ngữ đó. Mỗi ngôn ngữ hiển thị phần trăm field `translatable` đã có giá trị, tính trên mọi kiểu field. Vùng nhập của field dùng hướng chữ (`ltr` hoặc `rtl`) của ngôn ngữ đang chọn theo danh mục.
- **Ngôn ngữ khi mở item**: mặc định là ngôn ngữ mặc định của site. Tùy chọn "Open items in my language" mở item bằng ngôn ngữ giao diện Studio của người dùng khi ngôn ngữ đó thuộc danh mục của site. Link có `?locale=` luôn thắng. Lựa chọn này và lựa chọn mở sẵn chế độ Translation cho từng collection được lưu trong trình duyệt, không lưu trên server.
- Module **Translations**: danh sách translation string theo namespace và ngôn ngữ, có bộ lọc "Missing only" để chỉ xem chuỗi ngôn ngữ đang chọn còn thiếu và dịch từng chuỗi, nút export JSON và CSV, nút export ngôn ngữ đang chọn dưới dạng XLIFF 1.2 hoặc 2.0 với ngôn ngữ mặc định làm nguồn (bị tắt khi đang chọn ngôn ngữ mặc định), nút import một file JSON, CSV hoặc XLIFF (`.xlf`, `.xliff`); trang Translation memory và trang Locale generator. Tab **Content** là ma trận item × ngôn ngữ của một collection: mỗi ô là phần trăm field `translatable` của item đã có giá trị ở ngôn ngữ đó, và mở trình sửa item ở ngôn ngữ đó khi được chọn.
- Trình sửa item: chế độ Translation hiển thị ngôn ngữ nguồn và ngôn ngữ đích cạnh nhau, có gợi ý từ translation memory và phần trăm hoàn thành.
- Trình sửa item hiển thị trạng thái của ngôn ngữ đang sửa và cho người có quyền ghi chuyển nó sang `review` hoặc `approved`. Ngôn ngữ không được ghi hiển thị ở chế độ chỉ đọc. Giá trị do "Translate with AI" điền và được lưu nguyên vẹn nhận trạng thái `machine`.
- Mọi danh sách ngôn ngữ trong Studio đọc từ danh mục của site. Studio không có danh sách ngôn ngữ dựng sẵn.
- Giao diện hỗ trợ chữ viết từ phải sang trái, xem [bố cục RTL](./studio-rtl-layout.md).

## 7. Chưa có

Những phần sau không nằm trong epic #1164 và chưa được làm:

- Chế độ Translation và translation memory chỉ làm việc với field có giá trị là chuỗi. Phần trăm trong chế độ Translation cũng chỉ tính các field đó.
- `locale` trên export. API đó vẫn trả về toàn bộ map theo ngôn ngữ. Preview có bộ chọn ngôn ngữ và biến `{locale}` trong URL template, xem [Visual editing](./visual-editing.md).
- Badge hoàn thành ở list view của collection. Ma trận ở module Translations hiển thị cùng số liệu.
- Tool MCP riêng cho danh mục ngôn ngữ. Agent quản lý danh mục qua REST `/api/v1/languages`.
- Trạng thái bản dịch cho giá trị nằm trong blocks. Trạng thái chỉ theo dõi field `translatable` ở cấp cao nhất.
- Các màn hình Studio còn viết chuỗi tiếng Anh ngay trong component. Xem [Studio RTL layout](./studio-rtl-layout.md) về ngôn ngữ giao diện.
