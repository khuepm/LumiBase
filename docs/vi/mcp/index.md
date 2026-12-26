---
version: 35
lastUpdated: 2026-12-26T21:47:45.910Z
sourceLang: en
codeVerified: 2026-12-26T21:47:45.910Z
codeVerifiedHash: 4fe105f4ba8d8a10
codeVerifiedClaims: 60
translatedFrom: en
sourceHash: 4fe105f4ba8d8a10
mtEngine: manual
syncStatus: human-translated
---

# Model Context Protocol (MCP) — LumiBase

> Nguồn docs tập trung cho năng lực MCP của LumiBase. Tài liệu này mô tả **hiện trạng thực tế** trong codebase (verify theo `apps/cms/src/routes/mcp.ts`, `apps/cms/src/services/mcp-service.ts`, `packages/mcp-server/`) và là nơi quay lại để phân tích việc ứng dụng MCP cho các tính năng tương lai.

## TL;DR

LumiBase phơi bày **hai bề mặt MCP**, các tool site có quản trị dùng cùng harness site với Agent API (bất biến "MCP parity", Property 14). Tool organization dùng harness organization và ranh giới phê duyệt của người dùng:

| Bề mặt | Transport | Vị trí | Dùng cho |
|---|---|---|---|
| **HTTP endpoint** | Streamable HTTP (JSON-RPC 2.0 qua POST, cùng luồng sự kiện SSE trên GET) | `POST /api/v1/mcp`, `GET /api/v1/mcp` (`apps/cms/src/routes/mcp.ts`) | MCP client từ xa; tool động từ tool registry; chịu mọi guard của harness |
| **Standalone server** | Stdio (stdin/stdout) | `packages/mcp-server/` (`bin: lumibase-mcp`) | Tích hợp editor cục bộ (Claude Code, Cursor, Windsurf); bộ tool CRUD cố định |

## 1. HTTP MCP endpoint — `POST /api/v1/mcp`

Nguồn: [`apps/cms/src/routes/mcp.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/mcp.ts), [`apps/cms/src/services/mcp-service.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/mcp-service.ts).

- **Transport:** Streamable HTTP — JSON-RPC 2.0 một request/một response trên `POST`. `GET` mở luồng sự kiện do server khởi tạo được mô tả ngay dưới đây; client không mở nó chỉ mất các notification.
- **Luồng sự kiện (#347, các revision legacy — client 2026-07-28 dùng `subscriptions/listen` bên dưới):** `GET /api/v1/mcp` (và `GET /api/v1/mcp/sites/<siteId>`) với `Accept: text/event-stream` mở nửa SSE do server khởi tạo của Streamable HTTP, sau cùng chuỗi auth và cùng flag `contentOs.mcp` như `POST`. Nó mang bốn notification:
  - `notifications/tools/list_changed` khi tool registry của site thay đổi — một override trong `agentTools` được bật, tắt hoặc sửa, một tool của extension được thêm hoặc gỡ. Vì vậy `initialize` báo `tools: { listChanged: true }` trên plane site.
  - `notifications/prompts/list_changed` (#345) khi danh sách prompt mà **chính người gọi này** được đưa ra thay đổi — một Site Skill được kích hoạt, lưu trữ, chia sẻ hoặc thôi chia sẻ qua `audience`, tên, mô tả hoặc `arguments` hiển thị trong danh sách bị sửa, một prompt của extension được thêm hoặc gỡ, hoặc người gọi có thêm hay mất một capability mà prompt yêu cầu. Nó theo đúng quy tắc mà `prompts/list` áp dụng (`mcpPromptCatalog` trong `apps/cms/src/services/mcp-prompts.ts`, kể cả thu hẹp theo scope OAuth), nên một prompt người gọi không được thấy không bao giờ làm nó thay đổi. Chỉ sửa thân prompt không phải là thay đổi danh sách: `prompts/get` đọc thân mới mỗi lần. Vì vậy `initialize` báo `prompts: { listChanged: true }` trên plane site.
  - `notifications/resources/list_changed` (#1363) khi danh sách resource mà **chính người gọi này** được đưa ra thay đổi — một collection được thêm, xoá hoặc đổi tên (mục `lumibase://…/collections/<name>/schema` của nó), một resource của extension được thêm hoặc gỡ, hoặc người gọi có thêm hay mất `schema:read`, `items:read` hoặc capability mà một resource của extension yêu cầu. Danh sách được dựng bằng cùng hàm với `resources/list` (`lumibaseResourceList` trong `apps/cms/src/services/mcp-resources.ts`) từ các collection của site, đọc trực tiếp chứ không qua harness để mỗi lần poll không ghi dòng audit nào; một người gọi mà harness sẽ từ chối vì lý do khác (tool `listCollections` bị tắt, kill switch) tệ nhất chỉ list lại vô ích — notification không mang tên nào. Thay đổi thân của một resource không phải là thay đổi danh sách. Vì vậy `initialize` báo `resources: { listChanged: true }` trên plane site.
  - `notifications/progress` cho một run sống lâu hơn lời gọi `tools/call` của nó. Gửi `_meta.progressToken` kèm lời gọi; khi kết quả là `pending_approval` (hoặc run vẫn đang chạy vì lý do khác), mọi lần đổi trạng thái sau đó của run — được duyệt và chạy, `succeeded`, `failed`, `cancelled` — đến kèm token đó, `message` là trạng thái và `_meta["lumibase/run"] = { runId, status, finishedAt? }`. `progress` là số mili giây từ lúc run bắt đầu đến lần đổi trạng thái, nên luôn tăng; trạng thái kết thúc còn mang `total` bằng `progress`. Chỉ principal đã thực hiện lời gọi nhận được nó. Token và khoá của principal đó được lưu trên run (`metrics.mcp` của `agentRuns`).

  **Câu chuyện Workers — luồng theo từng request đọc trạng thái trong database, không dùng realtime hub.** Mỗi luồng đang mở đọc lại fingerprint của registry và các run đã thay đổi của người gọi mỗi 5 giây rồi phát những gì đã đổi (`apps/cms/src/services/mcp-stream.ts`). Cách này được chọn thay cho Durable Object `SiteRoom` vì đẩy từ hub cần một cài đặt SSE thứ hai cho mỗi runtime, cần fan-out đa node trên Docker (hub in-process chưa có, nên luồng ở node này sẽ bỏ lỡ thay đổi đi qua node khác) và cần một event log riêng cho MCP để phát lại. Đọc trạng thái thì chạy như nhau trên Workers và trên bao nhiêu node Docker cũng được, thấy thay đổi đến từ bất kỳ đường nào, và không thêm bảng nào.

  **Nối lại.** Mọi sự kiện có `id`, và luồng chưa có gì để báo sẽ mở đầu bằng một sự kiện `cursor` có `id` và `data` rỗng (client mất kết nối trước notification đầu tiên vẫn nối lại được); lúc yên lặng sau đó chỉ gửi comment giữ kết nối. Id chính là con trỏ mà luồng đã tới (fingerprint của registry + fingerprint của danh sách prompt + fingerprint của danh sách resource + mốc cao nhất của run, `3-…`; id được cấp trước khi danh sách prompt hoặc resource được theo dõi (`1-…`, `2-…`) vẫn nối lại được, và lấy danh sách prompt hoặc resource hiện tại làm mốc). Kết nối lại với `Last-Event-ID` sẽ tiếp tục từ đó: thay đổi registry hay lần đổi trạng thái run xảy ra lúc mất kết nối được báo khi nối lại. Các trạng thái trung gian không được phát lại — hai lần đổi registry báo một lần, một run báo trạng thái hiện tại — và không mất gì, vì cả hai notification đều có nghĩa "hãy đọc lại". Id bị thiếu, sai định dạng, ở tương lai hoặc cũ hơn 24 giờ sẽ bắt đầu một luồng mới. Id là đầu vào không tin cậy: nó chỉ chọn notification nào của chính người gọi được gửi lại.

  **Giới hạn.** Độ trễ là chu kỳ poll 5 giây. Luồng tự đóng sau 5 phút và client nối lại bằng `Last-Event-ID` (`retry:` cho biết khi nào); đó cũng là thời gian dài nhất một luồng còn sống sau khi token bị thu hồi. Mỗi luồng đang mở tốn bốn lượt đọc nhỏ mỗi chu kỳ. Mỗi lần poll gửi tối đa 100 lần đổi trạng thái run. Thay đổi nội dung không được đẩy (dùng `cdc_events_read`), thân của một resource không thông báo thay đổi (chỉ danh sách thông báo), và không request nào được gửi tới client. Thiếu `Accept: text/event-stream` thì trả `406 NOT_ACCEPTABLE`; organization key nhận `405 METHOD_NOT_ALLOWED` (plane organization không có luồng và giữ `listChanged: false`). Server stdio không dùng luồng này.
- **Protocol versions — dual-era:** endpoint nói revision hiện hành **`2026-07-28`** và các revision legacy `2025-06-18` (mặc định của `initialize`) và `2025-03-26`, trên cùng một URL (`apps/cms/src/services/mcp-protocol.ts`).
  - **Modern (`2026-07-28`):** không có `initialize`, không có session. Mỗi request mang `_meta["io.modelcontextprotocol/protocolVersion"]` và các header `MCP-Protocol-Version`, `Mcp-Method` và, với `tools/call`, `resources/read` và `prompts/get`, `Mcp-Name` (tên tool hoặc prompt, hoặc URI của resource; chấp nhận `=?base64?…?=`). Header thiếu hoặc không bằng body là `400` với JSON-RPC `-32020` (`HeaderMismatch`), được kiểm trước khi bất cứ thứ gì đọc request; header `MCP-Protocol-Version: 2026-07-28` trên body không có `_meta` đó cũng là mismatch. Phiên bản `_meta` không biết là `400` với `-32022` và `data: { supported: ["2026-07-28"], requested }`; method không biết là `404` với `-32601`. Mọi result mang `resultType: "complete"` và `_meta["io.modelcontextprotocol/serverInfo"]`; `server/discover`, `tools/list`, `prompts/list`, `resources/list` và `resources/templates/list` thêm `ttlMs: 30000` (`60000` cho discover) và `cacheScope: "private"` — mọi danh sách phụ thuộc grant của người gọi — còn `resources/read` thêm `ttlMs: 0`. Revision này không phục vụ `ping`.
  - **Legacy:** request không có `_meta` đó được phục vụ y như trước, kể cả lỗi JSON-RPC trên HTTP `200`. `initialize` luôn chọn legacy.
  - Phân quyền giống nhau ở cả hai era: cùng port, harness, tập capability và backstop. `serverInfo = { name: 'lumibase-mcp', version: <release version> }` — phiên bản của package `@lumibase/cms`, được mỗi release tăng lên (`MCP_SERVER_INFO` trong `apps/cms/src/services/mcp-service.ts`). Server stdio báo phiên bản package của chính nó theo cùng cách.
- **Auth → capability:** Bearer token; capability set được **resolve từ RBAC bundle sống** của token (#472), không phải từ `auth.roles`. ⇒ một MCP client **không bao giờ làm được nhiều hơn** cùng token đó qua REST — và cũng không ít hơn, điều mà cách đọc `auth.roles` cũ làm sai (role id không bao giờ khớp `items:write`). Xem [`governed-tool-contract.md`](governed-tool-contract.md) mục 4.
- **OAuth 2.1 (#346):** endpoint còn là một OAuth protected resource cho MCP client được host. `401` mang `WWW-Authenticate: Bearer resource_metadata=…`; `/.well-known/oauth-protected-resource[/api/v1/mcp[/sites/<siteId>]]` (RFC 9728) liệt kê các trusted external issuer có `audience` chứa resource URI. Trên endpoint MCP, token external-issuer phải có resource URI trong `aud`; scope (`mcp:read`/`mcp:write`/`mcp:delete`/`mcp:admin`) chỉ thu hẹp capability set, và backstop `CONTROL_PLANE_FORBIDDEN` giữ nguyên. Endpoint theo site `POST /api/v1/mcp/sites/<siteId>` dành cho client không gửi được `X-Lumi-Site`. Xem [`../agent-setup/oauth-connector.md`](../agent-setup/oauth-connector.md).
- **Feature gate:** cờ per-site `contentOs.mcp` (mặc định **off**). Tắt → `404 MCP_DISABLED`. (`feature-flags.ts`).
- **Methods (JSON-RPC):**
  - `initialize` — thương lượng protocol version, trả `capabilities: { tools: { listChanged: true }, prompts: { listChanged: true }, resources: { listChanged: true } }` (plane organization không có `prompts` lẫn `resources`, và `tools.listChanged` của nó vẫn là `false`).
  - `server/discover` (chỉ modern) — `supportedVersions: ["2026-07-28"]` và cùng object `capabilities` như `initialize`, cộng thêm `resources.subscribe: true` trên plane site (đăng ký resource là một bộ lọc của `subscriptions/listen`, #1363).
  - `subscriptions/listen` (chỉ modern, #347) — thứ thay cho luồng `GET` trong revision 2026-07-28. Phản hồi của POST này là một luồng SSE (`text/event-stream`, `X-Accel-Buffering: no`): đầu tiên là `notifications/subscriptions/acknowledged` với tập con đã đồng ý của `params.notifications`, sau đó là `notifications/tools/list_changed`, `notifications/prompts/list_changed` và `notifications/resources/list_changed` — chỉ những loại client đã xin — mỗi notification mang `_meta["io.modelcontextprotocol/subscriptionId"]` bằng id của request. `toolsListChanged`, `promptsListChanged` và `resourcesListChanged` (#1363) được đáp ứng, `resourceSubscriptions` cũng vậy (#1363, `apps/cms/src/services/mcp-resource-watch.ts`): acknowledgement liệt kê các URI `lumibase://` được yêu cầu mà người gọi đọc được lúc subscription mở (tối đa 25; URI của site khác, URI mà người gọi thiếu capability của skill đọc, URI có tool đọc bị tắt cho site, hoặc dòng mà quyền của người gọi từ chối đều bị bỏ ra), và `notifications/resources/updated` với `params.uri` được gửi khi nội dung người gọi đọc được tại URI đó thay đổi. Mỗi lần poll đọc từng URI đang theo dõi bằng grant của người gọi, như `resources/read` (capability, công tắc tool của site, rồi `ItemService.detail` với row rule và field mask, hoặc lượt đọc schema hay constitution), nhưng không qua harness nên không ghi agent run nào; fingerprint lấy trên kết quả của lượt đọc đó, nên thay đổi ở một field bị mask với người gọi, hoặc ở một dòng họ không đọc được, không bao giờ được báo. Resource không còn đọc được (bị xoá, bị thu hồi quyền, tool bị tắt) sẽ im lặng. `resources/subscribe` / `resources/unsubscribe` kiểu legacy không được phục vụ (`-32601`) và `initialize` không báo `resources.subscribe`: revision 2026-07-28 đã thay chúng bằng bộ lọc này, và chúng cần một session mà endpoint stateless này không giữ. Thay đổi được phát hiện y như trên luồng legacy (cùng fingerprint, `createMcpListenStream` trong `apps/cms/src/services/mcp-stream.ts`); lúc yên lặng luồng gửi comment `:`; sau 5 phút server kết thúc subscription bằng result của request `{ resultType: "complete", _meta: { subscriptionId } }` và client mở subscription mới. Không có event id và không có `Last-Event-ID`, đúng như revision yêu cầu, và tiến độ run không được gửi trên luồng này (revision chỉ gửi progress trên luồng của chính request đó, mà run bị treo chờ duyệt sống lâu hơn `tools/call` của nó). Cùng chuỗi auth, cờ `contentOs.mcp` và kiểm tra principal như luồng `GET`; plane organization trả `404` / `-32601`.
  - `ping` (chỉ legacy).
  - `tools/list` — liệt kê tool **đang enabled** từ `ToolRegistryService`; inputSchema suy ra từ schema canonical trong `@lumibase/contracts` (chỉ skill chưa có schema mới rơi về `{ type: 'object' }`). Mỗi tool còn có `title` (tên dễ đọc) và `annotations` (`readOnlyHint`, `destructiveHint`) suy từ registry (`toolAnnotations` trong `apps/cms/src/services/mcp-service.ts`): read-only chỉ khi tool `safe` và mọi capability đều là `:read`; destructive khi `riskPolicy` là `dangerous`. Đây chỉ là gợi ý cho client (#346), không phải đầu vào phân quyền.
  - `tools/call` — chạy qua `AISecureHarness.execute(skillName, args, capabilities, contextMessage)`. Kết quả bọc `{ content, structuredContent, isError }`.
  - `prompts/list`, `prompts/get` — các [Site Skills](../features/site-skills.md) đang `active` của site; `name` là slug, thân trả về dưới dạng một user message. Principal được resolve thành control-plane admin của site (`grant.allowed && grant.controlPlaneAdmin` trong `routes/mcp.ts`) được đưa ra mọi skill khớp; `surfaces`/`requiredCapabilities` của từng skill vẫn lọc thêm. Member không phải admin hay site API key chỉ được đưa ra các skill mà admin đã chia sẻ bằng `audience: capability` (chỉ MCP, ít nhất một capability bắt buộc) và chỉ khi đang có mọi capability skill yêu cầu — nếu không thì `prompts/list` của họ rỗng. Prompt không tồn tại và prompt không được phép thấy trả lời giống hệt nhau. Prompt template (#345): skill có thể khai báo `arguments`; `prompts/list` liệt kê chúng và `prompts/get` validate `arguments` của client theo khai báo trước khi nội suy `{{name}}` — đối số không khai báo, bị thiếu, không phải chuỗi hoặc quá dài là `-32602` và không có gì được render (`renderSkillPrompt` trong `apps/cms/src/services/site-skill-service.ts`). Bộ khởi đầu cho các vai trò Planner, Writer, Translator, SEO và FactChecker được cài ở dạng draft bằng `POST /api/v1/agent/skills/starters`. Xem [Site Skills → Prompt template](../features/site-skills.md#prompt-template).
  - `resources/list`, `resources/read`, `resources/templates/list` (#344) — nội dung và schema của site dưới dạng ngữ cảnh có địa chỉ, JSON (`application/json`):

    | URI | Skill phục vụ | Capability |
    |---|---|---|
    | `lumibase://{siteId}/collections/{name}/schema` | `getCollection` — định nghĩa collection và các field | `schema:read` |
    | `lumibase://{siteId}/items/{collection}/{id}` | `getItem` — một item, đã che field theo permission bundle của caller | `items:read` |
    | `lumibase://{siteId}/constitution/active` | `getActiveConstitution` — `id`, `version`, `hash`, `activatedAt` của constitution đang active (`{ "active": null }` khi chưa có); không bao giờ trả evaluator | `items:read` |

    Đọc resource là một lượt đọc có quản trị, không phải đường dữ liệu thứ hai: `governedResources` trong `apps/cms/src/services/mcp-resources.ts` ánh xạ URI sang skill ở trên và route chuyển nó cho `AISecureHarness.execute` — đúng lời gọi mà `tools/call` thực hiện. Vì vậy nó chịu cùng capability floor (và việc thu hẹp theo OAuth scope, kể cả step-up `insufficient_scope`), kill switch và công tắc tool theo site (tắt `getItem` trong `agentTools` thì resource item cũng tắt), và được ghi vào `agentToolCalls`. Nội dung text của resource chính là `data` trong quyết định của skill đó. `{siteId}` phải là site mà token gắn với; URI nêu site khác không bao giờ tới harness. Lượt đọc mà harness không thực thi, đối tượng không tồn tại và URI sai định dạng đều trả cùng một lỗi `-32602 Unknown resource`, nên caller không dò được thứ mình không được đọc. `resources/list` liệt kê một resource schema cho mỗi collection (caller có `schema:read`) cùng constitution đang active (`items:read`); item không được liệt kê — hãy định địa chỉ qua template. `resources/templates/list` trả ba template, trừ những template caller không có capability. Không có subscription (không cung cấp `resources/subscribe`).
  - Extension (#715): extension đã bật và được cấp `mcp:prompts` thêm prompt tĩnh `ext:<key>:<name>` (cho caller có capability của prompt, mặc định `items:read`, không cần admin; `_meta['lumibase/extension']` thay cho provenance site skill); được cấp `mcp:resources` thì resource tĩnh của nó được thêm vào `resources/list` và `resources/read` (URI `lumibase-ext://<key>/<name>`). Tool của extension (`ext_<key>__<tool>`, cần `mcp:tools`) đi qua harness như external-action tool. Xem [Extension System §10](../features/extensions-system.md).
  - Server stdio (`packages/mcp-server`, `src/tools/prompts.ts`) chuyển tiếp các prompt này (#712): khi khởi động nó liệt kê chúng từ endpoint này bằng token của chính nó và chuyển tiếp từng `prompts/get` về đây, nên các quy tắc ở trên áp dụng nguyên vẹn. Không áp dụng ở chế độ ops-only hoặc với organization token không gắn với một site; khởi động lại để nhận các skill mới được kích hoạt.
  - `notifications/initialized`, `notifications/cancelled` → trả `null` ⇒ HTTP `202 Accepted` không body.
- **Mapping quyết định → kết quả tool** (bất biến quan trọng):
  - `executed` → `isError: false`, data trong `structuredContent`.
  - `pending_approval` → `isError: false`, **`approvalId` nằm trong `structuredContent`**, KHÔNG phải lỗi protocol.
  - `waiting_user` (tool `askUser`, #710) → `isError: false`, **`questionId` nằm trong `structuredContent`**; run đỗ tới khi một người trả lời, KHÔNG phải lỗi protocol.
  - `denied` → `isError: true`.
  - Lỗi protocol chỉ dùng cho lỗi JSON-RPC thật: `-32700` parse, `-32600` invalid request, `-32601` method not found, `-32602` invalid params.
- **Guards kế thừa từ harness** (zero logic MCP riêng): kill switch, capability, autonomy (L0–L4), constitution pin, load guard, veto window. Xem [`docs/en/features/agent-harness-layer.md`](../features/agent-harness-layer.md).

### Tool registry (động)

Nguồn: [`apps/cms/src/services/tool-registry-service.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/tool-registry-service.ts), bảng `agentTools` (`packages/database/src/schema/ai.ts`).

- Registry **gộp** core skills (từ harness `CORE_SKILLS`) + override DB (`agentTools` per-site).
- Mỗi `AgentToolDefinition` có: `inputSchema`, `outputSchema`, `riskPolicy.level` (`safe | review_required | dangerous | blocked`), `rateLimit` (per-minute, per-run), `enabled`, `owner` (`core | db | …`), `extensionId?`.
- `coreTool()` đặt `risk = dangerous` nếu skill mutate schema hoặc bắt đầu bằng `delete`.
- `evaluatePolicy(tool, runId)` kiểm tra enabled/blocked + rate limit.
- Audit: `agentToolCalls` (input/output/error/status/approvalId/cost/latency); approvals: `agentApprovals`.


## 2. Standalone MCP server — `@lumibase/mcp-server`

Nguồn: [`packages/mcp-server/`](https://github.com/khuepm/lumibase/tree/main/packages/mcp-server) (dựng trên `@modelcontextprotocol/sdk`; version lấy ở `package.json` của chính package — không pin lại ở đây để tránh thêm một chỗ trôi lệch).

- **Transport:** Stdio (`StdioServerTransport`). Dành cho tích hợp editor cục bộ.
- **Entry:** `packages/mcp-server/src/index.ts` — `new McpServer({ name: 'lumibase', ... })`, đăng ký collection/field/item tools, `connect(StdioServerTransport)`.
- **Client:** `LumiBaseClient` — HTTP tới `/api/v1` với Bearer token + site header.
- **Config:** [`docs/en/agent-setup/mcp-config.json`](https://docs.lumibase.dev/en/agent-setup/mcp-config.json) — env `LUMIBASE_URL`, `LUMIBASE_SITE_ID`, `LUMIBASE_TOKEN`.
- **Thông tin xác thực nào dùng được tool nào:** API key (`lbk_`) tới được nội dung, tệp, tìm kiếm và các route phân phối khác mà policy của nó cho phép, nhưng không tới được các route quản trị của Studio (`STUDIO_ACCESS_PATH_PREFIXES` trong `apps/cms/src/middleware/studio-access.ts`). Các tool dựa trên những route đó (collection và field, relation, role và policy, setting, preset, webhook, extension) trả `403 APP_ACCESS_DENIED` cho key của site, bất kể role. Với các tool này, đặt `LUMIBASE_TOKEN` là token phiên của một người dùng có role được vào Studio, hoặc dùng endpoint HTTP ở mục 1, nơi các tool schema có quản trị (`listCollections`, `getCollection`, `listRelations`, …) chấp nhận key của site. Đọc dữ liệu quản trị (thành viên, role và policy, API key, setting, webhook, bản dịch, extension, flow, team, CDC) thì trên endpoint đó cũng cần phiên của một site admin hoặc organization key.
- **Studio:** trang *Data model → Set up MCP for your IDE* (`/data-model/mcp-setup`) tạo API key riêng gắn role, sinh config cho Cursor/Claude Desktop/VS Code, và có mục **Try these prompts** — prompt mẫu copy được, chia nhóm Explore/Content/Schema/Operations, gắn nhãn `Read-only`/`Writes data`/`Admin role`, có bản tiếng Anh và tiếng Việt (nút chuyển ngôn ngữ, mặc định theo ngôn ngữ giao diện Studio). Danh sách ở [`apps/studio/src/modules/data-model/mcp-prompts.ts`](https://github.com/khuepm/lumibase/blob/main/apps/studio/src/modules/data-model/mcp-prompts.ts); mỗi prompt khai các tool nó dùng và test đối chiếu với tool mà server thật sự đăng ký.

### Thông tin xác thực organization (ADR-013)

Ví dụ key organization không ghim site. Mẫu chỉ đọc; đặt `LUMIBASE_READ_ONLY=false` để yêu cầu ghi, bật MCP organization trong Settings và duyệt yêu cầu bằng tài khoản người dùng.

```json
{
  "mcpServers": {
    "lumibase-organization": {
      "command": "npx",
      "args": [
        "-y",
        "@lumibase/mcp-server"
      ],
      "env": {
        "LUMIBASE_URL": "http://localhost:1989",
        "LUMIBASE_TOKEN": "lbo_<organization-key>",
        "LUMIBASE_READ_ONLY": "true"
      }
    }
  }
}
```



Đặt `LUMIBASE_READ_ONLY=true` để chỉ công bố tool có annotation chỉ đọc. Ở chế độ này client cũng từ chối mọi request không phải GET, trừ một danh sách cố định endpoint xem trước/truy vấn (diff schema, tra cứu translation memory, panel insight, kiểm tra quyền và truy cập, compile intent), nên một tool không thể ghi dù tên của nó trông như chỉ đọc. Với key `lbk_`, `LUMIBASE_SITE_ID` vẫn bắt buộc và danh sách tool site hiện có không đổi. Với key `lbo_`, bỏ site để có tám tool organization (`get_organization`, `list_sites`, `create_site`, `delete_site`, `transfer_site`, `list_org_members`, `invite_org_member`, `create_org_key`) cùng các tool site bắt buộc truyền đối số `site`. Ghim một site sẽ công bố các tool site cũ và hai tool đọc organization đầu tiên. Các lời gọi song song không dùng chung header site.

Tool ghi organization luôn đi qua HTTP endpoint có quản trị, kể cả khi `LUMIBASE_MCP_GOVERNED=off`; không fallback sang REST. Bật setting organization `contentOs.mcp.allowOrganizationTools`; biến toàn cục `LUMIBASE_MCP_ORG_TOOLS=off` có quyền tắt ưu tiên. Mọi thay đổi organization đều chờ người duyệt. Đối số `confirm` chỉ xác nhận ý định, không thay thế phê duyệt. Owner/admin đọc `/api/v1/orgs/:orgId/approvals`, mở `/:approvalId`, rồi gửi `{"decision":"approved"}` hoặc `{"decision":"rejected"}` tới `/:approvalId/decide`. Thao tác dành riêng cho owner vẫn cần owner; chuyển site cần cùng một người là owner ở cả hai organization. API key không được duyệt hay đọc biên nhận. Token organization mới chỉ hiện trong biên nhận dành cho người duyệt. Quyền hiện tại của bên yêu cầu được kiểm tra lại khi duyệt; thao tác và biên nhận được commit nguyên tử. Approval organization có cha organization thật (migration `0025`), kể cả organization không có site.

### Tool cố định (CRUD + insights read-only)

| Nhóm | Tools |
|---|---|
| Collections (7) | `list_collections`, `get_collection`, `create_collection`, `update_collection`, `delete_collection`, `diff_schema`, `apply_schema` |
| Fields (3) | `list_fields`, `upsert_field`, `delete_field` |
| Items (5) | `list_items`, `get_item`, `create_item`, `update_item`, `delete_item` |
| Insights (5, read-only) | `list_dashboards`, `get_dashboard`, `list_dashboard_panels`, `run_panel`, `query_insights` |
| Editorial (4) | `list_reviews`, `submit_review`, `approve_content`, `reject_content` |
| Releases (6) | `list_releases`, `get_release`, `create_release`, `update_release`, `publish_release`, `delete_release` |
| Deployments (4, read-only) | `list_deployment_targets`, `list_deployments`, `get_deployment`, `get_deployment_logs` |
| Shares (2) | `create_share`, `revoke_share` |
| TM / presets / misc | `list_tm`/`lookup_tm`/`translate_text`/`upsert_tm`/`update_tm`/`delete_tm`, `get_effective_preset`, `list_preset_bookmarks`, `list_transform_presets`, `get_flow_run`, `get_site` |

> **Insights (Sóng 1 — [`mcp-application-analysis.md`](mcp-application-analysis.md)):** nhóm read-only cho phép agent "hỏi số liệu" — chạy panel đã lưu hoặc query aggregate ad-hoc (`query_insights`, tool giá trị nhất). Không mutate, mang quyền đọc của token, không vào HITL; aggregation được whitelist field + cap giới hạn server-side bởi `InsightsService`. Bảng trên minh hoạ các nhóm chính; nguồn chân lý là [`packages/mcp-server/src/tools/`](https://github.com/khuepm/lumibase/tree/main/packages/mcp-server/src/tools).

### Cố ý KHÔNG đưa lên MCP (loại trừ có chủ đích)

Không phải bỏ sót — mỗi mục có lý do:

| Bề mặt | Vì sao loại trừ |
|---|---|
| `/realtime` (SSE/WS) | Luồng sự kiện MCP chỉ mang thay đổi danh sách tool và tiến độ run, không bao giờ mang sự kiện nội dung. Agent dùng `cdc_events_read` để poll. |
| Signed media delivery URL | URL đã ký dựng ở edge bằng server secret; không có REST endpoint trả URL. `/files/presigned-url` chỉ cho upload. |
| Binary `/files`, `/uploads` | Up/download nhị phân stream ở edge — không hợp text tool. |
| Trigger deploy | Side-effect ra host ngoài → **dangerous**, chỉ ở governed skill `triggerDeployment` (HITL). Stdio chỉ có phần đọc. |
| `/admin/encryption`·`/admin/sar`·`/admin/erasure`·`/retention`·`/scim-tokens` | Security/GDPR/enterprise admin nhạy cảm — crypto/SSRF/PII logic ở REST, không passthrough. |
| `/auth`, `/me/*` | Auth/session + self-service của con người, không phải content-ops. |
| `/typegen`·`/domains`·`/integrations/git`·`/firebase-sync`·`/push` | Dev/infra tooling, giá trị agent thấp. |

## 2b. Content versions qua MCP (Sóng 2 — governed harness skills)

Versioning **không** nằm ở stdio server. Nó được phơi bày dưới dạng **governed skill** chảy qua `AISecureHarness` (`POST /api/v1/mcp` → `tools/list`/`tools/call`), vì `promoteVersion` ghi đè main và **bắt buộc qua HITL** — điều stdio passthrough không làm được.

| Skill | Capability | Risk | Ghi chú |
|---|---|---|---|
| `listVersions` | `items:read` | safe | Liệt kê nhánh version của item (kèm cờ `mainChanged`). |
| `compareVersion` | `items:read` | safe | So sánh nhánh với main (field-level changes). |
| `createVersion` | `items:write` | **dangerous** | Snapshot data hiện tại vào nhánh mới. |
| `updateVersion` | `items:write` | **dangerous** | Sửa draft/tên của nhánh. |
| `deleteVersion` | `items:write` | **dangerous** | Xoá nhánh (không đụng main); dangerous theo tiền tố `delete`. |
| `promoteVersion` | `items:write` | **dangerous** | Áp nhánh lên main qua `ItemService.patch` (ghi revision + invalidate cache), rồi xoá nhánh; trả `mainDiverged`. |

- **Nguồn:** handler ở [`apps/cms/src/services/ai-harness.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/ai-harness.ts) (`buildCoreSkills` → `ContentVersionService`); định nghĩa public ở [`packages/ai-skills/src/skills.ts`](https://github.com/khuepm/lumibase/blob/main/packages/ai-skills/src/skills.ts). Hai nơi **phải cùng key set** (test `governed-skills.test.ts`).
- **Risk:** `createVersion`/`updateVersion`/`promoteVersion` đặt cờ `dangerous`; `deleteVersion` dangerous nhờ tiền tố tên. `ToolRegistryService.coreTool` → `riskPolicy.level = 'dangerous'`, `approvalPolicy = 'before_execute'`.
- **`promoteVersion` không irreversible:** nó ghi một revision nên khôi phục được → **không** bị hard-cap L2 như schema drops; vẫn `dangerous` (HITL ở ≤L2 mặc định, cho tới khi role earn autonomy cao hơn).

## 3. Bất biến & ranh giới đã xác lập

- **MCP parity (Property 14):** quyết định `tools/call` khớp **byte-for-byte** với quyết định harness trực tiếp. Test: [`apps/cms/src/services/__tests__/mcp-parity.property.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-parity.property.test.ts).
- **Resource parity (#344):** `resources/read` trên URI `lumibase://` trả đúng data của quyết định harness trực tiếp cho skill đọc được ánh xạ, với tập capability của caller được truyền nguyên vẹn; cùng property test đó bao phủ điều này, và [`apps/cms/src/routes/__tests__/mcp-resources.db.integration.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/__tests__/mcp-resources.db.integration.test.ts) so một lượt đọc resource với `tools/call` tương đương trên PostgreSQL. Server stdio không phục vụ resource.
- **Không có bảng `mcp_servers`/`mcp_sessions` riêng** — MCP tái dùng hạ tầng agent (approvals, tool calls, permissions). Đây là quyết định kiến trúc cố ý (zero MCP-specific state). Luồng sự kiện giữ nguyên điều đó: sự kiện của nó được suy ra từ tool registry và `agentRuns`, và thứ duy nhất nó lưu là progress token trên chính run mà token thuộc về.
- **SDK không có MCP client** — MCP không phải mối quan tâm client của SDK REST.
- **Permission floor:** capability = RBAC bundle của token (một mô hình dùng chung với REST). Mọi mở rộng MCP phải tôn trọng sàn này.
- **Governed tool contract:** schema, validate, gate write, decision shape và tập tool stdio được governance kiểm soát — tất cả nằm ở [`governed-tool-contract.md`](governed-tool-contract.md).
- **Độ trung thực của tool schema (#716):** mọi `inputSchema` của cả hai transport phải là JSON Schema hợp lệ (meta-schema + Ajv strict, cả draft-07 lẫn 2020-12), và `tools/list` của hai transport được chốt bằng golden (`name`, `description`, `inputSchema`); đổi có chủ đích thì cập nhật golden bằng `-u` rồi review diff. Mức khớp với server mà suite chứng minh tùy theo loại tool. Tool HTTP và tool stdio được governance kiểm soát được dò từng giá trị (kể cả mọi giá trị enum và phần tử mảng sai) so với contract canonical (`validateAgentToolInput`). 33 mutation stdio không qua governance có gửi body JSON, cùng `diff_schema`, được so với đúng Zod object mà route REST của chúng parse: tập key ở mọi độ sâu, kiểu, enum, key bắt buộc; handler phải gửi mọi key đã quảng bá tới đúng route; và body schema của route phải nhận mọi giá trị dò mà tool chấp nhận. Golden body REST được sinh trong `apps/cms` và được test ở đó chốt khớp với route thật. Không transport nào sinh schema từ định nghĩa field của collection — item tool nhận `data` là record mở — nên ma trận field type × nullable × localized × repeatable (cùng quan hệ m2o/o2m/m2m/m2a và file) được kiểm bằng **giá trị** đi qua `data`. Suite **không** chứng minh: các ràng buộc JSON Schema không diễn đạt được (refine liên field như `webhook_id` khi `kind` là `"webhook"`, giải mã cursor, transform), query param của tool đọc, tài liệu chuyển nguyên vẹn (`apply_access_import`, `restore_backup`), override theo site ngoài tập con thực thi được (B205: override phải hợp lệ và thu hẹp, khi đó được thực thi; skill đọc đã có schema canonical ở B204) và từ vựng `type` của field (B206). Mỗi khoảng hở được chấp nhận đều nằm trong suite kèm lý do và làm test fail khi không còn đúng. Ngoài phần so schema, các request mà tool `apply_schema`, `diff_schema`, `create_cdc_subscription` và `update_cdc_subscription` đã đăng ký thực sự gửi đi được chốt trong một golden rồi phát lại nguyên vẹn vào route REST thật trên PostgreSQL: field `encrypted: true, classification: "pii"` được lưu ở dạng mã hóa và đúng phân loại, chỉ `migrationPlan` cũng qua được chốt chặn thay đổi rủi ro, và `status` tạm dừng rồi tiếp tục một subscription mà `kind` không đổi. Test: [`packages/mcp-server/src/__tests__/tool-schema-fidelity.test.ts`](https://github.com/khuepm/lumibase/blob/main/packages/mcp-server/src/__tests__/tool-schema-fidelity.test.ts), [`apps/cms/src/services/__tests__/mcp-tool-schema-golden.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-tool-schema-golden.test.ts), [`apps/cms/src/services/__tests__/mcp-rest-body-golden.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/services/__tests__/mcp-rest-body-golden.test.ts) và [`apps/cms/src/routes/__tests__/mcp-recorded-requests.db.integration.test.ts`](https://github.com/khuepm/lumibase/blob/main/apps/cms/src/routes/__tests__/mcp-recorded-requests.db.integration.test.ts).

## 4. Trang liên quan

- [`governed-tool-contract.md`](governed-tool-contract.md) — hợp đồng dùng chung cho hai transport: nguồn schema, thứ tự validate, gate autonomy, decision shape, và tập tool stdio được governance kiểm soát.
- [`mcp-application-analysis.md`](mcp-application-analysis.md) — phân tích ứng dụng MCP cho 7 spec Directus-inspired.
- [`docs/en/agent-setup/claude-code.md`](../agent-setup/claude-code.md) — hướng dẫn nối MCP server vào Claude Code.
- [`docs/en/features/agent-harness-layer.md`](../features/agent-harness-layer.md) — guard của harness mà MCP kế thừa.

## 5. Nguồn sự thật (để cập nhật khi code đổi)

| Khía cạnh | File |
|---|---|
| HTTP endpoint + gating | `apps/cms/src/routes/mcp.ts` |
| JSON-RPC adapter + protocol versions | `apps/cms/src/services/mcp-service.ts` |
| Protocol eras, header validation, HTTP status | `apps/cms/src/services/mcp-protocol.ts` |
| URI resource `lumibase://` → skill đọc | `apps/cms/src/services/mcp-resources.ts` |
| Đăng ký resource: ai được báo gì | `apps/cms/src/services/mcp-resource-watch.ts` |
| Luồng sự kiện: con trỏ, fingerprint, tiến độ run | `apps/cms/src/services/mcp-stream.ts` |
| Tool registry + risk/rate policy | `apps/cms/src/services/tool-registry-service.ts` |
| Bảng agent (tools/calls/approvals) | `packages/database/src/schema/ai.ts` |
| Standalone server + các tool | `packages/mcp-server/src/` |
| Feature flag `contentOs.mcp` | `apps/cms/src/services/feature-flags.ts` |
| Parity test | `apps/cms/src/services/__tests__/mcp-parity.property.test.ts` |
| Golden `tools/list` + kiểm JSON Schema | `packages/mcp-server/src/__tests__/fidelity/` |
