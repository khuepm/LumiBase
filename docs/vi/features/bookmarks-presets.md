---
version: 2
lastUpdated: 2026-12-19T02:44:08.232Z
sourceLang: vi
contentHash: aacc0f2f12680010
codeVerified: 2026-12-19T02:44:08.232Z
codeVerifiedHash: aacc0f2f12680010
codeVerifiedClaims: 8
---

# Bookmarks & Presets

> Preset = trạng thái list view có thể chia sẻ. Bookmark = preset có tên + icon hiện ở navigation.

## 1. Mô hình

Bảng `presets`:
- `bookmark` null → default view của collection cho scope (`userId` hoặc `roleId`).
- `bookmark` text → bookmark có tên.
- Scope precedence: user > role > site default.

Cấu trúc `layoutQuery` ví dụ:
```json
{
  "tabular": {
    "fields": ["title","status","user_updated","updated_at"],
    "page": 1,
    "limit": 50,
    "sort": ["-updated_at"]
  }
}
```

`filter`:
```json
{
  "_and": [
    { "status": { "_in": ["draft","review"] } },
    { "user_created": { "_eq": "$CURRENT_USER" } }
  ]
}
```

## 2. UX

- Trên list page collection: dropdown "Presets" hiển thị bookmarks user/role/site.
- Save current view as: prompt name + icon + color + scope (Me / Role X / Everyone).
- Edit / Delete / Set default.

## 3. Smart preset (USP)

- Tuỳ chọn `refreshInterval` (giây) → auto re-fetch.
- Tuỳ chọn `subscribe: true` → mở WebSocket subscription theo filter; chip realtime trên header preset.
- Tuỳ chọn `alert`: nếu count > threshold → tạo notification cho owner (Phase 2).

## 4. API

- `GET /presets?collection=&scope=` (auto merge user/role/site).
- `POST /presets` / `PATCH /presets/:id` / `DELETE /presets/:id`.
- `POST /presets/:id/subscribe` → returns WS topic.

## 5. UI components

- `PresetSwitcher`, `PresetSaveDialog`, `PresetManagePage` (Settings → Presets).

## 6. Bảng dữ liệu của collection (epic #1256)

Bảng danh sách item trong Studio lưu cách hiển thị vào chính preset ở trên:

```json
{
  "layoutQuery": { "sort": { "field": "title", "dir": "asc" } },
  "layoutOptions": { "table": { "version": 1, "columns": ["id", "status", "title", "author.name", "updated_at"] } },
  "filter": { "status": { "_in": ["draft", "review"] } }
}
```

- **Sort theo header.** Bấm header: tăng dần → giảm dần → thứ tự mặc định của collection. Header có `aria-sort`; cột đang sort hiện mũi tên. API luôn thêm `id` làm tie-breaker nên phân trang qua các giá trị bằng nhau không lặp hay mất dòng.
- **Cột.** Nút "Columns" thêm, ẩn và sắp xếp cột (kéo thả hoặc nút Move up/Move down bằng bàn phím). `id` luôn được ghim. Bố cục trùng với mặc định thì không lưu (`table` bị bỏ). Một field trùng tên cột hệ thống (ví dụ field `status`) được lưu với khoá `field:status`.
- **Thứ tự thủ công.** Khi collection bật `meta.manualSort` (Data model → Display → Manual order), bảng có cột Order. Chọn cột đó (sort `sort` tăng dần) và có quyền `update` thì kéo hàng để sắp xếp, hoặc dùng Alt+↑/↓. Lỗi lưu thì hoàn lại thứ tự cũ.
- **Tìm kiếm và bộ lọc.** Ô tìm kiếm (giữ trong URL `q`, không lưu vào preset) được AND với bộ lọc: `_contains` trên tối đa 20 field văn bản đọc được và không mã hoá, cùng `id _starts_with`. Bộ lọc chỉ đưa ra toán tử và ô nhập hợp với kiểu field. Thêm bộ lọc trên field đang ẩn sẽ hiện cột đó; bỏ bộ lọc thì cột biến mất lại chỉ khi chính bộ lọc đã thêm nó và người dùng chưa sửa cột.
- **Cột quan hệ.** `author.name` hiển thị field của item liên kết. Dữ liệu đến cùng request danh sách qua `deep` (không có request cho từng dòng). Quan hệ to-many hiện 3 giá trị đầu và số lượng (`25+` khi vượt giới hạn). Qua quan hệ many-to-one, cột quan hệ còn sort và lọc được.
- **Quyền.** Chỉ field đọc được mới được đưa ra để chọn, sort hay lọc. Sort hoặc lọc qua quan hệ còn đòi quyền đọc collection liên kết và field đó; API kiểm tra lại và trả `403 FIELD_FORBIDDEN` trước khi chạy truy vấn, nên không thể suy ra giá trị bị ẩn.
- **Preset cũ.** Preset nhắc đến field đã xoá hoặc không còn đọc được vẫn mở, chỉ bỏ cột, sort hoặc bộ lọc đó. Mở danh sách không bao giờ tự ghi preset; chỉ thay đổi của chính người dùng mới cập nhật preset mặc định của họ.

Các bảng danh sách khác trong Studio (users, roles, policies, API keys, collections, activity) dùng cùng header sort. Danh sách tải đầy đủ thì sort ngay trên trình duyệt; activity log chỉ tải 100 dòng mới nhất nên sort trên server (`GET /activity?sort=-action`).

## 7. Tasks: Phase MVP-C2.
