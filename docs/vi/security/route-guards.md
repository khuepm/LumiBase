---
version: 11
lastUpdated: 2026-12-25T07:19:03.385Z
sourceLang: en
translatedFrom: en
sourceHash: a06700693964fd10
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T07:19:03.385Z
codeVerifiedHash: a06700693964fd10
codeVerifiedClaims: 34
---

# Route guards — the `/api/v1` security chain

Mọi request API đã xác thực đi qua một chuỗi middleware cố định
được gắn trong `apps/cms/src/index.ts`:

```
withTenant → withDb → withAuth → withSiteMembership → requireSetupComplete
  → withStudioAccess → withControlPlaneAccessGuard → withFileUploadPolicy → withRls
```

Mỗi lớp trả lời một câu hỏi, theo thứ tự:

| Lớp | Câu hỏi | Thất bại |
| --- | --- | --- |
| `withTenant` | Request này dành cho site nào? (`X-Lumi-Site`) | 400 |
| `withAuth` | Ai đang gọi? (CF Access / JWT tùy chỉnh / API key / dev token) | 401 `UNAUTHENTICATED` |
| `withSiteMembership` | Principal này có được phép trên **site đó** không? (thành viên `user_sites`; API key đã được khớp site bởi `withAuth`) | 403 `TENANT_FORBIDDEN` |
| `withTenantState` | Site có đang nhận request này không? Gắn ngay sau `withSiteMembership`, trước `withRateLimit`, nên chỉ thành viên mới được cho biết chế độ và `reasonCode` của nó; người khác nhận site bị đình chỉ dưới dạng `404 TENANT_NOT_FOUND`. Chỉ cho đi qua, trừ khi deployment đã đăng ký một tenant state guard; xem [Điểm mở rộng nền tảng](../architecture/platform-extension-points.md#tenant-state-guard). | 403 `TENANT_READ_ONLY` / `TENANT_SUSPENDED`, hoặc 404 `TENANT_NOT_FOUND` |
| `withStudioAccess` | Principal này có được dùng bề mặt Studio không? (`appAccess`, TFA) | 403 `APP_ACCESS_DENIED` / `TFA_REQUIRED` |
| `withControlPlaneAccessGuard` | Đây có phải đường dẫn quản trị hệ thống không? Nếu vậy đòi hỏi một principal admin ngay cả khi route quên kiểm tra của chính nó. Principal admin là role có tên đúng `admin`/`administrator`, hoặc một **user** đã đăng nhập có role cấp quyền admin trong site đang dùng (`access.admin`); API key, principal ẩn danh và session audience `frontend` không bao giờ đủ điều kiện qua bundle. Một ngoại lệ: `GET /api/v1/permissions/me` cho qua mọi principal đã xác thực, vì nó chỉ trả bundle quyền của chính người gọi. | 403 `CONTROL_PLANE_FORBIDDEN` |
| `withRls` | Kiểm tra đứng sau lớp chốt Postgres RLS: với `LUMIBASE_DB_RLS=enforce` nó trả `503 RLS_UNAVAILABLE` khi db của request chưa được scope theo site của request. Bản thân scope do `withDb` áp (B130). | — |
| `withSystemDb` | Db của system role (BYPASSRLS, không scope) cho các router không có site scope: setup, recovery, `/scim/v2`, git OAuth callback (B130). | — |

## Quy tắc khi thêm hoặc thay đổi route

1. **Bề mặt `/api/v1` mới → phân loại nó trước.** Content plane (phân quyền
   theo từng item), Studio management plane (`STUDIO_ACCESS_PATH_PREFIXES` trong
   `middleware/studio-access.ts`), hoặc control plane (`CONTROL_PLANE_PATHS` trong
   `middleware/control-plane-access-guard.ts`). Các tiền tố control-plane PHẢI được
   thêm vào danh sách guard — chỉ `adminOnly` theo từng route là không đủ,
   vì một refactor sau này có thể bỏ nó (đó chính xác là cách hồi quy extensions
   đã xảy ra).
2. **Không bao giờ thêm một đường dẫn vào danh sách bypass/public mà không có test.** Các danh sách bypass
   nằm trong `middleware/auth.ts` (xác thực), và các
   tập `PUBLIC_AUTH_PATHS` trong `middleware/site-membership.ts` và
   `middleware/studio-access.ts`. Một đường dẫn bỏ qua `withAuth` sẽ tới
   handler của nó mà **không có principal nào cả** — handler không được đọc
   `c.get('auth')` mà không xử lý `undefined`.
3. **Guard theo từng route kết hợp với, không bao giờ thay thế, chuỗi.** `adminOnly`,
   `requireSiteAdmin`, `requireSchemaPermission`, các kiểm tra phê duyệt HITL v.v.
   chạy *bên trong* các route; chuỗi ở trên là biện pháp dự phòng.
4. **Các bề mặt điều phối động (extensions, agent harness, flows) là
   control-plane.** Bất cứ thứ gì nạp và thực thi mã đã lưu hoặc thay đổi
   trạng thái agent đòi hỏi một principal admin trước khi handler chạy.
   Một ngoại lệ đóng (#1116): API key theo agent qua được cả hai guard ngoài với
   các route trong `AGENT_SCOPED_ROUTES`
   (`services/agent-scoped-credential.ts`), khớp theo method và toàn bộ đường
   dẫn, khi flag của nó đang bật. `agentRouter` hỏi lại đúng câu đó một lần nữa.
   Route mới dưới `/api/v1/agent` phải được liệt kê ở đó là mở, hoặc trong
   `AGENT_SCOPE_DENIED_ROUTES` là đóng; nếu không `agent-scoped-route-matrix` sẽ
   đỏ. Xem [hợp đồng agent run](../features/agent-run-contract.md).
5. **Thay đổi admin-plane được audit theo tiền tố (#988).** Mọi POST / PUT /
   PATCH / DELETE thành công dưới một tiền tố trong `ADMIN_CHANGE_AUDIT_PREFIXES`
   (`middleware/admin-change-audit.ts`) ghi một dòng audit `admin_change`:
   người thực hiện, IP, User-Agent, request id, method, path, resource, đoạn id
   đầu tiên, status, và **tên** các field JSON cấp cao nhất đã gửi — không bao
   giờ ghi giá trị, không bao giờ ghi query string. Tiền tố control-plane hoặc
   quản trị Studio mới phải được thêm vào đó hoặc vào
   `ADMIN_CHANGE_AUDIT_EXCLUSIONS` kèm lý do; skill control-plane do agent thực
   thi ghi cùng sự kiện với `via: 'agent'` và run id. Lọc tab audit bảo mật của
   Studio theo `admin_change` để xem lại.
6. **Bề mặt có tác dụng xuất bản cần permission, không chỉ quyền vào Studio.**
   `/api/v1/pages` ghi các dòng mà deliver API phát công khai, nên nó kiểm
   `lumibase_pages::<action>` (#986) thay vì tin vào `appAccess`.
7. **Route mới mặc định không trả lời ai.** Test
   `route-authz-sweep.db.integration.test.ts` gọi mọi route đã mount với tư cách
   member không có quyền, end user, và API key không có policy. Route trả lời một
   trong số đó phải có trong `route-authz-allowlist.ts` kèm lý do. Hãy thêm kiểm
   tra trước; chỉ ghi vào danh sách khi route mở có chủ ý. Dòng không còn đúng
   cũng làm test đỏ.
8. **Kiểm tra phụ thuộc vào row thì nằm trong service.** Editorial review và
   release hỏi `content-workflow-caller.ts` về quyền của người gọi trên từng item,
   nên scheduler, agent và route nhận cùng một câu trả lời.

## Các test tripwire

`apps/cms/src/__tests__/security-guards.wiring.test.ts` khẳng định, ở mức nguồn,
rằng chuỗi vẫn được gắn đúng thứ tự, rằng `/api/v1/auth/register`
không nằm trên bất kỳ danh sách bypass nào, rằng điều phối extension động giữ `adminOnly`,
và rằng danh sách đường dẫn control-plane bao phủ các tiền tố admin đã biết. Nếu một
trong các khẳng định này làm build của bạn thất bại, bạn hoặc đã tái tạo một lỗ hổng đã được sửa
hoặc đã tái cấu trúc một guard — trong trường hợp sau, hãy cập nhật
khẳng định cùng với các test hành vi cho hình dạng mới.

Các test hành vi đi kèm:

- `middleware/__tests__/site-membership.test.ts` — từ chối xuyên tenant,
  các ngoại lệ dev/CF-Access.
- `middleware/__tests__/control-plane-access-guard.test.ts` — biện pháp dự phòng admin +
  sự kiện audit.
- `routes/extensions.test.ts` — cổng admin trên quản lý và điều phối động.
- `routes/__tests__/auth-register.test.ts` — register fail closed khi không có
  principal; ràng buộc id role member đã seed (không bao giờ là một literal role key).
- `middleware/__tests__/admin-change-audit.test.ts` — mọi tiền tố trong
  `CONTROL_PLANE_PATHS` và `STUDIO_ACCESS_PATH_PREFIXES` đều được audit hoặc
  được loại trừ kèm lý do; không giá trị field hay query string nào lọt vào
  audit trail.
- `middleware/__tests__/studio-access-session-tfa.test.ts` — `enforceTfa` có
  hiệu lực trên các route content, file, flow, AI và MCP với mọi client (#987).
- `routes/__tests__/pages-access.test.ts` — grant `lumibase_pages` và giới hạn
  phạm vi theo rule dòng trên page builder (#986).
- `platform/__tests__/tenant-state.test.ts` — ma trận chế độ, method và bề mặt
  của `withTenantState`; một site bị đình chỉ trả lời delivery công khai, các bề
  mặt công khai khác và người gọi không phải thành viên y hệt một site không tồn
  tại.

## Lịch sử sự cố (tại sao các quy tắc này tồn tại)

| Bản sửa | Lỗ hổng |
| --- | --- |
| #986 / #987 / #988 | Gia cố sau FBI FLASH CC-111626-MW (chèn nội dung bắt đầu từ credential bị lộ trên WordPress). `/api/v1/pages` nhận ghi từ mọi user Studio, dù trang được phát công khai; `enforceTfa` chỉ được kiểm với request tự nhận là Studio, nên client khác bỏ qua được; và `/auth/refresh` làm rơi `tfaVerified`, nên khi cưỡng chế thì user đã đăng ký bị từ chối sau lần gia hạn đầu tiên. Thay đổi admin-plane (extensions, flows, webhooks, settings, …) không để lại dòng audit nào. |
| PR #495 | Lớp dự phòng cũng chặn `GET /api/v1/permissions/me`, tức bundle quyền của chính người gọi. Mọi user không có role đúng tên `admin` nhận 403, nên Studio báo "không có quyền read" trên các collection mà role của họ đọc được. Ngoại lệ chỉ áp cho GET và yêu cầu có principal; phần còn lại của `/permissions` vẫn chỉ dành cho admin. |
| PR #495 (B101) | Lớp dự phòng chỉ nhận admin theo **tên** role. User được mời mang **id** role, nên user có role Administrator bị mọi route control-plane từ chối, dù `requireSiteAdmin` cho phép. Lớp dự phòng nay nhận thêm user đã đăng nhập có bundle quyền của site với `admin`; API key chưa được áp dụng, chờ #472. |
| PR #184 (đã port) | Không có kiểm tra thành viên giữa `withAuth` và các handler: bất kỳ principal đã xác thực nào cũng có thể chọn một `X-Lumi-Site` tùy ý và thao tác trên một tenant khác. |
| PR #152 (đã port) | Refactor bỏ `adminOnly` khỏi `extensionsRouter.all('/:name/*')` — người dùng không phải admin có thể thực thi các bundle endpoint với host binding. |
| PR #153/#154 | `/api/v1/agent` thiếu khỏi `CONTROL_PLANE_PATHS` — các token đặc quyền thấp có thể đọc/thay đổi trạng thái Agent Harness. |
| PR #150 | MCP server nối `collection`/`id` chưa validate vào các đường dẫn API — path traversal đến các endpoint `/api/v1/*` lân cận với token operator. |
| PR #130 (lỗi ban đầu, nay đã thay thế) | `/auth/register` ban đầu bị crash (handler đọc principal trên đường dẫn bỏ qua `withAuth`) và gán người dùng với role id `'member'`. PR #190 tạm thời khóa thành admin-only; PR #130 thay thế bằng thiết kế **dịch vụ tự phục vụ công khai** như ý định — an toàn vì role được giải quyết ở phía server thành `subscriber` không có đặc quyền và tài khoản bắt đầu ở trạng thái `invited` cho đến khi xác thực email. Register công khai trở lại, nhưng mạng lưới an toàn hiện là role phía server + xác thực, được khẳng định bởi các tripwire ở trên. |
