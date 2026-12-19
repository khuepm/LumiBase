---
version: 5
lastUpdated: 2026-12-19T02:59:18.828Z
sourceLang: vi
contentHash: f6d913af752836fd
codeVerified: 2026-12-19T02:59:18.828Z
codeVerifiedHash: f6d913af752836fd
codeVerifiedClaims: 30
---

# Translations & i18n

Trang này mô tả những gì đang chạy trong code. Epic #1164 (quản lý ngôn ngữ) đang bổ sung dần; phần chưa có được liệt kê ở mục 7. Các quyết định thiết kế nằm ở [ADR-1164](../architecture/decisions/adr-1164-language-management.md).

## 1. Ba lớp i18n

1. **UI strings** — giao diện Studio, dịch qua bảng `lumibase_translations` (namespace `ui`) cộng với các gói ngôn ngữ đi kèm bundle.
2. **Schema labels** — cột JSONB `translations` của `lumibase_collections` và `lumibase_fields`. Hiện chỉ sửa được bằng trình soạn JSON thô và chưa được Studio hiển thị theo ngôn ngữ.
3. **Content** — giá trị field được lưu thành map theo ngôn ngữ ngay trong item: `data[field][locale]`, ví dụ `{ "en": "Hello", "vi": "Xin chào" }`. Field có cờ `translatable` lưu theo dạng này. LumiBase không dùng collection junction.

### Cờ `translatable` trên field

Cột `translatable` của `lumibase_fields` đánh dấu field lưu một giá trị cho mỗi ngôn ngữ. `type` của field mô tả giá trị của **một** ngôn ngữ: field `string` có cờ lưu map các chuỗi, field `richtext` có cờ lưu map các tài liệu rich text.

- Cờ bật được trên các kiểu `string`, `text`, `richtext`, `json` và `file`. Server từ chối cờ trên relation, số, ngày giờ, boolean, field hệ thống, field mã hoá và field phân loại `pii` hoặc `phi`. Mã lỗi: `TRANSLATABLE_TYPE_UNSUPPORTED`, `TRANSLATABLE_RELATION`, `TRANSLATABLE_ENCRYPTED`, `TRANSLATABLE_PRIMARY_KEY`.
- Field dùng interface `translatable-text` luôn có cờ. Migration `0086_fields_translatable` đặt cờ cho các field đã có và không đổi dữ liệu.
- `POST /api/v1/collections/:name/translatable/preview` nhận `{ enable, disable }` (tên field) và trả về số item bị ghi lại cho từng field, không ghi gì. `POST /api/v1/collections/:name/translatable` áp dụng thay đổi. Cần quyền `schema:read` để xem trước và `schema:update` để áp dụng.
- Khi bật, mỗi giá trị hiện có được bọc thành `{ [defaultLanguage]: value }`. Khi tắt, field giữ giá trị của ngôn ngữ mặc định và bỏ các ngôn ngữ khác; bản xem trước báo số item có ngôn ngữ khác trong `losingTranslations`. Item đã xoá mềm cũng được chuyển đổi. Các revision đã lưu giữ nguyên dạng lúc lưu.
- Tắt cờ trên field `translatable-text` đổi field thành interface `input`, kiểu `string`.
- Cập nhật field qua `PUT /api/v1/collections/:name/fields/:field` với `translatable` khác giá trị đang lưu cũng chuyển đổi dữ liệu trong cùng transaction. Không đổi tên field và đổi cờ trong cùng một lần cập nhật (`409 TRANSLATABLE_CHANGE_WITH_RENAME`).
- `required` trên field có cờ yêu cầu giá trị không rỗng ở ngôn ngữ mặc định. Đặt `options.translatableRequired` thành `all` để yêu cầu mọi ngôn ngữ đang bật; giá trị mặc định là `default`. Lỗi có mã `required`.
- `unique` trên field có cờ được kiểm tra theo từng ngôn ngữ: hai item không được có cùng giá trị ở cùng một ngôn ngữ, nhưng cùng giá trị ở hai ngôn ngữ khác nhau thì được. Lỗi là `409 RECORD_NOT_UNIQUE`.
- Ghi giá trị ở một ngôn ngữ không có trong danh mục của site bị từ chối với mã `locale_not_supported`. Ngôn ngữ đang tắt vẫn ghi được. Giá trị rỗng của ngôn ngữ không có trong danh mục bị bỏ khỏi map.
- Khi một lần ghi bị từ chối, phần tử lỗi có thêm mảng `issues`, mỗi phần tử gồm `field`, `code`, `message` và `locale` nếu lỗi thuộc về một ngôn ngữ. Studio dùng `locale` để mở và đánh dấu đúng tab ngôn ngữ.
- Khi ghi item, giá trị của field có cờ phải là object có khoá là mã ngôn ngữ, hoặc `null`. Kiểu, rule và option của field được kiểm tra trên từng ngôn ngữ. Giá trị phẳng bị từ chối với mã `translatable_map_expected`, khoá không phải mã ngôn ngữ bị từ chối với mã `invalid_language_code`. Field trong block được kiểm tra theo cùng cách.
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

### Multi-tenancy

Danh mục là một dòng `lumibase_settings` theo từng site. Mọi truy vấn đọc, ghi và đếm đều lọc theo `site_id`. Không có tài nguyên nào dùng chung giữa các site. Kiểm chứng: `apps/cms/src/services/__tests__/language-registry.db.integration.test.ts` tạo hai site và xác nhận thay đổi ở site này không xuất hiện ở site kia.

## 3. Translation memory và glossary

Xem [Translation memory](./translation-memory.md). API nằm dưới `/api/v1/tm`.

## 4. Dịch máy

[Locale generator](./locale-generator.md) dịch các giá trị còn thiếu của một ngôn ngữ mới vào hàng đợi duyệt, theo thứ tự translation memory, glossary rồi provider dịch máy.

Ba provider dựng sẵn trong `apps/cms/src/services/translation-memory.ts` (DeepL, OpenAI, Workers AI) hiện là bản giữ chỗ: chúng trả về chuỗi có tiền tố tên provider thay vì bản dịch thật. Đừng dùng chúng cho nội dung thật.

## 5. Translation strings

| Method | Path | Mô tả |
|---|---|---|
| `GET` | `/api/v1/translations` | Lọc bằng `?namespace=ui&language=vi`. |
| `POST` | `/api/v1/translations` | Tạo một chuỗi. |
| `PATCH` | `/api/v1/translations/:id` | Sửa một chuỗi. |
| `DELETE` | `/api/v1/translations/:id` | Xóa một chuỗi. |

Namespace là `ui`, `field` hoặc `content`. Mỗi chuỗi có `status`: `missing`, `machine`, `draft`, `review` hoặc `approved`.

## 6. Studio

- **Settings → Languages**: thêm ngôn ngữ từ danh sách gợi ý có tìm kiếm hoặc bằng mã BCP-47, kéo thả hoặc dùng nút mũi tên để sắp xếp, bật và tắt, chọn ngôn ngữ mặc định, sửa chuỗi fallback, xóa. Mỗi dòng hiển thị mức hoàn thành nội dung. Trước khi xóa, màn hình báo số item và số translation string đang dùng ngôn ngữ đó. Sau khi thêm ngôn ngữ, màn hình gợi ý chạy locale generator. Người không phải site admin chỉ xem được.
- **Data Model → Fields → Translations**: chọn nhiều field của một collection để bật hoặc tắt bản dịch trong một lần. Field không bật được bị làm mờ kèm lý do. Bước xem lại hiển thị số item bị ghi lại và cảnh báo khi có bản dịch bị xoá, trước khi ghi.
- Trình sửa item hiển thị field có cờ bằng interface của chính field đó, mỗi lần một ngôn ngữ, với một tab cho mỗi ngôn ngữ của site. Field trong block và repeater dùng cùng cách hiển thị.
- Module **Translations**: danh sách translation string theo namespace và ngôn ngữ, trang Translation memory và trang Locale generator.
- Trình sửa item: chế độ Translation hiển thị ngôn ngữ nguồn và ngôn ngữ đích cạnh nhau, có gợi ý từ translation memory và phần trăm hoàn thành.
- Mọi danh sách ngôn ngữ trong Studio đọc từ danh mục của site. Studio không có danh sách ngôn ngữ dựng sẵn.
- Giao diện hỗ trợ chữ viết từ phải sang trái, xem [bố cục RTL](./studio-rtl-layout.md).

## 7. Chưa có (epic #1164)

- Chế độ Translation, translation memory và phần trăm hoàn thành ở trình sửa item chỉ tính field có giá trị là chuỗi.
- Tham số `locale` và `fallback` trên API đọc. Hiện API luôn trả về toàn bộ map theo ngôn ngữ.
- Search theo ngôn ngữ.
- Upsert hàng loạt, import và export translation string.
- Provider dịch máy thật và nút dịch trong trình sửa item.
- Trạng thái và quyền ghi theo từng ngôn ngữ của nội dung.
- Ma trận item × ngôn ngữ và badge hoàn thành ở list view.
