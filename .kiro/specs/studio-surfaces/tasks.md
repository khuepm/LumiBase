# Tasks — Studio surfaces (E05, v2.8.0)

> Spec nằm ở nhánh `claude/v280-studio-surfaces-spec`. Nhánh code do điều phối đặt tên.
> Mỗi slice là một hoặc vài commit nhỏ, đẩy ngay sau khi xanh.
>
> **Điều kiện chung cho mọi slice**
> - `pnpm typecheck` sạch; test của slice xanh (CMS: với `DATABASE_URL` trỏ vào Postgres thật).
> - Không sửa, bỏ qua hay nới test có sẵn. API-E1 là refactor: test route cũ phải xanh nguyên trạng.
> - `pnpm studio:budget` xanh **mà không sửa** `apps/studio/bundle-budget.json`.
> - Mọi chuỗi mới có ở `locales/en` và `locales/vi`.
> - Báo cáo slice ghi lệnh đã chạy và kết quả thật; phần chưa chạy ghi là chưa chạy.
> - Một Surface chỉ "xong" khi đủ sáu trạng thái của R2, các dòng dropdown của `design.md` §8, và
>   đã được chính implementer mở trong trình duyệt ở sáng, tối, 360 px và RTL (kèm ảnh chụp).
>
> **Kiểm đột biến** (test đánh dấu 🔒): gỡ đúng phép kiểm mà test bảo vệ, chạy lại, test phải đỏ;
> khôi phục; ghi tên đột biến và kết quả vào báo cáo slice.
>
> Số đặt chỗ: không migration · Setup Impact `630–639` · backlog `B380–B389`.
> File dùng chung: `router.tsx` và `locales/*` là của E05 (E10 thêm một màn); `services/ai-harness.ts`,
> `packages/ai-skills`, `packages/contracts/src/agent-tools` là của E04 — E05 chỉ thêm file riêng
> và đúng một dòng đăng ký ở mỗi nơi.

## Thứ tự, lý do xếp hạng và cut line

Xếp theo giá trị với người dùng chia cho phần còn thiếu để dùng được:

| Hạng | Surface | Vì sao ở vị trí này |
|---|---|---|
| 1 | S-EXP tạo / sửa experiment | Màn đã có nhưng là ngõ cụt: xem báo cáo được mà không tạo được gì, và trạng thái rỗng hứa một skill không tồn tại. Một màn là khép kín cả vòng tạo → chạy → đọc → promote. Dựng luôn `OverrideEditor` mà hạng 3 dùng lại |
| 2 | S-AUD audience + rule builder | Điều kiện của hạng 3; tự nó chưa đổi gì với khách |
| 3 | S-VAR variant + "View as" | Cùng hạng 2 mới thành một tính năng dùng được; đây là chỗ personalisation có giá trị |
| 4 | Agent skill | Mục tiêu của owner: agent tự bật và sửa tính năng. Cần service của hạng 1–3 |
| 5 | S-PV thẻ pageviews | Nhỏ, chỉ đọc, ai cũng hiểu ngay; kèm việc siết quyền đường đọc |
| 6 | S-COM commerce | Giá trị cao với site bán hàng, không có với site khác; chỉ kiểm được bằng Stub |
| 7 | S-FIG Figma import | Dùng một lần khi dựng site; backlog xếp mức thấp; chỉ kiểm được bằng Stub |
| 8 | Preview theo audience trên frontend thật | Cần frontend của site hợp tác; "View as" ở hạng 3 đã trả lời phần lớn câu hỏi |

```
S0 nền & đo ngân sách ─ S1 S-EXP ─ S2 S-AUD ─ S3 S-VAR ─ S4 skill & catalog ─ S5 S-PV
══════════════════════════ CUT LINE ══════════════════════════
S6 S-COM ─ S7 S-FIG ─ S8 preview frontend
──────────────────────────────────────────────────────────────
S9 docs, DoD, bàn giao review  (luôn làm, cho đúng những gì đã giao)
```

Trên cut line là điều kiện để Phase 3 có thể ra `accepted`. Nếu trễ, bỏ từ dưới lên: S8 → S7 → S6.
Một slice dưới cut line hoặc được giao **đủ**, hoặc không được bắt đầu: không merge màn dở. Khi bỏ
S6 hoặc S7, descriptor của tính năng đó (S4) vẫn giữ, và dòng backlog B239 / B237 giữ `open` với
ghi chú "spec có sẵn ở `.kiro/specs/studio-surfaces`".

Ước lượng (một implementer): S0 1 ngày · S1 4–5 · S2 3–4 · S3 4 · S4 3 · S5 1–2 · S6 2–3 · S7 2 ·
S8 2 · S9 1–2. Phần trên cut line cộng S9 khoảng 18–21 ngày: **lớn hơn cỡ M mà portfolio ước**
(portfolio không tính việc tách service, xung đột, công tắc tắt và validation override).

---

- [ ] **S0. Nền và đo ngân sách** (R2, R12)
  - 0.1 Khai hai cặp route với trang rỗng lazy: `settings/personalisation`,
    `settings/integrations/commerce` (cả cây root và `$adminPath`). Chạy `pnpm -F @lumibase/studio build`
    rồi `pnpm studio:budget`; **ghi con số trước và sau vào báo cáo và gửi điều phối** (OD-4).
    Vượt → dùng dự phòng `design.md` §9.4 và báo lại; không nâng ngân sách.
  - 0.2 `modules/surfaces/states.tsx`, `confirm-dialog.tsx`, `use-conflict.ts` (`design.md` §2.3).
  - 0.3 Mục nav "Personalisation" và "Commerce" trong `modules/settings/layout.tsx`, lọc theo
    `permissions.isAdmin`.
  - 0.4 Mở rộng `components/__tests__/lazy-boundaries.test.tsx`: không module nào của epic nằm
    trong đồ thị import tĩnh của chunk khởi động.
  - Files: `apps/studio/src/router.tsx`, `modules/settings/layout.tsx`, `modules/surfaces/*`,
    `modules/personalisation/personalisation-page.tsx` (rỗng), `modules/settings/commerce-page.tsx` (rỗng).
  - Tests: `modules/surfaces/__tests__/states.test.tsx` (mỗi trạng thái có `role` đúng; `ConfirmDialog`
    bẫy và trả focus, `Escape` = ở lại); `use-conflict.test.ts`; lazy-boundaries.
  - Done: ngân sách xanh với hai cặp route; hai route hiện `NoPermission` cho người không phải
    admin và khung rỗng cho admin; con số đã gửi điều phối.

- [ ] **S1. S-EXP — tạo và sửa experiment** (R3, R11, R14; `design.md` §4.1)
  - 1.1 **CMS · API-E1**: `modules/experiments/service.ts` (`create`, `update`, `start`, `stop`,
    `remove`), `routes.ts` gọi service. Test route sẵn có xanh nguyên trạng.
  - 1.2 **CMS · API-X1**: `expectedUpdatedAt` trên `PATCH /experiments/:id` → `409 EXPERIMENT_CHANGED`.
  - 1.3 **CMS · API-V1 (phần Arm)**: kiểm overrides của Arm với item (trường tồn tại, không mã hoá,
    validation từng phần) và với page (kiểm layout). Hàm kiểm đặt ở một file dùng chung để S3 gọi lại.
  - 1.4 **CMS · API-T1 + descriptor**: `experiments.enabled` ở `loadRunning` và beacon;
    `GET /experiments` thêm `meta.enabled`; `modules/experiments/feature.descriptor.ts` + một dòng
    trong `feature-catalog/registry.ts`.
  - 1.5 **CMS · API-A1**: thêm `/api/v1/experiments` vào `ADMIN_CHANGE_AUDIT_PREFIXES`.
  - 1.6 **Studio · `OverrideEditor`**: `modules/surfaces/override-editor/` (item và page); tách
    `ComposerSurface` khỏi `PageComposer` không đổi hành vi (test sẵn có của composer xanh nguyên trạng).
  - 1.7 **Studio · màn**: `experiment-editor.tsx`, `subject-picker.tsx`, `experiments-i18n.ts`;
    sửa `experiments-page.tsx` (tab Report / Setup, nút New, trạng thái lỗi của danh sách, mọi
    chuỗi qua i18n); `modules/insights/api.ts` thêm `create`, `get`, `update`, `remove`.
  - Tests CMS: `modules/experiments/__tests__/service.test.ts`; 🔒 xung đột (hai `PATCH` cùng
    `expectedUpdatedAt` → đúng một `409`, bản ghi không đổi; đột biến: bỏ `WHERE updated_at`);
    🔒 công tắc (bật → chạy → tắt: delivery không gán Arm, beacon không ghi → bật lại: số liệu
    nguyên; hai site độc lập; đột biến: bỏ nhánh `enabled`); 🔒 override (trường lạ, trường mã hoá,
    giá trị sai kiểu bị từ chối; đột biến: bỏ phép kiểm trường mã hoá); descriptor (mỗi finding
    với dữ liệu dựng sẵn); audit (dòng `admin_change` có tên trường, không có giá trị).
  - Tests Studio: `insights/__tests__/experiment-editor.test.tsx` (tạo hợp lệ; từng lỗi validation
    cạnh trường; sửa theo từng trạng thái R3.7; start với từng mã R3.8; xoá có xác nhận);
    `subject-picker.test.tsx` (ba danh sách rỗng của §8); `experiments-states.test.tsx` (sáu trạng
    thái + Subject đã mất); chưa-lưu và xung đột; `override-editor.test.tsx`.
  - Done: một admin, không dùng API, tạo experiment trên một page và trên một item, start, thấy
    báo cáo, stop, sửa tên, xoá. Trạng thái rỗng không còn nhắc tới API. Feature_Off hiện băng.

- [ ] **S2. S-AUD — audience và rule builder** (R4, R11, R14; `design.md` §4.2)
  - 2.1 **CMS · API-S1**: chuyển `rules.ts` sang `packages/contracts/src/personalisation/rules.ts`,
    thêm export subpath; file cũ re-export. Test `rules` sẵn có xanh nguyên trạng.
  - 2.2 **CMS · API-E1 + API-X1**: `modules/personalisation/service.ts` (audience và variant);
    `expectedUpdatedAt` trên hai `PATCH`.
  - 2.3 **CMS · API-T1 + descriptor + API-A1**: `personalisation.enabled` ở `loadAudiences`;
    `meta.enabled`; `feature.descriptor.ts`; prefix audit.
  - 2.4 **Studio**: `personalisation-page.tsx`, `audience-form.tsx`, `rule-builder.tsx`,
    `audience-tester.tsx`, `personalisation-api.ts`, `personalisation-i18n.ts`,
    `locales/{en,vi}/personalisation.json`.
  - Tests CMS: như S1 cho service, 🔒 xung đột, 🔒 công tắc (tắt: mọi khách nhận mặc định, không
    exposure; cache hit không thêm truy vấn — đếm truy vấn), descriptor, audit.
  - Tests Studio: `rule-builder.test.tsx` (mọi toán tử; 1 và 20 điều kiện; `in` với 100 giá trị;
    `attr.<tên>` sai mẫu; luật gửi đi qua được `audienceRulesSchema`); property test: mọi luật
    builder sinh ra đều hợp lệ với schema, và mọi luật hợp lệ nạp vào builder rồi xuất ra y nguyên;
    `audience-tester.test.tsx` (thứ tự ưu tiên; không consent thì `utm`/`attr` không khớp kể cả
    `neq`; audience tắt; tính bản nháp chưa lưu); `personalisation-states.test.tsx` (sáu trạng thái,
    cảnh báo hơn 10 audience, exposure lỗi không làm hỏng bảng); xoá nêu số variant; chưa-lưu và
    xung đột; RTL.
  - Done: một admin tạo audience "khách ở VN", thấy bộ thử chọn đúng nó với country `VN` và không
    chọn với `US`; tắt / bật trên danh sách; xoá.

- [ ] **S3. S-VAR — variant và "View as"** (R5; `design.md` §4.3)
  - 3.1 **CMS · API-V1 (phần Variant)**: dùng hàm kiểm của 1.3 cho `POST` / `PATCH` variant.
  - 3.2 **Studio · page**: bộ chọn "Đang sửa" trong `pages/page-composer.tsx`; lưu / xuất bản /
    gỡ / xoá variant; cảnh báo lệch layout (R5.5).
  - 3.3 **Studio · item**: tab `variants` trong `content/item-detail.tsx`, nạp lazy;
    `personalisation/variants-panel.tsx`.
  - 3.4 **Studio · "View as"**: `personalisation/view-as.tsx` ở cả hai trình sửa; phép ghép dùng
    chung, có test đối chiếu với `applyItemOverrides` / `applyPageVariant` của server trên cùng dữ liệu mẫu.
  - 3.5 Exposure theo Subject (page truy vấn theo slug).
  - Tests CMS: 🔒 variant với trường mã hoá / trường lạ / giá trị sai bị từ chối; variant hợp lệ
    cũ vẫn đọc và delivery vẫn áp (không hồi tố).
  - Tests Studio: `variants-panel.test.tsx` (tạo, lưu nháp, xuất bản có xác nhận, gỡ, xoá; ba
    trường hợp rỗng của "Add variant"; 64 KiB bị chặn trước khi gửi); `view-as.test.tsx` (mặc
    định, variant nháp, variant đã xuất bản, audience không có variant); composer: đổi "Đang sửa"
    khi bẩn hỏi lại, cảnh báo lệch layout, người không phải admin không thấy gì và không có lời
    gọi `/personalisation/*` nào; Feature_Off; xung đột.
  - Done: một admin đặt tiêu đề trang khác cho audience của S2, xem "View as" thấy đúng, xuất bản;
    `GET /api/v1/deliver/…` với header khớp audience trả variant (kiểm bằng test tích hợp CMS).

- [ ] **S4. Agent skill và Feature Catalog** (R9, R10; `design.md` §6, §7)
  - 4.1 `packages/contracts/src/agent-tools/personalisation.ts`, `experiments.ts` + hai dòng spread
    trong `schemas.ts` và export trong `index.ts`.
  - 4.2 `modules/personalisation/agent-tools.ts`, `modules/experiments/agent-tools.ts`; một dòng
    `Object.assign` trong `services/ai-harness.ts` (báo E04 trước khi đẩy).
  - 4.3 Khối metadata ở cuối `packages/ai-skills/src/skills.ts`.
  - 4.4 Descriptor còn lại: `modules/commerce/feature.descriptor.ts`,
    `modules/figma/feature.descriptor.ts`, `modules/pageviews/feature.descriptor.ts` + ba dòng registry.
  - Tests: mỗi skill gọi đúng service (cùng lỗi với REST trên cùng input); 🔒 người gọi không phải
    admin bị từ chối (đột biến: bỏ phép kiểm admin); 🔒 các skill `dangerous` park approval, không
    thực thi thẳng; `saveVariantDraft` không bao giờ xuất bản; `updateExperiment` từ chối ngoài
    `draft`; `expectedUpdatedAt` cũ → không ghi; văn bản của site được bọc; không output nào chứa
    Secret (dựng site đã kết nối commerce bằng Stub, quét mọi output skill tìm chuỗi đánh dấu);
    test đồng bộ registry; `registry-complete.test.ts` của Catalog; từng finding của ba descriptor;
    `upsertSetting` từ chối `personalisation` / `experiments` / `pageviews`.
  - Done: qua MCP, một agent `listAudiences` → `createAudience` → `saveVariantDraft` →
    `publishVariant` (dừng ở approval) → người duyệt → `listVariants` thấy `published`; và
    `createExperiment` → `startExperiment` (approval) → `stopExperiment`. `listFeatures` trả đủ năm
    tính năng với finding đúng trên site trống.

- [ ] **S5. S-PV — thẻ pageviews** (R6; `design.md` §4.4)
  - 5.1 **CMS · API-P1**: `GET /pageviews/summary` (gộp SQL, giới hạn khoảng và `top`).
  - 5.2 **CMS · API-P2**: phép kiểm quyền trên `pageviewsRouter`. Ghi CHANGELOG (đổi hành vi).
  - 5.3 **Studio**: `insights/pageviews-card.tsx`, `locales/{en,vi}/pageviews.json`; đặt vào
    `insights/list-page.tsx`; mục `pageviews` trong `BUILT_IN_WIDGETS`.
  - Tests CMS: tổng và chuỗi đúng trên dữ liệu dựng sẵn; khoảng > 366 ngày và `top` > 20 bị từ
    chối; hai site độc lập; 🔒 principal không phải admin nhận `403` ở cả `/stats` và `/summary`
    (đột biến: bỏ phép kiểm); beacon công khai `POST /:site_id/hit` **không** đổi.
  - Tests Studio: sáu trạng thái; đổi khoảng; bảng thay thế có cùng số với biểu đồ; widget trên
    Home với người không phải admin không gọi API.
  - Done: thẻ hiện số đúng trên Insights và trên Home; site chưa gắn beacon thấy hướng dẫn.

══════════════════════════ CUT LINE ══════════════════════════

- [ ] **S6. S-COM — kết nối commerce** (R7, R14; `design.md` §4.5, §5)
  - 6.1 **CMS · API-C1, API-C2, API-A1**: `sync` trong `GET`; `POST /:provider/verify`; prefix audit.
  - 6.2 **Studio**: `settings/commerce-page.tsx`, `commerce-api.ts`, `commerce-i18n.ts`,
    `locales/{en,vi}/commerce.json`.
  - Tests CMS (Stub `commerceDeps.fetch`): `sync` đúng sau một full sync; `verify` với credential
    bị từ chối / provider không tới được / thành công; 🔒 không response nào của router chứa giá
    trị Secret (quét chuỗi đánh dấu qua mọi route, kể cả lỗi); Stub ném lỗi có URL → thông báo trả
    về không chứa credential.
  - Tests Studio: 🔒 Secret (`design.md` §5.4: storage, URL, query cache, mutation cache, `console.*`);
    trường Secret không bao giờ được điền sẵn, kể cả sau "Replace credentials"; từng mã lỗi R7.5;
    sync không tự thử lại và hiện "không biết kết quả" khi request đứt; `truncated`; ngắt có xác
    nhận đúng nội dung R7.8; sáu trạng thái; kho bí mật 503.
  - Done: với Stub, một admin kết nối, thấy trạng thái, sync, thử kết nối, thay credential, ngắt.
    Báo cáo ghi rõ: **chưa kiểm với Medusa / Shopify thật**.

- [ ] **S7. S-FIG — hộp thoại Figma import** (R8, R14; `design.md` §4.6, §5)
  - 7.1 **CMS · API-A1**: prefix audit cho `/api/v1/integrations/figma`.
  - 7.2 **Studio**: `data-model/figma-import-dialog.tsx`, `figma-api.ts`, `figma-i18n.ts`,
    `locales/{en,vi}/figma.json`; nút trong `data-model/list.tsx` (chỉ admin, nạp lazy).
  - Tests CMS (Stub `figmaDeps.fetch`): audit không chứa token.
  - Tests Studio: ba bước; có token thì bỏ bước 1; từng mã lỗi R8.5 (`COLLECTION_EXISTS` đưa focus
    về ô tên và giữ bản xem trước; `FIGMA_TOKEN_REJECTED` về bước 1); bộ chọn `blocks` rỗng (§8);
    🔒 Secret như S6; tên layer chứa `<img onerror>` render thành chữ; bẫy focus, `Escape`, đóng khi
    có bản xem trước hỏi lại.
  - Done: với Stub, một admin đặt token, xem trước, nhập, thấy collection mới. Báo cáo ghi rõ:
    **chưa kiểm với Figma thật**.

- [ ] **S8. Preview theo audience trên frontend thật** (R13; API-D1)
  - 8.1 **CMS**: delivery nhận `audience=<key>` khi `preview=true`; `{audience}` trong placeholder
    của `preview.pageUrl` (`packages/contracts/src/schemas/preview.ts`).
  - 8.2 **Studio**: `PagePreview` điền audience đang "View as".
  - Tests: 🔒 không `preview=true` thì `audience` bị bỏ qua; variant `draft` không bao giờ được
    trả; key không tồn tại không lộ danh sách audience; response không vào cache dùng chung.
  - Done: khung preview của composer hiện frontend với variant đã xuất bản của audience đang chọn,
    trên một frontend mẫu có chuyển tiếp tham số.

──────────────────────────────────────────────────────────────

- [ ] **S9. Docs, DoD, bàn giao review** (R10.4, R15) — luôn làm, cho đúng những gì đã giao
  - 9.1 Docs `docs/en` + `docs/vi` cùng commit: personalisation, experiments, pageviews (và
    commerce, Figma nếu S6 / S7 đã giao), mỗi trang có mục **"Agent runbook"** đủ bảy dòng;
    `api/hono-api-spec.md`, `openapi.yaml`, `ai-skills.md`. Chạy quy trình i18n của CLAUDE.md
    (`parity` → `verify` → `stamp-pair --verified` → `detect`); file nào `unverifiable` thì ghi rõ.
  - 9.2 `CHANGELOG.md` mục Upgrade (R15.4).
  - 9.3 Setup Impact Registry, dải 630–639: một dòng cho mỗi tính năng đã chạm, kể cả `n/a`
    (công tắc `enabled` mặc định bật nên wizard không cần bước mới — ghi đúng như vậy).
  - 9.4 Backlog: cập nhật B236, B238 (và B239, B237 nếu đã giao); thêm B380 (quyền cho editor),
    B381 (trần số audience ở server), B382 (server cho đổi `goal` khi `running`), B383 (skill
    `syncCommerce`), và mọi phát hiện ngoài phạm vi trong lúc làm.
  - 9.5 DoD §2d: rà `apps/studio/NATIVE_HOST_CONTRACT.md` và ghi kết quả (R12.4, R12.5).
  - 9.6 Báo cáo bàn giao cho Phase 3: slice nào đã giao, slice nào bỏ và vì sao; lệnh đã chạy và
    kết quả; kết quả từng đột biến; ảnh chụp sáng / tối / 360 px / RTL của từng Surface; danh sách
    giả định của `design.md` §12 với kết quả kiểm từng cái.
  - Done: `pnpm typecheck`, `pnpm test`, `pnpm studio:budget`, `pnpm docs:i18n:detect` xanh; không
    dòng nào trong báo cáo ghi "đã kiểm" cho thứ chưa chạy.
