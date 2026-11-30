---
version: 6
lastUpdated: 2026-11-30T02:46:09.129Z
sourceLang: en
translatedFrom: en
sourceHash: 2baf096e75504d53
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-11-30T02:46:09.129Z
codeVerifiedHash: 2baf096e75504d53
codeVerifiedClaims: 64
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
  đều là không giới hạn.
- **Cài đặt lỗi không bao giờ làm hỏng request.** Nếu một cài đặt ném lỗi, CMS ghi
  log và tiếp tục như thể cài đặt mặc định đã trả lời.
  Ngoại lệ duy nhất là database resolver, vốn fail closed (xem
  [Database resolver](#database-resolver)).

Trang này trình bày registry, các entry point ghép được, phép tra cứu
site → organization có cache, entitlement resolver, usage emitter, nguồn
external-action tool, và database resolver.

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
| Hợp đồng database resolver | `packages/contracts/src/platform/database.ts` |
| Helper database resolver | `apps/cms/src/platform/database.ts` |
| Lớp bọc kết nối có guard | `packages/runtime/src/guarded-sql.ts` |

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
| `@lumibase/cms/cloudflare` | Handler Workers (`fetch`, `scheduled`, `queue`) cùng hai lớp Durable Object `SiteRoom` và `PageviewCounter` |
| `@lumibase/cms/node` | `startNodeServer()` — import không khởi động gì cả |
| `@lumibase/cms/platform` | Registry và các helper theo request |

### Cloudflare Workers

Trỏ `main` trong `wrangler.toml` của bạn tới một file như dưới đây. Giữ nguyên khối
`[alias]` từ `apps/cms/wrangler.toml`; nó giữ các adapter Docker nằm ngoài bundle
của Worker.

```ts
import handler, { PageviewCounter, SiteRoom } from '@lumibase/cms/cloudflare';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver });

export default handler;
export { PageviewCounter, SiteRoom };
```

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

Khi không có resolver nào được đăng ký, middleware cho qua thẳng: không tra cứu
tenant, không đọc cache. Khi có, nó gọi `authorize` một lần cho mỗi request.

Handler và service đọc snapshot bằng `entitlementsFor(c)`. Snapshot được phân giải
một lần cho mỗi request và giữ trên context. Để hỏi về một hành động cụ thể, gọi
`authorizeEntitlement(c, { dimension, amount, surface })`.

Chưa route có sẵn nào tham khảo snapshot. Các helper tồn tại để công việc về sau
làm được điều đó mà không phải đổi hợp đồng.

### Định dạng từ chối

Khi `authorize` trả về `allowed: false`, middleware trả lời HTTP 429:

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

## Database resolver

Mặc định mọi request, job trong queue và vòng quét định kỳ đều dùng một database
duy nhất mà runtime được cấu hình. Seam `database` cho phép một bản triển khai
đặt một số tenant lên một Postgres khác — để chia shard một instance lớn, hoặc
giữ dữ liệu của một site ở một vùng nhất định — bằng cách chọn đích (target)
cho từng tenant trước truy vấn dữ liệu tenant đầu tiên.

```ts
registerPlatformSeams({
  database: {
    resolve: async (ctx, tenant, host) => ({ target, generation: 4, fencing: 'none' }),
    targets: async (ctx) => [targetA, targetB],
  },
});
```

Một `DatabaseTarget` có `id`, `connection(role)` (`'app'` hoặc `'system'`, trả
về cùng loại client với `DatabaseProvider` của runtime) và
`hasSystemConnection()`, và tùy chọn `fencing` (xem
[Fencing vòng quét định kỳ](#fencing-vòng-quét-định-kỳ)). Một `DatabaseRoute` là
`{ target, generation, fencing }`. `registerPlatformSeams()` ném lỗi khi thiếu
`resolve` hoặc `targets`, hoặc khi một guard, `leaseTarget`, `resolveHost` hay
`close` không phải là function.

Resolver sở hữu các kết nối của đích. CMS chỉ bọc client mà `connection(role)`
trả về và không bao giờ tự mở hay đóng client, vì vậy `connection()` nên trả về
cùng một client ở mọi lần gọi thay vì một pool mới. `close()` (tùy chọn) giải
phóng chúng: entry Node gọi nó một lần khi nhận `SIGTERM`, sau khi database của
runtime đã đóng. Workers không bao giờ gọi nó.

### Không đăng ký

Call site kiểm `isPlatformSeamRegistered('database')` trước. Không đăng ký gì thì
chúng dùng `DatabaseProvider` của runtime y như trước, không thêm việc hay I/O.

### Fail closed

Khác các seam còn lại, lỗi ở đây là từ chối. Resolver ném lỗi, quá thời gian
(5 giây), hoặc trả `null`, `undefined` hay một route sai hình dạng thì request
nhận **503 `DATABASE_UNAVAILABLE`**. Khi đã đăng ký resolver, CMS không bao giờ
quay về database của runtime, vì một câu trả lời sai sẽ đưa truy vấn của tenant
này vào database của tenant khác. Bản triển khai nào giữ một số tenant trên
database gốc thì trả database đó như một đích tường minh.

```json
{ "errors": [{ "code": "DATABASE_UNAVAILABLE", "message": "The database for this tenant is unavailable.", "retryable": true }] }
```

### Đường request

`withDb()` và `withSystemDb()` (`apps/cms/src/middleware/db.ts`) hỏi resolver
một lần cho mỗi request, với site do `withTenant` đặt và host của request, rồi
giữ route trên context (`databaseRoute`). `scopedDbFor`, `systemDbFor` và
`organizationScopedDbFor` đều dựng từ cùng đích đó. Một request, một đích:

- `scopedDbFor(c, siteId)` cho một site khác site của request bị từ chối (503),
  trừ khi handler đã gọi `routeSiteDatabase(c, siteId)` trước; hàm này phân giải
  site đó và từ chối khi nó nằm ở một đích khác.
- `LUMIBASE_DB_RLS=enforce` hoạt động như cũ: `createSiteScopedSql` bọc kết nối
  mà đích trả về.

### Việc định kỳ và queue

- **`scheduled` trên Workers:** chỉ quét các đích hợp lệ do `targets()` trả về,
  khử trùng theo `id`. Danh sách rỗng hoặc lỗi thì không quét gì và ghi log;
  database của runtime không bao giờ bị quét ngầm. Lỗi ở một đích không chặn
  các đích khác.
- **Consumer queue trên Workers:** mỗi message được định tuyến theo `siteId` mà
  nó mang. Định tuyến lỗi thì message được retry.
- **Node (`serve.ts`):** mọi vòng quét cron và consumer queue lấy database từ
  `apps/cms/src/node-background.ts`. Không đăng ký gì thì đó là kết nối system
  của runtime, dùng y như trước. Khi có resolver:
  - mỗi callback cron chạy một lần cho mỗi đích, cùng quy tắc với `scheduled`
    trên Workers (chỉ đích hợp lệ, khử trùng, không chạy gì khi danh sách rỗng
    hoặc lỗi, lỗi ở một đích không chặn các đích khác). Bao gồm lượt chạy hằng
    giờ (xoay vòng audit, dọn refresh token, upload mồ côi, bản tin hằng tuần,
    xóa review run, telemetry), flush pageview, các vòng quét veto, claim phê
    duyệt, run bị bỏ dở và câu hỏi, bộ lập lịch nội dung, retention, retention
    revision, tiếp tục import và locale, điều phối goal, poll deployment, lịch
    flow và vòng quét dự phòng 30 giây của change feed;
  - mỗi job trong queue được định tuyến theo `siteId` mà nó mang, như consumer
    queue trên Workers: `agent-runs`, `content-indexing`,
    `revalidation-dispatch`, `audit-log`, `cdc-dispatch`, `flow-events`,
    `flow-runs`, `agent-veto-commits`, `deployment-status` và
    `encryption-envelope-migration`. Định tuyến lỗi thì job thất bại và queue
    retry nó. Job không có `siteId` bị từ chối và ghi log, không bao giờ chạy
    trên database của runtime;
  - job `content-scheduler` không mang site (nghĩa là "chạy tick ngay"), nên nó
    chạy tick một lần cho mỗi đích, như cron. Khác cron, nó không nuốt lỗi:
    nó vẫn đi qua mọi đích hiện có, rồi thất bại (để queue retry) khi
    `targets()` lỗi hoặc liệt kê một đích sai hình dạng, hoặc tick lỗi ở bất kỳ
    đích nào;
  - bộ gom batch audit không được dùng, vì một batch trộn nhiều site. Như trên
    Workers, `AuditLogger` ghi từng dòng trên db mà nó được giao (db đã định
    tuyến của request hoặc db đích của vòng quét). Job đã có sẵn trong
    `audit-log` được ghi mỗi job một dòng trên đích của site đó.

### Fencing vòng quét định kỳ

Một vòng quét ghi xuyên qua các site của một đích bằng system role (bộ lập lịch
xuất bản và gỡ xuất bản, retention, xoay vòng audit), và `targets()` chỉ là
một ảnh chụp, nên câu lệnh của nó không mang guard theo site. Thay vào đó, đích
được fence:

- Một đích có thể đặt `fencing: 'required'` hoặc `'none'`. Khi không nói gì,
  đích là `required` nếu resolver cung cấp `guardWrite` hoặc `guardRead`, và
  `none` trong trường hợp còn lại. Giá trị khác làm đích sai hình dạng, và nó bị
  bỏ qua.
- `leaseTarget(ctx, target)` (tùy chọn) trả về `{ release() }`. CMS lấy lease
  trước vòng quét trên đích đó và gọi `release()` sau đó, dù vòng quét thành
  công hay không. Trong lúc giữ lease, resolver không được chuyển (cutover)
  tenant nào ra khỏi hoặc vào đích đó, và phải ném lỗi khi đang có cutover hoặc
  đích đã ngừng phục vụ. Khi có `leaseTarget`, nó được dùng cho mọi đích.
- Đích `required` không bao giờ bị quét khi không có lease. Không có
  `leaseTarget`, ném lỗi, quá thời gian (5 giây) hoặc câu trả lời không có
  `release` thì đích bị bỏ qua và được ghi log như một đích lỗi; các đích khác
  vẫn chạy. Lease được cấp sau khi quá thời gian sẽ được trả lại ngay khi tới.
- Lượt `scheduled` trên Workers và lượt chạy hằng giờ trên Node chờ phần việc
  chúng khởi chạy trên một đích xong rồi mới trả lease của đích đó.

### Phân giải host

`withTenant` phân giải một request không có `X-Lumi-Site` từ host của nó, qua
mục cache `site-host:<fqdn>`. Mục này hết hạn sau 24 giờ (hoặc cache bị xóa),
nên một lần miss được đọc xuyên (read-through)
(`apps/cms/src/services/domains/host-lookup.ts`):

- Không có resolver: dòng `lumibase_site_domains` của hostname đó có
  `status = 'active'`, đọc trên kết nối system của runtime, rồi ghi lại mục
  cache.
- Đã đăng ký resolver: bảng domain có thể nằm ở bất kỳ đích nào, nên CMS chỉ
  hỏi `resolveHost(ctx, host)` (tùy chọn), hàm này trả `{ siteId }` cho một
  domain active hoặc `null`. Không có `resolveHost` thì không truy vấn gì, miss
  vẫn là miss và request cần `X-Lumi-Site`.

Một host không có domain active được nhớ là miss trong 60 giây, cho tới khi
domain chuyển sang active. Ném lỗi, quá thời gian hoặc câu trả lời sai hình
dạng được coi là không có site và không được cache. CORS cấp cho các domain của
chính site (`apps/cms/src/config/cors-site-domains.ts`) dùng cùng phép tra cứu
này.

### Bootstrap instance (setup)

Setup là bootstrap của instance, không phải việc của tenant. Bước khởi động
setup token (`runSetupTokenStartup` trong `serve.ts`) và các route
`/api/v1/setup/*` dùng cùng một database, kết nối system của runtime, kể cả khi
đã đăng ký resolver. Các route lấy nó từ `withInstanceBootstrapDb()`
(`apps/cms/src/middleware/instance-bootstrap-db.ts`), chính là `withSystemDb()`
khi không đăng ký gì. Resolver không được hỏi: request setup không có tenant,
và route không có tenant bị từ chối khi `fencing: 'required'`.
Vì vậy `POST /setup/complete` tạo site đầu tiên và admin của nó trên database
của runtime; bản triển khai nào phục vụ site đó thì trả database của runtime
cho nó như một đích tường minh. Chỉ router setup được dùng helper này
(`database-seam.wiring.test.ts`).

### Generation và guard

`generation` là route generation của tenant (theo tenant, không theo đích).
Với `fencing: 'required'`, resolver phải cung cấp `guardWrite` và `guardRead`
và route phải mang generation, nếu không request nhận 503 trước mọi truy vấn.
Khi route có guard, mọi câu lệnh và transaction trên các kết nối của nó chạy
dưới dạng `BEGIN; <guard>; <statement>; COMMIT`: `guardRead` cho một `SELECT`
thuần, `guardWrite` cho mọi câu lệnh khác và cho `begin()`, với scope
`{ siteId }`. Guard ném `StaleRoute` thì request nhận **409 `STALE_ROUTE`**;
`DatabaseUnavailable` hoặc lỗi khác thì nhận 503, và transaction bị rollback.
Với `fencing: 'required'`, request không có site (route organization) bị từ
chối, vì không xác định được các site mà nó chạm tới.

Giới hạn hiện tại: vòng quét định kỳ được fence theo đích (một lease), không
theo site, message trong queue không mang generation lúc được tạo, một thao tác ghi bằng kết nối
system chỉ được guard theo site của chính request, và phần flush của Durable
Object chưa được định tuyến.

### Route vận hành

`/health`, phần chẩn đoán ops và bước kiểm RLS lúc khởi động vẫn báo cáo về
database của chính runtime. `apps/cms/src/__tests__/database-seam.wiring.test.ts`
báo lỗi khi bất kỳ module nào khác lấy kết nối từ runtime.

## Multi-tenancy

- **Cô lập theo tenant:** mục cache site → organization (khoá theo id của site),
  tenant và snapshot đã ghi nhớ (giữ trên context của từng request), usage scope
  (một cho mỗi request hoặc job, gán theo từng site), database route (giữ trên
  context của từng request; message trong queue được định tuyến theo site của
  chính nó).
- **Dùng chung toàn deployment:** registry. Một lần đăng ký áp dụng cho mọi site
  trong process hoặc isolate. Cùng một đối tượng emitter nhận sự kiện của
  mọi site; mỗi sự kiện mang tenant của riêng nó.

Cách kiểm chứng: `apps/cms/src/services/domains/__tests__/site-organization-cache.test.ts`
và `apps/cms/src/middleware/__tests__/entitlement.test.ts` chạy hai site cạnh nhau
và khẳng định không site nào thấy chủ sở hữu hay quyết định của site kia.
`apps/cms/src/routes/__tests__/site-organization-cache.db.integration.test.ts`
kiểm tra việc vô hiệu hoá trên PostgreSQL. `apps/cms/src/platform/__tests__/usage.test.ts`
kiểm tra việc gán sự kiện request và sự kiện service cho đúng site của chúng.
`apps/cms/src/middleware/__tests__/db-resolver-seam.test.ts` ánh xạ hai site vào
hai đích và khẳng định request của một site chỉ chạy câu lệnh trên đích của nó,
và mọi lỗi của resolver đều để database của runtime nguyên vẹn.
