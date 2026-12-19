# LumiBase — v3.0.0 Release Criteria (exit checklist)

> Đây là điều kiện thoát cho **release major v3.0.0**, cùng vai trò với `.kiro/steering/v1-release-criteria.md` (bản lưu trữ của v1.0.0, dùng làm template). Khác với `definition-of-done.md` (áp cho **từng feature**), file này áp cho cả release. Chưa tick đủ mục **BẮT BUỘC** thì chưa tag v3.0.0. Chính sách semver, public surface, deprecation và support window vẫn theo mục 6 của file v1 và `docs/en/contributing/versioning-policy.md`.
>
> Trạng thái: khung mới, tạo 2026-12-20 khi `origin/main` ở `2.5.x` (tag mới nhất `v2.5.1`). Các phần 1–5 chưa được soạn (TODO). Chỉ mục "Chuyển từ v1" có nội dung.

## Chuyển từ v1

Ba ô của `v1-release-criteria.md` mục 7 chưa xong sau v1.0.0. Rà lại trên `origin/main` ngày 2026-12-20, cả ba vẫn mở. Giữ mức như file v1: **Nên có, không chặn tag (ghi rõ nếu bỏ qua)**.

- [ ] Performance baseline: đo p95 latency các endpoint nóng trên cả hai runtime, lưu số làm mốc so sánh cho các bản sau.
  — 2026-12-20: chỉ có Docker. `perf-k6.yml` chạy với `BASE_URL: http://127.0.0.1:1989`, và run đầy đủ ban đêm chỉ chạy khi biến repo `PERF_K6_FULL_RUN` = `true`. Chưa có số p95 nào lưu lại cho Cloudflare Workers. Liên quan: `.kiro/steering/out-of-scope-backlog.md` B98 (`open`, "repeat on Cloudflare staging").
- [ ] Load test cơ bản sau khi có rate limiting — xác nhận limit đúng ngưỡng thiết kế.
  — 2026-12-20: `apps/cms/k6/login-brute-force.js` chỉ kiểm IP block của `/api/v1/auth/login`. Chưa có kịch bản k6 nào kiểm ngưỡng của `withRateLimit()` per-user/per-endpoint; các script load (`perf-k6.yml`, `k6/baseline/run.sh`, `load-penetration.js`) còn tắt limiter (`LUMIBASE_DELIVER_RATE_LIMIT=0`, `LUMIBASE_RATE_LIMIT_DISABLED=true`).
- [ ] `docs/en/DEPLOYMENT-CHECKLIST.md` chạy thử end-to-end bởi người KHÔNG phải tác giả, ghi lại chỗ vướng.
  — 2026-12-20: không có bản ghi chạy thử nào.

## 1. Security — BẮT BUỘC

TODO

## 2. Scope freeze — BẮT BUỘC

TODO

## 3. Quality gates — BẮT BUỘC

TODO

## 4. Upgrade path & data — BẮT BUỘC

TODO

## 5. Docs & release mechanics — BẮT BUỘC

TODO
