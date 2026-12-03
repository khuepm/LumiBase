---
version: 6
lastUpdated: 2026-12-03T17:49:01.037Z
sourceLang: en
translatedFrom: en
sourceHash: 047f8278fb59fd31
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-03T17:49:01.037Z
codeVerifiedHash: 047f8278fb59fd31
codeVerifiedClaims: 68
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

Trang này trình bày registry, các entry point ghép được, phép tra cứu
site → organization có cache, entitlement resolver, usage emitter, nguồn
external-action tool, tenant state guard, và feature gate.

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

## Phiên bản hợp đồng

`@lumibase/contracts/platform` xuất `PLATFORM_CONTRACT_VERSION`, một chuỗi semver
cho biết bản CMS này hiện thực hoá phiên bản nào của các hợp đồng seam. Nó độc lập
với phiên bản package và chỉ đổi khi hợp đồng đổi.

| Thay đổi với hợp đồng | Tăng |
| --- | --- |
| Bổ sung: thêm seam, thêm trường tuỳ chọn, thêm thành viên vào union mở | minor |
| Gỡ bỏ hoặc đổi chữ ký: seam, trường hay method bị gỡ, đổi tên hoặc đổi kiểu; hành vi mặc định mà một cài đặt có thể dựa vào bị đổi | major |
| Chỉ làm rõ: tài liệu, comment, test chặt hơn | patch |

File entry của bản triển khai có thể khai báo phiên bản mà nó được viết theo:

```ts
import { PLATFORM_CONTRACT_VERSION } from '@lumibase/contracts/platform';
import { registerPlatformSeams } from '@lumibase/cms/platform';

registerPlatformSeams({ entitlements: myResolver }, { contractVersion: '1.0.0' });
```

`contractVersion` là tuỳ chọn. Khi có, **major** khác nhau khiến
`registerPlatformSeams()` ném lỗi lúc khởi động, trước khi đăng ký bất cứ thứ gì,
với thông báo nêu cả hai phiên bản. Minor hoặc patch khác nhau vẫn tương thích
theo chính sách trên. Giá trị không phải semver bị coi là không khớp.

Mỗi khi hằng số này đổi, mục changelog của bản phát hành đó có thêm mục con
`### Platform contracts` nêu rõ đổi gì và vì sao.

Trạng thái mặc định của mọi seam (unlimited, no-op, danh sách tool rỗng, `active`,
không có tính năng nào) được cố định bằng contract test trong
`apps/cms/src/platform/__tests__/contract-defaults.test.ts`, chạy cùng bộ test
của CMS trong CI.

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
`tenant.organizationId` trùng.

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
| `/api/v1/me/data-export` | phục vụ | phục vụ | phục vụ |
| `/api/v1/me/*`, mọi method | phục vụ | phục vụ | `403 TENANT_SUSPENDED` |
| Delivery công khai, `/api/v1/deliver/*` | phục vụ | phục vụ | `404 TENANT_NOT_FOUND` |
| Việc nền có ghi | chạy | bỏ qua | bỏ qua |
| Việc nền duy trì trạng thái dẫn xuất | chạy | chạy | bỏ qua |

Quy tắc trên API có xác thực là HTTP method, ở mọi bề mặt. GraphQL và MCP không
có ngoại lệ: một query GraphQL gửi bằng `GET` vẫn được phục vụ khi `read_only`,
còn mọi `POST` tới `/api/v1/graphql` hoặc `/api/v1/mcp` đều bị từ chối, vì chỉ
body mới phân biệt được đọc với ghi và phép kiểm tra chạy trước khi body được
đọc.

### Nơi CMS gọi guard

| Điểm gọi | Middleware hoặc helper | Thời điểm |
|---|---|---|
| Chuỗi có xác thực | `withTenantState()` | Ngay sau `withTenantExists()`, trước `withAuth()` |
| Delivery công khai | `withDeliveryTenantState(deliverPathSiteId)` | Sau `withDb()` và rate limiter của delivery |
| Queue consumer và sweep theo lịch | `siteWorkGate({ runtime, db })` | Trước khi làm việc cho một site |

Cả hai middleware nằm ở `apps/cms/src/middleware/tenant-state.ts`. Trên chuỗi có
xác thực, guard được hỏi một lần mỗi request và câu trả lời được giữ trên
context; handler đọc nó bằng `tenantStateFor(c)`. Chỉ site có tồn tại mới được
đưa tới guard. Request không mang site nào thì đi qua.

Vì phép kiểm tra chạy trước `withAuth()`, một request bị từ chối không tốn công
xử lý credential, không tốn bộ đếm rate limit và không ghi dòng audit nào. Điều
đó cũng có nghĩa là `403` không phụ thuộc vào việc người gọi đã đăng nhập hay
chưa.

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

### Delivery công khai

Một site bị đình chỉ không được phép phân biệt được với một site không tồn tại.
Vì vậy khi có guard được đăng ký, `withDeliveryTenantState` tự trả lời cả hai
trường hợp, bằng cùng một câu lệnh:

```json
{ "errors": [{ "code": "TENANT_NOT_FOUND", "message": "Unknown site." }] }
```

Status `404`, cùng header, không có `reasonCode`. Route handler không chạy cho
trường hợp nào, và guard không bao giờ bị hỏi về một site không tồn tại. Id site
sai dạng được để lại cho route. Khi không có guard nào được đăng ký, middleware
chỉ cho đi qua và mỗi route delivery trả lời site không tồn tại như trước giờ.

### Việc nền

`serve.ts` dựng một gate cho mỗi process; Worker dựng một gate cho mỗi lô queue
(`openWorkerQueueResources`) và một cho mỗi lần gọi `scheduled`. Khi không có
guard nào được đăng ký, `siteWorkGate()` trả một hằng dùng chung cho phép mọi
thứ mà không tra cứu. Việc nền thuộc một trong hai loại:

| Loại | Ý nghĩa | Consumer và sweep |
|---|---|---|
| `write` | Tạo hoặc đổi nội dung của site, hoặc hành động thay mặt site | `agent-runs`, `flow-runs`, `flow-events`, `agent-veto-commits`; content scheduler (publish, unpublish, release, flow theo lịch), goal dispatch, retention, revision retention, tiếp tục import, tiếp tục locale generation, bản tin nội dung hằng tuần |
| `maintain` | Đưa trạng thái dẫn xuất về khớp với nội dung đã có | `content-indexing`, `revalidation-dispatch`, `cdc-dispatch`, `encryption-envelope-migration`; deployment poll, backend template effects |

Một job trong queue không được chạy thì bị bỏ: consumer trả về bình thường, nên
queue xác nhận job và không thử lại, và một dòng log được ghi mà không kèm body
của job. Sau khi gỡ đình chỉ, hãy dựng lại search index cho site đó. Sweep thì
chỉ để nguyên các dòng của site đang đóng, nên chúng được xử lý ở lượt đầu tiên
sau khi site mở lại. Sweep đọc một lô có giới hạn dùng `batchForOpenSites()`,
hàm này đọc lại mà không lấy các site đang đóng để dòng của chúng không chiếm
hết lô.

Những việc sau chạy ở mọi chế độ: trình ghi audit log, audit rotation, dọn
refresh token, dọn review run, pageview flush, các sweep approval, run và
question bị treo, upload expiry, orphan sweep, malware scan sweep và video
sweep. Chúng chỉ ghi nhận, làm hết hạn hoặc cách ly những gì đã tồn tại.

### Xử lý lỗi

Guard ném lỗi, hoặc trả về thứ không phải một state, sẽ được ghi log với
`seam: 'tenantState'` và được coi là `active`. Hạn chế một tenant là quyết định
của guard, không bao giờ là hệ quả phụ của việc nó lỗi.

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
định tenant của request và không bao giờ reject.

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
liệt kê, và khi không tải được danh sách. Danh sách được đọc qua API client,
nên nó mang bearer token và API base URL mà shell desktop và mobile dựa vào.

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

## Multi-tenancy

- **Cô lập theo tenant:** mục cache site → organization (khoá theo id của site),
  tenant, snapshot và tenant state đã ghi nhớ (giữ trên context của từng
  request), usage scope (một cho mỗi request hoặc job, gán theo từng site).
  Guard được hỏi về từng site một; việc nền hỏi về site được nêu trong job
  hoặc trong dòng dữ liệu.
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
