# Requirements Document — `governed-mcp-parity` (v2.8.0 · E04)

> Status: **spec, chưa có code**. Chờ phản biện của implementer trong `review-log.md`.
> Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E04, §3.2, §3.4 · `decisions.md` D3, D4, D9, D14,
> D16 · `agent-operability-contract.md` · backlog B70, B352, B354.
> Cây nguồn khảo sát: ứng viên v2.7.0 tại `74cc5ce` (PR 1348, chưa merge). Mọi `file:line` trong ba
> file của spec này là theo commit đó.
> Số đặt chỗ: migration **không** (không cần), Setup Impact `620–629`, backlog `B370–B379`.
> Phương pháp: đọc code, **không chạy** test hay app (checkout không có `node_modules`). Điều gì chưa
> mở code để kiểm được ghi **[Giả định]**.

## Introduction

`@lumibase/mcp-server` (stdio) đăng ký 93 tool đổi trạng thái. 40 tool trong đó đi qua harness
(`POST /api/v1/mcp`: kill switch, autonomy L0–L4, HITL, `agent_runs` / `agent_tool_calls`); **53 tool
còn lại gọi REST thẳng**. REST vẫn kiểm RBAC và tenant, nên đây không phải lỗ phân quyền — nó là lỗ
**quản trị agent**: cùng một thao tác được quản trị qua HTTP MCP và không được quản trị qua stdio.
Ngoài ra, ở chế độ mặc định `auto`, cả 40 tool đã governed cũng lặng lẽ rơi về REST khi site tắt
`contentOs.mcp` (mặc định tắt), chỉ để lại một dòng trên stderr mà client MCP thường không hiển thị.

Epic này: (1) đưa cả 53 tool qua harness theo ba cụm giao độc lập, mỗi skill kiểm **đúng** các quyền
mà route REST của nó kiểm; (2) bỏ đường rơi về REST im lặng, có đường nâng cấp và một lối ra tường
minh; (3) thay tripwire dựa trên tên tool bằng một registry test dựa trên hành vi.

Nguyên tắc xuyên suốt: **skill mới không bao giờ yếu hơn route REST, và agent không tự nới cổng của
chính nó** (`agent-operability-contract.md` §2). Chặt hơn REST thì được, và được ghi rõ.

### Điều chỉnh so với portfolio

| Portfolio §E04 nói | Code tại `74cc5ce` | Hệ quả cho spec |
|---|---|---|
| 53 bypass = 49 chưa có skill + 4 contract hẹp; 39 governed | 53 bypass = **48** `no-skill` + **5** `contract-narrower-than-tool`; **41** binding governed (40 mutation + `get_user_answer` chỉ đọc) — `packages/mcp-server/src/governed.ts:57-131,140-194`, chốt bởi `S16` (`__tests__/g2-transport-contract-repro.test.ts:369-392`) | Tổng 53 không đổi nhưng thành phần đổi: `update_flow` (E06) có skill `updateFlow` đòi `baseUpdatedAt` mà tool chưa gửi; hai tool feature-lifecycle (E01) thêm vào nhóm governed |
| Cụm: media/files, translations/TM, pages/releases, presets, users nâng cao, webhooks/CDC | Webhooks (3 tool), translations (3), users (3), teams (4/5) **đã governed**. Pages **không có** tool ghi nào trên stdio. Khối lớn nhất chưa governed là **mặt phẳng phân quyền: 18 tool** (role/policy/permission/binding/API-key binding/import) | Cụm trong spec này chia theo rủi ro thật, không theo danh sách của portfolio (design §3) |
| Fallback ở `governed.ts:253-272,396-417` | Chế độ: `governed.ts:258-279`; probe + cảnh báo stderr: `:354-388`; trả `undefined` để handler REST chạy: `:403,423`; nơi ghép fallback: `tools/index.ts:99-101` | Trích dẫn trong design dùng số dòng mới |
| "49 skill mới + contract … đụng `ai-harness.ts` và `skills.ts` nhiều nhất" | Từ v2.7.0 skill mới nằm ở file module riêng với **một dòng đăng ký** (`ai-harness.ts:2716-2741`, mẫu `modules/forms/agent-tools.ts`) | E04 thêm đúng một dòng `Object.assign` vào `ai-harness.ts`; không sửa nội bộ gate |
| "không còn tool ghi nào vòng qua autonomy/HITL/kill switch" | Governance của stdio là thuộc tính của **gói client**: token vẫn gọi REST trực tiếp được | Mục tiêu được phát biểu lại trung thực ở Requirement 9; cưỡng chế phía server là B372, ngoài phạm vi |

## Glossary

- **Mutation tool**: tool stdio mà handler của nó có thể phát một request REST không phải `GET` và
  không khớp `READ_ONLY_POST_PATHS` (`packages/mcp-server/src/client.ts:53-63`), hoặc là tool
  harness-only có skill ghi. Đây là định nghĩa **theo hành vi**; `isMutationTool`
  (`governed.ts:212-235`) là xấp xỉ theo tên và phải khớp với nó (Requirement 8).
- **Operation**: một dòng trong bảng khai báo `GOVERNED_OPERATIONS` (design §4): tên skill, tên tool
  stdio, route REST, schema đầu vào, **gate**, **class**, `reversible`.
- **Gate**: phép kiểm quyền của route REST tương ứng, khai báo thành dữ liệu (`site-admin`,
  `schema`, `permission`, `owner-or-admin`, `user-principal`; design §4.2).
- **Class**: mức quản trị của một operation, đúng ba giá trị:
  - `human-only` — luôn park, chỉ **Local human decider** duyệt (định nghĩa ở
    `.kiro/specs/approval-integrity/requirements.md` Glossary), trần L2.
  - `approval` — park ở ≤ L3, chạy thẳng ở L4; agent reviewer được duyệt khi `agentReview` bật.
  - `autonomous-capable` — ghi thường: bị từ chối ở L0, thành đề xuất chờ người ở L1, chạy ở L2+
    trong ngân sách ghi (`ai-harness.ts:3824-3850`; mặc định của resolver cho capability an toàn là L2).
- **Requester**: principal đã gọi tool. **Decider**: principal quyết định approval.
- **Governance khả dụng**: `tools/list` trên `POST /api/v1/mcp` trả lời được cho site đang gọi (hôm
  nay là phép probe ở `governed.ts:354-388`).
- **Fallback F1**: tool đã có binding nhưng governance không khả dụng → handler REST chạy.
  **Fallback F2**: mutation tool không có binding → handler REST luôn chạy ở chế độ `auto`.

## Requirements

### Requirement 1 — Kiểm kê lại và bảng khai báo operation (slice 0)

**User Story:** Là người review, tôi muốn một bảng duy nhất nói mỗi mutation tool đi đường nào, kiểm
quyền gì và thuộc class nào, để không phải dò 24 file tool.

1. THE repo SHALL có một bảng `GOVERNED_OPERATIONS` trong `@lumibase/contracts` mà mỗi phần tử khai
   đủ: `skill`, `tool`, `cluster`, `rest`, `input` (Zod `.strict()`), `gate`, `class`, `reversible`,
   `description`. `gate` và `class` **không có giá trị mặc định**: thiếu thì không biên dịch được.
2. THE bảng SHALL là nguồn duy nhất cho: binding stdio → skill, schema chuẩn của skill
   (`AgentToolSchemas`), `humanOnly` / `dangerous` của `SkillDefinition`, và bảng class trong docs.
   Không nơi nào khác được chép lại class của một operation.
3. WHEN một operation được khai `autonomous-capable` nhưng tên skill bắt đầu bằng `delete` hoặc gate
   của nó là `schema` với capability ghi, THE bộ kiểm lúc nạp module SHALL ném lỗi
   (`isControlPlaneSkill`, `apps/cms/src/services/ai-harness.ts:432-445`, sẽ coi nó là control-plane
   bất kể khai báo; khai báo không được nói dối về hành vi).
4. THE test SHALL khẳng định với **mọi** operation: class khai báo = class hiệu lực tính từ
   `isControlPlaneSkill` và `isHumanOnlySkill` trên `SkillDefinition` đã dựng.
5. THE `requiredCapabilities` dựng cho mỗi operation SHALL chứa ít nhất một capability có hậu tố
   `:create|:update|:delete|:write`, để cổng ghi theo autonomy và ngân sách ghi (`isWriteSkill`,
   `ai-harness.ts:415-420`) áp dụng cho nó. Một operation không có capability ghi sẽ lọt qua cả hai
   cổng; test khẳng định điều này với mọi operation.
6. Việc đổi class của một operation SHALL là thay đổi **một dòng** trong bảng cộng một dòng trong
   file golden class (design §4.4); không cần sửa handler, harness hay gói stdio.

### Requirement 2 — Skill không yếu hơn route REST

**User Story:** Là owner của site, tôi muốn một agent không làm được qua skill điều mà principal của
nó không làm được qua REST.

1. WHEN một operation skill được gọi, THE harness path SHALL kiểm gate của operation đó cho
   **Requester** trước khi tạo approval (`precheck`) và **một lần nữa** trước khi handler chạy.
2. IF gate từ chối, THEN kết quả SHALL là `denied` với mã `FORBIDDEN`, không có approval nào được
   tạo, và không có side effect.
3. WHEN một approval của operation skill được thực thi, THE gate SHALL được kiểm với quyền **hiện
   tại** của Requester (không phải của Decider, không phải ảnh chụp lúc park). Requester đã mất quyền
   thì approval kết thúc `denied` / `FORBIDDEN` và không chạy.
4. THE handler của mỗi operation SHALL gọi **cùng một hàm service** mà route REST gọi cho thao tác
   đó. Ở route đang viết logic ngay trong handler, logic đó SHALL được chuyển nguyên vẹn vào một hàm
   service dùng chung trước khi skill được thêm (design §5.3); không viết lại lần hai.
5. Mọi phép từ chối nghiệp vụ mà route REST có (ví dụ: nâng quyền vai trò public, policy managed,
   báo cáo xung đột, quy tắc uỷ quyền khi gán vai trò) SHALL áp dụng y hệt qua skill và trả cùng mã
   lỗi.
6. Một principal thuộc site A SHALL NOT đọc hay đổi được tài nguyên của site B qua bất kỳ operation
   skill nào; mọi truy vấn trong hàm service giữ `site_id` của request.
7. THE operation skill SHALL chỉ chạy trên đường có ngữ cảnh request: endpoint MCP và đường thực thi
   approval. Trên đường khác (worker hàng đợi, reconciler) nó trả `NOT_CONFIGURED` và không ghi gì.
8. Với mỗi operation, một **parity test** chạy trên Postgres thật SHALL gọi cả route REST lẫn skill
   bằng cùng một bộ principal và khẳng định: principal nào REST từ chối thì skill cũng từ chối
   (ma trận ở design §6). Test được kiểm bằng đột biến: bỏ phép kiểm gate thì test đỏ.

### Requirement 3 — Agent không tự nới cổng của mình

1. Operation có `class: 'human-only'` SHALL chỉ được **Local human decider** duyệt; API key, OAuth
   token, phiên impersonation, agent reviewer và JWT của external issuer bị từ chối với mã hiện có
   của E02 (`approval-integrity` Requirement 1).
2. Không setting, flag, biến môi trường hay dòng `agent_tools` nào SHALL đổi được class của một
   operation lúc chạy; chỉ code đổi được (giữ đúng tính chất ở
   `apps/cms/src/services/approval-human-only.ts:9-10`).
3. Mọi operation thuộc mặt phẳng phân quyền (cụm A) SHALL mặc định là `human-only`.
4. Operation skill SHALL NOT nhận tham số nào chọn principal thực thi, bỏ qua approval, hay đổi site.
5. Operation skill SHALL NOT được đưa cho Copilot hay agent trong CMS ở v2.8.0 (xem O-4); chúng chỉ
   được quảng bá trên `tools/list` của endpoint MCP, cho principal qua được gate.

### Requirement 4 — Cụm A: mặt phẳng phân quyền (18 tool)

1. THE 18 tool ở design §2 bảng A SHALL đi qua harness với gate `site-admin` và class `human-only`.
2. `create_role` và `create_policy` SHALL nhận đủ các thuộc tính tool đang quảng bá (`systemKey`;
   `enforceTfa`, `ipAllow`, `ipDeny`, `validFrom`, `validUntil`) bằng cách **mở rộng** schema chuẩn và
   để handler chuyển chúng xuống service. Không thu hẹp schema quảng bá.
3. `apply_access_import` SHALL park với toàn bộ manifest trong approval, và approval hiển thị kết quả
   dry-run tính lúc park (số role/policy/binding thêm, đổi, xoá).
4. WHEN một thao tác cụm A thực thi xong, THE permission version của site SHALL được bump đúng như
   route REST làm.

### Requirement 5 — Cụm B: schema, dữ liệu và hệ thống (19 tool)

1. THE 19 tool ở design §2 bảng B SHALL đi qua harness với gate và class ghi trong bảng đó.
2. `create_collection` SHALL nhận đủ thuộc tính tool đang quảng bá bằng cách mở rộng schema chuẩn;
   B91 (mô tả Copilot hứa `description`) được đóng cùng lúc.
3. `update_flow` SHALL gửi `baseUpdatedAt`: tool stdio thêm tham số bắt buộc này. Đây là thay đổi
   **breaking** của một tool và phải có trong CHANGELOG và upgrade note.
4. `cdc_subscription_replay` SHALL chuyển `cursor` xuống service qua schema chuẩn đã mở rộng.
5. `restore_backup`, `apply_schema`, `delete_media` và `publish_extension` SHALL có
   `reversible: false` và class `human-only`.

### Requirement 6 — Cụm C: biên tập và vận hành nội dung (16 tool)

1. THE 16 tool ở design §2 bảng C SHALL đi qua harness với gate và class ghi trong bảng đó.
2. `publish_release` và `approve_content` SHALL thuộc class `approval` trở lên: chúng đưa nội dung ra
   công khai và phải đi qua cùng thang tin cậy như một lần publish item (#578).
3. `translate_text` SHALL bị tính vào ngân sách sinh nội dung của site đúng như route REST tính.
4. `create_share` / `revoke_share` SHALL giữ quy tắc "chỉ user principal" của route: Requester là
   API key thì `FORBIDDEN`.

### Requirement 7 — Bỏ fallback im lặng của `auto`

1. THE chế độ mặc định SHALL không bao giờ chạy handler REST cho một tool đã có binding (bỏ F1).
   WHEN governance không khả dụng cho site đang gọi, THE tool SHALL trả lỗi
   `GOVERNANCE_UNAVAILABLE`, `isError: true`, không có request ghi nào được phát.
2. THE thông báo `GOVERNANCE_UNAVAILABLE` SHALL nêu: tên tool, site, lý do đo được (`MCP_DISABLED`
   hay lỗi probe), và đúng hai cách xử lý: bật `content-os.mcp` cho site, hoặc đặt
   `LUMIBASE_MCP_GOVERNED=off`.
3. THE lối ra tường minh SHALL là `LUMIBASE_MCP_GOVERNED=off` (đã có). WHILE ở chế độ `off`, THE
   server SHALL in một banner trên stderr lúc khởi động và nêu trong `instructions` của `initialize`
   rằng mọi thao tác ghi không qua quản trị agent.
4. THE giá trị `auto` SHALL tiếp tục được chấp nhận và mang nghĩa mới ở mục 1; không thêm giá trị
   nào tái tạo fallback theo từng site (đã cân nhắc và loại, design §7.4).
5. WHILE còn tool trong `UNGOVERNED_MUTATIONS` (cụm chưa giao), THE chế độ `auto` SHALL vẫn cho
   chúng chạy REST (F2) và SHALL thêm vào kết quả một dòng nói rõ lời gọi không qua quản trị;
   chế độ `on` tiếp tục từ chối chúng (`UNGOVERNED_TOOL`).
6. WHEN `UNGOVERNED_MUTATIONS` rỗng, THE bảng đó, lý do `contract-narrower-than-tool` /
   `skill-weaker-than-rest` / `no-skill` và nhánh F2 SHALL bị xoá; `auto` và `on` khi đó cùng nghĩa.
7. THE probe SHALL không cache kết quả "không khả dụng" (giữ hành vi `governed.ts:388`), để site vừa
   bật `content-os.mcp` dùng được ngay không cần khởi động lại.
8. Lúc khởi động, IF site cấu hình sẵn có governance không khả dụng, THEN THE server SHALL in một
   dòng stderr báo trước rằng các tool ghi sẽ bị từ chối và cách xử lý.
9. CHANGELOG và docs (en + vi) SHALL có mục "Upgrade" mô tả thay đổi hành vi này.

### Requirement 8 — Registry test: không thêm được mutation tool mà thiếu quản trị

1. THE test SHALL xác định mutation tool **theo hành vi**: đăng ký toàn bộ tool với một client giả
   ghi lại `(method, path)`, gọi từng handler với tham số tổng hợp từ `inputSchema`, và coi là
   mutation mọi tool phát request không phải `GET` ngoài `READ_ONLY_POST_PATHS`.
2. IF một tool là mutation theo hành vi mà `isMutationTool(name)` trả `false`, THEN test SHALL đỏ
   (tên mới không lọt được qua regex; đây cũng là điều `LUMIBASE_READ_ONLY` dựa vào).
3. IF một mutation tool không có binding governed và không nằm trong `UNGOVERNED_MUTATIONS`, THEN
   test SHALL đỏ. Sau Requirement 7.6: mọi mutation tool phải có binding, không ngoại lệ.
4. IF một tool không tổng hợp được tham số, THEN nó phải nằm trong một danh sách ngoại lệ tường minh
   có lý do; tool không thuộc danh sách mà không gọi được làm test đỏ.
5. THE test SHALL khẳng định hai chiều giữa bảng operation và server: mọi `skill` trong bảng có
   `SkillDefinition` và schema chuẩn; mọi `tool` trong bảng được đăng ký trên stdio.
6. THE số đếm (governed, còn ungoverned theo lý do) SHALL được chốt trong test để mọi thay đổi hiện
   ra trong review, như `S16` hôm nay.

### Requirement 9 — Phạm vi bảo đảm được nói trung thực

1. Docs và README của `@lumibase/mcp-server` SHALL nói rõ: quản trị trên stdio là hành vi của gói
   client; một token ghi được qua REST vẫn ghi được qua REST. Ranh giới do server cưỡng chế là
   credential phạm vi agent (E03) và việc không cấp token ghi cho agent.
2. Epic SHALL mở một dòng backlog (B372) cho cưỡng chế phía server và không tự giải quyết nó.

### Requirement 10 — Hợp đồng "agent tự vận hành"

1. **Discover:** `GET /api/v1/agent/tools` và `tools/list` SHALL trả mỗi operation skill kèm
   `humanOnly` và class; một `feature.descriptor.ts` SHALL khai tính năng `governed-operations` cho
   feature catalog (D16).
2. **Preflight / Verify:** descriptor SHALL có một check chỉ đọc, kết quả máy đọc được, báo: site có
   `content-os.mcp` chưa, bao nhiêu operation đang bật/tắt trong tool registry, và có operation nào
   trong bảng thiếu `SkillDefinition` không.
3. **Enable / disable:** từng operation skill SHALL bật/tắt được theo site qua công tắc tool registry
   sẵn có; tắt thì lời gọi bị từ chối, không rơi về REST.
4. **Modify:** đổi class là thay đổi code (Requirement 1.5); không có đường runtime — có chủ ý.
5. **Upgrade / Roll back:** không migration. Roll back = hạ phiên bản gói stdio, hoặc
   `LUMIBASE_MCP_GOVERNED=off`; không dữ liệu nào bị mất. Approval đang chờ của một operation skill
   SHALL kết thúc `denied` có mã, không treo, khi skill không còn tồn tại.
6. Docs tính năng (en + vi) SHALL có mục **"Agent runbook"** đủ bảy dòng của hợp đồng.

## Mã lỗi

| Mã | Ở đâu | Khi nào | Mới? |
|---|---|---|---|
| `GOVERNANCE_UNAVAILABLE` | stdio, kết quả tool (`isError`) | Tool có binding, governance không khả dụng cho site, chế độ khác `off` | **mới** |
| `UNGOVERNED_TOOL` | stdio, kết quả tool (`isError`) | Mutation tool không có binding, chế độ `on` (hôm nay là văn bản không mã, `governed.ts:332-350`) | **mới** (gắn mã cho lời từ chối sẵn có) |
| `FORBIDDEN` | harness, `status: 'denied'` | Gate của operation từ chối Requester (lúc gọi hoặc lúc thực thi approval) | sẵn có |
| `NOT_CONFIGURED` | harness, `status: 'denied'` | Operation skill được gọi trên đường không có ngữ cảnh request | sẵn có (mẫu forms) |
| `CONTROL_PLANE_FORBIDDEN` | HTTP 403 từ `/api/v1/mcp` | Skill control-plane, principal không phải admin người (`routes/mcp.ts:337-356`) | sẵn có, không đổi |
| `MCP_DISABLED` | HTTP 404 từ `/api/v1/mcp` | Site tắt `content-os.mcp` (`routes/mcp.ts:154-159`) | sẵn có, không đổi |
| `VALIDATION` | harness, `status: 'denied'` | Tham số không khớp schema `.strict()` | sẵn có |
| `AUTONOMY_SHADOW` | harness, `status: 'denied'` | Agent ở L0 gọi skill ghi (`ai-harness.ts:3660-3668`) | sẵn có |
| mã của service | harness, `status: 'denied'` | Lỗi nghiệp vụ của hàm service dùng chung, giữ nguyên mã REST trả | sẵn có |

## Ngoài phạm vi

- Tool của E05 (experiments, audiences) và E10 (`diagnoseSite`): mỗi epic tự thêm ở file module của
  mình, một dòng đăng ký.
- Bề mặt cố ý không có trên stdio: realtime, upload nhị phân, GDPR admin, `triggerDeployment`
  (`packages/mcp-server/src/tools/deployments.ts:8-15`).
- Tool tổ chức (`org:*`): luôn đi qua endpoint governed, không có fallback
  (`governed.ts:447-456`).
- Quyết định B352 và B354: của owner. Spec chỉ làm cho class dễ đổi (Requirement 1.6).
- Cưỡng chế governance phía server cho REST (B372).
- Đưa operation skill cho Copilot / agent trong CMS (B373).
- Nới backstop admin của MCP cho API key (#472; xem design §8.3 và O-2).

## Quyết định còn mở (cho điều phối / owner)

| # | Câu hỏi | Đề xuất của research |
|---|---|---|
| O-1 | Bỏ F1 ngay trong v2.8.0 (site chưa bật `content-os.mcp` sẽ thấy tool ghi trên stdio bị từ chối sau khi nâng cấp gói), hay 2.8.0 chỉ cảnh báo trong kết quả và 2.9.0 mới từ chối? | Bỏ ngay trong 2.8.0, kèm upgrade note và banner khởi động; lối ra `off` là một biến môi trường |
| O-2 | Sau epic, API key (kể cả có policy admin) không gọi được skill control-plane qua governed path — đúng như 40 tool hôm nay. Với 53 tool mới, một số route REST vốn cho API key (ví dụ `PUT /collections/:name/schema`, `DELETE /media/:key`) sẽ **chỉ còn người admin** gọi được qua stdio ở chế độ mặc định. Chấp nhận? | Chấp nhận (chặt hơn REST là hướng an toàn); ai cần tự động hoá bằng API key dùng REST hoặc `off`. Ghi trong upgrade note |
| O-3 | Không thêm release flag cho epic (như D14 của E02): bề mặt mới được che bởi `content-os.mcp` sẵn có và công tắc từng tool. Lệch với dòng "Discover" của hợp đồng | Không thêm flag; khai `feature.descriptor.ts` để catalog vẫn thấy |
| O-4 | Operation skill có đưa cho Copilot / agent trong CMS không? | Không trong 2.8.0 (B373): mở 53 thao tác ghi cho mọi prompt bị nhiễm là một quyết định riêng |
| O-5 | Gate của skill cho release và quyết định biên tập (cụm C) đang đặt tạm là `site-admin` vì research chưa đọc hết hai service đó. Một ghi chú đã gửi riêng cho điều phối | Điều phối chốt gate trước khi cụm C bắt đầu; đổi là một dòng |
| O-6 | Class đề xuất cho `detach_*` / `remove_role_user` (thu hồi quyền) là `human-only` như phần còn lại của cụm A. Owner muốn `approval`? | Giữ `human-only`: thu hồi sai có thể khoá admin; đổi là một dòng |
| B352 | Sáu skill nguy hiểm sẵn có có vào nhóm human-only không | **Không quyết ở đây.** Sau slice 0, đổi là một dòng trong bảng (với skill sẵn có: một dòng trong `approval-human-only.ts` như hôm nay) |
| B354 | Ngữ cảnh quyền của lời gọi đã duyệt khi Requester không có principal | **Không quyết ở đây.** Operation skill tự fail-closed: không có Requester thì `FORBIDDEN` (design §5.2) |
