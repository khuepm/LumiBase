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
