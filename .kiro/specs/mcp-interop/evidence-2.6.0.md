# MCP interop: bằng chứng cho cổng GO #892 (bản 2.6.0)

Bản ghi các lần chạy cho #892. Tài liệu này **không** phải là GO: các ô trên
#892 và quyết định GO thuộc về release owner. Dòng nào chưa chạy thì ghi là
chưa chạy.

## Lần chạy

| | |
|---|---|
| Ngày | 2026-12-23 (UTC) |
| Commit | `43a3ce90ee8a74fa78f6f24a11c0b8ff0d7a7835` (`main`) |
| Bản Node | `apps/cms/dist/serve.cjs` từ `pnpm --filter @lumibase/cms build:node`, Node v22.24.0, PostgreSQL 16, Redis 7.0.15 |
| Bản Workers | `wrangler dev --local` 4.173.1 (workerd trên máy, `LUMIBASE_ENV=staging`, Hyperdrive, KV, R2 giả lập), cùng database |
| Không có | Meilisearch; object storage trên bản Node |
| IdP | `oidc-provider` 9.16.1 trên máy: DCR, PKCE S256 bắt buộc, RFC 8707, access token JWT ES256; bước đăng nhập và đồng ý được duyệt tự động |

Đây là smoke cục bộ. Nó **không** thay cho staging hay một Worker đã deploy.

### Client

| Client | Phiên bản | Loại |
|---|---|---|
| Claude Code (`claude mcp`) | 2.1.357 | client thật |
| MCP Inspector CLI | 2.20.0 | client thật (công cụ kiểm thử chính thức của MCP) |
| `@modelcontextprotocol/sdk` | 1.32.3 | **thư viện SDK**, không phải client thật |

"legacy" là giao thức chọn qua `initialize`, "modern" là bản 2026-07-28
(`--protocol-era legacy` và `--protocol-era modern` của Inspector).

## Kết quả

### 1. Thành công, qua Streamable HTTP

| Ca | Client | Node | Workers cục bộ |
|---|---|---|---|
| Kết nối bằng API key | Claude Code | đạt | chưa chạy |
| `tools/list` (98 công cụ), `tools/call` đọc | Inspector, legacy và modern | đạt | đạt |
| `resources/list`, `resources/templates/list`, `resources/read` schema và item | Inspector, legacy và modern | đạt | đạt |
| Key chỉ đọc `title`: `resources/read` item không trả trường bị che | Inspector, legacy và modern | đạt | đạt |
| `prompts/list`, `prompts/get` có tham số | Inspector, legacy và modern | đạt | đạt |
| Gọi `createCollection` → chờ duyệt → duyệt → collection được tạo | Inspector, legacy và modern | đạt | chưa chạy |

### 2. Từ chối

| Ca | Client | Node | Workers cục bộ |
|---|---|---|---|
| Key đã thu hồi | Claude Code | đạt: 401, client báo rõ lý do | chưa chạy |
| Key đã thu hồi, key sai | Inspector, legacy và modern | đạt: 401 | đạt: 401 |
| `resources/read` với URI của site khác | Inspector, legacy và modern | đạt: `-32602 Unknown resource` | đạt |
| Key chỉ đọc gọi `createItem` | Inspector, legacy và modern | đạt: `denied` | đạt |
| API key gọi `deleteCollection` | Inspector, legacy và modern | đạt: 403 `CONTROL_PLANE_FORBIDDEN` | đạt |
| Tham số thừa của công cụ, tham số prompt sai | Inspector, legacy và modern | đạt: `VALIDATION`, `-32602` | đạt |
| Từ chối duyệt `createCollection` → collection không được tạo | Inspector, legacy và modern | đạt | chưa chạy |
| Token OAuth chỉ có `mcp:read` gọi `deleteCollection`, user là admin | Inspector, legacy | đạt: 403 | chưa chạy |

### 3. OAuth và gia hạn token (bản Node)

| Ca | Client | Kết quả |
|---|---|---|
| 401 → metadata → DCR → PKCE và `resource` → token → gọi công cụ | Inspector, legacy | đạt |
| Đăng nhập đầy đủ bằng `claude mcp login`, sau đó `Connected` | Claude Code | đạt |
| Access token hết hạn (12 giây) → tự gia hạn → `tools/list` | Inspector, legacy | đạt |
| Access token hết hạn (20 giây) → tự gia hạn → `Connected` | Claude Code | đạt |

### 4. Kết nối lại

Chỉ chạy bằng **thư viện SDK**, nên chưa có client thật nào phủ mục này.

| Ca | Node | Workers cục bộ |
|---|---|---|
| Đang mở stream: đổi danh sách prompt → `prompts/list_changed` | đạt | đạt |
| Cắt mạng **sau** một thông báo, đổi khi mất mạng, nối lại → được báo | đạt, gửi `Last-Event-ID` | đạt |
| Cắt mạng **trước** thông báo đầu tiên, đổi khi mất mạng, nối lại | **không đạt**, xem lỗi 1 | chưa chạy |
| Tắt và bật lại server, rồi gọi tiếp trên cùng client | đạt | chưa chạy |

### 5. Bản stdio

`@lumibase/mcp-server` 2.5.0 được đóng gói bằng `pnpm pack` (cùng
`@lumibase/contracts`) rồi cài vào thư mục riêng, giống cách npm cài.

| Ca | Client | Kết quả |
|---|---|---|
| `tools/list` (163 công cụ), `prompts/get` | Inspector | đạt |
| Key chỉ đọc gọi `create_item` | Inspector | đạt: `denied` |
| `list_items` với API key có role administrator | SDK | đạt |
| `list_collections` với API key có role administrator | Inspector và SDK | **không đạt**, xem lỗi 2 |

### 6. Smoke cục bộ (bản Node)

Migrate database trống (93 migration), setup wizard, đăng nhập và từ chối mật
khẩu sai, tạo collection và field, tạo rồi đọc lại item, từ chối đọc ẩn danh,
MCP mặc định tắt (404) rồi bật, tạo role, policy và API key, thu hồi key: đạt.
`/health/ready` báo database, cache và queue `healthy`; search và storage
`unhealthy` vì không được cài trong lần chạy này.

## Lỗi tìm được

Các lần chạy ở trên dùng `43a3ce90`, trước khi 2.6.0 được gắn tag. Trạng thái dưới
đây là của bản 2.6.0.

1. **Nối lại stream có thể bỏ lỡ một thay đổi. Đã sửa trong 2.6.0** (`27bf857ce`:
   stream mở đầu bằng một sự kiện `cursor` có `id` và `data`, nên client có
   `Last-Event-ID` ngay từ đầu). Bảng ở mục 4 là kết quả trước bản sửa và chưa
   chạy lại. Lỗi khi đó: lúc yên lặng, `GET /api/v1/mcp`
   gửi cursor bằng một dòng `id` không kèm `data` (`sseHeartbeat` trong
   `apps/cms/src/services/mcp-stream.ts`). SDK chỉ nhớ `id` của sự kiện có
   `data`. Vì vậy, nếu mất mạng trước thông báo đầu tiên, client nối lại không
   có `Last-Event-ID`, và thay đổi trong lúc mất mạng không được báo.
   `prompts/list` gọi sau đó vẫn trả đúng. Cách tái hiện: mở stream, chờ 12
   giây, cắt mạng, đổi trạng thái một Site Skill, nối lại.
2. **Bản stdio bị từ chối nhiều công cụ khi dùng API key của site.** Chưa sửa,
   CHANGELOG 2.6.0 ghi là giới hạn đã biết. Với API key
   có role administrator, 13 trong 28 công cụ đọc không cần tham số trả
   `403 APP_ACCESS_DENIED` ("Studio access requires a user principal"), gồm
   `list_collections`, `list_relations`, `list_roles` và `list_settings`.
   `get_collection` cũng vậy. `list_items` vẫn chạy. README của gói và trang
   *Set up MCP for your IDE* đều hướng dẫn dùng API key.

## Chưa chạy

| Mục | Cần gì |
|---|---|
| Claude (claude.ai) và ChatGPT qua connector | Một URL HTTPS công khai chạy `main`, tài khoản của release owner, và một IdP thật (Logto, Auth0, …) |
| Staging, hoặc một Worker đã deploy | Workflow deploy staging đã bị gỡ (`eec22646`), và `[env.staging]` chưa có Hyperdrive, KV, R2 (B174) |
| Kết nối lại bằng client thật | Mở một phiên Claude Code tương tác, ngắt mạng rồi nối lại |
| Chạy công cụ do model tự gọi | Claude Code ở đây chưa đăng nhập, nên chỉ thử kết nối và OAuth |

Các bước ngắn nhất để thử connector:

1. Bật `contentOs.mcp` cho site. Đăng ký IdP theo
   [`docs/vi/agent-setup/oauth-connector.md`](../../../docs/vi/agent-setup/oauth-connector.md),
   mục 1 đến 4.
2. Trong Claude hoặc ChatGPT, thêm một custom connector với URL
   `https://<host>/api/v1/mcp/sites/<siteId>`, rồi đăng nhập.
3. Hỏi "liệt kê các collection", rồi bảo nó tạo một collection. Lần thứ hai phải
   dừng ở bước chờ duyệt.
4. Chờ token hết hạn rồi hỏi lại. Sau đó gỡ kết nối và kết nối lại.
5. Ghi ngày, phiên bản và kết quả vào bảng ở trên.

## Lệnh

```bash
pnpm install --frozen-lockfile
pnpm --filter @lumibase/database migrate
pnpm --filter @lumibase/cms build:node && node apps/cms/dist/serve.cjs

# MCP Inspector: API key, cả hai giao thức
npx @modelcontextprotocol/inspector@2.20.0 --cli http://localhost:1989/api/v1/mcp \
  --transport http --header "Authorization: Bearer <key>" --header "X-Lumi-Site: <siteId>" \
  --protocol-era modern --method tools/call --tool-name listCollections

# MCP Inspector: OAuth, in từng bước
npx @modelcontextprotocol/inspector@2.20.0 --cli http://localhost:1989/api/v1/mcp/sites/<siteId> \
  --transport http --method tools/list --oauth-debug

# Claude Code
claude mcp add --transport http lumi http://localhost:1989/api/v1/mcp/sites/<siteId>
claude mcp login lumi && claude mcp get lumi
```

CI trên `d0d6e1a9` (cùng mã nguồn, trước commit đồng bộ docs tự động) xanh:
[run 51379437602](https://github.com/khuepm/LumiBase/actions/runs/51379437602),
gồm E2E OAuth (5 test) và các suite DB của `mcp-resources` (7) và `mcp-stream` (9).
