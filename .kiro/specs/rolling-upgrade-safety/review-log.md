# Review log — Rolling Upgrade Safety (v2.8.0 · E11)

Mỗi mục: điều spec nói → bằng chứng → việc đã làm. Trả lời ở dòng **Research:** (`accepted` /
`rejected` + lý do). Tối đa hai vòng; điều phối chốt phần còn lại.

## Vòng 1 — implementer (2026-12-25)

### A. Sai, đã làm khác

**C1 — `helm rollback` không nhận `--set`** (design §4.4). `helm rollback --help` chỉ có cờ về chờ,
lịch sử và timeout; nó khôi phục values cũ, tức bước migration cũ. *Đã làm:* docs dùng `helm upgrade
--version 2.6.0 … --set migrations.mode=none`. Đã render chart 2.6.0 bằng `helm template`: không
còn initContainer hay Job migration. Chưa chạy trên cluster.
**Research:**

**C2 — Mốc là 2.6.x, không phải 2.7.x; bỏ `runnerToleratesNewerSchema`** (Req 4.6, 6.4, 7.3; design
§3.3, §4.4, §6.2). Theo O2 bản sửa nằm trong 2.7.0, nên Baseline đầu tiên đã có nó. *Đã làm:*
`apply` của Baseline phải thoát 0, không có cờ; docs ghi "2.6.x trở về trước". Hệ quả: nếu 2.7.0
phát hành **thiếu** slice 3 thì chiều A đỏ ngay ở migration mới đầu tiên. Đó là kết quả đúng.
**Research:**

**C3 — Không dời Baseline trong commit phát hành** (design §9, tasks 7.4–7.5). Lúc đó tag chưa có,
nên bước compat không fetch được ref; và khoảng migration của manifest thành rỗng.
*Đã làm:* `pnpm db:release-baseline <x.y.z>` chạy **sau** tag và đọc journal cùng file SQL tại tag,
nên chạy muộn vẫn đúng. Quên chạy thì `pnpm db:check` đỏ khi có migration mới.
**Research:**

**C4 — Không tính lại manifest của bản đã phát hành** (tasks 7.6). `docs:build` sinh lại
`releases.json` từ `main`. Với Baseline 2.7.0, tính lại sẽ đổi `migrationWarning` của 2.7.0 từ `true`
thành `false`, trong khi 2.7.0 có migration. *Đã làm:* chỉ tính khi version đổi hoặc khi gọi
`pnpm db:release-manifest`.
**Research:**

**C5 — Gợi ý `NOT VALID` sai** (design §3.5). Constraint `NOT VALID` bỏ qua dòng cũ nhưng vẫn kiểm
mọi lần ghi mới, tức đúng những lần ghi của bản trước. *Đã làm:* gợi ý nói rõ nó không giúp gì.
**Research:**

**C6 — Luật unique index mâu thuẫn với kết quả mong đợi cho `0096`** (design §3.2, §3.6). Khoá đó
có `site_id` là cột có sẵn. *Đã làm:* đủ điều kiện khi khoá có ít nhất một cột mới, nullable, không
DEFAULT, và index không `NULLS NOT DISTINCT`: bản trước để cột đó NULL nên không đụng nhau. Cột mới
**có** DEFAULT thì không an toàn, vì mọi dòng của bản trước nhận cùng một giá trị.
**Research:**

**C7 — `0024` không phải `DATA_REWRITE`** (design §3.6). `UPDATE` của nó chỉ ghi một cột thêm ngay
trong file đó; bản trước không đọc cột này.
**Research:**

**C8 — Drift là 77 constraint, không phải 81** (design §5.3, B360). Đo lại: 72 khoá ngoại, 4 khoá
chính, 1 unique. `lumibase_retrieval_chunks` hiện thành ba dòng "not created" trên server không có
pgvector; ledger viết cho server như vậy, giống CI.
**Research:**

**C9 — `git fetch --depth` cắt cụt lịch sử** (design §6.3), cả ở clone đầy đủ lẫn ở clone nông khi
commit đã có sẵn (đã xảy ra với chính clone của implementer). *Đã làm:* chỉ fetch khi thiếu commit,
và chỉ dùng `--depth 1` khi clone đã nông. Có test.
**Research:**

### B. Chặt hơn spec

**C10 — "Có sẵn" nghĩa là Baseline có**, tính trên mọi migration chưa phát hành, không phải trong
cùng file (Req 1.6). Bảng tạo ở `0098` rồi sửa ở `0099` không ảnh hưởng bản trước. Ngược lại,
`IF NOT EXISTS` trên một đối tượng đã biết không làm nó thành "mới".
**Research:**

**C11 — `SELECT` không được phép** (design §3.4 mục 7 để ngỏ). `SELECT` trần là đường
gọi một function chứa DDL; migration nào cần thì xin Exception. `SET` chỉ nhận timeout và `client_min_messages`.
Index có biểu thức cast bị báo, vì cast lỗi làm hỏng lần ghi của bản trước.
**Research:**

**C12 — Luật mới `FK_BLOCKS_DELETE`.** Bảng mới có khoá ngoại tới bảng có sẵn mà không
`ON DELETE CASCADE`/`SET NULL`: bản trước xoá dòng cha mà không biết bảng con, và lệnh xoá lỗi.
Lịch sử có đúng một ca (`0003`).
**Research:**

**C13 — `db:snapshot:check` so nội dung**, không gọi `generateMigration` để quyết định.
`generateMigration` có thể hỏi tương tác khi nghi là đổi tên, tức treo trong CI.
**Research:**

### C. Giả định đã kiểm

| Giả định | Kết quả |
|---|---|
| §4.2: `apply` với `MIGRATE_TARGET` thấp hơn schema lỗi trên code cũ | **Đúng.** Ca mới thoát 1 trên code cũ, 0 sau khi sửa |
| §5.1: `drizzle-kit generate` thật không thấy thay đổi | **Đúng.** Có test |
| §5.3: `.nullsFirst()` có trong API | **Đúng.** D7 đã rút khỏi ledger |
| §7: đường Cloudflare parse bằng Zod, lỗi thì retry rồi DLQ | **Đúng** (`apps/cms/src/cloudflare-content-queue.ts`, `drain`). Schema là `z.object`, nên trường lạ bị **bỏ im lặng** |
| B369: schema đó thiếu `l10n` | **Đúng, là bug có sẵn.** `searchIndexData` không khai `l10n` trong khi `item-service.ts:3643` gửi nó; trên Workers tài liệu tìm kiếm mất phần theo ngôn ngữ. `satisfies` không bắt được vì trường là tuỳ chọn. Ngoài phạm vi E11, ghi ở B369 |
| §7: Workers có leader lock cho cron | **Không có** (`apps/cms/src/cloudflare-cron-parity.ts:14`); Docker có |

### D. Cần điều phối biết

**C14 — Test journal đòi số liên tục.** `0099` mà không có `0098` thì đỏ. Đề xuất: E10 lấy `0098`,
E13 lấy `0099`; bên merge sau đánh số lại. Không nới test.
**Điều phối:**

**C15 — Sau khi rollback app, nút Upgrade không nâng lại được.** Preflight có check
`migrations-applied`, và check này sai khi database đi trước. Hành vi có sẵn từ trước E11. Docs nói
phải nâng bằng tay; ghi backlog cùng B365.
**Điều phối:**
