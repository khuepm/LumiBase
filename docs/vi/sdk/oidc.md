---
sourceLang: en
version: 3
lastUpdated: 2026-12-15T06:46:44.075Z
translatedFrom: en
sourceHash: bc308cb91c73f70d
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T06:46:44.075Z
codeVerifiedHash: bc308cb91c73f70d
codeVerifiedClaims: 14
---

# Đăng nhập hosted (OIDC + PKCE) và các component dựng sẵn

> **Package:** `@lumibase/sdk` · issue theo dõi [#1248](https://github.com/khuepm/LumiBase/issues/1248)
>
> `createOidcClient` đăng nhập người dùng của ứng dụng qua trang đăng nhập
> hosted của bất kỳ OpenID Connect provider nào, bằng authorization code flow
> và PKCE. `<SignIn/>`, `<SignUp/>`, `<UserButton/>` và `<OrganizationSwitcher/>`
> đưa luồng đó (hoặc form nhúng) lên màn hình.

| Import | Cung cấp gì | Chạy trên |
|--------|-------------|-----------|
| `@lumibase/sdk/oidc` | `createOidcClient`, `OidcError`, các storage adapter, `JwksCache` | trình duyệt, React Native / Expo, Node ≥ 18 (test, script) |
| `@lumibase/sdk/react` | `OidcProvider`, `useOidc`, `OidcCallback`, `SignIn`, `SignUp`, `UserButton`, `OrganizationSwitcher`, `authThemeCss`, `readOrganizations` | React ≥ 18 (peer tùy chọn) |

CMS chưa phục vụ một OIDC provider cho người dùng cuối (xem
[Xác thực người dùng cuối](./auth.md#cms-chưa-phục-vụ)), nên issuer là
identity provider của bạn. Các form nhúng thì nói chuyện với CMS qua
`createAuthClient`. Mã nguồn: `packages/sdk/src/auth/oidc.ts`,
`packages/sdk/src/react/components.ts`, `packages/sdk/src/react/oidc.ts`;
ví dụ được biên dịch: `packages/sdk/examples/oidc-spa.ts`,
`packages/sdk/examples/oidc-react.tsx`,
`packages/sdk/examples/oidc-react-native.ts`.

## Client kiểm tra những gì

- **Discovery.** Metadata lấy từ `<issuer>/.well-known/openid-configuration`
  (hoặc tùy chọn `metadata`). `issuer` trong đó phải trùng khớp chính xác với
  của bạn, và mọi endpoint phải là `https` (chỉ cho phép `http` tới
  `localhost`, `127.0.0.1` hoặc `[::1]`, khi phát triển local;
  `allowInsecureHttp` bỏ giới hạn này).
- **Chỉ code flow + PKCE S256.** Không có implicit hay hybrid flow: callback
  mang token trong URL fragment bị từ chối. Provider liệt kê
  `code_challenge_methods_supported` mà không có `S256` bị từ chối.
- **`state` và `nonce`.** Ngẫu nhiên cho mỗi lần thử, lưu đến lúc callback,
  dùng một lần và có hiệu lực 10 phút. Callback có `state` không được phát
  hành tại đây (hoặc đã dùng rồi) thất bại với `OIDC_STATE_MISMATCH`.
- **`iss` trong response (RFC 9207).** Phải bằng issuer khi có mặt, và bắt
  buộc phải có khi provider công bố
  `authorization_response_iss_parameter_supported`.
- **ID token.** Được xác minh bằng JWKS của provider thông qua
  `verifyAccessToken`, với cùng bộ đệm khóa có giới hạn và giới hạn tần suất:
  chỉ thuật toán bất đối xứng (`none` và `HS*` không bao giờ được chấp nhận;
  mặc định: những gì provider liệt kê trong
  `id_token_signing_alg_values_supported`, nếu không thì `RS256`; ghim bằng
  `idTokenAlgorithms`), `iss`, `aud` chứa client id của bạn, `azp` khi có
  nhiều audience, `exp`/`iat`/`nbf` với độ lệch đồng hồ 120 s (tối đa 300 s),
  `nonce`, và `at_hash` khi có mặt. Token phải mang `kid`.

## Đăng ký ứng dụng tại provider

- Một **public client** (ứng dụng single-page hoặc native): không có client
  secret.
- Grant type authorization code, bắt buộc PKCE.
- Redirect URI: ví dụ `https://app.example.com/callback`, hoặc
  `myapp://callback` cho ứng dụng native. Thêm post-logout redirect URI nếu
  bạn dùng `signOut()` với RP-initiated logout.
- Để có refresh token, cho phép `offline_access` (client tự xin scope này khi
  provider liệt kê nó trong `scopes_supported`), và bật xoay vòng refresh
  token nếu provider có hỗ trợ. Refresh token là một credential sống lâu nằm
  trong trình duyệt: với một số provider, token `offline_access` còn sống lâu
  hơn phiên đăng nhập của provider và cả lần logout ở đó, chỉ thu hồi (việc
  `signOut()` làm) mới chấm dứt nó. Truyền `scope` không có `offline_access`
  nếu bạn không muốn có refresh token.

## Bắt đầu nhanh: web SPA

```ts
import { createOidcClient } from '@lumibase/sdk/oidc'

export const oidc = createOidcClient({
  issuer: 'https://login.example.com',
  clientId: 'my-spa',
  redirectUri: `${location.origin}/callback`,
  postLogoutRedirectUri: `${location.origin}/`,
  // Only these origins get the access token from oidc.fetch.
  resourceOrigins: ['https://api.example.com'],
})

// Sign-in button: to the hosted login page.
await oidc.signIn({ returnTo: location.pathname })

// On /callback: checks state, iss, PKCE and the ID token, then stores the session.
if (oidc.isRedirectCallback()) {
  const { returnTo } = await oidc.handleRedirectCallback()
  history.replaceState(null, '', returnTo ?? '/')
}

oidc.onAuthStateChange((event, session) => console.log(event, session?.claims.email))
const items = await oidc.fetch('https://api.example.com/items').then((r) => r.json())
await oidc.signOut() // drop, revoke, then the provider's logout page
```

`signUp()` là `signIn()` kèm `prompt=create`, chỉ gửi khi provider liệt kê
`create` trong `prompt_values_supported` (hoặc hoàn toàn không liệt kê
prompt). Mặc định phiên được giữ trong `localStorage`; truyền `storage` để đổi.
Mọi script chạy trên origin của bạn đều đọc được nó, kể cả refresh token, nên
một lỗi XSS là trao luôn phiên đăng nhập: giữ Content Security Policy chặt và
không dùng script bên thứ ba không tin cậy, hoặc truyền một storage trong bộ
nhớ (khi đó người dùng đăng nhập lại mỗi lần tải trang).

## Bắt đầu nhanh: React

```tsx
import { createOidcClient } from '@lumibase/sdk/oidc'
import {
  authThemeCss, OidcCallback, OidcProvider, OrganizationSwitcher, SignIn, SignUp, UserButton, useOidc,
} from '@lumibase/sdk/react'

const oidc = createOidcClient({ issuer, clientId, redirectUri: `${location.origin}/callback` })

function Header() {
  const { status } = useOidc()
  return status === 'signed_in'
    ? <><OrganizationSwitcher /><UserButton /></>
    : <><SignIn returnTo="/dashboard" /><SignUp /></>
}

export function App() {
  return (
    <OidcProvider client={oidc}>
      <style>{authThemeCss}</style>
      {location.pathname === '/callback' ? <OidcCallback /> : <Header />}
    </OidcProvider>
  )
}
```

`<OidcCallback/>` đổi code đúng một lần, kể cả dưới React StrictMode, rồi gọi
`onSignedIn(session, returnTo)` hoặc, mặc định,
`location.replace(returnTo)` khi `returnTo` là một path (hoặc URL) trên origin
này, nếu không thì `/`. `onSignedIn` nhận `returnTo` đúng như app đã truyền vào
`signIn()`; nếu giá trị đó có thể đến từ query string, hãy kiểm tra trước khi
điều hướng. Khi thất bại nó hiện lỗi và một nút "Try again".

## Bắt đầu nhanh: Next.js (App Router)

Phiên nằm trong trình duyệt, nên OIDC client thuộc về một client component.
Server component không thấy phiên; hãy gọi API của bạn bằng `oidc.fetch` và
xác minh token ở đó.

```tsx
// app/providers.tsx
'use client'
import { useState, type ReactNode } from 'react'
import { createOidcClient } from '@lumibase/sdk/oidc'
import { OidcProvider } from '@lumibase/sdk/react'

export function Providers({ children }: { children: ReactNode }) {
  // Created once per browser tab. On the server it holds no session and does no I/O.
  const [oidc] = useState(() =>
    createOidcClient({
      issuer: process.env.NEXT_PUBLIC_OIDC_ISSUER!,
      clientId: process.env.NEXT_PUBLIC_OIDC_CLIENT_ID!,
      redirectUri: `${process.env.NEXT_PUBLIC_APP_URL}/callback`,
      postLogoutRedirectUri: `${process.env.NEXT_PUBLIC_APP_URL}/`,
    }),
  )
  return <OidcProvider client={oidc}>{children}</OidcProvider>
}

// app/callback/page.tsx
'use client'
import { useRouter } from 'next/navigation'
import { OidcCallback } from '@lumibase/sdk/react'

export default function Callback() {
  const router = useRouter()
  // returnTo is what the app passed to signIn(): keep it to a path on this app.
  const safe = (to: string | null) => (to && to.startsWith('/') && !/^\/[\/\\]/.test(to) ? to : '/')
  return <OidcCallback onSignedIn={(_session, returnTo) => router.replace(safe(returnTo))} />
}
```

Bọc phần body của `app/layout.tsx` trong `<Providers>` và dùng `<SignIn/>`,
`<UserButton/>` trong bất kỳ client component nào. Trên server `useOidc()`
báo `loading`; phiên xuất hiện sau khi hydrate.

Trong một route handler, hãy kiểm tra access token mà API của bạn nhận được.
Nếu provider phát hành access token dạng JWT, `verifyAccessToken` từ
`@lumibase/sdk/server` dùng được với issuer của provider, audience của API
và URL JWKS của provider; token dạng opaque cần endpoint introspection của
provider. Với phiên bằng cookie httpOnly đăng nhập vào chính CMS, hãy dùng các
helper Next.js trong [Xác thực người dùng cuối](./auth.md#bắt-đầu-nhanh-nextjs).
Luồng OIDC phía server (confidential client) không có trong bản này.

## Bắt đầu nhanh: React Native / Expo

```ts
import * as WebBrowser from 'expo-web-browser'
import * as SecureStore from 'expo-secure-store'
import { install } from 'react-native-quick-crypto'
import { createOidcClient, type OidcOpenUrl } from '@lumibase/sdk/oidc'

install() // crypto.getRandomValues and crypto.subtle on globalThis

const openUrl: OidcOpenUrl = async (url, { kind, returnUrl }) => {
  const result = await WebBrowser.openAuthSessionAsync(url, returnUrl)
  if (kind === 'sign_out') return undefined
  // Hand the redirect URL back: the client finishes the sign-in itself.
  return result.type === 'success' && result.url ? result.url : null // null = cancelled
}

export const oidc = createOidcClient({
  issuer: 'https://login.example.com',
  clientId: 'my-app',
  redirectUri: 'myapp://callback',
  postLogoutRedirectUri: 'myapp://signed-out',
  storage: {
    getItem: (k) => SecureStore.getItemAsync(k),
    setItem: (k, v) => SecureStore.setItemAsync(k, v),
    removeItem: (k) => SecureStore.deleteItemAsync(k),
  },
  openUrl,
})

const result = await oidc.signIn() // 'signed_in' | 'cancelled'
```

- **Trình duyệt hệ thống, không phải WebView** (RFC 8252):
  `openAuthSessionAsync` dùng `ASWebAuthenticationSession` trên iOS và Custom
  Tabs trên Android.
- **Redirect:** đăng ký scheme (`myapp`) trong `app.json` và redirect URI
  chính xác tại provider. Một link HTTPS đã xác nhận (universal link / app
  link) an toàn hơn custom scheme nếu provider của bạn hỗ trợ.
- **Lưu trữ bảo mật:** giữ phiên trong Keychain / Keystore
  (`expo-secure-store`), không bao giờ dùng `AsyncStorage` thường. Phiên được
  lưu chứa ID token và thường khoảng 2–4 KB; hãy kiểm tra giới hạn kích thước
  giá trị của kho lưu trữ. Key mặc định `lumibase.oidc.<clientId>` chỉ dùng
  chữ cái, chữ số, `.`, `_` và `-`, đúng như SecureStore yêu cầu — giữ
  `clientId` trong tập ký tự đó hoặc truyền `storageKey`.
- **Crypto:** client cần `crypto.getRandomValues` và `crypto.subtle` (để xác
  minh ID token). `react-native-quick-crypto` cung cấp cả hai và cần một
  development build (không phải Expo Go). Tùy chọn `crypto` có thể cung cấp
  byte ngẫu nhiên và hàm băm riêng; việc xác minh ID token vẫn dùng
  `crypto.subtle`.
- **Làm mới:** một timer làm mới trước khi hết hạn khi ứng dụng đang chạy (bật
  mặc định trong trình duyệt và React Native); `getSession()` làm mới khi cần
  sau khi ứng dụng quay lại. Ứng dụng native không có đồng bộ giữa các tab.

## Các component

Cả bốn component đọc client từ `<OidcProvider>` / `<AuthProvider>` hoặc từ
prop `oidc` / `auth`.

| Component | Mặc định (có OIDC client) | `mode="embedded"` (auth client) |
|-----------|---------------------------|---------------------------------|
| `<SignIn/>` | Nút "Sign in" → đăng nhập hosted (`autoRedirect` để đi ngay; `returnTo`, `signInOptions`) | Form email + mật khẩu, sau đó bước TOTP hoặc mã email khi tài khoản cần |
| `<SignUp/>` | Nút "Create account" → trang đăng ký hosted (`prompt=create`) | Form tên, email, mật khẩu; thông báo "kiểm tra email" |
| `<UserButton/>` | Avatar (ảnh hoặc chữ viết tắt) và tên; menu gồm `menuItems` của bạn và "Sign out". Không hiện gì khi chưa đăng nhập | Như vậy, từ phiên CMS |
| `<OrganizationSwitcher/>` | Tổ chức đang chọn; một select khi token liệt kê nhiều tổ chức. Chuyển tổ chức sẽ đăng nhập lại với `organization=<id>` (`organizationParam`), hoặc gọi `onSwitch` | Như vậy, từ claim của access token CMS, với `onSwitch` |

- **Tổ chức** được đọc từ claim của token theo các quy ước phổ biến: một danh
  sách trong `organizations` hoặc `orgs` (id, object `{ id, name }`, hoặc map
  id → tên) và tổ chức đang chọn trong `org_id` / `organization_id` / `org`
  (kèm `org_name` / `organization_name`). Map các dạng khác bằng
  `getOrganizations`. Không có claim tổ chức → không hiện gì (hoặc
  `fallback`); một tổ chức, hoặc không có cách chuyển → văn bản thường. Không
  bao giờ render một danh sách rỗng.
- **Khả năng tiếp cận.** Mọi trường đều có `<label>`, lỗi được thông báo
  (`role="alert"`) và liên kết với trường (`aria-describedby`), focus chuyển
  đến trường đầu tiên của mỗi bước, và `<UserButton/>` theo mẫu WAI-ARIA menu
  button: Enter / Space / ArrowDown mở và focus mục đầu, ArrowUp mở và focus
  mục cuối, phím mũi tên và Home / End di chuyển, Escape đóng và trả focus,
  Tab đóng. Test DOM chạy axe-core trên mọi trạng thái.
- **MFA trong form nhúng.** Một challenge yếu tố thứ hai chỉ dùng một lần:
  sau một mã sai, form quay về bước đầu và nói rõ điều đó.
- **Nhãn.** Truyền `labels` (bất kỳ tập con nào của `AuthLabels`) để dịch hoặc
  đổi cách diễn đạt.
- **Style.** Mặc định không có style: HTML ngữ nghĩa, class name `lb-auth-*`,
  thuộc tính `data-lb-auth`, không có inline style. `authThemeCss` là một theme
  tùy chọn điều khiển bằng biến CSS (`--lb-auth-primary`, `--lb-auth-text`,
  `--lb-auth-bg`, `--lb-auth-border`, `--lb-auth-radius`, `--lb-auth-gap`, …)
  kèm biến thể dark mode. Không có dependency UI nào ngoài React.

## Phiên, làm mới và đăng xuất

- **Làm mới** hoạt động như `createAuthClient`: mỗi lúc chỉ một lần làm mới;
  giữa các tab là một Web Lock, rồi đọc lại storage để nhận bản xoay vòng mà
  tab khác đã tạo; một lần làm mới bị từ chối (`invalid_grant`) kiểm tra lại
  storage trước khi đăng xuất; lần làm mới về đến sau khi đăng xuất sẽ bị thu
  hồi refresh token mới; timer làm mới thất bại sẽ lùi dần từ 2 s đến 60 s.
  Đồng bộ giữa các tab (BroadcastChannel, dự phòng bằng sự kiện `storage`) chỉ
  bật trong trình duyệt.
- **Hết hạn** được tính từ `expires_in` theo đồng hồ của thiết bị này. Không
  có refresh token thì phiên kết thúc cùng access token.
- ID token được làm mới sẽ được xác minh lại và phải cùng `sub`.
- **`signOut()`** lấy refresh lock, đọc lại storage (tab khác có thể đã xoay
  vòng refresh token), bỏ phiên local, thu hồi refresh token mới nhất
  (RFC 7009, khi provider có `revocation_endpoint`; chờ tối đa 5 s), rồi, khi
  provider công bố
  `end_session_endpoint`, mở RP-initiated logout với `id_token_hint`,
  `client_id`, `post_logout_redirect_uri` và `state`. Nó trả về URL đó (hoặc
  `null`). `revoke: false` và `endProviderSession: false` bỏ qua từng bước.
- **`getUser()`** gọi endpoint UserInfo của provider và từ chối câu trả lời có
  `sub` khác với ID token (`OIDC_USERINFO_MISMATCH`).
- **`getClaims()`** trả về các claim đã xác minh của ID token.

## Lỗi

Mọi lỗi là một `OidcError` (một `AuthError`, nên cũng là `LumiError`) với
`code` ổn định. `error` / `error_description` của provider nằm trong
`providerError` / `providerErrorDescription`; khi ID token bị từ chối, mã của
bộ xác minh nằm trong `reason` (`TOKEN_AUDIENCE_INVALID`, `TOKEN_EXPIRED`,
`TOKEN_ALG_NOT_ALLOWED`, `TOKEN_AT_HASH_INVALID`, …).

| `code` | Khi nào |
|--------|---------|
| `OIDC_DISCOVERY_FAILED` / `OIDC_DISCOVERY_INVALID` | Không truy cập được discovery, hoặc metadata không dùng được (endpoint không an toàn, không có code flow, không có thuật toán ID token bất đối xứng) |
| `OIDC_ISSUER_MISMATCH` | Tài liệu discovery ghi một issuer khác |
| `OIDC_PKCE_UNSUPPORTED` | Provider không hỗ trợ PKCE với S256 |
| `OIDC_STATE_MISMATCH` | Callback không bắt đầu tại đây, đã dùng, hoặc cũ hơn 10 phút |
| `OIDC_ISS_MISMATCH` / `OIDC_ISS_MISSING` | Kiểm tra RFC 9207 thất bại |
| `OIDC_AUTHORIZATION_ERROR` | Provider trả về `error` (ví dụ `access_denied`) |
| `OIDC_TOKEN_ERROR` | Token endpoint từ chối code hoặc lần làm mới |
| `OIDC_ID_TOKEN_INVALID` / `OIDC_NONCE_MISMATCH` | ID token không qua được xác minh |
| `OIDC_CALLBACK_INVALID` | Không có code, hoặc token nằm trong fragment |
| `OIDC_CRYPTO_UNAVAILABLE` | Không có `crypto.getRandomValues` / `crypto.subtle` (truyền `crypto`, hoặc polyfill) |

## Giới hạn và những gì chưa được kiểm chứng

- Đã test với một OIDC provider trong bộ nhớ dùng khóa ES256 và RS256 thật
  (`packages/sdk/src/auth/__tests__/fake-idp.ts`), và từ một tarball đã pack
  cài đặt bên ngoài workspace. **Chưa chạy với một provider hosted thật** hay
  **trên thiết bị React Native** trong bản phát hành này.
- ID token không có header `kid` bị từ chối.
- Không bao gồm: implicit và hybrid flow, client phía server (confidential),
  front-channel / back-channel logout, DPoP, PAR.
- Các khai báo kiểu được phát hành dùng `Uint8Array<ArrayBuffer>`, cần
  TypeScript ≥ 5.7 (hoặc `skipLibCheck`).
