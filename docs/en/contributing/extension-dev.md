---
version: 4
lastUpdated: 2026-12-03T22:12:28.137Z
sourceLang: en
contentHash: 328f3a5ea4d21318
codeVerified: 2026-12-03T22:12:28.137Z
codeVerifiedHash: 328f3a5ea4d21318
codeVerifiedClaims: 6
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

Publishing uses the `lumibase-ext` CLI (`@lumibase/extension-cli`, Node 22+). It works from any directory — no checkout of the monorepo needed:

```bash
# 1. Build your bundle with any tool (the CLI is build-agnostic) -> dist/index.js

# 2. One-time: create an Ed25519 key pair, then register the PUBLIC key with the CMS operator
npx @lumibase/extension-cli keygen --key-id acme-1

# 3. Check the manifest `entry` points at a real file and print its SHA-256
npx @lumibase/extension-cli pack

# 4. Sign the bundle (writes dist/index.js.sig.json)
npx @lumibase/extension-cli sign --bundle ./dist/index.js --key ./keys/acme-1.key.pem --key-id acme-1

# 5. Host dist/index.js at a stable https URL, then publish (preview first with --dry-run)
npx @lumibase/extension-cli publish --api https://cms.example.com --token "$LUMIBASE_STAFF_TOKEN" \
  --site <siteId> --bundle-url https://cdn.example.com/acme-seo/1.2.3/index.js \
  --sig ./dist/index.js.sig.json --dry-run
```

`publish` reads `lumibase-extension.json` (`name`, `version`, `type`, `entry`, `capabilities`, and the optional `marketplace` block: `slug`, `publisherName`, `description`, `category`, `tags`, `licenseType`, `repositoryUrl`, `documentationUrl`, `readme`, `pricing`), then calls `POST /api/v1/marketplace/publish` and prints the listing URL.

- **Token:** a staff user token with `extensions:configure`. API keys (`lbk_…`) are refused up front.
- **Checks before the request:** the file at `--bundle-url` is fetched and its SHA-256 compared with the signed one (`--no-fetch` skips it); the sidecar must belong to the local bundle. A mismatch fails before the API is called.
- **Signing inline:** pass `--key <private.pem> --key-id <id>` instead of `--sig` to sign during publish. `--build` bundles `entry` with esbuild first (`--out` sets the output file).
- **Versions:** a manifest version that differs from the `package.json` next to it, or from `--tag`, prints a warning; `--strict` makes it an error.
- **`--dry-run`:** does every check and prints the request body, but sends nothing. `--pricing-json` takes inline JSON or a file path; `--publisher` overrides `marketplace.publisherName`.
- **Re-running is safe:** a published version is immutable and publishing the same bytes again is a no-op (`already published`), so repeat the command after a network error. A different bundle under the same version is `VERSION_IMMUTABLE` — bump `version`.
- **Errors:** the server code is printed with a hint, for example `RESERVED_NAMESPACE` (`lumibase-*` needs an official key), `SLUG_OWNED`, `VERSION_YANKED`, `SIGNATURE_INVALID`, `FORBIDDEN`. Exit code is `2` for a CLI-reported failure.

The CLI is released to npm by `.github/workflows/release-extension-cli.yml` on an `extension-cli-v<version>` tag (and by the product release). After publishing, versions are managed with yank / unpublish / deprecate — see [Marketplace › Version lifecycle](../features/marketplace.md#version-lifecycle-yank-unpublish-deprecate).

> The `npm create @lumibase/extension` scaffold shown under Setup, and a `lumibase extension publish` command, do not exist yet; use the commands above and copy an example from `examples/` as a starting point (tracked in #648).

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

## Resources

- `packages/extension-sdk/src/index.ts` — the whole SDK surface: TypeScript types for
  every extension API (`ExtensionManifest`, `HookDefinition`, `InterfaceDefinition`, …)
  plus the `define*` helpers (`defineHook`, `defineInterface`, …)
- Example extensions: `apps/studio/src/interfaces/` (built-in interfaces as reference)
