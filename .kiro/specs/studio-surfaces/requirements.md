# Requirements Document — Studio surfaces (E05, v2.8.0)

## Introduction

Năm module của CMS đã phát hành từ v2.6.0 nhưng người dùng Studio không dùng được nếu không gọi
API bằng tay: personalisation (#762), A/B experiments (#763), commerce adapters (#764), Figma
import (#758) và pageviews. Màn hình duy nhất đang có (Insights → Experiments) chỉ xem báo cáo, và
trạng thái rỗng của nó bảo người dùng "gọi `POST /api/v1/experiments` hoặc hỏi agent" trong khi
không có skill nào tạo được experiment (`apps/studio/src/modules/insights/experiments-page.tsx:163`).

Epic này thêm **bề mặt Studio và agent skill** cho các API đã có. Nó không thiết kế lại module nào.
Nguyên tắc: thiết kế nhỏ nhất đạt mục tiêu; **làm xong hẳn từng màn theo thứ tự giá trị**, không
dàn sáu màn dở dang (thứ tự và cut line ở `tasks.md`). Chỗ API hiện tại không đủ cho một màn dùng
được, spec nêu rõ và đề xuất phần bổ sung nhỏ nhất (mục "API bổ sung", `design.md` §3).

Cây nguồn khảo sát: ứng viên v2.7.0 (`74cc5ce`, PR #1348 chưa merge). v2.8.0 xây trên đó.

Độ tin cậy của tài liệu:

- **Đã đọc code** (có `file:line`): mọi mô tả API, quyền, validation, ngân sách bundle.
- **Chưa chạy gì**: Phase 1 không chạy test, không dựng app. Mọi kết luận là từ đọc code.
- **[Giả định]** đánh dấu điều chưa kiểm trong code; implementer kiểm ở slice tương ứng và ghi
  vào `review-log.md` nếu sai.

### Chỗ portfolio sai hoặc thiếu so với code (đã sửa trong spec này)

| Portfolio / backlog nói | Code thật | Hệ quả trong spec |
|---|---|---|
| "**Editor** dùng được personalisation, experiments, commerce, Figma" (`portfolio.md` E05) | Cả bốn router đều `requireSiteAdmin()` (`personalisation/routes.ts:21`, `experiments/routes.ts:27`, `commerce/routes.ts:25`, `figma/routes.ts:29`) | Các màn này là của **site admin**. Người không phải admin thấy trạng thái "không có quyền" (R2.4). Mở cho editor cần mô hình quyền mới: ngoài phạm vi, backlog B380 |
| "Personalisation, experiments… không có công tắc nào" (E01) | Đúng, và pageviews thì có (`pageviews.enabled`, `packages/contracts/src/schemas/pageviews-settings.ts:22`) | "Tính năng tắt" phải được định nghĩa cho từng cái: R11 thêm công tắc `enabled` theo site cho personalisation và experiments dưới dạng config của descriptor, không phải release flag (quyết định mở OD-1) |
| "Figma import chỉ có qua API **và agent skill**" (B237) | Không có skill import nào; chỉ có `mapDesignTokens` / `applyThemeOverrides` (`services/ai-harness.ts:2318,2333`) | Không thêm skill import (ghi schema, ngoài danh sách skill của epic). Runbook ghi rõ: import là việc của người |
| "Thẻ pageviews" chỉ cần `GET /stats` | `GET /stats` trả một dòng cho mỗi (ngày × path), không giới hạn khoảng ngày, không giới hạn số dòng (`pageviews/routes.ts:68-93`, `strategy.ts:30-41`) | Thẻ cần một endpoint tóm tắt có giới hạn (API-P1). Phép kiểm quyền của đường đọc được siết ở cùng slice (API-P2; chi tiết gửi điều phối bằng tin nhắn, không ghi ở đây) |
| "Form kết nối commerce + sync + **trạng thái**" | API không lưu kết quả sync nào; `GET /` chỉ trả `connected` và `webhookUrl` (`commerce/routes.ts:27-39`) | Trạng thái được **suy ra** từ dữ liệu đã đồng bộ (`synced_at`, `commerce/sync.ts:98-128`) cộng một phép thử kết nối (API-C1, API-C2). Không bảng mới |
| "Preview theo audience" là một tham số preview (B236) | Delivery chọn audience từ **header** của request (`personalisation/context.ts:57-76`) và chỉ áp variant `published`; iframe preview không đặt được header, và frontend của site phải chuyển tiếp tham số | Bắt buộc: xem trước **trong Studio** (nội dung sau khi áp variant, kể cả draft) và bộ thử "khách này vào audience nào" (R5). Preview trên frontend thật qua tham số delivery nằm **dưới cut line** (R13) |
| Sáu màn hình, mỗi màn một route | Ngân sách bundle khởi động còn khoảng 0,6 kB gzip (`apps/studio/bundle-budget.json:3` = 207 000 B; đo của 2.7.0 khoảng 206,3 kB), bảng route nằm trong chunk khởi động và mỗi route phải khai ở hai cây (root và `$adminPath`) | Chỉ **hai** cặp route mới; mọi thứ còn lại là tab, hộp thoại hoặc thẻ trong chunk lazy sẵn có (R12) |
| Tên "audience" | Studio đã có **Settings → Audience → Members & newsletters** (epic #672), và module members có "segments" (`apps/studio/src/modules/settings/layout.tsx:47-54`) | Màn mới tên **Personalisation**; thực thể là "personalisation audience". Thư mục `apps/studio/src/modules/personalisation/`, không dùng `modules/audience/` |

## Glossary

- **Surface**: một bề mặt Studio của epic này — S-EXP (tạo/sửa experiment), S-AUD (audience + rule
  builder), S-VAR (variant trên page/item + xem trước theo audience), S-PV (thẻ pageviews), S-COM
  (kết nối commerce), S-FIG (hộp thoại Figma import).
- **Site_Admin**: principal qua được `requireSiteAdmin()` (`apps/cms/src/middleware/site-admin.ts`).
  Trong Studio: `usePermissions().isAdmin` (`apps/studio/src/lib/use-permissions.ts:55`).
- **Audience**: dòng `lumibase_audiences`: `key`, `name`, `rules`, `priority`, `enabled`.
- **Rules**: `{ match: 'all' | 'any', conditions[1..20] }` theo `audienceRulesSchema`
  (`apps/cms/src/modules/personalisation/rules.ts:37-42`).
- **Variant**: dòng `lumibase_content_variants`: một bộ `overrides` cho một (subject, audience),
  trạng thái `draft` hoặc `published`.
- **Subject**: một page hoặc một item mà variant / experiment tác động.
- **Arm**: một nhánh của experiment; `control` là nội dung đang xuất bản, không có override.
- **Feature_Off**: công tắc theo site của tính năng đang tắt (R11). Khác với **Not_Configured**:
  tính năng cần một kết nối (commerce, Figma) hoặc một điều kiện ngoài (beacon pageviews) chưa có.
- **Secret**: API key, access token, webhook secret của commerce; personal access token của Figma.
- **Stub**: `commerceDeps.fetch` (`commerce/config.ts:30`) và `figmaDeps.fetch`
  (`figma/routes.ts:26`) — chỗ cắm `fetch` giả trong test.
- **Catalog**: Feature Catalog của E01 (`apps/cms/src/modules/feature-catalog/`).

## Requirements

### R1 — Phạm vi và thứ tự

1. Epic SHALL giao các Surface theo đúng thứ tự trong `tasks.md`; một slice chỉ bắt đầu khi slice
   trước đạt "done criteria" của nó, gồm đủ mọi trạng thái của R2.
2. WHEN hết thời gian THEN phần bị bỏ SHALL là các slice dưới cut line, theo thứ tự từ dưới lên;
   không Surface nào trên cut line được giao ở dạng thiếu trạng thái.
3. Epic SHALL NOT thêm migration. Dữ liệu mới (công tắc `enabled`) nằm trong `lumibase_settings`.
4. Epic SHALL NOT đổi hành vi của delivery với site không đổi cấu hình: mọi công tắc mới mặc định
   là giá trị giữ nguyên hành vi hiện tại (`enabled: true`).

### R2 — Trạng thái chung của mọi Surface

Mỗi Surface (màn, tab, hộp thoại, thẻ) SHALL có đủ các trạng thái sau, mỗi trạng thái có test:

1. **Đang tải**: khung chờ hoặc dòng chữ có `role="status"`; không nhảy layout khi dữ liệu về.
2. **Rỗng**: giải thích tính năng làm gì trong một hai câu và có **một** hành động chính để tạo cái
   đầu tiên. Không hướng người dùng gọi API.
3. **Lỗi**: thông báo có `role="alert"`, mã lỗi của server nếu có, và nút "Thử lại". Lỗi của một
   phần (ví dụ số exposure) không làm hỏng cả màn.
4. **Không có quyền**: WHEN người dùng không phải Site_Admin THEN màn dạng route hiện một khung
   "Chỉ site admin dùng được mục này" (không gọi API, không 404, không màn trắng); mục điều hướng,
   tab, nút mở hộp thoại của Surface đó SHALL NOT hiện. Thẻ pageviews đã đặt trên dashboard hiện
   dòng chữ không-có-quyền thay cho số liệu. WHEN server trả `403` dù Studio tưởng có quyền THEN
   Surface hiện cùng trạng thái này.
5. **Feature_Off**: băng thông báo nói rõ điều gì đang không chạy, dữ liệu vẫn được giữ, và liên
   kết tới Settings → Features. Việc soạn thảo vẫn làm được khi tắt (R11.4).
6. **Not_Configured**: nói thiếu gì và ai sửa được; có hành động cấu hình ngay tại chỗ nếu người
   dùng làm được.
7. Mọi `select`, combobox, menu SHALL tuân CLAUDE.md luật 10: khi danh sách rỗng có trạng thái rỗng
   được thiết kế, một lối thêm giá trị còn thiếu, và mục "No item" bị vô hiệu kèm lý do khi người
   dùng không thêm được. Mỗi trường hợp rỗng có test (danh sách ở `design.md` §8).
8. Mọi chuỗi hiển thị SHALL nằm trong namespace i18n lazy (`en` và `vi`), kể cả chuỗi của màn
   Experiments hiện đang viết cứng tiếng Anh.
9. Mọi Surface SHALL dùng được ở sáng và tối, chiều rộng 360 px, và chiều phải-sang-trái: chỉ dùng
   lớp logic (`ps-`/`pe-`/`ms-`/`me-`/`text-start`/`text-end`), token màu của design system, không
   màu viết cứng.
10. Mọi Surface SHALL dùng được bằng bàn phím: thứ tự tab hợp lý, hộp thoại giữ focus và trả focus
    khi đóng, `Escape` đóng hộp thoại (trừ khi có thay đổi chưa lưu — R2.11), mọi control có nhãn,
    thay đổi trạng thái được đọc qua vùng `aria-live`.
11. **Thay đổi chưa lưu**: WHEN một form có thay đổi chưa lưu AND người dùng rời route, đổi đối
    tượng đang sửa, hoặc đóng hộp thoại THEN Studio SHALL hỏi lại (ở lại / bỏ thay đổi). Đóng hay
    tải lại tab trình duyệt dùng lời nhắc của trình duyệt.
12. **Xung đột**: WHEN bản ghi đã đổi trên server sau khi form tải THEN lưu SHALL bị từ chối (`409`,
    API-X1), Studio giữ nguyên dữ liệu người dùng đang nhập và đưa hai lựa chọn: tải bản mới (mất
    thay đổi của mình, có xác nhận) hoặc ghi đè có chủ ý. Không bao giờ ghi đè im lặng.

### R3 — S-EXP: tạo và sửa experiment

1. Trạng thái rỗng của Insights → Experiments SHALL có nút "New experiment" và SHALL NOT nhắc tới
   API hay agent.
2. Form tạo SHALL thu: `name`, `key` (gợi ý từ tên, sửa được trước khi tạo), `hypothesis` (tuỳ
   chọn), Subject, `goal`, `minSampleSize` (mặc định 100), và 2–4 Arm. Giới hạn theo
   `experiments/routes.ts:56-95`; Studio kiểm trước khi gửi bằng cùng các giới hạn và hiển thị lỗi
   cạnh trường.
3. Bộ chọn Subject SHALL cho chọn page (từ `GET /api/v1/pages`) hoặc item (chọn collection rồi
   tìm item). Collection hệ thống và collection ẩn không hiện. Mỗi danh sách rỗng theo R2.7.
4. Arm `control` SHALL luôn có, đứng đầu, không có override và không xoá được. Mỗi Arm khác SHALL
   có ít nhất một override, soạn bằng Override_Editor dùng chung với S-VAR (R5.4).
5. Trọng số SHALL hiển thị kèm tỉ lệ phần trăm đã chuẩn hoá; tổng trọng số bằng 0 thì không lưu được.
6. Sau khi tạo, experiment ở `draft` và màn chuyển sang nó, với nút "Start".
7. Sửa SHALL theo trạng thái: `draft` sửa được mọi thứ trừ `key` và Subject; `running` và
   `stopped` chỉ sửa `name`, `hypothesis`, `minSampleSize` và Arm chỉ đọc; `completed` chỉ đọc.
   `goal` chỉ sửa được khi `draft` (đổi goal khi đã có dữ liệu làm báo cáo vô nghĩa; server hiện
   cho phép, Studio thì không — xem `design.md` §4.1).
8. WHEN start bị từ chối THEN Studio SHALL giải thích từng mã: `SUBJECT_BUSY`, `TOO_MANY_RUNNING`
   (tối đa 5, `experiments/routes.ts:30`), `SUBJECT_NOT_FOUND`, `INVALID_STATE`.
9. Xoá SHALL có xác nhận nêu rằng số liệu của experiment mất theo; experiment `running` không có
   nút xoá.
10. WHEN Subject của một experiment không còn tồn tại THEN màn SHALL nói rõ thay vì hiện id trần.
11. Danh sách experiment SHALL có trạng thái lỗi riêng (hiện không có).

### R4 — S-AUD: audience và rule builder

1. Settings → Personalisation SHALL liệt kê Audience theo thứ tự đánh giá (`priority` tăng dần,
   rồi `key`), với: tên, key, bật/tắt, nhãn "cần consent" (`needsConsent`), số variant, số
   exposure 30 ngày.
2. Form Audience SHALL thu `name`, `key` (chỉ sửa được khi tạo; `default` bị từ chối),
   `description`, `priority` (0–10 000), `enabled`, và Rules.
3. Rule builder SHALL cho: chọn `match` (tất cả / bất kỳ); thêm, xoá, sửa 1–20 điều kiện; mỗi điều
   kiện gồm thuộc tính (`country`, `locale`, năm trường `utm.*`, hoặc `attr.<tên>`), toán tử
   (`eq`, `neq`, `in`, `nin`, `exists`, `prefix`) và giá trị hợp với toán tử (`in`/`nin`: 1–100 giá
   trị; `exists`: không có giá trị).
4. Rule builder SHALL kiểm bằng **chính** `audienceRulesSchema` mà server dùng (API-S1), không
   viết lại luật ở Studio.
5. Form SHALL nói bằng lời thường điều mà luật có nghĩa, gồm ba điều dễ gây hiểu sai:
   a. điều kiện trên `utm.*` / `attr.*` chỉ khớp khi khách đã đồng ý personalisation, kể cả `neq`
      và `nin` (`rules.ts:80-82`);
   b. `country` chỉ có khi site đứng sau CDN gửi header địa lý (`context.ts:5-8`);
   c. audience đầu tiên khớp theo thứ tự ưu tiên thắng; không khớp cái nào thì nhận nội dung mặc định.
6. Màn SHALL có **bộ thử**: nhập country, locale, UTM, thuộc tính tuỳ biến và hai lựa chọn
   consent; kết quả là audience thắng và từng audience khớp hay không. Bộ thử SHALL tính cả thay
   đổi chưa lưu của audience đang sửa và dùng cùng hàm đánh giá với server (API-S1).
7. Xoá Audience SHALL có xác nhận nêu số variant sẽ bị xoá theo (FK cascade,
   `personalisation/routes.ts:103`).
8. Bật/tắt một Audience ngay trên danh sách SHALL có hiệu lực không cần mở form, và báo lỗi nếu
   thất bại.
9. WHEN site có hơn 10 Audience đang bật THEN màn SHALL cảnh báo rằng mỗi audience nhân số bản
   cache của mỗi trang (server không có trần; backlog B381).

### R5 — S-VAR: variant trên page / item và xem trước theo audience

1. Page composer và trình sửa item SHALL có lối vào "Variants" (chỉ với Site_Admin) liệt kê variant
   của Subject: audience, trạng thái, lần sửa cuối.
2. "Add variant" SHALL chọn một Audience chưa có variant cho Subject này. Không có Audience nào:
   trạng thái rỗng có liên kết tới Settings → Personalisation (R2.7). Mọi Audience đã có variant:
   mục vô hiệu "Mọi audience đã có variant".
3. Variant SHALL lưu ở `draft`; xuất bản và gỡ xuất bản là hai hành động rõ ràng, có xác nhận khi
   xuất bản ("khách thuộc audience X sẽ thấy nội dung này").
4. **Override_Editor**:
   a. Item: người dùng chọn trường nào bị ghi đè; mỗi trường được chọn dùng đúng interface của
      form item, điền sẵn giá trị gốc. Trường dành riêng (`id`, `status`, `sort`, `createdAt`,
      `updatedAt`) và trường mã hoá SHALL NOT chọn được.
   b. Page: ghi đè `title` và/hoặc toàn bộ `layoutConfig`, soạn bằng chính page composer; layout
      của variant khởi đầu là bản sao layout mặc định.
5. WHEN layout mặc định của page đổi sau lần lưu cuối của một page variant có `layoutConfig` THEN
   trình sửa SHALL cảnh báo rằng variant không tự nhận thay đổi đó, và cho hành động "dùng lại
   layout mặc định hiện tại".
6. Overrides lớn hơn 64 KiB (`personalisation/routes.ts:114`) SHALL bị chặn ở Studio với thông báo
   rõ, trước khi gửi.
7. **Xem trước theo audience (trong Studio)**: cả hai trình sửa SHALL có bộ chọn "View as": mặc
   định hoặc một Audience. Kết quả là nội dung sau khi áp variant của audience đó, chỉ đọc, trường
   bị ghi đè được đánh dấu; variant `draft` có nhãn "khách chưa thấy bản này".
8. Server SHALL kiểm overrides của item bằng cùng validation với một lần sửa item, và từ chối
   trường không tồn tại hoặc trường mã hoá (API-V1). Cùng yêu cầu cho override của Arm.
9. Số exposure của Subject theo audience (30 ngày) SHALL hiện cạnh danh sách variant; với page,
   truy vấn theo **slug** (delivery ghi exposure theo slug, `routes/deliver.ts:716`).

### R6 — S-PV: thẻ pageviews

1. Một thẻ SHALL hiện tổng lượt xem, tổng lượt duy nhất, chuỗi theo ngày và năm path
   đứng đầu, cho 7, 30 hoặc 90 ngày.
2. Thẻ SHALL có ở đầu trang Insights và là một widget chọn được của Home dashboard.
3. Chuỗi theo ngày SHALL có dạng bảng thay thế cho trình đọc màn hình.
4. Nhãn SHALL nói đúng số đo: lượt duy nhất được đếm theo từng path mỗi ngày rồi cộng lại
   (`pageviews/rollup.ts:69-77`); không gọi là "số người".
5. Feature_Off: `pageviews.enabled = false`. Not_Configured: bật nhưng không có lượt nào trong 7
   ngày — thẻ giải thích cách gắn beacon (`POST /api/v1/pageviews/:site_id/hit`) và liên kết docs.
6. Server SHALL cung cấp một endpoint tóm tắt có giới hạn khoảng ngày và số path (API-P1), và
   đường đọc SHALL có phép kiểm quyền tường minh (API-P2).

### R7 — S-COM: kết nối commerce

1. Settings → Integrations → Commerce SHALL hiện mỗi provider (Medusa, Shopify) với trạng thái:
   chưa kết nối / đã kết nối, phần cấu hình không bí mật (`apiUrl` hoặc `shopDomain`), URL webhook
   kèm nút sao chép, số sản phẩm và khuyến mãi đã đồng bộ, và thời điểm đồng bộ gần nhất (API-C1).
2. Form kết nối SHALL thu đúng các trường của `configSchemas` (`commerce/config.ts:19-24`). Trường
   Secret là `type="password"`, `autocomplete="off"`, **không bao giờ** được điền sẵn.
3. Secret SHALL NOT xuất hiện lại sau khi lưu: không trong response, không trong state của Studio
   sau khi lưu thành công hoặc sau khi form đóng, không trong URL, storage, log, thông báo lỗi,
   bản ghi audit, hay cache của react-query (`design.md` §5). Sửa kết nối là nhập lại toàn bộ.
4. Form SHALL có nút sinh `webhookSecret` ngẫu nhiên ở trình duyệt (để người dùng dán sang
   provider); giá trị này chỉ hiện tới khi lưu hoặc đóng form.
5. Lỗi kết nối SHALL được giải thích theo mã: `COMMERCE_CREDENTIALS_REJECTED`,
   `COMMERCE_UNREACHABLE`, `COMMERCE_RATE_LIMITED`, `COMMERCE_UNAVAILABLE`, `COMMERCE_NOT_FOUND`,
   và lỗi kho bí mật (`503`).
6. "Sync now" SHALL chạy full sync, khoá nút trong lúc chạy, và hiện kết quả: số tạo / sửa / xoá
   của sản phẩm và khuyến mãi; `truncated: true` hiện thành cảnh báo. Request đứt giữa chừng hoặc
   quá thời gian SHALL hiện thành "không biết kết quả; xem lại trạng thái", không phải "thất bại".
7. "Test connection" SHALL thử credential đã lưu mà không đồng bộ gì (API-C2).
8. Ngắt kết nối SHALL có xác nhận nêu: credential bị xoá, webhook ngừng được chấp nhận, **dữ liệu
   đã đồng bộ được giữ lại**.
9. Not_Configured thêm một trường hợp: kho bí mật của deployment không có khoá mã hoá — màn nói
   đây là việc của người vận hành.
10. Phần commerce chỉ kiểm được với Stub. Không test nào gọi Medusa hay Shopify thật; tài liệu và
    báo cáo SHALL ghi rõ điều đó, và không ghi "đã kiểm với provider thật".

### R8 — S-FIG: hộp thoại Figma import

1. Data model SHALL có nút "Import from Figma" mở một hộp thoại ba bước: (1) token, chỉ khi site
   chưa có; (2) dán link frame và xem trước; (3) xác nhận và nhập.
2. Token là Secret: áp dụng R7.2 và R7.3. Hộp thoại cho thay và xoá token mà không hiện token cũ.
3. Bước xem trước SHALL hiện: tên và nhãn collection sẽ tạo (sửa được), danh sách trường đã ánh xạ
   (tên, kiểu, interface, nhãn), display template, và gợi ý theme ở dạng chỉ đọc.
4. Bước xác nhận SHALL cho chọn "cũng cho phép block này trong một trường `blocks`" từ danh sách
   trường `blocks` hiện có. Không có trường nào: R2.7, và việc nhập vẫn làm được.
5. Lỗi SHALL được giải thích theo mã: `FIGMA_URL_INVALID`, `FIGMA_TOKEN_REJECTED`,
   `FIGMA_NOT_FOUND`, `FIGMA_NOT_A_FRAME`, `FIGMA_RATE_LIMITED`, `FIGMA_UNAVAILABLE`,
   `FIGMA_NO_FIELDS`, `COLLECTION_EXISTS` (đưa con trỏ về ô tên collection),
   `BLOCKS_FIELD_NOT_FOUND`.
6. Sau khi nhập, hộp thoại SHALL liên kết tới collection mới và làm mới danh sách collection.
7. Nội dung đọc từ Figma (tên frame, tên layer, chữ) là dữ liệu không tin cậy: chỉ hiển thị dạng
   văn bản, không bao giờ render thành HTML.
8. Phần Figma chỉ kiểm được với Stub; áp dụng R7.10.

### R9 — Agent skill

1. Epic SHALL thêm các skill ở `design.md` §6: đọc và ghi Audience, đọc và ghi Variant, bộ thử
   audience, và tạo / sửa / start / stop / xoá experiment.
2. Mỗi skill ghi SHALL gọi **cùng service** với route REST tương ứng, gồm cùng validation, cùng
   invalidation cache và cùng phép kiểm Site_Admin trên người gọi (hoặc người yêu cầu khi một
   approval thực thi).
3. Skill làm đổi nội dung khách đang thấy (`updateAudience`, `deleteAudience`, `publishVariant`,
   `deleteVariant`, `startExperiment`, `deleteExperiment`) SHALL là `dangerous` và đi qua
   `ai_approvals`. `stopExperiment` và `unpublishVariant` là hướng an toàn và không cần duyệt.
4. Mỗi skill sửa SHALL nhận `expectedUpdatedAt` và không ghi gì khi bản ghi đã đổi (API-X1).
5. Schema của skill nằm trong `@lumibase/contracts`; metadata nằm trong `packages/ai-skills`; test
   đồng bộ registry phải xanh.
6. Không skill nào nhận, trả hoặc ghi log một Secret. Kết nối commerce và đặt token Figma là việc
   của người; skill đọc trạng thái chỉ trả `connected` / `hasToken`.
7. Văn bản do site cung cấp (tên audience, hypothesis, tên layer…) trả về cho agent SHALL được bọc
   như dữ liệu không tin cậy, theo cách `formSkills` đang làm.
8. Test bảo mật của skill SHALL được kiểm đột biến: bỏ phép kiểm admin thì test phải đỏ.

### R10 — Có mặt trong Feature Catalog

1. Năm tính năng SHALL có `feature.descriptor.ts` trong module của mình và được đăng ký trong
   Catalog: `personalisation`, `experiments`, `commerce`, `figma-import`, `pageviews`.
2. Mỗi descriptor SHALL khai `checks` chỉ đọc đủ để một agent trả lời "đã bật chưa, thiếu gì, có
   đang chạy đúng không" (danh sách ở `design.md` §7), với mã finding ổn định và `remediation.actor`.
3. Không descriptor nào khai config cho một Secret.
4. Docs của mỗi tính năng (en và vi) SHALL có mục "Agent runbook" đủ bảy dòng của
   `agent-operability-contract.md` §1, với tên skill hoặc lệnh cụ thể, và nói thẳng dòng nào là
   việc của người (kết nối commerce, token Figma).

### R11 — Công tắc theo site ("Feature_Off")

1. `personalisation` và `experiments` SHALL có config `enabled` (mặc định `true`) trong descriptor;
   `pageviews` dùng `pageviews.enabled` sẵn có.
2. WHEN `personalisation.enabled = false` THEN delivery SHALL coi site như không có Audience nào:
   mọi khách nhận nội dung mặc định, không ghi exposure. Tương tự WHEN `experiments.enabled = false`
   THEN không Arm nào được gán và beacon không ghi sự kiện.
3. Bật lại SHALL khôi phục đúng trạng thái trước: không mất Audience, Variant, experiment hay số liệu.
4. Các route quản trị SHALL vẫn hoạt động khi tắt, để admin chuẩn bị nội dung trước khi bật. Đây là
   chỗ lệch có chủ ý với dòng "OFF thì route trả 404" của hợp đồng agent (OD-1).
5. Đổi công tắc SHALL đi qua Catalog (`proposeFeatureChange` cho agent, người duyệt; Settings →
   Features cho người), được ghi vào lịch sử thay đổi và rollback được.
6. Site không tắt gì SHALL NOT tốn thêm truy vấn nào trên đường delivery so với hiện tại khi cache
   còn hiệu lực.
7. Commerce và Figma không có công tắc riêng: "tắt" là ngắt kết nối / xoá token. Với hai tính năng
   này trạng thái Feature_Off trùng với Not_Configured, và spec ghi rõ điều đó ở từng màn.

### R12 — Ngân sách bundle và native host

1. `apps/studio/bundle-budget.json` SHALL NOT được nâng.
2. Epic SHALL thêm nhiều nhất hai cặp route (Settings → Personalisation, Settings → Integrations →
   Commerce). Mọi trang, tab, hộp thoại, thẻ, bản dịch và mã dùng chung của epic nằm trong chunk
   lazy.
3. Slice đầu tiên SHALL đo ngân sách với hai cặp route đã khai (trang rỗng) trước khi viết màn nào;
   vượt thì dùng phương án dự phòng ở `design.md` §9, không nâng ngân sách.
4. Mọi lời gọi API mới của Studio SHALL đi qua client hiện có (`getApiClient()` / `rawRequest`),
   để giữ các hợp đồng của `apps/studio/NATIVE_HOST_CONTRACT.md` (base URL theo server, token,
   admin path). Không `fetch` trần, không URL tuyệt đối viết cứng.
5. URL webhook hiển thị ở S-COM là giá trị server trả về, không ghép từ `window.location`.

### R13 — Dưới cut line: preview trên frontend thật theo audience

1. WHEN delivery nhận `preview=true` cùng `audience=<key>` THEN nó SHALL ép audience đó cho request
   (chỉ variant `published`, không cache), và trả `404`-không-lộ-gì cho key không tồn tại.
2. Mẫu `preview.pageUrl` SHALL nhận placeholder `{audience}`; khung preview của page composer điền
   audience đang "View as".
3. Docs SHALL ghi rằng frontend của site phải chuyển tiếp tham số này cho lời gọi delivery.

### R14 — Audit

1. Mọi thay đổi do người thực hiện qua bốn router quản trị của epic (personalisation, experiments,
   commerce, Figma) SHALL để lại một dòng `admin_change` (API-A1), chỉ gồm tên trường, không gồm
   giá trị.
2. Thay đổi do skill thực hiện đã được harness ghi (`via: 'agent'`); epic không thêm đường ghi thứ hai.

### R15 — Docs và Definition of Done

1. Docs người dùng (en và vi, cùng commit) cho năm tính năng; `hono-api-spec.md`, `openapi.yaml`
   và `ai-skills.md` cập nhật cho API và skill mới.
2. Setup Impact Registry: các dòng trong dải 630–639, kể cả kết quả `n/a`.
3. Backlog: B236, B238, B239, B237 cập nhật trạng thái theo phần đã giao; việc phát hiện ngoài phạm
   vi ghi vào B380–B389.
4. `CHANGELOG.md` có mục "Upgrade": hai khoá settings mới, ba khoá settings mà skill `upsertSetting`
   chung sẽ từ chối từ nay (vì thuộc Catalog), và phép kiểm quyền mới của đường đọc pageviews.
5. DoD §2d: rà bảng "Contracts future work must not break" và ghi kết quả.

## Ngoài phạm vi

- Đồng bộ commerce nền định kỳ, bậc giá B2B, provider khác (phần còn lại của B239).
- Đọc Figma variables / styles, nhập `COMPONENT_SET` (phần còn lại của B237); skill import Figma.
- Sequential testing, bandit, goal định nghĩa từ pageview / CDC (phần còn lại của B238).
- Mở personalisation / experiments cho người không phải admin (B380).
- Trần số Audience ở server (B381).
- Áp theme gợi ý từ Figma (đã có skill `applyThemeOverrides`; hộp thoại chỉ hiển thị).
- Release flag cho năm tính năng này (OD-1).

## Quyết định mở cho điều phối

| # | Câu hỏi | Đề xuất của research |
|---|---|---|
| OD-1 | "Tắt tính năng" cho personalisation / experiments: release flag mới (route `404` khi tắt, đúng chữ hợp đồng) hay config `enabled` của descriptor (delivery dừng, route quản trị vẫn chạy)? | Config `enabled`. Các tính năng này đã GA từ v2.6.0; flag `dark` mặc định tắt sẽ làm vỡ site đang dùng, còn flag `ga` vĩnh viễn trái quy tắc `removeBy`. Config `enabled` dùng đúng đường của `aiDecisions.enabled` và `pageviews.enabled`, rollback được qua Catalog, và cho phép soạn trước khi bật |
| OD-2 | `startExperiment` là `dangerous` (cần duyệt) nhưng không `humanOnly` | Giữ vậy, cùng nhóm với `promoteExperimentWinner` trong B352; nếu owner chốt B352 theo hướng chỉ-người thì thêm cả `startExperiment` và `publishVariant` |
| OD-3 | Ai sở hữu `feature-catalog/registry.ts` ở v2.8.0 (E05 cần thêm năm dòng import) | E05 thêm năm dòng ở cuối danh sách; epic khác rebase |
| OD-4 | Phương án dự phòng route nếu vượt ngân sách (`design.md` §9) có đụng màn chẩn đoán của E10 | Đo ở slice 0 và báo điều phối con số thật trước khi E10 khai route |
