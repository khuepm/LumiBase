# Kế hoạch 18 sprint — 2026-12-27 → 2027-04-01

> Lập ngày 2026-12-26, trên `main` `6a252831e` (version 2.6.1, tag `v2.6.1`).
> Thay cho `sprint-plan-2026-11.md`. File cũ giữ lại để đối chiếu.
> Mỗi sprint dài 3–7 ngày lịch và có ít nhất một epic. Ngày là mục tiêu để xếp
> thứ tự, không phải cam kết: release vẫn theo cổng chất lượng và GO của release owner.
>
> Nguồn:
> - rà lại toàn bộ epic (đã đóng và đang mở) và các PR đang mở ngày 2026-12-26;
> - danh sách 20 epic trong `.kiro/specs/v2.7.0-portfolio/portfolio.md` (E01–E20, nằm trên PR #1348, chưa lên `main`);
> - trạng thái các session Claude khác đang làm cùng việc.
>
> Velocity vẫn **chưa đo**. Từ 2026-11-19 tới nay đã ra 12 version (v2.2.0 → v2.6.1).
> Nhiều epic cỡ L xong trong 1–2 ngày khi chạy song song nhiều session, nhưng mỗi
> lần như vậy lại để lại lỗ hổng xác minh (mục 1). Kế hoạch này vì thế dành chỗ
> trong mỗi sprint cho việc xác minh, không chỉ cho code mới.

## 0. Hiện trạng tóm tắt

| Nhóm | Epic |
|---|---|
| Đã ship và đóng | #667, #668, #669, #670, #671, #673, #674, #675, #676, #677, #361, #363, #364, #854 (dark), #869, #900, #1164, #1256 |
| Đã ship nhưng issue còn mở | #853 (dark, v2.5.0; còn 4 cổng thủ công), #672 (còn #718, #724), #678 (xong hết), #985 (còn 1 ô advisory), #1027 (chờ owner duyệt R06), #362 (còn #352 staging), #331 (#454, #455 đã làm từ #481) |
| Có PR vào `main`, chưa merge | #870 Forms (#1353, đang conflict), #872 Multi-region (#1352), #1254 Data sync (#1255), và PR gộp "v2.7.0" #1348 (639 file, 8 chủ đề, chưa ai review) |
| Chưa bắt đầu trên GitHub | #643 Marketplace: M01–M07 có code dở trong một worktree local, chưa push |

## 1. Lỗ hổng trong các epic đã đóng

Mọi slice con của các epic đã đóng đều có code trên `main`. Lỗ hổng nằm ở ba chỗ:
- việc được ghi "để sau" mà **không có issue nào theo dõi**;
- tính năng ship `dark` nhưng không có đường bật;
- những thứ chưa từng được chạy thật.

### 1a. Lỗ hổng chưa có issue theo dõi (issue tạo ngày 2026-12-26: #1359–#1367)

| # | Epic | Lỗ hổng | Bằng chứng |
|---|---|---|---|
| G1 (#1359) | #869 | Kênh "bật bằng lệnh" (signed manifest) **chưa từng chạy**. Các bước của owner trong #897 (environment `release-manifest`, khoá ký offline, secrets) chưa làm, nhưng #897 đã đóng. Vì vậy #854 co-editing và #853 environments không có đường bật nào ngoài env var. | `release-manifest.yml`: 0 lần chạy; flag `co-editing` là `stage: 'dark'` (`release-flags/registry.ts:84`) |
| G2 (#1360) | #677 | Template Next.js của `create-lumibase` còn ở `next ^15.5.4`. Policy ghi phải lên Next 16 **trước 2027-01-31**. | `templates/nextjs/package.json.hbs:19`; `docs/en/contributing/supported-runtimes.md:149` |
| G3 (#1361) | #676 | OpenAPI trả schema rỗng `{}` cho `geopoint`, `blocks`, `richtext` và datetime có timezone. DSL quyền chưa có `_near` / `_within_bbox` (chưa xác minh bằng code). | `apps/cms/src/services/openapi/field-schema.ts` |
| G4 (#1362) | #1164 | Sáu hạng mục hoãn chỉ ghi trong docs, không có issue hay dòng backlog: tool MCP cho language registry, XLIFF, badge độ đầy đủ, trạng thái dịch trong block, translation mode chỉ cho string, export thiếu `locale`. Epic hứa đóng B26 nhưng B26 vẫn mở. | `docs/en/features/translations-i18n.md` §7 |
| G5 (#1363) | #361 | Chưa có issue cho các phần hoãn trong #1288: `resourcesListChanged`, `resourceSubscriptions`, và server stdio vẫn dùng protocol cũ. | #1288 |
| G6 (#1364) | #363 | Chưa ai kiểm: hai container CMS sau load balancer, masking của `SiteRoom` trong workerd, SSE sau proxy hoặc trên Workers, k6. | #1298 mục "Not verified" |
| G7 (#1365) | #670 | Video pipeline chưa từng chạy với provider thật (Mux, Cloudflare Stream). | closing comment #871 |
| G8 (#1366) | #900 | BT09-AC07 còn "pending sign-off". E2E chỉ chạy với API giả. Chưa rõ lock cài template có chặn các lệnh ghi schema thường không. | `.kiro/specs/backend-templates/evidence.md:66,73,112,114`; `installer.ts:212` |
| G9 (#1367) | #669 | Editor chưa hiện preview cho thẻ nhúng (được ghi là follow-up), không có issue. | comment release 2026-11-17 |

### 1b. Có issue nhưng sổ sách sai

- **Đóng được vì đã xong** (#454, #455 cần xác minh lại trước khi đóng):
  - #678 (cả ba slice đã ship ở v2.3.1)
  - #891 (tracker v2.3, lỗi thời)
  - #889 (cổng v2.2)
  - #887, #888 (đã ship qua #895, #896)
  - #1032 (R05, không cần nữa vì Gate A đã qua)
  - #454, #455 (đã làm trong #481)
- **Chưa đóng:** #724 (code ActivityPub đã có trên `main` nhưng chưa thử với một server Mastodon thật). Body của #1254 chưa tick được vì PR #1255 chưa merge.
- **Đóng PR lỗi thời:** #1344 (bump lên v2.5.2, trong khi `main` đã ở 2.6.1).
- **Ô của #892 cần tick:** `@lumibase/mcp-server` 2.6.0 đã publish nhưng ô "publish" chưa tick.
- **Checkbox trong body epic chưa tick** dù code đã ship: #669, #670, #668, #671, #900, #667, #674, #676, #677, #853, #672. #900 không có danh sách sub-issue.
- **Epic đã đóng nhưng con vẫn mở:**
  - #674: #734 (image cứng hoá) và B210 còn mở.
  - #363: phần còn lại của #1317 còn mở.

## 2. Session khác đang làm cùng việc

Không merge hay đổi nhánh nào dưới đây từ một session khác khi chưa có câu trả lời cho các câu hỏi đang chờ.

| Session | Đang giữ | Đang chờ owner |
|---|---|---|
| "Kiểm tra bảo mật API và MCP" (bộ điều phối `security-review-2`, có task hẹn giờ) | #1348, #1349, #1352, #1353, #1355 | Merge #1355 và #1349. Chốt `/health` báo replica hỏng sau khoảng 9 s (#1352). Cho gộp `main` vào #1353. Có chép forms từ #1353 sang #1348 không. |
| "Danh sách 20 epic tiếp theo" | đã đóng 20 issue, review #1352/#1353 | Có cập nhật `epic/870-forms` theo `main` và đổi migration sang `0095` không |
| "Advisory GHSA-p6gw-q266-6698 test" (**đang chạy**) | `ai-harness.ts`, `reviewer-service.ts` (thêm `requiresHumanDecision`) | Có viết bản sửa ở local luôn không; chồng lên E02 |
| "Epic audit follow-ups" | PR #1351 | CI chưa đọc |
| "Marketplace core M01–M07", "Studio UI #678" | worktree local trên máy Mac, chưa push | — |
| "Identity editions" (repo enterprise) | 14 commit local | Có đổi author 10 commit sang khuepm không |

**Push chưa rõ nguồn:** hôm nay có commit đẩy lên `epic/data-sync-ux` (#1255) và `feature/charming-goldberg-czm3qa` (#1348) mà không session nào nhận.

## 3. Quyết định cần chốt trước Sprint 1

1. **Bản Forms nào được giữ — ĐÃ CHỐT (owner, 2026-12-26): giữ `epic/870-forms` (#1353).** Bỏ bản sao E07 trong #1348.
2. **Tách #1348 — ĐÃ CHỐT (owner, 2026-12-26): tách theo epic** (E01, E02, E03, E06, E11, E16, E21) thành các PR riêng và bỏ version 2.7.0 khỏi PR này.
3. **Thứ tự migration** (`main` đang ở `0094`). Đề xuất: `0095` #1355 (bảo mật) → `0096` #1349 → `0097`–`0098` #1353 forms → các PR tách từ #1348 lấy số kế tiếp, theo thứ tự merge. Số chỉ chốt lúc merge.
4. **Năm quyết định owner ghi trong portfolio §3.5:**
   - người ký security review cho Forms;
   - TTL của approval, và approval cũ có hết hạn hồi tố không;
   - reviewer agent có được duyệt skill never-autonomous không;
   - agent có được đề xuất bật `agent-review` / `veto-window` không;
   - có thêm loại credential mới cho E03 không.
5. **Thêm vào Sprint 1 không:** việc của owner trong G1 (tạo khoá ký và environment `release-manifest`).

## 4. Tổng quan

| # | Ngày | Dài | Epic | Mốc |
|---|---|---|---|---|
| 1 | 27–29/12 | 3 | #870 Forms (E07), #1254 Data sync (E09) | |
| 2 | 30/12–02/01 | 4 | #872 Multi-region (E08) | **v2.7.0** |
| 3 | 03–07/01 | 5 | E02 approval-integrity | |
| 4 | 08–12/01 | 5 | E01 feature-lifecycle, E03 agent-run-contract (#1116) | |
| 5 | 13–16/01 | 4 | E06 flows-reliability, E16 search-index-integrity, E11 rolling-upgrade-safety | **v2.8.0** |
| 6 | 17–21/01 | 5 | E04 governed-mcp-parity, #892 MCP GO | |
| 7 | 22–26/01 | 5 | E19 environments-ga (#853, #854, G1) | **v2.9.0** |
| 8 | 27–31/01 | 5 | E13 content-integrity-v2 (#985), E12 rls-backstop-coverage | |
| 9 | 01–05/02 | 5 | E05 studio-surfaces, E10 site-doctor | **v2.10.0** |
| 10 | 06–12/02 | 7 | E20 #643 Marketplace M01–M07 | |
| 11 | 13–19/02 | 7 | E20 #643 Marketplace M08–M18, #1195 | **v2.11.0** |
| 12 | 20–26/02 | 7 | E18 hosted-auth-pages (#1250) | |
| 13 | 27/02–05/03 | 7 | #1113 entitlements (identity editions) | **v2.12.0** |
| 14 | 06–12/03 | 7 | E15 migration-adapters (#893): Strapi, Sanity | |
| 15 | 13–17/03 | 5 | E15 WordPress, E14 template-upgrades (#910) | |
| 16 | 18–24/03 | 7 | E14 hoàn thiện, E17 graphql-persisted-queries | **v2.13.0** |
| 17 | 25–27/03 | 3 | #331 must-install, #675 follow-ups (#1343, #734) | |
| 18 | 28/03–01/04 | 5 | #1027 R06, #362 previews GA (#352), #1164 deferrals | **v2.14.0** |

Thứ tự này dựa trên ba nguyên tắc:
- việc đã có code và đang mục dần đi trước (S1–S2);
- an toàn của agent đi trước việc giao thêm quyền cho agent (E02 trước E01);
- việc cần quyết định hoặc hạ tầng của owner (khoá ký, staging, provider thật) được xếp vào sprint có thời gian chuẩn bị (S7, S12, S18).

## 5. Chi tiết từng sprint

### Sprint 1 — 27–29/12 (3 ngày) — dọn hàng đợi, Forms, Data sync
- **Epic:** #870 Forms (E07), #1254 Data sync (E09).
- **Việc:**
  - Chốt các quyết định ở mục 3.
  - Merge PR bảo mật #1355, rồi #1349.
  - Merge các PR nhỏ đã xanh: #1354, #1351, #1342, #1319.
  - #1353: gộp `main` vào, đánh lại số migration, review lại trên head mới (bản approve hiện có là của SHA cũ).
  - #1255: cần review lần đầu.
  - Đóng các issue và PR lỗi thời ở mục 1b.
  - Tạo issue cho G1–G9.
- **Xong khi:** Forms và Data sync lên `main`, chạy sau flag; không còn PR lỗi thời.

### Sprint 2 — 30/12–02/01 (4 ngày) — Multi-region, phát hành v2.7.0
- **Epic:** #872 Multi-region (E08).
- **Việc:**
  - #1352: xử lý finding Major (ISR refetch của principal khác cache nội dung cũ từ replica) và review lại trên head mới.
  - G2: chuyển template Next.js lên Next 16 (hạn 31/01).
  - Cắt v2.7.0 gồm Forms, Multi-region, Data sync và các bản sửa CDC/marketplace.
- **Xong khi:** cổng GO của v2.7.0 có bằng chứng; benchmark read replica (#932) chạy trên replica thật hoặc ghi rõ là chưa chạy.

### Sprint 3 — 03–07/01 (5 ngày) — Cổng duyệt đáng tin
- **Epic:** E02 approval-integrity (tách từ #1348).
- **Việc:**
  - approval hết hạn sau TTL;
  - reviewer agent không duyệt được skill never-autonomous;
  - #1356: bằng chứng promotion phải theo đúng capability;
  - #1357: reviewer seam;
  - gộp bản sửa của session GHSA-p6gw (`requiresHumanDecision`);
  - #1250 mục 15 (forward client-IP tin cậy, đang là launch blocker).
- **Xong khi:** test chứng minh không đường nào cho một agent tự duyệt skill `schema:write` hoặc `delete*`.

### Sprint 4 — 08–12/01 (5 ngày) — Agent vận hành tính năng
- **Epic:** E01 feature-lifecycle, E03 agent-run-contract (#1116).
- **Việc:** feature catalog, preflight, agent đề xuất bật/rollback một flag (Forms là ca thử đầu tiên), hợp đồng run cho orchestrator bên ngoài.
- **Xong khi:** một orchestrator bên ngoài giao việc và đọc kết quả mà không cần token admin.

### Sprint 5 — 13–16/01 (4 ngày) — Độ tin cậy, phát hành v2.8.0
- **Epic:** E06 flows-reliability, E16 search-index-integrity, E11 rolling-upgrade-safety (kèm E21 release-hardening từ #1348).
- **Việc:**
  - Send Mail của flow gửi thật, nhánh NO chạy được, flow có revision.
  - Search không trả bản ghi đã xoá hoặc đã mất quyền.
  - Image N chạy được trên schema N-1.
  - G3: thêm mapping OpenAPI cho các field type mới.
- **Xong khi:** cổng GO của v2.8.0; ghi chú nâng cấp nêu việc reindex và lên lịch lại release.

### Sprint 6 — 17–21/01 (5 ngày) — MCP qua harness
- **Epic:** E04 governed-mcp-parity (B70), #892.
- **Việc:**
  - Mọi mutation qua stdio đi qua harness; tách 2–3 cụm tool.
  - Ma trận client thật cho #892: OAuth với IdP thật, refresh, reconnect, so HTTP với stdio.
  - G5.
- **Xong khi:** đóng #892 với bằng chứng client thật.

### Sprint 7 — 22–26/01 (5 ngày) — Đưa tính năng dark ra GA, phát hành v2.9.0
- **Epic:** E19 environments-ga (#853, #854).
- **Việc:**
  - G1: chạy kênh manifest có ký lần đầu (cần khoá của owner).
  - Bốn cổng thủ công của #853: Node 24, shell lưu item và xử lý 412, fork 50k item trên Docker và Workers, kiểm UI xung đột bằng bàn phím và theme.
  - Thử co-editing trong Tauri.
  - G6: hai container sau load balancer, SSE sau proxy.
- **Xong khi:** `content-environments` và `co-editing` được bật bằng manifest trên staging; đóng #853.

### Sprint 8 — 27–31/01 (5 ngày) — Toàn vẹn nội dung và RLS
- **Epic:** E13 content-integrity-v2 (phần còn lại của #985, #1206), E12 rls-backstop-coverage (B127).
- **Việc:** mục advisory và CVE của #985; RLS phủ mọi bảng có `site_id`; #734 image cứng hoá và B210.
- **Xong khi:** đóng #985; test liệt kê mọi bảng có `site_id` mà thiếu policy thì fail.

### Sprint 9 — 01–05/02 (5 ngày) — Màn hình Studio, phát hành v2.10.0
- **Epic:** E05 studio-surfaces, E10 site-doctor.
- **Việc:**
  - Màn hình cho các API đã ship nhưng chưa có UI.
  - Push và hoàn thiện công việc Studio UI của #678 đang nằm trong worktree local.
  - Chẩn đoán cấu hình theo site.
  - G9: preview thẻ nhúng trong rich text.
- **Xong khi:** mỗi màn hình mới có story, test a11y và docs song ngữ.

### Sprint 10 — 06–12/02 (7 ngày) — Marketplace, xuất bản
- **Epic:** E20 #643 (M01–M07).
- **Việc:**
  - Lấy code M01–M07 từ worktree local (hoặc làm lại).
  - Dựng lại hai nhánh `claude/r3-…` và `claude/r5-…` (chậm hơn `main` 701 commit).
  - #1120.
- **Xong khi:** `lumibase-ext publish` đẩy được extension lên catalog công khai; bundle được xác minh lại lúc cài.

### Sprint 11 — 13–19/02 (7 ngày) — Marketplace, extension chính thức, phát hành v2.11.0
- **Epic:** E20 #643 (M08–M18).
- **Việc:**
  - #1195: 13 lỗ hổng production; API host cho bundle UI đang chặn.
  - Extension chính thức phát hành từ repo riêng.
  - Định giá: thanh toán thật (M19, M20) vẫn để post-v1.
- **Xong khi:** extension chính thức tự cài trên production.

### Sprint 12 — 20–26/02 (7 ngày) — Đăng nhập hosted cho end user
- **Epic:** E18 hosted-auth-pages (#1250).
- **Việc:** chọn OIDC provider (quyết định của owner); trang đăng nhập/đăng ký hosted; API cho gateway bên ngoài.
- **Xong khi:** một frontend bên ngoài đăng nhập end user mà không cần token staff.

### Sprint 13 — 27/02–05/03 (7 ngày) — Entitlements, phát hành v2.12.0
- **Epic:** #1113 (gói, MAU, quota theo số lượng).
- **Việc:** kiểm entitlement cho số site, member, hostname, upload, agent run; phối hợp với nhánh identity editions ở repo enterprise.
- **Xong khi:** vượt quota trả lỗi có mã rõ ràng; MAU ghi nhận từ một lần đăng nhập thật.

### Sprint 14 — 06–12/03 (7 ngày) — Migration adapter, phần 1
- **Epic:** E15 #893.
- **Việc:** adapter Strapi và Sanity, chạy trên bản export thật.
- **Xong khi:** nhập một bản export mẫu của mỗi nguồn, kiểm theo field.

### Sprint 15 — 13–17/03 (5 ngày) — WordPress, template upgrades
- **Epic:** E15 (WordPress), E14 #910.
- **Việc:** adapter WordPress; three-way diff cho template đã cài; G8 (lock cài template so với ghi schema thường, E2E với CMS thật).
- **Xong khi:** đóng #893; upgrade một template có xung đột hiển thị đúng diff.

### Sprint 16 — 18–24/03 (7 ngày) — GraphQL an toàn, phát hành v2.13.0
- **Epic:** E14 hoàn thiện, E17 graphql-persisted-queries (B265, B266).
- **Việc:** allow-list persisted query và ngân sách chi phí cho GraphQL ẩn danh; B262–B264.
- **Xong khi:** đóng #910; query ẩn danh ngoài allow-list bị từ chối khi bật chế độ này.

### Sprint 17 — 25–27/03 (3 ngày) — Cài đặt và deploy
- **Epic:** #331, follow-up của #675.
- **Việc:** #1271 (cần gộp `main` vào), #448, #333; #1343 nút deploy Cloudflare và Railway.
- **Xong khi:** đóng #331.

### Sprint 18 — 28/03–01/04 (5 ngày) — Retrieval, preview environments, ngôn ngữ, phát hành v2.14.0
- **Epic:** #1027, #362, #1164 deferrals.
- **Việc:**
  - Owner duyệt R06 (#1033), đóng B180.
  - #352: chạy 8 bước staging với `LUMIBASE_DB_RLS=enforce` rồi bật mặc định.
  - G4: XLIFF, tool MCP cho ngôn ngữ, đóng B26.
  - G7: video với provider thật.
- **Xong khi:** đóng #1027 và #362.

## 6. Chưa xếp

- #763 và các phần tiếp theo của personalisation.
- Thanh toán thật cho marketplace (#662, #663) và dashboard publisher (#658).
- #765–#767 GitOps cho nhà cung cấp khác.
- #1109: version cho các contract seam.
- #934 picomatch: chờ upstream.
