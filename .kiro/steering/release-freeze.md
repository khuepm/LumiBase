# Release freeze — khoá epic và tính năng mới trên `main`

> Quyết định của owner (khuepm) ngày 2026-11-20, áp dụng lần đầu cho v2.2.0 (#890).
> Từ 2026-11-29 đang áp dụng cho **v2.3.0** (theo dõi ở #1058), phạm vi chỉ gồm
> epic #667, #677, #678 và #1038. Cấu hình máy đọc: `.github/release-freeze.json`.
> Guard CI: `.github/workflows/release-freeze.yml` → `scripts/check-release-freeze.mjs`.

## Vì sao

`main` đã nhận nhiều epic hơn phạm vi #890 chọn cho v2.2.0 (phần dở của #667,
#668, #670, #671, cùng landing #885). Mỗi epic merge thêm lại kéo theo migration
mới, đánh số lại Setup Impact và vòng review mới, nên bản release không bao giờ
đứng yên đủ lâu để qua cổng GO. Từ giờ tới khi tag v2.2.0, việc duy nhất trên
`main` là **hoàn thiện phiên bản này**.

## Quy tắc

Khi `.github/release-freeze.json` có `"active": true`:

| PR vào `main` | Được merge? |
|---|---|
| `fix`, `perf`, `test`, `docs`, `chore`, `ci`, `build`, `revert` | Có |
| `chore(release)` / `release(...)` của chính phiên bản đang khoá | Có |
| `security(...)` hoặc `fix(security...)` | Có — **ngoại lệ bảo mật** |
| Có label `security` (owner gắn) | Có — ngoại lệ, kể cả khi tiêu đề là loại khác |
| `feat`, `refactor` và mọi loại không có trong danh sách trên | **Không** |
| Nhánh `epic/*` hoặc `release(epic #N)` của epic có trong `allowedEpics` | Có — đây là phạm vi của bản release |
| Nhánh `epic/*`, hoặc `release(epic …)` (PR giữ chỗ của epic) của epic khác | **Không** |
| Thay đổi phá vỡ (`type!:`) | **Không** — trừ khi có label `security` |
| Tiêu đề không theo conventional commit | **Không** (không phân loại được thì chặn) |

Chi tiết:

1. **Ngoại lệ bảo mật là sửa lỗi, không phải tính năng.** `feat(security)` vẫn bị
   chặn; lỗ hổng cần vá thì đặt tiêu đề `fix(security): …` hoặc `security(…): …`.
   Bản vá vẫn phải qua reviewer độc lập và DoD như mọi PR (`lane-process.md`).
2. **`fix` chỉ dùng cho lỗi thật** của thứ đã có trên `main`. Đặt tiêu đề `fix`
   cho việc thực chất là tính năng mới (hoặc để "làm nốt" một issue con chưa có
   trên `main`) là vi phạm freeze, dù guard không bắt được — reviewer từ chối.
3. **Công việc epic không dừng, chỉ không vào `main`.** Feature PR tiếp tục merge
   vào nhánh `epic/<số>-<tên>`; PR `release(epic #…)` tương ứng giữ nguyên trạng
   thái hold. Chúng được merge sau khi freeze được gỡ.
4. **Không đánh số migration mới trên `main`** trong thời gian freeze, trừ khi bản
   vá bảo mật hoặc bản sửa lỗi bắt buộc cần migration.
5. Guard đọc cấu hình và script từ **nhánh base**, nên một PR không tự gỡ freeze
   cho chính nó được.

## Phạm vi v2.2.0 đã có trên `main`

Không thêm phạm vi. Những issue con chưa xong của các epic đã nằm trên `main`
được để ở phiên bản sau, không "chạy nước rút" để làm cho kịp:

- #667: #684 page composer, phần Studio của #682.
- #668: #685, #686, #691, #694.
- #670: #704 TUS.
- #671: #709, #710, #711, #716.
- #675: #867. #677: #758.
- #869: phần còn lại sau F01 (#888, #895–#898). #888 là điều kiện của #890: nếu cần
  cho cổng GO thì owner gắn label ngoại lệ rõ ràng, ghi lý do trên #890.

## Phạm vi epic của một bản release (`allowedEpics`)

Bản minor chỉ nhận vài epic **đã làm xong trên nhánh epic**, để kiểm thử được trọn
vẹn. Danh sách nằm trong `allowedEpics` (số issue epic) của
`.github/release-freeze.json`. Guard nhận ra epic qua tên nhánh `epic/<N>-…` hoặc
tiêu đề `release(epic #N)`. Epic trong danh sách được merge (trừ khi là thay đổi
phá vỡ mà không có label `security`); mọi epic khác vẫn bị chặn. `allowedEpics`
không mở `main` cho `feat` lẻ.

v2.3.0: `allowedEpics: [667, 677, 678, 1038]`. Lý do chọn và GO gate ở #1058; #1038 (lỗi và hai feature nhỏ tìm thấy khi test sản phẩm: role Owner khi mời, tự xoá tài khoản) được thêm theo quyết định của owner ngày 2026-11-29. #678 (Personalisation, A/B testing & commerce adapters: A/B tests #763, adapter Medusa/Shopify #764) được thêm theo quyết định của owner ngày 2026-11-29.

v2.4.0: `allowedEpics: [670, 900, 668, 671]`. Owner chọn bốn epic ngày 2026-12-01 (nhiều hơn mức 2–3 thường lệ, theo quyết định của owner); cả bốn đã code xong trên nhánh epic. Scope, thứ tự merge, số migration đặt trước và GO gate ở #1089.

v2.5.0: `allowedEpics: [672, 853, 869, 854]`. Owner chọn bốn epic ngày 2026-12-07; cả bốn đã code xong trên nhánh epic, phần còn mở của từng epic ghi trong #1139. Scope, thứ tự merge (#869 → #672 → #853 → #854), số migration đặt trước (`0058`–`0069`) và GO gate ở #1139.

Ngày 2026-12-10 owner mở rộng scope v2.5.0 trước khi tag: thêm epic #1027 (Governed Retrieval, #1099) vào `allowedEpics`, và nhận vào v2.5.0 mọi PR đang mở lúc đó, kể cả hai PR guard chặn theo loại: #1156 (`feat`, chữ ký lai cho bundle extension, ADR-017) và #1003 (`chore(shell)!`, bỏ desktop shell khỏi repo này). Hai PR này merge theo quyết định của owner, không phải tiền lệ cho `feat` lẻ trong freeze.

Ngày 2026-12-13 owner mở rộng scope v2.5.0 lần nữa trước khi tag: thêm ba epic đã code xong trên nhánh epic vào `allowedEpics`: #1110 (database resolver seam, PR #1210), #1183 (Bloom membership filter, PR #1211) và #1202 (LumiBase Identity: identity pools cùng A02–A05, nhánh `epic/1202-identity-pools`). Core không có issue epic chung cho Identity nên dùng #1202 làm số epic. Một bản vá bảo mật chưa công khai cũng phát hành cùng v2.5.0 và phải vào `main` trước khi tag.

## Gỡ freeze

Owner (hoặc release owner) gỡ freeze **sau khi** tag phiên bản đang khoá, bằng một PR
`chore(release): lift vX.Y.Z freeze` đặt `"active": false`. Chuyển thẳng sang bản kế
tiếp thì đổi `version`, `since`, `tracking` và `allowedEpics` trong cùng PR.

v2.2.0 không được tag: version 2.2.0 nằm trên `main` nhưng chưa từng publish, bộ tính năng của nó ship lần đầu ở v2.2.1 (sau đó v2.2.2). Freeze chuyển sang v2.3.0 ngày 2026-11-29.

Freeze chuyển từ v2.3.0 sang v2.4.0 ngày 2026-12-01, sau khi tag v2.3.0 và v2.3.1 (v2.3.1 ship #678 và phần đầu của #1038; #1067 merge vào `main` ngày 2026-11-30, ship ở v2.4.0).

Freeze v2.4.0 được gỡ ngày 2026-12-07, sau khi tag v2.4.0. Cùng ngày, freeze mới cho v2.5.0 được bật (#1139).

Freeze v2.5.0 được gỡ ngày 2026-12-13, sau khi tag v2.5.0 (`"active": false`); tám epic #869, #672, #853, #854, #1027, #1110, #1183, #1202 đã ship. Chưa chọn bản kế tiếp; khi mở freeze mới, đặt lại `active`, `version`, `since`, `tracking` và `allowedEpics`.

Muốn guard thật sự chặn merge: owner thêm check `release-freeze` vào required
status checks trong branch protection của `main`.
