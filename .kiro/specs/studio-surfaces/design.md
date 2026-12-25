# Design Document — Studio surfaces (E05, v2.8.0)

> Đọc cùng `requirements.md`. Mọi `file:line` là của cây ứng viên v2.7.0 (`74cc5ce`). Đường dẫn
> CMS viết tắt từ `apps/cms/src/`; đường dẫn Studio viết tắt từ `apps/studio/src/`.

## 1. Nguyên tắc thiết kế

1. **Không route mới nếu một tab, hộp thoại hay thẻ làm được.** Ngân sách chunk khởi động còn
   khoảng 0,6 kB gzip và bảng route nằm trong chunk đó (§9).
2. **Một nguồn luật.** Studio không viết lại validation hay phép đánh giá của server: nó nhập cùng
   schema (API-S1) và để server từ chối phần còn lại.
3. **REST và skill gọi chung một service.** Logic hiện nằm thẳng trong handler của route
   (`modules/personalisation/routes.ts`, `modules/experiments/routes.ts`); nó được tách ra service
   trước khi có skill (API-E1).
4. **Secret đi một chiều**: trình duyệt → server. Không có đường về (§5).
5. **Trạng thái trước, đường đẹp sau.** Mỗi Surface dùng chung một bộ thành phần trạng thái (§2.3)
   nên sáu trạng thái của R2 không phải viết sáu lần.

## 2. Kiến trúc phía Studio

### 2.1 Thư mục và chunk

| Surface | File mới / sửa | Nằm trong chunk |
|---|---|---|
| Dùng chung | `modules/surfaces/states.tsx`, `modules/surfaces/override-editor/*`, `modules/surfaces/use-conflict.ts`, `modules/surfaces/confirm-dialog.tsx` | lazy, được các chunk dưới đây kéo theo |
| S-EXP | `modules/insights/experiments-page.tsx` (sửa), `modules/insights/experiment-editor.tsx`, `modules/insights/subject-picker.tsx`, `modules/insights/experiments-i18n.ts` | chunk của route `/insights/experiments` (đã lazy, `router.tsx:107`) |
| S-AUD | `modules/personalisation/personalisation-page.tsx`, `audience-form.tsx`, `rule-builder.tsx`, `audience-tester.tsx`, `personalisation-api.ts`, `personalisation-i18n.ts` | chunk của route mới `settings/personalisation` |
| S-VAR | `modules/personalisation/variants-panel.tsx`, `view-as.tsx`; sửa `modules/pages/page-composer.tsx`, `modules/content/item-detail.tsx` | chunk riêng, nạp bằng `lazy()` khi mở tab Variants |
| S-PV | `modules/insights/pageviews-card.tsx`; sửa `modules/insights/list-page.tsx`, `modules/home/widgets.tsx` | chunk Insights và chunk Home (cả hai đã lazy) |
| S-COM | `modules/settings/commerce-page.tsx`, `commerce-api.ts`, `commerce-i18n.ts` | chunk của route mới `settings/integrations/commerce` |
| S-FIG | `modules/data-model/figma-import-dialog.tsx`, `figma-api.ts`, `figma-i18n.ts`; sửa `modules/data-model/list.tsx` | chunk riêng, nạp khi bấm nút |

Chỉ có ba chỗ chạm vào file trong chunk khởi động: hai cặp route trong `router.tsx` và không gì
khác. Mục điều hướng nằm trong `modules/settings/layout.tsx`, vốn đã lazy (`router.tsx:34`).
**Không** thêm mục vào command palette hay search palette ở epic này: chúng nằm trong shell.

### 2.2 i18n

Theo mẫu `modules/forms/forms-i18n.ts:1-63`: mỗi Surface một namespace, bundle `en` và `vi` nhập
tĩnh **trong** file i18n của Surface nên đi theo chunk lazy; hook `useXxxT()` đăng ký bundle lần đầu
dùng và rơi về bundle tiếng Anh khi i18next chưa khởi tạo (test component). Namespace:
`experiments`, `personalisation`, `commerce`, `figma`, `pageviews`. File:
`locales/{en,vi}/<namespace>.json`. Thông báo lỗi của server (tiếng Anh) được ánh xạ theo **mã**
sang chuỗi đã dịch; mã lạ thì hiện thông báo gốc của server.

### 2.3 Thành phần dùng chung (mới, nhỏ)

Studio không có thư mục `components/ui`: "design system" là token Tailwind cộng các mẫu lớp lặp lại
trong các màn sẵn có. Epic này không dựng thư viện component. Nó thêm đúng bốn thứ vì cả sáu
Surface đều cần:

- `SurfaceState` (`states.tsx`): `<Loading/>`, `<Empty title body action/>`, `<ErrorState error
  onRetry/>`, `<NoPermission/>`, `<FeatureOffBanner feature/>`, `<NotConfigured …/>`. Lớp lấy từ
  các màn sẵn có: khung rỗng `rounded-lg border border-dashed p-8 text-center text-sm
  text-muted-foreground` (`insights/experiments-page.tsx:162`), lỗi `text-destructive`, nút
  `rounded-md border px-3 py-1 text-sm hover:bg-muted disabled:opacity-50`.
- `ConfirmDialog`: hộp thoại xác nhận có bẫy focus, theo cấu trúc của `settings/leave-guard.tsx`.
- `useConflict` (`use-conflict.ts`): giữ `updatedAt` lúc tải, nhận diện `409 *_CHANGED`, đưa ra
  hai hành động của R2.12.
- `OverrideEditor` (§4.3): dùng cho Variant và cho Arm.

Dùng lại nguyên trạng: `LeaveGuard` (`settings/leave-guard.tsx:10`) cho thay đổi chưa lưu khi rời
route; `usePermissions()` (`lib/use-permissions.ts:50`); `getApiClient().rawRequest`
(`pages/page-composer.tsx:87-90`); `useSiteLocales` (`content/use-site-locales.ts`); các interface
trường của form item (`content/form-layout-renderer.tsx`, `content/interfaces/`); `PageComposer`
(`pages/page-composer.tsx:82`); `PagePreview` (`pages/page-preview.tsx:30`); biểu đồ SVG nội tuyến
theo cách của `insights/panel-view.tsx` (không thư viện biểu đồ).

### 2.4 Quyền ở Studio

`usePermissions().isAdmin` quyết định hiện hay ẩn. Nó chỉ là gợi ý giao diện: server vẫn là nơi
quyết định, nên mọi Surface coi `403` như trạng thái không-có-quyền (R2.4). Mục nav
"Personalisation" và "Commerce" lọc theo `permissions.isAdmin`, như mục `features` đang làm
(`settings/layout.tsx:138`).

## 3. API bổ sung (nhỏ nhất để màn dùng được)

Không migration. Mọi thay đổi là thêm vào; client cũ không vỡ, trừ API-P2 (siết quyền, có ghi
CHANGELOG).

| Mã | Thay đổi | Vì sao không tránh được | Slice |
|---|---|---|---|
| **API-E1** | Tách `ExperimentService` và `PersonalisationService` khỏi handler: `create`, `update`, `start`, `stop`, `delete` và các thao tác Audience / Variant, mỗi cái gồm validation, kiểm Subject tồn tại, và invalidation (`personalisation/routes.ts:29-34`, `experiments/promote.ts:42`). Route chỉ còn parse và map lỗi. Không đổi hành vi | Hợp đồng agent §2: skill không yếu hơn REST. Hai đường ghi tách nhau sẽ lệch | S1, S2 |
| **API-X1** | `PATCH /personalisation/audiences/:id`, `PATCH /personalisation/variants/:id`, `PATCH /experiments/:id` nhận `expectedUpdatedAt` (ISO, tuỳ chọn). Khác `updatedAt` hiện tại → `409` với mã `AUDIENCE_CHANGED` / `VARIANT_CHANGED` / `EXPERIMENT_CHANGED`, không ghi gì. So sánh và ghi trong một câu `UPDATE … WHERE updated_at = $expected` | Không có cách nào phát hiện hai admin (hoặc một admin và một agent) sửa cùng bản ghi. Mẫu đã có: `forms/service.ts:164`, mã `FORM_CHANGED` | S1, S2 |
| **API-S1** | Chuyển `modules/personalisation/rules.ts` (122 dòng, thuần, chỉ phụ thuộc `zod`) sang `packages/contracts/src/personalisation/rules.ts`; file cũ re-export nguyên. Thêm export subpath `@lumibase/contracts/personalisation` | Rule builder và bộ thử phải dùng đúng luật của server (R4.4, R4.6). Studio chỉ nhập subpath này trong chunk lazy | S2 |
| **API-T1** | `loadAudiences` (`personalisation/delivery.ts:28`) và `loadRunning` (`experiments/delivery.ts:44`): ở nhánh **cache miss**, đọc thêm `personalisation.enabled` / `experiments.enabled`; tắt thì ghi mảng rỗng vào cache. Beacon của experiment dùng cùng danh sách đã cache. `GET /personalisation/audiences` và `GET /experiments` thêm `meta: { enabled }` | R11. Cache hit không thêm truy vấn. Descriptor khai `cacheKeys` nên đổi công tắc có hiệu lực ngay | S1, S2 |
| **API-V1** | Overrides của **item** (Variant và Arm): từ chối khoá không phải trường của collection của item, từ chối trường mã hoá, và chạy giá trị qua cùng validation / sanitise mà một lần `PATCH` item chạy (ở chế độ từng phần: không kiểm `required`). Overrides của **page**: `layoutConfig` qua cùng phép kiểm layout với `PATCH /pages/:id` | Hiện server nhận mọi cặp khoá–giá trị (`personalisation/routes.ts:124-129`, `experiments/routes.ts:60`) và delivery trả chúng ra công khai. Một trình sửa trong Studio làm đường này thành đường thường dùng, nên nó phải có cùng phép kiểm với đường sửa item. **[Giả định]** validator của item gọi được ở chế độ từng phần ngoài `ItemService.patch`; nếu không, slice S1 tách một hàm thuần từ `services/validation.ts` | S1 (Arm), S3 (Variant) |
| **API-P1** | `GET /api/v1/pageviews/summary?from&to&top` → `{ data: { totalViews, totalUniques, daily: [{ day, views, uniques }], topPaths: [{ path, views }] }, meta: { enabled, from, to } }`. `from`/`to` bắt buộc, khoảng 0–366 ngày; `top` 1–20, mặc định 5. Gộp bằng SQL trên `lumibase_pageview_daily` (mọi strategy đều đổ về bảng này, `pageviews/strategy.ts:50-55`) | `GET /stats` trả mọi dòng (ngày × path) không giới hạn (`pageviews/rollup.ts:69-77`): một thẻ không được tải hàng trăm nghìn dòng để vẽ một đường | S5 |
| **API-P2** | `pageviewsRouter` (cả `/stats` lẫn `/summary`) có phép kiểm quyền tường minh là Site_Admin | Số liệu truy cập là dữ liệu quản trị. Chi tiết hiện trạng đã gửi điều phối | S5 |
| **API-C1** | `GET /integrations/commerce`: mỗi provider đã kết nối thêm `sync: { products, promotions, lastSyncedAt }`, suy ra từ các item của `commerce_products` / `commerce_promotions` có `provider` tương ứng (đếm, và `synced_at` lớn nhất — `commerce/sync.ts:98-128`). Collection chưa tồn tại → số 0 và `null` | Màn "trạng thái" không có gì để hiện. Suy ra từ dữ liệu sẵn có: không bảng, không khoá settings, không ghi thêm ở đường webhook | S6 |
| **API-C2** | `POST /integrations/commerce/:provider/verify`: nạp config đã lưu, gọi `adapter.listProducts(null)` (đúng phép thử mà `PUT` chạy trước khi lưu, `commerce/routes.ts:47`), trả `{ data: { ok: true } }` hoặc lỗi `Commerce*` | "Kết nối còn sống không" là câu hỏi đầu tiên khi sync hỏng; không có cách hỏi mà không chạy full sync | S6 |
| **API-A1** | Thêm `/api/v1/personalisation`, `/api/v1/experiments`, `/api/v1/integrations/commerce`, `/api/v1/integrations/figma` vào `ADMIN_CHANGE_AUDIT_PREFIXES` (`middleware/admin-change-audit.ts:48`). Middleware chỉ ghi **tên** trường, không ghi giá trị (`admin-change-audit.ts:19-22`), nên an toàn với Secret | Đổi audience hay kết nối một cửa hàng là thay đổi quản trị nhưng hiện không để lại dòng `admin_change` nào | S1, S2, S6, S7 |
| **API-D1** (dưới cut line) | Delivery: `preview=true` + `audience=<key>` ép audience (`routes/deliver.ts:672,685`); `{audience}` trong `preview.pageUrl` | R13 | S9 |

Đã cân nhắc và **không** thêm:

- Endpoint `POST /personalisation/resolve` cho bộ thử: API-S1 cho cùng kết quả ở trình duyệt, tức
  thì, tính được cả thay đổi chưa lưu, và không thêm bề mặt HTTP.
- Bảng hoặc khoá settings lưu kết quả sync commerce: kết quả sync tay đã nằm trong response; cái
  thiếu là "lần cuối khi nào" và "bao nhiêu", suy ra được (API-C1). Lịch sử lỗi webhook là việc của
  đồng bộ nền, đã ngoài phạm vi.
- Endpoint danh sách trường `blocks`: Studio đã đọc được schema; hộp thoại Figma lọc ở client
  (`interface === 'blocks'`). **[Giả định]** `client.schema` có lời gọi lấy trường theo collection
  đủ rẻ; nếu phải gọi N lần cho N collection thì chỉ nạp khi người dùng mở bộ chọn.
- Thứ tự audience bằng kéo-thả: cần nhiều `PATCH` không nguyên tử; ô số `priority` là đủ.

## 4. Từng màn

Mỗi mục: việc của người dùng → bố cục → dùng lại → API → quyền → chưa lưu / xung đột → RTL và a11y.
Sáu trạng thái của R2 có ở mọi màn; bảng trạng thái chỉ ghi phần riêng.

### 4.1 S-EXP — tạo và sửa experiment

**Việc của người dùng.** "Tôi muốn thử một tiêu đề khác cho trang giá và biết bản nào khiến nhiều
người đăng ký hơn." Hôm nay họ xem được báo cáo nhưng không tạo được gì.

**Bố cục.** Giữ màn hiện có: cột trái danh sách, cột phải chi tiết (`lg:grid-cols-[16rem_1fr]`,
`insights/experiments-page.tsx:166`; dưới `lg` hai cột xếp chồng). Thêm:

- Đầu trang: nút chính "New experiment".
- Cột phải có hai chế độ cho experiment đang chọn: **Report** (như hiện tại) và **Setup** (form).
  Hai nút dạng tab (`role="tablist"`). Experiment `draft` mở ở Setup; còn lại mở ở Report.
- Form Setup, một cột, theo thứ tự: Name → Key (dưới tên, chữ nhỏ, tự sinh, sửa được khi tạo) →
  Hypothesis → Subject → Goal → Minimum sample → Arms → thanh hành động (Save / Start / Delete).
- **Subject picker**: hai nút radio Page / Item. Page: một `select` từ danh sách page. Item:
  `select` collection rồi ô tìm item (tìm theo display template; hiện 20 kết quả đầu). Khi sửa:
  hiện dạng chỉ đọc, là liên kết tới page / item.
- **Arms**: danh sách thẻ. Thẻ `control` cố định ở đầu: nhãn "Nội dung đang xuất bản", chỉ có ô
  trọng số. Thẻ challenger: key, name, weight, và `OverrideEditor` thu gọn được. Nút "Add arm" tắt
  khi đủ 4 (`experiments/routes.ts:31`), kèm lý do. Cạnh mỗi trọng số là phần trăm đã chuẩn hoá.
- **Goal**: ô chữ có `datalist` gợi ý từ goal của các experiment khác; dòng trợ giúp: frontend của
  site phải báo goal này qua beacon, kèm liên kết docs.

**API.**

| Hành động | Lời gọi | Server |
|---|---|---|
| Danh sách | `GET /api/v1/experiments` | `experiments/routes.ts:140` |
| Nạp để sửa (có Arm + overrides) | `GET /api/v1/experiments/:id` | `:177` |
| Tạo | `POST /api/v1/experiments` | `:147`; schema `:84-95`, Arm `:62-82`, kiểm override `:108-116` |
| Sửa | `PATCH /api/v1/experiments/:id` + `expectedUpdatedAt` | `:184`; Arm chỉ khi `draft` `:193` |
| Start / Stop | `POST …/start`, `POST …/stop` | `:203`, `:222` |
| Xoá | `DELETE /api/v1/experiments/:id` | `:232` |
| Báo cáo, yêu cầu promote | như hiện tại | `:242`, `:256` |
| Page cho bộ chọn | `GET /api/v1/pages` | `routes/pages.ts` (`GET /`) |
| Collection, item cho bộ chọn | `client.schema.listCollections()`, danh sách item có tìm kiếm | SDK sẵn có |

Mã lỗi phải có chuỗi dịch: `VALIDATION`, `SUBJECT_NOT_FOUND`, `EXPERIMENT_KEY_TAKEN`,
`INVALID_STATE`, `SUBJECT_BUSY`, `TOO_MANY_RUNNING`, `ARM_NOT_FOUND`, `DENIED`,
`EXPERIMENT_CHANGED`.

**Điều server cho phép nhưng Studio không làm.** `PATCH` nhận `goal` cả khi `running`
(`experiments/routes.ts:97-104`); đổi goal giữa chừng làm số conversion cũ và mới lẫn nhau. Studio
khoá `goal` ngoài `draft`. Không siết server ở epic này (đổi hợp đồng API đang chạy); ghi B382.

**Quyền.** Route là của Site_Admin (`:27`). Trang Insights mở cho người khác, nên với người không
phải admin liên kết "Experiments" trên trang Insights không hiện và route hiện `NoPermission`.

**Chưa lưu / xung đột.** `LeaveGuard` khi form bẩn; đổi experiment trong danh sách khi form bẩn mở
`ConfirmDialog`. Lưu gửi `expectedUpdatedAt`; `409 EXPERIMENT_CHANGED` → `useConflict`. Start từ
form bẩn: lưu trước, start sau; lưu hỏng thì không start.

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Rỗng | "Chưa có experiment. So sánh hai phiên bản của một trang hay một item và đo bản nào đạt mục tiêu." + "New experiment" |
| Feature_Off (`meta.enabled = false`) | Băng: "Experiment đang tạm dừng cho site này: mọi khách nhận nội dung đang xuất bản, không số liệu nào được ghi." Start vẫn bấm được nhưng có cảnh báo cùng nội dung |
| Not_Configured | Không có: experiment không cần kết nối ngoài. Trường hợp gần nhất là "chưa có page hay item nào" → trạng thái rỗng của Subject picker |
| Subject đã mất | Trong Setup và Report: "Page / item của experiment này không còn. Không start được." |

**RTL / a11y.** Bảng báo cáo đã dùng `text-start` / `text-end` / `pe-`. Thẻ Arm là `fieldset` có
`legend`. Lỗi trường gắn bằng `aria-describedby`. Sau khi lưu, vùng `aria-live="polite"` đọc "Đã
lưu". Phần trăm trọng số là chữ, không chỉ là màu.

### 4.2 S-AUD — Personalisation: audience và rule builder

**Việc của người dùng.** "Khách từ Việt Nam, hoặc thành viên hạng vàng, nên thấy nội dung khác."
Việc đầu tiên là định nghĩa nhóm đó, và chắc rằng luật khớp đúng người.

**Bố cục.** Route `settings/personalisation` trong `SettingsLayout`, nhóm nav "Audience" (cạnh
"Members & newsletters"), nhãn "Personalisation".

- Đầu trang: tiêu đề, một câu giải thích, nút "New audience".
- Bảng audience (dưới 640 px thành danh sách thẻ): thứ tự đánh giá (số), tên + key, công tắc bật,
  nhãn "Cần consent", số variant, exposure 30 ngày, menu hành động (Sửa, Xoá). Trên bảng một dòng:
  "Audience đầu tiên khớp, theo thứ tự này, sẽ thắng. Không khớp cái nào: nội dung mặc định."
- Form audience mở thành khung bên phải ở màn rộng, toàn màn ở màn hẹp:
  1. Name, Key (khoá sau khi tạo: key là token cache và là khoá của số exposure), Description,
     Priority, Enabled.
  2. **Rule builder**: "Khớp [tất cả ▾ / bất kỳ ▾] điều kiện sau". Mỗi dòng: thuộc tính ▾ · toán
     tử ▾ · giá trị · nút xoá. "Add condition" tắt ở 20 dòng, kèm lý do.
     - Thuộc tính: Country, Locale, UTM source / medium / campaign / term / content, "Custom
       attribute…" (thêm ô tên, mẫu `[a-z][a-z0-9_]{0,39}`, lưu thành `attr.<tên>`).
     - Toán tử: là, không là, là một trong, không là một trong, có giá trị, bắt đầu bằng.
     - Giá trị: ô chữ; `in`/`nin` là ô nhập nhiều giá trị (Enter hoặc dấu phẩy để thêm, tối đa
       100); `exists` không có ô. Country: ô 2 chữ cái, tự viết hoa, bên cạnh hiện tên nước bằng
       `Intl.DisplayNames` (không gói danh sách nước). Locale: ô chữ có `datalist` từ ngôn ngữ của
       site.
     - Dưới builder, một câu tóm tắt bằng lời sinh từ luật ("Khách ở VN **và** có utm_source bắt
       đầu bằng `news`").
     - Hộp ghi chú xuất hiện theo ngữ cảnh: có điều kiện `utm.*`/`attr.*` → ghi chú consent
       (R4.5a); có điều kiện `country` → ghi chú CDN (R4.5b).
  3. **Bộ thử** (thu gọn được): Country, Locale, năm ô UTM, danh sách cặp tên–giá trị cho thuộc
     tính tuỳ biến, hai ô chọn consent (personalisation, analytics). Kết quả cập nhật khi gõ:
     "Khách này nhận: **Gold members**" và danh sách mọi audience với ✓ / ✗ / "tắt". Tính bằng
     `resolveAudience` và `evaluateRules` của API-S1 trên danh sách đã tải, thay audience đang sửa
     bằng bản nháp trong form.

**API.**

| Hành động | Lời gọi | Server |
|---|---|---|
| Danh sách (+ `needsConsent`, `meta.enabled`) | `GET /api/v1/personalisation/audiences` | `personalisation/routes.ts:70` |
| Tạo | `POST …/audiences` | `:75`; schema `:58-67`; key `:53-56` |
| Sửa, bật/tắt | `PATCH …/audiences/:id` + `expectedUpdatedAt` | `:88` |
| Xoá | `DELETE …/audiences/:id` | `:104` (cascade variant) |
| Số variant mỗi audience | `GET …/variants` (một lời gọi, đếm ở client) | `:171` |
| Exposure 30 ngày | `GET …/exposures` (`meta.totals` theo `audienceKey`) | `:233-246` |

Mã lỗi: `VALIDATION`, `AUDIENCE_EXISTS`, `NOT_FOUND`, `AUDIENCE_CHANGED`.

**Quyền.** Site_Admin (`:21`). Không phải admin: mục nav ẩn, route hiện `NoPermission`.

**Chưa lưu / xung đột.** `LeaveGuard` theo route; đóng form bẩn hoặc chọn audience khác →
`ConfirmDialog`. Công tắc bật trên danh sách gửi `PATCH` có `expectedUpdatedAt`; `409` → tải lại
danh sách và báo "audience vừa được người khác sửa". Xoá: `ConfirmDialog` nêu số variant mất theo.

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Rỗng | Giải thích ba bước (tạo audience → thêm variant trên page hay item → xuất bản) + "New audience" |
| Feature_Off | Băng: "Personalisation đang tắt cho site này: mọi khách nhận nội dung mặc định. Audience và variant vẫn được giữ và vẫn sửa được." |
| Not_Configured | Không chặn gì. Hai ghi chú theo ngữ cảnh (consent, CDN) đóng vai này: chúng nói điều kiện ngoài nào phải có thì luật mới khớp |
| Hơn 10 audience bật | Cảnh báo R4.9 |
| Exposure lỗi | Cột hiện "—" kèm tooltip lỗi; bảng vẫn dùng được |

**RTL / a11y.** Mỗi dòng điều kiện là một `group` có nhãn "Điều kiện n"; nút xoá có
`aria-label` chứa số dòng. Thêm / xoá dòng chuyển focus tới dòng mới / dòng trước. Ô nhiều giá trị
là danh sách có nút xoá từng mục, dùng được bằng bàn phím. Ô country và key ép `dir="ltr"` (mã,
không phải văn bản). Kết quả bộ thử nằm trong `aria-live="polite"`.

### 4.3 S-VAR — variant và "View as"

**Việc của người dùng.** "Trang chủ nên có tiêu đề khác cho audience Gold, và tôi muốn thấy họ sẽ
nhận gì trước khi xuất bản."

**`OverrideEditor` (dùng chung với Arm).** Props: `{ subjectType, subject, value, onChange,
readOnly }`. Trả về đúng object `overrides` mà API nhận.

- **Item**: danh sách trường của collection, mỗi trường một ô chọn "ghi đè". Trường được chọn
  render bằng interface của form item, giá trị khởi đầu là giá trị gốc; bỏ chọn thì khoá bị xoá
  khỏi overrides. Ẩn: `id`, `status`, `sort`, `createdAt`, `updatedAt`
  (`personalisation/routes.ts:113`), trường hệ thống, trường mã hoá. Ghi đè thay cả giá trị trường
  ở cấp cao nhất (`personalisation/delivery.ts:84-91`): editor nói rõ điều này với trường dạng
  danh sách hoặc quan hệ. Thanh đếm dung lượng so với 64 KiB.
- **Page**: ô `title` (tuỳ chọn) và công tắc "Bố cục riêng cho audience này". Bật: nhúng
  `PageComposer` ở chế độ điều khiển — tách phần thân của `PageComposer` (`pages/page-composer.tsx:82`)
  thành `ComposerSurface({ layout, onChange, … })`; `PageComposer` hiện tại thành lớp vỏ nạp và lưu
  page, không đổi hành vi. Layout của variant khởi đầu là bản sao layout mặc định hiện tại.

**Bố cục — page composer.** Trên đầu composer thêm một bộ chọn "Đang sửa: [Nội dung mặc định ▾]".
Danh sách: Nội dung mặc định; mỗi variant ("Gold members · nháp"); "Add variant for…" mở danh sách
audience chưa có variant. Chọn một variant đổi composer sang layout của variant, với băng: "Bạn
đang sửa nội dung audience **Gold members** nhận. Trang mặc định không đổi." Thanh hành động của
variant: Save draft · Publish / Unpublish · Delete variant.

**Bố cục — item.** Thêm tab `variants` vào dãy tab của khung bên (`content/item-detail.tsx:141`,
`:1126`), chỉ với Site_Admin, nạp lazy. Trong tab: danh sách variant; chọn một cái mở
`OverrideEditor` ngay trong tab; cùng thanh hành động.

**"View as".** Bộ chọn riêng, cạnh nút Preview ở cả hai trình sửa: Mặc định hoặc một audience.
Chọn audience → khung chỉ đọc hiện nội dung sau khi áp variant của audience đó, tính ở client bằng
đúng phép ghép của delivery (thay khoá cấp cao nhất cho item; thay `title` / `layoutConfig` cho
page). Trường bị ghi đè có viền và nhãn "khác mặc định", mở ra được để so giá trị gốc. Nhãn trạng
thái: "Đã xuất bản — khách đang thấy" hoặc "Nháp — khách chưa thấy". Audience không có variant:
"Audience này nhận nội dung mặc định." Kèm liên kết tới bộ thử ở S-AUD để trả lời câu hỏi còn lại
("khách nào vào audience này").

**Cảnh báo lệch layout (R5.5).** `page.updatedAt > variant.updatedAt` và variant có `layoutConfig`
→ băng cảnh báo + nút "Dùng lại layout mặc định hiện tại" (thay layout của variant trong form,
chưa lưu).

**API.**

| Hành động | Lời gọi | Server |
|---|---|---|
| Variant của Subject | `GET /api/v1/personalisation/variants?subjectType=&subjectId=` | `personalisation/routes.ts:171` |
| Audience cho bộ chọn | `GET …/audiences` | `:70` |
| Tạo (luôn `draft`) | `POST …/variants` | `:178`; overrides `:116-129`; giới hạn 64 KiB `:114` |
| Lưu, xuất bản, gỡ | `PATCH …/variants/:id` + `expectedUpdatedAt` | `:200` |
| Xoá | `DELETE …/variants/:id` | `:221` |
| Exposure của Subject | `GET …/exposures?subjectType=&subjectId=` — với page, `subjectId` là **slug** | `:233`; ghi ở `routes/deliver.ts:716` |

Mã lỗi: `VALIDATION`, `OVERRIDES_TOO_LARGE`, `AUDIENCE_NOT_FOUND`, `SUBJECT_NOT_FOUND`,
`VARIANT_EXISTS`, `NOT_FOUND`, `VARIANT_CHANGED`, và các mã validation trường của API-V1.

**Quyền.** Site_Admin. Người khác không thấy bộ chọn, tab hay "View as"; trình sửa của họ không
đổi gì và không gọi `/personalisation/*`.

**Chưa lưu / xung đột.** Trình sửa có **hai** nguồn bẩn độc lập (nội dung mặc định, variant đang
mở). Đổi "Đang sửa" khi nguồn hiện tại bẩn → `ConfirmDialog`. `LeaveGuard` bật khi một trong hai
bẩn. `409 VARIANT_CHANGED` → `useConflict`. Xuất bản từ form bẩn: lưu rồi xuất bản trong một
`PATCH` (`{ overrides, status: 'published' }`), sau `ConfirmDialog`.

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Rỗng (chưa có variant) | "Mọi khách thấy cùng một nội dung. Thêm variant để một audience thấy khác đi." + "Add variant" |
| Chưa có audience | Trong bộ chọn: mục vô hiệu "Chưa có audience" + liên kết "Tạo audience…" tới Settings → Personalisation |
| Mọi audience đã có variant | Mục vô hiệu "Mọi audience đã có variant" |
| Feature_Off | Băng trong tab / dưới bộ chọn: variant đã xuất bản hiện **không** tới khách vì personalisation đang tắt |
| Audience của variant đang tắt | Nhãn "audience đang tắt" cạnh variant |

**RTL / a11y.** Bộ chọn "Đang sửa" là `select` gốc hoặc listbox có `aria-activedescendant`; đổi
variant được đọc qua `aria-live`. Băng "bạn đang sửa variant" có `role="status"`. Khung "View as"
là `region` có nhãn; đánh dấu "khác mặc định" là chữ kèm viền, không chỉ màu.

### 4.4 S-PV — thẻ pageviews

**Việc của người dùng.** "Site có ai xem không, và trang nào được xem nhiều nhất?"

**Bố cục.** Một thẻ `rounded-lg border bg-background p-4`: tiêu đề + bộ chọn khoảng (7 / 30 / 90
ngày, ba nút `aria-pressed`); hai số lớn (Views, Unique visits); biểu đồ đường SVG nội tuyến theo
ngày; danh sách năm path đứng đầu, mỗi dòng có thanh tỉ lệ. Dưới biểu đồ là `<details>` "Xem dạng
bảng". Ở chiều rộng hẹp hai số xếp chồng, biểu đồ co theo `viewBox`.

Thẻ là một component, đặt ở hai nơi: đầu `insights/list-page.tsx`, và một mục mới
`{ type: 'pageviews', … }` trong `BUILT_IN_WIDGETS` (`home/widgets.tsx:159`).

"Unique visits" đếm theo từng path mỗi ngày rồi cộng lại (`pageviews/rollup.ts:69-77`): một người
xem hai trang trong một ngày được đếm hai lần. Nhãn và tooltip nói đúng như vậy.

**API.** `GET /api/v1/pageviews/summary?from=&to=&top=5` (API-P1). Không dùng `GET /stats`.

**Quyền.** Site_Admin (API-P2). Không phải admin: trên Insights thẻ không render; trên Home
dashboard widget hiện dòng "Chỉ site admin xem được số liệu truy cập" (widget có thể đã nằm trong
bố cục được chia sẻ) và không gọi API.

**Chưa lưu / xung đột.** Thẻ chỉ đọc: không áp dụng.

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Feature_Off (`meta.enabled = false`) | "Đếm lượt xem đang tắt cho site này." + liên kết Settings → Features. Số cũ vẫn hiện bên dưới nếu có |
| Not_Configured (bật, không lượt nào trong khoảng) | "Chưa có lượt xem nào. Frontend của site gửi beacon mỗi lần xem trang." + đường dẫn beacon với id site + liên kết docs |
| Lỗi | Thông báo + Thử lại; trang Insights và các widget khác không bị ảnh hưởng |

**RTL / a11y.** Trục thời gian của biểu đồ luôn trái-sang-phải (quy ước dữ liệu theo thời gian);
phần còn lại theo chiều của giao diện. SVG có `role="img"` và `aria-label` tóm tắt (tổng, ngày cao
nhất). Path là chuỗi `dir="ltr"`, cắt bớt ở giữa, có `title` đầy đủ; path do khách gửi nên chỉ
hiển thị dạng văn bản.

### 4.5 S-COM — kết nối commerce

**Việc của người dùng.** "Tôi muốn sản phẩm từ cửa hàng Shopify hiện trong CMS, và biết nó có đang
đồng bộ không."

**Bố cục.** Route `settings/integrations/commerce`, nhóm nav "Integrations", nhãn "Commerce". Mỗi
provider một thẻ:

- **Chưa kết nối**: mô tả một câu, nút "Connect".
- **Form kết nối** (trong thẻ): Medusa — API URL, API key, Webhook secret; Shopify — Shop domain
  (`<store>.myshopify.com`), Access token, Webhook secret (`commerce/config.ts:19-24`). Cạnh
  Webhook secret có nút "Generate" (32 byte ngẫu nhiên từ `crypto.getRandomValues`, base64url) và
  nút hiện / ẩn; dòng trợ giúp: "Dán giá trị này vào cấu hình webhook của provider. Sau khi lưu,
  LumiBase không hiện lại nó." Dưới form: URL webhook (server trả về) kèm nút sao chép. Nút "Save
  & test": server thử credential trước khi lưu (`commerce/routes.ts:47`).
- **Đã kết nối**: `apiUrl` / `shopDomain`; nhãn trạng thái; "N sản phẩm · M khuyến mãi · đồng bộ
  gần nhất <thời gian tương đối>" (API-C1); URL webhook + sao chép; liên kết tới hai collection;
  các nút "Sync now", "Test connection", "Replace credentials" (mở form trống), "Disconnect".
- **Kết quả sync** ngay dưới nút: "Sản phẩm: +3 mới, 12 cập nhật, 1 xoá. Khuyến mãi: …". Có
  `truncated` → cảnh báo "Chưa đi hết danh mục (giới hạn 200 trang, `commerce/sync.ts:20`); sản
  phẩm thừa chưa được dọn."

**API.**

| Hành động | Lời gọi | Server |
|---|---|---|
| Trạng thái | `GET /api/v1/integrations/commerce` (+ `sync`, API-C1) | `commerce/routes.ts:27` |
| Kết nối / thay credential | `PUT …/commerce/:provider` | `:42` (kiểm trước khi lưu `:47`) |
| Ngắt | `DELETE …/commerce/:provider` | `:57` |
| Full sync | `POST …/commerce/:provider/sync` | `:65` (đồng bộ, chạy trong request) |
| Thử kết nối | `POST …/commerce/:provider/verify` (API-C2) | mới |

Mã lỗi: `VALIDATION`, `COMMERCE_CREDENTIALS_REJECTED` (422), `COMMERCE_UNREACHABLE` (502; gồm cả
URL bị bộ chặn SSRF từ chối, `commerce/config.ts:33-39`), `COMMERCE_RATE_LIMITED`,
`COMMERCE_UNAVAILABLE`, `COMMERCE_NOT_FOUND`, `COMMERCE_NOT_CONFIGURED`, lỗi kho bí mật (503).

**Sync là một request dài.** Không tự thử lại (`retry: 0` — tự thử lại là chạy hai full sync).
Request đứt hoặc quá thời gian → "Không biết kết quả. Đồng bộ có thể vẫn đang chạy; bấm làm mới
trạng thái sau ít phút." Sau mọi kết cục, tải lại `GET` trạng thái.

**Quyền.** Site_Admin (`:25`).

**Chưa lưu / xung đột.** Form kết nối bẩn → `LeaveGuard`. Hai admin cùng thay credential: người
lưu sau thắng (PUT thay cả config). Chấp nhận: không có dữ liệu nào để gộp, và cả hai đều thấy
trạng thái mới sau khi lưu.

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Rỗng = Not_Configured (không provider nào kết nối) | Hai thẻ "Connect", một câu giải thích: LumiBase chỉ **phản chiếu** danh mục để hiển thị; không có giỏ hàng hay thanh toán |
| Feature_Off | Không có công tắc riêng (R11.7). Không hiện băng |
| Kho bí mật không sẵn sàng (503 khi lưu) | "Deployment này chưa cấu hình khoá mã hoá nên không lưu được credential. Việc của người vận hành." + liên kết docs |
| Đã kết nối, chưa sync lần nào | "Chưa đồng bộ lần nào" + "Sync now" là hành động chính |

**RTL / a11y.** URL, domain, mã lỗi: `dir="ltr"`. Nút sao chép báo "Đã sao chép" qua `aria-live`.
Trường Secret: `type="password"`, `autocomplete="off"`, `spellcheck="false"`; nút hiện / ẩn có
`aria-pressed`. Trong lúc sync, nút có `aria-busy` và chữ "Đang đồng bộ…".

### 4.6 S-FIG — hộp thoại Figma import

**Việc của người dùng.** "Tôi có một frame trong Figma; tôi muốn nó thành một block trong CMS mà
không phải gõ lại từng trường."

**Bố cục.** Nút "Import from Figma" ở đầu danh sách collection (`data-model/list.tsx`), chỉ với
Site_Admin. Hộp thoại `role="dialog"` `aria-modal`, có chỉ báo bước:

1. **Token** (bỏ qua khi `hasToken`): một câu giải thích lấy personal access token ở đâu và cần
   quyền đọc file; ô `type="password"`; "Save token". Server chỉ lưu, không thử (`figma/routes.ts:78-86`),
   nên dòng trợ giúp nói: "Token được kiểm khi bạn xem trước một frame."
2. **Frame**: ô dán link ("Copy link to selection" trong Figma), ô tên collection và nhãn (tuỳ
   chọn; mẫu `[a-z][a-z0-9_]{0,62}`), nút "Preview". Kết quả: bảng trường (tên, kiểu, interface,
   nhãn), display template, và khối "Gợi ý theme" chỉ đọc. Dưới cùng: liên kết nhỏ "Thay token" /
   "Xoá token" (xoá có xác nhận).
3. **Import**: tóm tắt sẽ tạo gì ("collection ẩn `block_hero` với 6 trường"); bộ chọn tuỳ chọn
   "Cũng cho phép block này trong…" liệt kê trường `blocks` dạng `collection.field`; nút "Import".
   Xong: "Đã tạo block" + liên kết tới collection; danh sách collection được làm mới.

**API.**

| Hành động | Lời gọi | Server |
|---|---|---|
| Có token chưa | `GET /api/v1/integrations/figma` | `figma/routes.ts:74` |
| Lưu / xoá token | `PUT …/figma/token`, `DELETE …/figma/token` | `:78`, `:88` |
| Xem trước (không ghi) | `POST …/figma/preview` | `:107`; schema `:93-99` |
| Nhập | `POST …/figma/import` | `:122`; `addToBlocksField` `:117-120` |

Mã lỗi: xem R8.5. `FIGMA_TOKEN_REJECTED` ở bước 2 đưa người dùng về bước 1 với thông báo.

**Quyền.** Site_Admin (`:29`).

**Chưa lưu / xung đột.** Đóng hộp thoại khi đã có bản xem trước mà chưa nhập → `ConfirmDialog`.
Xung đột duy nhất là tên collection đã tồn tại (`409 COLLECTION_EXISTS`): quay về ô tên, giữ bản
xem trước. Bản xem trước không được coi là bản sẽ nhập: server đọc lại frame khi import
(`:125`), nên bước 3 nói "frame được đọc lại lúc nhập".

**Riêng về trạng thái.**

| Trạng thái | Hiện gì |
|---|---|
| Not_Configured = Feature_Off (chưa có token) | Bước 1 |
| Rỗng | Không áp dụng cho hộp thoại; bước 2 trước khi xem trước chỉ có ô dán link |
| Frame không có layer chữ hay ảnh (`FIGMA_NO_FIELDS`) | "Frame này không có layer chữ hay ảnh để ánh xạ." Không cho sang bước 3 |
| Không có trường `blocks` nào | Bộ chọn hiện mục vô hiệu "Chưa có trường blocks" + giải thích: block vẫn được tạo; thêm nó vào một trường sau ở Data model → trường → Allowed blocks |

**RTL / a11y.** Focus vào tiêu đề bước khi đổi bước; chỉ báo bước có `aria-current="step"`. Tên
frame, tên layer, chữ đọc từ Figma render dạng text node (R8.7), `dir="auto"`. Ô link và tên
collection `dir="ltr"`.

## 5. Xử lý Secret (S-COM, S-FIG)

1. **Server → trình duyệt: không có.** `describeConfig` chỉ trả phần không bí mật
   (`commerce/config.ts:93-97`); Figma chỉ trả `hasToken` (`figma/routes.ts:74`). Epic không thêm
   trường nào vào các response này ngoài `sync` (số đếm và thời điểm).
2. **Trong trình duyệt.** Giá trị Secret chỉ sống trong state cục bộ của form đang mở. Xoá khi lưu
   thành công và khi form đóng. Khi lưu thất bại form còn mở và giữ giá trị (để sửa URL mà không
   gõ lại key); vẫn không rời khỏi component đó.
3. **Không qua `useMutation` variables.** react-query giữ `variables` trong mutation cache. Lời
   gọi mang Secret là hàm async thường với state `pending` cục bộ, hoặc mutation có `gcTime: 0` và
   thân request lấy từ một ref, không từ `variables`.
4. **Không vào storage, URL, title, analytics, breadcrumb lỗi.** Test: sau khi gửi form với một
   chuỗi đánh dấu, chuỗi đó không có trong `localStorage`, `sessionStorage`, `location.href`,
   query cache, mutation cache, và không có trong bất kỳ lời gọi `console.*` nào.
5. **Thông báo lỗi.** Hiện theo mã. Thông báo gốc của server cho các mã `COMMERCE_*` / `FIGMA_*`
   chỉ chứa tên provider và mã HTTP; `COMMERCE_UNREACHABLE` và `FIGMA_UNAVAILABLE` chèn thông báo
   của `fetch` (`commerce/config.ts:37`, `figma/client.ts:90`) — **[Giả định]** thông báo đó không
   bao giờ chứa credential (credential đi trong header, không trong URL). Slice S6 và S7 có test
   với Stub ném lỗi chứa URL để xác nhận, và Studio không hiện phần thông báo gốc của hai mã này.
6. **Audit.** API-A1 ghi tên trường (`apiKey`, `webhookSecret`, `token`), không ghi giá trị.
7. **Agent.** Không skill nào nhận Secret (R9.6). Một agent được nhờ "kết nối Shopify" trả lời
   rằng đây là việc của người và chỉ tới màn này.

## 6. Hợp đồng agent skill

File: `modules/personalisation/agent-tools.ts`, `modules/experiments/agent-tools.ts` (theo mẫu
`modules/forms/agent-tools.ts:113`). Schema: `packages/contracts/src/agent-tools/personalisation.ts`,
`experiments.ts`, mỗi file được spread một dòng vào `schemas.ts` (như `:671`). Metadata: một khối ở
cuối `packages/ai-skills/src/skills.ts`. Đăng ký: **một dòng** trong `services/ai-harness.ts` (file
của E04), cạnh `:2741`:
`Object.assign(skills, personalisationSkills(ctx), experimentSkills(ctx));`

Mọi handler: (1) kiểm Site_Admin trên người gọi, hoặc trên người yêu cầu khi một approval thực thi
(như `forms/agent-tools.ts:129-132`); (2) gọi service của API-E1; (3) bọc văn bản của site bằng
`untrustedBlock`.

| Skill | Capability | Duyệt | Input (rút gọn) | Ghi chú |
|---|---|---|---|---|
| `listAudiences` | `config:read` | không | `{}` | Trả `enabled` của tính năng, audience theo thứ tự đánh giá, `needsConsent`, số variant, `updatedAt` |
| `createAudience` | `config:write` | không | như `audienceSchema` | Audience mới chưa có variant nên chưa đổi gì với khách |
| `updateAudience` | `config:write` | **có** (`dangerous`) | `{ audience, expectedUpdatedAt, patch }` | Đổi luật là đổi ai thấy gì |
| `deleteAudience` | `config:delete` | **có** (tên bắt đầu bằng `delete`) | `{ audience, expectedUpdatedAt }` | Kết quả ghi số variant đã xoá theo |
| `testAudienceRules` | `config:read` | không | `{ context, rules? }` | Chỉ đọc: audience thắng và kết quả từng audience; `rules` để thử luật chưa lưu |
| `listVariants` | `items:read` | không | `{ subjectType?, subjectId?, audience? }` | |
| `saveVariantDraft` | `items:write` | không | `{ subjectType, subjectId, audience, overrides, expectedUpdatedAt? }` | Tạo hoặc sửa; **không bao giờ** đặt `published`; variant đang `published` thì từ chối (`VARIANT_PUBLISHED`: gỡ xuất bản trước) |
| `publishVariant` | `items:write` | **có** (`dangerous`) | `{ variant, expectedUpdatedAt }` | |
| `unpublishVariant` | `items:write` | không | `{ variant, expectedUpdatedAt }` | Hướng an toàn |
| `deleteVariant` | `items:write` | **có** (tên) | `{ variant, expectedUpdatedAt }` | |
| `listExperiments` | `items:read` | không | `{ status? }` | Trả `enabled` của tính năng và `updatedAt` |
| `createExperiment` | `items:write` | không | như `createSchema` (`experiments/routes.ts:84-95`) | Luôn tạo `draft` |
| `updateExperiment` | `items:write` | không | `{ experiment, expectedUpdatedAt, patch }` | Chỉ khi `draft`. Hẹp hơn REST có chủ ý: agent không sửa experiment đang chạy |
| `startExperiment` | `items:write` | **có** (`dangerous`) | `{ experiment, expectedUpdatedAt }` | Cùng các từ chối với REST (`SUBJECT_BUSY`, `TOO_MANY_RUNNING`, …) |
| `stopExperiment` | `items:write` | không | `{ experiment }` | Hướng an toàn: agent kéo phanh được |
| `deleteExperiment` | `items:write` | **có** (tên) | `{ experiment, expectedUpdatedAt }` | Không xoá experiment `running` |

Đã có, không đổi: `analyzeExperiment`, `promoteExperimentWinner` (`services/ai-harness.ts:2281,2300`).

"Hẹp hơn REST" là được phép (hợp đồng chỉ cấm **yếu** hơn). Hai chỗ hẹp có chủ ý: `saveVariantDraft`
không xuất bản; `updateExperiment` chỉ với `draft`.

Không có ở epic này: skill kết nối commerce, đặt token Figma (Secret); skill `syncCommerce`
(ghi nhiều, chạy dài — B383); skill import Figma (ghi schema).

**Bật / tắt tính năng** không cần skill mới: `proposeFeatureChange('personalisation', { config:
{ enabled: false } })` của E01, người duyệt.

## 7. Feature descriptor

Mỗi module một `feature.descriptor.ts` (mẫu: `modules/forms/feature.descriptor.ts`), một dòng import
trong `modules/feature-catalog/registry.ts`. Không descriptor nào có `flag`: theo
`packages/contracts/src/feature-catalog/descriptor.ts:155-160` đó là tính năng "luôn có", chỉ có
cấu hình. Check chạy trong transaction `READ ONLY`, giới hạn 2 giây, không gọi mạng
(`descriptor.ts:78-82`) — nên **không check nào thử credential với provider**; việc đó là
`verify` của API-C2, do người hoặc màn S-COM gọi.

| Key | Config | Check (id → mã finding, mức, ai sửa) | `disable.effect` |
|---|---|---|---|
| `personalisation` | `enabled`: settings `personalisation.enabled`, boolean, mặc định `true`, agent đề xuất được | `audiences` → `PERSONALISATION_NO_AUDIENCE` (info, agent) khi không audience nào bật · `variants` → `PERSONALISATION_NO_PUBLISHED_VARIANT` (warn, agent) khi có audience bật mà không variant nào xuất bản · `paused` → `PERSONALISATION_PAUSED` (info, site_admin) khi `enabled = false` mà có variant xuất bản · `audienceCount` → `PERSONALISATION_MANY_AUDIENCES` (warn) trên 10 | "Mọi khách nhận nội dung mặc định; không exposure nào được ghi." `stillRuns`: route quản trị. `cacheKeys`: `audiencesCacheKey(siteId)` |
| `experiments` | `enabled`: settings `experiments.enabled`, mặc định `true`, agent đề xuất được | `running` → `EXPERIMENTS_NONE_RUNNING` (info) · `subjects` → `EXPERIMENT_SUBJECT_MISSING` (warn, agent) cho experiment `running` mà Subject đã mất · `stale` → `EXPERIMENT_RUNNING_LONG` (warn) chạy quá 90 ngày · `paused` → `EXPERIMENTS_PAUSED` (info) khi tắt mà còn experiment `running` | "Không Arm nào được gán; beacon không ghi." `cacheKeys`: `runningCacheKey(siteId)` |
| `commerce` | không | `secrets` → `COMMERCE_SECRETS_UNAVAILABLE` (fail, operator) khi `hasProvider('keys')` sai · `connection` → `COMMERCE_NOT_CONNECTED` (info, site_admin) · `freshness` → `COMMERCE_SYNC_STALE` (warn, site_admin) khi đã kết nối mà `synced_at` lớn nhất cũ hơn 7 ngày hoặc không có | "Ngắt kết nối xoá credential và ngừng nhận webhook; dữ liệu đã đồng bộ được giữ." |
| `figma-import` | không | `secrets` (như trên) · `token` → `FIGMA_NO_TOKEN` (info, site_admin) | "Xoá token dừng mọi lần nhập mới; block đã nhập được giữ." |
| `pageviews` | `enabled`: settings `pageviews.enabled` (sẵn có), mặc định `true`, agent đề xuất được | `off` → `PAGEVIEWS_OFF` (info) · `beacon` → `PAGEVIEWS_NO_RECENT_HITS` (warn, site_admin) khi bật mà 7 ngày không có dòng nào trong `lumibase_pageview_daily` | "Beacon không ghi gì; số liệu cũ được giữ." |

`requires.migrations`: `0046_personalisation`, `0047_experiments`, `0010_pageviews`.

Hệ quả phải ghi trong CHANGELOG: `managedSettingsKeys` (`feature-catalog/catalog.ts:82-89`) gom
mọi `settingsKey` của descriptor, nên skill `upsertSetting` chung sẽ **từ chối** các khoá
`personalisation`, `experiments`, `pageviews` và trỏ agent sang `proposeFeatureChange`. Với
`pageviews` đây là thay đổi hành vi của agent (trước ghi được cả object, kể cả `hashSalt`).
Catalog chỉ quản trường `enabled`; ghi của nó gộp theo trường và giữ nguyên các trường anh em
(`descriptor.ts:91`).

**[Giả định]** `PageviewService` giữ settings trong bộ nhớ 30 giây (`pageviews/service.ts:41`),
nên tắt pageviews có hiệu lực sau tối đa 30 giây trên mỗi instance. Chấp nhận; ghi trong docs.

## 8. Kiểm kê dropdown (CLAUDE.md luật 10)

Mỗi dòng là một test "danh sách rỗng".

| Dropdown | Khi rỗng | Lối thêm |
|---|---|---|
| Subject picker · page | "Chưa có page nào" | Liên kết "Tạo page" |
| Subject picker · collection | "Chưa có collection nào" | Liên kết Data model |
| Subject picker · item (kết quả tìm) | "Không item nào khớp" / "Collection này chưa có item" | Liên kết "Tạo item" trong collection đó |
| Goal `datalist` | Không render `datalist`; ô chữ vẫn nhập được | Không cần: nhập tự do |
| Rule builder · thuộc tính, toán tử, `match` | Danh sách cố định, không bao giờ rỗng | — |
| Locale `datalist` | Không render; dòng trợ giúp "nhập mã ngôn ngữ, ví dụ `vi`" | Nhập tự do |
| "Add variant for…" | "Chưa có audience" hoặc "Mọi audience đã có variant" (mục vô hiệu) | "Tạo audience…" |
| "Đang sửa" (variant) | Luôn có "Nội dung mặc định" | — |
| "View as" | Luôn có "Mặc định"; không audience → thêm mục vô hiệu "Chưa có audience" | "Tạo audience…" |
| OverrideEditor · chọn trường | "Collection này không có trường nào ghi đè được" | Liên kết tới collection trong Data model |
| Figma · trường `blocks` | Mục vô hiệu "Chưa có trường blocks" + giải thích | Liên kết Data model |
| Thẻ pageviews · khoảng ngày | Ba nút cố định | — |
| Menu hành động của audience / variant / experiment | Luôn có ít nhất một mục; hành động không làm được thì vô hiệu kèm lý do (ví dụ Delete khi `running`) | — |

Mọi Surface là của admin nên nhánh "không được thêm → mục 'No item' vô hiệu" chỉ xảy ra khi đích
của lối thêm cần quyền khác; khi đó mục vô hiệu kèm lý do thay cho liên kết.

## 9. Ngân sách bundle

Số đo: ngân sách 207 000 B gzip JS (`apps/studio/bundle-budget.json:3`); 2.7.0 đo khoảng 206 300 B
(theo điều phối; research chưa tự build). Dư khoảng 0,6 kB cho **cả** v2.8.0, gồm route chẩn đoán
của E10.

Kế hoạch:

1. Chỉ hai cặp route (R12.2). Mỗi cặp = một dòng `lazy()` + hai `createRoute` + hai mục trong cây.
   Ước lượng 80–130 B gzip mỗi cặp **[Giả định]**; slice S0 đo thật.
2. Không gì khác chạm chunk khởi động: không import tĩnh từ `router.tsx` hay shell vào module của
   epic; test `components/__tests__/lazy-boundaries.test.tsx` được mở rộng để khẳng định các module
   mới không nằm trong đồ thị import tĩnh của `main.tsx`.
3. `@lumibase/contracts/personalisation` (API-S1) là subpath riêng để không kéo cả barrel của
   contracts vào chunk nào.
4. **Dự phòng nếu S0 đo vượt**, theo thứ tự: (a) gộp thành một cặp route có tham số
   `settings/surfaces/$surface` phục vụ cả Personalisation và Commerce (và mời E10 dùng chung);
   (b) đưa Commerce thành một mục trong trang Integrations sẵn có thay vì route riêng. Không nâng
   ngân sách.

## 10. Đã cân nhắc và loại

| Phương án | Vì sao loại |
|---|---|
| Release flag cho từng tính năng | OD-1: tính năng đã GA; flag `dark` làm vỡ site đang dùng; flag `ga` vĩnh viễn trái `removeBy`. Config `enabled` đạt cùng mục tiêu vận hành |
| Một route cho mỗi Surface (6 cặp) | Vượt ngân sách chunk khởi động |
| Trình sửa variant là form JSON | Đúng với API nhưng không dùng được cho người không biết cấu trúc `layoutConfig`; đó chính là hiện trạng "gọi API" |
| Variant của page chỉ ghi đè từng section | API chỉ nhận cả `layoutConfig` (`personalisation/routes.ts:116-122`); ghép theo section cần đổi delivery. Thay vào đó: cảnh báo lệch (R5.5) |
| "Preview theo audience" bằng iframe frontend là bắt buộc | Cần đổi delivery **và** frontend của từng site; không tự hoàn tất được trong Studio. Đưa xuống dưới cut line (R13); phần bắt buộc là "View as" trong Studio |
| Đánh giá luật ở server cho bộ thử | Xem §3 |
| Lưu lịch sử sync commerce | Xem §3 |
| Dựng `components/ui` (Dialog, Select, Tabs…) | Đúng hướng lâu dài nhưng là một epic riêng; ở đây chỉ thêm bốn thành phần dùng chung |
| Mở các màn cho editor | Cần mô hình quyền mới ở server (B380) |
| Chuyển màn Experiments sang Settings | Người dùng đã quen vị trí; không lý do để dời |
| Trang cấu hình pageviews (strategy, consent, bot filter) | Thẻ là yêu cầu; cấu hình `enabled` đã có ở Settings → Features qua Catalog. Các trường khác là quyết định riêng tư, để sau |
| Skill `syncCommerce`, skill import Figma | Xem §6 |

## 11. Kiểm thử

- **Studio, vitest + testing-library** (theo test sẵn có của `modules/forms/__tests__`): mỗi
  Surface một file cho sáu trạng thái của R2, một file cho từng dòng của §8, một file cho chưa-lưu
  và xung đột. Test Secret của §5.4. RTL: mở rộng `components/__tests__/rtl-direction.test.tsx`.
- **CMS, vitest với Postgres thật**: API-E1 giữ nguyên các test route sẵn có (không sửa, không
  nới). Test mới: API-X1 (hai người ghi → một `409`, không ghi gì), API-T1 (bật → ghi → tắt → bật,
  dữ liệu nguyên; hai site độc lập), API-V1, API-P1/P2, API-C1/C2 (Stub), API-A1 (dòng audit không
  chứa giá trị).
- **Kiểm đột biến** (🔒 trong `tasks.md`): bỏ phép kiểm admin của skill; bỏ điều kiện `WHERE
  updated_at`; bỏ nhánh `enabled` ở `loadAudiences`; bỏ phép kiểm trường mã hoá của API-V1; bỏ
  phép kiểm quyền của API-P2. Mỗi cái phải làm đỏ ít nhất một test.
- **Trình duyệt (Phase 3, research làm)**: sáng và tối, 360 px, RTL, chỉ bàn phím, cho từng
  Surface; `apps/studio/e2e/rtl-layout.e2e.mjs` mở rộng cho hai route mới.
- **Không kiểm được ở đây**: Medusa, Shopify và Figma thật (R7.10, R8.8); header địa lý của CDN.

## 12. Danh sách giả định (implementer xác nhận hoặc bác trong `review-log.md`)

1. Validator của item gọi được ở chế độ từng phần ngoài `ItemService.patch` (API-V1).
2. Metadata trường cho biết trường nào mã hoá, đọc được ở cả Studio và CMS (R5.4a, API-V1).
3. Phép kiểm layout của `PATCH /pages/:id` tách gọi riêng được (API-V1).
4. Mỗi cặp route tốn 80–130 B gzip (§9).
5. Thông báo lỗi `fetch` không chứa credential (§5.5).
6. Mọi deployment có cache provider; không có thì API-T1 tốn một truy vấn settings mỗi request delivery.
7. Beacon của experiment đọc được danh sách đã cache qua `loadRunning` (API-T1).
8. Xoá experiment xoá theo các bảng sự kiện (R3.9 nói "số liệu mất theo").
9. `client.schema` cho danh sách trường đủ rẻ để lọc trường `blocks` ở client (§3).
10. Risk của skill là theo skill, không theo đối số — nên tách `saveVariantDraft` / `publishVariant` (§6).
11. Ghi config của Catalog giữ các trường anh em của `pageviews` (`hashSalt`, `strategy`).
12. Trang Features của E01 sửa được config `enabled` (R11.5); nếu chỉ hiển thị thì S0 thêm việc đó.
