---
sourceLang: en
version: 6
lastUpdated: 2026-12-15T06:53:44.993Z
translatedFrom: en
sourceHash: 227d74c062d31bb4
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T06:53:44.993Z
codeVerifiedHash: 227d74c062d31bb4
codeVerifiedClaims: 72
---

# Xác thực người dùng cuối trong SDK

> **Package:** `@lumibase/sdk` · issue theo dõi [#1248](https://github.com/khuepm/LumiBase/issues/1248)
>
> `createAuthClient` đăng nhập người dùng của ứng dụng bằng mọi phương thức mà
> CMS phục vụ, giữ phiên, làm mới phiên, giữ các tab trình duyệt đồng bộ với
> nhau và xác minh token trên server của bạn. Không kèm UI.

| Import | Cung cấp gì | Chạy trên |
|--------|-------------|-----------|
| `@lumibase/sdk` (hoặc `@lumibase/sdk/auth`) | `createAuthClient`, các storage adapter, `AuthError`, `verifyAccessToken` | trình duyệt, Node ≥ 18, Workers, Edge, Deno, Bun |
| `@lumibase/sdk/server` | chỉ `verifyAccessToken`, `JwksCache` | mọi nơi có WebCrypto |
| `@lumibase/sdk/oidc` | `createOidcClient`: đăng nhập hosted qua bất kỳ OIDC provider nào (code flow + PKCE) — xem [Đăng nhập hosted](./oidc.md) | trình duyệt, React Native / Expo |
| `@lumibase/sdk/react` | `AuthProvider`, `useAuth`, `useSession`, `useUser`; `OidcProvider`, `useOidc`, `<SignIn/>`, `<SignUp/>`, `<UserButton/>`, `<OrganizationSwitcher/>` | React ≥ 18 (peer tùy chọn) |
| `@lumibase/sdk/next` | `createAuthMiddleware`, `createServerAuthClient`, `getUser`, `safeNextPath` | Next.js ≥ 14 App Router (peer tùy chọn) |

Phần lõi không có dependency nào; React và Next.js chỉ được nạp qua subpath
riêng của chúng. Mã nguồn: `packages/sdk/src/auth/client.ts`,
`packages/sdk/src/auth/verify.ts`, `packages/sdk/src/react.ts`,
`packages/sdk/src/next.ts`.

## Bắt đầu nhanh: web

```ts
import { createAuthClient, createLumiClient } from '@lumibase/sdk'

export const auth = createAuthClient({ url: 'https://cms.example.com', siteId: 'my-site' })

// REST calls run as the signed-in user; the token is refreshed when needed.
export const lumi = createLumiClient({ url: 'https://cms.example.com', siteId: 'my-site', token: '', fetcher: auth.fetch })

auth.onAuthStateChange((event, session) => {
  // INITIAL_SESSION, SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED, SIGNED_OUT — from any tab
})

const result = await auth.signIn.password({ email, password })
if (result.status === 'mfa_required') {
  // result.challenge.methods: 'totp' | 'webauthn' | 'email_otp'
  await auth.mfa.verifyTotp({ challengeToken: result.challenge.challengeToken, code })
}

await auth.signOut()
```

`auth.fetch` chỉ thêm bearer và `X-Lumi-Site` vào request tới origin của CMS,
không bao giờ gửi sang origin khác. Bản đã biên dịch của đoạn mã này là
`packages/sdk/examples/auth-web.ts`.

## Các phương thức đăng nhập

Mọi phương thức đều trả về `{ status: 'signed_in', session }` hoặc
`{ status: 'mfa_required', challenge }`; khi thành công, phiên được lưu lại và
sự kiện `SIGNED_IN` được phát.

| Phương thức | Lệnh SDK | Route CMS | Site cần có |
|-------------|----------|-----------|-------------|
| Mật khẩu | `auth.signIn.password({ email, password })` | `POST /api/v1/auth/login` | — |
| Mã qua email | `auth.signIn.emailOtp.request({ email })`, rồi `.verify({ email, code })` | `POST /api/v1/auth/otp/request`, `POST /api/v1/auth/otp/verify` | `auth.frontendMfa` với `passwordless: true` |
| Magic link | `auth.signIn.magicLink.request({ email, redirectUrl })`, rồi `.verify()` trên trang đích | `POST /api/v1/auth/magic-link/request`, `POST /api/v1/auth/magic-link/verify` | `passwordless: true`; `redirectUrl` nằm trên một trong các `auth.frontendMfa.origins` |
| Mạng xã hội | `auth.signIn.social.start({ provider, redirectUri })`, rồi `.callback()` tại `redirectUri` | `POST /api/v1/auth/social/:provider/start`, `POST /api/v1/auth/social/exchange` | provider đã bật, `redirectUri` có trong allow-list của nó |
| Passkey | `auth.signIn.passkey()` | `POST /api/v1/auth/passkey/options`, `POST /api/v1/auth/passkey/verify` | `auth.frontendMfa` với `passkeys: true` và các `origins` của nó |

- **Mạng xã hội**: giữa `start` và `callback`, SDK giữ một PKCE verifier và một
  `state` ngẫu nhiên trong session storage, kiểm tra `state` trả về (callback
  giả mạo hoặc phát lại sẽ lỗi `SOCIAL_STATE_MISMATCH`) rồi đổi mã dùng một lần
  bằng verifier. Trong trình duyệt, `start` chuyển hướng sang provider; truyền
  `redirect: false` để nhận `authorizationUrl` thay vào đó.
  `auth.signIn.social.providers()` liệt kê những provider site đã bật.
- **Passkey** dùng `navigator.credentials`. Ngoài trình duyệt chúng lỗi
  `WEBAUTHN_UNSUPPORTED`, trừ khi bạn truyền một `webauthn` adapter
  (`{ get(options), create(options) }` trên dạng JSON) — đó là cách một ứng dụng
  native gắn API passkey của nền tảng vào. Các nghi thức passkey được kiểm thử
  bằng unit test với authenticator giả lập; trong bản phát hành này chúng
  **chưa được kiểm chứng với authenticator thật**.
- **Realm.** Trên site có identity pool riêng, `realm: 'frontend' | 'studio'`
  (theo từng lệnh hoặc đặt trên `createAuthClient`) chọn nhóm tài khoản mà lần
  đăng nhập nhắm tới. Đăng nhập passkey không mật khẩu mặc định là `frontend`.

Phương thức đăng nhập mới được thêm dưới `auth.signIn.*`. Đăng nhập hosted
qua một OIDC provider là một client riêng, `createOidcClient` — xem
[Đăng nhập hosted (OIDC + PKCE)](./oidc.md).

## Yếu tố xác thực thứ hai

Khi `signIn.*` trả về `mfa_required`, hoàn tất bằng một trong các cách:

| Yếu tố | Lệnh SDK | Route CMS |
|--------|----------|-----------|
| Ứng dụng authenticator | `auth.mfa.verifyTotp({ challengeToken, code })` | `POST /api/v1/auth/verify-totp` |
| Mã khôi phục | `auth.mfa.verifyRecoveryCode({ challengeToken, recoveryCode })` | `POST /api/v1/auth/verify-totp` |
| Passkey | `auth.mfa.verifyPasskey({ challengeToken })` | `POST /api/v1/auth/passkey/options`, `POST /api/v1/auth/passkey/verify` |
| Mã qua email | `auth.mfa.sendEmailCode({ challengeToken })`, rồi `auth.mfa.verifyEmailCode({ challengeToken, code })` | `POST /api/v1/auth/email-otp/send`, `POST /api/v1/auth/verify-email-otp` |

Một challenge **chỉ dùng được một lần**: mọi lần thử đều tiêu nó, kể cả khi nhập
sai mã. Gặp `INVALID_CODE` thì gọi lại `signIn.*` để lấy challenge mới. Người
dùng cuối chỉ có yếu tố thứ hai trên site đặt `auth.frontendMfa` (`mode` khác
`off`); nếu không, CMS trả về `MFA_NOT_SUPPORTED`.

## Đăng ký và gỡ yếu tố xác thực

Tất cả các thao tác này cần có phiên và hỏi lại mật khẩu.

| Việc | Lệnh SDK | Route CMS |
|------|----------|-----------|
| Trạng thái TOTP | `auth.mfa.totp.status()` | `GET /api/v1/me/tfa` |
| Bắt đầu TOTP | `auth.mfa.totp.enroll({ password })` → `{ secret, otpauthUrl }` | `POST /api/v1/me/tfa/setup` |
| Xác nhận TOTP | `auth.mfa.totp.confirm({ secret, code })` → `{ recoveryCodes }` | `POST /api/v1/me/tfa/confirm` |
| Tắt TOTP | `auth.mfa.totp.disable({ password, code \| recoveryCode })` | `DELETE /api/v1/me/tfa` |
| Mã khôi phục mới | `auth.mfa.recoveryCodes.regenerate({ password, code })` | `POST /api/v1/me/tfa/recovery-codes` |
| Liệt kê passkey | `auth.mfa.passkeys.list()` | `GET /api/v1/me/passkeys` |
| Thêm passkey | `auth.mfa.passkeys.register({ password, name? })` | `POST /api/v1/me/passkeys/registration-options`, `POST /api/v1/me/passkeys` |
| Đổi tên / gỡ | `auth.mfa.passkeys.rename(id, name)`, `auth.mfa.passkeys.remove(id, { password })` | `PATCH /api/v1/me/passkeys/:id`, `DELETE /api/v1/me/passkeys/:id` |

Việc client làm với phiên sau đó đi theo CMS: xác nhận yếu tố đầu tiên sẽ đăng
xuất các phiên khác của tài khoản và nâng cấp phiên này (client nhận cặp token
mới, `USER_UPDATED`); tắt TOTP, hoặc gỡ passkey cuối cùng (`signedOut: true`),
kết thúc mọi phiên kể cả phiên này, nên client đăng xuất tại chỗ.

## Mật khẩu, email và tài khoản

| Việc | Lệnh SDK | Route CMS |
|------|----------|-----------|
| Đăng ký | `auth.signUp({ email, password, firstName?, lastName? })` | `POST /api/v1/auth/register` |
| Xác minh email | `auth.email.verify({ token })` | `POST /api/v1/auth/verify-email` |
| Gửi lại email xác minh | `auth.email.resendVerification({ email })` | `POST /api/v1/auth/resend-verification` |
| Quên / đặt lại | `auth.password.forgot({ email })`, `auth.password.reset({ token, password })` | `POST /api/v1/auth/forgot-password`, `POST /api/v1/auth/reset-password` |
| Đổi mật khẩu | `auth.password.change({ currentPassword, newPassword })` | `POST /api/v1/me/change-password` |
| Quy tắc mật khẩu | `auth.password.policy()` | `GET /api/v1/auth/password-policy` |
| Tôi là ai | `auth.getUser()` | `GET /api/v1/auth/me` |
| Đăng xuất | `auth.signOut({ scope: 'local' \| 'global' \| 'others' })` | `POST /api/v1/auth/logout`, `DELETE /api/v1/me/sessions` |

Đăng ký trả lời giống nhau dù địa chỉ đã có tài khoản hay chưa, và người dùng
chỉ đăng nhập được sau khi xác minh. Đổi mật khẩu đăng xuất mọi phiên, kể cả
phiên này. `signOut()` bỏ phiên tại chỗ trước, rồi thu hồi
refresh token mới nhất trong kho lưu trữ dùng chung (kể cả token do tab khác vừa
xoay), và bỏ cuộc sau 5 giây; bạn vẫn được đăng xuất ngay cả khi không liên lạc
được server.

## Phiên: lưu trữ, làm mới, các tab

**Lưu trữ.** `storage` nhận bất kỳ `{ getItem, setItem, removeItem }` nào (đồng
bộ hoặc bất đồng bộ). Mặc định: `browserStorage()` (`localStorage`) trong trình
duyệt, `memoryStorage()` ở nơi khác. Trên server, tạo một client cho mỗi request
(hoặc dùng `@lumibase/sdk/next`, lưu phiên trong cookie httpOnly). Trong SPA,
refresh token đọc được bởi mọi script đọc được `localStorage` — hãy tránh
script bên thứ ba, hoặc giữ phiên trên server.

**Làm mới.** Access token được làm mới 60 giây trước khi hết hạn
(`refreshMarginSeconds`) khi bạn cần đến nó (`getSession`, `getAccessToken`,
`auth.fetch`), theo bộ hẹn giờ trong trình duyệt (`autoRefresh`), và một lần
sau mã `401` mang nghĩa phiên đã hết hạn (không bao giờ sau mật khẩu hay mã
sai). Refresh token xoay vòng mỗi lần dùng, và CMS thu hồi toàn bộ phiên khi một
token đã xoay được trình lại. Vì vậy:

- mỗi client chỉ làm mới một lần tại một thời điểm — các lời gọi đồng thời dùng
  chung lần đó;
- giữa các tab cũng chỉ một lần — dùng Web Locks khi có; sau khi lấy được khóa,
  client đọc lại storage và nhận phiên mà tab khác đã xoay thay vì làm mới lần
  nữa;
- một lần làm mới bị từ chối sẽ kiểm tra storage thêm một lần trước khi đăng
  xuất, nên thua cuộc đua với tab khác không bao giờ làm mất phiên;
- lần làm mới còn đang chạy khi người dùng đăng xuất (hoặc đăng nhập bằng tài
  khoản khác) sẽ không đem phiên cũ quay lại: cặp token nó tạo ra bị thu hồi.

**Các tab.** Đăng nhập, làm mới và đăng xuất được truyền tới các tab khác qua
`BroadcastChannel`, hoặc qua sự kiện `storage` nơi không có nó. Mặc định chỉ
bật trong trình duyệt: Node, Bun và Deno dùng chung một `BroadcastChannel` cho
cả process, nên trên server các client theo từng request sẽ dùng chung phiên của
một người dùng — hãy để `crossTab` tắt ở đó. Truyền `crossTab: false` để tắt
trong trình duyệt.

**Lệch đồng hồ.** Thời điểm hết hạn được tính theo đồng hồ của server: client
học độ lệch từ `iat` của mỗi token mới, nên thiết bị lệch đồng hồ vài phút
cũng không làm mới liên tục và không gửi token đã hết hạn.

**Sự kiện.** `onAuthStateChange((event, session) => …)` phát `INITIAL_SESSION`
khi đã nạp xong phiên đã lưu, sau đó là `SIGNED_IN`, `TOKEN_REFRESHED`,
`USER_UPDATED` và `SIGNED_OUT`. `getState()` và `subscribe()` cho cùng trạng
thái đó một cách đồng bộ (các React hook dùng chúng).

**Lỗi.** Mọi lỗi đều là `AuthError` (một `LumiError`): `code` là mã của server
(`INVALID_CREDENTIALS`, `INVALID_CODE`, `RATE_LIMITED`, …) hoặc mã riêng của
client (`NETWORK_ERROR`, `NO_SESSION`, `WEBAUTHN_UNSUPPORTED`,
`WEBAUTHN_CANCELLED`, `SOCIAL_STATE_MISMATCH`, `MAGIC_LINK_MISSING`,
`INVALID_RESPONSE`); `status` là `0` khi không nhận được phản hồi.

## Bắt đầu nhanh: Next.js

Phiên nằm trong một cookie httpOnly trên domain của ứng dụng; JavaScript phía
client không bao giờ thấy refresh token. Khoảng 30 dòng mã tích hợp cho đăng
nhập bằng mật khẩu (ví dụ đầy đủ, được biên dịch trong CI, nằm ở
`packages/sdk/examples/nextjs-password/`):

```ts
// middleware.ts (or proxy.ts)
import { createAuthMiddleware } from '@lumibase/sdk/next'
export default createAuthMiddleware({
  url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID!,
  isProtected: (req) => req.nextUrl.pathname.startsWith('/account'), // others pass through
})
export const config = { matcher: ['/((?!_next/|favicon.ico).*)'] }
```

```ts
// app/sign-in/actions.ts
'use server'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { createServerAuthClient, safeNextPath } from '@lumibase/sdk/next'

export async function signIn(form: FormData) {
  const jar = await cookies()
  const auth = createServerAuthClient({ url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID!, cookies: jar })
  const result = await auth.signIn
    .password({ email: String(form.get('email')), password: String(form.get('password')) })
    .catch(() => null)
  if (!result) redirect('/sign-in?error=credentials')
  if (result.status === 'mfa_required') {
    jar.set('lumibase-mfa', result.challenge.challengeToken, { httpOnly: true, secure: true, sameSite: 'lax', path: '/sign-in', maxAge: result.challenge.expiresIn })
    redirect('/sign-in/mfa')
  }
  redirect(safeNextPath(form.get('next'), '/account'))
}
```

```tsx
// app/account/page.tsx
import { getUser } from '@lumibase/sdk/next'
export default async function Account() {
  const user = await getUser({ url: process.env.LUMIBASE_URL!, siteId: process.env.LUMIBASE_SITE_ID! })
  return <p>Signed in as {user?.email}</p>
}
```

- Middleware làm mới phiên sắp hết hạn và ghi cookie mới lên cả response lẫn
  request hiện tại, để server component trong cùng request thấy được nó. Các
  request song song mang cùng refresh token dùng chung một lần làm mới — trong
  phạm vi một instance server. Hãy giới hạn `matcher` vào request trang.
- `next` đến từ query string, nên chỉ redirect qua
  `safeNextPath(next, fallback)`: hàm này giữ lại đường dẫn trong app của bạn
  và từ chối URL tuyệt đối hoặc protocol-relative (nếu không sẽ thành open
  redirect). MFA challenge được giữ trong một cookie httpOnly ngắn hạn, không
  nằm trong URL.
- `getUser` không bao giờ làm mới (server component không ghi được cookie).
  Không có `verify` thì nó hỏi CMS (`GET /api/v1/auth/me`); có
  `verify: { issuer, audience, jwksUrl }` thì nó kiểm tra token tại chỗ.
- Đăng nhập Google hoạt động theo cùng cách từ một route handler
  (`auth.signIn.social.start({ provider: 'google', redirectUri, redirect: false })`,
  rồi `redirect(authorizationUrl)`; `callback(request.url)` ở route quay về).
  Nó chỉ được kiểm thử bằng unit test với CMS giả lập và **chưa được kiểm chứng
  với Google** (cần thông tin OAuth thật). Passkey chạy trong trình duyệt, không
  chạy trong server action.

## React

```tsx
import { AuthProvider, useAuth } from '@lumibase/sdk/react'

<AuthProvider client={auth}><App /></AuthProvider>

function Header() {
  const { status, user, auth } = useAuth() // 'loading' | 'signed_in' | 'signed_out'
  if (status !== 'signed_in') return <a href="/sign-in">Sign in</a>
  return <button onClick={() => auth.signOut()}>{user?.email}</button>
}
```

`useSession()` và `useUser()` là các lối tắt. Các hook không chứa logic xác
thực nào; chúng đọc client qua `useSyncExternalStore`, nên mọi component và mọi
tab đều thấy cùng một phiên. Trên server chúng render trạng thái `loading`.

Các component dựng sẵn, không kèm style (`<SignIn/>`, `<SignUp/>`,
`<UserButton/>`, `<OrganizationSwitcher/>`) chạy với client này ở
`mode="embedded"` và mặc định với OIDC client: xem
[Đăng nhập hosted](./oidc.md#các-component).

## Xác minh token trên server của bạn

```ts
import { verifyAccessToken, TokenVerificationError } from '@lumibase/sdk/server'

const claims = await verifyAccessToken(token, {
  issuer: 'https://cms.example.com',            // the CMS's LUMIBASE_PUBLIC_URL origin
  audience: 'frontend',                          // end users; 'studio' for staff
  jwksUrl: 'https://cms.example.com/.well-known/jwks.json',
})
// claims.userId, claims.siteId, claims.roles, claims.sid, claims.amr …
```

- Chỉ dùng WebCrypto — không dùng module có sẵn của Node — nên chạy được trên
  Node, Workers và Edge.
- Thuật toán được cố định (mặc định `ES256`, thứ CMS dùng để ký). `none` và mọi
  `HS*` đều bị từ chối, kể cả khi bạn liệt kê chúng, nên public key không bao
  giờ bị dùng làm secret HMAC.
- Key được cache theo từng JWKS URL, theo `kid` (có giới hạn: 8 URL, mỗi URL 16
  key). Một `kid` lạ khiến bộ key được tải lại một lần, tối đa 30 giây một lần,
  nên token mang `kid` ngẫu nhiên không thể làm ngập CMS.
- `iss`, `aud`, `exp` (bắt buộc), `nbf` và `iat` được kiểm tra với độ lệch đồng
  hồ mặc định 30 giây, tối đa 5 phút. Khi thất bại sẽ ném
  `TokenVerificationError` kèm `code` (`TOKEN_EXPIRED`,
  `TOKEN_AUDIENCE_INVALID`, `TOKEN_KID_UNKNOWN`, …).
- Token không có `kid` bị từ chối (`TOKEN_MALFORMED`): CMS luôn ghi tên key
  đã ký.
- Kiểm tra tại chỗ chứng minh ai đã ký token và token chưa hết hạn; nó không
  thấy được việc đăng xuất, đổi mật khẩu hay phiên bị thu hồi cho tới `exp`
  của token. Access token của người dùng cuối sống theo `FRONTEND_SESSION_TTL`,
  **mặc định 30 ngày** — hãy rút ngắn nó trên CMS (cơ chế làm mới của client
  vẫn giữ người dùng đăng nhập), hoặc hỏi CMS (`GET /api/v1/auth/me`), nơi kiểm
  tra phiên ở mỗi lần gọi, ở những chỗ người đã đăng xuất phải mất quyền ngay.

CMS chỉ công bố key khi bật ký phiên ES256: `TOKEN_SIGNING_KEY_<id>` (một JWK
EC P-256) và `TOKEN_SIGNING_ACTIVE_KEY_ID`, với `LUMIBASE_PUBLIC_URL` làm
issuer. Trước đó phiên dùng HS256, `/.well-known/jwks.json` trả 404
(`JWKS_UNAVAILABLE`), và cách kiểm tra token là hỏi CMS
(`GET /api/v1/auth/me`).

## Ứng dụng di động (OIDC + PKCE)

Với một OIDC provider, dùng `createOidcClient` và phiên xác thực của hệ thống:
xem [Bắt đầu nhanh: React Native / Expo](./oidc.md#bắt-đầu-nhanh-react-native--expo).
Với các route đăng nhập của chính CMS, ứng dụng native dùng cùng API này:

- Dùng `createAuthClient` với một storage adapter trên kho bảo mật của nền tảng
  (Keychain / Keystore, ví dụ Expo SecureStore) — không bao giờ dùng
  `AsyncStorage` thường cho refresh token — và `crossTab: false`.
- Đăng nhập mạng xã hội theo RFC 8252: mở `authorizationUrl` trong trình duyệt
  hệ thống (`ASWebAuthenticationSession` trên iOS, Custom Tabs trên Android),
  không bao giờ dùng WebView nhúng; dùng một link HTTPS đã xác nhận (universal
  link / app link) làm `redirectUri` và thêm nó vào allow-list của provider;
  truyền URL mà ứng dụng được mở cùng vào `auth.signIn.social.callback(url)`.
  PKCE và `state` do SDK xử lý.
- Passkey: truyền một `webauthn` adapter gọi API passkey của nền tảng và trả
  về dạng JSON.
- Mỗi phiên chỉ một client: `createAuthClient` và `createOidcClient` giữ hai
  phiên riêng dưới hai storage key riêng.

## CMS chưa phục vụ

SDK chỉ gọi những route đang tồn tại. Hiện chưa có:

- đăng nhập hosted cho người dùng cuối (cặp endpoint OIDC authorization /
  token) — đã lên kế hoạch, không nằm trong bản phát hành này. Trong lúc chờ,
  `createOidcClient` đăng nhập người dùng qua một OIDC provider bên ngoài
  ([Đăng nhập hosted](./oidc.md));
- đăng ký mã email như một yếu tố riêng của từng người dùng: mã email là chính
  sách của site (`auth.frontendMfa.emailOtp`), không phải thứ người dùng tự bật;
- đổi địa chỉ email của tài khoản.

## Plugin `auth()` cũ hơn

`createLumiClient(…).with(auth())` (xem
[JavaScript SDK](./javascript.md#đăng-nhập-người-dùng-cuối-qua-auth)) vẫn còn và không
thay đổi: nó thêm các lời gọi thô và để việc lưu trữ, làm mới cho bạn. Mỗi
phiên chỉ dùng một trong hai — hai bộ làm mới cùng giữ một refresh token xoay
vòng sẽ chạy đua nhau, và CMS thu hồi phiên ở lần thử của bên thua.
