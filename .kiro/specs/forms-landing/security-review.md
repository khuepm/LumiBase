# Security review — Forms landing (E07, ADR-870), Phase 3

- Nhánh: `claude/v270-forms-landing` tại `9d802903` (đọc diff và tấn công tại `aeaa7738`; ba commit sau đó chỉ chạm `config-cli.ts`, `cloudflare-cron-parity.ts` và một wiring test, đã đọc và chạy lại).
- Người review: phiên research của E07. Không sửa code.
- Verdict tại `9d802903`: `changes required` (F1).
- **Verdict cuối tại `8a2e2bb7`: `accepted`** (giữ nguyên tại `e6056708`: sau đó chỉ có `review-log.md` và `tasks.md`).
- **Mở rộng tới `5778157f`: `accepted`.** Thay đổi duy nhất về code là check `sharedLimits` của feature descriptor (chỉ đọc, không thêm bề mặt): chặn bật Forms qua catalog khi limiter vừa đếm bằng bộ nhớ trong 60 giây, không bao giờ chặn tắt. Tôi chạy lại `modules/forms` + hai wiring test (17 file, 208 test xanh), hai đột biến (không báo; chặn cả khi tắt) đều bị bắt, `tsc` sạch. Check này là nỗ lực tốt nhất: trạng thái fallback là của từng isolate, nên nó có thể bỏ sót; và `PUT /release-flags/site` không chạy preflight (B307). Rủi ro số 1 bên dưới vì vậy được giảm, chưa đóng. F1 đã sửa và được kiểm lại (mục "Kiểm lại F1"). Không còn finding High hay Medium nào mở trong code; sáu rủi ro còn lại ở cuối file là điều kiện owner ký trước khi bật Forms cho site thật.

- **Mở rộng tới `6659a894`: `accepted`.** Đường ghi công khai nay trả `503 RATE_LIMIT_UNAVAILABLE` khi lần đếm đó được trả lời bằng bộ nhớ của instance (`perInstance` trong `@lumibase/runtime`, `sharedOnly` trong `forms/limits.ts`); đường đọc và email vẫn cho qua. Tôi đã kiểm: `CacheBackedRateLimiter` là đường duy nhất trong các adapter đếm bằng bộ nhớ; bộ đếm dùng chung trên Cloudflare là Durable Object. Chạy lại: test fallback của runtime, `modules/forms` + `middleware` + hai wiring test (54 file, 812 test xanh), `pnpm typecheck` toàn repo exit 0, ba đột biến của tôi (tin số đếm bộ nhớ; limiter thường trên đường ghi; chặn cả đường đọc) đều bị bắt. **Rủi ro số 1 bên dưới vì vậy được đóng ở mức code**; còn lại: chưa thử trên Workers thật, và khi operator đặt mọi trần về `0` thì không có bộ đếm nào (hành vi cũ, có trong docs).

## Đã chạy

| Việc | Kết quả |
|---|---|
| Full suite CMS tại `aeaa7738`, Postgres 16 + Redis | 952/958 file xanh. Đỏ: 6 test do chính file tấn công tạm của tôi (không thuộc nhánh), `golden-path.e2e` và `config/production.test` (đỏ y hệt trên `main`, do môi trường), và `platform-seams.wiring` — lỗi thật, implementer đã sửa ở `4735544f` |
| Tại `9d802903`, cây sạch: `modules/forms`, `routes/__tests__`, các wiring test | 164 file, 3097 test xanh |
| Đột biến (tôi tự làm, độc lập với báo cáo của implementer) | 19/19 bị bắt: hai cổng cờ, fail closed, trần ngày, phần chia theo IP, trần đọc, trần email, hostname và action của challenge, che theo định nghĩa hiện tại, khối untrusted, escape `<`, cổng admin và cổng cờ của skill, `humanOnly`, tạm dừng routing, status cần Released, retention không hỏi cờ, `expectedUpdatedAt`, `notify.error` |
| Chưa chạy | `pnpm test` toàn repo, test Studio/SDK, e2e trình duyệt, Workers thật, provider challenge thật |

## Tấn công

| Bề mặt | Cách thử | Kết quả |
|---|---|---|
| Cờ tắt (chưa Released; Released nhưng site tắt) | App thật, hai route công khai, có và không có bản cache | `404`, không đọc bảng. Đạt |
| Ghi không xác thực | `multipart`, `text/plain`, `application/jsonx`; body 70 KB; 10 001 ký tự; object/array thay chuỗi; khoá lạ; `__proto__` | `415`/`413`/`422`; `__proto__` bị bỏ im lặng, không pollution |
| Upload file | Không có field hay route nào nhận file | Đạt |
| Giả IP | Xoay `X-Forwarded-For`, `X-Real-IP`, `Forwarded` | Không đổi bucket. Đạt |
| Chéo site | Đọc/gửi bằng key và id của site khác; staff site B vào form, inbox, export, xoá của site A; `?site=` lệch header | Đều `404`. Đạt |
| Stored script | 15 payload qua inbox JSON, CSV, email | CSV vô hiệu công thức; email escape; Studio và SDK không có sink HTML. Đạt |
| Quyền staff | Editor không grant và ẩn danh trên mọi route, gồm `status`, `block/install`, `reveal` | `403`. Đạt |
| PII khi cờ tắt | Retention, erasure, SAR, rewrap | Vẫn chạy; khoá bằng test và wiring test |
| Config-as-code khi tắt | Export, import, CLI, GitOps | Bỏ `forms`, cảnh báo `FORMS_DISABLED`; mặc định tắt cho đường không có request |
| Agent tool | Không admin; cờ tắt; autonomy cao; reviewer agent; chèn chỉ thị và `</untrusted>` | Từ chối / park / nằm trong khối. Đạt |

## Finding

| ID | Mức | Vị trí | Vấn đề | Yêu cầu |
|---|---|---|---|---|
| F1 | Medium, **bắt buộc** | `forms/submit.ts` (insert sau `deps.admit()`), `forms/submission-schema.ts` | Câu trả lời văn bản rõ chứa U+0000 hoặc surrogate lẻ: `500` thay vì `422`, và đã trừ cả hai trần ngày dù không lưu gì. Người ẩn danh gây được lỗi 500 tuỳ ý và đốt phần trần của địa chỉ mình mà không để lại row | Từ chối trong validator, trước `admit()`; test hai ký tự, khẳng định `422`, không row, bộ đếm ngày không đổi; đột biến |
| F2 | Low | hai route công khai | Cờ tắt trả `404`, còn đường lạ khác dưới `/api/v1` trả `401` cho người ẩn danh; cờ bật thì form thiếu trả "Form not found.". Người ngoài biết site bật hay tắt Forms. Không lộ form nào | Ghi docs, hoặc chấp nhận |
| F3 | Low | `forms/crypto.ts` (`hiddenFields`) | Field phân loại `pii` sau rồi bị xoá khỏi form: câu trả lời cũ hiện rõ lại | Một câu docs |
| F4 | Info | `forms/submission-schema.ts` | `__proto__` trong `data` bị bỏ im lặng thay vì `422` | Tuỳ |

## Kiểm lại F1 tại `8a2e2bb7`

- Sửa: validator từ chối U+0000 và surrogate lẻ (`forms/submission-schema.ts`), trước `admit()`; `FormService.resolve` coi id chứa U+0000 là form không tồn tại.
- Tôi thử lại 12 vị trí đầu vào (chuỗi, văn bản dài, email, số, giá trị lựa chọn, tên khoá, honeypot, idempotency key, token challenge, `%00` trong URL): không còn `500`; cặp surrogate đủ (emoji) vẫn được nhận.
- Đột biến của tôi (bỏ `refine`): test `🔒 refuses a character the database cannot store…` đỏ.
- `modules/forms` + ba wiring test: 18 file, 1672 test xanh; `forms-routing` chạy riêng 5 lần đều xanh (SEC-15 hết chập chờn); `tsc` của CMS sạch.

## Rủi ro còn lại, owner cần biết khi ký

1. **SEC-02 trên Cloudflare Workers không đóng được trong epic này.** Limiter ở đó tự rơi về bộ đếm trong bộ nhớ từng isolate và không báo lỗi, nên "fail closed" chỉ có hiệu lực trên Docker. `GET /api/v1/forms/status` báo `RATE_LIMIT_NOT_SHARED`; không có gì chặn việc bật Forms khi check đó đỏ.
2. **SEC-01 được giảm, không đóng**: mặc định cho phép khoảng 312 MiB dữ liệu thô mỗi site mỗi ngày; tấn công phân tán vẫn dùng hết trần của form không có challenge.
3. **SEC-06**: câu trả lời không phân loại được chép sang Change Feed outbox, `flow_runs.input`, email, và khi agent đọc thì cả nhà cung cấp model lẫn `agent_tool_calls.output` (harness lưu output của mọi tool call; P15, B303); erasure và retention của form không chạm các bản sao đó.
4. **SEC-08**: người giữ `cdc:subscribe` đọc được event `form:<key>` mà không cần quyền trên submission (B302).
5. Tắt cờ theo site có độ trễ tới 60 giây trên instance khác (cache của release flags, có sẵn) và bản cache dùng chung của form sống tới 5 phút; submission trong lúc đó bị từ chối.
6. Chưa thử trên Workers thật, chưa thử provider challenge thật, chưa thử Studio trong trình duyệt.
