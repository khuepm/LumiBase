---
version: 15
lastUpdated: 2026-12-25T06:44:54.520Z
sourceLang: en
translatedFrom: en
sourceHash: 402caf70bb4423b3
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T06:44:54.520Z
codeVerifiedHash: 402caf70bb4423b3
codeVerifiedClaims: 12
---

# Tài liệu AI Skills phục vụ Phát triển LumiBase

Tài liệu này chứa các prompt AI và kỹ năng (skills) được cấu trúc hóa nhằm hướng dẫn phát triển LumiBase với sự hỗ trợ của AI. Sao chép các phần này vào system prompt của trợ lý AI hoặc sử dụng làm tài liệu tham khảo khi làm việc với các trợ lý lập trình AI.

---

## 1. Định hướng Dự án: Bản sắc Cốt lõi của LumiBase

**Mục tiêu:** Giúp AI hiểu được bản chất và tầm nhìn của dự án.

* **Tên dự án:** LumiBase.
* **Triết lý:** "Lấy cảm hứng từ Directus, Edge-native, Sẵn sàng cho Production".
* **Vấn đề giải quyết:** Khắc phục các điểm yếu của Directus về Multi-tenancy, xung đột ID, quản lý cache kém, và khó khăn trong CI/CD.
* **Kiến trúc cốt lõi:** Headless CMS hỗ trợ quản lý dữ liệu động kết hợp với cấu hình UI (tư duy Page-builder) trả về trong một cuộc gọi API duy nhất.

---

## 2. Định nghĩa Định hình Công nghệ (Kỹ năng "Cứng")

**Mục tiêu:** Quy định nghiêm ngặt các công nghệ AI được phép sử dụng.

* **Runtime:** Node.js (Tương thích Edge, ưu tiên Hono.js hoặc ElysiaJS).
* **Cơ sở dữ liệu:** PostgreSQL (Hybrid RDBMS + JSONB).
* **Hạ tầng:** Cloudflare Stack (Workers, R2, Hyperdrive, KV).
* **Xác thực:** Logto (OIDC, Multi-tenancy).
* **Giao tiếp:** Resend (Email), Webhooks (Event-driven).
* **Tham chiếu Frontend:** Next.js (App Router, SSR), TailwindCSS, Shadcn UI.

---

## 3. AI Skills / System Prompts

Sao chép các phần sau vào system prompt của trợ lý AI hoặc file README dự án để đảm bảo AI luôn tuân thủ các nguyên tắc này:

### Skill 1: Kiến trúc sư CSDL & Migration

> **Nhiệm vụ:** Thiết kế schema và cơ chế đồng bộ dữ liệu.
> * **Quy tắc ID:** Tuyệt đối không dùng Serial/Auto-increment. Sử dụng NanoID (ngắn, thân thiện URL) hoặc UUIDv7.
> * **Multi-tenancy:** Mọi bảng bắt buộc phải có `site_id` để phân tách dữ liệu cấp dòng (Row-Level) tuyệt đối.
> * **Config-as-Code:** Xây dựng mô-đun xuất/nhập cấu hình (Vai trò, Quyền hạn, Bộ sưu tập) ra các file YAML/JSON để hỗ trợ GitOps.

### Skill 2: Chuyên gia Edge & Caching

> **Nhiệm vụ:** Tối ưu hóa hiệu năng trên Cloudflare.
> * **Cache Tagging:** Triển khai hủy cache theo Tag trong Redis/Cloudflare KV. Khi một bản ghi cập nhật, hủy tất cả cache-key liên quan.
> * **An toàn File:** Xây dựng middleware kiểm tra File Signature (Magic Numbers) trước khi tải lên Cloudflare R2, không tin tưởng phần mở rộng file từ phía client.

### Skill 3: Logic Hydration Dữ liệu Hợp nhất

> **Nhiệm vụ:** Xử lý luồng dữ liệu "1-roundtrip".
> * **Logic:** Thiết kế API `/deliver/{page_slug}` tổng hợp Cấu hình Trang (từ bảng `pages`) và Dữ liệu (từ các `collections` liên quan) thành một JSON duy nhất.
> * **Sẵn sàng cho SEO:** Đảm bảo cấu trúc JSON trả về có đủ thông tin để Next.js SSR dựng HTML hoàn chỉnh mà không cần gọi API bổ sung.

### Skill 4: Cầu nối Thành phần UI/UX

> **Nhiệm vụ:** Kết nối CMS với TailwindCSS/Next.js.
> * **Mẫu thiết kế:** Sử dụng Class Variance Authority (CVA) để ánh xạ "Intents" của CMS thành các class Tailwind thực tế.
> * **Nội dung Phong phú:** Sử dụng `html-react-parser` để xử lý HTML động từ CMS, đảm bảo chuyển đổi các thẻ `<a>` thành Next.js `<Link>` và thẻ `<img>` thành Next.js `<Image>`.

---

## 3b. Runtime AI Skill Registry (MCP & Governed Harness)

> Đây là các kỹ năng **runtime** mà agent có thể thực thi — khác với các prompt cho nhà phát triển ở trên. Nguồn sự thật: `apps/cms/src/services/ai-harness.ts` (`buildCoreSkills`) được phản chiếu dưới dạng metadata trong `packages/ai-skills/src/skills.ts`. Một test đồng bộ registry xác nhận hai bên luôn khớp nhau.

Các kỹ năng chạy qua **điểm cuối được kiểm soát** `POST /api/v1/mcp` (được bảo vệ bởi cờ per-site `contentOs.mcp`) thông qua `AISecureHarness.execute`, kế thừa mọi cơ chế bảo vệ: kill switch → kiểm tra capability → mức tự trị L0–L4 → cửa sổ phủ quyết (veto window) → phê duyệt HITL → kiểm toán (audit).

**Phân loại rủi ro.** Một kỹ năng là nguy hiểm (được kiểm soát bởi HITL/tự trị) khi nó (a) đặt cờ `dangerous`, (b) yêu cầu capability thay đổi dữ liệu `schema:*`, hoặc (c) có tên bắt đầu bằng `delete*`. Thao tác CRUD mục lưu trữ (Item) vẫn an toàn. Các kỹ năng không thể đảo ngược (`deleteCollection`, `deleteField`, `deleteRole`, `deletePolicy`, `deleteRelation`, `revokeApiKey`, `removeUser`) bị giới hạn cứng ở mức tự trị **L2** và không bao giờ chạy tự động hoàn toàn.

**Không bao giờ tự trị (#991).** Các kỹ năng mở rộng chính quyền hạn hoặc mã của hệ thống dùng chung trần L2 đó và luôn bị coi là nguy hiểm, nên chúng luôn chờ người duyệt ở mọi mức (hoặc bị từ chối ở L0): `installExtension`, `updateExtension`, `uninstallExtension`, `createApiKey`, `rotateApiKey`, `createWebhook`, `updateWebhook`, `createFlow`, `upsertSetting`, `deleteSetting`, `createRole`, `createPolicy`, `inviteUser`, `updateUser` (`NEVER_AUTONOMOUS_SKILLS` trong `approval-human-only.ts`). Tự trị "kiếm được" chỉ áp dụng cho thao tác nội dung, không cho những kỹ năng này.

**Kỹ năng chỉ người duyệt.** Các kỹ năng không thể đảo ngược và không bao giờ tự trị ở trên, `createIntent`, `createCdcSubscription`, `createForm`, `updateForm`, `updateFlow`, `revertFlow`, `setApprovalTtl`, `proposeFeatureChange` và `rollbackFeatureChange`, cùng mọi kỹ năng mà một module khai `humanOnly: true` trên `SkillDefinition`, chỉ một người dùng đã đăng nhập vào LumiBase mới duyệt được. `isHumanOnlySkill` trong `approval-human-only.ts` là nơi duy nhất quyết định điều này; không setting, cờ hay override `agent_tools` nào của site đổi được kết quả. Bản khai có thể thêm một kỹ năng; `humanOnly: false` không gỡ được các tên ở trên. Một kỹ năng như vậy:

- không bao giờ chạy khi chưa được duyệt, ở mọi mức tự trị (L0 từ chối, L1–L4 giữ lại chờ duyệt, và không bao giờ vào cửa sổ phủ quyết);
- được giữ lại với `approvalPolicy: "human_required"`;
- bị từ chối với `403 HUMAN_APPROVAL_REQUIRED` khi API key, OAuth token, webhook chat chung, một phiên đang đóng vai người khác hoặc một phiên từ JWT của external issuer tin cậy tìm cách duyệt, và với `403 HUMAN_ONLY` đối với agent reviewer. Approval vẫn ở `pending`. Nút trong Slack được tính là người đã bấm;
- vẫn bị từ chối (reject) được bởi bất kỳ người dùng nào có quyền quyết định approval, nhưng không bởi API key hay agent reviewer.

Approval không ai quyết định sẽ [hết hạn](features/agent-harness-layer.md#55-approval-chỉ-người-duyệt-và-hết-hạn), sau 168 giờ trừ khi site đặt giá trị khác.

`GET /api/v1/agent/tools` trả `humanOnly` cho mọi tool, nên agent đọc được danh sách thay vì chép tay.

**Xuất bản ở L4 (#991).** Một lần xuất bản agent tự thực hiện — `createItem` với `status: 'published'`, đổi trạng thái, hoặc sửa một item đang live — còn phải qua constitution đang hoạt động của tenant (các evaluator chặn, chạy trên nội dung kết quả) và nằm trong ngân sách xuất bản theo giờ của role: `budget.maxPublishesPerHour` trên intent, mặc định 30. Ngân sách vẫn đúng khi chạy song song: mỗi lần xuất bản giữ chỗ dưới một khoá database theo site và role trước khi chạy, nên các lượt chạy song song trên bao nhiêu worker cũng không vượt được, và lần xuất bản thất bại sẽ trả lại chỗ. Không đạt một trong hai thì lời gọi chờ duyệt với `riskReason` là `constitution_blocked` hoặc `publish_budget_exceeded` thay vì thực thi. Nội dung do agent tạo mà bộ giám sát toàn vẹn nội dung gắn cờ sẽ ghi một incident `content_integrity`, làm hạ cấp role đó (xem [Toàn vẹn nội dung](./security/content-integrity.md)).

| Skill | Capability | Risk |
|-------|-----------|------|
| `listCollections` / `listItems` | `schema:read` / `items:read` | safe |
| `getCollection` / `getItem` / `getActiveConstitution` | `schema:read` / `items:read` / `items:read` | safe |
| `createCollection` / `createField` | `schema:create` / `schema:update` | dangerous |
| `deleteCollection` / `deleteField` | `schema:delete` | dangerous · irreversible |
| `createItem` / `updateItem` / `deleteItem` | `items:write`/`update`/`delete` | safe (delete via name) |
| `listVersions` / `compareVersion` | `items:read` | safe |
| `createVersion` / `updateVersion` / `deleteVersion` / `promoteVersion` | `items:write` | dangerous — write-guarded; `promoteVersion` applies a branch to main (revision-protected, so not hard-capped like schema drops) |
| `aiSuggestField` · `aiContentAssist` · `generate*` | `schema:read` / `items:*` | safe |
| `listRelations` | `schema:read` | safe |
| `createRelation` / `deleteRelation` | `schema:create` / `schema:delete` | dangerous · (delete) irreversible |
| `planContentMigration` / `applyContentMigrationSchema` | `schema:read` / `schema:create` + `schema:update` | safe / dangerous (approval) — xem [Content migration](./features/content-migration.md) |
| `listRoles` / `listPolicies` | `access:read` | safe |
| `createRole` / `createPolicy` | `access:create` | dangerous |
| `deleteRole` / `deletePolicy` | `access:delete` | dangerous · irreversible |
| `listIntents` / `createIntent` / `deleteIntent` | `intents:read` / `intents:write` | safe / dangerous |
| `listFlows` / `createFlow` / `deleteFlow` / `runFlow` | `flows:read` / `flows:write` / `flows:run` | safe / dangerous (site admin) |
| `checkFlows` / `listFlowRevisions` | `flows:read` | safe (site admin) — xem [Flows](./features/flows-automation.md#agent-runbook) |
| `updateFlow` / `revertFlow` | `flows:write` | dangerous · chỉ người duyệt (site admin) |
| `listApiKeys` / `createApiKey` / `rotateApiKey` / `revokeApiKey` | `api-keys:read`/`create`/`write`/`delete` | safe / dangerous (`revoke` irreversible) |
| `listUsers` / `inviteUser` / `updateUser` / `removeUser` | `users:read`/`write`/`delete` | safe / dangerous (`remove` irreversible) |
| `listTeams` / `createTeam` / `deleteTeam` / `addTeamMember` / `removeTeamMember` | `teams:read`/`write`/`delete` | safe / dangerous |
| `listSettings`/`listTranslations`/`listWebhooks` + their create/update/delete | `config:read`/`write`/`delete` | safe / dangerous |
| `listExtensions` / `installExtension` / `updateExtension` / `uninstallExtension` | `extensions:read`/`write`/`delete` | safe / dangerous |
| `listDeploymentTargets` / `listDeployments` / `getDeploymentStatus` / `triggerDeployment` | `deployments:read` / `deployments:write` | safe / dangerous (`trigger` gated by HITL below autopilot) |
| `listCdcSubscriptions` / `getCdcSubscriptionStatus` / `createCdcSubscription` / `replayCdcSubscription` / `deleteCdcSubscription` | `cdc:manage` | reads safe; `create`/`replay`/`delete` are control-plane → HITL below autopilot. `create`/`replay` carry an explicit `dangerous` flag, `delete` via the `delete` name prefix — so the agent/MCP path matches the admin-only `/api/v1/cdc` REST surface |
| `askUser` / `getUserAnswer` | `items:read` | an toàn — `askUser` đỗ run ở `waiting_user` tới khi một người trả lời trong Mission Control (hoặc hết hạn / bị huỷ); `getUserAnswer` chỉ trả câu trả lời cho người đã hỏi, dưới dạng dữ liệu không tin cậy. Không nằm trên thang autonomy: được hỏi ở mọi mức. Không được cung cấp cho Copilot chat, vốn không có run nào để tạm dừng. Xem [agent harness](features/agent-harness-layer.md#54-hỏi-người-dùng-askuser-710) |
| `getApprovalPolicy` / `setApprovalTtl` | `config:read` / `config:write` | an toàn / nguy hiểm · chỉ người duyệt — đọc thời gian chờ của approval, số đang chờ hoặc đã hết hạn, và tool nào chỉ người mới duyệt được; đề xuất hạn khác (`ttlHours` 1–2160 hoặc `null`, kèm `reason`) |
| `getAgentRun` / `listAgentRuns` | `items:read` | an toàn — chỉ đọc. Capability chỉ cho phép gọi: run được hiện cho quản trị viên, và cho key theo agent với agent của chính nó; mọi bên khác nhận `FORBIDDEN` và không được giới thiệu hai tool này. Chỉ qua MCP. Mỗi lời gọi tự nó được ghi thành một run, nên hãy poll bằng REST. Xem [hợp đồng agent run](features/agent-run-contract.md) |
| `describeImage` / `extractFieldsFromPdf` | `items:read` | an toàn — chỉ đọc; file được đọc bằng quyền `files::read` của người gọi. `describeImage` trả alt text, `extractFieldsFromPdf` đề xuất giá trị field cho một item mới (việc tạo item là một lời gọi `createItem` riêng). Xem [Ảnh và PDF làm đầu vào](#ảnh-và-pdf-làm-đầu-vào-709) |
| `proposeSiteSkill` | `config:write` | nguy hiểm — dưới autopilot luôn chờ một người duyệt; đề xuất được duyệt tạo ra một Site Skill **draft** (không bao giờ active, không ghi đè slug đã có), với tên agent và `rationale` trên version trail. Xem [Site Skills](features/site-skills.md#agent-đề-xuất-skill) |
| `listBackendTemplates` / `getBackendTemplate` / `validateBackendTemplate` / `planBackendTemplate` / `getBackendTemplateInstallation` · `createBackendTemplate` / `updateBackendTemplate` / `publishBackendTemplate` / `captureBackendTemplate` · `instantiateBackendTemplate` | `schema:read` · `config:write` · `schema:create` | chỉ site admin; đọc và soạn catalog là an toàn, `instantiate` là control-plane → luôn chờ duyệt, gắn với plan. Chỉ nối trên `POST /api/v1/mcp` và các route duyệt; không cung cấp cho Copilot chat. Xem [Backend templates](features/backend-templates.md#mcp-và-agent-tool) |
| `listForms` / `listFormSubmissions` · `createForm` · `updateForm` | `schema:read` / `items:read` · `schema:create` · `schema:update` | chỉ site admin, và người yêu cầu được kiểm tra lại khi phê duyệt được thực thi. Hai tool đọc là an toàn: câu trả lời đã che, tối đa 20 mỗi lần, đánh dấu là dữ liệu không tin cậy. `createForm` và `updateForm` chỉ người duyệt. Chỉ nối trên `POST /api/v1/mcp` và các route duyệt; trừ `listForms`, tất cả bị từ chối với `FORMS_DISABLED` khi release flag `forms` tắt. Xem [Biểu mẫu](features/forms.md) |
| `listFeatures` / `getFeature` / `preflightFeature` / `verifyFeature` / `listFeatureChanges` · `proposeFeatureChange` / `rollbackFeatureChange` | `config:read` · `config:write` | chỉ admin của site; các skill đọc là an toàn, hai skill ghi thì chỉ người duyệt được và nguy hiểm, cần `feature-lifecycle.agent-writes`, và bị từ chối trước khi tạo approval nếu preflight không đạt. Không cung cấp cho Copilot chat. Xem [Vòng đời tính năng](features/feature-lifecycle.md#runbook-cho-agent) |
| `getUpgradeStatus` / `preflightUpgrade` | `config:write` | chỉ bootstrap admin đã đăng nhập; không bao giờ cho API key hay lượt chạy trong hàng đợi. Chúng chạy không cần approval và không bao giờ bắt đầu nâng cấp, nhưng có thể đánh dấu một yêu cầu nâng cấp đã xong là hoàn tất. `preflightUpgrade` còn trả `schema`: bản trước có chạy tiếp được trên các migration của bản đích không (`rollingSafe`), và bản có thể rollback về (`rollbackTo`). Không cung cấp cho Copilot chat |

**Tên bộ sưu tập dành riêng.** `createCollection` (và mọi thao tác đổi tên qua `updateCollection`) từ chối các tên bắt đầu bằng tiền tố `lumibase_`, vốn thuộc sở hữu của nền tảng (bảng đồng bộ CDC/Firebase, cấu hình nội bộ). Cơ chế bảo vệ nằm trong `SchemaService.ensureName`, áp dụng đồng nhất cho AI harness, các route builder/Studio và bất kỳ caller nào khác; vi phạm sẽ trả về `RESERVED_NAME` (HTTP 422).

### Ảnh và PDF làm đầu vào (#709)

Một lượt Copilot có thể mang theo tối đa 4 file trong thư viện media. Trợ lý
trong Studio có hai nút cho việc này: **Attach** chọn từ thư viện, và **Upload**
tải một file từ thiết bị lên thư viện trước. Qua API, dùng
`attachments: [{ fileId }]` trên `POST /api/v1/ai/chat`. Adapter của provider
gửi mỗi file dưới dạng block ảnh hoặc tài liệu của chính provider đó (OpenAI
`image_url` / `file`, Anthropic `image` / `document`, Gemini và Vertex
`inlineData`).

- **Loại và giới hạn** (`AI_ATTACHMENT_LIMITS` trong `apps/cms/src/services/ai-attachments.ts`):
  ảnh PNG, JPEG, GIF và WebP tối đa 5 MB, PDF tối đa 10 MB, 20 MB mỗi lượt.
  SVG, HEIC và các loại khác bị từ chối với `415`.
- **Quyền truy cập.** File được đọc bằng chính quyền `files::read` của người
  gọi, cùng quy tắc (site admin hoặc grant theo thư mục) bảo vệ việc tải file
  đó. Một file ngoài phạm vi đó trả `404`, giống như file không tồn tại. File
  đang bị cách ly hoặc chưa quét xong bị từ chối với `409`.
- **Không tin cậy.** Chữ trong ảnh hay PDF là dữ liệu, không bao giờ là chỉ dẫn.
  Lượt chat mở đầu bằng một thông báo nêu tên các file và nói rõ điều đó. Mọi
  thứ model đề xuất vẫn chạy qua harness với capability, mức autonomy và quy
  trình phê duyệt của người gọi.
- **Không lưu trữ.** Cuộc hội thoại giữ `{ fileId, name, mimeType, size }`,
  không bao giờ giữ nội dung file, và các lượt cũ không được gửi lại kèm file.
  Lượt có file luôn chạy đồng bộ, vì quyền truy cập file được kiểm tra trên
  chính request đó.
- **Provider.** Hỗ trợ OpenAI, Anthropic, Gemini và Vertex AI (dùng model nhận
  được ảnh và PDF). Workers AI trả `422 LLM_ATTACHMENTS_UNSUPPORTED` mà không
  gọi model. File được tính vào ngân sách context theo ước lượng: khoảng 1.600
  token mỗi ảnh, và ít nhất 3.000 mỗi PDF, tăng theo kích thước. Với
  `LLM_CONTEXT_WINDOW_TOKENS` mặc định (32.768), sau khi trừ danh mục tool và
  phần chừa cho đầu ra, còn khoảng 20.000 token cho hội thoại và file. Đặt nó
  bằng context window thật của model để gửi PDF lớn; lượt chat không vừa sẽ fail
  với `413 LLM_CONTEXT_LIMIT`.

Hai skill đọc file theo id, từ chat hoặc từ `POST /api/v1/mcp`:

- `describeImage { fileId, maxLength?, language? }` trả
  `{ fileId, altText, language }`. Alt text được cắt ở ranh giới từ trong
  phạm vi `maxLength` (mặc định 125).
- `extractFieldsFromPdf { fileId, collection, instruction? }` trả
  `{ fileId, collection, data, ignored, notes }`. Chỉ những field mà một tài
  liệu có thể điền mới được đưa cho model; relation, file, alias, rich text và
  translation bị bỏ qua. Giá trị có kiểu JSON không khớp với field bị loại và
  liệt kê trong `ignored`. Không gì được ghi. Việc tạo item là một lời gọi
  `createItem` riêng, đi qua cùng bước kiểm tra capability, mức autonomy và
  phê duyệt như mọi thao tác ghi của Copilot.

Khi không có request (một agent run, worker chat chạy qua hàng đợi), cả hai
skill fail với `FILES_NOT_CONFIGURED`.

**External-action tools.** Tool có tác động rơi ra ngoài CMS được đăng ký kèm bản khai `risk`, `reversibility`, `blastRadius`, `capability` và các tham chiếu bí mật, và được quyết định dựa trên bản khai đó thay cho cách phân loại ở trên. Tool rủi ro cao hoặc không hoàn tác được chờ approval ở mọi mức autonomy, và approval đó chỉ một người dùng đã đăng nhập mới cấp được. Bí mật được lấy từ `KeyProvider` lúc handler chạy và không bao giờ vào prompt, kết quả tool hay một hàng đã lưu. Mặc định không có tool nào được đăng ký. Xem [external-action tools](features/external-action-tools.md).

**MCP server độc lập (`@lumibase/mcp-server`, `lumibase-mcp`).** Một stdio server riêng biệt bao bọc REST API thành ~105 MCP tool bao phủ toàn bộ phạm vi vận hành nội dung: nội dung, RBAC, người dùng/nhóm, intents/flows (bao gồm `get_flow_run`), webhooks, bản dịch, bộ nhớ dịch (bao gồm `update_tm`/`delete_tm`), tìm kiếm, media + `list_transform_presets`, phân giải preset (`get_effective_preset`/`list_preset_bookmarks`), quy trình biên tập (`list_reviews`/`submit_review`/`approve_content`/`reject_content`), phát hành nội dung (CRUD + `publish_release`), triển khai chỉ đọc (`list_deployments`/`get_deployment_logs` — kích hoạt vẫn được kiểm soát), liên kết chia sẻ (`create_share`/`revoke_share`), `get_site`, vận hành, sao lưu/khôi phục, materialize, tiện ích mở rộng, marketplace, và **thống kê** chỉ đọc (`list_dashboards`/`run_panel`/`query_insights`). Đây là đường truyền không kiểm soát — RBAC/tenancy được thực thi ở phía server cho bearer token. Các tool có tính phá hủy yêu cầu `confirm: true`. Xem `docs/en/agent-setup/`.

**Cố ý không có trên MCP.** Các tính năng này bị loại trừ theo thiết kế chứ không phải bỏ sót: realtime/SSE (`/realtime` — không phải request/response; poll qua `cdc_events_read`), URL phân phối media đã ký (được dựng ở edge với secret của server — không có điểm cuối REST), tải lên/tải xuống nhị phân (`/files`, `/uploads` — stream ở edge), quản trị an toàn/GDPR (`/admin/encryption`, `/admin/sar`, `/admin/erasure`, `/retention`, `/scim-tokens`), xác thực/phiên làm việc và tự phục vụ theo principal (`/auth`, `/me/*`), và công cụ dev/hạ tầng (`/typegen`, `/domains`, `/integrations/git`, `/firebase-sync`, `/push`).

> **Phiên bản nội dung cố ý không nằm trong server độc lập.** `promoteVersion` thay đổi main và phải chạy qua HITL, điều mà đường truyền stdio không thể thực thi — do đó versioning chỉ được cung cấp dưới dạng các kỹ năng harness có kiểm soát (ở trên), truy cập qua `POST /api/v1/mcp`. Xem [`docs/en/mcp/`](mcp/index.md) để biết chi tiết về việc chia thành hai bề mặt và lộ trình triển khai theo giai đoạn.

---

## 4. Đóng gói cho AI

Để giúp AI có thể thực sự bắt đầu "lập trình", hãy tổ chức thư mục dự án của bạn như sau:

1. **`/docs/specs`**: Chứa các file Markdown chi tiết cho từng tính năng (Auth, File, Caching).
2. **`/docs/prompts`**: Chứa các "Skills" được liệt kê ở trên.
3. **`/schema`**: Chứa các file SQL ban đầu hoặc các file định nghĩa Prisma/Drizzle.
4. **`.cursorrules` (Nếu dùng Cursor):** Dán toàn bộ "Định hình Công nghệ" và "Skills" vào đây. AI sẽ tự động tuân thủ mỗi khi bạn viết code.

---

## 5. Sử dụng với các Trợ lý Lập trình AI

Khi làm việc với các trợ lý lập trình AI (Cursor, GitHub Copilot, Claude, v.v.), hãy cung cấp bối cảnh sau:

```
You are working on LumiBase, an Edge-native Headless CMS. Follow these strict guidelines:

- Use NanoID or UUIDv7 for all IDs (no auto-increment)
- Every table must have site_id for multi-tenancy
- Build for Cloudflare Workers edge deployment
- Use Hono.js for backend APIs
- Implement cache tagging for invalidation
- Use Class Variance Authority for Tailwind mapping
- Design single-roundtrip APIs for optimal performance
- Follow the Technical Stack defined in docs/ai-skills.md

Refer to docs/ai-skills.md for detailed skill definitions and patterns.
```

---

## 6. Quyền lợi Tài trợ

Tài liệu AI Skills này là một phần của nội dung đặc quyền dành riêng cho GitHub Sponsors ở gói Hobby ($29/tháng) trở lên. Nhóm tài trợ sẽ nhận được:

- Tài liệu AI Skills đầy đủ kèm các prompt chi tiết
- Chiến lược marketing thực tế dành cho công cụ lập trình
- Kịch bản phát hành sản phẩm (launch playbooks)
- Khung bài bản để xây dựng cộng đồng
- Mẫu tiếp thị nội dung (content marketing templates)
- Các kỹ thuật tăng trưởng nhanh (growth hacking techniques)

[Become a Sponsor](https://github.com/sponsors/khuepm) để mở khóa các tài nguyên này và tăng tốc phát triển với sự hỗ trợ của AI.
