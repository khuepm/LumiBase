---
version: 4
lastUpdated: 2026-12-04T01:01:31.279Z
sourceLang: en
translatedFrom: en
sourceHash: 72ee6161b03af5e7
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-04T01:01:31.279Z
codeVerifiedHash: 72ee6161b03af5e7
codeVerifiedClaims: 4
---

# Extension Development Guide

LumiBase extension cho phép bạn thêm các custom field interface, display, layout, operation type và API route mà không cần chỉnh sửa core codebase.

## Extension types

| Type | Mô tả | Ví dụ |
|------|-------------|---------|
| `interface` | UI nhập field tùy biến trong Studio | Color picker, rich text, map |
| `display` | Cách một field value được render trong list/detail view | Preview thumbnail, status badge |
| `layout` | Các layout list view thay thế | Kanban board, calendar, map view |
| `operation` | Custom Flows operation type | Send SMS, create Stripe invoice |
| `hook` | Server-side lifecycle hooks | Validate on create, sync to CRM |
| `endpoint` | Các custom API route được mount dưới `/ext/:extensionId/` | Proxy tới external service |

## Setup

```bash
npm create @lumibase/extension my-extension
cd my-extension
npm install
```

Lệnh này scaffold một project với:

```
my-extension/
  src/
    index.ts          # Extension manifest + registration
    interface.tsx     # UI component (if interface/display/layout)
    operation.ts      # Operation handler (if operation type)
    hook.ts           # Hook handler (if hook)
    endpoint.ts       # Route handler (if endpoint)
  package.json
  tsconfig.json
  vite.config.ts      # Builds to dist/index.js (ESM)
```

## Extension manifest

```typescript
// src/index.ts
import type { ExtensionManifest } from '@lumibase/extension-sdk'

export const manifest: ExtensionManifest = {
  id: 'my-company/color-picker',    // Must be unique in Marketplace
  name: 'Color Picker',
  version: '1.0.0',
  type: 'interface',                 // Extension type
  icon: 'palette',                   // Material icon name
  description: 'A color picker field interface',
  author: {
    name: 'My Company',
    email: 'dev@mycompany.com',
  },
  requiredCapabilities: [],          // Capabilities this extension needs
  compatibleWith: '^1.0.0',          // LumiBase version range
}
```

## Interface extension

```typescript
// src/interface.tsx
import type { InterfaceProps } from '@lumibase/extension-sdk'

export default function ColorPickerInterface({
  value,
  onChange,
  disabled,
  field,
}: InterfaceProps<string>) {
  return (
    <input
      type="color"
      value={value ?? '#000000'}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      style={{ width: '100%', height: '40px' }}
    />
  )
}
```

### Định nghĩa interface

```typescript
// src/index.ts
import { defineInterface } from '@lumibase/extension-sdk'
import ColorPickerInterface from './interface'

export default defineInterface({
  id: 'color-picker',
  name: 'Color Picker',
  component: ColorPickerInterface,
  types: ['string'],   // Compatible field types
  group: 'standard',
  options: [],         // Interface config options shown in Studio
})
```

## Operation extension

```typescript
// src/operation.ts
import type { OperationHandler } from '@lumibase/extension-sdk'

export const handler: OperationHandler = async (options, context) => {
  const { to, message } = options as { to: string; message: string }
  const { runtime, siteId } = context

  // Use runtime abstraction for external calls (HTTP)
  const response = await fetch(`https://api.sms-provider.com/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.SMS_API_KEY}` },
    body: JSON.stringify({ to, message }),
  })

  if (!response.ok) throw new Error(`SMS failed: ${response.statusText}`)

  return { messageId: (await response.json()).id }
}
```

### Đăng ký operation

```typescript
// src/index.ts
import { registerOperation } from '@lumibase/extension-sdk'
import { handler } from './operation'

registerOperation({
  id: 'send-sms',
  name: 'Send SMS',
  icon: 'sms',
  handler,
  options: [
    { field: 'to', name: 'Phone number', interface: 'input', required: true },
    { field: 'message', name: 'Message', interface: 'textarea', required: true },
  ],
})
```

## Hook extension

```typescript
// src/hook.ts
import type { HookHandler } from '@lumibase/extension-sdk'

export const onArticleCreate: HookHandler = async (event, context) => {
  const { item } = event
  const { runtime } = context

  // Validate: title must be at least 5 words
  const wordCount = item.title?.split(' ').length ?? 0
  if (wordCount < 5) {
    throw new Error('Article title must be at least 5 words.')
  }
}
```

### Đăng ký hook

```typescript
registerHook('item.create:articles', onArticleCreate)
```

Các hook event khả dụng: `item.create:*`, `item.update:*`, `item.delete:*`, `auth.login`, `schema.change`.

## Security model

Extension chạy trong một **isolated module sandbox**:
- Extension không thể import từ các internal module của `@lumibase/cms`
- Network request đi qua một capability-gated fetch proxy
- Extension khai báo `requiredCapabilities` trong manifest của nó — được cấp bởi admin
- Không có quyền truy cập file system

Các capability khả dụng:
- `items:read` — đọc item từ CMS
- `items:write` — tạo/cập nhật/xóa item
- `files:read` — đọc file metadata
- `files:write` — upload/xóa file
- `schema:read` — đọc collection/field schema
- `settings:read` — đọc site settings
- `http:external` — thực hiện HTTP request tới external service

## Building và publishing

```bash
# Build the extension bundle
npm run build
# Output: dist/index.js (ESM, signed with your private key)

# Sign the bundle (required for Marketplace)
npm run sign -- --key ./signing-key.pem

# Test locally
lumibase extension install ./dist/index.js --local

# Publish to Marketplace
lumibase extension publish --token $MARKETPLACE_TOKEN
```

## Local development trong Studio

```bash
# Studio dev server
pnpm -F @lumibase/studio dev

# In another terminal: watch, rebuild and hot-swap your extension
npx tsx packages/extension-cli/src/cli.ts dev --dir ./my-extension
```

`lumibase-ext dev` build lại extension khi lưu file và hot-swap nó vào Studio (UI slot) và vào CMS chạy trên Node (hook, endpoint, operation) mà không cần khởi động lại. Tính năng này chỉ dành cho phát triển cục bộ trên Node/Docker, không áp dụng cho Workers. Xem [Hot reload cho extension](./extension-hot-reload.md) để biết cách thiết lập và mô hình bảo mật.

## Gửi email từ một extension

Extension **không** giao tiếp trực tiếp với SMTP hay một email API. LumiBase phát hành một
**EmailService** dùng chung, sở hữu transport (SMTP / MailChannels) và một
kho template + layout. Extension chỉ quyết định *ai* để gửi mail và *dùng
template nào*, rồi gọi core endpoint:

```ts
await ctx.fetch(`${baseUrl}/api/v1/email/send`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-site-id': siteId },
  body: JSON.stringify({ to: ['x@y.z'], templateKey: 'teammate_invite', variables: { name: 'Sam' } }),
});
```

Chỉ khai báo `http:fetch` (để gọi tới endpoint) và `env:read` (cho base
URL + token) trong manifest của bạn. Author template trong Studio → Settings → Email,
hoặc cấu hình transport hoàn toàn bằng env. Tham khảo đầy đủ:
[`features/email-service.md`](../features/email-service.md). Ví dụ thực tế:
[`examples/extension-email-setup`](../../../examples/extension-email-setup/README.md).

## Licensing

Một extension trả phí cần biết lúc chạy rằng nó có được mở khoá tính năng trả
phí trên site đang chạy hay không. Host cho extension biết điều đó ở mỗi lần
gọi, nên bundle không phải chứa bí mật nào. Có hai nguồn, và cả hai đều trả về
cùng một dạng:

| Nguồn | Ai trả lời | Khi nào |
|---|---|---|
| Entitlement của host (`ctx.entitlement`) | CMS, lấy từ entitlements resolver của operator | Luôn được inject trên các phiên bản CMS có tính năng này |
| License key (`verifyLicenseKey`) | Chính extension, offline, từ một key do bạn ký | Site không có marketplace (bring your own license) |

### Đọc entitlement của host

| Bề mặt | Entitlement nằm ở đâu |
|---|---|
| Hook | `entitlement` trên payload của hook |
| MCP tool | `ctx.entitlement`, đối số thứ hai của handler |
| Endpoint | Header request `x-lumi-extension-entitlement`. Đọc bằng `entitlementFromRequest(c.req.raw)` |
| Studio UI extension | `await getUiEntitlement('<extension-name>')`. Hàm này chỉ đọc site đang active trong Studio |

Luôn đọc qua adapter của SDK. Adapter fail closed: trên CMS cũ chưa có
`ctx.entitlement`, hoặc khi dữ liệu sai dạng, không quyền nào được cấp, và các
method của nó không bao giờ throw:

```ts
import { entitlementOf, requireEntitlement } from '@lumibase/extension-sdk';

export default () => ({
  hooks: {
    'items.create.before': async (payload) => {
      // The host puts the entitlement on the hook payload, next to siteId and item.
      const ent = entitlementOf(payload, { extension: 'seo-pro' });
      if (ent.tier === 'pro' && (await ent.has('ai-rewrite'))) {
        // paid path
      }
      const maxPages = await ent.limit('pages'); // number | 'unlimited'; 0 when not granted
      await requireEntitlement(ent, 'reports'); // throws EntitlementError (ENTITLEMENT_REQUIRED)
    },
  },
});
```

Entitlement có dạng `{ status, source, scope: { siteId, extension }, tier, expiresAt, limits, unrestricted, reason }`,
cộng thêm `entitled`, `has(feature)` và `limit(dimension)`.

| `status` | Ý nghĩa | Host có gọi extension không? |
|---|---|---|
| `active` | Có quyền | Có |
| `grace` | Có quyền theo câu trả lời đã cache trong lúc không liên lạc được nguồn cấp quyền | Có |
| `none` | Không có quyền. Dùng cho tier miễn phí của một bundle phục vụ cả tier miễn phí lẫn trả phí | Có, không cấp quyền nào |
| `unavailable` | Resolver lỗi, hoặc host quá cũ. Fail closed | Có, không cấp quyền nào |
| `expired`, `revoked` | Entitlement đã kết thúc | **Không.** Host bỏ qua extension |

Host làm gì với một extension `revoked` hoặc `expired`:

- **Hook:** extension không được load và handler của nó không được gọi. Các extension khác vẫn chạy.
- **MCP tool:** lời gọi thất bại với `EXTENSION_NOT_ENTITLED`.
- **Endpoint:** host trả `403` với `{ errors: [{ code: 'EXTENSION_NOT_ENTITLED', extension, status, retryable: false }] }`.

Extension của bạn không bao giờ phải tự xử lý trường hợp này, và không bao giờ crash vì nó.

Trên CMS tự host không có entitlements resolver, mọi extension đều `active` với
source `self-hosted`, và mọi khoá đều được cấp. Đó là mặc định của contract, nên
ở đó cả tính năng miễn phí lẫn trả phí đều hoạt động. Khi operator đã đăng ký
một resolver, một khoá chỉ được cấp nếu resolver liệt kê nó. Khoá không biết là
`false`. Phía resolver được mô tả trong
[Điểm mở rộng nền tảng](../architecture/platform-extension-points.md#extension-entitlements).

Entitlement được giới hạn theo site của request hiện tại và theo extension của
bạn. Host resolve nó một lần cho mỗi request và chỉ cache trong request đó, nên
một lần thu hồi có hiệu lực từ request kế tiếp. Nó hoạt động như nhau trên
Cloudflare Workers và Node, chạy in-process hay trong host out-of-process.

### Bring your own license (key offline)

Phát hành key bằng chính cặp khoá Ed25519 bạn dùng để ký bundle:

```bash
lumibase-ext keygen --key-id acme-licensing --out ./keys
lumibase-ext license --key ./keys/acme-licensing.key.pem --ext seo-pro \
  --tier pro --sites site_abc --exp 2027-12-31T00:00:00Z --limits '{"reports":"unlimited"}'
# prints lbl1.<payload>.<signature>
```

Admin của site nhập key vào phần cài đặt của extension. Extension chỉ mang theo
key **công khai** và xác minh license offline:

```ts
import { verifyLicenseKey } from '@lumibase/extension-sdk';

const ent = await verifyLicenseKey(licenseKey /* from your extension's settings */, {
  publicKey: ACME_LICENSING_PUBLIC_KEY_PEM, // public, safe to bundle
  extension: 'seo-pro',
  siteId: payload.siteId,
});
```

- Key bị thiếu, bị sửa, được ký bằng key khác, hoặc phát hành cho extension khác
  hay site khác thì không cấp quyền nào. Status của nó là `none` kèm lý do:
  `LICENSE_MISSING`, `LICENSE_MALFORMED`, `LICENSE_BAD_SIGNATURE`,
  `LICENSE_WRONG_EXTENSION` hoặc `LICENSE_WRONG_SITE`.
- Key đã quá `--exp` là `expired`.
- Không có `--limits`, key mở khoá toàn bộ extension. Có `--limits`, key chỉ mở
  khoá các khoá được liệt kê.
- Host không đọc license key. Việc tắt extension khi license hết hạn là quyết
  định của extension.

Hãy ưu tiên `ctx.entitlement` của host khi có. Nếu extension tự gọi về server
của bạn để kiểm license, nó phải khai báo `http:fetch:<host>`, và admin sẽ thấy
điều đó. Cơ chế của host không cần truy cập mạng và không cần capability nào.

## Resources

- `packages/extension-sdk/src/index.ts` — toàn bộ bề mặt SDK: TypeScript type cho mọi
  extension API (`ExtensionManifest`, `HookDefinition`, `InterfaceDefinition`, …) cùng
  các helper `define*` (`defineHook`, `defineInterface`, …)
- `packages/extension-sdk/src/entitlement.ts` — `entitlementOf`, `requireEntitlement`,
  `entitlementFromRequest`, `verifyLicenseKey`
- Extension mẫu: `apps/studio/src/interfaces/` (các built-in interface làm tham chiếu)
