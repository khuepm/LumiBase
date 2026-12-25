---
version: 1
lastUpdated: 2026-12-18T21:44:11.505Z
sourceLang: en
translatedFrom: en
sourceHash: 14080ca52545c379
mtEngine: manual
syncStatus: human-translated
---

# ADR-1164: Quản lý ngôn ngữ (mô hình lưu trữ, cờ `translatable`, danh mục ngôn ngữ, fallback)

**Date:** 2026-12-19
**Status:** Accepted

## Bối cảnh

LumiBase đã có translation memory, glossary, chế độ sửa song song, locale generator và hỗ trợ chữ viết từ phải sang trái. Bên dưới các phần đó còn thiếu ba thứ:

- **Chưa có danh mục ngôn ngữ.** Khóa setting `locales` chứa `{ supported: string[] }`. Khóa này không có schema, không có route riêng và không có màn hình trong Studio. Năm chỗ đọc ở server và ba file của Studio tự dùng giá trị dự phòng `['en', 'vi']`.
- **Chưa có cờ `translatable`.** Một field chỉ dịch được khi dùng interface `translatable-text`. Tên interface này được so sánh trực tiếp trong export, duplicate, typegen, OpenAPI, phát hiện drift, promote giữa các environment và locale generator.
- **API đọc không biết về ngôn ngữ.** Items REST, GraphQL và delivery trả về toàn bộ map theo ngôn ngữ. Client muốn lấy một ngôn ngữ phải tự chọn và tự fallback.

Directus giải bài toán này bằng một collection `languages` và một collection junction cho mỗi collection có bản dịch. Người dùng Directus đã nêu các chi phí của cách đó: thiết lập nặng cho từng collection và từng block, truy vấn `deep` và `alias` dài dòng, API không có fallback, và search bỏ qua bản dịch.

ADR này chốt bốn câu hỏi của epic #1164: giá trị đã dịch được lưu thế nào, một field được đánh dấu dịch được ra sao, danh mục ngôn ngữ có hình dạng gì, và server chọn giá trị cho ngôn ngữ được yêu cầu như thế nào.

## Quyết định

### 1. Lưu trữ: giữ map theo ngôn ngữ

Field dịch được lưu một object có khóa là mã ngôn ngữ, nằm ngay trong item: `data[field][locale]`, ví dụ `{ "en": "Hello", "vi": "Xin chào" }`. LumiBase không thêm collection junction.

- Phát hiện drift, three-way merge của environment, export, duplicate, typegen và locale generator đều đang đọc hình dạng này. Mô hình junction buộc phải viết lại toàn bộ các phần đó và migrate dữ liệu của mọi site.
- Một item vẫn là một dòng. Đọc không cần join, và ghi nhiều ngôn ngữ là một lần cập nhật có điều kiện với một revision.
- Trong block hoặc repeater, quy tắc không đổi: field lá chứa map. Block không cần cấu hình dịch riêng.

Map chỉ chứa giá trị. Trạng thái quy trình theo từng ngôn ngữ (LM12) được lưu bên cạnh map, không lưu bên trong, để hình dạng `data[field][locale]` ổn định với client.

### 2. `translatable` là cờ của field

Bảng `lumibase_fields` có thêm cột boolean `translatable` (mặc định `false`). Cờ này độc lập với interface.

- `type` mô tả giá trị của **một** ngôn ngữ. Field `string` dịch được lưu một map các chuỗi; field `richtext` dịch được lưu một map các tài liệu rich text.
- Cờ được phép trên các kiểu mang ngôn ngữ: `string`, `text`, `richtext`, `slug`, `json` và tham chiếu file. Cờ bị từ chối trên quan hệ, boolean, số, ngày giờ, định danh và field mã hóa.
- Các field `translatable-text` hiện có được đặt `translatable = true` trong migration. Dữ liệu của chúng không bị đụng tới. Chúng giữ `type: json` và được đọc như một chuỗi cho mỗi ngôn ngữ. `translatable-text` tiếp tục tồn tại như một cách hiển thị field chuỗi dịch được.
- Bật cờ trên field đã có dữ liệu sẽ bọc từng giá trị thành `{ [defaultLanguage]: value }`. Tắt cờ sẽ giữ giá trị của ngôn ngữ mặc định. Cả hai chiều đều báo số item bị ảnh hưởng trước khi chạy.
- Code ở server hỏi một helper duy nhất để biết field có dịch được không. Ngoài helper đó, không chỗ nào so sánh tên interface.

### 3. Danh mục ngôn ngữ: setting `locales`, có schema

Danh mục vẫn nằm trong setting `locales` của site. Nó có Zod schema trong `@lumibase/contracts`, một API riêng và một chỗ đọc duy nhất ở server.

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

- **Không thêm bảng mới.** Các dòng settings đã được giới hạn theo site, được row-level security bảo vệ, được sao chép khi fork environment và được config-as-code export. Danh mục là một danh sách nhỏ có thứ tự, luôn được đọc trọn vẹn.
- **Thứ tự** là thứ tự của `languages`. Không có cột sắp xếp riêng.
- **`supported`** được tính lại ở mỗi lần ghi: mã của các ngôn ngữ đang bật, theo đúng thứ tự. Các chỗ đọc cũ và client API đang đọc `locales.supported` vẫn hoạt động.
- **Giá trị cũ** `{ supported: [...] }` được đọc như một danh mục gồm các ngôn ngữ đang bật, với tên và hướng chữ lấy từ danh mục dựng sẵn. Giá trị được ghi lại theo hình dạng mới ở lần ghi đầu tiên. Site chưa có setting `locales` có danh mục gồm một ngôn ngữ: ngôn ngữ mặc định của site.
- **Ngôn ngữ mặc định** vẫn nằm ở `sites.default_language`. Nó luôn có trong danh mục và luôn bật. Không thể tắt hoặc xóa nó trước khi chọn một ngôn ngữ khác làm mặc định.
- **Mã** là tag BCP-47. Server kiểm tra cấu trúc và lưu dạng chuẩn (`pt-br` thành `pt-BR`). Mã trùng bị từ chối. Một danh mục chứa tối đa 100 ngôn ngữ.
- **Hướng chữ** là `ltr` hoặc `rtl`. Giá trị mặc định suy ra từ hệ chữ của ngôn ngữ và có thể sửa.
- **`enabled: false`** đánh dấu một ngôn ngữ đang được chuẩn bị. Biên tập viên vẫn ghi được. Lệnh đọc yêu cầu ngôn ngữ đó qua `locale` sẽ bị từ chối.
- **Chuỗi fallback** đặt theo từng ngôn ngữ: một danh sách có thứ tự gồm các mã khác trong danh mục. Chuỗi không được chứa chính ngôn ngữ đó, mã nằm ngoài danh mục, hoặc vòng lặp.
- **Xóa ngôn ngữ** không bao giờ xóa nội dung. API báo trước số item và số translation string đang có giá trị ở ngôn ngữ đó rồi yêu cầu xác nhận. Các giá trị vẫn nằm trong item cho tới khi có người chủ động xóa.
- Ghi `locales` qua endpoint settings chung cũng đi qua cùng bước kiểm tra này.

### 4. Fallback được xử lý ở server

API đọc nhận `locale` và `fallback`.

- **Không có `locale`:** phản hồi không đổi. Field dịch được trả về toàn bộ map. Nhờ vậy mọi client hiện có tiếp tục chạy.
- **Có `locale`:** mỗi field dịch được trả về một giá trị phẳng. Server lấy giá trị ở ngôn ngữ được yêu cầu. Nếu giá trị rỗng, server đi theo chuỗi fallback của ngôn ngữ đó theo thứ tự, rồi tới ngôn ngữ mặc định. Nếu không tìm thấy gì thì field là `null`.
- **Rỗng** nghĩa là thiếu, `null`, chuỗi rỗng hoặc chuỗi chỉ có khoảng trắng. Tài liệu rich text rỗng cũng được tính là rỗng.
- **`fallback=false`** tắt bước đi theo chuỗi. **`fallback=fr,en`** thay chuỗi của danh mục cho request đó.
- Phản hồi nêu tên mọi field đã dùng fallback và ngôn ngữ nguồn của giá trị, trong `meta.locale`.
- `locale` không phải là ngôn ngữ đang bật trong danh mục sẽ bị từ chối với `400 LOCALE_NOT_SUPPORTED`. Vì vậy delivery không bao giờ tạo mục cache cho ngôn ngữ không xác định. Khóa cache chứa ngôn ngữ đã resolve và lựa chọn fallback.
- Filter và sort trên field dịch được dùng ngôn ngữ được yêu cầu.
- Tag vùng không tự fallback về ngôn ngữ gốc, trừ khi chuỗi fallback ghi như vậy. Studio gợi ý ngôn ngữ gốc khi thêm một ngôn ngữ vùng.

Translation string dùng cùng chuỗi fallback trước khi trả về key.

### 5. Quyết định cho các điểm còn mở của spec

- **Import và export translation string** hỗ trợ JSON và CSV. Không có XLIFF. Hiện không phần nào của sản phẩm đọc định dạng này, và tích hợp công cụ dịch nằm ngoài phạm vi epic.
- **Dịch máy** đi qua provider seam hiện có. Provider chưa cấu hình trả về lỗi rõ ràng. Provider không bao giờ trả về chuỗi giả.

## Hệ quả

- Site hiện có không cần migrate dữ liệu. Thay đổi schema duy nhất là một cột boolean, được điền từ tên interface.
- Field dịch được có kiểu không phải chuỗi là một map của kiểu đó. Typegen, OpenAPI và validation phải bọc kiểu của một ngôn ngữ thành map khi cờ bật, và mở bọc khi lệnh đọc có `locale`.
- Quy tắc unique trên field dịch được được kiểm theo từng ngôn ngữ. Nó không dùng được unique index thường nên được kiểm trong đường ghi.
- Danh mục là một dòng settings duy nhất. Hai admin sửa cùng lúc sẽ ghi đè nhau ở mức dòng. API chỉ nhận ghi cả danh mục ở chỗ cần thứ tự, còn lại dùng thao tác trên từng ngôn ngữ.
- Search theo ngôn ngữ cần một giá trị được index cho mỗi ngôn ngữ của từng field dịch được (LM7).
- Site muốn dịch một quan hệ, ví dụ ảnh hero khác nhau theo ngôn ngữ, dùng field file dịch được hoặc các item riêng. Bản thân quan hệ không dịch được.
