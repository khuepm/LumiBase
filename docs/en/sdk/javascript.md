---
version: 12
lastUpdated: 2026-12-18T16:01:03.216Z
sourceLang: en
contentHash: fdec4a95b5e7d571
codeVerified: 2026-12-24T22:03:53.180Z
codeVerifiedHash: fdec4a95b5e7d571
codeVerifiedClaims: 36
---

# LumiBase JavaScript SDK

> **Package:** `@lumibase/sdk`
>
> A composable, typed REST client for LumiBase, plus realtime subscriptions and TypeScript type generation.

## Installation

```bash
npm install @lumibase/sdk
# or
pnpm add @lumibase/sdk
```

## The shape of this SDK

Two things to know before the examples, because they differ from most CMS clients:

1. **The client is a transport, not a façade.** `createLumiClient` gives you
   `rawRequest`, `request`, and `with`. Operations are separate **command**
   functions you pass to `request` — a command is a function that takes the
   client and returns a promise. This keeps the bundle tree-shakeable: you import
   only the commands you use.
2. **The client holds one session.** Pass a `token` you already hold (an API key,
   a session JWT, or `dev:<email>:<role>` in dev mode), or `''` and sign a user in
   with the [`auth()` plugin](#end-user-sign-in-via-auth). The client can
   silently refresh the session if it also has a `refreshToken`.

A convenience plugin, `legacyRest()`, bundles the whole REST surface into grouped
namespaces if you would rather not import commands individually.

## Quick start

```typescript
import { createLumiClient, readItems } from '@lumibase/sdk'

const client = createLumiClient({
  url: 'https://api.mysite.lumibase.dev',
  siteId: 'site_abc123',
  token: process.env.LUMIBASE_TOKEN!,
})

// Commands are curried: build one, hand it to request().
const articles = await client.request(
  readItems('articles', {
    filter: { status: { _eq: 'published' } },
    sort: ['-created_at'],
    limit: 10,
  }),
)
```

---

## Client configuration

`createLumiClient(opts: LumiClientOptions)` (`packages/sdk/src/client.ts`):

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `url` | `string` | Yes | API base URL, e.g. `https://api.lumibase.dev` |
| `token` | `string` | Yes | Bearer token: a session JWT, an API key (`lbk_…`) or `dev:<email>:<role>` in dev mode (`LUMIBASE_DEV_AUTH=true`). `''` sends no `Authorization` header until `setSession()` gives the client one |
| `siteId` | `string` | Yes | Active tenant id; sent as `X-Lumi-Site` |
| `fetcher` | `typeof fetch` | No | Override fetch (Node/Workers polyfills); defaults to `globalThis.fetch` |
| `headers` | `Record<string, string>` | No | Extra headers on every request |
| `onUnauthorized` | `() => void` | No | Fires once on a `401`, before the `LumiError` throws — clear the stale token and route to login. With auto-refresh on, it fires only after a refresh attempt also fails. It does not fire when a sign-in route refuses a credential (a wrong password or code) |
| `refreshToken` | `string` | No | Rotating refresh token. A `401` then triggers one `POST /api/v1/auth/refresh` and retries the original request once |
| `onTokensRefreshed` | `(tokens) => void` | No | Called after a successful silent refresh with the rotated pair, so the host can persist them — the old refresh token is now revoked |

The returned `LumiClient`:

| Member | Description |
|--------|-------------|
| `rawRequest<T>(path, init?)` | One HTTP call; returns `{ data, meta? }` |
| `request<Output>(command)` | Runs a command function against this client |
| `with(plugin)` | Returns the client extended by a plugin's members; chained plugins keep every earlier plugin's members in the type |
| `setSession(session \| null)` | Adopt `{ token, refreshToken? }` after a sign-in, or drop the session with `null` |
| `refreshToken` | The refresh token the client holds now, or `undefined`. Read-only; it rotates on every refresh |
| `url`, `token`, `siteId`, `fetcher` | The resolved configuration |

Refresh is single-flight: a burst of parallel `401`s triggers one refresh, not one per request.

---

## Grouped namespaces via `legacyRest()`

`legacyRest()` is a plugin. Attach it with `with()` and you get the REST surface
as namespaces — convenient for application code and for Studio:

```typescript
import { createLumiClient, legacyRest } from '@lumibase/sdk'

const client = createLumiClient({ url, siteId, token }).with(legacyRest())

await client.schema.collections.list()
await client.items('articles').list({ limit: 20 })
await client.me.getPreferences()
```

Namespaces exposed: `schema` (`collections`, `fields`, `relations`), `items`,
`roles`, `policies`, `access`, `apiKeys`, `shares`, `me`, `permissions`,
`presets`, `translations`, `tm`, `settings`, `uploads`, `site`, `domains`,
`users`, `teams`, `folders`, `files`, `webhooks`, `activity`, `extensions`,
`deployments`, `realtime`.

---

## End-user sign-in via `auth()`

> For a managed session — storage, automatic refresh, cross-tab sync, every
> sign-in method, MFA, React hooks and Next.js helpers — use
> `createAuthClient` instead: see [End-user authentication](./auth.md). The
> plugin below is the lower-level option and stays as it is.

Apps built on LumiBase sign their users in against the site's own accounts
(`/api/v1/auth/*`, in `packages/sdk/src/rest/auth.ts`). Start the client with
an empty `token` — it sends no `Authorization` header until there is a session —
and add the `auth()` plugin:

```typescript
import { createLumiClient, legacyRest, auth } from '@lumibase/sdk'

const lumi = createLumiClient({ url, siteId: 'wordai', token: '' })
  .with(legacyRest())
  .with(auth({ onSession: (session) => save(session) })) // null on sign-out

await lumi.auth.register({ email, password, firstName })   // emails a verification link
await lumi.auth.verifyEmail(tokenFromTheLink)

const result = await lumi.auth.login({ email, password })
if (result.status === 'mfa_required') {
  // result.methods: 'totp' | 'email_otp' | 'webauthn'
  await lumi.auth.verifyTotp({ challengeToken: result.challengeToken, code })
}

await lumi.items('lessons').list()        // runs as the signed-in user
const me = await lumi.auth.currentUser()  // { userId, email, roles, isFrontendUser, siteId }
await lumi.auth.logout()                  // revokes the refresh token server-side, drops the session
```

The plugin's sign-in methods (`login`, `verifyTotp`, `verifyEmailOtp`,
`refresh`) adopt the new session on the client with `setSession()`, so later
calls send the new access token and a `401` refreshes with the new refresh
token. `logout` drops the session even when the server call fails. Without an
argument it revokes the refresh token the client holds (`lumi.refreshToken`).

| Method | Endpoint | Returns |
|--------|----------|---------|
| `register(input)` | `POST /auth/register` | `{ status: 'pending_verification' }`, whether or not the email already has an account |
| `verifyEmail(token)` | `POST /auth/verify-email` | `{ status: 'verified' \| 'already_verified' }` |
| `resendVerification(email)` | `POST /auth/resend-verification` | `{ status }` |
| `login({ email, password, realm? })` | `POST /auth/login` | `{ status: 'authenticated', session }` or `{ status: 'mfa_required', challengeToken, expiresIn, methods }` |
| `verifyTotp({ challengeToken, code \| recoveryCode })` | `POST /auth/verify-totp` | the session |
| `sendEmailOtp(challengeToken)`, `verifyEmailOtp({ challengeToken, code })` | `POST /auth/email-otp/send`, `POST /auth/verify-email-otp` | `{ status }`, then the session |
| `refresh(refreshToken)` | `POST /auth/refresh` | the rotated pair |
| `logout(refreshToken?)` | `POST /auth/logout` | — |
| `currentUser()` | `GET /auth/me` | the caller |
| `forgotPassword(email)`, `resetPassword({ token, password })` | `POST /auth/forgot-password`, `POST /auth/reset-password` | `{ status }` |
| `passwordPolicy()` | `GET /auth/password-policy` | the site's password rules |

Each method also exists as a command (`login`, `register`, `verifyEmail`,
`getCurrentUser`, `refreshSession`, …) for `client.request(...)`. Commands
return what the server answered and never change the client's session.

Failures reject with `LumiError` carrying the server's code, for example
`INVALID_CREDENTIALS` (401), `ACCOUNT_DISABLED` (403, the email is not verified
yet), `TENANT_ACCESS_DENIED` (403, the account is not a member of this site),
`REGISTRATION_DISABLED`, `PASSWORD_POLICY` (400, names each rule) and
`RATE_LIMITED` (429).

A `401` from a sign-in route (`login`, `verifyTotp`, `verifyEmailOtp`, …) is
about the credential you sent, not about the session. The client does not
refresh and send it again, and does not call `onUnauthorized`. A second-factor
challenge works once: after a wrong code, call `login` again for a new one.

Notes:

- **Where to keep tokens.** In a server-rendered app (Next.js, Remix…), call
  these from server code and keep the pair in `httpOnly` cookies; never put a
  refresh token in `localStorage`. `onSession` and the client's
  `onTokensRefreshed` hand you every new pair to persist.
- **One client per user.** A client holds one session and `auth()` changes it
  in place. On a server, create the client inside the request; a client shared
  between requests would serve one user's session to another.
- **Accounts belong to the site.** A session works only on the site that issued
  it. On a site with its own identity pool the same email is a separate account
  from other sites'; `realm: 'studio'` signs staff in there instead of end users.
- **`legacyRest()` keeps `auth.me()`**, which returns the `{ data }` envelope.
  The two plugins merge into one `auth` namespace in either order.
- Passkeys (`webauthn`) need a browser WebAuthn ceremony and are not wrapped yet:
  call `/api/v1/auth/passkey/*` with `rawRequest`.

---

## Items

### The item envelope

An item is **not** a flat record. Field values live under `data`; workflow and
scheduling columns sit beside it:

```typescript
{ data: { title: 'Hello' }, status: 'draft', sort: 1, publishAt: null, unpublishAt: null }
```

### List

```typescript
const res = await client.items('articles').list({
  fields: ['id', 'title', 'status'],
  filter: { status: { _eq: 'published' } },
  sort: ['-published_at'],
  limit: 20,
  offset: 0,
  status: 'published',
})
```

Supported list params are `fields`, `filter`, `sort`, `limit`, `offset`, and
`status`. Note there is **no** `page` param — paginate with `limit`/`offset` —
and no `aggregate`/`groupBy` on this endpoint. Full-text search is the separate
`search` command.

### Detail

```typescript
const article = await client.items('articles').detail('art_abc123', ['id', 'title', 'content'])
```

### Create

```typescript
const created = await client.items('articles').create({
  data: { title: 'New Article', author: 'usr_abc123' },
  status: 'draft',
})
```

### Update (patch) and replace

```typescript
await client.items('articles').patch('art_abc123', {
  data: { title: 'Updated title' },
  status: 'published',
  publishAt: new Date().toISOString(),
})

// PUT — replaces `data` wholesale
await client.items('articles').replace('art_abc123', { data: { title: 'Only field left' } })
```

### Delete and bulk

```typescript
await client.items('articles').delete('art_abc123')

// op is 'create' | 'update' | 'delete'; see docs/en/features/data-import.md
await client.items('articles').bulk('create', [{ title: 'A' }, { title: 'B' }])
```

### Export

```typescript
// Streams CSV or JSON; see docs/en/features/data-export.md
const res = await client.items('articles').export({
  format: 'csv',
  fields: ['title', 'slug'],
  locales: ['en', 'vi'],
  relations: 'slug',
  filter: { status: { _eq: 'published' } },
})
const csv = await res.text()
```

### Import

```typescript
// Upload a CSV/JSON export as a background job; see docs/en/features/data-import.md
const { data: job } = await client.imports.create('articles', file, { mode: 'upsert' })
let current = job
while (!['succeeded', 'failed', 'cancelled', 'timed_out'].includes(current.status)) {
  await new Promise((r) => setTimeout(r, 2000))
  current = (await client.imports.get(job.id)).data
}
if (current.failedRows > 0) console.table((await client.imports.errors(job.id)).data.errors)
```

### JSON path index advice

```typescript
// Expression index for a typed filter such as filter[specs.weight][_gt]=10.
// Advice only: review the DDL and run it yourself (it uses CONCURRENTLY).
const { data: advice } = await client.schema.indexAdvice('products', 'specs.weight', 'numeric')
console.log(advice.ddl ?? advice.notes.join('\n')) // ddl is null for timestamp casts
```

### Revisions and pins

```typescript
const revisions = await client.items('articles').listRevisions('art_abc123')
await client.items('articles').revertRevision('art_abc123', revisions.data[0].id)

// Law Zero pins — fields a human edit locked against agent writes
await client.items('articles').listPins('art_abc123')
```

---

## Files

```typescript
await client.files.list()
await client.files.create({ /* file metadata */ })
await client.files.update('fil_abc123', { title: 'My Image' })
await client.files.delete('fil_abc123')
```

Binary upload goes through the `uploads` namespace, which is the presigned flow —
the CMS does not accept a file body on `/files`.

For a transform URL, use the `mediaUrl` command rather than building the query
string yourself.

---

## Agent Harness API

The governance lifecycle used by AI runs and generated app artifacts:

```typescript
import {
  generateAgentApp,
  listAgentRuns,
  publishAgentArtifact,
  rollbackAgentArtifact,
} from '@lumibase/sdk/rest'

const result = await generateAgentApp({
  collections: ['products', 'orders', 'customers'],
  targetApp: 'storefront',
  approvalPolicy: 'before_commit',
  budget: { maxToolCalls: 20 },
})(client)

// result.artifacts contains page_spec, component_spec, seed_data, api_spec
const runs = await listAgentRuns()(client)
const published = await publishAgentArtifact(result.artifacts[0].id)(client)
await rollbackAgentArtifact(published.id, 'revert generated storefront')(client)
```

Publishing is idempotent. Schema and migration artifacts require a passing evaluation unless the caller supplies an override reason.

Other agent commands: `createAgentGoal`, `listAgentGoals`, `retryAgentRun`,
`listAgentTools`, `listAgentApprovals`, `decideAgentApproval`,
`createAgentArtifact`, `listAgentArtifacts`, `evaluateAgentArtifact`,
`readAgentMemoryContext`, `writeAgentMemory`.

---

## Decisions

`decide` calls `POST /api/v1/ai/decisions`: typed `noul` / `choice` / `score` questions answered with probabilities by TypeSafe Jev or the configured equivalent. Provider keys stay on the CMS; the client only sends its usual bearer and `X-Lumi-Site` headers, so never put a TypeSafe or OpenRouter key in browser code. Call `decide` and the review commands from Studio or from a server with a secret API key: a publishable API key (`lbk_pub_…`) or a frontend session gets `403 FORBIDDEN`, even when its role grants `ai:decide`.

```typescript
import { decide, LumiError } from '@lumibase/sdk'

const controller = new AbortController()
try {
  const result = await client.request(
    decide(
      {
        state: { title: 'Summer sale', body: 'Buy now!!!' },
        questions: {
          spam: {
            type: 'noul',
            instructions: 'Is this post spam?',
            criteria: { true: 'spam', false: 'legitimate' },
          },
          topic: {
            type: 'choice',
            instructions: 'Pick the topic',
            criteria: { promo: 'Promotion', news: null },
          },
        },
      },
      { signal: controller.signal },
    ),
  )
  result.answers.spam // { type: 'noul', noul: 0.12 }
} catch (err) {
  if (err instanceof LumiError && err.body.errors[0]?.code === 'DECISION_NOT_CONFIGURED') {
    // the CMS has no DECISION_PROVIDER set
  }
}
```

`calibrated` is `false` when the CMS answers with `DECISION_PROVIDER=llm`. Error codes are typed as `DecisionErrorCode`; see the [API spec](../api/hono-api-spec.md) for limits and statuses.

### Draft review

Draft review runs a versioned review profile, stored on the CMS, against a saved item or an unsaved draft. These commands call the `/api/v1/ai/review-profiles` and `/api/v1/ai/reviews` endpoints:

- `listReviewProfiles({ collection? })` and `getReviewProfile(key, { version? })` read profiles. Profiles are created by admins.
- `reviewDraft(request)` reviews an item (`itemId`) or a draft (`snapshot`).
- `getReview(id)` and `listReviews({ collection, itemId })` read runs, including `stale` and `staleReason`.
- `submitReviewFeedback(runId, { entries })` records `accept`, `edit` or `reject` for each question.
- `reviewContentHash(values)` computes the `sha256:<hex>` content hash of a draft the way the CMS does. It uses WebCrypto and makes no request.

Every command accepts `{ signal }` as its last argument. A review only suggests: none of these calls writes to the item.

```typescript
import {
  decisionErrorCode,
  listReviewProfiles,
  LumiError,
  reviewContentHash,
  reviewDraft,
  submitReviewFeedback,
} from '@lumibase/sdk'

const [profile] = await client.request(listReviewProfiles({ collection: 'posts' }))
const draft = { title: 'Summer sale', body: 'Buy now!!!' }
try {
  const hash = await reviewContentHash(draft) // 'sha256:<64 hex>', same as the CMS computes
  const run = await client.request(
    reviewDraft(
      {
        profile: profile.key,
        profileVersion: profile.version,
        collection: 'posts',
        snapshot: draft,
        // changes with the draft and the profile version; at most 116 chars
        idempotencyKey: `${profile.key}@${profile.version}:${hash.slice(7, 47)}`,
      },
      { signal: controller.signal },
    ),
  )
  run.status     // 'success' | 'abstained' ("not enough information") | …
  run.calibrated // false when the probabilities are self-reported by an LLM
  run.usage      // { inputTokens: 120, outputTokens: null } — null means unknown, not zero

  // Later, when the editor accepts: hash the draft as it is at that moment.
  await client.request(
    submitReviewFeedback(run.id, {
      entries: [{ questionKey: 'category', verdict: 'accept' }],
      contentHash: await reviewContentHash(currentDraft),
    }),
  )
} catch (err) {
  const code = decisionErrorCode(err) // typed DecisionErrorCode, or null
  if (code === 'DECISION_QUOTA_EXCEEDED') {
    console.warn(`retry in ${(err as LumiError).retryAfter}s`)
  } else if (code === 'REVIEW_STALE') {
    // the draft changed since the review: review the current draft (new hash, new key),
    // or send acknowledgeStale: true
  }
}
```

The CMS cannot re-read an unsaved draft. For a snapshot run it detects a changed draft only by comparing the `contentHash` you send on feedback with the hash it reviewed. Compute that value with `reviewContentHash` over the same fields you sent as `snapshot`, at the moment of the verdict. Sending `run.contentHash` back always matches, so it turns the check off. Item runs need no hash: the CMS re-reads the item and reports `stale`.

Sending the same `idempotencyKey` again returns the stored run without calling the provider a second time. The CMS looks the run up by site, caller and key only, and does not compare the content. A key that stays the same after the draft changes therefore returns the review of the old draft. Build the key from the content hash and the profile version, as above, and never use a fixed id. For an item run, also change the key once `getReview` reports `stale`. Keys are 8–128 characters. Errors use the same codes as `decide`. These include 403 `DECISION_DISABLED`, 504 `DECISION_TIMEOUT`, and 429 with `retryAfter`, plus the `REVIEW_*` codes: 409 `REVIEW_STALE`, 422 `REVIEW_FIELD_NOT_ALLOWED`, and 404 `REVIEW_PROFILE_NOT_FOUND` / `REVIEW_RUN_NOT_FOUND`. `decisionErrorCode(err)` returns `null` for an aborted request, a network failure, or a code this SDK version does not know. In those cases, read `err.body`. A complete example that compiles against the public entry is in `packages/sdk/examples/draft-review.ts`.

---

## Forms

```ts
import { formFieldErrors, readForm, submitForm } from '@lumibase/sdk';

const form = await client.request(readForm('contact'));
const { id } = await client.request(submitForm(form.id, { name: 'Ada' }, { idempotencyKey: crypto.randomUUID() }));
```

`readForm` and `submitForm` are also available as `forms.get` and `forms.submit`. A refused answer rejects with a `LumiError`: on `422`, `formFieldErrors(error)` gives one message per question; on `429`, `error.retryAfter` is the wait in seconds. `mountForm(element, client, 'contact')` renders the whole form instead. Guide: [Forms](../features/forms.md).

## Change Feed

```typescript
import { readCdcEvents, ackCdcSubscription } from '@lumibase/sdk'

let cursor: string | undefined
for (;;) {
  const { data, meta } = await client.request(readCdcEvents({ collections: ['posts'], cursor }))
  for (const event of data) await handle(event) // dedupe on event.id
  cursor = (meta as { nextCursor?: string }).nextCursor ?? cursor
  if (!(meta as { hasMore?: boolean }).hasMore) break
}
await client.request(ackCdcSubscription(subId, cursor!))
```

See [Change Feed](../features/cdc-change-feed.md) for the delivery semantics.

---

## Realtime

Realtime is a `RealtimeClient`, created through the `realtime` namespace with a token for the WebSocket handshake:

```typescript
const rt = client.realtime.create(process.env.LUMIBASE_TOKEN!, {
  userId: 'usr_abc123',
  initialBackoffMs: 500,
  maxBackoffMs: 30_000,
})
```

`RealtimeClient` and `AudienceClient` are also exported directly from
`@lumibase/sdk` if you want to construct one without the plugin.

---

## TypeScript types

The client is generic over your schema, so generated types flow into every call:

```typescript
import { createLumiClient } from '@lumibase/sdk'
import type { Collections } from './lumibase-types'

const client = createLumiClient<Collections>({ url, siteId, token })
```

See the [TypeGen reference](./typegen.md) for how to generate `lumibase-types.ts`.

---

## Error handling

Every non-2xx response throws `LumiError`:

```typescript
import { LumiError } from '@lumibase/sdk'

try {
  await client.items('articles').create({ data: { title: '' } })
} catch (error) {
  if (error instanceof LumiError) {
    console.error(error.status)            // 400
    console.error(error.body.errors[0].code)    // 'VALIDATION_FAILED'
    console.error(error.body.errors[0].message) // 'title is required'
    console.error(error.body.errors[0].path)    // optional field path
  }
}
```

A non-JSON or bodyless failure is still normalized into the same envelope, with
code `HTTP_ERROR`.

`error.retryAfter` holds the `Retry-After` header in seconds, for example on a 429
site budget. It is `null` when the response did not send one.
