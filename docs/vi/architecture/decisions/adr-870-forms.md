---
sourceLang: en
version: 2
lastUpdated: 2026-12-15T21:39:02.240Z
translatedFrom: en
sourceHash: c6d34f616f2125f1
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T21:39:02.240Z
codeVerifiedHash: c6d34f616f2125f1
codeVerifiedClaims: 12
---

# ADR-870: Lưu trữ form, nhận submission công khai và chống spam

**Date:** 2026-12-16  
**Status:** Accepted

## Context

Biên tập viên muốn tự định nghĩa một form liên hệ, thu lead hoặc khảo sát, nhúng
vào trang và nhận submission mà không cần lập trình viên (epic #870). Khoảng
trống này đã được đối chiếu với mã nguồn, không chỉ tìm theo từ khoá:

- Chưa có định nghĩa form, bảng submission hay router cho form.
- Realm công khai chỉ đọc theo thiết kế.
  `apps/cms/src/services/auth/public-access.ts` nêu rõ một đường ghi công khai
  cần cơ chế giới hạn riêng, đặt sau một endpoint chuyên dụng.
- Trigger `webhook` của Flow cần token (`apps/cms/src/routes/flows.ts`). Token
  nằm trong trang công khai là token đã lộ.

Những phần đã có và được dùng lại: kiểu field và validation
(`apps/cms/src/services/validation.ts`), `classification` của field
(`none`, `internal`, `pii`, `phi`), mã hoá bản ghi
(`apps/cms/src/services/crypto/record-cipher.ts`), trigger `event` của Flow,
outbox của Change Feed, module email, xoá dữ liệu (erasure), xuất dữ liệu theo
yêu cầu của chủ thể và lượt quét retention.

## Options

| Phương án | Ưu điểm | Nhược điểm |
| --- | --- | --- |
| A. Một collection gắn cờ `is_form`, submission là item | Dùng lại phân quyền, revision và danh sách trong Studio | Mỗi submission phải trả giá cho revision, đánh chỉ mục tìm kiếm và realtime; đường ghi ẩn danh sẽ mở thẳng vào `ItemService`; một role nội dung đọc được `*` sẽ đọc được submission |
| B. Hai bảng riêng `lumibase_form_definitions` và `lumibase_form_submissions` | Đường ghi nhỏ, có thể review độc lập; submission không bao giờ lọt vào delivery, tìm kiếm hay GraphQL | Cần tự nối phần hộp thư đến, xuất dữ liệu và quyền dữ liệu cá nhân |

## Decision

1. **Chọn phương án B, hai bảng riêng.** Định nghĩa form không tạo ra hệ kiểu thứ
   hai: field của form dùng cùng `type`, `interface`, `options`,
   `validation.rules` và `classification` như field của collection, và bộ kiểm
   tra submission được dựng bằng chính đoạn mã kiểm tra item.
2. **Một endpoint ghi công khai**, `POST /api/v1/forms/:formId/submissions`, và
   một endpoint đọc công khai, `GET /api/v1/forms/:formId/public`. Role công khai
   không được cấp thêm quyền `create`.
3. **Lớp chống spam cơ bản không cần bên thứ ba:** giới hạn tần suất theo IP và
   theo form, giới hạn kích thước body, field bẫy bot (honeypot) và thời gian điền
   tối thiểu. Turnstile và hCaptcha là tuỳ chọn, cấu hình theo deployment và bật
   theo từng form. Form yêu cầu challenge sẽ từ chối khi không liên lạc được với
   nhà cung cấp.
4. **Dữ liệu cá nhân được mã hoá ngay từ submission đầu tiên.** Field được phân
   loại `pii` hoặc `phi` được mã hoá như field của item. Field kiểm tra địa chỉ
   email luôn ở mức tối thiểu `pii`. Form có field như vậy sẽ từ chối submission
   khi chưa cấu hình khoá mã hoá.
5. **Tìm submission của một người** dùng hash có khoá của địa chỉ email, lưu cạnh
   bản mã. Các endpoint erasure và xuất dữ liệu chủ thể hiện có nhận thêm scope
   dành riêng `forms:submissions`.
6. **Định tuyến chạy bất đồng bộ và đảm bảo ít nhất một lần.** Chính dòng
   submission là outbox: request lưu dòng đó rồi trả lời; sự kiện Change Feed, các
   Flow và email thông báo chạy sau, có lượt quét mỗi phút làm lớp dự phòng. Bên
   nhận khử trùng lặp theo id của submission. Giá trị nhạy cảm bị che ở cả ba nơi.
7. **Quyền được tách riêng.** `lumibase_forms` dành cho định nghĩa,
   `lumibase_form_submissions` dành cho submission, và `read_decrypted` trên quyền
   sau sẽ hiện dữ liệu cá nhân. Hai tên này dùng tiền tố dành riêng `lumibase_`,
   nên một quyền có sẵn trên collection tên `forms` không mở ra điều gì. Thay đổi
   form có tác động tới submission (thêm người nhận, rút ngắn thời hạn lưu giữ,
   xoá form) cần thêm quyền tương ứng trên submission.

## Out of scope

- Field tải tệp lên.
- Form nhiều trang và form có điều kiện.
- Sửa submission sau khi đã gửi.
- Field thanh toán.

## Consequences

- Đây là một đường ghi vào database không cần xác thực. Cần security review trước
  khi `epic/870-forms` được merge vào `main`.
- Thời gian điền tối thiểu do trình duyệt báo về chỉ chặn được bot đơn giản. Bot
  nhắm đích có thể khai gian; giới hạn tần suất và challenge tuỳ chọn mới là lớp
  kiểm soát thật.
- Giới hạn theo form cho phép một kẻ tấn công dùng hết hạn mức của form đó trong
  một phút. Điều này vẫn tốt hơn là cho ghi không giới hạn.
- Submission không xuất hiện trong GraphQL, tìm kiếm, delivery và content
  environment: môi trường được fork không có submission nào.
