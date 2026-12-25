---
version: 18
lastUpdated: 2026-12-18T16:11:14.024Z
sourceLang: en
translatedFrom: en
sourceHash: c6b11251ac59a63c
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-24T22:03:48.549Z
codeVerifiedHash: c6b11251ac59a63c
codeVerifiedClaims: 198
---

# Điểm mở rộng nền tảng

Operator vận hành LumiBase cho nhiều organization đôi khi cần những chính sách mà
CMS không nên viết cứng — ví dụ, mức trần cho lượng tài nguyên một organization
được dùng. Các điểm mở rộng nền tảng ("seam") cho phép một bản triển khai cung cấp
chính sách đó từ file entry của riêng mình, không phải vá route handler.

Ba tính chất đúng với mọi seam:

- **Không đăng ký gì thì không có gì thay đổi.** Mỗi seam có một cài đặt mặc định
  không làm gì cả. Các entry point có sẵn không đăng ký gì, nên một bản build
  chuẩn chạy y hệt như trước khi có seam.
- **CMS không bao giờ bị khoá tính năng.** Không tính năng có sẵn nào phụ thuộc
  vào việc một seam trả về câu trả lời cụ thể. Với cài đặt mặc định, mọi giới hạn
  đều là không giới hạn, mọi site đều `active` và không tính năng bổ sung nào
  được liệt kê.
- **Cài đặt lỗi không bao giờ làm hỏng request.** Nếu một cài đặt ném lỗi, CMS ghi
  log và tiếp tục như thể cài đặt mặc định đã trả lời.
  [Auth hook](#auth-hook) là một ngoại lệ: mỗi hook tự khai báo lỗi của nó dẫn
  tới điều gì. Database resolver là ngoại lệ có chủ đích: trên các đường nó định
  tuyến, nó fail closed. Xem [Database resolver](#database-resolver).

Trang này trình bày registry, các entry point ghép được, phép tra cứu
site → organization có cache, entitlement resolver, usage emitter, nguồn
external-action tool, tenant state guard, feature gate, các auth hook,
database resolver, và identity service.

## Vị trí các thành phần

| Thành phần | Vị trí |
|---|---|
| Hợp đồng (interface và kiểu) | `packages/contracts/src/platform/index.ts`, import qua `@lumibase/contracts/platform` |
| Registry | `apps/cms/src/platform/registry.ts` |
| Cài đặt mặc định | `apps/cms/src/platform/defaults.ts` |
| Helper theo request | `apps/cms/src/platform/request.ts` |
| Middleware entitlement | `apps/cms/src/middleware/entitlement.ts` |
| Hợp đồng usage | `packages/contracts/src/platform/usage.ts` |
| Usage scope và `recordUsage()` | `apps/cms/src/platform/usage.ts` |
| Middleware usage | `apps/cms/src/middleware/usage.ts` |
| Tra cứu site → organization | `apps/cms/src/services/domains/site-organization-cache.ts` |
| Hợp đồng tenant state | `packages/contracts/src/platform/tenant-state.ts` |
| Quy tắc tenant state, helper theo request và gate cho việc nền | `apps/cms/src/platform/tenant-state.ts` |
| Middleware tenant state | `apps/cms/src/middleware/tenant-state.ts` |
| Hợp đồng feature gate | `packages/contracts/src/platform/features.ts` |
| Helper feature gate | `apps/cms/src/platform/features.ts` |
| Endpoint feature discovery | `apps/cms/src/routes/system-features.ts` |
| Feature slot của Studio | `apps/studio/src/lib/feature-slots.tsx` |
| Hợp đồng auth hook và kiểu sự kiện | `packages/contracts/src/platform/auth-hooks.ts` |
| Bộ chạy auth hook | `apps/cms/src/services/auth/auth-hooks.ts` |
| Hợp đồng database resolver | `packages/contracts/src/platform/database.ts` |
| Định tuyến database theo request | `apps/cms/src/middleware/db-routing.ts` |
| Database theo site cho job trong queue | `apps/cms/src/platform/database.ts` |
| Hợp đồng identity service | `packages/contracts/src/platform/identity.ts` |
| Identity service | `apps/cms/src/platform/identity/index.ts`, import qua `@lumibase/cms/identity` |

Gói contracts không có phụ thuộc lúc chạy, nên runtime trong `SeamContext` là một
tham số kiểu. CMS gắn nó với `RuntimeContext`.

## Đăng ký một cài đặt

`registerPlatformSeams()` nhận một tập seam không cần đầy đủ. Seam nào bạn bỏ qua
sẽ giữ cài đặt mặc định.

```ts
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });
```

Quy tắc:

- Gọi **một lần**, ở phạm vi module của file entry. Lần gọi thứ hai sẽ ném lỗi.
- Gọi **trước request đầu tiên**. Khi CMS đã đọc các seam, đăng ký muộn sẽ ném lỗi
  thay vì áp dụng cho request này mà không áp dụng cho request khác.
- Không bao giờ gọi từ request handler, route hay service.

`platform()` trả về tập đầy đủ — cài đặt đã đăng ký đè lên mặc định.
`isPlatformSeamRegistered(name)` cho biết một seam đã được cung cấp hay chưa.

## Entry point ghép được

`@lumibase/cms` export các entry point để một bản triển khai có thể bọc chúng:

| Export | Nội dung |
|---|---|
| `@lumibase/cms/app` | Ứng dụng Hono |
| `@lumibase/cms/cloudflare` | Handler Workers (`fetch`, `scheduled`, `queue`) cùng các lớp Durable Object `SiteRoom`, `PageviewCounter` và `MembershipFilter` |
| `@lumibase/cms/node` | `startNodeServer()` — import không khởi động gì cả |
| `@lumibase/cms/platform` | Registry và các helper theo request |
| `@lumibase/cms/identity` | [Identity service](#identity-service) |

### Cloudflare Workers

Trỏ `main` trong `wrangler.toml` của bạn tới một file như dưới đây. Giữ nguyên khối
`[alias]` từ `apps/cms/wrangler.toml`; nó giữ các adapter Docker nằm ngoài bundle
của Worker.

```ts
import handler, { MembershipFilter, PageviewCounter, SiteRoom } from '@lumibase/cms/cloudflare';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

export default handler;
export { MembershipFilter, PageviewCounter, SiteRoom };
```

Hãy export lại mọi lớp Durable Object mà `wrangler.toml` của bạn bind. Nếu chép
khối binding mới hơn mà không thêm lớp tương ứng ở đây thì deploy sẽ lỗi.

Phạm vi module chạy một lần cho mỗi isolate, trước request đầu tiên.

### Node.js và Docker

```ts
import { startNodeServer } from '@lumibase/cms/node';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

await startNodeServer();
```

`startNodeServer()` làm mọi việc mà `apps/cms/src/serve.ts` làm khi chạy trực tiếp:
HTTP server, cron và queue worker. Việc chạy thẳng `serve.ts` không đổi và vẫn
khởi động ngay khi nạp.

### Chỉ một chiều

Mã bên ngoài repository này được phép import nó. Không gì dưới `apps/` hay
`packages/` được import một gói `@lumibase/*` không thuộc workspace này.
`pnpm imports:check` kiểm tra điều đó trong CI.

## Tra cứu site → organization

Mỗi site thuộc về đúng một organization. `siteOrganizationId(db, cache, siteId)`
trả về id của organization sở hữu thông qua cache của runtime, nên đường request
gọi được tên organization mà không tốn một truy vấn cho mỗi request.

| Kết quả | Thời gian cache | Giá trị trả về |
|---|---|---|
| Tìm thấy site | 10 phút | Id của organization |
| Không tìm thấy site | 30 giây | `null` |
| Lỗi cơ sở dữ liệu | Không cache | `null` |

Hàm này không bao giờ ném lỗi.

**Cô lập.** Khoá cache là `site-org:` nối với id của site. Một mục chỉ được ghi từ
dòng có khoá chính đúng bằng id đó, nên tra cứu cho site này không thể đọc hay
ghi đè mục của site khác.

**Vô hiệu hoá.** `invalidateSiteOrganization(cache, siteId)` chạy sau khi thao tác
ghi đã commit, ở mọi nơi làm thay đổi chủ sở hữu:

- chuyển site và xoá site trong `apps/cms/src/routes/orgs.ts`;
- hai thao tác đó khi chạy qua một approval, trong `apps/cms/src/services/organization-harness.ts`;
- tạo site, trong `apps/cms/src/services/site-provisioning.ts`, để xoá mục "không tìm thấy" có từ trước.

**Giới hạn độ cũ.** Một reader đã select dòng cũ ngay trước khi lệnh chuyển site
commit có thể ghi lại nó sau đó. Mục ấy tồn tại tối đa 10 phút. Dùng phép tra cứu
này để quy thuộc. Mã phân quyền cho caller phải tiếp tục đọc cơ sở dữ liệu, như
`organizationRoleForSite` đang làm.

Trong một request, hãy gọi `tenantRefFor(c)`. Nó phân giải lười ở lần dùng đầu tiên
và ghi nhớ kết quả trên context của Hono cho hết request. Trên các route
organization, vốn không mang site, nó trả về organization mà access guard đã xác
minh, hoặc organization của một organization API key — không bao giờ dùng tham số
thô trên đường dẫn.

## Entitlement resolver

Một `EntitlementResolver` trả lời hai câu hỏi:

```ts
interface EntitlementResolver<TRuntime = unknown> {
  resolve(ctx: SeamContext<TRuntime>, organizationId: string | null): Promise<EntitlementSnapshot>;
  authorize(ctx: SeamContext<TRuntime>, req: AuthorizeRequest): Promise<AuthorizeDecision>;
}
```

- `resolve` trả về các giới hạn đang áp dụng cho một organization, dưới dạng bảng
  các khoá mở có namespace (`sites`, `seats`, `storage.bytes`, v.v.). Mỗi giá trị
  là một số hoặc `'unlimited'`.
- `authorize` quyết định một hành động cụ thể có được tiếp tục hay không.

CMS không định nghĩa ý nghĩa của các khoá hay nguồn gốc của các con số. Nó chỉ
hỏi, rồi làm theo câu trả lời.

### Mặc định

Resolver có sẵn trả về một snapshot mà mọi khoá đều đọc ra `'unlimited'`, và cho
phép mọi request. Nó không thực hiện I/O.

Đọc một giới hạn bằng `limitFor(snapshot, dimension)`. Khoá nào snapshot không liệt
kê thì không giới hạn.

### Nơi CMS gọi resolver

`withEntitlement()` được gắn trong `apps/cms/src/index.ts` ở hai chỗ:

| Điểm gắn | Dimension | Surface | Chạy sau |
|---|---|---|---|
| `/api/v1/*` có xác thực | `api.requests` | `rest`, `graphql` hoặc `mcp`, theo đường dẫn | Toàn bộ chuỗi guard |
| `/api/v1/deliver/*` công khai | `delivery.requests` | `delivery` | Rate limiter của delivery |
| `PUT /api/v1/admin/identity-pools/sites/:siteId` khi gán pool cho site | `identity.enabled` | `rest` | `403` với cùng body `LIMIT_EXCEEDED`; không đường đăng nhập nào hỏi, nên mất quyền không làm end-user mất đăng nhập |

Khi không có resolver nào được đăng ký, middleware cho qua thẳng: không tra cứu
tenant, không đọc cache. Khi có, nó gọi `authorize` một lần cho mỗi request.

Handler và service đọc snapshot bằng `entitlementsFor(c)`. Snapshot được phân giải
một lần cho mỗi request và giữ trên context. Để hỏi về một hành động cụ thể, gọi
`authorizeEntitlement(c, { dimension, amount, surface })`.

Chưa route có sẵn nào tham khảo snapshot. Các helper tồn tại để công việc về sau
làm được điều đó mà không phải đổi hợp đồng.

### Dimension đếm

Năm dimension đếm những gì một organization đang giữ, thay vì những gì nó gửi
request. CMS hỏi `authorize` cho chúng ở tầng service, ngay trước thao tác ghi sẽ
tiêu thụ chúng, qua `apps/cms/src/platform/quota.ts`:

| Dimension | `amount` | `current` (CMS tự đếm) | Hỏi trước |
|---|---|---|---|
| `sites` | 1 | số site của organization | `POST /api/v1/orgs/:orgId/sites`; MCP của organization `org:create_site` (lúc gửi yêu cầu và lúc thực thi sau khi được duyệt); chuyển một site, hỏi organization đích (`POST /api/v1/orgs/:orgId/sites/:siteId/transfer` và `org:transfer_site` sau khi được duyệt) |
| `seats` | 1 | số thành viên của organization | `POST /api/v1/orgs/:orgId/members` khi thêm thành viên mới (đổi vai trò thì không hỏi); MCP của organization `org:invite_org_member` (lúc gửi yêu cầu và lúc thực thi sau khi được duyệt) |
| `hostnames` | 1 | số hostname của các site trong organization, mọi trạng thái | `POST /api/v1/domains`, trước khi hỏi Cloudflare bất cứ điều gì |
| `storage.bytes` | số byte của lượt upload, hoặc phần tăng thêm của một lần thay nội dung | số byte file đã lưu cộng độ dài khai báo của các upload đang dở | `POST /api/v1/files/tus` (tạo phiên), `POST /api/v1/files` (đăng ký một upload presigned; `filesize` phải là số nguyên không âm), và `PUT /api/v1/files/:id/content` hoặc `POST /api/v1/files/:id/versions/:versionId/restore` khi byte mới lớn hơn file |
| `agent.runs` | 1 | số run chưa kết thúc (`queued`, `running`, `awaiting_approval`, `waiting_user`) | mọi run mới: `POST /api/v1/agent/goals` với `execution: "async"`, `POST /api/v1/agent/generate-app`, các route AI và mọi lần gọi tool MCP của site |

GraphQL không có lối nào tạo ra các tài nguyên này, nên ở đó không có gì để hỏi.
`ENTITLEMENT_DIMENSIONS` đặt tên các khoá và `COUNT_DIMENSIONS` liệt kê chúng.

Khi có resolver được đăng ký, mỗi lần kiểm tra chạy trên một transaction của
kết nối system thuộc database phục vụ site (database mặc định ở tầng
organization, hoặc khi không có database resolver): một advisory lock theo phạm vi transaction cho organization và
dimension, phép đếm, `authorize` kèm `current`, rồi chính thao tác ghi. Hai lần
tạo đồng thời ở mức `limit - 1` bị lock xếp hàng, nên lần thứ hai đếm cả lần thứ
nhất và bị từ chối. Bên đang chờ không giữ kết nối thứ hai, nên một pool nhỏ
không thể deadlock vì nó. `authorize` được hỏi trong lúc giữ lock, nên một câu
trả lời lâu hơn 3 giây (`QUOTA_AUTHORIZE_TIMEOUT_MS`) bị bỏ qua, được ghi log, và
thao tác ghi tiếp tục — cùng kiểu fail-open như một resolver ném lỗi. Site không
thuộc organization nào được đếm riêng.

`authorize` phải trả lời câu hỏi mà không tự đếm gì: CMS có thể hỏi nhiều lần cho
một hành động (một yêu cầu MCP của organization được hỏi lúc gửi và lại được hỏi
lúc được duyệt). Mức tiêu thụ vẫn được báo qua usage emitter như trước.

Khi không có resolver nào được đăng ký, không phần nào ở trên chạy: không tra cứu,
không lock, không đếm, không transaction. Thao tác ghi chạy trên handle của chính
request y như trước; `quota-dimensions.db.integration.test.ts` ghi lại các câu
lệnh để chứng minh điều đó.

Từ chối là HTTP `403` (dimension theo request vẫn là `429`), với `current` và
`upgradeUrl` tuỳ chọn của resolver được thêm vào body dùng chung:

```json
{
  "errors": [
    {
      "code": "LIMIT_EXCEEDED",
      "dimension": "sites",
      "limit": 3,
      "retryable": false,
      "current": 3,
      "upgradeUrl": "https://billing.example.com/upgrade"
    }
  ]
}
```

`current` là con số của chính resolver khi nó trả về, nếu không thì là số CMS
đếm. Không có gì được ghi sau một lần từ chối: không site, không thành viên (kể
cả tài khoản được mời), không hostname, không phiên upload hay dòng file, không
goal và không run. Trên MCP, kết quả tool là `isError: true` với
`code: "LIMIT_EXCEEDED"` và cùng mảng `errors` trong `structuredContent`; một
approval bị từ chối lúc thực thi vẫn ở trạng thái `pending`.

Một quyết định cho phép có thể kèm `warning` — giới hạn mềm, ở ngưỡng do resolver
chọn. CMS không bao giờ từ chối vì nó và chuyển tiếp nó trong response header
`X-Lumi-Entitlement-Warning`, mỗi cảnh báo một mục:

```
X-Lumi-Entitlement-Warning: sites; code=LIMIT_APPROACHING; limit=5; current=4
```

Code và dimension nằm ngoài `[A-Za-z0-9_.:-]{1,64}` bị bỏ đi.

Khi một database resolver đưa các site của cùng một organization sang nhiều
database, phép đếm chỉ thấy các site của database nó chạy trên đó; deployment
như vậy đo các dimension này từ usage event. Retry một run và các run do goal
dispatch khởi chạy nền chưa hỏi (B259).

### Định dạng từ chối

Khi `authorize` trả về `allowed: false` cho một dimension theo request,
middleware trả lời HTTP 429 (dimension đếm trả lời 403, ở trên):

```json
{
  "errors": [
    {
      "code": "LIMIT_EXCEEDED",
      "dimension": "api.requests",
      "limit": 1000,
      "retryable": true
    }
  ]
}
```

`helpUrl` chỉ có mặt khi cài đặt cung cấp. REST, GraphQL và MCP nằm sau cùng một
điểm gắn, nên phản hồi giống hệt nhau trên cả ba.

### Xử lý lỗi

| Cài đặt làm gì | CMS làm gì |
|---|---|
| `authorize` ném lỗi hoặc reject | Ghi log và cho request đi tiếp |
| `authorize` trả về thứ không phải một quyết định | Ghi log và cho request đi tiếp |
| `resolve` ném lỗi hoặc trả về snapshot sai dạng | Ghi log và dùng snapshot không giới hạn |

Dòng log bắt đầu bằng `[lumibase-cms] platform seam failed` và mang tên seam, thao
tác, cùng request id.

Một cài đặt muốn từ chối trong lúc kho dữ liệu của chính nó không truy cập được
phải tự trả về `allowed: false`. CMS không thêm chính sách lỗi nào của riêng mình.

### Viết một resolver

```ts
import type { EntitlementResolver } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myResolver: EntitlementResolver<RuntimeContext> = {
  async resolve(ctx, organizationId) {
    const limits = await loadLimits(ctx.runtime.cache, organizationId);
    return { organizationId, limits, resolvedAt: Date.now() };
  },
  async authorize(ctx, req) {
    if (req.dimension !== 'api.requests') return { allowed: true };
    const used = await countRequests(ctx.runtime, req.tenant.organizationId);
    return used < 1000
      ? { allowed: true }
      : { allowed: false, code: 'LIMIT_EXCEEDED', dimension: req.dimension, limit: 1000, retryable: true };
  },
};
```

Hướng dẫn:

- Truy cập hạ tầng qua `ctx.runtime` (cache, queue, rate limiter). Đừng import
  binding của Cloudflare hay module chỉ có trên Node, để cùng một mã chạy được trên
  cả hai runtime.
- `authorize` chạy trên mọi request sau khi được đăng ký. Hãy giữ nó ở mức một lần
  đọc cache.
- `req.tenant.organizationId` có thể là `null`: site có thể không xác định, hoặc
  phép tra cứu đã lỗi. Hãy quyết định cài đặt của bạn làm gì trong trường hợp đó.
- `ctx.requestId` là `null` khi ở ngoài request (cron, queue consumer).

## Usage emitter

Usage emitter báo cáo một request hay một job nền đã tiêu thụ những gì, đã gán sẵn
cho một site và organization của nó. Nó dành cho operator muốn báo cáo usage theo
từng organization mà không phải cào log hay metric vốn không mang tenant.

Nó tách biệt với telemetry ẩn danh tuỳ chọn mô tả ở
[Activation milestones and usage telemetry](../operations/usage-telemetry.md):
payload khác, công tắc khác, không dùng chung nơi lưu trữ.

```ts
interface UsageEvent {
  id: string;            // uuidv7, the idempotency key
  kind: string;          // see USAGE_KINDS
  tenant: TenantRef;     // site and organization at the moment of the event
  quantity: number;      // signed for deltas (storage.bytes, seat.change)
  unit: 'count' | 'bytes' | 'tokens' | 'ms';
  occurredAt: string;    // ISO 8601, UTC
  attributes?: Readonly<Record<string, string | number | boolean>>;
}

interface UsageEmitter<TRuntime = unknown> {
  emit(event: UsageEvent): void;                  // synchronous, must not throw
  flush(ctx: SeamContext<TRuntime>): Promise<void>; // never awaited by the response
}
```

### Mặc định

`emit` và `flush` không làm gì. Trên thực tế chúng không bao giờ được gọi tới: mọi
điểm gọi đều kiểm tra việc đăng ký trước, nên khi không có gì được đăng ký thì không
sự kiện nào được dựng, không tenant nào được tra cứu và không gì được ghi.

### CMS phát những gì

| Kind | Ở đâu | Số lượng |
|---|---|---|
| `api.request` | `withUsage()`, mọi request trên API có xác thực | 1 |
| `delivery.request` | `withUsage()`, mọi request trên `/api/v1/deliver/*` | 1 |
| `storage.bytes` | `POST /api/v1/files` (+`filesize`), `DELETE /api/v1/files/:id` (−`filesize`), upload media (+số byte đã ghi) | byte có dấu |
| `seat.change` | tạo organization (+1 owner), mời thành viên (+1, chỉ thành viên mới), xoá thành viên (−1) | ±1 |
| `agent.run` | `AgentRunService.closeRun` / `failRun` | 1 |
| `ai.tokens` | mọi lời gọi model qua `createLLMProvider()` có báo usage, một sự kiện cho mỗi chiều | token |
| `email.sent` | `EmailService.send` khi transport nhận thư | số người nhận |

`attributes` chỉ chứa giá trị phân loại: surface, method, nhóm status, loại
principal (`user`, `api_key`, `anonymous`), thời lượng, id model, transport. Không
bao giờ có path, body, địa chỉ hay id người dùng.

Request không nêu site lẫn organization (health check, trang đăng nhập) không sinh
sự kiện, và preflight CORS không được đếm.

### Nằm ngoài đường request

`withUsage()` được gắn toàn cục ngay sau `withRuntime()`. Khi có emitter được đăng
ký, nó mở một *usage scope* bao quanh request. Điểm gọi ghi vào scope đó bằng
`recordUsage()`, hàm này chỉ thêm vào một danh sách; scope đi theo async context
(`AsyncLocalStorage`, có trên Workers nhờ `nodejs_compat`), nên một service như
email transport ghi vào đúng request nó đang phục vụ mà không cần được truyền gì.

Khi response đã được quyết định, phần drain của scope — gán tenant qua phép tra cứu
site → organization có cache, `emit` từng sự kiện, rồi một lần `flush` — được giao
cho `executionCtx.waitUntil` trên Workers và để tự chạy trên Node. Response không
bao giờ chờ nó.

Job nền mở scope riêng bằng `runWithUsageScope()`. Queue consumer của agent run làm
điều này trên cả hai runtime, nên một run chạy qua queue báo được token model và
trạng thái kết thúc của nó; drain được await ở cuối job.

Đo bằng `pnpm -F @lumibase/cms bench:usage-seam` (trong process, 20.000 request mỗi
biến thể, chạy xen kẽ): khi không đăng ký gì, thời gian trung vị của request nằm
trong mức nhiễu so với app không có middleware; khi đăng ký một emitter có buffer,
trung vị tăng khoảng 17 µs mỗi request.

### Xử lý lỗi

`emit` ném lỗi thì mất sự kiện đó và được ghi log; `flush` bị reject thì được ghi
log. Cả hai đều không ảnh hưởng tới response. Mất một sự kiện được ưu tiên hơn làm
hỏng một request.

### Viết một emitter

```ts
import type { UsageEmitter, UsageEvent } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export function createQueueEmitter(): UsageEmitter<RuntimeContext> {
  let buffer: UsageEvent[] = [];
  return {
    emit(event) {
      buffer.push(event);
    },
    async flush(ctx) {
      if (buffer.length === 0) return;
      const batch = buffer;
      buffer = [];
      await ctx.runtime.queue.enqueue('usage-events', 'batch', { events: batch });
    },
  };
}
```

Hướng dẫn:

- Buffer trong `emit`; làm I/O trong `flush`. Một đối tượng emitter phục vụ mọi
  request của isolate hoặc process, nên buffer ở cấp module là dùng chung — hãy
  tráo nó ra trước khi await, như ví dụ trên.
- Khử trùng theo `event.id`. Queue giao ít nhất một lần, và cùng một sự kiện có thể
  tới hai lần.
- `tenant.organizationId` là chủ sở hữu tại thời điểm xảy ra sự kiện. Một site sau
  đó được chuyển sang organization khác thì usage trước đó vẫn ở lại organization cũ.
- Queue của Cloudflare cần binding producer riêng. Hãy khai báo nó trong
  `wrangler.toml` của bản triển khai của bạn, không phải bản có sẵn.

## External-action tools

Seam `externalActions` cho phép entry của một deployment trao cho CMS các agent
tool gọi tới hệ thống bên ngoài CMS, từ một gói mà repository này không import.

```ts
registerPlatformSeams({ externalActions: { tools: () => myTools() } });
```

Nó khác các seam còn lại ở hai điểm, đều có chủ ý:

- **Được đọc lúc đăng ký, không phải theo từng request.** `tools()` chạy một lần
  bên trong `registerPlatformSeams()`, và mọi định nghĩa được kiểm và đăng ký vào
  registry tool dùng chung của process ngay tại đó.
- **Lỗi không bị nuốt.** Một định nghĩa sai dạng hoặc trùng tên làm
  `registerPlatformSeams()` ném lỗi và không tool nào được đăng ký. Chạy với một
  tool lặng lẽ biến mất, hoặc với nửa bộ tool, sẽ đổi những gì agent được làm mà
  không ai hay.

Mặc định: không có tool nào. Định dạng bản khai, quy tắc quyết định và policy
trước khi thực thi (tuỳ chọn) được mô tả ở
[External-action tools](../features/external-action-tools.md).

## Tenant state guard

Seam `tenantState` đưa một site vào một chế độ vận hành mà không xoá site và
không phải chặn nó ở phía trước CMS — để bảo trì, di trú dữ liệu hoặc xử lý lạm
dụng.

```ts
interface TenantStateGuard<TRuntime> {
  getState(ctx: SeamContext<TRuntime>, tenant: TenantRef):
    Promise<{ mode: 'active' | 'read_only' | 'suspended'; reasonCode?: string }>;
}
```

Guard chỉ gọi tên chế độ. Mỗi chế độ có nghĩa gì là do CMS quyết định, trong
`apps/cms/src/platform/tenant-state.ts`, nên mọi bề mặt áp cùng một quy tắc.
Guard muốn hạn chế cả một organization thì trả cùng một chế độ cho mọi site có
`tenant.organizationId` trùng, và cho tham chiếu chỉ có organization
`{ siteId: null, organizationId }` mà CMS hỏi trên mặt phẳng organization
(`/api/v1/orgs/:orgId/*` và MCP của organization).

### Mặc định

`defaultTenantStateGuard` luôn trả `{ mode: 'active' }` từ một giá trị dùng
chung đã có sẵn kết quả. Các điểm gọi kiểm tra `isPlatformSeamRegistered('tenantState')`
trước, nên một bản build chuẩn không hỏi gì và không tra cứu gì.

### Mỗi chế độ làm gì

| Bề mặt | `active` | `read_only` | `suspended` |
|---|---|---|---|
| API có xác thực (REST, GraphQL, MCP), `GET` / `HEAD` / `OPTIONS` | phục vụ | phục vụ | `403 TENANT_SUSPENDED` |
| API có xác thực, mọi method khác | phục vụ | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| `/api/v1/auth/*` | phục vụ | phục vụ | phục vụ |
| `POST /api/v1/auth/register`, `POST /api/v1/auth/site-invite` (thêm một người vào site) | phục vụ | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| `/api/v1/me/data-export` | phục vụ | phục vụ | phục vụ |
| `/api/v1/me/*`, mọi method | phục vụ | phục vụ | `403 TENANT_SUSPENDED` |
| `POST /api/v1/realtime/ticket`, `POST /api/v1/realtime/audience-ticket` | phục vụ | phục vụ | `403 TENANT_SUSPENDED` |
| Upload byte có chữ ký, `PUT /api/v1/files/upload/:key` | phục vụ | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Mặt phẳng organization, `/api/v1/orgs/:orgId/*` và MCP của organization, `GET` / `HEAD` / `OPTIONS` | phục vụ | phục vụ | `403 TENANT_SUSPENDED` |
| Mặt phẳng organization, mọi method khác | phục vụ | `403 TENANT_READ_ONLY` | `403 TENANT_SUSPENDED` |
| Bề mặt công khai loại `read`: delivery `/api/v1/deliver/*`, link chia sẻ `/api/v1/shares/:token`, nguồn video `/api/v1/video/source/:token`, beacon pageview và experiment, WebFinger `/.well-known/webfinger`, ActivityPub `GET /api/ap/*` | phục vụ | phục vụ | `404 TENANT_NOT_FOUND` |
| Bề mặt công khai loại `maintain`: webhook trạng thái deployment `/api/v1/deployments/webhook/*`, webhook video `/api/v1/video/webhook/:provider` | phục vụ | phục vụ | `404 TENANT_NOT_FOUND` |
| Bề mặt công khai loại `write`: chat agent `/api/v1/chat-agent/slack/*` và `/api/v1/chat-agent/webhook/*`, webhook git `/api/v1/integrations/git/webhook/*`, webhook commerce `/api/v1/commerce-webhooks/*`, inbox ActivityPub `POST /api/ap/*` | phục vụ | `403 TENANT_READ_ONLY` | `404 TENANT_NOT_FOUND` |
| Việc nền có ghi | chạy | bỏ qua | bỏ qua |
| Việc nền duy trì trạng thái dẫn xuất | chạy | chạy | bỏ qua |
| Socket realtime đã mở | mở | mở | mở |

Không bị chặn, ở mọi chế độ: huỷ đăng ký email (`/api/v1/email/unsubscribe`,
phải luôn hoạt động cho người nhận), link trong mail gửi member
(`/api/v1/portal/email/*`: huỷ đăng ký một cú nhấp vì cùng lý do, và theo dõi
mở/nhấp chỉ ghi nhận mail đã gửi), trang auth hosted (`/api/v1/hosted-auth/*`:
các trang mà script gọi `/api/v1/auth/*`, vốn được phục vụ ở mọi chế độ), khoá
công khai của token phiên (`/.well-known/jwks.json`, cấp instance, không có
site), instance plane (`/api/v1/instance`: credential của instance tạo
organization và site đầu tiên, nên chưa có site nào để hỏi trạng thái), OAuth
callback của git (không mang site
trong đường dẫn và chỉ hoàn tất một kết nối mà API có xác thực đã bắt đầu),
SCIM (`/scim/v2`), setup, khôi phục (`/api/v1/admin/security` trước khi đăng
nhập), health, metrics, `/api/v1/system`, `/api/v1/ops`, `/api/v1/utils` và
`/.well-known/oauth-protected-resource`. Những bề mặt này phục vụ instance hoặc
một identity provider chứ không phải nội dung của một site.
`apps/cms/src/__tests__/platform-seams.wiring.test.ts` ghim danh sách này: một
mount công khai mới làm test thất bại cho đến khi nó được chặn hoặc được liệt kê
ở đây.

Đình chỉ một site không xoá cache nào. Edge cache delivery của chính CMS được
đọc bên trong các route delivery, sau bước kiểm tra, nên CMS không bao giờ phục vụ
một site bị đình chỉ từ đó. Một cache dùng chung đứng trước CMS thì khác:
response delivery cache được mang `s-maxage` và một `Cache-Tag` bắt đầu bằng
`deliver:<siteId>`, và cache đó tiếp tục trả lời từ những gì nó giữ cho tới khi
hết hạn. Deployment nào đình chỉ một site và cần chặn các trang của nó ngay lập
tức thì purge tag đó ở CDN của mình.

Socket realtime được kiểm tra khi cấp ticket, không phải trong lúc đang mở: trên
cả hai runtime, một socket mở trước khi site bị đình chỉ vẫn mở cho tới khi nó
ngắt kết nối. WebSocket server của Docker hoàn toàn không đi qua chuỗi request.
Guard cần cắt các phiên đang chạy thì phải tự đóng chúng.

Quy tắc trên API có xác thực là HTTP method, ở mọi bề mặt. GraphQL và MCP không
có ngoại lệ: một query GraphQL gửi bằng `GET` vẫn được phục vụ khi `read_only`,
còn mọi `POST` tới `/api/v1/graphql` hoặc `/api/v1/mcp` đều bị từ chối, vì chỉ
body mới phân biệt được đọc với ghi và phép kiểm tra chạy trước khi body được
đọc.

### Nơi CMS gọi guard

| Điểm gọi | Middleware hoặc helper | Thời điểm |
|---|---|---|
| Chuỗi có xác thực | `withTenantState()` | Ngay sau `withSiteMembership()`, trước `withRateLimit()` |
| Mặt phẳng organization | `organizationTenantStateRefusal(c)` | Trong `withOrganizationAccessGuard`, sau khi organization đã được xác minh; với MCP của organization, trong `withTenantState()` |
| Tool MCP của organization (`org:*`) gọi trong một request của site | `organizationToolTenantRefusal(c, organizationId)` | Trong route MCP, sau khi vai trò của người gọi trong organization mà tool nêu tên đã được xác minh: chuỗi middleware chỉ hỏi về site, mà site đó có thể thuộc một organization khác |
| Delivery công khai | `withDeliveryTenantState(deliverPathSiteId)` | Sau `withDb()` và rate limiter của delivery |
| Các bề mặt công khai khác có site trong đường dẫn | `withPublicTenantState(resolveSiteId, kind)` | Sau `withDb()` và rate limiter của bề mặt, trước router của nó |
| Route công khai chỉ biết site trong handler | `publicSiteServed(c, siteId, kind)`, `signedUploadTenantRefusal(c, siteId)` | Link chia sẻ, các route video và upload byte có chữ ký, khi token hoặc payload có chữ ký đã chỉ ra site |
| Queue consumer và sweep theo lịch | `siteWorkGate({ runtime, db })` | Trước khi làm việc cho một site |

Các middleware và helper nằm ở `apps/cms/src/middleware/tenant-state.ts`. Trên
chuỗi có xác thực, guard được hỏi một lần mỗi request và câu trả lời được giữ
trên context; handler đọc nó bằng `tenantStateFor(c)`. Chỉ site có tồn tại mới
được đưa tới guard. Request không mang site nào thì đi qua, trừ khi nó nằm trên
mặt phẳng organization.

Phép kiểm tra chạy sau `withAuth()` và `withSiteMembership()`, nên chế độ chỉ
được cho biết với người gọi mà site được phép giải thích: một thành viên, hoặc
một API key gắn với site. Thành viên bị từ chối nhận `403` kèm `reasonCode` của
guard. Người gọi chưa được xác lập — ẩn danh, hoặc trên một đường dẫn tự xác
thực bên trong router của nó — nhận site bị đình chỉ dưới dạng
`404 TENANT_NOT_FOUND`, y hệt một site không tồn tại, và nhận lời từ chối
`read_only` không kèm `reasonCode`. Người gọi có credential sai hoặc của site
khác được `withAuth()` hoặc `withSiteMembership()` trả lời giống nhau ở mọi chế
độ. Request bị từ chối vẫn không tốn bộ đếm rate limit và không ghi dòng audit
nào.

### Định dạng từ chối

```json
{
  "errors": [
    {
      "code": "TENANT_READ_ONLY",
      "message": "This site is read-only; changes are not accepted.",
      "reasonCode": "maintenance"
    }
  ]
}
```

`code` là `TENANT_READ_ONLY` hoặc `TENANT_SUSPENDED`. `reasonCode` chỉ xuất hiện
khi guard cung cấp một giá trị gồm chữ cái, chữ số, `_`, `.`, `:` và `-`, dài
tối đa 64 ký tự; mọi giá trị khác bị bỏ. Dựng body bằng
`tenantStateDenialBody()` từ `@lumibase/contracts/platform`.

### Bề mặt công khai

Một site bị đình chỉ không được phép phân biệt được với một site không tồn tại.
Vì vậy khi có guard được đăng ký, `withDeliveryTenantState` và
`withPublicTenantState` tự trả lời cả hai trường hợp, bằng cùng một câu lệnh:

```json
{ "errors": [{ "code": "TENANT_NOT_FOUND", "message": "Unknown site." }] }
```

Status `404`, cùng header, không có `reasonCode`. Route handler không chạy cho
trường hợp nào, và guard không bao giờ bị hỏi về một site không tồn tại. Id site
sai dạng được để lại cho route. Khi không có guard nào được đăng ký, middleware
chỉ cho đi qua và mỗi route delivery trả lời site không tồn tại như trước giờ.

Mỗi bề mặt công khai được phân loại theo việc nó làm cho site trong đường dẫn:

| Loại | Ý nghĩa | `read_only` |
|---|---|---|
| `read` | Phục vụ nội dung của site hoặc ghi nhận một lượt truy cập | phục vụ |
| `maintain` | Callback gửi về cho một việc mà site đã bắt đầu | phục vụ |
| `write` | Đổi nội dung của site hoặc hành động thay mặt site | `403 TENANT_READ_ONLY`, không kèm `reasonCode` |

Người gọi một bề mặt công khai không được xác thực, nên không bao giờ nhận
`reasonCode` của guard. Link chia sẻ của site bị đình chỉ được trả lời như một
token không tồn tại (`404 NOT_FOUND`, "Share link not found."), và nguồn video
như mọi nguồn không khả dụng khác.

Biểu mẫu công khai là bề mặt `read` (`GET /api/v1/forms/:formId/public`), còn
gửi câu trả lời là bề mặt `write` (`POST /api/v1/forms/:formId/submissions`), nên
site `read_only` vẫn hiện biểu mẫu của nó và từ chối câu trả lời mới.

### Việc nền

`serve.ts` dựng một gate cho mỗi process; Worker dựng một gate cho mỗi lô queue
(`openWorkerQueueResources`) và một cho mỗi lần gọi `scheduled`, bọc trong
`memoisedSiteWorkGate()` để mỗi site chỉ bị hỏi một lần cho mỗi loại việc trong
lô hoặc lần gọi đó. Gate theo process không được memoise, nên nó thấy được thay
đổi chế độ. Khi không có guard nào được đăng ký, `siteWorkGate()` trả một hằng
dùng chung cho phép mọi thứ mà không tra cứu. Việc nền thuộc một trong hai loại:

| Loại | Ý nghĩa | Consumer và sweep |
|---|---|---|
| `write` | Tạo hoặc đổi nội dung của site, hoặc hành động thay mặt site | `agent-runs`, `flow-runs`, `flow-events`, `agent-veto-commits`; content scheduler (publish, unpublish, release, flow theo lịch), goal dispatch, retention, revision retention, tiếp tục import, tiếp tục locale generation, bản tin nội dung hằng tuần, members tick (newsletter, sequence, sending domain), ActivityPub tick (đồng bộ và gửi), tiếp tục fork của Content Environments, form routing (email cho nhân viên, flow và event feed của một câu trả lời) |
| `maintain` | Đưa trạng thái dẫn xuất về khớp với nội dung đã có | `content-indexing`, `revalidation-dispatch`, `cdc-dispatch`, `encryption-envelope-migration`; deployment poll, backend template effects |

Một job trong queue không được chạy thì bị bỏ: consumer trả về bình thường, nên
queue xác nhận job và không thử lại, và một dòng log được ghi mà không kèm body
của job. Sweep thì chỉ để nguyên các dòng của site đang đóng, nên chúng được xử
lý ở lượt đầu tiên sau khi site mở lại. Sweep đọc một lô có giới hạn — content
scheduler, goal dispatch, locale generation, sweep commit veto và form routing — dùng
`batchForOpenSites()`, hàm này đọc lại mà không lấy các site đang đóng để dòng
của chúng không chiếm hết lô, và hỏi mỗi site một lần mỗi lượt. Members tick,
ActivityPub tick và tick fork environment chọn dòng bên trong module của chính
chúng, và mọi module đó đã tôn trọng `SiteScope` theo database (#1110);
`openSiteScope()` thu hẹp scope đó về các site đang nhận việc ghi trước khi tick
chạy (một query vào bảng site mỗi lượt, không query nào khi lượt đã liệt kê sẵn
các site của nó), nên không query nào của chúng phải đổi.

Job bị bỏ không được chạy lại khi gỡ chế độ. Sau khi mở lại một site:

- dựng lại search index của site (các job `content-indexing` bị bỏ trong lúc
  site bị đình chỉ);
- purge edge cache của site, hoặc publish lại những gì đã đổi: các job
  `revalidation-dispatch` bị bỏ trong lúc site bị đình chỉ không được chạy lại,
  nên trang đã cache có thể cũ;
- agent run và flow run bị bỏ qua sẽ thất bại: dòng của chúng ở trạng thái
  `queued` cho tới khi sweep run bị treo cách ly chúng, và phải khởi chạy lại.

Commit veto, publish theo lịch và các việc khác do sweep điều khiển tự tiếp tục.

Những việc sau chạy ở mọi chế độ: trình ghi audit log, audit rotation, dọn
refresh token, dọn review run, pageview flush, các sweep approval, run và
question bị treo, upload expiry, orphan sweep, malware scan sweep, video
sweep, retention của co-editing và việc dựng lại bộ lọc account-existence. Chúng
chỉ ghi nhận, làm hết hạn hoặc cách ly những gì đã tồn tại, hoặc không hành động
cho riêng site nào.

### Xử lý lỗi

Guard ném lỗi, hoặc trả về thứ không phải một state, sẽ được ghi log với
`seam: 'tenantState'` và được coi là `active`. Guard không trả lời trong
`TENANT_STATE_TIMEOUT_MS` (3 giây) cũng vậy, trên mọi bề mặt: request, job trong
queue hoặc sweep tiếp tục như thể site đang `active`. Hạn chế một tenant là quyết
định của guard, không bao giờ là hệ quả phụ của việc nó lỗi.

### Viết một guard

```ts
import type { TenantStateGuard } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myGuard: TenantStateGuard<RuntimeContext> = {
  async getState(ctx, tenant) {
    const mode = await ctx.runtime.cache.get(`state:${tenant.siteId}`);
    return mode === 'read_only' || mode === 'suspended' ? { mode } : { mode: 'active' };
  },
};
```

`getState` chạy ở mọi request, nên hãy trả lời từ cache. Truy cập lưu trữ qua
`ctx.runtime`, không bao giờ qua binding của Cloudflare. `tenant.organizationId`
là `null` khi không xác định được chủ sở hữu.

CMS không giữ cache trạng thái tenant của riêng mình: câu trả lời được memoise
theo request, theo lô queue của Worker và theo lần gọi `scheduled`, không lâu
hơn. Vì vậy một thay đổi chế độ có hiệu lực trong vòng TTL cache của chính
guard. Đầu vào duy nhất phía CMS được cache là tra cứu site → organization, và
nó được vô hiệu khi site đổi organization.

## Feature gate

Seam `features` cho phép một deployment có thêm module trên nền CMS nói rõ
module nào tồn tại với một tenant, để Studio bỏ qua UI của module chưa được
cài.

```ts
interface FeatureGate<TRuntime> {
  list(ctx: SeamContext<TRuntime>, tenant: TenantRef): Promise<readonly string[]>;
  isEnabled(ctx: SeamContext<TRuntime>, tenant: TenantRef, feature: string): Promise<boolean>;
}
```

Tên một tính năng gồm các đoạn chữ thường gồm chữ cái, chữ số, `-` và `_`,
ngăn cách bằng `.` hoặc `:`, dài tối đa 64 ký tự: `reports`, `reports.export`.
`isFeatureName()` từ `@lumibase/contracts/platform` kiểm tra điều đó.

### Bất biến

Không hành vi có sẵn nào được phụ thuộc vào gate, bây giờ hay về sau. Mọi thứ
nằm trong repository này đều không bị gate; gate chỉ mô tả phần bổ sung. Nơi
duy nhất có sẵn đọc gate là endpoint discovery, nó báo danh sách và không
quyết định gì.

`apps/cms/src/__tests__/feature-gate.architecture.test.ts` bảo đảm điều này ở
mức mã nguồn: trong CMS chỉ `apps/cms/src/platform/` và
`apps/cms/src/routes/system-features.ts` được tham chiếu tới gate, và trong
Studio chỉ `apps/studio/src/lib/feature-slots.tsx` cùng các outlet trong
`apps/studio/src/components/app-shell.tsx` được tham chiếu tới danh sách tính
năng. Một tính năng có sẵn cần bật tắt theo site thì thuộc về
[release flags](../features/release-flags.md) hoặc quyền hạn.

### Mặc định

`defaultFeatureGate`: `list` trả `[]` và `isEnabled` trả `false`, từ các giá trị
dùng chung đã có sẵn kết quả.

### Endpoint discovery

`GET /api/v1/system/features` trả danh sách cho site của request:

```json
{ "data": { "features": ["reports", "reports.export"] } }
```

Endpoint nằm trên chuỗi có xác thực, nên mọi thành viên đã đăng nhập hoặc API
key của site đều đọc được; danh sách không cấp quyền gì. Response mang
`Cache-Control: private, no-store`. Tên sai dạng bị bỏ, tên trùng bị loại, danh
sách được sắp xếp và cắt ở 200 mục. Khi không có gate nào được đăng ký, câu trả
lời là `{ "features": [] }` và không có tra cứu nào.

### Helper cho module bổ sung

`listFeaturesFor(c)` và `featureEnabledFor(c, feature)` được export từ
`@lumibase/cms/platform` cho các route mà deployment thêm vào. Cả hai đều xác
định tenant của request và không bao giờ reject. `featureEnabledFor` trả
`false` cho một tên tính năng sai dạng mà không hỏi gate.

Route mà một module bổ sung mang theo phải tự kiểm tra `featureEnabledFor(c, …)`,
hoặc cơ chế phân quyền của chính nó. Ẩn một slot trong Studio không bảo vệ gì:
slot chỉ là UI, và server vẫn là bên quyết định.

### Xử lý lỗi

Gate ném lỗi, hoặc trả về thứ không phải danh sách hay boolean, sẽ được ghi log
với `seam: 'features'` và được đọc là "không bật": danh sách rỗng và
`isEnabled` là `false`. Endpoint vẫn trả `200`.

### Slot trong Studio

Studio render các slot tuỳ chọn qua `apps/studio/src/lib/feature-slots.tsx`.
Bản build có kèm module bổ sung đăng ký UI của nó trước khi app render:

```ts
import { registerFeatureSlot } from '@/lib/feature-slots';

registerFeatureSlot({ id: 'reports.nav', feature: 'reports', slot: 'nav.sidebar', component: ReportsNavItem });
```

| Slot | Nơi xuất hiện |
|---|---|
| `nav.sidebar` | Sidebar trên desktop, bên dưới danh sách module |
| `nav.more` | Bảng "More" trên mobile, bên dưới lưới module |

Slot chỉ hiện một phần đóng góp khi site liệt kê tính năng của nó, bên trong
một nhóm có nhãn "Mô-đun bổ sung" (`locales/en/features.json`,
`locales/vi/features.json`). Bản build chuẩn không đăng ký slot nào, nên Studio
không gửi request nào tới endpoint discovery và mọi outlet không render gì.
Điều đó vẫn đúng khi có slot được đăng ký nhưng tính năng của nó không được
liệt kê, và khi không tải được danh sách (một `403` trong lúc site bị đình chỉ
được đọc là danh sách rỗng). Danh sách được đọc qua API client, nên nó mang
bearer token và API base URL mà shell desktop và mobile dựa vào.

Danh sách được cache theo site và theo phiên (query key
`['system-features', site, sessionGeneration]`), nên đổi site mà không tải lại
trang, hoặc đăng nhập bằng người khác trong cùng tab, không bao giờ hiện danh
sách cũ. Khi đã có slot được đăng ký, mỗi lần tải Studio tính một request vào
entitlement `apiRequests`.

### Viết một gate

```ts
import type { FeatureGate } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export const myGate: FeatureGate<RuntimeContext> = {
  async list(ctx, tenant) {
    return installedModules(ctx.runtime, tenant.organizationId);
  },
  async isEnabled(ctx, tenant, feature) {
    return (await this.list(ctx, tenant)).includes(feature);
  },
};
```

Giữ `list` và `isEnabled` nhất quán: tính năng mà `isEnabled` chấp nhận thì nên
có mặt trong `list`.

## Auth hook

Seam `authHooks` cho phép một bản triển khai từ chối lượt đăng ký hoặc đăng nhập,
và thêm claim vào access token.

```ts
registerPlatformSeams({
  authHooks: {
    beforeSignUp: {
      onFailure: 'deny',
      async run(_ctx, { email }) {
        return email.endsWith('@example.com')
          ? { allowed: true }
          : { allowed: false, code: 'DOMAIN_NOT_ALLOWED', message: 'Use your company address.' };
      },
    },
    beforeTokenIssue: {
      onFailure: 'allow',
      timeoutMs: 1000,
      async run(_ctx, input) {
        const metadata = await input.loadMetadata();
        return { allowed: true, claims: { plan: metadata.public.plan } };
      },
    },
  },
});
```

| Hook | Chạy khi | Có thể |
|---|---|---|
| `beforeSignUp` | Trước khi tạo tài khoản do chính khách đăng ký: mật khẩu, magic link của member, đăng nhập mạng xã hội | Từ chối |
| `beforeSignIn` | Khi mọi yếu tố bắt buộc đã được chứng minh, trước khi phiên tồn tại | Từ chối |
| `beforeTokenIssue` | Trước mỗi access token: đăng nhập, refresh, và lần nâng phiên sau khi đăng ký yếu tố đầu tiên | Từ chối, hoặc thêm claim |

`beforeSignUp` không chạy cho lời mời, SCIM, hay tài khoản được cấp từ một issuer
ngoài đã tin cậy: quản trị viên đã quyết định các trường hợp đó. Token do issuer
ngoài phát, API key và token MCP OAuth không đi qua hook nào.

### Chính sách khi lỗi

`onFailure` là bắt buộc; thiếu nó thì việc đăng ký ném lỗi. Một hook bị coi là lỗi
khi nó ném lỗi, không trả quyết định, trả quá nhiều claim, hoặc chạy lâu hơn
`timeoutMs` (mặc định 3 giây, tối đa 10).

| `onFailure` | Request sẽ |
|---|---|
| `'deny'` | Trả 503 `AUTH_HOOK_UNAVAILABLE` |
| `'allow'` | Đi tiếp như thể hook không được đăng ký |

Khi bị từ chối, request trả 403 `SIGN_UP_DENIED` hoặc `SIGN_IN_DENIED`, với `code`
của hook nằm ở `reason`. Khi đăng ký bằng mật khẩu, hook chạy trước bước tra tài
khoản, nên câu trả lời không để lộ địa chỉ đã có người dùng hay chưa. Khi refresh,
hook chạy trước khi refresh token được xoay, nên một lần gia hạn bị từ chối hoặc
lỗi vẫn để phiên dùng được cho lần thử sau. Refresh chỉ chạy `beforeTokenIssue`,
không chạy `beforeSignIn`: muốn chặn một tài khoản đã có phiên, hãy từ chối cả ở
`beforeTokenIssue`, hoặc thu hồi các phiên của nó.

### Custom claim

Claim phải là JSON thuần và tối đa 2.048 byte sau khi tuần tự hoá. Các tên trong
`RESERVED_TOKEN_CLAIMS` — những claim JWT đã đăng ký, mọi claim CMS tự ký, và mọi
claim mà một guard đọc như bằng chứng về yếu tố xác thực hay danh tính — bị bỏ và
ghi log; không bao giờ ghi đè được chúng. `act` và `may_act` (impersonation
RFC 8693) cũng bị giữ lại: hook không được biết nó gia hạn session nào, nên
`act` thêm lúc đăng nhập sẽ mất ở `/auth/refresh`. Claim `channels` của realtime không nằm
trong danh sách: hook nào đặt nó thì quyết định người dùng frontend được vào kênh
nào.

Token được ký chứ không được mã hoá. Đừng bao giờ chép metadata riêng tư vào đó.

### Metadata của user

Mỗi user có hai đối tượng JSON cho mỗi site, mỗi đối tượng tối đa 8.192 byte:

| Đối tượng | Ai đọc được | Ai ghi được |
|---|---|---|
| `publicMetadata` | Chính user, qua `GET /api/v1/me/metadata`; quản trị site; hook | Quản trị site |
| `privateMetadata` | Quản trị site; hook | Quản trị site |

Quản trị site dùng `GET` và `PATCH /api/v1/users/:id/metadata`. `PATCH` thay thế
từng đối tượng được nêu tên và giữ nguyên đối tượng còn lại.

### Sự kiện auth

CMS phát `user.created`, `user.verified`, `user.login`, `user.login_failed`,
`session.revoked`, `session.refresh_grace` và `mfa.enrolled`, dù có đăng ký hook
hay không. Chúng tới hai
nơi:

- **Flow.** Một flow có `triggerType: 'event'` và
  `triggerOptions: { "authEvent": "user.created" }` chạy khi có đúng sự kiện đó và
  không chạy vì lý do nào khác. Xem [Flows](../features/flows-automation.md).
- **Change feed**, cho những consumer gọi đích danh, dưới tên `auth:user.created`.
  Xem [Change Feed](../features/cdc-change-feed.md).

Sự kiện chỉ mang id: không có địa chỉ email, IP hay token. `user.login_failed` chỉ
được phát cho tài khoản là thành viên của site, vì tài khoản dùng chung toàn
instance và một site không được biết về tài khoản ở nơi khác.
`session.refresh_grace` đánh dấu một lần refresh được trả lời trong cửa sổ ân hạn
refresh ([Quản lý người dùng §4d](../security/user-management.md)); ngoài các id,
nó mang tuổi của lần xoay (`graceAgeMs`) và một hash có khoá theo từng site của
User-Agent (`userAgentHash`), không bao giờ là chính User-Agent.

## Database resolver

Seam `database` cho phép một bản triển khai đặt một số site trên một database
PostgreSQL khác. Trước khi CMS gửi câu lệnh đầu tiên cho một site, nó hỏi
resolver xem database nào phục vụ site đó.

```ts
interface DatabaseHandle<TConnection = unknown> {
  getConnection(): TConnection;       // application role: the request path
  getSystemConnection(): TConnection; // system role: queue consumers and cron sweeps
  hasSystemConnection(): boolean;
}

type DatabaseResolution<TConnection = unknown> = 'default' | DatabaseHandle<TConnection>;

interface DatabaseResolver<TRuntime = unknown, TConnection = unknown> {
  resolve(
    ctx: SeamContext<TRuntime>,
    tenant: TenantRef,
  ): DatabaseResolution<TConnection> | Promise<DatabaseResolution<TConnection>>;
}
```

`'default'` là database của chính runtime, lấy theo đúng cách vẫn dùng khi không
có resolver. Một handle có đúng ba phương thức như `DatabaseProvider` của runtime,
nên provider Hyperdrive (Workers) và provider pool (Docker) đều là handle hợp lệ.

Trong lời gọi này `tenant.siteId` luôn có giá trị và `tenant.organizationId` luôn
là `null`. Tìm organization là một truy vấn, và không truy vấn nào được chạy
trước khi chọn xong database.

### Mặc định

Resolver có sẵn trả về `'default'` cho mọi site và không thực hiện I/O. CMS không
gọi nó: mọi điểm gọi đều kiểm tra việc đăng ký trước, nên khi không đăng ký gì
thì không có tra cứu nào và đoạn mã chạy chính là đoạn mã đã chạy trước khi có
seam.

### Seam này fail closed

Đây là seam duy nhất mà một cài đặt lỗi làm hỏng request. Chạy câu lệnh của một
site trên database không phải của site đó là lỗi rò chéo tenant, tệ hơn một lần
gián đoạn. Điều này đúng trên mọi đường xử lý dữ liệu của một site: request, job
trong queue và cron sweep. Chỉ có control plane ở lại database mặc định dù
resolver trả lời gì; xem [Control plane](#control-plane).

| Cài đặt làm gì | Đường request | Job trong queue | Cron sweep |
|---|---|---|---|
| `resolve` ném lỗi hoặc reject | HTTP 503 `DATABASE_UNAVAILABLE` | Job reject; queue thử lại rồi chuyển vào dead-letter | Site bị bỏ qua trong lượt này, có ghi log lỗi |
| `resolve` trả về thứ không phải `'default'` cũng không phải handle | HTTP 503 `DATABASE_UNAVAILABLE` | Job reject | Site bị bỏ qua |
| Handle ném lỗi khi được hỏi kết nối, hoặc không trả về kết nối nào | HTTP 503 `DATABASE_UNAVAILABLE` | Job reject | Site bị bỏ qua |

Không trường hợp nào quay về database mặc định, và không trường hợp nào gửi câu
lệnh của site đó tới database mặc định. Body phản hồi là:

```json
{
  "errors": [
    {
      "code": "DATABASE_UNAVAILABLE",
      "message": "The database for this site is unavailable. Please retry."
    }
  ]
}
```

Dòng log bắt đầu bằng `[lumibase-cms] database resolver failed` và mang request
id, tên lỗi, và thông điệp lỗi đã bỏ thông tin đăng nhập trong URL. Stack không
được ghi log. Phản hồi 503 này cũng không được ghi vào bảng thu lỗi cho operator:
dòng đó sẽ là một câu lệnh trên database mặc định.

Một lần lỗi chỉ được nhớ cho phần còn lại của chính request đó. Request kế tiếp
hỏi lại resolver.

### Nơi CMS gọi resolver

| Đường đi | Có định tuyến | Ghi chú |
|---|---|---|
| `withDb()` khi `withTenant` đã đặt site | Có | Resolver chạy trước khi lấy bất kỳ kết nối nào |
| `scopedDbFor(c, siteId)` sau `prepareSiteDatabase(c, siteId)`: delivery, preview delivery, pageview hit, webhook commerce, webhook chat-agent, beacon experiment, huỷ đăng ký email, webhook video và kéo nguồn video, webhook git, webhook deployment | Có | Site lấy từ URL hoặc từ token đã xác minh |
| `systemDbForSite(c, siteId)` / `systemDbsForSites(c, siteIds)`: dòng audit cho một API key bị từ chối (dưới site của chính key), kiểm tra phiên của token đã đăng nhập, upload claim, lịch sử bảo mật toàn tài khoản | Có | Role system trên database của site. Lịch sử đọc từng database rồi gộp các trang, mới nhất trước |
| Thu hồi phiên sau khi đặt lại hoặc đổi mật khẩu (`sessionDatabases`) | Có | Mọi database mà tài khoản có thể có phiên: site hiện tại, các site là thành viên và site của các tổ chức của tài khoản. Chúng được resolve trước khi ghi mật khẩu, nên lỗi là 503 và chưa có gì thay đổi |
| Link trong email thành viên (huỷ đăng ký, mở, bấm) và kiểm tra `noindex` của environment | Có | Site lấy từ token đã ký hoặc URL. Lượt mở hay bấm bị bỏ khi database không dùng được; huỷ đăng ký trả 503 để nhà cung cấp gửi lại |
| Content Environments (`/api/v1/environments`) | Từ chối | Environment là một site mới cộng một bản sao nội dung của site gốc, ghi cùng nhau trên database mặc định. Với site ở database khác, API trả 409 `ENVIRONMENTS_UNAVAILABLE` |
| Cấp phát site mới (`finalizeSiteProvisioning`) | Có | Extension của site được ghi trên database được chọn cho site mới; nếu không resolve được thì bước này bị bỏ qua và ghi log |
| Link share công khai (`GET /api/v1/shares/:token`) | Có | Site lấy từ token share; xem [Link share công khai](#link-share-công-khai) |
| Backend template xuyên site: đọc catalog của site nguồn và kiểm tra quyền admin trên site đó (plan, cài đặt, agent tool) | Có | `prepareSiteDatabase` chạy cho site nguồn trước câu lệnh đầu tiên; lỗi là HTTP 503, không bao giờ dùng database mặc định |
| Mọi consumer queue trên cả hai runtime: `agent-runs`, `flow-runs`, `flow-events`, `content-indexing`, `revalidation-dispatch`, `encryption-envelope-migration`, cùng audit log, CDC dispatch, veto commit và deployment poll chỉ có trên Docker | Có | Một lần mỗi job, trên kết nối system của handle. Audit log giữ một batch cho mỗi database |
| Job queue của scheduler (cả một tick, không có site) và sweep dự phòng của CDC | Có | Một lượt cho mỗi database, giống các cron sweep bên dưới |
| Mọi cron sweep, trên cả hai runtime | Có | Một lượt cho mỗi database; xem [Cron sweep](#cron-sweep) |
| `withSystemDb()`, `systemDbFor(c)`, `organizationScopedDbFor()` | Không | Control plane; database mặc định |
| Kéo release manifest (`release-manifest-pull`) | Không | Một manifest cho mỗi instance |
| Telemetry sử dụng ẩn danh | Không | Một báo cáo về bản triển khai; chỉ đếm trên database mặc định |
| Health probe, ops diagnostics và thu lỗi, kiểm tra role lúc khởi động | Không | Database mặc định |
| Durable Object (`SiteRoom`, `PageviewCounter`) | Không áp dụng | Chúng không giữ database handle nào |

`apps/cms/src/__tests__/database-routing.wiring.test.ts` ghim bảng kiểm kê này.
Một nơi gọi `scopedDbFor` mới, một consumer queue mới hoặc một tác vụ cron mới
làm test đó đỏ cho tới khi được xếp vào một trong các danh sách.

### Link share công khai

Một lần đọc share công khai bắt đầu khi chưa biết site: token là đầu vào duy
nhất. Khi có resolver đăng ký:

- **Token mới mang site của nó.** `POST /api/v1/shares` cấp token dạng
  `<base64url(siteId)>.<64 hex>`. Lần đọc giải mã site, resolve database của
  site đó, rồi chạy truy vấn tìm token và mọi câu lệnh sau đó trên database
  này. Resolver lỗi thì trả HTTP 503 và không có câu lệnh nào trên bất kỳ
  database nào. Toàn bộ token được băm, nên sửa phần tiền tố sẽ không tìm thấy
  gì. Một dòng có site khác với site mà token nêu được coi là "không tìm thấy".
- **Token thường** (cấp trước khi đăng ký resolver) được tìm trên database mặc
  định như trước. Nếu resolver giữ site của dòng đó trên database mặc định, lần
  đọc tiếp tục ở đó. Nếu resolver định tuyến site sang nơi khác, dòng đó là bản
  sao cũ còn sót lại sau khi chuyển, nên trả 404 và không chạy gì thêm. Hãy cấp
  link mới cho share đó.

Khi không có resolver, token vẫn là 64 ký tự hex và mọi lần đọc chạy trên
database mặc định, đúng như trước.

### Cron sweep

Một sweep quét mọi site, nên nó không thể hỏi về một site. Khi có resolver đăng
ký, mỗi sweep chạy một lần cho mỗi database, qua `forEachSiteDatabase`
(`apps/cms/src/platform/database.ts`) trên Docker và qua `perDatabase`
(`apps/cms/src/cloudflare-cron-parity.ts`) trên Workers:

1. Danh sách site được đọc từ registry site (`lumibase_sites`) trên database mặc
   định, và resolver được hỏi về từng site.
2. Các site được gom nhóm theo handle mà resolver trả lời.
3. Mỗi database được định tuyến có một lượt trên kết nối system của handle, giới
   hạn ở các site được định tuyến tới đó (`{ include }`).
4. Database mặc định có một lượt giới hạn ở mọi site không bị định tuyến đi nơi
   khác và không resolve lỗi (`{ exclude }`). Vì vậy các dòng mà một site đã định
   tuyến còn bỏ lại trên database mặc định không bao giờ bị xử lý ở đó. Các dòng
   không có site vẫn thuộc lượt này.
5. Một site resolve lỗi không nằm trong lượt nào. Nó được ghi log và sẽ được một
   lượt sau xử lý khi database của nó resolve được.

Mỗi sweep áp giới hạn này lên các truy vấn tìm việc xuyên site (`siteScopeWhere`
trong `apps/cms/src/platform/site-scope.ts`). Các lượt chạy lần lượt; một lượt lỗi
không chặn các lượt khác. Khi không có resolver đăng ký, `forEachSiteDatabase`
gọi đúng một lần trên database mặc định, không giới hạn, nên các câu lệnh chính
là những câu lệnh đã chạy trước khi có seam.

Pageview flush chỉ xả bộ đếm nóng của một site trong lượt sở hữu site đó, nên bộ
đếm của một site nằm ở database khác được giữ nguyên cho lượt của database đó.

### Control plane

Các bảng sau ở lại database mặc định cho mọi site:
`lumibase_users`, `lumibase_login_attempts`, `lumibase_login_baselines`,
`lumibase_user_totp_credentials`, `lumibase_organizations`,
`lumibase_organization_members`, `lumibase_sites`, `lumibase_user_sites`,
`lumibase_roles`, `lumibase_policies`, `lumibase_role_policies`,
`lumibase_api_keys` và `lumibase_site_domains`. CMS đọc chúng để quyết định một
bên gọi được thao tác trên site nào, trước khi (hoặc không cần) chọn database
của site. `lumibase_site_domains` là sổ đăng ký hostname → site: các route
domains ghi nó trên database mặc định, nên tenant middleware và trang auth
hosted tìm được domain của mọi site bằng một lần tra, và một hostname là duy
nhất trên mọi database. Danh sách là
`CONTROL_PLANE_TABLES` trong `apps/cms/src/platform/routing-coverage.ts`.

Một database được định tuyến cần bản sao của các dòng control plane mà khoá ngoại
của chính nó tham chiếu, như dòng `lumibase_sites` của site. Giữ các bản sao đó
đồng bộ là việc của bản triển khai. Điều đó gồm cả mật khẩu: tài khoản đăng nhập
và đổi mật khẩu trên dòng `lumibase_users` của database phục vụ site mà nó đang ở.

#### Chuyển domain của site sang database mặc định

Bản triển khai đã định tuyến site trước khi `lumibase_site_domains` thành
control plane đang giữ domain của các site đó trong database riêng của chúng,
nơi lượt tra hostname không đọc tới. Chép chúng một lần bằng
`packages/database/scripts/copy-site-domains-to-default.ts`:

```bash
DATABASE_SYSTEM_URL=postgres://…default… \
SITE_DATABASE_URLS=postgres://…site-db-1…,postgres://…site-db-2… \
pnpm -F @lumibase/database copy:site-domains            # dry run: in ra kế hoạch
# … rồi chạy lại đúng lệnh đó với --apply để ghi
```

- Không có `--apply` thì không ghi gì. `--site <id>` (lặp lại được) giới hạn
  phần được báo cáo và ghi; dòng của mọi site vẫn được đọc, nên hostname mà
  site khác cũng nhận vẫn được báo.
- Một dòng được chèn với id và mọi cột của nó. Hostname mà database mặc định đã
  có thì không bao giờ bị ghi đè: cùng site thì là `present`; site khác thì là
  `CONFLICT`. Hostname hai site cùng nhận thì không được chép (`CONFLICT` ở mỗi
  bên). Dòng có site không nằm trong `lumibase_sites` mặc định là `MISSING`;
  hãy chép dòng site trước. Primary thứ hai của một site được chèn ở dạng
  không-primary.
- Kế hoạch được lập và áp dụng trong một transaction khoá
  `lumibase_site_domains` trên database mặc định. Dòng nguồn không bị xoá.
  Chạy lại là an toàn: các dòng đã chép hiện là `present`.
- Script thoát `0` khi không còn gì phải xử lý và `1` khi còn conflict hoặc site
  thiếu (`2` khi dùng sai cách, nếu chạy thẳng bằng `tsx`). URL được đọc từ biến
  môi trường và chỉ in ra dạng `host/database`.

Cache host không cần làm gì: cache miss sẽ đọc database mặc định.

Khi có resolver đăng ký, Docker ghi một thông báo lúc khởi động và Workers ghi nó
một lần cho mỗi isolate, ở lần chạy cron đầu tiên. Thông báo bắt đầu bằng
`[lumibase-cms] database resolver registered (#1110)` và nêu tên các bảng control
plane cùng phần việc cron ở lại database mặc định.

### Row-level security

Với `LUMIBASE_DB_RLS=enforce`, db của request dựng trên một handle được bọc bởi
cùng client theo site như db mặc định. Mỗi câu lệnh chạy trong transaction riêng
với `app.site_id` đã đặt, trên kết nối được chọn. Handle phải báo
`hasSystemConnection()` là `true`; nếu không request bị từ chối với HTTP 503
`RLS_MISCONFIGURED`, giống như với database mặc định.

Job trong queue và lượt cron chạy trên kết nối system của handle, không scope,
như db nền mặc định. Dưới `enforce`, một handle không có kết nối system làm job
thất bại, và lượt cron bỏ qua các site của database đó.

### Vòng đời kết nối

CMS giữ một kết quả resolve cho một request hoặc một job. Nó không bao giờ mở,
pool hay đóng kết nối của handle.

- **Workers.** Một client không được dùng bởi lần gọi khác với lần gọi đã tạo ra
  nó. Hãy dựng handle theo từng lần gọi. `ctx.runtime` là một object mới cho mỗi
  request, mỗi batch queue và mỗi lần cron chạy, nên một `WeakMap` lấy nó làm khoá
  cho đúng một handle mỗi lần gọi.
- **Node.js và Docker.** Trả về một pool sống lâu tạo lúc khởi động, và đóng nó
  trong đường tắt máy của chính bạn.

Với job trong queue, CMS giữ một wrapper drizzle cho mỗi object handle, trong một
`WeakMap`. Wrapper sống đúng bằng thời gian handle của bạn còn sống.

### Viết một database resolver

```ts
import type { DatabaseHandle, DatabaseResolver } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

export function createResolver(
  handles: ReadonlyMap<string, DatabaseHandle>,
  placementOf: (siteId: string) => Promise<string | null>,
): DatabaseResolver<RuntimeContext> {
  return {
    async resolve(_ctx, tenant) {
      const name = await placementOf(tenant.siteId!);
      if (name === null) return 'default';
      const handle = handles.get(name);
      if (!handle) throw new Error(`no database named "${name}"`);
      return handle;
    },
  };
}
```

Hướng dẫn:

- `resolve` chạy một lần cho mỗi site trong mỗi request, một lần cho mỗi job
  trong queue, và một lần cho mỗi site ở mỗi lượt cron (mỗi phút trên cả hai
  runtime). Chỉ nên là một lần đọc cache.
- Hãy ném lỗi khi không xác định được. Không bao giờ trả về `'default'` vì một lần
  tra cứu thất bại: làm vậy sẽ gửi câu lệnh của một site tới sai database.
- Đừng đưa connection string vào thông điệp lỗi. CMS bỏ thông tin đăng nhập trong
  URL trước khi ghi log, nhưng chỉ với những URL nó nhận ra.

## Identity service

Các seam ở trên hướng ra ngoài: CMS gọi code mà một bản triển khai đã đăng ký.
Identity service hướng vào trong: code bọc CMS gọi nó để quản lý identity pool
của một site và người dùng cuối trong pool đó, thay vì import phần nội bộ của
CMS vốn thay đổi giữa các bản phát hành. Không có gì được đăng ký, nên bản build
chuẩn không bị ảnh hưởng.

```ts
import { identityErrorBody, identityService } from '@lumibase/cms/identity';

app.post('/members', async (c) => {
  // Your own authorization first: the service trusts its caller.
  const result = await identityService(c).users.provision({ email: 'ada@example.com' });
  return result.ok ? c.json({ data: result.data }, 201) : c.json(identityErrorBody(result.error), result.error.status);
});
```

`identityService(c)` nhận context của một request đã đi qua chuỗi middleware của
CMS, nên site, database của site và các adapter runtime đã được resolve sẵn. Nó
ném lỗi khi request không có site.

### Phạm vi

Mọi lời gọi chỉ giới hạn trong site của `c`:

- một pool chỉ truy cập được khi nó là pool người dùng cuối của site
  (`sites.end_user_pool_id`);
- một tài khoản chỉ truy cập được khi nó nằm trong pool đó **và** là thành viên
  của site.

Mọi thứ khác trả lời y như thứ không tồn tại: `null` khi đọc, `NOT_FOUND` khi
ghi. Tài khoản của pool mặc định không bao giờ truy cập được, kể cả khi là thành
viên của site: chúng dùng chung cho cả instance (staff, và người dùng cuối của
các site không có pool).

### Thao tác

| Lời gọi | Làm gì | Ghi gì |
|---|---|---|
| `pools.list()` | Pool của site (hiện tối đa một) | — |
| `pools.get(poolId)` | Pool, hoặc `null` | — |
| `pools.create({ name, policy? })` | Tạo pool và gán cho site | Audit `identity_pool_created`, `site_identity_pool_changed` |
| `pools.update(poolId, { name?, policy? })` | Đổi tên pool hoặc đổi policy | Audit `identity_pool_updated` |
| `pools.detach(poolId)` | Thôi dùng pool trên site; dòng pool vẫn giữ | Audit `site_identity_pool_changed` |
| `users.provision(input)` | Tạo tài khoản `active` trong pool của site, có hoặc không có mật khẩu, role và metadata | Audit `user_registered`; sự kiện `user.created` |
| `users.get(userId)` | Tài khoản, hoặc `null` | — |
| `users.findByEmail(email)` | Tra cứu trong pool của site theo email identity mode của instance | — |
| `users.disable(userId, { source? })` | `active` → `suspended`, ghi lại ai tạm ngưng (`source`, mặc định `admin`), và kết thúc mọi phiên | Audit `user_status_changed` (`source`); sự kiện `session.revoked` (`access_lost`) |
| `users.enable(userId, { source })` | `suspended` → `active`, gỡ lệnh tạm ngưng do `source` đặt | Audit `user_status_changed` (`source`) |
| `users.changeRole(userId, roleId)` | Chuyển membership của tài khoản trên site sang role khác không có quyền Studio, và kết thúc các access token của nó | Audit `user_role_changed` (`previous`, `current`) |
| `users.revokeSessions(userId)` | Kết thúc mọi phiên | Audit `sessions_revoked`; sự kiện `session.revoked` (`sign_out`) |
| `users.delete(userId)` | Xoá tài khoản như self-service, thay mặt chủ tài khoản | Audit `account_deleted`; sự kiện `session.revoked` (`access_lost`) |
| `users.hardDelete(userId)` | Xoá hẳn dòng tài khoản, sau cùng bước dọn dẹp như `delete` | Audit `account_deleted` (`hard: true`); sự kiện `session.revoked` (`access_lost`) trừ khi đã bị xoá từ trước |
| `users.setInitialPassword(userId, { password, origin: 'migration' })` | Đặt mật khẩu đầu tiên cho tài khoản chưa từng có mật khẩu (di chuyển hash) | Audit `user.password_set` (`origin`) |

Mọi thao tác dùng lại những gì core đã làm; service không thêm hành vi auth nào
và không có kho người dùng riêng:

- `pools.create` áp dụng các kiểm tra của `PUT /api/v1/admin/identity-pools/sites/:siteId`:
  bị từ chối với `SITE_HAS_END_USERS` khi site còn người dùng cuối ở pool mặc
  định, và hỏi entitlement resolver về `identity.enabled` trước (`LIMIT_EXCEEDED`
  khi bị từ chối). Nó cũng bị từ chối với `SITE_HAS_POOL` khi site đã có pool:
  thay pool không thuộc phạm vi của service.
- `pools.detach` bị từ chối với `POOL_IN_USE` khi site còn thành viên trong pool.
  Muốn chặn người dùng cuối của một pool, hãy disable họ.
- `users.provision` kiểm tra mật khẩu theo policy của instance được pool siết
  thêm, và từ chối role có quyền vào Studio hoặc quyền bỏ qua mọi kiểm tra
  (`admin_access`), trên role hay trên policy gắn vào nó
  (`ROLE_NOT_ALLOWED`). Không có
  `roleId` thì tài khoản nhận role Subscriber của site. Nó không chạy hook
  `beforeSignUp`, giống lời mời và SCIM. Tài khoản không mật khẩu đăng nhập bằng
  các cách frontend mà site bật (mã email, magic link, mạng xã hội).
- Kết thúc phiên tăng thế hệ token của tài khoản, nên access token đang lưu hành
  bị từ chối ngay ở request kế tiếp chứ không phải khi hết hạn (auth middleware
  đọc tài khoản ở mỗi request), và thu hồi refresh token trên mọi database có thể
  giữ phiên, như khi đổi mật khẩu. `users.disable` xác định các database đó trước
  khi ghi bất cứ gì, nên một database không truy cập được làm lời gọi thất bại mà
  không có gì thay đổi.
- Một pool có thể được gán cho nhiều site, nên một tài khoản có thể là thành viên
  của nhiều site trong số đó. `users.disable`, `users.enable`,
  `users.revokeSessions`, `users.delete` và `users.hardDelete` trên tài khoản như
  vậy, và `pools.update` trên pool mà site khác cũng dùng, bị từ chối với
  `SHARED_WITH_OTHER_SITES` và không có gì thay đổi: chúng sẽ thay đổi cả các site
  kia. Các site kia không được nêu tên.
- `users.provision` ghi tài khoản, membership của nó trên site và metadata trong
  cùng một transaction: tài khoản trong một pool chỉ đăng nhập được trên site mà nó là
  thành viên, nên site của service là site gốc (home site) của tài khoản.
- `users.hardDelete` chạy bước dọn dẹp của `users.delete` (thông tin xác thực,
  API key do tài khoản tạo) rồi xoá dòng, trong một transaction; membership,
  metadata và các thông tin xác thực còn lại bị xoá theo dòng. Nó nhận cả tài
  khoản đã bị xoá. Khi còn dòng khác tham chiếu tới tài khoản (nội dung nó viết,
  file nó upload) thì bị từ chối với `ACCOUNT_REFERENCED` và không có gì thay
  đổi; khi đó hãy dùng `users.delete`.
- `users.provision` idempotent theo `externalId` (duy nhất trong mỗi pool): một
  lời gọi có `externalId` và email của một tài khoản của site trả về đúng tài
  khoản đó như hiện có, và không áp dụng gì khác trong input; hai lời gọi chạy
  đua nhau chỉ tạo một tài khoản. Cùng `externalId` nhưng email khác, hoặc trên
  tài khoản mà site không với tới, bị từ chối với `EXTERNAL_ID_TAKEN`.
- `users.setInitialPassword` là một compare-and-set: một câu `UPDATE` chỉ ghi khi
  cả `password_hash` lẫn `password_changed_at` của tài khoản đều null, nên nó
  không bao giờ ghi đè một mật khẩu, kể cả mật khẩu đã được đặt rồi bị gỡ
  (`PASSWORD_ALREADY_SET`, 409). Trong hai lời gọi đồng thời, đúng một lời gọi
  đặt được mật khẩu. Nó nhận tài khoản `active` và `invited`; tài khoản bị
  suspend, bị xoá hoặc đang bị khoá thì là `INVALID_STATE`. Mật khẩu dài 1–1024
  byte; các luật độ mạnh của pool không áp dụng cho mật khẩu được di chuyển,
  nhưng kiểm tra rò rỉ (breach check) thì có (`PASSWORD_POLICY`,
  `details.reason: 'breached'`). Hash dùng policy đích của instance. Nó đặt
  `password_changed_at`, nên các link reset phát hành trước đó hết hiệu lực, và
  không tăng thế hệ token hay kết thúc phiên nào. Dòng audit mang `origin`, không
  bao giờ mang mật khẩu; không phát sự kiện auth nào. Không có route HTTP cho nó.
- Đăng nhập vào tài khoản không có hash mật khẩu sẽ kiểm tra mật khẩu nhập vào
  với dummy hash, như với email không tồn tại, nên mất thời gian bằng một lần sai
  mật khẩu.
- `users.enable` không biến tài khoản `invited` thành `active`: làm vậy sẽ bỏ qua
  bước xác minh email (`INVALID_STATE`). `deleted` là trạng thái cuối
  (`ACCOUNT_DELETED`).
- Lệnh tạm ngưng ghi nguồn của nó vào `users.suspended_by` (`SUSPENSION_SOURCES`:
  `admin`, `directory_sync`, `anomaly`), và chỉ nguồn đó gỡ được:
  `users.enable` với nguồn khác bị từ chối với `SUSPENSION_SOURCE_MISMATCH`
  (409, `details.suspendedBy`) và không gì thay đổi, nên một directory sync kích
  hoạt lại người dùng không gỡ được lệnh cấm của quản trị viên, và quản trị viên
  không gỡ được lệnh của sync. Lệnh ghi kiểm tra lại nguồn đã đọc.
  `users.disable` trên tài khoản đã bị tạm ngưng giữ nguồn đầu tiên. Route admin
  `PATCH /api/v1/users/:id` ghi `admin` và chỉ gỡ lệnh tạm ngưng `admin` (cùng
  mã); lệnh ghi status của nó compare-and-set trên status và nguồn đã đọc, như
  service. Tài khoản bị tạm ngưng mà không ghi nguồn (từ trước migration 0081, hoặc
  từ phiên bản app trước trong lúc nâng cấp) được đọc là `admin`. SCIM vô
  hiệu hoá (`active: false`, `DELETE`) tạm ngưng với nguồn `directory_sync`, và
  `active: true` chỉ gỡ lệnh tạm ngưng `directory_sync`: lệnh khác được giữ
  nguyên, resource được trả về với `active: false`, và lần từ chối được ghi
  audit (`scim.user.reactivation_refused`). Một trigger
  giữ `suspended_by` là NULL trên mọi tài khoản không bị tạm ngưng, nên nơi ghi
  gỡ lệnh tạm ngưng mà không nêu cột này không để lại nguồn cũ. AI skill
  `updateUser` theo đúng quy tắc của route admin.
- `users.changeRole` nhận một role của site không có quyền Studio hay quyền
  bỏ qua kiểm tra, như `users.provision` (nếu không là `ROLE_NOT_ALLOWED`). Chỉ membership trên site
  này thay đổi. Nó tăng token generation, nên access token mang role cũ bị từ
  chối ở request kế tiếp; refresh token vẫn giữ, và `/auth/refresh` xác định lại
  role khi gia hạn. Role tài khoản đang có thì không thay đổi gì. Tài khoản đã
  xoá là `ACCOUNT_DELETED`.
- Dòng audit mang `via: 'identity-service'`. Actor là principal đã đăng nhập của
  request, hoặc `identityService(c, { actorEmail })`.

### Kết quả và lỗi

Thao tác đọc trả về giá trị hoặc `null`. Thao tác ghi trả về `{ ok: true, data }`
hoặc `{ ok: false, error }`, trong đó `error` có `code`, `message`, `status` HTTP
mà route nên trả, và `details` tuỳ chọn (`members` cho các xung đột pool,
`dimension` và `limit` cho `LIMIT_EXCEEDED`, `rules` cho `PASSWORD_POLICY`).
`identityErrorBody(error)` chuyển nó thành body lỗi của CMS, `{ errors: [...] }`.
Danh sách mã nằm trong `IDENTITY_ERROR_CODES`.

Tài khoản được trả về không kèm hash mật khẩu hay bất kỳ thông tin xác thực nào:
`id`, `poolId`, `externalId`, `email`, `firstName`, `lastName`, `status`,
`suspendedBy`, `emailVerified`, `emailVerifiedAt`, `hasPassword`, `roleId`,
`createdAt`, `updatedAt`.

`emailVerified` là true khi tài khoản đã chứng minh nhận được thư ở `email`
(`users.email_verified_at`, lần chứng minh gần nhất): link xác minh, lời mời đã
chấp nhận, lần đặt lại mật khẩu đã hoàn tất, mã hoặc link đăng nhập gửi qua
email, mã yếu tố thứ hai gửi qua email, link đăng nhập Member Portal, hoặc đăng
nhập mạng xã hội mà nhà cung cấp khẳng định đúng địa chỉ của tài khoản. Đó là giá trị một OIDC provider xây
trên service có thể phát ra làm `email_verified`. Tài khoản được provision, và
mọi tài khoản từ trước migration 0081, đọc là `false` cho tới khi chứng minh
địa chỉ; một trigger database xoá bằng chứng mỗi khi địa chỉ thay đổi. Đăng nhập
vào tài khoản đã đăng ký mà chưa mở link xác minh bị từ chối với
`ACCOUNT_NOT_VERIFIED` (403, chỉ sau khi đúng mật khẩu), không phải
`ACCOUNT_DISABLED` của tài khoản bị tạm ngưng.

### Phiên bản

`IDENTITY_SERVICE_VERSION` (cũng là `service.version`) là phiên bản của bề mặt
này; hiện là `3` (`2` thêm `users.setInitialPassword`, `externalId` và các mã
`PASSWORD_ALREADY_SET` và `EXTERNAL_ID_TAKEN`; `3` thêm nguồn tạm ngưng cho
`users.disable` và `users.enable` — `enable` nay bắt buộc có nó —,
`users.changeRole`, `suspendedBy`, `emailVerified` và `emailVerifiedAt` trên
tài khoản, `SUSPENSION_SOURCES` và mã `SUSPENSION_SOURCE_MISMATCH`). Đổi một tên hay một chữ ký thì tăng nó; thêm một trường input
tuỳ chọn thì không. `apps/cms/src/__tests__/platform-seams.wiring.test.ts` ghim
các tên được export, các thao tác và phiên bản, nên thay đổi như vậy không thể
merge mà không tăng phiên bản. Một host build theo một phiên bản nên kiểm tra nó
lúc khởi động.

### Chuyển tiếp client IP tin cậy

Một trang đăng nhập hoặc identity gateway đứng trước end-user auth API gọi CMS từ
địa chỉ của chính nó, nên mọi phanh theo IP (login `IP_BLOCKED`, register,
forgot-password, email OTP, magic link, MFA, passkeys) sẽ lấy khoá theo đúng một
địa chỉ đó, và một người truy cập lạm dụng có thể chặn mọi end user. Một caller
mà CMS xác thực được có thể nêu địa chỉ của end user thay vào đó. Mọi phanh đều
đọc client IP qua `extractClientIp`, hàm này khi đó trả về địa chỉ được chuyển
tiếp; `c.get('ip')` và audit trail cũng vậy.

Trong cùng process, đăng ký địa chỉ trên `Request` mà bạn truyền cho app CMS:

```ts
import app from '@lumibase/cms/app';
import { forwardClientIp } from '@lumibase/cms/identity';

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    app.fetch(forwardClientIp(request, endUserIp(request)), env, ctx),
};
```

Việc đăng ký được giữ trong một `WeakMap` có khoá là chính object `Request` đó,
thứ mà không gì ngoài process chạm tới được. Hãy truyền đúng object đó cho
`app.fetch`: một bản sao không mang theo đăng ký nào. `forwardClientIp` ném lỗi
khi giá trị không phải địa chỉ IP.

Từ một process khác, đặt `LUMIBASE_CLIENT_IP_FORWARDING_SECRET` trên CMS (ít
nhất 32 ký tự; không đặt thì tính năng chuyển tiếp tắt) và gửi hai header trên
mỗi request:

| Header | Giá trị |
|---|---|
| `X-LumiBase-Client-IP` | Địa chỉ IP của end user |
| `X-LumiBase-Client-IP-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "v1\n<t>\n<METHOD>\n<path?query>\n<ip>">` |

`signForwardedClientIp({ secret, ip, method, url })` trong
`@lumibase/cms/identity` dựng cả hai. IP trong chuỗi được ký ở dạng chuẩn (IPv4
dạng chấm, IPv6 theo RFC 5952), còn path và query là những gì CMS nhận được. Một
chữ ký được chấp nhận trong 60 giây về mỗi phía so với đồng hồ của CMS
(`FORWARDED_IP_MAX_SKEW_SECONDS`) và chỉ cho method và path mà nó được ký.

Từ bất kỳ caller nào khác, các header này không thay đổi gì: không cấu hình
secret, chữ ký thiếu, sai, hết hạn hoặc sai định dạng, hoặc giá trị không phải
địa chỉ IP, thì địa chỉ được xác định như trước (socket peer,
`LUMIBASE_TRUSTED_PROXIES`, `CF-Connecting-IP` trên Workers). Request không bị
từ chối; chữ ký bị bỏ qua đầu tiên được ghi log một lần cho mỗi process. Cả hai
cách đều chạy trên Workers và Node (chỉ dùng Web Crypto). Code:
`apps/cms/src/modules/login-guard/forwarded-ip.ts`, được mount trong
`apps/cms/src/index.ts` trước CORS và audit context, tức là trước mọi chỗ đọc
client IP.

### Hành động thay người dùng (impersonation)

Core không phát hành token impersonation. Host cho nhân viên hỗ trợ hành động
thay một người dùng cuối tự phát hành token đó, qua một external issuer tin
cậy, với claim `act` (RFC 8693) nêu tên người thực sự hành động. Token
như vậy dùng được như token của chính tài khoản, trừ các route tự phục vụ thay
đổi những gì chỉ chủ tài khoản được đổi: chúng trả `403 IMPERSONATION_FORBIDDEN`,
kèm `action` bị từ chối, trước khi handler chạy:

| `action` | Route (dưới `/api/v1`) |
|---|---|
| `password` | `POST /me/change-password` |
| `mfa` | `POST /me/tfa/setup`, `/me/tfa/confirm`, `/me/tfa/recovery-codes`; `DELETE /me/tfa`; `POST /me/passkeys/registration-options`, `/me/passkeys`, `/me/passkeys/recovery-codes`; `PATCH`/`DELETE /me/passkeys/:id` |
| `linked_identities` | `POST /me/identities/complete`, `/me/identities/:provider/link`, `/me/identities/passkey-options`; `DELETE /me/identities/:id` |
| `sessions` | `DELETE /me/sessions`, `/me/sessions/:id` |
| `consents` | `PUT /me/consents/:type`, `PUT /me/restriction` |
| `account_deletion` | `POST /me/delete`, `/me/delete/passkey-options`; `DELETE /portal/me` (rời Member Portal) |
| `data_export` | `GET /me/data-export`, `GET /me/security-history/export` |
| `api_keys` | `POST /api-keys`, `POST /api-keys/:id/rotate` (secret của key mới tồn tại lâu hơn phiên impersonation) |

Mọi giá trị `act` khác `null` đều tính. Thao tác đọc, tuỳ chọn và đăng xuất vẫn
dùng được. Core hiện chưa có route tự đổi email; route nào thêm cho việc đó cần
được đưa vào danh sách. Code: `apps/cms/src/middleware/impersonation-guard.ts`,
mount trong `apps/cms/src/index.ts` sau chuỗi auth và trước các router `/me`.
Route giả `POST /api/v1/users/:id/impersonate`, vốn trả về một token không nơi
nào chấp nhận, đã bị gỡ, cùng với `users.impersonate` của SDK.

### Thời hạn access token

Access token không bao giờ sống lâu hơn phiên của nó: mọi route ký access token
(đăng nhập bằng bất kỳ cách nào, `/auth/refresh`, bước step-up sau khi đăng ký
yếu tố đầu tiên) giới hạn thời hạn của nó ở thời điểm hết hạn của refresh token
được phát cùng, nên token có phiên đã kết thúc không còn hợp lệ trong phần còn
lại của thời hạn đã cấu hình. TTL đã cấu hình (`STUDIO_SESSION_TTL`,
`FRONTEND_SESSION_TTL`, `accessTtlSeconds` của pool) áp dụng khi phiên dài hơn
nó. Code: `capTtlAtSessionExpiry` trong
`apps/cms/src/services/auth/token-audience.ts`.

## Multi-tenancy

- **Cô lập theo tenant:** mục cache site → organization (khoá theo id của site),
  tenant, snapshot và tenant state đã ghi nhớ (giữ trên context của từng
  request), usage scope (một cho mỗi request hoặc job, gán theo từng site), kết
  quả resolve database (giữ cho một request, một job hoặc một lượt cron, khoá
  theo id của site). Tenant state guard được hỏi về từng site một; việc nền hỏi
  về site được nêu trong job hoặc trong dòng dữ liệu.
- **Dùng chung toàn deployment:** registry. Một lần đăng ký áp dụng cho mọi site
  trong process hoặc isolate. Cùng một đối tượng emitter nhận sự kiện của
  mọi site; mỗi sự kiện mang tenant của riêng nó.

Cách kiểm chứng: `apps/cms/src/services/domains/__tests__/site-organization-cache.test.ts`
và `apps/cms/src/middleware/__tests__/entitlement.test.ts` chạy hai site cạnh nhau
và khẳng định không site nào thấy chủ sở hữu hay quyết định của site kia.
`apps/cms/src/routes/__tests__/site-organization-cache.db.integration.test.ts`
kiểm tra việc vô hiệu hoá trên PostgreSQL. `apps/cms/src/platform/__tests__/usage.test.ts`
kiểm tra việc gán sự kiện request và sự kiện service cho đúng site của chúng.
`apps/cms/src/platform/__tests__/tenant-state.test.ts` chạy ma trận chế độ, method
và bề mặt, và khẳng định một site ở một chế độ không ảnh hưởng tới site khác.
`apps/cms/src/platform/__tests__/features.test.ts` khẳng định endpoint discovery
liệt kê tính năng của một site và không bao giờ của site khác.

Với database resolver, `apps/cms/src/middleware/__tests__/db-routing.test.ts`
định tuyến hai site tới hai database và khẳng định không câu lệnh nào của site
này tới database của site kia, và một resolver lỗi không gửi gì tới database mặc
định. `apps/cms/src/platform/__tests__/database-background.test.ts` khẳng định
điều tương tự cho từng consumer queue được định tuyến, và
`apps/cms/src/__tests__/database-routing.app.test.ts` lặp lại trường hợp lỗi qua
toàn bộ chuỗi middleware. Các test này dùng bản thay thế có gắn ghi nhận, lưu lại
mỗi câu lệnh được gửi đi đâu. Chúng không chạy trên PostgreSQL.

Với identity service, `apps/cms/src/platform/__tests__/identity-service.test.ts`
chạy các truy vấn giới hạn phạm vi của nó trên một bản thay thế có đánh giá mọi
mệnh đề `WHERE`, và khẳng định rằng pool hay tài khoản của site A không thể đọc
hoặc sửa bằng service của site B, rằng tài khoản trong pool dùng chung với site
khác không truy cập được nếu không là thành viên, và rằng tài khoản của pool mặc
định không bao giờ truy cập được. `apps/cms/src/platform/__tests__/identity-service.db.integration.test.ts`
lặp lại phép kiểm tra phạm vi site cùng các câu lệnh pool, provision và xoá trên
PostgreSQL, còn `apps/cms/src/routes/__tests__/identity-service-auth.test.ts`
chạy đăng nhập và refresh qua các route auth sau mỗi thao tác vòng đời.
