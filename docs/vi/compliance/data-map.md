---
version: 4
lastUpdated: 2026-12-24T22:03:49.217Z
sourceLang: en
translatedFrom: en
sourceHash: 8c5b5f95f4d669b3
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-24T22:03:49.217Z
codeVerifiedHash: 8c5b5f95f4d669b3
codeVerifiedClaims: 12
---

# Data Map — Personal Data Inventory

> Kiểm kê nơi LumiBase lưu dữ liệu cá nhân, làm cơ sở cho thông báo quyền riêng tư
> và khai báo trên store (Google Play **Data safety**, Apple **Privacy Nutrition
> Labels**) và để khoanh vùng yêu cầu của chủ thể dữ liệu.
>
> **⚠️ Không phải tư vấn pháp lý.** Đây là tài liệu kỹ thuật. Triển khai của bạn có
> thể thêm collection/field tuỳ biến chứa dữ liệu cá nhân khác — hãy mở rộng bản đồ
> tương ứng. `[Inference]` Phân loại dưới đây phản ánh schema mặc định, không phải
> mô hình nội dung của bạn.

## 1. Định danh & truy cập

| Bảng | Dữ liệu cá nhân | Mục đích | Lưu giữ |
|------|-----------------|----------|---------|
| `users` | email, họ tên, avatar, preferences, `external_id`, `password_hash`*, `tfa`* | Xác thực, hồ sơ | Đến khi erasure (ẩn danh tại chỗ) |
| `user_sites`, `user_roles`, `user_policies` | liên kết user↔site/role/policy | Phân quyền | Xoá khi erasure |
| `api_keys` | hash token*, người tạo, IP dùng gần nhất | Truy cập lập trình | Đến khi thu hồi |
| `login_attempts` | email, IP, kết quả | Chống brute-force | `LUMIBASE_AUDIT_RETENTION_DAYS` (mặc định 90n) |
| `login_baselines` | histogram quốc gia/thiết bị/giờ per-user | Phát hiện bất thường | Xoá khi erasure |
| `admin_backup_codes` | mã khôi phục đã hash* | Khôi phục tài khoản | Xoá khi erasure |

\* Bí mật/credential — được mask trong audit log và **loại trừ** khỏi data export.

## 2. Đồng ý & liên lạc

| Bảng | Dữ liệu cá nhân | Mục đích | Lưu giữ |
|------|-----------------|----------|---------|
| `user_consents` | user id, loại consent, mốc grant/withdraw | Bản ghi đồng ý (GDPR Điều 7) | Trạng thái hiện tại; lịch sử ở `audit_log` |
| `user_metadata` | user id, JSON công khai và riêng tư do ứng dụng định nghĩa, theo từng site | Dữ liệu hồ sơ ứng dụng do operator chọn | Xoá cùng tài khoản, user hoặc site. Phần riêng tư không nằm trong bản tự xuất dữ liệu; operator phải cung cấp khi có yêu cầu |
| `email_suppressions` | email chuẩn hoá | Thực thi unsubscribe / opt-out | Đến khi đăng ký lại |
| `notifications` | id người nhận/gửi, tiêu đề, nội dung | Thông báo in-app | `LUMIBASE_NOTIFICATION_RETENTION_DAYS` (opt-in) |

## 3. Nội dung & hoạt động

| Bảng | Dữ liệu cá nhân | Mục đích | Lưu giữ |
|------|-----------------|----------|---------|
| `items` | nội dung do tác giả nhập; `user_created`/`user_updated` | Kho nội dung | Soft-delete (`deleted_at`) rồi dọn |
| `revisions` | `user_id` (tác giả), delta, provenance agent | Lịch sử thay đổi | Theo item |
| `activity` | `user_id`, IP, user-agent, payload | Log thao tác | `LUMIBASE_ACTIVITY_RETENTION_DAYS` (opt-in) |
| `lumibase_form_submissions` | câu trả lời của khách truy cập website (câu trả lời cá nhân và sức khoẻ được mã hoá), hash email có khoá, hash IP và user-agent, phiên bản nội dung đồng ý | Câu trả lời biểu mẫu | Theo từng biểu mẫu, mặc định 365 ngày; spam tối đa 30 ngày. Xoá bằng yêu cầu erasure với scope `forms:submissions`, xuất bằng yêu cầu truy cập với cùng scope. Câu trả lời không đánh dấu cá nhân hay sức khoẻ còn được chép vào `lumibase_cdc_change_events`, `flow_runs.input`, email thông báo và, khi agent đọc chúng, `agent_tool_calls.output` cùng nhà cung cấp model AI của agent đó; yêu cầu xoá không chạm tới các bản sao này |
| `audit_log` | email actor/target, IP, quốc gia, metadata (đã mask) | Vết audit bảo mật | `LUMIBASE_AUDIT_RETENTION_DAYS` (mặc định 90n) |

## 4. Data export gồm gì

`GET /api/v1/me/data-export` trả về của người gọi: hồ sơ (loại trừ secret), metadata công khai, consents,
hoạt động, revisions tự viết và thông báo. Xem [gap-analysis.md](./gap-analysis.md).

## 5. Erasure xoá gì

Account erasure do feature regulated-content-readiness xử lý qua admin
`POST /api/v1/admin/erasure` (và Subject Access Request qua `/api/v1/admin/sar`),
dựa trên `erasure_requests` (`schema/regulated.ts`) và
`apps/cms/src/services/erasure-service.ts`. Xem
[user-rights-catalog.md](./user-rights-catalog.md).

## 6. Phân loại field

Field nội dung tuỳ biến có thể gắn nhãn qua `fields.classification` (`none` / `internal` /
`pii` / `phi`). Field phân loại `pii`/`phi` bắt buộc mã hoá và bị mask mặc định trừ khi
caller có `read_decrypted`; đọc giải mã được audit (`field_access_log`). Cung cấp bởi
feature regulated-content-readiness.

## 7. Bên xử lý thứ ba

`[Inference]` Tuỳ triển khai. Thường gặp: host database (Postgres/Neon/Supabase),
host edge/runtime (Cloudflare/Docker), transport SMTP/email, và sink CDC (ClickHouse)
hoặc đích Firebase sync nếu cấu hình. Liệt kê sub-processor thực tế trong DPA — xem
[dpa-template.md](./dpa-template.md).
