---
<!-- check-parity: allow inline-code -->
version: 64
lastUpdated: 2026-12-30T22:18:32.753Z
sourceLang: en
translatedFrom: en
sourceHash: ca05aef3273f1223
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-30T22:18:32.753Z
codeVerifiedHash: ca05aef3273f1223
codeVerifiedClaims: 216
---

<!-- check-parity: allow inline-code -->

# Tham chiếu biến môi trường

<!-- verify-code-refs: planned LUMIBASE_REALTIME_ENABLED -->

> **Dành cho AI agent:** Mọi biến bắt buộc phải được đặt trước khi khởi động CMS API. Thiếu biến bắt buộc sẽ khiến quá trình khởi động thất bại kèm thông báo lỗi rõ ràng.

Trang này liệt kê mọi biến môi trường và binding Cloudflare mà LumiBase sử dụng.

---
<!-- check-parity: allow inline-code -->

## Runtime lõi

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_ENV` | ✓ | — | Nhãn môi trường: `development`, `staging`, `production` |
| `LUMIBASE_RUNTIME` | Chỉ Docker | `cloudflare` | `docker` cho Node.js/Docker; Cloudflare Workers tự suy ra từ binding |
| `CORS_ALLOWED_ORIGINS` | ✓ ở production | — | Danh sách origin trình duyệt (phân cách bằng dấu phẩy) được phép gọi API; `*` bị từ chối ở production. Trên Docker, khi chưa đặt, entrypoint của image dùng chính origin của deployment này (`LUMIBASE_PUBLIC_URL`, rồi tới URL công khai của nền tảng) — Studio được phục vụ từ origin đó. Một giá trị không có host, như `https://`, được coi là chưa đặt |
| `LUMIBASE_PUBLIC_URL` | ✗ | — | Origin công khai của deployment này, ví dụ `https://cms.example.com`. Entrypoint của image đọc nó để đặt mặc định cho `CORS_ALLOWED_ORIGINS` và để in URL của setup wizard. Khi không có, entrypoint dùng `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` hoặc `FLY_APP_NAME` nếu nền tảng có đặt. Xem [Deploy một cú nhấp](./one-click.md). Server cũng dùng nó để dựng resource URI OAuth của MCP (`<origin>/api/v1/mcp…`) mà `aud` của token phải khớp. Khi không có, origin đó lấy từ request (nâng lên `https` theo `X-Forwarded-Proto`), nên **hãy đặt biến này khi đứng sau proxy terminate TLS** nếu dùng [remote MCP connector](../agent-setup/oauth-connector.md). Link đặt lại mật khẩu của tài khoản có phạm vi vượt quá một site trỏ về đây, trừ khi đã đặt `LUMIBASE_STUDIO_URL`; nếu không đặt biến nào, các tài khoản đó không nhận được email reset ([chi tiết](../security/user-management.md#link-reset-đi-qua-đâu)) |
| `LUMIBASE_STUDIO_URL` | ✗ | — | Origin công khai của Studio, vd `https://studio.example.com`. Đặt biến này khi Studio chạy ở origin khác với API (ví dụ Studio trên Cloudflare Pages, API trên Worker). Link đặt lại mật khẩu của tài khoản có phạm vi vượt quá một site trỏ về `<origin>/reset-password`; với các link đó, biến này được ưu tiên hơn `LUMIBASE_PUBLIC_URL`. Giữ `LUMIBASE_PUBLIC_URL` ở origin của API, vì link trong email gửi member, webhook Git và resource URI của MCP đều dựng từ nó Email "quên admin path" cũng trỏ về `<origin><admin path>/login` theo cách đó. |
| `JWT_SECRET` | ✓ | — | Secret để ký/xác thực JWT ứng dụng. Tối thiểu 32 ký tự: trên Node/Docker, khởi động production (`NODE_ENV` hoặc `LUMIBASE_ENV` là `production`) sẽ thất bại nếu secret ngắn hơn, và Docker entrypoint dừng trước khi chạy migration. Cloudflare Workers không có bước kiểm tra lúc khởi động, nên bạn cần tự kiểm tra độ dài. **Với production Cloudflare, đặt bằng `wrangler secret put JWT_SECRET --env production`; không bao giờ commit hay đặt trong `[env.production.vars]`.** |
| `TOKEN_SIGNING_KEY_<id>` | ✗ | — | Khoá EC P-256 dạng chuỗi JSON JWK; `<id>` là `kid` của nó. Được công bố (chỉ phần công khai) tại `/.well-known/jwks.json`. **Đặt như một secret.** Trên Docker còn đọc từ `TOKEN_SIGNING_KEY_<id>_FILE`. Xem [Khoá ký token](../operations/token-signing-keys.md) |
| `TOKEN_SIGNING_ACTIVE_KEY_ID` | ✗ | — | `TOKEN_SIGNING_KEY_<id>` nào ký token phiên (ES256). Không đặt: token được ký bằng HS256 với `JWT_SECRET` |
| `SESSION_TOKEN_HS256` | ✗ | `accept` | `reject` khiến token phiên HS256 không còn được kiểm, đóng giai đoạn chuyển sang ES256. Cần `TOKEN_SIGNING_ACTIVE_KEY_ID` |
| `LUMIBASE_DEV_AUTH` | Chỉ local dev | `false` | Đặt `true` để chấp nhận token không ký `Bearer dev:<email>:<role>` trong local dev, bỏ qua bước đăng nhập. **Không bao giờ bật ở production; `pnpm release:check` sẽ fail nếu production resolve thành `true`.** |
| `LUMIBASE_ALLOW_ORG_SIGNUP` | Tuỳ chọn | không đặt | Đặt `true` để người dùng Studio đã xác thực được tạo organization. Bootstrap instance operator có thể tạo organization mà không cần cờ này. Tạo/xoá site dùng organization API; các route quản lý site admin cũ và cờ riêng cho test đã bị gỡ. |
| `LUMIBASE_MCP_ORG_TOOLS` | Optional | `on` | Đặt `off` để tắt MCP organization toàn cục, bất kể `contentOs.mcp.allowOrganizationTools`. Giá trị khác giữ quyền quyết định ở setting từng organization; setting này mặc định `false`. Không tắt MCP site. |
| `LUMIBASE_REALTIME_ENABLED` | ✗ | — | **Chưa implement.** Hiện không code nào đọc biến này; đặt nó không có tác dụng gì. Đang được theo dõi như mục tiêu "explicit enablement" trong [realtime implementation](../architecture/realtime-websocket-implementation.md). |
| `VITE_LUMIBASE_ALLOW_ADMIN_PATH_REDIRECT` | Chỉ setup/debug | `false` | Opt-in phía client cho phép redirect tiện lợi tới admin path riêng tư. Giữ không đặt ở production, trừ một cửa sổ setup/debug tạm thời có kiểm soát. |

Admin path **không** cấu hình bằng biến môi trường. Nó được chọn trong Setup Wizard và
lưu trong database, nên có thể rotate mà không cần redeploy — và không bao giờ nằm
trong build artifact.

Đây là trạng thái vận hành riêng tư. Không phơi bày qua biến môi trường `VITE_*` hay client build metadata, và không tự động redirect các route public/setup tới nó ở production. Xem [Admin path riêng tư](./private-admin-path.md).

---

## Setup lần đầu

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_REQUIRE_SETUP_TOKEN` | ✗ | **bật ở production**, tắt ở nơi khác | Khiến `POST /api/v1/setup/complete` đòi một setup token dùng một lần. `true` / `1` / `yes` bật, `false` / `0` / `no` tắt có chủ đích (provisioning tự động). Khi không đặt, cổng bật nếu `LUMIBASE_ENV` hoặc `NODE_ENV` là `production` (#992) hoặc khi `LUMIBASE_SETUP_TOKEN` được đặt — nếu không, ai chạm tới cổng trước sẽ tạo được tài khoản admin. Node/Docker sinh token lúc khởi động và in một lần dạng `[lumibase-cms] SETUP_TOKEN=…`. |
| `LUMIBASE_ADMIN_REQUIRE_MFA` | ✗ | **bật ở production** khi có khoá mã hoá, tắt ở nơi khác | Wizard setup có gắn policy `enforceTfa` "Administrator MFA" vào role Administrator hay không (#987), để admin đầu tiên đăng ký yếu tố thứ hai trước khi dùng Studio. `true` / `1` / `yes` bật (passkey dùng được khi không có khoá mã hoá), `false` / `0` / `no` tắt. Chỉ đọc một lần, lúc setup. |
| `EXTENSION_RUNTIME` | ✗ (Node/Docker) | **`process` ở production**, `in-process` ở nơi khác | Nơi extension phía server chạy (#990, ADR-015). `process`: mỗi extension trong child process riêng với môi trường rỗng và permission model của Node; các lời gọi `ctx` của nó do CMS kiểm. `in-process`: trong process của CMS. Bị bỏ qua trên Cloudflare Workers (luôn chạy trong process). |
| `LUMIBASE_EGRESS_RESTRICTED` | ✗ | tắt | Đặt `true` khi lưu lượng ra ngoài của CMS không còn chạm được tới metadata của cloud hay mạng private (#1009, ADR-015). Helm chart tự đặt nó cùng `networkPolicy.egress.restrict`; ở nơi khác, đặt nó sau khi đã thêm rule firewall, mạng Docker hoặc egress proxy. Nếu thiếu, production có `EXTENSION_BUNDLE_ORIGINS` sẽ ghi cảnh báo lúc khởi động và `lumibase doctor --security` báo `extension-egress-unrestricted`. Nó chỉ ghi nhận sự việc, tự nó không giới hạn gì. |
| `PASSWORD_HASH_SCHEME` | ✗ | **`scrypt` trên Node/Docker**, `pbkdf2` trên Workers | Scheme cho hash mật khẩu mới (B230): `scrypt` (memory-hard, N=2^15 r=8 p=3) hoặc `pbkdf2`. Khi đăng nhập, mật khẩu lưu bằng scheme khác hoặc chi phí thấp hơn sẽ được băm lại. Mọi hash đã lưu đều xác minh được trên mọi runtime; trên Workers scrypt chạy bằng JavaScript (~300 ms CPU mỗi lần đăng nhập), nên chỉ đặt `scrypt` ở đó khi gói của bạn có giới hạn CPU đủ cho nó. |
| `PASSWORD_PBKDF2_ITERATIONS` | ✗ | `100000` | Mức chi phí PBKDF2 cho hash mới khi scheme là `pbkdf2`, 100.000–2.000.000; khi đăng nhập, mật khẩu cũ được băm lại lên mức này (#994). Hash PBKDF2 mới trên Cloudflare Workers giữ ở 100.000 (giới hạn của Web Crypto), nhưng Workers xác minh hash nhiều vòng hơn bằng JavaScript, nên chuyển database sang đó không khoá ai (B230). |
| `API_KEY_DEFAULT_TTL_DAYS` | ✗ | `90` | Thời hạn của API key tạo mà không có `expiresAt` (#994). `0` khôi phục mặc định cũ là không bao giờ hết hạn; `"expiresAt": null` tường minh luôn tạo key không hết hạn. |
| `FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME` | ✗ | tắt | `true` cho phép `FILE_UPLOAD_ALLOWED_MIME_TYPES` nhận các loại ngoài catalogue upload, vốn được nhận mà không dò nội dung (#993). `lumibase doctor --security` sẽ báo cáo. |
| `LUMIBASE_SETUP_TOKEN` | ✗ (secret) | — | Setup token do bạn tự đặt, tối thiểu 24 ký tự (`openssl rand -base64 32`); giá trị ngắn hơn bị bỏ qua. Bắt buộc để hoàn tất setup trên **Cloudflare Workers** ở production (`wrangler secret put LUMIBASE_SETUP_TOKEN`), vì Workers không có bước khởi động để sinh token. Trên Node/Docker nó thay cho token được sinh. Xoá nó sau khi setup xong. |

Khi cờ bật, mọi tiến trình phục vụ HTTP (`LUMIBASE_PROCESS_ROLE` là `web` hoặc
`all`) sinh token ngay lúc khởi động, trước khi nhận request, và in ra đúng một lần:

```text
[lumibase-cms] SETUP_TOKEN=<token>
```

Dán nó vào setup wizard, hoặc gửi dưới dạng `setupToken` tới `/setup/complete`. Chỉ
hash SHA-256 của nó được lưu, và hash bị xoá khi setup hoàn tất.

Khởi động lại **không** in token mới: hash đã lưu được giữ nguyên để token bạn đang có
vẫn dùng được, và log khởi động sẽ báo điều đó thay vì in token. Nếu bạn làm mất dòng
đó, hãy xoá hash rồi khởi động lại — lần khởi động tiếp theo sẽ in một token mới:

```sql
UPDATE lumibase_system_state SET setup_token_hash = NULL WHERE id = 'singleton';
```

Nhiều replica khởi động cùng lúc chỉ in đúng một token cho cả nhóm, nên hãy đọc nó từ
replica nào đã in ra.

**Cloudflare Workers:** không hỗ trợ. Worker không có bước khởi động tiến trình để sinh
token, nên khi cờ bật, `/setup/complete` trả `503 SETUP_TOKEN_NOT_ISSUED` kèm lời giải
thích thay vì nhận token. Ở đó hãy để cờ tắt và hoàn tất setup ngay sau khi deploy.

---

## Encryption

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `ENCRYPTION_KEY` | Trước lần dùng đầu tiên | — | Base64 của 32 byte ngẫu nhiên (`openssl rand -base64 32`). Bọc các field item được mã hoá và seed 2FA TOTP. Được hiểu là khoá version `v0`. Production yêu cầu base64 chuẩn, có padding, của 16, 24 hoặc 32 byte; giá trị được dùng đúng như được cung cấp (CDC suy ra khoá từ chính chuỗi đó), nên đừng bao giờ mã hóa lại một khoá đang dùng. **Đặt như một secret** (`wrangler secret put ENCRYPTION_KEY --env production`); không commit và không đặt trong `[env.production.vars]` |
| `ENCRYPTION_KEY_<id>` | ✗ | — | Khoá có version, ví dụ `ENCRYPTION_KEY_v1`, dùng khi rotate |
| `ENCRYPTION_ACTIVE_KEY_ID` | ✗ | khoá duy nhất đang cấu hình, nếu không thì `v0` | Version nào mã hoá dữ liệu mới |
| `ENCRYPTION_KEY[_<id>]_FILE` | ✗ | — | Đường dẫn file để đọc khoá thay cho biến (Docker secrets). Biến trực tiếp thắng |

"Trước lần dùng đầu tiên" nghĩa là trước khi có ai enroll 2FA hoặc ghi một
field được mã hoá — không phải trước khi boot. Thiếu khoá thì enroll fail
closed với `500` chứ không phải một lỗi có mã.

> **Khi đã có seed thì không bao giờ được xoá khoá.** Seed TOTP ghim version
> khoá đã bọc chúng và **không** được migration envelope bọc lại, nên cho một
> khoá cũ về hưu sẽ khoá những user đó ra khỏi yếu tố thứ hai của họ. Rotate
> cũng không phải biện pháp khắc phục khi lộ khoá. Xem
> [Vận hành khoá mã hoá](../operations/encryption-keys.md).

---
<!-- check-parity: allow inline-code -->

## Xác thực (Cloudflare Access)

CMS tự đăng nhập người dùng (mật khẩu, passkey, magic link, social login, TOTP), nên việc đăng nhập
chỉ cần `JWT_SECRET` ở mục [Runtime lõi](#runtime-lõi). Issuer OIDC bên ngoài mà bạn tin cậy được
cấu hình theo từng site qua `/api/v1/admin/auth/issuers`, không phải ở đây: xem
[Xác thực JWT bên ngoài](../security/external-jwt-auth.md). Các biến dưới đây chỉ cần khi Studio
nằm sau Cloudflare Access.

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `CF_ACCESS_CERTS_URL` | Chỉ CF Access | URL JWKS Cloudflare Access cho auth admin tunnel |
| `CF_ACCESS_AUDIENCE` | Chỉ CF Access | Audience tag của ứng dụng Cloudflare Access |

---
<!-- check-parity: allow inline-code -->

## Cơ sở dữ liệu

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `DATABASE_URL` | Chỉ Docker | Chuỗi kết nối PostgreSQL (vd `postgres://user:pass@host:5432/lumibase`) |
| `DATABASE_POOL_MIN` | ✗ | Số kết nối pool DB tối thiểu (mặc định: `2`) |
| `DATABASE_POOL_MAX` | ✗ | Số kết nối pool DB tối đa (mặc định: `10`) |
| `DATABASE_SSL` | ✗ | `true` để bắt buộc SSL cho kết nối DB |
| `LUMIBASE_DB_RLS` | ✗ | Scope RLS trên request path: `off` (mặc định) hoặc `enforce`. Giá trị khác thì fail closed (lỗi khởi động trên Docker, `503 RLS_MISCONFIGURED` trên Workers). Xem [Scope RLS trên request path](../features/rls-request-scope.md) |
| `LUMIBASE_OPS_TOKEN` | ✗ | Secret bearer tĩnh (≥ 32 ký tự) cho mặt phẳng chẩn đoán vận hành chỉ-đọc `/api/v1/ops/*` và tra cứu lỗi đã ghi lại. Không đặt hoặc ngắn hơn: mặt phẳng trả 404 ở mọi nơi. Xem [Chẩn đoán vận hành](../features/ops-diagnostics.md) |
| `LUMIBASE_INSTANCE_TOKEN` | ✗ | Secret bearer tĩnh (≥ 32 ký tự) của operator vận hành instance. Cho phép đúng một thao tác: `POST /api/v1/instance/organizations` (tạo organization cùng site đầu tiên; chỉ tạo mới). Không đặt hoặc ngắn hơn: instance plane trả 404 ở mọi nơi. Xem [ADR-013 §6](../architecture/decisions/adr-013-organization-plane.md) |
| `LUMIBASE_INSTANCE_RATE_LIMIT` | ✗ | Số request mỗi phút theo IP trên instance plane (mặc định: `30`). `0` hoặc giá trị không hợp lệ quay về mặc định; limiter này không tắt được, và trả `503` khi rate limiter không khả dụng. IP client lấy từ `CF-Connecting-IP`. Khi không có header này (ví dụ Docker không có Cloudflare phía trước) thì không biết IP: khi đó các caller giữ credential của instance dùng chung một bucket, mọi người khác dùng chung một bucket khác, nên traffic ẩn danh không thể dùng hết hạn mức của operator |
| `DATABASE_SYSTEM_URL` | Khi `LUMIBASE_DB_RLS=enforce` (Docker) | Chuỗi kết nối của system role (`BYPASSRLS`) cho worker, cron và route hệ thống. Không đặt: các đường đó dùng `DATABASE_URL`. Cũng đọc được từ `DATABASE_SYSTEM_URL_FILE` |

Với Cloudflare Workers, dùng binding `HYPERDRIVE` (xem [Binding Cloudflare](#binding-cloudflare)).

---
<!-- check-parity: allow inline-code -->

## Cache

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `REDIS_URL` | Chỉ Docker | Chuỗi kết nối Redis (vd `redis://localhost:6379`) |
| `LUMIBASE_REALTIME_TRANSPORT` | ✗ | Chỉ Docker. Cách event realtime tới các replica khác: `auto` (mặc định: Redis pub/sub khi có `REDIS_URL`, nếu không thì Postgres `LISTEN/NOTIFY`, nếu không thì trong process), `redis`, `postgres`, hoặc `memory` (trong process, một replica). Xem [Nhiều replica Docker](../features/websockets-realtime.md#nhiều-replica-docker). |
| `LUMIBASE_REALTIME_CHANNEL_PREFIX` | ✗ | Chỉ Docker. Tiền tố channel của transport realtime (mặc định: `lumi:realtime:site:`). Đặt giá trị khác nhau khi hai deployment dùng chung một Redis hoặc một database. |
| `LUMIBASE_REALTIME_DATABASE_URL` | ✗ | Chỉ Docker, transport realtime Postgres. Chuỗi kết nối trực tiếp cho `LISTEN/NOTIFY` (không hoạt động qua pooler ở transaction mode). Mặc định: `DATABASE_SYSTEM_URL`, rồi `DATABASE_URL`. |
| `CACHE_TTL_SCHEMA` | ✗ | TTL cache schema, đơn vị giây (mặc định: `60`) |
| `CACHE_TTL_PERMISSIONS` | ✗ | TTL cache permission, đơn vị giây (mặc định: `300`) |
| `CACHE_TTL_SETTINGS` | ✗ | TTL cache settings, đơn vị giây (mặc định: `60`) |
| `LUMIBASE_ACCOUNT_FILTER` | ✗ | `true` giữ một [account filter](../features/caching.md#account-filter) cho mỗi site để kiểm tra tồn tại theo lô (mặc định: tắt). Docker cần Redis 8 hoặc Redis Stack |
| `LUMIBASE_ACCOUNT_FILTER_CAPACITY` | ✗ | Số thành viên tối đa mà filter của một site được tính kích thước (mặc định: `10000000`, khoảng 12 MB ở mức 1%) |
| `LUMIBASE_ACCOUNT_FILTER_ERROR_RATE` | ✗ | Tỉ lệ nhầm mục tiêu, trong khoảng 0 đến 1 (mặc định: `0.01`) |
| `LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS` | ✗ | Số giờ giữa hai lần dựng lại toàn bộ filter của một site (mặc định: `24`) |

---
<!-- check-parity: allow inline-code -->

## Lưu trữ object

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `S3_ENDPOINT` | Chỉ Docker/S3 | URL endpoint tương thích S3 (vd RustFS: `http://localhost:9000`) |
| `S3_ACCESS_KEY` | Chỉ Docker/S3 | Access key S3 |
| `S3_SECRET_KEY` | Chỉ Docker/S3 | Secret key S3 |
| `S3_BUCKET` | Chỉ Docker/S3 | Tên bucket lưu trữ (mặc định: `lumibase-media`) |
| `S3_BACKUP_BUCKET` | Chỉ Docker | Bucket mà `rustfs-init` tạo cho `docker/scripts/backup.sh` (mặc định: `lumibase-backups`) |
| `S3_REGION` | ✗ | Region dùng để ký request (SigV4); các file compose cũng truyền nó cho imgproxy qua `IMGPROXY_S3_REGION` (mặc định: `us-east-1`) |
| `S3_FORCE_PATH_STYLE` | ✗ | Địa chỉ kiểu path (`endpoint/bucket/key`); `false`, `0`, `no` hoặc `off` chuyển sang kiểu virtual-hosted (mặc định: `true`) |

Region mặc định dùng được cho MinIO và Cloudflare R2. Provider nào kiểm tra
region ký sẽ từ chối request ký sai region: với **OCI Object Storage** đặt
`S3_ENDPOINT=https://<namespace>.compat.objectstorage.<oci-region>.oraclecloud.com`
và `S3_REGION=<oci-region>` (vd `us-phoenix-1`); với **AWS S3** đặt region của
bucket.

---
<!-- check-parity: allow inline-code -->

## Tìm kiếm (MeiliSearch)

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `MEILISEARCH_HOST` | Nếu bật search | URL instance MeiliSearch |
| `MEILISEARCH_API_KEY` | Nếu bật search | Master key hoặc search API key của MeiliSearch |

---
<!-- check-parity: allow inline-code -->

## AI Copilot

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `LLM_PROVIDER` | ✗ | Provider LLM: `openai`, `anthropic`, `claude`, `gemini`, `nvidia`, `vertex`, `workers-ai`, `echo` (mặc định: `echo`, stub không gọi model nào). Tên lạ, hoặc provider thiếu credential, khiến mỗi lần gọi model lỗi `503 LLM_NOT_CONFIGURED` và nêu rõ thiếu gì |
| `OPENAI_API_KEY` | Nếu provider `openai` | API key OpenAI |
| `ANTHROPIC_API_KEY` | Nếu provider `anthropic` / `claude` | API key Anthropic |
| `GEMINI_API_KEY` | Nếu provider `gemini` | API key Google Gemini |
| `NVIDIA_API_KEY` | Nếu provider `nvidia` | Key hosted-inference NVIDIA (build.nvidia.com / NIM). Tính phí bởi NVIDIA. |
| `NVIDIA_BASE_URL` | ✗ | Override endpoint NVIDIA — vd một container NIM self-host (`http://nim:8000/v1`). Mặc định `https://integrate.api.nvidia.com/v1`. |
| `VERTEX_ACCESS_TOKEN` | Nếu provider `vertex` | Bearer OAuth 2.0 Google Cloud (`gcloud auth print-access-token`). Token hết hạn (~1h). **Tính phí vào Google Cloud, không phải AWS.** |
| `VERTEX_PROJECT_ID` | Nếu provider `vertex` | ID project Google Cloud sở hữu các model Vertex AI. |
| `VERTEX_LOCATION` | ✗ | Region Vertex AI (mặc định: `us-central1`). |
| `LLM_MODEL` | ✗ | Override tên model (vd `gpt-4.1-nano`, `claude-3-5-haiku-latest`, `gemini-3.5-flash`, `meta/llama-3.1-8b-instruct`) |
| `WORKERS_AI_GATEWAY` | Chỉ Workers AI | URL gateway CF Workers AI |

> **Provider ↔ billing:** `nvidia` và `vertex` gọi các cloud *bên ngoài* — lần lượt là NVIDIA và Google Cloud — nên usage của chúng **không** được tính vào credit AWS. `nvidia` (hoặc NIM self-host qua `NVIDIA_BASE_URL`) và MeiliSearch là các phần ăn khớp tự nhiên với hạ tầng host trên AWS.

### Quota generation

Mọi lệnh gọi generation trả phí ngoài decision model đều bị tính vào quota theo site **trước** khi gọi provider: lượt Copilot (`POST /api/v1/ai/chat`, đồng bộ và `respond-async`), các skill generation (`aiContentAssist`, `aiSuggestField`, `describeImage`, `generateSeedData`, `repairTranslation`, … từ Copilot, MCP và agent run), intent compile, cùng constitution compiler và LLM judge. Decision giữ quota riêng (`DECISION_SITE_*`) và không bị tính ở đây. Khi không cấu hình provider (`echo`) thì không tính phí cũng không từ chối.

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `AI_SITE_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lệnh gọi generation được nhận mỗi site mỗi giờ đồng hồ (mặc định `300`, khoảng 0–1000000; `0` là không nhận lệnh nào). Vượt → `429 AI_GENERATION_QUOTA_EXCEEDED` kèm `Retry-After`. |
| `AI_SITE_MAX_CONCURRENT` | ✗ | Mức trần của nền tảng cho số lệnh gọi generation đang chạy cùng lúc mỗi site (mặc định `4`, khoảng 1–1000). Vượt → `429 AI_GENERATION_CONCURRENCY_LIMITED` kèm `Retry-After: 1`. |
| `AI_SITE_TOKENS_PER_DAY` | ✗ | Mức trần của nền tảng cho số token input + output ước lượng mỗi site mỗi ngày UTC (mặc định `5000000`, khoảng 0–1000000000; `0` là không nhận lệnh nào). Một lượt Copilot khoảng 8.000 token vì danh mục tool, nên mặc định tương đương khoảng 600 lượt mỗi ngày. Mỗi lệnh gọi giữ trước một ước lượng rồi được quyết toán theo usage provider trả về. Vượt → `429 AI_GENERATION_BUDGET_EXCEEDED`. |
| `AI_PRINCIPAL_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lệnh gọi generation của mỗi user hoặc API key trên mỗi site mỗi giờ đồng hồ (mặc định `120`, khoảng 0–1000000; `0` là không nhận lệnh nào), để một thành viên không dùng hết budget của cả site. Việc nền không có principal (agent run do reconciler tạo) chỉ tính vào giới hạn của site. Vượt → `429 AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED`. |

Giá trị không hợp lệ quay về mặc định kèm cảnh báo; khoảng giá trị và ý nghĩa của `0` giống các biến `DECISION_SITE_*`. Site có thể siết các mức trần này, nhưng không thể nâng lên, qua setting `aiGeneration` (`requestsPerHour`, `maxConcurrent`, `budgetPerDay`, `principalRequestsPerHour`). Mỗi field của setting site (`aiGeneration`, `aiEmbedding`, `aiRerank`) được đọc riêng: field có mặt nhưng không phải số nguyên lớn hơn hoặc bằng mức tối thiểu thì được hiểu là mức tối thiểu đó (`0`, hoặc `1` với `maxConcurrent`), không bao giờ là "không có giới hạn của site"; API settings từ chối giá trị như vậy, hoặc field không xác định, với `400 SETTING_INVALID`. Bộ đếm nằm trong cache của runtime (Redis trên Docker, counter Durable Object theo site trên Workers). Quota **fail closed**: nếu không đọc hay cập nhật được bộ đếm, lệnh gọi bị từ chối với `503 AI_GENERATION_QUOTA_UNAVAILABLE` và provider không được gọi. Nó không phụ thuộc vào rate limiter request bên dưới.

> **Khi nâng cấp:** các giới hạn này áp dụng cho deployment đang chạy ngay khi
> bản mới chạy. Site nào từng gọi generation hơn 300 lần một giờ, hoặc thành
> viên nào hơn 120 lần, giờ sẽ nhận `429`. Nếu đó là lưu lượng bình thường, hãy
> nâng mức trần của nền tảng trong biến môi trường.

### Budget dịch máy

DeepL (`DEEPL_API_KEY`) là thông tin xác thực của instance, dùng chung cho mọi site. Mỗi lệnh gọi DeepL — `POST /api/v1/tm/translate`, `POST /api/v1/tm/translate-item`, job tạo locale và thao tác Flow `translate` — được tính vào budget theo site **trước khi** gọi DeepL. Khi mô hình ngôn ngữ của site dịch, lệnh gọi đó được tính vào quota generation ở trên. Trúng translation memory thì không tính.

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `MT_SITE_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lệnh gọi DeepL mỗi site mỗi giờ đồng hồ (mặc định `1000`, khoảng 0–1000000; `0` là không nhận lệnh nào). Vượt → `429 MT_QUOTA_EXCEEDED` kèm `Retry-After`. |
| `MT_SITE_CHARS_PER_DAY` | ✗ | Mức trần của nền tảng cho số ký tự nguồn gửi tới DeepL mỗi site mỗi ngày UTC (mặc định `1000000`, khoảng 0–1000000000; `0` là không nhận lệnh nào). Vượt → `429 MT_BUDGET_EXCEEDED`. |
| `MT_PRINCIPAL_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lệnh gọi DeepL của mỗi user hoặc API key trên mỗi site mỗi giờ đồng hồ (mặc định `300`, khoảng 0–1000000; `0` là không nhận lệnh nào). Việc nền (job tạo locale, thao tác Flow `translate`) chỉ tính vào giới hạn của site. Vượt → `429 MT_PRINCIPAL_QUOTA_EXCEEDED`. |
| `MT_PRINCIPAL_CHARS_PERCENT` | ✗ | Phần ký tự mỗi ngày của site mà một user hoặc API key được dùng trong mỗi ngày UTC, tính theo phần trăm (mặc định `50`, khoảng 0–100; `0` là không nhận lệnh nào, `100` là không giới hạn riêng theo principal). Job vừa với phần này nhưng không vừa phần còn lại trong ngày → `429 MT_PRINCIPAL_QUOTA_EXCEEDED` kèm `Retry-After` (đến ngày UTC kế tiếp). Một job lớn hơn cả phần này → `429 MT_PRINCIPAL_QUOTA_EXCEEDED` không kèm `Retry-After`, vì chờ không giúp được: hãy chia nhỏ job, hoặc nâng phần này lên. |
| `TM_MAX_ENTRIES_PER_SITE` | ✗ | Số mục translation memory tối đa của một site (mặc định `50000`, khoảng 0–10000000). Khi chạm giới hạn, `POST /api/v1/tm` trả `409 TM_FULL` (Studio báo cho người dùng khi không thể học bản dịch vừa sửa). Bản dịch của provider không được lưu vào translation memory và không bị tính. |

Site có thể siết các mức trần này, nhưng không thể nâng lên, qua setting `machineTranslation` (`requestsPerHour`, `charsPerDay`, `principalRequestsPerHour`, `principalCharsPercent`). Mỗi trường phải là số nguyên không âm; giá trị không hợp lệ bị từ chối khi ghi setting, và giá trị đã lưu mà không hợp lệ được đọc là `0` (tắt). Budget **fail closed**: không có bộ đếm runtime hoạt động thì lệnh gọi bị từ chối với `503 MT_QUOTA_UNAVAILABLE` và DeepL không được gọi. Job tạo locale gặp từ chối sẽ tạm dừng, giữ nguyên tiến độ, và chạy tiếp khi cửa sổ được đặt lại. Translation memory và dịch máy (`/api/v1/tm`) từ chối publishable API key và session frontend (subscriber) với `403`, và mọi caller khác cần quyền: `lumibase_translation_memory` (read: liệt kê và tra cứu; create, update, delete: các mục) và `lumibase_machine_translation` `create` (chạy dịch máy trả phí; cần thêm quyền đọc memory). Quản trị site được miễn kiểm tra. Một đoạn văn bản tối đa 20.000 ký tự, một lần dịch item tối đa 500 đoạn và 100.000 ký tự (`413 MT_REQUEST_TOO_LARGE`). Một lần dịch item được tính kích thước và giữ chỗ budget **trước** lệnh gọi DeepL đầu tiên: lần dịch không vừa phần còn lại của cửa sổ bị từ chối kèm `Retry-After` và không bị tính phí; lần dịch vừa với phần mỗi ngày của một user hoặc API key nhưng không vừa phần còn lại bị từ chối kèm `Retry-After`; lần dịch lớn hơn cả phần đó, hoặc cần nhiều ký tự hơn cả budget ngày của site (với việc nền: một nửa budget đó), hoặc nhiều lệnh gọi hơn giới hạn mỗi giờ cho phép, bị từ chối không kèm `Retry-After`. Các đoạn được gộp theo request DeepL; một bản dịch rỗng chỉ làm hỏng đoạn đó (báo trong `failed`), không làm hỏng cả lô. Mọi bản dịch đã trả phí được giữ 24 giờ trong một cache khớp chính xác trên cache runtime (khóa theo site, provider và model của nó, cặp ngôn ngữ, văn bản, thuật ngữ và hướng dẫn văn phong; không bao giờ dùng để khớp mờ, không thuộc translation memory), nên thử lại hoặc dịch lặp lại trong thời gian đó không trả tiền lần nữa (`cached` trong kết quả). Việc nền (job locale, Flow) chỉ được dùng tối đa một nửa số lệnh gọi mỗi giờ và số ký tự mỗi ngày của site, phần còn lại dành cho biên tập viên (ít nhất 1 khi giới hạn của site lớn hơn 0). Ngưỡng tra cứu dưới 50 được nâng lên 50. So khớp mờ nạp ứng viên của từng đoạn theo độ dài gần nhất trước (độ dài tính theo code point), tối đa 5.000 mỗi đoạn và ít hơn khi một request có nhiều đoạn (các đoạn chia chung một budget quét), xếp hạng chúng bằng một cận rẻ và so sánh ứng viên tốt nhất trước, trong một budget công việc theo request. Trong các giới hạn đó, kết quả đúng bằng kết quả của một lần quét toàn bộ memory. Vượt quá chúng thì đây là một điểm cắt, không phải tìm kiếm tương tự: khi có nhiều mục hơn giới hạn mà độ dài gần hơn bản khớp gần của một đoạn, bản khớp đó bị bỏ lỡ. Với chuỗi UI ngắn, điều này bắt đầu khi memory vượt khoảng 5.000 mục; theo đo đạc của dự án, một lần tra cứu tìm được bản khớp của lần quét toàn bộ cho khoảng một nửa số đoạn ở 20.000 mục và khoảng một phần bảy ở 50.000 mục (mặc định của `TM_MAX_ENTRIES_PER_SITE`), và ít hơn khi một request có nhiều đoạn. Lần tra cứu có thể đã bỏ lỡ bản khớp luôn báo điều đó (`meta.limited` trên `/tm/lookup` và `/tm/translate`, `memory.limited` trên `translate-item`); không bao giờ bỏ lỡ trong im lặng. Tìm kiếm tương tự có chỉ mục (PostgreSQL `pg_trgm`) là bước tiếp theo đã lên kế hoạch. Mục có nguồn `mt` (kết quả provider chưa được duyệt) chỉ được khớp chính xác, không bao giờ khớp mờ; gợi ý tạo locale được duyệt riêng từng cái được lưu là `human` (quality 90, hoặc 100 khi đã sửa) và được khớp mờ, còn gợi ý được duyệt hàng loạt (`decide-bulk`, theo bộ lọc, không hiển thị văn bản) vẫn là `mt`.

> **Khi nâng cấp:** `/api/v1/tm` giờ kiểm tra quyền. Migration 0093 cấp quyền đọc, tạo và sửa translation memory cùng quyền dịch máy cho mọi policy được sửa nội dung trong một collection, và quyền xóa translation memory cho mọi policy được xóa nội dung; có hiệu lực trong vòng một phút (quyền được cache) hoặc khi khởi động lại. Policy không có quyền sửa nội dung (thành viên và key chỉ đọc, key không có policy) vẫn không có quyền; hãy cấp trong nhóm Translation của trình chỉnh sửa quyền trong Studio. Mỗi user hoặc API key giờ chỉ được dùng tối đa 50% số ký tự DeepL mỗi ngày của site (`MT_PRINCIPAL_CHARS_PERCENT`; `100` khôi phục hành vi cũ). Mục có nguồn `mt` không còn được dùng cho khớp mờ. Gợi ý tạo locale được duyệt mà không sửa ở các phiên bản trước được lưu là `mt` và vẫn chỉ khớp chính xác; đặt nguồn của chúng thành `human` trong Settings → Translation memory (hoặc `PATCH /api/v1/tm/:id` `{ "source": "human" }`) để chúng thành ứng viên khớp mờ. Setting `machineTranslation` đang có trường là chuỗi, số âm hoặc số lẻ giờ được đọc là `0` (giới hạn đó bị tắt) cho đến khi được sửa; policy tạo sau migration 0093, hoặc chỉ có `update` trên một pseudo-collection, cần được cấp quyền trong nhóm Translation của màn hình Access.

### Lượt chạy flow không người trực

Flow chạy theo event, lịch và webhook bắt đầu mà không có người, và một flow có thể tự kích hoạt lại chính nó (bước `http` ghi item qua API công khai, hoặc gọi URL trigger của chính nó). Các giới hạn cứng này chặn số vòng lặp đó. Chúng được tính khi một lượt chạy bắt đầu, nên chúng giới hạn việc thực thi, không giới hạn độ dài hàng đợi. Lượt chạy event hoặc lịch bị từ chối không bị bỏ: nó được đưa lại vào hàng đợi với độ trễ tới một cửa sổ sau (tối đa `FLOW_RUN_MAX_DEFERRALS` lần, mỗi lần trễ tối đa `FLOW_RUN_MAX_DEFER_SECONDS`). Lượt vẫn không chạy được sẽ được ghi vào lịch sử chạy của flow thành một dòng `skipped` cho mỗi flow, mỗi giờ đồng hồ và mỗi mã từ chối (`output.skipped` đếm số lượt, `output.code` cho biết lý do) và vào metric `lumibase_flow_run_refusals_total`. Lệnh gọi webhook bị từ chối trả `429 FLOW_RUN_RATE_LIMITED` kèm `Retry-After`. Khi bộ đếm không khả dụng, lượt chạy trong hàng đợi được hàng đợi thử lại. Nếu tới lần giao cuối của hàng đợi (lần thứ ba: BullMQ `attempts: 3`, Workers `max_retries = 2`) bộ đếm vẫn không khả dụng, lượt chạy được ghi thành dòng `skipped` với mã `FLOW_RUN_QUOTA_UNAVAILABLE` thay vì rơi vào tập failed hoặc dead-letter queue. Lệnh gọi webhook trả `503 FLOW_RUN_QUOTA_UNAVAILABLE`.

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `FLOW_RUNS_PER_MINUTE` | ✗ | Số lượt chạy của một flow mỗi phút đồng hồ (mặc định `60`, khoảng 0–100000; `0` là không nhận lượt nào). |
| `FLOW_SITE_RUNS_PER_HOUR` | ✗ | Số lượt chạy flow theo event và webhook mỗi site mỗi giờ đồng hồ (mặc định `3000`, khoảng 0–10000000; `0` là không nhận lượt nào). |
| `FLOW_SITE_SCHEDULED_RUNS_PER_HOUR` | ✗ | Số lượt chạy flow theo lịch mỗi site mỗi giờ đồng hồ, đếm riêng để lượt chạy event không làm đói lịch (mặc định `1000`, khoảng 0–10000000; `0` là không nhận lượt nào). |
| `FLOW_RUN_MAX_DEFERRALS` | ✗ | Số lần một lượt bị từ chối được đưa lại vào hàng đợi trước khi được ghi là skipped (mặc định `10`, khoảng 0–100). |
| `FLOW_RUN_MAX_DEFER_SECONDS` | ✗ | Độ trễ dài nhất của một lần đưa lại, tính bằng giây (mặc định `3600`, khoảng 60–43200). |
| `FLOW_RUN_MAX_ACTIVE_MS` | ✗ | Ngân sách thực thi chủ động của một lượt chạy, tính bằng ms; thời gian ở node `sleep` không tính (mặc định `300000`, khoảng 1000–3600000). |
| `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY` | ✗ | Số người nhận mà bước `mail` của Flows được gửi tới mỗi site mỗi ngày UTC (mặc định `500`, khoảng 0–1000000; `0` là không gửi). Site đặt được giá trị thấp hơn trong `flowsMail`. |
| `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR` | ✗ | Tương tự cho mỗi flow mỗi giờ đồng hồ (mặc định `60`, khoảng 0–100000; `0` là không gửi). |

Bộ đếm nằm trong cache của runtime và fail closed. Một graph có tối đa 200 node và một node `sleep` chờ tối đa 60 giây. Bước `http` đọc tối đa 1 MiB của response. Nó đi theo tối đa 5 redirect và kiểm tra mọi bước. Bước sang origin khác bỏ `Authorization`, `Cookie` và `Proxy-Authorization`, đúng như `fetch`; các header khác (chữ ký HMAC, header API key) vẫn đi theo. Mọi thay đổi về scheme, host hoặc cổng đều là origin khác, kể cả `http` sang `https` và `example.com` sang `www.example.com`.

### Request ra ngoài (SSRF guard)

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `OUTBOUND_ALLOW_PRIVATE_HOSTS` | ✗ | Các đích nội bộ mà request ra ngoài được phép tới dù là private hoặc reserved: hostname (`n8n`), `*.domain` (`*.svc.cluster.local`), IP và CIDR (`100.64.0.0/10`, `fd00::/8`), ngăn cách bằng dấu phẩy hoặc khoảng trắng. Mặc định rỗng. Chỉ Docker/Node, đọc khi khởi động; mục không hợp lệ làm khởi động thất bại: IP sai dạng (`1.2.3`, `999.1.1.1`), octet IPv4 có số 0 ở đầu (`010.0.0.1`, URL đọc là bát phân), độ dài prefix có số 0 ở đầu (`/08`), zone id IPv6 (`fe80::1%eth0`), CIDR có bit host (`10.0.0.1/8`), wildcard trên tên miền cấp cao nhất (`*.com`; wildcard cần ít nhất hai nhãn sau `*.`. Đây là quy tắc đếm nhãn, không phải kiểm tra public suffix, nên `*.co.uk` được chấp nhận), hoặc địa chỉ hay host metadata của cloud, vốn không bao giờ có hiệu lực. Địa chỉ metadata của cloud (`169.254.169.254`, `169.254.170.2` (ECS), `169.254.170.23` và `fd00:ec2::23` (EKS Pod Identity), `168.63.129.16` (Azure wireserver), `100.100.100.200` (Alibaba), `192.0.0.192` (Oracle), `fd00:ec2::254` (AWS), `fd20:ce::254` (GCP), ở mọi cách viết, và `metadata.google.internal`) cùng các dạng IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96` và `64:ff9b:1::/48` dùng cục bộ), 6to4 và Teredo của chúng vẫn bị từ chối kể cả khi nằm trong một dải đã liệt kê, kể cả `::/0`. |

Trên Docker/Node mọi URL ra ngoài (flow, webhook, CDC, revalidation, commerce, federation, extension) đều được resolve. Mọi địa chỉ được kiểm tra, request chỉ kết nối tới các địa chỉ đã kiểm tra (phòng thủ DNS-rebinding), và tên không resolve được thì bị từ chối. Cloudflare Workers không có API DNS và không chọn được địa chỉ kết nối, nên ở đó chỉ áp các kiểm tra theo chuỗi URL; hostname công khai resolve về địa chỉ private không bị phát hiện trên Workers. Trên Docker/Node, bản thân request là `fetch` của Node (undici) qua một connection pool riêng chỉ được kết nối tới các địa chỉ đã kiểm tra, nên header mặc định, giải nén response và timeout (kết nối 10 giây, header 300 giây, giữa hai đoạn body 300 giây) là của `fetch`.

> **Khi nâng cấp (Docker):** request ra ngoài giờ từ chối CGNAT/Tailscale `100.64.0.0/10` và các dải reserved khác, và bước `http` của flow, việc xác minh bundle extension và `ctx.fetch` của extension giờ resolve hostname, nên một dịch vụ nội bộ gọi bằng tên (`http://n8n:5678`) hoặc qua Tailscale bị từ chối. Hãy liệt kê nó trong `OUTBOUND_ALLOW_PRIVATE_HOSTS`. CDC webhook, revalidation, commerce và federation vốn đã từ chối hostname resolve về địa chỉ RFC 1918. `168.63.129.16` (Azure wireserver) giờ bị từ chối, và các mục allowlist như `1.2.3`, `*.com` hay `10.0.0.1/8` giờ làm khởi động thất bại.

### Budget ghi của agent

Agent run (goal của reconciler, `POST /api/v1/agent/goals`, Copilot) đếm mọi tool call có quyền ghi trên bộ đếm dùng chung của runtime, theo scope (intent, hoặc goal của run) và theo site. `budget.maxWritesPerMinute` của run chỉ có thể hạ các mức trần này; giá trị thiếu, bằng 0, âm hoặc không phải số nghĩa là dùng mức trần, không bao giờ là không giới hạn. Hết budget thì lệnh gọi bị hoãn với `write_budget_exceeded`.

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `AGENT_MAX_WRITES_PER_MINUTE` | ✗ | Số lần ghi mỗi phút theo scope (mặc định `600`, khoảng 1–10000). |
| `AGENT_SITE_MAX_WRITES_PER_MINUTE` | ✗ | Số lần ghi mỗi phút theo site, tính trên mọi agent run (mặc định `1200`, khoảng 1–100000). |

Giá trị không hợp lệ quay về mặc định kèm cảnh báo.

**Lệnh ghi của agent cần bộ đếm dùng chung.** Tool call ghi của agent, Copilot và MCP được đếm trên Redis (`REDIS_URL`, Docker/Node) hoặc binding Durable Object `PAGEVIEW_COUNTER` (Cloudflare Workers). Việc kiểm tra fail closed: không có bộ đếm, hoặc khi bộ đếm lỗi, mọi lệnh ghi của agent bị hoãn với `write_budget_exceeded` và được đếm ở `lumibase_agent_write_budget_unavailable_total{reason}`. Goal của reconciler tiếp tục thử lại tối đa mỗi giờ một lần và tự chạy tiếp khi bộ đếm hoạt động trở lại.

> **Khi nâng cấp:** `maxWritesPerMinute` đã lưu trên intent (hoặc gửi trong budget của run) cao hơn `AGENT_MAX_WRITES_PER_MINUTE` không còn được áp dụng nguyên giá trị: nó bị kẹp về mức trần. Hãy nâng mức trần nếu intent cần nhiều hơn.

### Decision model (TypeSafe Jev)

Phục vụ `POST /api/v1/ai/decisions`: trả về câu trả lời có kiểu `noul` / `choice` / `score` kèm xác suất thay vì sinh văn bản. Độc lập với `LLM_PROVIDER`; không đặt thì endpoint trả `503 DECISION_NOT_CONFIGURED`.

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `DECISION_PROVIDER` | ✗ | `typesafe` (TypeSafe Jev, gọi trực tiếp), `openrouter` (cùng System One API qua OpenRouter, tính phí vào OpenRouter), hoặc `llm` (dùng lại `LLM_PROVIDER` ở chế độ decision có cấu trúc, không có tools; câu trả lời được gắn `calibrated: false`). Đây là lựa chọn qua cấu hình, không phải tự động failover. Không đặt = tắt. |
| `DECISION_MODEL` | ✗ | Override model. Mặc định `jev-latest` (`typesafe`) hoặc `~typesafe/jev-latest` (`openrouter`). |
| `TYPESAFE_API_KEY` | Nếu provider `typesafe` | API key TypeSafe. |
| `TYPESAFE_BASE_URL` | ✗ | Override endpoint TypeSafe. Mặc định `https://api.typesafe.ai/v1`. |
| `OPENROUTER_API_KEY` | Nếu provider `openrouter` | API key OpenRouter. |
| `DECISION_TIMEOUT_MS` | ✗ | Deadline tổng cho mỗi decision, tính bằng ms, gồm cả retry và backoff (mặc định `20000`, khoảng 1000–120000). |
| `DECISION_ATTEMPT_TIMEOUT_MS` | ✗ | Timeout của một lần gọi upstream, tính bằng ms (mặc định `8000`, khoảng 500–120000), không vượt phần còn lại của deadline. |
| `DECISION_MAX_RETRIES` | ✗ | Số lần retry sau lần gọi đầu, cho 429/503/529, lỗi mạng và timeout của lần gọi (mặc định `2`, khoảng 0–5). |
| `DECISION_MAX_INPUT_BYTES` | ✗ | Giới hạn byte UTF-8 của state + questions sau khi serialize (mặc định `131072`). Vượt giới hạn → `413 DECISION_INPUT_TOO_LARGE` trước khi gọi provider. |
| `DECISION_MAX_INPUT_TOKENS` | ✗ | Budget token ước lượng cho cùng payload đó (mặc định `24000`). Cách ước lượng: khoảng 4 ký tự ASCII hoặc 1 code point không phải ASCII cho một token; không phải tokenizer của provider. |
| `DECISION_LLM_MAX_OUTPUT_TOKENS` | ✗ | Chỉ cho `llm`: trần kích thước ước lượng của câu trả lời đầy đủ (mặc định `4096`, khoảng 256–32768), giống nhau trên mọi provider. Vượt trần → `413 DECISION_INPUT_TOO_LARGE` trước khi gọi. Trần gửi lên upstream là ước lượng đó, tối thiểu 256 token. |
| `DECISION_LLM_THINKING_TOKENS` | ✗ | Chỉ cho `llm` trên Gemini/Vertex: headroom thinking cộng vào trần gửi lên upstream, không tham gia kiểm 413 (mặc định `1024`, khoảng 0–32768). Nâng nó khi `DECISION_PARSE_FAILED` lặp lại trên Gemini/Vertex; giữ tổng hai biến dưới giới hạn output của model (lỗi `400` từ upstream là `422 DECISION_VALIDATION`). Headroom bằng 0 với OpenAI/NVIDIA/Anthropic/Workers AI, vì model mặc định của chúng không reasoning; một `LLM_MODEL` reasoning sẽ dùng chung trần đó và có thể lỗi `DECISION_PARSE_FAILED` — chưa được hỗ trợ trong bản này. |
| `DECISION_SITE_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số decision được nhận mỗi site mỗi giờ (mặc định `600`, khoảng 0–1000000). Vượt mức → `429 DECISION_QUOTA_EXCEEDED`. |
| `DECISION_SITE_MAX_CONCURRENT` | ✗ | Mức trần của nền tảng cho số decision đang chạy cùng lúc mỗi site (mặc định `4`, khoảng 1–1000). Vượt mức → `429 DECISION_CONCURRENCY_LIMITED`. |
| `DECISION_SITE_TOKENS_PER_DAY` | ✗ | Mức trần của nền tảng cho số token ước lượng mỗi site mỗi ngày UTC, tính cả mọi lần gọi (mặc định `2000000`, khoảng 0–1000000000). |
| `DECISION_REVIEW_RETENTION_DAYS` | ✗ | Số ngày giữ một lần review bản nháp và feedback của nó trước khi job chạy mỗi giờ xoá (mặc định `180`, khoảng 1–3650; rỗng hoặc sai → mặc định). Review profile được giữ lại. |
| `DECISION_REFUSAL_AUDIT_WINDOW_SECONDS` | ✗ | Cửa sổ gộp các request decision bị từ chối (`403 FORBIDDEN`) trong audit log (#564): một event `ai_decision` cho mỗi site, caller và lý do trong mỗi cửa sổ, rồi ghi lại khi đếm tới 10, 100, 1000 … (mặc định `300`, khoảng 0–86400; `0` = một event cho mỗi lần từ chối). Tổng chính xác nằm ở `lumibase_ai_decision_refusals_total`. Xem [Đặc tả Hono API — AI decisions](../api/hono-api-spec.md). |

Giá trị không hợp lệ ở các biến này sẽ bị bỏ qua kèm cảnh báo và dùng giá trị mặc định. Site có thể siết ba mức trần `DECISION_SITE_*` qua setting `aiDecisions`, nhưng không thể nâng lên. Decision cũng bị tắt với một site cho tới khi site admin opt-in ở setting đó (xem [API spec → Governance](../api/hono-api-spec.md)).

### Embedding, rerank và governed retrieval (ADR-016)

Cấu hình tách khỏi `LLM_PROVIDER`. Mọi lời gọi model — generation, decision, embedding, rerank — đi qua một đường phân giải duy nhất (`apps/cms/src/services/ai-provider-resolution.ts`); một deployment có thể đăng ký resolver `aiProviders` để chọn provider, model và credential theo từng site. Xem [Governed retrieval](../features/governed-retrieval.md).

| Biến | Bắt buộc | Mô tả |
|----------|----------|-------------|
| `EMBEDDING_PROVIDER` | ✗ | `voyage`, `openai`, `workers-ai`, `echo` (chỉ development/test) hoặc `none` (tắt). Đã đặt thì không bao giờ fallback sang provider khác; thiếu credential là lỗi. Không đặt thì giữ cách chọn cũ theo `LLM_PROVIDER`. |
| `EMBEDDING_MODEL` | ✗ | Model embedding, ví dụ `voyage-4-lite` (mặc định của Voyage). |
| `EMBEDDING_DIMENSIONS` | ✗ | Số chiều đầu ra cho Voyage: `256`, `512`, `1024` (mặc định) hoặc `2048`. |
| `VOYAGE_API_KEY` | Nếu embedding hoặc rerank là `voyage` | API key của Voyage AI. |
| `VOYAGE_API_BASE_URL` | Không | Endpoint Voyage cho embedding và rerank. Mặc định `https://api.voyageai.com/v1`. Key do MongoDB Atlas cấp (AI Model APIs) chỉ dùng được ở `https://ai.mongodb.com/v1`, nên đặt giá trị đó khi dùng key loại này. Mọi host khác bị từ chối ngay lúc cấu hình, nên key và nội dung không bao giờ đi tới endpoint nào ngoài hai endpoint này. Với endpoint Atlas, đích đến egress là `mongodb-atlas` chứ không phải `voyage`: site cần một quyền transfer ghi rõ `mongodb-atlas`. |
| `RERANK_PROVIDER` | ✗ | `voyage` hoặc `none` (mặc định). |
| `RERANK_MODEL` | ✗ | Model rerank, ví dụ `rerank-3-lite` (mặc định của Voyage). |
| `LUMIBASE_RETRIEVAL_INDEX` | ✗ | `true` bật chỉ mục chunk cho retrieval, do consumer `content-indexing` duy trì, và cho `aiContentAssist` lấy mẫu theo độ liên quan. Cần MeiliSearch. Mặc định tắt. |
| `LUMIBASE_RETRIEVAL_ENGINE` | ✗ | `meili` (mặc định) hoặc `pgvector`. `pgvector` lưu chunk trong PostgreSQL (cần extension `vector` và migration 0076) và không cần MeiliSearch. |
| `RETRIEVAL_INDEX_DESTINATION` | ✗ | Mã đích của search engine khi nó được host bên ngoài deployment. Khi đó việc index còn cần thêm grant `transfer` tới đích này. |
| `AI_SITE_EMBEDDING_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lần gọi provider để embedding tài liệu mỗi site mỗi giờ (mặc định `2000`, khoảng 0–1000000). Indexer retrieval trừ quota cho mỗi lần gọi trước khi gửi; vượt mức thì các item được index không có vector và bị hoãn (ghi log `AI_EMBEDDING_QUOTA_EXCEEDED`, xếp hàng lại cho giờ kế tiếp); embedding query chuyển sang tìm kiếm lexical. `0` là tắt embedding. Site chỉ có thể siết chặt hơn bằng `aiEmbedding.requestsPerHour`. |
| `AI_SITE_EMBEDDING_TOKENS_PER_DAY` | ✗ | Mức trần của nền tảng cho số token đầu vào ước tính khi embedding tài liệu mỗi site mỗi ngày UTC (mặc định `5000000`, khoảng 0–1000000000). Vượt mức → `AI_EMBEDDING_BUDGET_EXCEEDED`, các item bị hoãn sang ngày UTC kế tiếp. Site chỉ có thể siết chặt hơn bằng `aiEmbedding.budgetPerDay`. Bộ đếm nằm trong cache của runtime; nếu cache không dùng được thì embedding bị từ chối (`AI_EMBEDDING_QUOTA_UNAVAILABLE`). |
| `AI_SITE_RERANK_REQUESTS_PER_HOUR` | ✗ | Mức trần của nền tảng cho số lần gọi provider rerank mỗi site mỗi giờ (mặc định `1000`, khoảng 0–1000000). Retrieval trừ quota cho mỗi lần rerank trước khi gửi; vượt mức thì không gọi provider và các item được trả về theo thứ tự của engine kèm `degraded: rerank-quota` (`AI_RERANK_QUOTA_EXCEEDED`). `0` là tắt rerank. Site chỉ có thể siết chặt hơn bằng `aiRerank.requestsPerHour`. |
| `AI_SITE_RERANK_TOKENS_PER_DAY` | ✗ | Mức trần của nền tảng cho số token rerank tính phí ước tính mỗi site mỗi ngày UTC (mặc định `5000000`, khoảng 0–1000000000), đếm theo cách reranker tính tiền: token của query × số tài liệu + token của các tài liệu. Vượt mức → `AI_RERANK_BUDGET_EXCEEDED`, vẫn trả kết quả không rerank. Site chỉ có thể siết chặt hơn bằng `aiRerank.budgetPerDay`. Nếu cache của runtime không dùng được thì rerank bị từ chối (`AI_RERANK_QUOTA_UNAVAILABLE`). |

Nội dung nào được index hay được gửi tới provider là policy theo từng site (setting `aiRetrieval`), không phải biến môi trường. Không có setting này thì field `none` và `internal` được index và không có gì được gửi ra provider bên ngoài.

---
<!-- check-parity: allow inline-code -->

## Email

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `LUMIBASE_SMTP_URL` | Docker: nếu bật email | Chuỗi kết nối SMTP dạng nodemailer, vd `smtps://user:pass@smtp.example.com:465` |
| `EMAIL` (binding) | Workers: nếu bật email | Binding `send_email` của Cloudflare Email Sending (`[[send_email]]`, `name = "EMAIL"`). Nếu thiếu, Worker quay về MailChannels, vốn từ chối gửi không kèm xác thực |
| `LUMIBASE_MAIL_FROM` | Nên có | Địa chỉ người gửi (vd `noreply@mail.yourdomain.com`). Trên Workers, domain của nó phải đã onboard vào Email Sending |
| `LUMIBASE_MAIL_REPLY_TO` | ✗ | Reply-To mặc định |
| `LUMIBASE_MAIL_ENABLED` | ✗ | Đặt `false` để tắt toàn bộ gửi email |

Hướng dẫn đầy đủ: [Email service](../features/email-service.md).

---
<!-- check-parity: allow inline-code -->

## SCIM provisioning

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `SCIM_TOKEN` | Nếu bật SCIM | Bearer token xác thực endpoint `/scim/v2/` |

---
<!-- check-parity: allow inline-code -->

## Pressure limiter (Docker / Node.js)

CMS chạy bằng Docker có cơ chế bảo vệ quá tải cho event loop Node.js. Khi bật và process bị nghẽn, API sẽ trả nhanh HTTP `503` với envelope `SERVICE_UNAVAILABLE`, header `Retry-After` và `X-Lumi-Overload` thay vì để request xếp hàng đến lúc container mất phản hồi. Mặc định `/health` và `/metrics` được bỏ qua để vẫn kiểm tra được tình trạng instance.

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_PRESSURE_LIMITER_ENABLED` | Chỉ Docker | `true` | Bật guard quá tải Node.js. Chỉ đặt `false` tạm thời khi đang scale hoặc tối ưu endpoint gây nghẽn. |
| `LUMIBASE_PRESSURE_LIMITER_SAMPLE_INTERVAL` | ✗ | `250` | Chu kỳ đo pressure, đơn vị mili giây. |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_DELAY` | ✗ | `1000` | Độ trễ event loop tối đa, đơn vị mili giây, trước khi API trả `503`. Đặt `false` để tắt ngưỡng này. |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_UTILIZATION` | ✗ | `false` | Ngưỡng utilization tùy chọn, ví dụ `0.99`. Mặc định tắt để tránh reject nhầm khi CPU đang bận nhưng vẫn xử lý hữu ích. |
| `LUMIBASE_PRESSURE_LIMITER_RETRY_AFTER` | ✗ | `5` | Số giây ghi trong header `Retry-After`. |
| `LUMIBASE_PRESSURE_LIMITER_EXCLUDED_PATHS` | ✗ | `/health,/metrics` | Danh sách prefix phân tách bằng dấu phẩy vẫn được phục vụ khi guard phát hiện quá tải. |

---
<!-- check-parity: allow inline-code -->

## Rate limiting

Một throttle cửa sổ-cố-định bảo vệ API đã xác thực. Nó key theo principal (user → API key → IP) và scope theo site. Khi vượt ngưỡng, nó trả HTTP `429` với envelope `RATE_LIMITED` kèm `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, và `Retry-After`. Nó fail open nếu cache không khả dụng, nên là defence-in-depth chứ không phải quota cứng.

**Mặc định fail-open.** Mọi rate limiter request (`LUMIBASE_RATE_LIMIT_*`, `LUMIBASE_AI_IP_RATE_LIMIT`, các limiter của webhook công khai) đều cho request đi qua khi kho của nó không khả dụng, trừ khi đặt `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true`. Trên Cloudflare khi thiếu binding counter, hoặc khi counter lỗi, limiter còn chuyển sang cửa sổ bộ nhớ theo từng isolate, gần như không giới hạn khi có nhiều isolate; nó cảnh báo một lần và đếm mỗi lần kiểm tra như vậy trong metric `lumibase_rate_limiter_memory_fallback_total` (khác 0 nghĩa là giới hạn không được chia sẻ). Chi phí model trả phí không phụ thuộc vào các limiter này: quota generation và quota decision dùng thẳng counter và fail closed. Trên production, hãy bind một counter dùng chung (Redis trên Docker, counter Durable Object trên Workers), đặt cảnh báo cho `lumibase_rate_limiter_memory_fallback_total`, và đặt `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true` nếu muốn khi limiter lỗi thì từ chối thay vì cho qua.

Import lớn có thể chạm ngân sách mặc định. Tăng `LUMIBASE_RATE_LIMIT_MAX` và ưu tiên endpoint bulk — xem [Nhập dữ liệu](../features/data-import.md).

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_RATE_LIMIT_MAX` | ✗ | `300` | Số request tối đa mỗi cửa sổ, mỗi principal, mỗi site. |
| `LUMIBASE_RATE_LIMIT_WINDOW_S` | ✗ | `60` | Độ dài cửa sổ, đơn vị giây. |
| `LUMIBASE_RATE_LIMIT_DISABLED` | ✗ | (không đặt) | Đặt `true` để tắt hẳn throttle. |
| `LUMIBASE_RATE_LIMIT_FAIL_CLOSED` | ✗ | (không đặt) | `true` → rate limiter request nào có kho không khả dụng sẽ trả `503 RATE_LIMIT_UNAVAILABLE` thay vì cho request đi qua. Mặc định là fail-open, để limiter lỗi không làm sập API. Không ảnh hưởng quota generation và quota decision của AI, vốn luôn fail closed. |
| `LUMIBASE_DELIVER_RATE_LIMIT` | ✗ | `1200` | Số request tối đa mỗi phút, theo IP client, trên Delivery API công khai (`/api/v1/deliver/*`). `0` là tắt. Xem [Caching — penetration](../features/caching.md). |
| `LUMIBASE_CHAT_AGENT_RATE_LIMIT` | ✗ | `600` | Số request tối đa mỗi phút, theo IP client, trên các route chat-agent public (`/api/v1/chat-agent/slack/*`, `/api/v1/chat-agent/webhook/*`), kiểm tra trước khi nạp integration hay giải mã signing secret. Khoá chỉ theo IP, nên đổi site id hay integration id liên tục vẫn dùng chung một budget. Vượt → `429 RATE_LIMITED` kèm `Retry-After`. `0` là tắt. Kho lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. Slack gửi từ các địa chỉ dùng chung và gửi lại khi chưa được xác nhận; hãy để rộng rãi. Bỏ qua khi không biết IP client (không dùng chung một bucket cho các client không xác định được); đứng sau reverse proxy thì giới hạn tính theo địa chỉ của proxy, trừ khi proxy được tin cậy. Xem [Chat agent](../features/chat-agent.md). |
| `LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS` | ✗ | `300` | Cửa sổ gộp các dòng audit `chat_agent_signature_rejected` theo integration và lý do: lần từ chối đầu tiên, rồi lần thứ 10, 100, … ghi một dòng kèm số đếm. `0` ghi một dòng cho mỗi lần từ chối. Khoảng `0`–`86400`; giá trị không hợp lệ quay về mặc định. |
| `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT` | ✗ | `600` | Số request tối đa mỗi phút, theo IP client, trên webhook deploy công khai (`/api/v1/deployments/webhook/*`), kiểm tra trước khi đọc secret webhook của site (#867). Khoá chỉ theo IP, nên đổi site id liên tục vẫn dùng chung một budget. Vượt → `429 RATE_LIMITED` kèm `Retry-After`. `0` là tắt. Kho lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. Xem [Deployment integrations](../features/deployment-integrations.md). |
| `LUMIBASE_AI_IP_RATE_LIMIT` | ✗ | `300` | Số request tối đa mỗi phút, theo IP client và theo site, trên `/api/v1/ai/*`, kiểm tra trước xác thực (#564). Vượt → `429 RATE_LIMITED` kèm `Retry-After`. `0` là tắt; bỏ qua khi không biết IP client. Kho lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. |
| `LUMIBASE_TRUSTED_PROXIES` | ✗ | (không đặt) | Danh sách IP và khối CIDR, phân tách bằng dấu phẩy (`10.0.0.0/8, 2001:db8::/32`), của các reverse proxy đứng trước CMS Docker/Node. Chỉ khi TCP peer nằm trong danh sách này, CMS mới đọc `X-Forwarded-For`, duyệt từ phải sang trái: bỏ qua các proxy có trong danh sách và lấy mục đầu tiên còn lại làm client (nếu mục đó không phải IP thì dùng socket peer). Ngược lại nó dùng socket peer, nên client không tự chọn được bucket rate limit. Trên Docker/Node, `CF-Connecting-IP` không bao giờ được tin. Một mục IPv4 cũng khớp peer dạng IPv4-mapped (`::ffff:a.b.c.d`). Mục sai cú pháp bị bỏ qua và mục `/0` tin mọi client; cả hai đều ghi cảnh báo vào log. Sau proxy mà không đặt biến này thì mọi client dùng chung bucket của proxy. `docker/docker-compose.tls.yml` mặc định đặt nó là các dải private của Docker. Không dùng trên Cloudflare Workers, nơi luôn lấy `CF-Connecting-IP`. Xem [Triển khai Docker](./docker.md). |
| `LUMIBASE_AP_INBOX_RATE_LIMIT` | ✗ | `300` | Số request tối đa mỗi phút, theo IP client, trên inbox ActivityPub (`POST /api/ap/inbox`). Khoá chỉ theo IP, nên đổi site liên tục vẫn dùng chung một budget. Vượt → `429 RATE_LIMITED` kèm `Retry-After`. `0` là tắt; bỏ qua khi không biết IP client. Kho lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. Xem [Memberships — Fediverse](../features/memberships.md). |
| `LUMIBASE_FORMS_RATE_LIMIT` | ✗ | `20` | Số lần gửi biểu mẫu tối đa mỗi phút cho mỗi IP (`POST /api/v1/forms/:formId/submissions`). Vượt quá → `429 RATE_LIMITED` kèm `Retry-After`. `0` là tắt. Xem [Biểu mẫu](../features/forms.md). |
| `LUMIBASE_FORMS_FORM_RATE_LIMIT` | ✗ | `300` | Số lần gửi tối đa mỗi phút cho một biểu mẫu, tính chung mọi client. `0` là tắt. |
| `LUMIBASE_FORMS_SITE_DAILY_LIMIT` | ✗ | `5000` | Số lần gửi được lưu tối đa mỗi ngày cho một site; một IP dùng được một phần mười. `0` là tắt cả hai. Giới hạn này và hai giới hạn ở trên trả `503 RATE_LIMIT_UNAVAILABLE` khi không truy cập được rate limiter. |
| `LUMIBASE_FORMS_MAX_BODY_BYTES` | ✗ | `65536` | Kích thước body lớn nhất của một lần gửi. Luôn nằm giữa `1024` và `262144`. Vượt quá → `413 PAYLOAD_TOO_LARGE`. |
| `LUMIBASE_FORMS_READ_RATE_LIMIT` | ✗ | `120` | Số lần đọc biểu mẫu công khai tối đa mỗi phút cho mỗi IP (`GET /api/v1/forms/:formId/public`). `0` là tắt. |
| `LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT` | ✗ | `60` | Số email thông báo tối đa mỗi giờ cho một biểu mẫu. Câu trả lời vượt mức vẫn vào hộp thư. `0` là tắt. |
| `FORMS_NOTIFY_MAILS_PER_DAY` | ✗ | `500` | Số người nhận tối đa mà email thông báo biểu mẫu của một site tới được mỗi ngày UTC (`0`–`1000000`). `0` là không gửi. Không gửi gì khi không đếm được. Site có thể hạ mức này bằng setting `formsMail` (`{ "recipientsPerDay": n }`), không nâng được. |
| `LUMIBASE_FORMS_CHALLENGE_PROVIDER` | ✗ | (chưa đặt) | Bước xác minh là người cho biểu mẫu có yêu cầu: `turnstile` hoặc `hcaptcha`. Cần hai biến bên dưới; thiếu chúng thì không mở được biểu mẫu như vậy. |
| `LUMIBASE_FORMS_CHALLENGE_SITE_KEY` | ✗ | (chưa đặt) | Site key công khai của nhà cung cấp, được gửi cho trình duyệt. |
| `LUMIBASE_FORMS_CHALLENGE_SECRET` | ✗ | (chưa đặt) | Khoá bí mật của nhà cung cấp. Không đưa vào repository. |
| `LUMIBASE_AP_FETCH_PER_HOST` | ✗ | `300` | Số lần lấy actor/khoá ActivityPub ra ngoài mỗi phút cho request vào inbox chưa được xác minh, theo từng cặp site và host từ xa. Được tính sau budget theo IP client (30 mỗi IP, IPv6 theo /64; bị bỏ qua khi không biết IP client) và budget theo site (120). Vượt bất kỳ budget nào, hoặc lấy khoá lỗi tạm thời, thì `Follow`, `Undo` hay `Delete` nhận `503` kèm `Retry-After`. `0` = không giới hạn. Request ký bằng key id đã lưu của follower dùng budget riêng. |
| `LUMIBASE_AP_FETCH_GLOBAL` | ✗ | `1000` | Số lần fetch ActivityPub ra ngoài cho request vào inbox chưa xác minh mỗi phút trên toàn bộ deployment, giới hạn vẫn giữ khi không biết IP client. 20 lần fetch đầu tiên mỗi phút của một site vẫn được nhận khi budget này đã hết. `0` = không giới hạn. Kho lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`. |
| `LUMIBASE_AP_MAX_FOLLOWERS` | ✗ | `20000` | Số follower ActivityPub mỗi site; `Follow` mới vượt mức nhận `429 FOLLOWER_LIMIT` kèm `Retry-After` (thử lại được). `0` = không giới hạn. |
| `LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST` | ✗ | `1000` | Số follower ActivityPub mỗi site đến từ một domain, tính cả subdomain (registrable domain theo Public Suffix List, ví dụ `example.co.uk`, `alice.github.io`). Là mặc định cho mọi site; admin của site có thể đặt giới hạn riêng hoặc miễn giới hạn cho một số domain trong cài đặt ActivityPub. `0` = không giới hạn. |
| `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY` | ✗ | `10` | Số magic link của member mỗi địa chỉ email mỗi ngày UTC (ngoài mức 5 mỗi 15 phút); vượt mức thì thêm một link mỗi giờ đồng hồ. Vượt thì request vẫn trả `202` nhưng không gửi thư. `0` = không giới hạn. |
| `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` | ✗ | `500` | Số magic link của member mỗi site mỗi giờ, đếm riêng cho lần đăng nhập của member đã có và cho lần đăng ký; link đăng nhập đầu tiên trong ngày UTC của một member lấy từ ngân sách riêng gấp 20 lần giá trị này, nên request lặp lại không thể làm cạn lượt đăng nhập của member khác. Vượt thì request vẫn trả `202` nhưng không gửi thư. `0` = không giới hạn. |
| `LUMIBASE_NEGATIVE_CACHE_TTL` | ✗ | `30` | TTL tombstone (giây) cho các trường hợp xác nhận không tồn tại trên đường đọc công khai, trước khi cộng jitter ±20%. `0` là tắt. |

---
<!-- check-parity: allow inline-code -->
<!-- check-parity: allow links -->
<!-- Lý do waiver: link tới `graphql-api-spec.md` mang anchor trong trang, và
     heading bên VI là "## Chống lạm dụng" nên slug bắt buộc khác EN
     (#abuse-guards). Trỏ về anchor EN sẽ thành link chết trong bản VI. -->

## Imports

Import collection chạy nền (`POST /api/v1/imports`, xem [Data import](../features/data-import.md#job-import-chạy-nền)). Các giá trị áp dụng như nhau trên Workers (binding) và Docker (biến môi trường).

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `IMPORT_TIMEOUT` | ✗ | `3600` | Số giây một job được chạy, tính từ bước đầu tiên. Quá mức này job kết thúc với `timed_out`; các dòng đã ghi vẫn được giữ. |
| `IMPORT_MAX_CONCURRENCY` | ✗ | `20` | Số job chạy cùng lúc trên mỗi site. Job vượt quá giữ trạng thái `queued` cho tới khi có job xong. |
| `IMPORT_MAX_BYTES` | ✗ | `52428800` | Kích thước upload lớn nhất, tính bằng byte (50 MiB). File lớn hơn nhận `413 PAYLOAD_TOO_LARGE`. |
| `IMPORT_CHUNK_SIZE` | ✗ | `500` | Số dòng ghi trong mỗi bước (tối đa `5000`). Bước nhỏ phản hồi lệnh huỷ nhanh hơn; bước lớn xong sớm hơn. |
| `IMPORT_MAX_PENDING_JOBS` | ✗ | `100` | Số job một site được có ở trạng thái `queued` hoặc `running` cùng lúc. Upload tiếp theo nhận `429 LIMIT_EXCEEDED`. |
| `IMPORT_MAX_PENDING_BYTES` | ✗ | `209715200` | Tổng dung lượng file đã upload, tính bằng byte, một site được có ở trạng thái `queued` hoặc `running` cùng lúc (200 MiB). Không bao giờ nhỏ hơn `IMPORT_MAX_BYTES`. Upload tiếp theo nhận `429 LIMIT_EXCEEDED`. |

---

## Content Environments

Mức trần của nền tảng cho [Content Environments](../features/content-environments.md) (`/api/v1/environments`). Admin của site có thể hạ `maxPerSite` và `maxItemsPerFork` cho site của mình bằng các setting `environments.maxPerSite` và `environments.maxItemsPerFork` (`{ "value": n }`), không bao giờ nâng lên: giá trị vượt mức trần bị từ chối với `400 SETTING_LIMIT_EXCEEDS_PLATFORM` (và bị bỏ qua khi import config hay restore backup; hai đường này cũng không bao giờ ghi hay xoá các key `environment.*` do nền tảng sở hữu). Giá trị không hợp lệ bị bỏ qua kèm cảnh báo và mặc định được áp dụng. Các giá trị áp dụng như nhau trên Workers (binding) và Docker (biến môi trường).

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `ENVIRONMENTS_MAX_PER_SITE` | ✗ | `3` | Số environment (chưa archived) trên mỗi site gốc, khoảng 1–100. Vượt mức → `409 ENVIRONMENT_LIMIT_REACHED`. |
| `ENVIRONMENTS_MAX_PER_ORGANIZATION` | ✗ | `20` | Số environment trên toàn bộ site của một organization (mỗi lần fork tạo một site trong đó), khoảng 1–10000. Vượt mức → `409 ENVIRONMENT_ORGANIZATION_LIMIT_REACHED`. |
| `ENVIRONMENTS_MAX_ITEMS_PER_FORK` | ✗ | `50000` | Số item một lần fork được sao chép, khoảng 1–1000000. Vượt mức → `409 ENVIRONMENT_TOO_LARGE`. |
| `ENVIRONMENTS_MAX_FILES_PER_FORK` | ✗ | `100000` | Số dòng metadata file một lần fork sao chép (toàn bộ, bất kể content scope), khoảng 1–10000000. Vượt mức → `409 ENVIRONMENT_TOO_LARGE`. Site có nhiều file hơn không tạo được environment cho tới khi operator nâng giá trị này. |
| `ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK` | ✗ | `20000` | Số collection, field, relation, role, policy, permission, setting, webhook, flow, operation và folder một lần fork sao chép, khoảng 1–1000000. Vượt mức → `409 ENVIRONMENT_TOO_LARGE`. |
| `ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR` | ✗ | `10` | Số environment một site được tạo mỗi giờ, kể cả những cái đã xoá, khoảng 1–1000. Vượt mức → `429 ENVIRONMENT_RATE_LIMITED` kèm `Retry-After`; cũng bị từ chối khi runtime không có rate limiter (fail closed). |
| `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` | ✗ | `30` | Số environment mà các site của một organization được tạo chung mỗi giờ, kể cả những cái đã xoá, khoảng 1–10000. Kiểm sau rate theo site; vượt mức → `429 ENVIRONMENT_RATE_LIMITED` (`details.scope: "organization"`) kèm `Retry-After`. |
| `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` | ✗ | `100` | Số lần ghi mà một content promote hay merge áp dụng ngay trong request, khoảng 0–2000. Vượt mức thì lần áp dụng trả `202` và tick mỗi phút làm nốt ở nền (`0`: mọi lần áp dụng đều chạy ở nền). |
| `ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS` | ✗ | `2` | Số dry run promote và merge chạy cùng lúc trên mỗi site gốc, khoảng 1–100. Vượt mức → `429 ENVIRONMENT_DRY_RUN_BUSY`. |
| `ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS` | ✗ | `20` | Số merge run mỗi environment được giữ dữ liệu undo, khoảng 1–10000. Run cũ hơn không thể undo nữa (`409 NOT_REVERTIBLE`). |
| `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS` | ✗ | `30` | Số ngày một merge run giữ dữ liệu undo, khoảng 1–3650. Tick mỗi phút sẽ dọn, dù environment có được merge lại hay không. |
| `ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS` | ✗ | `365` | Số ngày một run promote, merge hay hoàn tác còn nằm trong lịch sử, khoảng 1–36500; không bao giờ ngắn hơn `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS` (được nâng lên bằng nó). Dòng cũ hơn bị tick mỗi phút xoá theo lô; run còn `running` sau 24 giờ được đánh dấu `failed` trước. Revision vẫn ghi run đó trong `sources`; audit log giữ metadata của nó. |

---

## GraphQL

Mọi operation GraphQL đều được validate trước khi chạy, đối chiếu với một giới hạn độ sâu và một giới hạn chi phí tĩnh, từ chối các query sâu hoặc rộng bất thường ngay ở tầng parse (CWE-770). Độ sâu là hằng số compile-time (12); chi phí thì tinh chỉnh được. Tăng `LUMIBASE_GQL_MAX_COST` nếu một query hợp lệ bị từ chối. Xem [`graphql-api-spec.md`](../api/graphql-api-spec.md#chống-lạm-dụng).

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_GQL_MAX_COST` | ✗ | `1000` | Chi phí tĩnh tối đa chấp nhận cho mỗi operation. |
| `LUMIBASE_GQL_DEFAULT_LIST_SIZE` | ✗ | `20` | Hệ số nhân chi phí cho một list field không có argument phân trang literal (hoặc là variable). |
| `LUMIBASE_GQL_MAX_LIST_MULTIPLIER` | ✗ | `100` | Trần clamp cho hệ số nhân chi phí của một list field bất kỳ. |
| `LUMIBASE_GQL_PUBLIC_MAX_COST` | ✗ | `300` | Chi phí tĩnh tối đa cho một operation ẩn danh (realm public). |
| `LUMIBASE_GQL_PUBLIC_MAX_DEPTH` | ✗ | `8` | Độ sâu field tối đa cho một operation ẩn danh (realm public). |

---
<!-- check-parity: allow inline-code -->

## Observability

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `PROMETHEUS_ENABLED` | Chỉ Docker | `true` để phơi bày endpoint `/metrics` |
| `LOG_LEVEL` | ✗ | Mức log: `debug`, `info`, `warn`, `error` (mặc định: `info`) |
| `LOG_FORMAT` | ✗ | `json` (mặc định) hoặc `pretty` (local dev) |

### Telemetry sử dụng

Telemetry sử dụng ẩn danh tắt theo mặc định và không có endpoint dựng sẵn. Xem [Mốc kích hoạt và telemetry sử dụng](../operations/usage-telemetry.md) để biết chính xác những gì được gửi.

| Biến | Bắt buộc | Mặc định | Mô tả |
|------|----------|----------|-------|
| `LUMIBASE_TELEMETRY_ENABLED` | ✗ | (không đặt) | Đặt `true` để opt-in. Không gửi gì trừ khi `LUMIBASE_TELEMETRY_ENDPOINT` cũng được đặt. |
| `LUMIBASE_TELEMETRY_ENDPOINT` | ✗ | (không đặt) | URL nhận các sự kiện. Chỉ `https:`, hoặc `http:` tới `localhost`. |
| `LUMIBASE_TELEMETRY_DISABLED` | ✗ | (không đặt) | Đặt `true` để tắt telemetry. Thắng `LUMIBASE_TELEMETRY_ENABLED`. |
| `DO_NOT_TRACK` | ✗ | (không đặt) | `1` tắt telemetry, giống `LUMIBASE_TELEMETRY_DISABLED`. |

---
<!-- check-parity: allow inline-code -->

## Binding Cloudflare

Cấu hình các binding này trong `apps/cms/wrangler.toml` (không phải biến môi trường):

| Binding | Loại | Mục đích |
|---------|------|----------|
| `HYPERDRIVE` | Hyperdrive | Pool kết nối PostgreSQL |
| `HYPERDRIVE_SYSTEM` | Hyperdrive (tuỳ chọn) | System role (`BYPASSRLS`) cho handler scheduled/queue và route hệ thống; bắt buộc khi `LUMIBASE_DB_RLS=enforce` |
| `CONFIG_CACHE` | KV Namespace | Cache schema, permission và settings |
| `MEDIA` | R2 Bucket | Lưu trữ object media/file |
| `SITE_ROOM` | Durable Object | Điều phối WebSocket theo từng site (realtime) |
| `MEMBERSHIP_FILTER` | Durable Object (tuỳ chọn) | Các bit của account filter; không hoạt động trừ khi `LUMIBASE_ACCOUNT_FILTER=true` |
| `AI` | Workers AI | Binding Workers AI cho provider LLM `workers-ai` |

```toml
# trích wrangler.toml
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "<your-hyperdrive-id>"

[[kv_namespaces]]
binding = "CONFIG_CACHE"
id = "<your-kv-namespace-id>"

[[r2_buckets]]
binding = "MEDIA"
bucket_name = "lumibase-media"

[durable_objects]
bindings = [{ name = "SITE_ROOM", class_name = "SiteRoom" }]
```

---
<!-- check-parity: allow inline-code -->

## Checklist bảo mật

Trước khi deploy lên production, xác minh:

- [ ] `JWT_SECRET` dài ít nhất 32 ký tự và lưu dưới dạng Wrangler Secret hoặc Docker secret
- [ ] `LUMIBASE_DEV_AUTH` KHÔNG được đặt `true`
- [ ] Chỉ bật `LUMIBASE_ALLOW_ORG_SIGNUP` khi chủ động cho phép đăng ký organization
- [ ] Credential database lưu dưới dạng secret, không nằm trong file `.env` commit vào git
- [ ] `S3_SECRET_KEY` lưu dưới dạng secret
- [ ] `RESEND_API_KEY` lưu dưới dạng secret
- [ ] CORS được cấu hình chỉ cho phép domain Studio và consumer của bạn
- [ ] Khi dùng `LLM_PROVIDER` trả phí, các mức trần `AI_SITE_*` / `AI_PRINCIPAL_REQUESTS_PER_HOUR` khớp với mức chi bạn chấp nhận, và rate limiter dùng counter chung (`lumibase_rate_limiter_memory_fallback_total` giữ ở `0`)
