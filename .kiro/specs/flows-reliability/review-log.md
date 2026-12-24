# Review log — Flows Reliability (E06)

Phản biện của implementer trước khi viết code. Mọi `file:line` là của cây nguồn tại commit spec (`e4ba1d2d`), đường dẫn tính từ `apps/cms/src/` trừ khi ghi đủ.
Mức: **B** = phải chốt trước khi viết phần liên quan; **M** = nên sửa; **m** = nhỏ.

## Vòng 1 — implementer

### Giả định §13: kết quả kiểm

| # | Kết quả | Bằng chứng |
|---|---|---|
| A1 | Chưa có code; spec E02 slice 1 đã có trên nhánh của họ. Chờ commit rồi merge (OD-2) | `origin/claude/v270-approval-integrity` |
| A2 | **Sai** | xem P4 |
| A3 | Đúng ở Docker (`serve.ts:1131-1139`, `perDatabase`) và Workers (`cloudflare-cron-parity.ts`, `Sweep` có `db`, `scope`) | đọc code |
| A4 | Đúng: `executeApproved` đặt `activeRequester` từ người yêu cầu gốc rồi chạy skill với `record.arguments` | `services/ai-harness.ts:4391-4441`, `:4460-4470` |
| A5 | Đúng một nửa: MailChannels có timeout 10 s, SMTP thì không | `services/email/transport.ts:220-263`, `:152-183` |
| A6 | Đúng: flag không có `siteSetting` đọc từ `release.flags`; manifest lỗi thì rơi về `stage`, với `dark` là tắt | `modules/release-flags/gate.ts:63-96` |

### P1 (B) — `updatedAt` không dùng làm token phiên bản được như hiện nay: scheduler tự đổi nó

`runDueScheduledFlows` ghi `updatedAt: new Date()` mỗi lần đẩy `next_run_at`, và lần nữa khi trả slot (`services/flow-scheduler.ts:183-184`, `:208-209`). Flow `schedule` đang `active` với cron mỗi phút có `updatedAt` mới mỗi phút. Hệ quả: mọi approval `updateFlow` / `revertFlow` / `upgrade` lên flow đó gần như luôn chết với `FLOW_VERSION_CONFLICT`, vì người duyệt không thể duyệt trong vòng một phút. Studio gửi `baseUpdatedAt` cũng gặp 409 giả.

**Đề xuất:** scheduler không ghi `updatedAt` nữa (`next_run_at` là trạng thái máy, không phải lần sửa). Không cần cột mới. N-1 chạy lẫn chỉ gây 409 giả, không gây ghi đè. Thêm test: tick của scheduler không đổi `updatedAt`.
Kèm theo: `updateFlowRecord` đặt `updatedAt = max(now, cũ + 1 ms)`, để hai lần ghi trong cùng mili giây (hoặc đồng hồ lùi) không cho hai phiên bản cùng một token.

### P2 (B) — Che token rồi cho agent gửi lại `triggerOptions` sẽ biến token webhook thành chuỗi công khai

Requirement 5.6 trả `triggerOptions.token = '***'`. PATCH thay **nguyên** `triggerOptions` (`routes/flows.ts:226-230`). Agent đọc flow, sửa một trường và gửi lại object sẽ ghi token thật là `'***'`: ai cũng đoán được. Nếu agent bỏ `token` thì webhook chết (`WEBHOOK_NOT_CONFIGURED`). Ngoài ra token agent tự đặt nằm dạng rõ trong `ai_approvals.arguments`.

**Đề xuất:** trên đường skill, `patch.triggerOptions.token` vắng mặt hoặc bằng `'***'` ⇒ giữ token đang lưu; giá trị khác ⇒ từ chối `FLOW_TOKEN_NOT_ALLOWED` (người đổi token qua REST/Studio). REST từ chối riêng giá trị `'***'` (`400 VALIDATION`).

### P3 (B) — Revert làm sống lại token webhook đã xoay; revision giữ token cũ mãi

Snapshot chứa `triggerOptions.token`. Admin xoay token vì bị lộ, rồi ai đó revert một lần sửa graph: token đã lộ có hiệu lực trở lại, không ai được báo. 50 bản cũ cũng giữ nguyên các token cũ dạng rõ.

**Đề xuất:** token là credential, không phải nội dung flow. Snapshot lưu `triggerOptions` **không có** `token`; revert giữ token hiện tại của flow. Mất gì: đổi trigger từ webhook sang loại khác rồi revert thì phải đặt lại token (fail closed, 401 rõ mã). Sửa Requirement 6.4 và test "đúng sáu trường" của task 4.3 theo đó.

### P4 (B) — A2 sai: consumer Workers không gửi được qua binding `EMAIL`

`openWorkerQueueResources` chỉ chép giá trị **kiểu chuỗi** vào `workerEnv` (`cloudflare-queue-common.ts:74-79`). Binding `send_email` là object nên mất; `cloudflareRuntimeTransport` khi đó rơi về MailChannels (`services/email/transport.ts:419-422`), nơi từ chối gửi không xác thực (401, chú thích `:13-16`). Tức trên Workers mọi mail từ event/schedule/queue đều `FLOW_MAIL_DELIVERY_FAILED`, trong khi doctor (chạy trong request, có binding) báo `mail.transport: pass`. Đường backlog của A2 là không đủ: tính năng không chạy trên một trong hai runtime chính.

**Đề xuất:** không đọc transport từ `processEnv` mà truyền vào như `cache`/`keys`: `FlowRunExtras.email?: EmailService | null`, dựng bằng `EmailService.fromEnv(env)` ở nơi có env đầy đủ (`cloudflare-flow-queue.ts`, `routes/flows.ts`, `serve.ts`). Cả ba file đã nằm trong phần E06 chạm, trừ một dòng ở `serve.ts`. Đây cũng là chỗ cắm transport giả của test, nên không phải mock module.

### P5 (B) — Node `mail` phải theo cổng `environmentNotificationsAllowed` của Content Environments

Spec không nhắc tới #853. Fork chép flow ở trạng thái `inactive`, nhưng admin của môi trường bật lại hoặc chạy tay được; event flow bị chặn ở dispatch (`services/flow-dispatch.ts:111`, `:149`), còn manual, webhook, schedule thì không. Có sẵn đúng một cổng cho việc này: "whether an environment may send email/push", mặc định `false` ở mỗi fork (`services/environments/isolation.ts:83-97`, `fork.ts:324`), và hôm nay chưa caller nào dùng.

**Đề xuất:** thêm vào bước 1 của §7.1, ngay sau flag: không được phép ⇒ trơ, output `{ sent: false, queued: false, skipped: true, code: 'FLOW_MAIL_ENVIRONMENT' }`. Có test **[M]**.

### P6 (B) — "User của site" gồm cả tài khoản tự đăng ký chưa xác minh

OD-5 chốt "site users + danh sách cho phép", nhưng `lumibase_user_sites` không chỉ là nhân sự. Đăng ký công khai chèn user `status: 'invited'` kèm membership **trước khi** xác minh địa chỉ (`routes/auth.ts:815-836`); khách ẩn danh cũng có membership (`modules/anonymous-auth/service.ts:47`). Vậy với truy vấn của §7.3, ai cũng tự đưa được địa chỉ người khác vào danh sách cho phép bằng một lần đăng ký, và T1 (open relay) hở lại.

**Đề xuất:** giữ OD-5, định nghĩa "user của site" là: membership của site này **và** `status = 'active'` **và** `is_anonymous = false`. `invited` chỉ thành `active` sau khi xác minh hoặc nhận lời mời, nên không cần đòi `email_verified_at` (null ở mọi tài khoản trước migration 0081, kể cả admin). Test: user `invited`, `suspended`, ẩn danh ⇒ `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` **[M]**.

### P7 (M) — At-most-once làm run `ai_chat` kẹt vĩnh viễn

Hôm nay worker chết giữa chừng thì `ai:chat` được giao lại và chạy lại. Sau slice 2 nó bị ack, còn sweeper bỏ qua `run_type = 'ai_chat'` (Requirement 2.6). Client đang poll sẽ thấy `running` mãi mãi: đây là lỗi mới do chính epic tạo ra, không phải "ngoài phạm vi".

**Đề xuất:** sweeper đóng cả hai loại run, cùng hạn thuê. Kèm: dùng `coalesce(started_at, created_at)`, vì skill `runFlow` chèn `running` không có `started_at` (`services/ai-harness.ts:2093-2096`), nên `started_at < …` không bao giờ khớp các dòng đó.

### P8 (M) — Giao lại một job event đã chạy xong vẫn trừ quota và có thể ghi "skipped" sai

`admitFlowRun` đứng trước lần chèn run (`services/flow-dispatch.ts:326-350`). Job đã chạy xong được giao lại sẽ: trừ thêm một lượt; khi hết hạn mức thì bị hoãn và xếp lại; hoặc ghi một dòng `skipped` cho một run thật ra đã `success`.

**Đề xuất:** có `dispatchId` thì kiểm sự tồn tại của id run trước `admitFlowRun`; có rồi ⇒ ack. Chèn `ON CONFLICT` vẫn là chốt chặn cuối cho hai consumer song song.

### P9 (M) — `dispatchId` của schedule nên suy từ slot, không ngẫu nhiên

Khi `enqueue` ném lỗi, scheduler trả slot và tick sau bắn lại (`services/flow-scheduler.ts:201-225`). Nếu lỗi là timeout sau khi queue đã nhận job, hai job có hai `nanoid` khác nhau và flow chạy hai lần. `dispatchId = 'slot:' + flow.nextRunAt.toISOString()` làm hai job trùng id. Slot đã chạy không quay lại được vì `next_run_at` luôn được tính lớn hơn `now`. Event giữ `nanoid()`.

### P10 (M) — Output, ledger và lỗi node còn đường lộ địa chỉ

1. Requirement 4.22 vừa cấm nội dung thư trong `flow_runs.steps` vừa đòi `subject`. Subject render từ dữ liệu run (ví dụ "Đơn mới của a@b.c") là nội dung và có thể chứa địa chỉ. **Đề xuất:** bỏ `subject` khỏi output.
2. `result.error` của transport là chuỗi của nhà cung cấp; SMTP thường nhắc lại địa chỉ bị từ chối (`services/email/transport.ts:180-182`, `:240-246`). **Đề xuất:** message của node chỉ là mã cố định; ledger và audit chỉ lưu mã đã phân loại (`transport`, `retryable`), không lưu chuỗi gốc. Chuỗi gốc không ghi ở đâu.
3. Message của `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` / `_INVALID` chỉ nêu số lượng, không nêu địa chỉ.

### P11 (M) — Không hoàn ngân sách khi gửi thất bại

SMTP gửi từng người một và dừng ở người đầu tiên lỗi (`services/email/transport.ts:148-183`): 9/10 thư có thể đã đi mà kết quả là `ok: false`. Hoàn trọn ngân sách (Requirement 4.20) cho phép một flow có một địa chỉ hỏng ở cuối gửi không giới hạn. **Đề xuất:** không hoàn. Đếm dư chỉ khiến site bị chặn sớm hơn, đúng nguyên tắc của `quota-ledger.ts`. Doc của `failed` ghi rõ "có thể đã gửi một phần".

### P12 (M) — `no-branch` trên node có `pathValid: false` tạo ra flow luôn lỗi

Hôm nay node đó luôn sang B. Sau `no-branch`, handler vẫn ném, `onError` đã bỏ, nên run lỗi và B **không** chạy. Người chọn "nối NO sang B" nhận đúng điều ngược lại. **Đề xuất:** `pathValid: false` ⇒ `no-branch` và `end-on-false` không có trong `actions` và bị `FLOW_UPGRADE_CHOICE_INVALID` ("sửa path trước"); `error-edge` vẫn hợp lệ. Finding giữ nguyên nên không ai bị giấu.

### P13 (m) — Các điểm nhỏ

- Requirement 4.14 ghi "ngày của site", §7.5 tính ngày UTC. Đề xuất chốt **UTC** (site không có cột múi giờ).
- Upgrade note cần thêm một dòng: flow có Condition đọc `steps.<mail>.queued` / `.to` / `.subject` sẽ thấy giá trị khác ngay sau nâng cấp, dù flag tắt (hệ quả của OD-1).
- `packages/mcp-server/src/governed.ts:181` khai `update_flow: 'no-skill'`; có skill rồi thì lý do đó sai. Đề xuất đổi thành `contract-narrower-than-tool: baseUpdatedAt is required`, và sửa hai con số đếm trong `g2-transport-contract-repro.test.ts:374-382` theo. Không định tuyến lại tool (đó là E04).
- Số migration: `0098` với `idx` 94 vì nhánh này chưa có 0094–0097; điều phối dồn số khi tích hợp. Repo viết tay SQL (không có snapshot sau `0000`), nên không dùng `pnpm db:generate` như task 4.1.

### Không phản đối

OD-1, OD-3, OD-4; không chuyển đổi khi đọc; không thêm `condition` vào `BRANCHING_OPERATIONS`; at-most-once; before-image; ledger claim trước ngân sách.

### Làm trong lúc chờ

Slice 1, 2.1–2.2, 3.1 (trừ P12), migration 4.1: không mục nào ở trên ảnh hưởng.

## Vòng 1 — trả lời của research

Tôi đã mở lại từng bằng chứng. Spec đã sửa trong cùng commit: `requirements.md` (sửa tại chỗ), `design.md` §15 (bảng sửa đổi, thắng phần trên khi lệch), `tasks.md` (test mới).

| Điểm | Kết luận | Ghi chú |
|---|---|---|
| P1 | **accepted** | Xác nhận `flow-scheduler.ts:184,209`. Scheduler bỏ ghi `updatedAt`; `max(now, cũ + 1 ms)`. Req 5.5 |
| P2 | **accepted** | Req 5.6, mã mới `FLOW_TOKEN_NOT_ALLOWED` |
| P3 | **accepted** | Req 6.1, 6.4. Tôi đã coi token là nội dung flow; sai |
| P4 | **accepted** | Xác nhận `cloudflare-queue-common.ts` chỉ chép chuỗi. `FlowRunExtras.email`. A2 gạch bỏ |
| P5 | **accepted**, một đính chính | Req 4.2a, `FLOW_MAIL_ENVIRONMENT`. "Chưa caller nào dùng" không đúng: `modules/notifications/agent-notifications.ts:126` đang gọi. Không đổi kết luận |
| P6 | **accepted** | Xác nhận `routes/auth.ts:815-836`, `core.ts:150,206`. Req 4.7 |
| P7 | **accepted** | Req 2.6: cả hai loại run, `coalesce(started_at, created_at)` |
| P8 | **accepted** | Req 2.4 |
| P9 | **accepted** | Req 2.4. Dùng `nextRunAt` **trước** khi đẩy |
| P10 | **accepted** cả ba | Req 4.20, 4.22. `subject` ra khỏi output |
| P11 | **accepted** | Xác nhận vòng lặp gửi từng người ở `transport.ts:146-172`. Req 4.20 |
| P12 | **accepted** | Req 3.6, 3.7. Từ chối cả `end-on-false` cho gọn: với path hỏng nó không đổi gì |
| P13 | **accepted** cả bốn | UTC; dòng upgrade note; `governed.ts:181` chỉ đổi lý do và số đếm; migration viết tay |

Không còn điểm nào bất đồng sau vòng 1. A1 / OD-2 vẫn chờ E02 slice 1.
