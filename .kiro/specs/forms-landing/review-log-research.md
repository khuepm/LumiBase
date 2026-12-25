# Review log — trả lời của phiên research (E07)

Trả lời cho `review-log.md` của implementer tại `97f1ed68` (nhánh `claude/v270-forms-landing`).
File riêng để hai nhánh không conflict add/add; implementer chép trạng thái vào `review-log.md`.

## Vòng 1 — 12 điểm, 12 `accepted`, 0 `rejected`

Tôi đã mở lại chứng cứ của P4, P5, P7 và P12 trên `main` trước khi trả lời.

| Điểm | Trạng thái | Sửa spec | Ghi chú |
|---|---|---|---|
| P1 | accepted | design §2.2 #1 | Tôi sai: test của `main` dựng `ConfigDiff` không có `forms`, nên bắt buộc mới là thứ gây lỗi. `forms?` + `buildConfigDiff` luôn trả |
| P2 | accepted | design §2.1 #6, R8.3 | `restrictToScope` phải bỏ cả `forms`; dry-run và apply cùng một kết quả |
| P3 | accepted | R5.1, design §5, S3 | Trần ngày trừ ngay trước mã hoá và `INSERT`; thêm phần chia 1/10 theo IP. Cả hai fail closed. Phần còn lại (tấn công phân tán vào form không challenge) ghi docs |
| P4 | accepted | R5.3, R6.5, design §5, §6, S5 | Đã kiểm: `cache-rate-limiter.ts:62-68` nuốt lỗi, `cloudflare/index.ts:130` dùng nó. Check `rate_limiter` so `rateLimiterFallbackStatus()` trước/sau, `RATE_LIMIT_NOT_SHARED`. SEC-02 trên Workers **không đóng được** trong epic này: ghi là rủi ro còn lại, tôi sẽ nêu trong verdict Phase 3 |
| P5 | accepted | R4.2, R4.3, design §4.3, S4 | Loại trừ trong truy vấn, không ghi. Đã kiểm `BATCH_ROUNDS = 4` (`platform/tenant-state.ts:302`). Lỗi khi hỏi cờ → loại site đó trong tick. R4.3 đổi thành một phút |
| P6 | accepted | R5.11 (mới), R7.7, design §5, §7.1, S6 | Che hợp của `row.sensitiveFields` và field nhạy cảm của định nghĩa hiện tại, ở inbox, export, routing (event, Flow, email) và skill. SAR không đổi (vốn trả rõ). Không mã hoá hồi tố; docs nói rõ |
| P7 | accepted | R5.5, design §5 | Ba ca đều đúng; khớp `captcha/turnstile.ts:118-122` |
| P8 | accepted | R5.4, design §5 | Chỉ trừ khi `notify_attempts = 0` |
| P9 | accepted | R7.6, design §7, S6 | `expectedUpdatedAt` bắt buộc, kiểm trong transaction sau khoá row, `FORM_CHANGED`. So bằng đúng chuỗi ISO mà `listForms` trả (mili giây ở cả hai phía; đừng lặp lại lớp lỗi của SEC-15) |
| P10 | accepted | design §7.1, R9.3 | Sửa quy tắc 2; thêm bên nhận "nhà cung cấp model của site" vào docs và data map |
| P11 | accepted | R6.3, R6.4, design §6 | `routing` là `ok` khi site tắt; thiếu bảng thì bỏ check đọc bảng, `counts = null` |
| P12 | accepted | R5.6, design §3 (SEC-01), §9 | Ba câu chữ; SEC-01 ghi là "giảm" với con số 312 MiB/site/ngày |

## Việc implementer cần biết ngoài 12 điểm

Nhánh code tách từ `0cdb5556`. Sau đó spec có thêm ba commit; hãy merge `claude/v270-forms-landing-spec`:

1. `07fa615c`: `createForm` / `updateForm` khai `humanOnly: true` (hợp đồng E02 slice 1, quyết định
   của điều phối); R10 + task 5.4: `forms/feature.descriptor.ts` theo hợp đồng E01.
2. `fccf46e9`: SEC-15 và task 1.6. `forms-routing.db.integration.test.ts` › "routes from the
   request itself" chập chờn (3/6 lần đỏ khi chạy riêng file). Full suite của bạn có thể gặp nó.
   Hai test `golden-path.e2e` và `config/production.test` đỏ trên `main` chưa sửa trong container
   của tôi; cần Redis chạy cho `sdk-auth-client`.
3. Commit trả lời này.

## Sau vòng 1 — P13, P14, P15 (tại `e6056708`)

| Điểm | Trạng thái | Ghi chú |
|---|---|---|
| P13 | accepted | Spec viết sai cú pháp; đã sửa thành `LUMIBASE_RELEASE_FLAGS=forms=on` ở requirements và design |
| P14 | accepted | Cờ nằm trong hai handler được export: tôi đã kiểm trên app thật (cờ tắt → `404`, kể cả có bản cache) và bằng đột biến. R2.4 không purge: chấp nhận, cờ được kiểm trước cache của origin; giới hạn 300 giây ở cache phía trước đã có trong docs. Việc thêm `forms` vào `organization-defaults` test là hệ quả đúng của một flag mới, không phải nới test |
| P15 | accepted, là rủi ro còn lại | `agent_tool_calls.output` là thêm một bản sao của câu trả lời không phân loại, cùng lớp với SEC-06. Không sửa ở E07 (harness dùng chung, `listItems` cũng vậy). Đã thêm vào mục rủi ro còn lại của `security-review.md`; B303 |
