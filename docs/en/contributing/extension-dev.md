---
version: 4
lastUpdated: 2026-12-04T01:01:31.279Z
sourceLang: en
contentHash: 72ee6161b03af5e7
codeVerified: 2026-12-04T01:01:31.279Z
codeVerifiedHash: 72ee6161b03af5e7
codeVerifiedClaims: 4
---

# Extension Development Guide

LumiBase extensions allow you to add custom field interfaces, displays, layouts, operation types, and API routes without modifying the core codebase.

## Extension types

| Type | Description | Example |
|------|-------------|---------|
| `interface` | Custom field input UI in the Studio | Color picker, rich text, map |
| `display` | How a field value is rendered in list/detail views | Preview thumbnail, status badge |
| `layout` | Alternative list view layouts | Kanban board, calendar, map view |
| `operation` | Custom Flows operation type | Send SMS, create Stripe invoice |
| `hook` | Server-side lifecycle hooks | Validate on create, sync to CRM |
| `endpoint` | Custom API routes mounted under `/ext/:extensionId/` | Proxy to external service |

## Setup

```bash
npm create @lumibase/extension my-extension
cd my-extension
npm install
```

This scaffolds a project with:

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

### Define the interface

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

### Register the operation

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

### Register the hook

```typescript
registerHook('item.create:articles', onArticleCreate)
```

Available hook events: `item.create:*`, `item.update:*`, `item.delete:*`, `auth.login`, `schema.change`.

## Security model

Extensions run in an **isolated module sandbox**:
- Extensions cannot import from `@lumibase/cms` internal modules
- Network requests go through a capability-gated fetch proxy
- Extensions declare `requiredCapabilities` in their manifest — granted by an admin
- File system access is not available

Available capabilities:
- `items:read` — read items from the CMS
- `items:write` — create/update/delete items
- `files:read` — read file metadata
- `files:write` — upload/delete files
- `schema:read` — read collection/field schema
- `settings:read` — read site settings
- `http:external` — make HTTP requests to external services

## Building and publishing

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

## Local development in Studio

```bash
# Studio dev server
pnpm -F @lumibase/studio dev

# In another terminal: watch, rebuild and hot-swap your extension
npx tsx packages/extension-cli/src/cli.ts dev --dir ./my-extension
```

`lumibase-ext dev` rebuilds the extension on save and hot-swaps it into Studio (UI slots) and into a CMS running on Node (hooks, endpoints, operations) without a restart. It is for local development on Node/Docker only, not Workers. See [Extension Hot Reload](./extension-hot-reload.md) for setup and the security model.

## Sending email from an extension

Extensions do **not** talk to SMTP or an email API directly. LumiBase ships a
shared **EmailService** that owns the transport (SMTP / MailChannels) and a
template + layout store. An extension only decides *who* to mail and *which
template* to use, then calls the core endpoint:

```ts
await ctx.fetch(`${baseUrl}/api/v1/email/send`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-site-id': siteId },
  body: JSON.stringify({ to: ['x@y.z'], templateKey: 'teammate_invite', variables: { name: 'Sam' } }),
});
```

Declare only `http:fetch` (to reach the endpoint) and `env:read` (for the base
URL + token) in your manifest. Author templates in Studio → Settings → Email,
or configure the transport purely by env. Full reference:
[`features/email-service.md`](../features/email-service.md). Working example:
[`examples/extension-email-setup`](../../../examples/extension-email-setup/README.md).

## Licensing

A paid extension needs to know at run time whether it may unlock its paid
features on the site it is running for. The host tells it on every call, so no
secret ships in the bundle. Two sources exist. Both arrive in the same shape:

| Source | Who answers | When |
|---|---|---|
| Host entitlement (`ctx.entitlement`) | The CMS, from the operator's entitlements resolver | Always injected on CMS versions that have it |
| License key (`verifyLicenseKey`) | The extension, offline, from a key you signed | Sites without a marketplace (bring your own license) |

### Reading the host entitlement

| Surface | Where the entitlement is |
|---|---|
| Hook | `entitlement` on the hook payload |
| MCP tool | `ctx.entitlement`, the handler's second argument |
| Endpoint | The `x-lumi-extension-entitlement` request header. Read it with `entitlementFromRequest(c.req.raw)` |
| Studio UI extension | `await getUiEntitlement('<extension-name>')`. It reads only the site active in the Studio |

Always read it through the SDK adapter. The adapter fails closed: on an older
CMS without `ctx.entitlement`, or on malformed data, nothing is granted, and its
methods never throw:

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

The entitlement has this shape: `{ status, source, scope: { siteId, extension }, tier, expiresAt, limits, unrestricted, reason }`,
plus `entitled`, `has(feature)` and `limit(dimension)`.

| `status` | Meaning | Does the host call the extension? |
|---|---|---|
| `active` | Entitled | Yes |
| `grace` | Entitled on a cached answer while the authority is unreachable | Yes |
| `none` | Not entitled. Use this for the free tier of a bundle that serves free and paid tiers | Yes, nothing granted |
| `unavailable` | The resolver failed, or the host is too old. Fails closed | Yes, nothing granted |
| `expired`, `revoked` | The entitlement ended | **No.** The host skips the extension |

What the host does for a `revoked` or `expired` extension:

- **Hooks:** the extension is not loaded and its handler is not called. Other extensions still run.
- **MCP tools:** the call fails with `EXTENSION_NOT_ENTITLED`.
- **Endpoints:** the host answers `403` with `{ errors: [{ code: 'EXTENSION_NOT_ENTITLED', extension, status, retryable: false }] }`.

Your extension never has to handle this case itself, and it never crashes because of it.

On a self-hosted CMS with no entitlements resolver, every extension is
`active` with source `self-hosted`, and every key is granted. That is the
contract's default, so free and paid features both work there. Once an
operator registers a resolver, a key is granted only if the resolver lists it.
An unknown key is `false`. The resolver side is described in
[Platform extension points](../architecture/platform-extension-points.md#extension-entitlements).

The entitlement is scoped to the site of the current request and to your
extension. The host resolves it once per request and caches it only for that
request, so a revocation takes effect on the next request. It works the same on
Cloudflare Workers and Node, in process or in the out-of-process host.

### Bring your own license (offline keys)

Issue keys with the same Ed25519 key pair you use to sign bundles:

```bash
lumibase-ext keygen --key-id acme-licensing --out ./keys
lumibase-ext license --key ./keys/acme-licensing.key.pem --ext seo-pro \
  --tier pro --sites site_abc --exp 2027-12-31T00:00:00Z --limits '{"reports":"unlimited"}'
# prints lbl1.<payload>.<signature>
```

The site admin enters the key in your extension's settings. The extension
ships only the **public** key and verifies the license offline:

```ts
import { verifyLicenseKey } from '@lumibase/extension-sdk';

const ent = await verifyLicenseKey(licenseKey /* from your extension's settings */, {
  publicKey: ACME_LICENSING_PUBLIC_KEY_PEM, // public, safe to bundle
  extension: 'seo-pro',
  siteId: payload.siteId,
});
```

- A key that is missing, tampered with, signed by another key, or issued for
  another extension or another site grants nothing. Its status is `none` with a
  reason: `LICENSE_MISSING`, `LICENSE_MALFORMED`, `LICENSE_BAD_SIGNATURE`,
  `LICENSE_WRONG_EXTENSION` or `LICENSE_WRONG_SITE`.
- A key past `--exp` is `expired`.
- Without `--limits`, a key unlocks the whole extension. With `--limits`, it
  unlocks only the listed keys.
- The host does not read license keys. Disabling the extension on an expired
  license is your extension's decision.

Prefer the host's `ctx.entitlement` when it is available. If your extension
calls its own server to check a license, it has to declare
`http:fetch:<host>`, and the admin sees that. The host's mechanism needs no
network access and no capability.

## Resources

- `packages/extension-sdk/src/index.ts` — the whole SDK surface: TypeScript types for
  every extension API (`ExtensionManifest`, `HookDefinition`, `InterfaceDefinition`, …)
  plus the `define*` helpers (`defineHook`, `defineInterface`, …)
- `packages/extension-sdk/src/entitlement.ts` — `entitlementOf`, `requireEntitlement`,
  `entitlementFromRequest`, `verifyLicenseKey`
- Example extensions: `apps/studio/src/interfaces/` (built-in interfaces as reference)
