# Verdict — Flows Reliability (E06), phase 3

**Verdict: `accepted`** tại `c8d54c63` (nhánh `claude/v270-flows-reliability`), kèm các điểm không chặn ở dưới.
Người review: phiên research. Ngày: 2026-12-25. Chi tiết về điểm yếu của code đã phát hành được gửi bằng tin nhắn, không ghi ở đây.

## Đã chạy (Postgres 16 + Redis thật, trong container)

| Việc | Commit | Kết quả |
|---|---|---|
| `pnpm typecheck` (26 package) | `f4872af8` | xanh. Chưa chạy lại ở head |
| CMS, bộ unit (không `DATABASE_URL`, như job `checks`) | `c8d54c63` | 10 065 pass, 1 fail: `config/__tests__/production.test.ts` (path traversal). File không thuộc diff của epic; tôi cho là do độ sâu thư mục checkout, chưa xác nhận |
| CMS, `vitest --run integration` | `c8d54c63` | 263 file, 3 729 pass, 18 skip, 0 fail |
| contracts / studio / mcp-server | `f4872af8` | 461 / 1 690 / 394 pass |
| Đột biến slice 1–8 (tôi tự viết, 29 cái) | `f4872af8` | 29/29 bị test bắt |
| Đột biến slice 9 (4 cái) | `c8d54c63` | 4/4 bị test bắt |
| 10 phép thử phá (test tạm, không commit) | `f4872af8` | không phá được; chưa chạy lại sau khi slice 9 đổi `renderTemplate` |

Ở `f968427a` hai test wiring có sẵn đỏ (`db-integration-guard`, `worker-queue-consumers`); `c8d54c63` đã sửa và tôi xác nhận xanh.

Phép thử phá gồm: 10 dạng người nhận tiêm header; ranh giới `@domain`; dữ liệu run trông như template (trong body, layout, subject); tên prototype và đường dẫn `env`; template và member của site khác; job event giao lại tuần tự và 8 lần song song; job manual 8 lần song song và job mang `siteId` khác; 10 run song song với hạn mức 3; Condition cũ ở ba ca đúng / sai / ném lỗi.

## Sai khác I1–I12 (design §16)

I1–I10, I12: chấp nhận. I11: xem N2.

## Điểm không chặn

| # | Điểm | Đề nghị |
|---|---|---|
| N1 | `flow-mail.db.integration.test.ts:370` so `/@|550/` trên JSON có timestamp: tôi gặp một lần đỏ vì `…16.550Z`. Test chập chờn | Sửa regex trước khi tích hợp (ví dụ khớp cả cụm lỗi giả) |
| N2 | I11: `listFlows` lọc output nhưng chưa đòi admin như REST | Điều phối quyết; chi tiết trong tin nhắn |
| N3 | `runFlow` là `dangerous` nhưng không `humanOnly`: agent ở mức autonomy cao chạy được flow có node `mail`. Vẫn bị chặn bởi flag, danh sách người nhận và ngân sách | Ghi nhận; không đổi trong epic |
| N4 | `analyzeFlowUpgrade`: node có `path` hỏng và không có `onError` báo `today.onTrue = null` (đọc như "kết thúc"), thực tế run lỗi | Sửa mô tả hoặc thêm trường; nhỏ |
| N5 | I12 đổi cách render của mọi email, không chỉ flow | Đã có trong CHANGELOG; giữ dòng đó khi tích hợp |

## Chưa kiểm

- Studio trong trình duyệt thật (chỉ chạy vitest).
- Runtime Workers thật: consumer queue với binding `EMAIL`, cron sweep.
- Transport thật (SMTP, MailChannels): chỉ dùng transport giả.
- `packages/database` test (implementer báo 1 fail có chủ đích ở số journal).
- Docs `parity` / `verify`: tôi chỉ chạy `detect` (2 cặp `planned` có sẵn từ `main`).
- Typecheck, bộ contracts / studio / mcp-server và 29 đột biến đầu chưa chạy lại ở `c8d54c63`.

## Review bổ sung — commit `2617b335` (giới hạn kích thước một thư flow), tại head `db23997b`

**Verdict: `accepted`**, không có điểm chặn. Chỉ đọc; không đẩy gì lên nhánh PR.

| Câu hỏi | Kết quả |
|---|---|
| Giới hạn đứng trước claim và ngân sách? | Có: `render` chạy trước `insert(flowMailSends)` và `takeQuotaCounters` (`flow-mail.ts:326,330,354`); test của họ khẳng định không có dòng ledger, không trừ gì |
| Caller khác của `renderTemplate` có đổi không? | Không. Chỉ có ba caller (`modules/email/service.ts:177`, `modules/members/mailer.ts:189`, `flow-mail.ts:240`); hai caller đầu không truyền `limits`. Tôi so engine mới với engine ở commit cha trên 20 000 template ngẫu nhiên (có layout, slot lặp, giá trị chứa placeholder, tên prototype): output và `htmlToText` giống hệt |
| Đếm kích thước với layout lặp slot và giá trị chứa placeholder? | Đúng tới từng ký tự ở biên (`maxChars = n` qua, `n − 1` ném); phần escape nở ra (`&` → `&amp;`) được tính; giá trị không bị quét lại |
| Text do `htmlToText` sinh có bị chặn? | Có: không bao giờ dài hơn HTML đầu vào (5 000 ca ngẫu nhiên), và HTML đã bị chặn. Các input xấu (30 000 khối `<script>`, 500 000 dấu `<`) xong trong chưa tới 0,1 giây |
| Flow hoặc template đang chạy có đụng giới hạn mà doctor không báo? | Không có hồi quy với bản đã phát hành: gửi thư từ flow mới có ở 2.7.0. Nhưng doctor và warning lúc lưu **không** kiểm ba giới hạn mới; xem F1 |

Đã chạy tại `db23997b` (Postgres 16 + Redis): các bộ `services/email`, `modules/email`, `modules/members`, `flow-mail`: 17 file, 268 pass. Đột biến: 7/9 bị bắt.

| # | Điểm không chặn |
|---|---|
| F1 | Template email hợp lệ ở module email (tới 200 000 ký tự mỗi phần) có thể vượt 512 KiB khi tính bằng byte nếu nội dung không phải ASCII (tiếng Việt, CJK); node báo `FLOW_MAIL_TOO_LARGE` lúc chạy, doctor và warning lúc lưu không báo trước. Đề nghị thêm một check tĩnh hoặc ghi rõ trong docs |
| F2 | Hai đột biến sống: bỏ `maxChars` khi `flow-mail` gọi `renderTemplate`, và bỏ phép kiểm kích thước nguồn. Kết quả trả về không đổi vì phép kiểm byte phía sau vẫn chặn; hai giới hạn kia (1 000 placeholder × 10 000 ký tự) đã chặn mức nở ở khoảng 10 MB mỗi phần. Phép kiểm kích thước nguồn không với tới được với giới hạn schema hiện tại |
| F3 | Biến hằng dài quá 10 000 ký tự bị từ chối bằng `FLOW_MAIL_OPTIONS_INVALID`, không phải `FLOW_MAIL_VARIABLE_TOO_LONG` như commit message viết ("typed or read") |

Chưa kiểm: toàn bộ suite tại `db23997b`, typecheck, docs parity/verify của hai trang đã sửa.
