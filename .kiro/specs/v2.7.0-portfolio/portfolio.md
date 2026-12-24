# Portfolio v2.7.0 — 20 epic tiếp theo, chọn 5

> Ngày khảo sát: 2026-12-24 · cây nguồn: `main` tại `0185dc0b` (v2.6.0, migration cuối `0093`,
> release freeze `active: false`).
> Phạm vi tài liệu: chỉ là danh mục epic. Không có code sản phẩm, không mở issue/PR.

## 0. Cách đọc và độ tin cậy

- **Đã kiểm trong code** nghĩa là tôi (hoặc một lượt đọc code phụ do tôi giao) đã mở file và
  trích `file:line`. Không lượt nào **chạy** test hay app; mọi kết luận là từ đọc code.
- **[Giả định]** đánh dấu điều chưa kiểm trong code hoặc chỉ suy ra.
- Các dòng chứng cứ then chốt cho năm epic đề xuất tôi đã tự mở lại lần hai (mục 5).
- Số liệu "48/141 bảng thiếu RLS" lấy từ một phép so khớp văn bản, chưa đối chiếu tay từng bảng.
- Thị trường: ba lượt tìm web, kết quả mỏng và phần lớn là bài của chính vendor. Tôi chỉ dùng
  chúng ở hai chỗ có ghi nguồn; mọi quyết định còn lại dựa vào code, issue và backlog.
- Điều chỉnh so với brief: nhiều issue brief ghi "đã đóng" vẫn đang **open trên GitHub**
  (#362, #672, #853, #869, #1027, #1110, #1183, #1202), nhưng code của chúng có trên `main`
  (đã kiểm từng cái có file chính). Tôi coi là đã xong và không đề xuất lại. `#1256` là epic
  **UI bảng danh sách của Studio** (sort, chọn cột, saved view), không phải tính năng dữ liệu.

### 0.1 Ứng viên bị loại vì đã (gần) xong — đừng lập epic

| Ứng viên | Vì sao loại | Chứng cứ |
|---|---|---|
| #669 Rich text | Gần như xong: kiểu `richtext`, model JSON có version, editor TipTap, block tuỳ biến, Markdown hai chiều, bảng ngữ nghĩa, sanitise khi ghi và khi render | `packages/contracts/src/field/index.ts:30`, `packages/contracts/src/richtext/model.ts:75-97`, `apps/studio/src/components/richtext/rich-text-editor.tsx:54,587-598`, `apps/cms/src/services/validation.ts:161-163`. Còn sót: interface `wysiwyg` cũ (`apps/studio/src/modules/content/interfaces/wysiwyg.tsx:13`) chưa thấy sanitise phía server, và agent vẫn gợi ý `wysiwyg` (`apps/cms/src/services/ai-harness.ts:629`) — đủ nhỏ để là hai issue lẻ |
| B106 Preview trong Studio | Đã có nút Preview, split pane, URL theo collection | `apps/studio/src/modules/content/item-detail.tsx:206-213,707-718`; dòng backlog đã cũ |
| #1113 entitlement theo số đếm, #1117 usage seam | Đã kiểm ở sites/seats/hostnames/storage/agent runs | `apps/cms/src/services/organization-operations.ts:90,95,155`, `apps/cms/src/routes/domains.ts:123`, `apps/cms/src/routes/agent.ts:160`. Sót: `routes/media.ts:522` ghi usage nhưng chưa thấy quota gate |
| #734 image cứng hoá, Helm chart | Đã có | `docker/Dockerfile:60,79`, `.github/workflows/release.yml:426-523`, `deploy/helm/lumibase` |
| #1035 một provider seam | Phần lớn xong; chỉ DeepL còn dựng trực tiếp | `apps/cms/src/services/ai-provider-resolution.ts`, `apps/cms/src/services/machine-translation.ts:220-232` |
| #794 email identity | Có vẻ xong (`exact`/`root`, đa provider) | `apps/cms/src/modules/email-identity/service.ts` — **[Giả định]** chưa đối chiếu với nội dung issue |
| B9, B26, B10, B73, B184 | Đã sửa, dòng backlog cũ | `apps/studio/src/router.tsx:777,994,1104`; `apps/cms/src/cloudflare-queue.ts:22`; `apps/cms/src/services/agent-run-service.ts:1069,1155`; `apps/cms/src/services/llm-provider.ts:371-449` |

Đề nghị kèm theo (ngoài phạm vi tài liệu này): cập nhật trạng thái các dòng backlog trên và
đóng các issue đã xong, vì chúng làm nhiễu việc chọn epic lần sau.

### 0.2 Đã cân nhắc nhưng không vào danh sách 20

- **Live-model prompt-injection eval (B173)**: cần API key của model provider → không làm được
  trong container không credential.
- **#359 reference app + benchmark công khai**, **#741/#1343 deploy button**, **#798 plugin
  ChatGPT**, **#892 ma trận client MCP thật**: đều cần tài khoản/hạ tầng của owner.
- **#765–#767 GitOps mở rộng** (content repo riêng, open authoring, Forgejo): có giá trị nhưng
  chứng cứ nhu cầu chỉ là parity với Decap/Tina; xếp sau.
- **Hợp đồng nền tảng (#1109 version seam, B122 test OpenAPI)**: thật nhưng nhỏ (S–M), nên đi
  kèm như task lẻ thay vì epic.

---

## 1. Hai mươi epic

Quy ước cỡ: S ≤ 2 ngày · M ≤ 2 tuần · L hơn thế (một implementer).

### E01 · `feature-lifecycle` — Agent tự vận hành vòng đời tính năng

- **Kết quả:** một agent hỏi được "instance này có tính năng gì, cần gì, đang khoẻ không", rồi
  preflight → đề xuất bật/đổi → (người duyệt) → kiểm lại → rollback, tất cả qua skill có kiểu,
  dưới approval gate hiện có.
- **Vấn đề người dùng:** hiện bật một tính năng là việc tay của admin qua nhiều màn hình và
  key settings rời rạc; agent chỉ có `upsertSetting` thô, vừa nguy hiểm vừa mù.
- **Chứng cứ khoảng trống (đã kiểm):**
  - Không skill/MCP tool nào đọc hay ghi release flag, `/system/features`, upgrade hay setup
    (grep `ai-harness.ts`, `packages/ai-skills/src/skills.ts`, `packages/mcp-server/src`: 0 kết quả).
  - Không có manifest/registry module: mọi router gắn tay trong `apps/cms/src/index.ts:251-747`;
    khoảng 26 hằng settings key rải rác; registry flag chỉ có 8 khoá
    (`apps/cms/src/modules/release-flags/registry.ts:72-159`).
  - Kiểu `ReleaseFlagDefinition` không có trường phụ thuộc/preflight/health (`registry.ts:34-53`).
  - Không có lịch sử thay đổi flag: audit chỉ lưu giá trị mới; manifest là một dòng singleton
    (`packages/database/src/schema/security.ts:102-112`) → không rollback được.
  - `upsertSetting` ghi được `release.flags` và `contentOs`: guard chỉ dành riêng `environment*`
    (`apps/cms/src/services/settings-write-guard.ts:39`), và ghi **thay cả object**
    (`apps/cms/src/services/config-service.ts:62-69`) nên `{mcp:true}` xoá các field anh em;
    bỏ qua kiểm `UNKNOWN_FLAG`, audit `release_flags.site_updated` và invalidation cache flag.
  - Personalisation, experiments, commerce, Figma không có công tắc nào: chúng "bật" ngầm khi có
    dữ liệu (`apps/cms/src/modules/personalisation/delivery.ts:48`).
  - Thị trường: các vendor feature flag đã có MCP server cho agent (LaunchDarkly hosted, Unleash
    experimental, Flagsmith tạo change request), nhưng tìm kiếm không cho thấy ai gắn approval
    và rollback vào đường agent — đây là chỗ LumiBase khác biệt
    ([LaunchDarkly MCP](https://launchdarkly.com/docs/home/getting-started/mcp),
    [Unleash MCP](https://docs.getunleash.io/reference/mcp),
    [Flagsmith MCP](https://www.flagsmith.com/blog/flagsmith-mcp-server)).
- **Dựa trên cái đã có:** resolver hai lớp của release flags (`resolver.ts:60-88`), `PUT /site`
  đã có kiểm tra toggle, `parkForApproval`/`executeApproved`, mẫu ghép skill theo module
  (`Object.assign(skills, backendTemplateSkills(...))`, `ai-harness.ts:2778-2784`), preflight 7
  bước của module upgrade (`apps/cms/src/modules/upgrade/service.ts:171-221`).
- **Slice:**
  1. `FeatureDescriptor` + Feature Catalog: mỗi tính năng khai `key`, mô tả, flag (nếu có),
     settings key + Zod schema, phụ thuộc, `checks[]`, cách tắt. Khởi đầu 8 flag + 6–8 module
     tuỳ chọn. `GET /api/v1/system/feature-catalog` (admin).
  2. Preflight/verify engine: chạy `checks[]` (phụ thuộc đã bật, cấu hình đủ, queue/search/email
     có mặt) → trả findings có mã ổn định.
  3. Bảng lịch sử `lumibase_feature_changes` (trước/sau, actor, approval id, lý do) + ghi từ cả
     route `PUT /site` hiện có.
  4. Skill đọc: `listFeatures`, `getFeature`, `preflightFeature`, `verifyFeature`,
     `listFeatureChanges`.
  5. Skill ghi: `proposeFeatureChange` (bật/tắt/đổi cấu hình, merge theo field, validate theo
     schema) và `rollbackFeatureChange` (áp lại giá trị "trước" của một change) — luôn park,
     chỉ **người** duyệt (xem E02 slice 1).
  6. Đóng đường vòng: `upsertSetting`/`deleteSetting` từ chối `release.flags`, `contentOs`,
     `aiDecisions` và trỏ sang skill có kiểu.
  7. Upgrade chỉ đọc cho agent: `getUpgradeStatus`/`preflightUpgrade` dạng skill; **yêu cầu**
     upgrade vẫn là bootstrap admin (người).
  8. Studio: trang Features (danh mục, trạng thái check, lịch sử, nút rollback) + docs song ngữ.
- **Phụ thuộc:** E02 slice 1 (`humanOnly` trên `SkillDefinition`). Không phụ thuộc credential.
- **Migration:** 1 (bảng `lumibase_feature_changes`, `site_id`, id `uuidv7` vì là bảng audit).
- **Rủi ro:** mở cho agent một bề mặt tự nới quyền (bật `agentReview`/`vetoWindow` làm lỏng
  chính cái gate) → phải human-only và có test; catalog thành nguồn sự thật thứ hai nếu không
  có test đồng bộ với registry flag.
- **Ngoài phạm vi:** agent tự thực thi upgrade instance; phát hành flag `dark` (cần manifest ký
  của LumiBase, #897); cấp tổ chức (org defaults) — để v2.8; chuyển mọi module sang catalog.

### E02 · `approval-integrity` — Cổng duyệt đáng tin trước khi giao thêm việc cho agent

- **Kết quả:** "cần duyệt" luôn có hạn, và với thao tác tự nới quyền thì luôn nghĩa là "cần
  một người".
- **Vấn đề:** approval treo vô hạn; reviewer agent duyệt được cả thay đổi cấu hình hệ thống.
- **Chứng cứ (đã kiểm):**
  - B171 còn nguyên: expiry được kiểm (`ai-harness.ts:4350,4649`) nhưng chỉ câu hỏi `askUser`
    mới đặt `expiresAt` (`apps/cms/src/services/agent-question-service.ts:312`).
  - Reviewer agent chỉ bị chặn ở veto, question và `human_required`
    (`apps/cms/src/services/reviewer-service.ts:143-156`); `HUMAN_REQUIRED_APPROVAL_POLICY` chỉ
    gán cho external-action tool (`ai-harness.ts:5401`). Vậy với `agentReview` bật, một agent
    duyệt được `upsertSetting`, `createApiKey`, `createRole`… dù chúng nằm trong
    `NEVER_AUTONOMOUS_SKILLS` (`ai-harness.ts:423-438`).
  - B183: `publishGate` dựng `ConstitutionService` không có `llm`
    (`apps/cms/src/services/agent-artifact-service.ts:137`) → evaluator `llm_judge` blocking
    luôn chặn.
  - B186: tên provider lạ rơi về `EchoProvider` không cảnh báo (`llm-provider.ts:1134-1212`).
  - B207: người yêu cầu không phải admin không trả lời được câu hỏi của agent
    (`apps/cms/src/routes/agent.ts:941-947`). B197: approval site-plane dùng nanoid thay vì uuidv7.
  - Audit flag không lưu giá trị cũ (xem E01).
- **Dựa trên:** `approval-claim-sweeper.ts`, `executeApproved` (đã giao requester ∩ decider).
- **Slice:**
  1. **Contract PR (làm trước, nhỏ):** thêm `humanOnly?: boolean` vào `SkillDefinition`;
     `parkForApproval` gán `human_required`; mọi skill trong `NEVER_AUTONOMOUS_SKILLS` và
     `IRREVERSIBLE_SKILLS` mặc định human-only.
  2. TTL mặc định cho approval trên đường governed + sweeper chuyển `expired` + cấu hình theo site.
  3. Thông báo trước khi hết hạn; Mission Control hiện hạn và trạng thái `expired`.
  4. `publishGate` nhận `llm` qua provider seam (B183).
  5. Provider lạ → lỗi cấu hình rõ ràng thay vì Echo im lặng (B186).
  6. Route trả lời câu hỏi cho requester không phải admin (B207); uuidv7 cho approval mới (B197).
- **Phụ thuộc:** không.
- **Migration:** 0–1 (backfill `expires_at` cho approval pending cũ — **quyết định owner**: hết
  hạn hồi tố hay chỉ áp cho approval mới).
- **Rủi ro:** đổi hành vi mặc định của site đang bật `agentReview` (ghi CHANGELOG + upgrade
  note); B183 và B186 trong backlog có nhãn "owner decision".
- **Ngoài phạm vi:** B80 (phép giao hai `MagicContext`), B71, B179 (PII gửi tới provider).

### E03 · `agent-run-contract` — Hợp đồng run cho orchestrator bên ngoài (#1116)

- **Kết quả:** một orchestrator bên ngoài nộp goal, đọc đúng run của mình, lấy kết quả có cấu
  trúc và usage đã đo, bằng credential hẹp thay vì token admin.
- **Chứng cứ (đã kiểm):** chỉ có `GET /runs` (50 dòng mới nhất, không lọc), `cancel`, `retry`
  (`apps/cms/src/routes/agent.ts:643,655,689`; `agent-run-service.ts:1293`); không có
  `GET /runs/:id`, không route trả output (nằm ở `agent_tool_calls.output`); API key không có
  phạm vi run/goal (`packages/database/src/schema/access.ts:185-223`); `/api/v1/agent` nằm
  trong control-plane guard (`control-plane-access-guard.ts:13`). Issue #1116 nêu đúng bốn
  điểm này từ một tích hợp thật ("Orchestra").
- **Dựa trên:** usage seam (`agent.runs`, tokens), MCP SSE progress (`mcp-stream.ts:197`),
  receipts service.
- **Slice:** (1) `GET /runs/:id` + lọc `goalId`/status + phân trang cursor; (2) payload kết
  quả: output các tool call + artifact + usage từ meter; (3) `GET /runs/:id/events` (poll có
  cursor; SSE nếu còn chỗ); (4) credential phạm vi agent: API key gắn `agentName`, chỉ
  submit/đọc/cancel goal và run của chính nó; (5) lọc goal theo dispatch key + idempotency;
  (6) lối xử lý run `stale_unverified` (B82): settle tool call còn `running`, nút trong Studio;
  (7) MCP tool + docs song ngữ.
- **Phụ thuộc:** không. **Migration:** 1 (cột phạm vi agent trên API key, index run theo goal).
- **Rủi ro:** thêm lớp principal mới trên control plane → phải qua DoD §2c và tripwire
  `security-guards.wiring.test.ts`.
- **Ngoài phạm vi:** mục 4 của #1116 (collection dùng làm state của orchestrator) — là câu hỏi
  hướng dẫn, không phải code.

### E04 · `governed-mcp-parity` — Mọi mutation của MCP stdio đi qua harness (B70)

- **Kết quả:** không còn tool ghi nào vòng qua autonomy/HITL/kill switch.
- **Chứng cứ (đã kiểm):** 53 mutation tool còn bypass (49 chưa có skill, 4 contract hẹp hơn),
  39 đã governed (`packages/mcp-server/src/governed.ts:57-192`); chế độ `auto` rơi về REST không
  governed khi `contentOs.mcp` tắt (`governed.ts:253-272,396-417`); #892 còn mục "verify parity
  between HTTP and stdio". Strapi/Directus/Payload/Sanity đều có MCP GA (bảng A1 trong
  `.kiro/research/competitor-features-2026-07.md`), nên khác biệt còn lại của LumiBase chính
  là phần governed.
- **Slice:** theo cụm 8–10 tool: media/files, translations/TM, pages/releases, presets, users
  nâng cao, webhooks/CDC; rồi bỏ fallback im lặng của `auto`; test đồng bộ registry.
- **Phụ thuộc:** nên sau E02. **Migration:** không.
- **Rủi ro:** L thật sự (49 skill mới + contract) — **quá cỡ một implementer** trong một release;
  đụng `ai-harness.ts` và `skills.ts` nhiều nhất trong cả danh mục.
- **Ngoài phạm vi:** các bề mặt cố ý không có trên MCP (realtime, upload nhị phân, GDPR admin).

### E05 · `studio-surfaces` — Màn hình Studio cho các API đã ship không có UI

- **Kết quả:** editor dùng được personalisation, experiments, commerce, Figma import và số
  pageview mà không cần gọi API.
- **Chứng cứ (đã kiểm):** personalisation có CRUD + delivery (`modules/personalisation/routes.ts:70-233`)
  nhưng Studio không có màn nào; experiments chỉ có list/report/start/stop, empty state bảo
  người dùng gọi `POST /api/v1/experiments` "or ask the agent" trong khi không có skill tạo
  (`apps/studio/src/modules/insights/experiments-page.tsx:163`); commerce và Figma không có UI;
  pageviews chỉ có `GET /stats` (`modules/pageviews/routes.ts:76`). Backlog B236–B239.
- **Slice:** (1) audience list + rule builder; (2) tab Variants trên page/item + preview theo
  audience; (3) tạo/sửa experiment; (4) form kết nối commerce + sync + trạng thái; (5) hộp thoại
  Figma import; (6) thẻ pageviews; (7) skill agent còn thiếu (`createExperiment`, audience).
- **Phụ thuộc:** không. **Migration:** không.
- **Rủi ro:** thấp về kỹ thuật; rủi ro là dàn mỏng sáu màn hình. Quy tắc "không dropdown rỗng"
  áp cho mọi select. Commerce/Figma chỉ test được với stub (không credential).
- **Ngoài phạm vi:** đồng bộ commerce nền định kỳ; đọc Figma variables.

### E06 · `flows-reliability` — Flow chạy đúng như nó vẽ

- **Kết quả:** node `mail` gửi thật, nhánh NO chạy khi điều kiện sai, toạ độ node được lưu,
  run không chạy lại sau khi đã kết thúc.
- **Chứng cứ (đã kiểm):** `mail` là stub trả `{queued:true}` (`apps/cms/src/services/flow-service.ts:329-332`,
  B243); `flowSchema` không có `position` nên Zod cắt mất (`flow-management.ts:17-25`, B116);
  handle NO của Condition thành cạnh `onError` (`apps/studio/src/modules/automation/flow-editor.tsx:204-209`,
  B117) dù engine đã trả `branch` (`flow-service.ts:220,608-623`); `markRunRunning` không điều
  kiện (B166); không có skill `updateFlow`.
- **Dựa trên:** email service + `MemberMailer`, `branches` của J10, queue `flow:run`.
- **Slice:** (1) `mail` thật qua email service, có rate limit và audit; (2) `position` trong
  schema + round-trip test; (3) Condition dùng `branches.true/false` + migrate flow cũ khi đọc;
  (4) `markRunRunning` có điều kiện trạng thái; (5) skill `updateFlow` (park như `createFlow`);
  (6) kiểm tra flow trước khi lưu (node mồ côi, nhánh thiếu) hiện trong editor.
- **Phụ thuộc:** không. **Migration:** không (dữ liệu flow là JSON) — **[Giả định]** chưa kiểm
  có cột nào cần đổi.
- **Rủi ro:** `mail` biến flow thành đường gửi thư → cần giới hạn người nhận/tần suất; đổi ngữ
  nghĩa nhánh NO làm flow cũ chạy khác đi (cần ghi upgrade note).
- **Ngoài phạm vi:** #720 chuỗi email dạng template (members đã có sequences); B115 đã sửa.

### E07 · `forms-landing` — Đưa Forms (#870) lên `main`

- **Kết quả:** form định nghĩa, nhận submission công khai, inbox, export, nhúng SDK — có mặt
  trong v2.7.0, ship dark sau release flag.
- **Chứng cứ:** `epic/870-forms` đã có 11 commit, 126 file, +7194 dòng, đi sau `main` 360 commit;
  migration của nhánh là `0085_forms.sql`, trùng số với `main` (đã tới `0093`); ADR-870 yêu cầu
  security review trước khi merge (`adr-870-forms.md:85`); nhánh **chưa** có release flag hay
  agent skill (grep `registry.ts` và `modules/forms` trên nhánh: 0 kết quả). Sprint plan của
  owner xếp Forms đúng vào v2.7.0 (`.kiro/steering/sprint-plan-2026-11.md:207-217`). G2 xếp
  form builder là tiêu chí người mua headless CMS quan tâm
  ([G2](https://www.g2.com/categories/headless-cms/f/form-builder)) — tín hiệu yếu, dựa trên review.
- **Slice:** (1) merge `main` vào nhánh, đánh lại số migration `0094+`; (2) security review vòng
  hai trên code sau merge (tenant-state guard, rate limit, mã hoá câu trả lời) + sửa; (3) flag
  `forms` (`dark`, `siteToggle`) + `requireReleaseFlag`; (4) descriptor cho Feature Catalog (E01)
  và skill `listForms`/`createForm`/`listFormSubmissions`; (5) Setup Impact, RLS list, DoD §2b/§2c;
  (6) docs song ngữ + PR release epic.
- **Phụ thuộc:** quyết định của owner về ai ký security review. Commit `cbe0c678` cho thấy đã
  có một vòng review — **[Giả định]** chưa rõ owner coi vòng đó là đủ chưa.
- **Migration:** 1 (đánh lại số).
- **Rủi ro:** endpoint ghi không xác thực; xung đột merge ở `index.ts`/`router.tsx`; PII.
- **Ngoài phạm vi:** form nhiều trang, điều kiện, thanh toán (ADR đã loại).

### E08 · `multi-region-landing` — Đưa read replica (#872) lên `main`

- **Kết quả:** đọc item từ replica với độ trễ có giới hạn, ghi và việc nền ở primary.
- **Chứng cứ:** `epic/872-multi-region` 11 commit, 75 file, +3404, sau `main` 568 commit; đụng
  `middleware/`, `packages/runtime` adapters — đúng vùng #1110 (DB resolver) vừa đổi trên `main`.
- **Slice:** merge + hoà giải với `platform/database.ts`; chạy lại bộ test primary-pinning;
  compose có replica; benchmark; flag; docs.
- **Phụ thuộc:** không credential, nhưng lợi ích chỉ đo được với replica ở xa (cần hạ tầng thật).
- **Migration:** **[Giả định]** không. **Rủi ro:** cao — read-your-writes và RLS trên replica
  là lỗi khó thấy; xung đột với resolver seam. **Ngoài phạm vi:** multi-writer, failover tự động.

### E09 · `data-sync-ux-landing` — Hoàn tất Data sync (#1254 / PR #1255)

- **Kết quả:** CDC nằm trong Settings → Integrations với luồng setup mới.
- **Chứng cứ:** PR #1255 mở, `mergeable: false`, 36 file, +2752/−1035, cập nhật lần cuối 2026-12-17.
- **Slice:** rebase; sửa xung đột; QA hai cây route (admin path); docs; merge.
- **Phụ thuộc:** không. **Migration:** không ([Giả định]). **Rủi ro:** thấp–vừa.
- **Ghi chú:** đây là việc **kết thúc một PR**, không đủ cỡ epic mới — nên làm song song như
  việc dọn, không chiếm một trong năm suất.

### E10 · `site-doctor` — Chẩn đoán cấu hình theo site và cảnh báo SLO intent

- **Kết quả:** một endpoint/trang nói thẳng "site này đang chạy Echo thay vì LLM, chưa có
  email, search chưa cấu hình, intent X vi phạm SLO".
- **Chứng cứ (đã kiểm):** `modules/ops` chỉ có chẩn đoán cấp instance, cần ops token; không có
  findings theo site; SLO intent tính ở client, mỗi intent một request
  (`apps/studio/src/modules/intents/slo-table.tsx`); cảnh báo receipts chỉ được đánh giá khi
  mở báo cáo (`agent-receipts-service.ts:9`); `docker/prometheus/alerts.yml` có ba alert cache.
- **Slice:** engine findings; check LLM/queue/search/email/storage; SLO intent phía server;
  push alert (notification + webhook); Studio; skill `diagnoseSite`.
- **Phụ thuộc:** trùng với engine check của E01 → nếu E01 vào v2.7.0 thì E10 là bước kế tiếp
  dùng lại engine đó, không làm song song.
- **Migration:** 0–1. **Rủi ro:** thấp. **Ngoài phạm vi:** APM, tracing.

### E11 · `rolling-upgrade-safety` — Nâng cấp không vỡ khi image và schema lệch một bản

- **Kết quả:** CI chặn migration không additive và chứng minh image N chạy trên schema N−1.
- **Chứng cứ (đã kiểm):** `drizzle/meta` chỉ có `0000_snapshot.json` trong khi journal tới 0093
  (B245) → mọi migration viết tay; không có job chạy image cũ/schema mới (B224, #889);
  `migration-journal.test.ts` chỉ kiểm số thứ tự; `scripts/helm-kind-smoke.sh` nâng schema
  nhưng cùng một image.
- **Slice:** (1) lint additive-only cho `drizzle/*.sql` có allowlist; (2) dựng lại snapshot ở
  0093 để `db:generate` diff được; (3) job CI: app của tag trước chạy smoke trên schema mới;
  (4) job ngược (app mới, schema cũ) cho đường rollback; (5) check `pnpm` cục bộ + mục DoD.
- **Phụ thuộc:** không. **Migration:** không (chỉ meta). **Rủi ro:** thấp; job CI có thể chậm.
- **Ngoài phạm vi:** agent tự thực thi upgrade; rollback schema tự động.

### E12 · `rls-backstop-coverage` — RLS phủ hết bảng có `site_id` (B127)

- **Chứng cứ:** 48/141 bảng có `site_id` chưa có policy trong `packages/database/migrations/rls-policies.sql`,
  gồm cả bảng agent (goals, runs, approvals), `pages`, `releases`, `api_key_roles`; test hiện
  tại lấy danh sách từ chính file SQL nên không phát hiện bảng thiếu (con số từ so khớp văn bản).
- **Slice:** test liệt kê từ schema Drizzle + allowlist có lý do; policy theo cụm (agent,
  content, access, analytics); kiểm đường đọc xuyên site và trước-tenant.
- **Migration:** không số (file policy riêng). **Rủi ro:** cao hơn vẻ ngoài — policy sai làm
  hỏng worker/cron chạy bằng kết nối system. **Ngoài phạm vi:** B252/B253.

### E13 · `content-integrity-v2` — Phần còn lại của #985

- **Chứng cứ (đã kiểm):** module hiện quét link file thực thi và canonical/OG lệch site
  (`modules/content-integrity/scan.ts:83-126`), chạy **sau** khi ghi và fail-open
  (`item-service.ts:4109`); page chỉ cảnh báo (`page-service.ts:419-422`); chưa phát hiện nội
  dung ẩn, script/iframe chèn, cloaking; không quét hồi tố; không cảnh báo tức thời; không skill.
- **Slice:** chế độ chặn trước publish; detector nội dung ẩn và script/iframe; quét định kỳ
  nội dung cũ; cảnh báo qua notification/webhook; skill `scanContentIntegrity`; page enforcement.
- **Migration:** 0–1. **Rủi ro:** false positive chặn publish hợp lệ. **Ngoài phạm vi:** uy tín
  domain từ nguồn ngoài (cần dịch vụ bên thứ ba).

### E14 · `template-upgrades` — Nâng cấp backend template đã cài bằng three-way diff (#910)

- **Chứng cứ (đã kiểm):** có catalog, revision bất biến, plan/verify/install và bản ghi cài đặt
  với `baseline` ghi chú "for a future upgrade" (`packages/database/src/schema/backend-templates.ts:134-139`);
  không có route upgrade, diff hay UI.
- **Slice:** diff ba chiều (baseline/hiện tại/mới); phân loại xung đột; plan + approval; áp;
  skill `planBackendTemplateUpgrade`/`upgradeBackendTemplate`; Studio; rollback về baseline.
- **Migration:** 0–1. **Rủi ro:** L; đổi schema của site đang chạy. Hợp chủ đề "agent tự nâng
  cấp" nhưng quá cỡ cho một implementer cùng lúc với E01.

### E15 · `migration-adapters` — Nhập từ Strapi, Sanity, WordPress (#893)

- **Chứng cứ (đã kiểm):** chỉ có Contentful và MongoDB (`packages/cli/src/commands/migrate.ts:43`);
  skill migrate chỉ làm schema, chỉ Contentful (`ai-harness.ts:1871,1883`); không có UI.
- **Slice:** một adapter mỗi slice (schema → content → asset → rich text), fixture export thật;
  skill tổng quát hoá; trang Studio.
- **Rủi ro:** fixture không đại diện cho export thật ([Giả định]: chưa có export mẫu trong repo).

### E16 · `search-index-integrity` — Search không trả bản ghi đã mất quyền hoặc đã xoá

- **Chứng cứ:** search lọc theo row rule trên **bản chụp trong index** (`routes/search.ts:164-180`,
  B181 — backlog ghi là suy luận, chưa tái lập); lỗi index/de-index chỉ log
  (`item-service.ts:3606,3650`, B216); không có đối soát định kỳ; `eval:retrieval:gate` không
  chạy trong CI.
- **Slice:** kiểm lại row sống cho hit; outbox + retry cho index; job đối soát; gate retrieval
  trong CI; endpoint retrieval độc lập. **Rủi ro:** độ trễ search tăng.

### E17 · `graphql-persisted-queries` — Allow-list và ngân sách theo chi phí (B265, B266)

- **Chứng cứ (đã kiểm):** có giới hạn depth/cost tĩnh (`graphql/yoga.ts:114-135`) nhưng không
  có persisted query hay allow-list; chi phí query không trừ vào rate budget.
- **Migration:** 1 (bảng operation đã đăng ký). **Giá trị:** phòng thủ, ít người dùng thấy.

### E18 · `hosted-auth-pages` — Trang đăng nhập/đăng ký hosted cho end user (#1250)

- **Chứng cứ (đã kiểm):** hosted-auth chỉ phục vụ verify-email và reset-password
  (`routes/hosted-auth.ts:315-317`); không có authorize/discovery; facade identity thiếu
  list/search và reset MFA.
- **Rủi ro:** bề mặt auth công khai mới; trở thành OIDC provider là L và là quyết định sản phẩm.

### E19 · `environments-ga` — Đưa Content Environments và co-editing ra khỏi `dark`

- **Chứng cứ (đã kiểm):** cả hai còn `stage: 'dark'` (`registry.ts:73-93`); environments bị từ
  chối trên database riêng (`routes/environments.ts:71-78`, B252); media không chia sẻ
  (`services/environments/fork.ts:377`); auth đọc `users` qua db của request (`middleware/auth.ts:264`, B253).
- **Phụ thuộc:** owner quyết định GA; phát hành flag dark cần manifest ký (#897).
- **Rủi ro:** L, rủi ro cao nhất danh mục.

### E20 · `marketplace-publishing` — Xuất bản extension độc lập (#643, M01–M07, #1120, #1195)

- **Chứng cứ:** 20+ issue con còn mở; #1195 ghi các lỗ hổng gặp khi đưa extension thật lên
  production. **[Giả định]** chưa đọc code marketplace trong lượt này.
- **Phụ thuộc:** khoá ký, production, submodule riêng `apps/marketplace` (B29) → **bị chặn bởi
  credential và hạ tầng của owner** với phần lớn slice.

---

## 2. Bảng chấm điểm

Thang 1–5. Giá trị, Độ khớp (với định vị Content OS), Chứng cứ: cao là tốt. Công sức, Rủi ro:
cao là xấu. **Điểm = Giá trị + Khớp + Chứng cứ − (Công sức + Rủi ro)/2.** Điểm là công cụ sắp
xếp sơ bộ, do một người chấm; chênh dưới 1 điểm không có ý nghĩa.

| # | Epic | Giá trị | Khớp | Chứng cứ | Công sức | Rủi ro | Bị chặn bởi owner | Điểm |
|---|---|---|---|---|---|---|---|---|
| E01 | feature-lifecycle | 5 | 5 | 5 | 4 | 3 | không | 11.5 |
| E02 | approval-integrity | 4 | 5 | 5 | 2 | 3 | một phần (backfill expiry; B183/B186 là owner decision) | 11.5 |
| E06 | flows-reliability | 4 | 4 | 5 | 2 | 2 | không | 11.0 |
| E11 | rolling-upgrade-safety | 4 | 4 | 5 | 3 | 2 | không | 10.5 |
| E03 | agent-run-contract | 4 | 5 | 4 | 3 | 3 | không | 10.0 |
| E04 | governed-mcp-parity | 4 | 5 | 5 | 5 | 3 | không | 10.0 |
| E05 | studio-surfaces | 4 | 3 | 5 | 3 | 1 | không | 10.0 |
| E07 | forms-landing | 5 | 3 | 5 | 3 | 3 | một phần (ký security review) | 10.0 |
| E10 | site-doctor | 4 | 4 | 4 | 3 | 2 | không | 9.5 |
| E09 | data-sync-ux-landing | 3 | 3 | 4 | 2 | 2 | không | 8.0 |
| E13 | content-integrity-v2 | 3 | 4 | 4 | 3 | 3 | không | 8.0 |
| E15 | migration-adapters | 4 | 3 | 4 | 4 | 2 | một phần (export thật) | 8.0 |
| E12 | rls-backstop-coverage | 3 | 3 | 5 | 3 | 4 | không | 7.5 |
| E14 | template-upgrades | 4 | 4 | 4 | 5 | 4 | không | 7.5 |
| E16 | search-index-integrity | 3 | 4 | 3 | 3 | 3 | không | 7.0 |
| E19 | environments-ga | 4 | 4 | 4 | 5 | 5 | có (quyết định GA, khoá manifest) | 7.0 |
| E20 | marketplace-publishing | 3 | 3 | 5 | 5 | 3 | có (khoá ký, production, submodule) | 7.0 |
| E08 | multi-region-landing | 3 | 3 | 4 | 4 | 4 | một phần (replica thật để đo) | 6.0 |
| E17 | graphql-persisted-queries | 2 | 3 | 3 | 3 | 2 | không | 5.5 |
| E18 | hosted-auth-pages | 3 | 2 | 4 | 4 | 4 | một phần (quyết định OIDC provider) | 5.0 |

---

## 3. Năm epic đề xuất cho v2.7.0

**E01 feature-lifecycle · E02 approval-integrity · E03 agent-run-contract ·
E06 flows-reliability · E07 forms-landing**

### 3.1 Vì sao là năm cái này

- **E01** là epic bắt buộc về agent vận hành vòng đời sản phẩm, và là cái cho phép bốn epic còn
  lại "được agent bật/đổi/rollback" theo một cách chung thay vì mỗi epic tự chế.
- **E02** là điều kiện an toàn của E01: không nên cho agent đề xuất đổi cấu hình hệ thống khi
  một reviewer agent còn duyệt được đề xuất đó và approval không bao giờ hết hạn. Cỡ nhỏ.
- **E03** đóng một tích hợp thật đang kẹt (#1116) và là nửa "bên ngoài" của câu chuyện agent:
  E01 cho agent bên trong vận hành tính năng, E03 cho orchestrator bên ngoài giao việc và đọc
  kết quả mà không cần token admin.
- **E06** sửa những lỗi **im lặng** người dùng đang gặp (flow báo đã gửi thư nhưng không gửi;
  nhánh NO không bao giờ chạy). Cô lập về file, rủi ro thấp.
- **E07** là cam kết sẵn có của sprint plan cho v2.7.0, công đã bỏ ra (+7194 dòng) đang mục dần
  (sau `main` 360 commit). Nó cũng là ca thử thật đầu tiên cho E01: một tính năng ship `dark`,
  được agent preflight và đề xuất bật.

Điểm số không tự chọn ra năm cái này: **E11 (10.5) cao hơn E03 và E07 (10.0)**. Tôi vẫn chọn
E03 và E07 vì (a) E07 có cam kết của owner và chi phí chờ tăng theo từng commit trên `main`,
(b) E03 có một người dùng thật đang bị chặn. Nếu owner coi an toàn nâng cấp quan trọng hơn
một trong hai, E11 là phương án thay thế số một và không đụng file nào của bốn epic còn lại.

### 3.2 Á quân (theo thứ tự)

1. **E11 rolling-upgrade-safety** — thay thế tốt nhất; chỉ đụng CI, `scripts/`, `packages/database`.
2. **E05 studio-surfaces** — giá trị rõ, rủi ro thấp nhất; bị loại vì cùng E07 dồn vào
   `router.tsx` và locale, và vì sáu màn hình cho một implementer là dàn mỏng.
3. **E10 site-doctor** — nên là epic đầu của v2.8, xây trên engine check của E01.
4. **E04 governed-mcp-parity** — khớp định vị nhất nhưng quá cỡ một implementer; đề nghị tách
   2–3 cụm tool cho v2.8.

### 3.3 Đối chiếu ràng buộc

| Ràng buộc | E01 | E02 | E03 | E06 | E07 |
|---|---|---|---|---|---|
| Build/test trong container + Postgres, không credential | có | có (LLM dùng stub cho B183) | có | có (email dùng transport test) | có (challenge/captcha dùng stub — **[Giả định]** theo test sẵn trên nhánh) |
| Một implementer làm xong | có, nếu giữ đúng "ngoài phạm vi" (M lớn) | có (M nhỏ) | có (M) | có (M nhỏ) | có (M; phần lớn là merge + review) |
| Về agent vận hành vòng đời | **chính nó** | nền tảng gate | hợp đồng run | — | ca thử |

Cảnh báo thật: E01 là cái lớn nhất. Nếu trễ, cắt theo thứ tự: slice 8 (Studio) → slice 7
(upgrade chỉ đọc) → giảm số module trong catalog xuống đúng 8 flag + Forms.

### 3.4 File dùng chung và chủ sở hữu

Năm epic chạm ít file chung; các file dưới đây là nơi **sẽ** có xung đột nếu không phân chủ.
"Chủ" là người merge trước và người kia rebase theo; người không phải chủ chỉ thêm đúng phần ghi ở cột cuối.

| File | Chủ | Ai khác chạm, và chạm gì |
|---|---|---|
| `apps/cms/src/services/ai-harness.ts` (5452 dòng) | **E02** (nội bộ gate: `SkillDefinition`, `parkForApproval`, tập never-autonomous) | E01, E03, E06, E07: mỗi epic đúng **một dòng** `Object.assign(skills, <module>Skills(...))` theo mẫu `backendTemplateSkills`; skill nằm ở file riêng trong module. E01 thêm vài tên vào danh sách từ chối của `upsertSetting` |
| `packages/ai-skills/src/skills.ts` + `packages/contracts/src/agent-tools/` | **E01** | E03, E06, E07 thêm khối metadata của mình ở cuối file; test đồng bộ registry sẽ bắt thiếu |
| `apps/cms/src/modules/release-flags/registry.ts` | **E01** | E07 thêm một định nghĩa `forms` |
| `apps/cms/src/routes/agent.ts`, `services/agent-run-service.ts` | **E03** | E02 chỉ sửa handler `/questions/:id/answer` và `/approvals/*` (B207, expiry) — thống nhất trước vùng dòng |
| `apps/cms/src/services/reviewer-service.ts`, `approval-claim-sweeper.ts` | **E02** | không ai |
| `apps/cms/src/services/flow-*.ts`, `apps/studio/src/modules/automation/` | **E06** | E07 chỉ gọi flow qua API hiện có, không sửa |
| `apps/cms/src/index.ts`, `serve.ts` | **E07** (gắn router forms, worker) | E01 một dòng mount catalog; E03 không (router agent đã mount) |
| `apps/studio/src/router.tsx` + `apps/studio/src/locales/*` | **E07** (forms) | E01 một route Features ở cả hai cây settings (admin path!); E02/E03 không thêm route, chỉ sửa trong `mission-control/` |
| `packages/database/drizzle/` + `meta/_journal.json` | **Cấp số trước:** E07 = `0094`, E01 = `0095`, E03 = `0096`, E02 = `0097` (nếu cần) | Số là đặt chỗ; ai không dùng thì bỏ trống, không dồn lại |
| `packages/database/migrations/rls-policies.sql` | E07 | E01, E03 thêm dòng cho bảng mới |
| `apps/cms/src/__tests__/security-guards.wiring.test.ts` | **E03** (principal mới) | E01, E07 thêm assertion của mình |
| `CHANGELOG.md`, `.kiro/specs/admin-setup-wizard/setup-impact.md`, `.kiro/steering/out-of-scope-backlog.md`, `docs/{en,vi}/api/hono-api-spec.md`, `docs/{en,vi}/data-model.md`, `docs/{en,vi}/ai-skills.md` | Không ai sở hữu; **chỉ thêm dòng**, số Registry lấy bằng `pnpm registry:check` ngay trước khi merge | cả năm |

Thứ tự merge đề nghị: **contract PR của E02 (slice 1) → E06 → E02 → E03 → E07 → E01**. E01 cuối
để catalog khai luôn Forms và các skill mới; nó không chặn ai vì chỉ cần slice 1 của E02.

### 3.5 Quyết định cần owner trước khi bắt đầu

1. E07: vòng security review nào đủ để merge Forms (ADR-870 yêu cầu, không nêu người ký).
2. E02: approval pending cũ có bị hết hạn hồi tố không; TTL mặc định bao nhiêu (đề xuất 7 ngày).
3. E02: xác nhận "reviewer agent không được duyệt skill never-autonomous" là hành vi mong muốn
   (đổi hành vi với site đang bật `agentReview`).
4. E01: agent có được **đề xuất** bật `content-os.agent-review` và `content-os.veto-window`
   không, hay hai flag này chỉ người đổi tay (đề xuất của tôi: chỉ người).
5. E03: chấp nhận thêm một loại credential mới trên control plane.

---

## 4. Agent khám phá, bật, sửa, nâng cấp và rollback từng epic thế nào

Mẫu chung (do E01 cung cấp, bốn epic còn lại chỉ khai descriptor):

`listFeatures` → `getFeature(key)` → `preflightFeature(key, change)` →
`proposeFeatureChange(key, change, reason)` → **người duyệt** trong Mission Control →
`verifyFeature(key)` → nếu hỏng: `rollbackFeatureChange(changeId)` (cũng park, người duyệt).

"Nâng cấp" ở đây có hai nghĩa, tôi tách rõ: (a) nâng **cấu hình/phiên bản schema của tính năng**
trong một instance — agent làm được qua đề xuất; (b) nâng **phiên bản LumiBase** — agent chỉ
đọc trạng thái và preflight, người bootstrap admin mới yêu cầu được (`modules/upgrade/routes.ts:44`).
Flag chỉ che code, không che schema (`registry.ts`, phần chú thích đầu file), nên rollback một
tính năng không bao giờ gỡ migration.

### E01 feature-lifecycle (tự áp dụng cho chính nó)

- **Khám phá:** `listFeatures` trả cả mục `feature-lifecycle` với `checks` của nó; MCP resource
  cho catalog để client không cần gọi tool.
- **Bật:** các skill đọc có sẵn với mọi site (không flag — chúng chỉ đọc). Skill ghi
  (`proposeFeatureChange`, `rollbackFeatureChange`) nằm sau flag `feature-lifecycle.agent-writes`,
  mặc định tắt, **chỉ người bật** qua Studio — agent không tự mở khoá cho mình.
- **Sửa:** thêm tính năng vào catalog là thêm một descriptor trong code (PR), không phải thao
  tác runtime; agent đổi được danh sách check bị tắt theo site qua `proposeFeatureChange`.
- **Nâng cấp:** descriptor có `schemaVersion`; khi bản mới đổi dạng settings, catalog chạy
  normaliser khi đọc và ghi một dòng `feature_changes` loại `migrated` để vẫn rollback được.
- **Rollback:** tắt flag `agent-writes` (người) dừng mọi đề xuất mới; các change đã áp vẫn
  rollback được từ Studio vì lịch sử không phụ thuộc flag.

### E02 approval-integrity

- **Khám phá:** `getFeature('approvals')` trả TTL hiện tại, số approval pending/expired, và
  danh sách skill human-only (sinh từ registry skill, không chép tay).
- **Bật:** expiry bật mặc định cho approval mới; human-only không có công tắc (là bất biến an toàn).
- **Sửa:** agent **đề xuất** đổi TTL trong khoảng cho phép qua `proposeFeatureChange`; đề xuất
  này human-only. Danh sách human-only không sửa được lúc chạy — chỉ đổi bằng code.
- **Nâng cấp:** migration backfill (nếu owner chọn) idempotent; preflight báo số approval sẽ
  hết hạn ngay sau nâng cấp để người quyết định trước.
- **Rollback:** đặt TTL về `null` (không hạn) là một change rollback được; phần human-only
  không rollback bằng cấu hình, có chủ ý.

### E03 agent-run-contract

- **Khám phá:** catalog mục `agent-runs` nêu các endpoint, giới hạn phân trang và có credential
  phạm vi agent hay chưa; `GET /api/v1/agent/tools` đã có sẵn cho danh sách skill.
- **Bật:** endpoint đọc luôn có. Credential phạm vi agent sau flag `agent-runs.scoped-credentials`
  (ship `beta`, site toggle). **Tạo** credential là `createApiKey` → vốn never-autonomous, người duyệt.
- **Sửa:** agent đề xuất đổi phạm vi (thêm/bớt `agentName`), hạn key, giới hạn run đồng thời;
  preflight từ chối phạm vi rộng hơn quyền của người đề xuất.
- **Nâng cấp:** payload kết quả có `schemaVersion`; orchestrator đọc version từ catalog trước khi
  parse. Thêm field là tương thích ngược; đổi nghĩa thì lên version và giữ bản cũ một release.
- **Rollback:** tắt flag → key phạm vi agent bị từ chối (fail closed), run đang chạy vẫn kết
  thúc và vẫn đọc được bằng quyền admin; `revokeApiKey` cho từng key.

### E06 flows-reliability

- **Khám phá:** catalog mục `flows` với check "email transport đã cấu hình" (cần cho `mail`) và
  "không còn flow dùng nhánh NO kiểu cũ"; `listFlows` đã có.
- **Bật:** `mail` thật sau flag `flows.mail` (site toggle, mặc định tắt) vì nó biến flow thành
  đường gửi thư; khi tắt, node trả lỗi rõ ràng thay vì `{queued:true}` giả.
- **Sửa:** skill mới `updateFlow` (park như `createFlow`); agent đề xuất đổi giới hạn người
  nhận/tần suất của `mail` qua `proposeFeatureChange`.
- **Nâng cấp:** `preflightFeature('flows')` liệt kê flow sẽ đổi hành vi khi Condition chuyển
  sang `branches`; chuyển đổi làm khi đọc, flow gốc giữ nguyên tới lần lưu kế tiếp.
- **Rollback:** tắt `flows.mail`; từng flow quay về bản trước qua lịch sử `feature_changes`
  hoặc revision của flow — **[Giả định]** chưa kiểm flow có revision hay không; nếu không,
  `updateFlow` phải lưu bản trước vào payload của approval.

### E07 forms-landing

- **Khám phá:** catalog mục `forms`: flag `forms` (`dark`), phụ thuộc (email cho thông báo,
  KEK cho câu trả lời mã hoá, challenge tuỳ chọn), số form và submission.
- **Bật:** hai bước tách biệt. (1) Phát hành trên deployment: `LUMIBASE_RELEASE_FLAGS=forms` hoặc
  manifest ký — việc của operator, agent **không** làm được và preflight nói rõ điều đó.
  (2) Bật theo site: agent `preflightFeature('forms')` → `proposeFeatureChange` → người duyệt.
- **Sửa:** `createForm`/`updateForm` (park: form mở một endpoint ghi công khai); agent đề xuất
  đổi rate limit, retention, bật challenge.
- **Nâng cấp:** định nghĩa form có version (theo ADR-870 — **[Giả định]** chưa đọc model trên
  nhánh); `verifyFeature` gửi một submission thử vào form nháp rồi xoá.
- **Rollback:** tắt flag theo site → endpoint công khai trả 404 ngay, dữ liệu submission giữ
  nguyên, retention và erasure vẫn chạy (phải có test: tắt flag không được làm dừng job xoá PII).

---

## 5. Chứng cứ tôi đã tự mở lại

Các dòng sau tôi đọc trực tiếp sau khi nhận báo cáo phụ, vì chúng quyết định năm epic:

- `ai-harness.ts:423-438` — `NEVER_AUTONOMOUS_SKILLS` gồm `upsertSetting`, `deleteSetting`.
- `settings-write-guard.ts:39` — chỉ `environment*` là reserved.
- `config-service.ts:62-69` — upsert thay toàn bộ `value`.
- `reviewer-service.ts:143-156` — ba trường hợp human-only, không có never-autonomous.
- `ai-harness.ts:108-130` — `SkillDefinition` chưa có trường human-only; `:5401` là chỗ duy nhất gán policy.
- `routes/agent.ts:643,655,689` — ba route run, không có `GET /runs/:id`.
- `flow-service.ts:329-332` — stub `mail`; `flow-management.ts:17-25` — schema node không có `position`.
- `item-detail.tsx:206-213` — preview đã có (loại B106).
- Nhánh: `git rev-list --left-right --count origin/main...origin/epic/870-forms` = `360 11`;
  `...epic/872-multi-region` = `568 11`; PR #1255 `mergeable: false`.
- Issue #1116 (nội dung), #892 (retarget 2026-12-24), sprint plan dòng 207–217.

Chưa kiểm, và nên kiểm trước khi viết spec chi tiết: nội dung code trên `epic/870-forms`
(model form, test chống lạm dụng); flow có revision hay không; con số 48 bảng RLS; code
marketplace (E20); các issue #794, #1117 đối chiếu với nội dung issue.
