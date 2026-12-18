---
sourceLang: en
version: 9
lastUpdated: 2026-12-18T20:52:31.834Z
translatedFrom: en
sourceHash: b903954b62126cdb
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-18T20:52:31.834Z
codeVerifiedHash: b903954b62126cdb
codeVerifiedClaims: 62
---

# Đăng nhập mạng xã hội cho thành viên (Google, Apple, GitHub và mọi provider OIDC / OAuth 2.0)

> **Đối tượng:** người vận hành muốn thành viên công khai của site (realm
> `frontend` / subscriber) đăng nhập bằng Google, Apple, GitHub hoặc bất kỳ
> provider OpenID Connect / OAuth 2.0 nào khác (Microsoft, Facebook, LINE,
> Zalo, IdP của doanh nghiệp…), và lập trình viên frontend tích hợp luồng này
> vào website hoặc ứng dụng.
>
> **Tóm tắt:** cấu hình provider theo từng site trong **Settings → Social
> login**, đăng ký callback URL hiển thị ở đó với provider, khai báo các
> redirect URI của frontend, rồi chạy luồng PKCE: `start` → provider →
> callback của CMS → redirect URI của bạn kèm `code` dùng một lần →
> `exchange` để lấy phiên (hoặc, khi tài khoản có yếu tố thứ hai, cùng thử
> thách `mfa_required` như đăng nhập mật khẩu). Đăng nhập mạng xã hội luôn cấp phiên
> **subscriber** (`aud: frontend`), không bao giờ cấp quyền vào Studio.
> Provider không có sẵn được thêm **chỉ bằng cấu hình** (§3, "Provider tổng
> quát") — không cần code, không cần deploy.

Module: `apps/cms/src/modules/social-auth/routes.ts` · bảng
`lumibase_user_identities` và `lumibase_social_auth_providers` (migration
`packages/database/drizzle/0033_social_login_identities.sql`).

---

## 1. Cách hoạt động

```
frontend                     LumiBase CMS                        provider
   │ POST /auth/social/google/start                                  │
   │   { redirectUri, codeChallenge, state } ──►  state + nonce +     │
   │                                              server PKCE saved   │
   │ ◄── { authorizationUrl }                                         │
   │ browser ─────────────────────────────────────────────────────────►│
   │                                 ◄── GET/POST callback?code&state ─│
   │                                     token exchange (PKCE, secret) │
   │                                     ID token verified (JWKS) or   │
   │                                     GitHub /user + /user/emails   │
   │ ◄── 303 redirectUri?code=<one-time>&state=<yours>                 │
   │ POST /auth/social/exchange { code, codeVerifier } ──►             │
   │ ◄── { token, refreshToken, user }  (aud: frontend, sid set)       │
   │   or { status: "mfa_required", challengeToken, expiresIn, methods }│
   │ POST /auth/verify-totp | /auth/passkey/verify | /auth/verify-email-otp
   │ ◄── { token, refreshToken, user }  (amr: ["fed", <factor>])       │
```

- **Hai cặp PKCE.** CMS giữ verifier riêng cho lời gọi token tới provider;
  frontend của bạn giữ một verifier thứ hai và phải xuất trình nó để đổi
  code dùng một lần. Một code bị lấy từ URL, hoặc một luồng do kẻ tấn công
  khởi tạo rồi đẩy sang trình duyệt của người khác, đều không thể đổi được.
- **State và nonce** là ngẫu nhiên, lưu phía server, dùng một lần và hết hạn
  sau 10 phút; code kết quả dùng một lần hết hạn sau 2 phút. Tính chất dùng
  một lần được bảo đảm bằng một lần claim atomic trên bộ đếm của runtime
  (Redis `INCR`, bộ đếm trong tiến trình, hoặc Durable Object theo site trên
  Workers): chỉ lần đổi đầu tiên thắng. Nếu không claim atomic được — thiếu
  binding Durable Object, hoặc cache gặp sự cố — lần đổi đó fail closed và
  người dùng phải bắt đầu đăng nhập lại.
- **Không có token trong URL.** Lần redirect về site của bạn chỉ mang `code`
  dùng một lần, `state` của bạn và `intent` (hoặc `error`).
- **Google / Apple:** ID token được kiểm bằng `jose` với JWKS của provider —
  chữ ký, `iss`, `aud` (client id của bạn), thời hạn — và `nonce` phải khớp
  với giá trị đã gửi.
- **GitHub** không có ID token: CMS đọc `/user` (id số ổn định) và
  `/user/emails`; chỉ địa chỉ **primary** được tính, và chỉ coi là đã xác minh
  khi GitHub trả `verified: true`.
- **Apple** trả về bằng `response_mode=form_post` (một form HTML POST tới
  callback), và client secret của Apple là một JWT ES256 ngắn hạn mà CMS ký
  cho mỗi lần đổi code bằng khoá `.p8` của bạn. Apple chỉ gửi **tên người
  dùng ở lần uỷ quyền đầu tiên**; CMS lưu tên ngay lúc đó, và người dùng Apple
  quay lại vẫn giữ tên ấy. Provider không bao giờ ghi đè tên mà thành viên đã
  có.
- Phiên được tạo bằng cùng đường mã với đăng nhập mật khẩu, nên có `sid`
  (hiện trong **Active sessions**), refresh token và refresh cookie, cùng
  `amr: ["fed"]` — hoặc `amr: ["fed", <factor>]` sau yếu tố thứ hai (§2a).

## 2. Tài khoản và liên kết

Danh tính nằm trong `lumibase_user_identities` — mỗi cặp `(issuer, subject)`
một dòng, ví dụ tài khoản Google `1234`, trỏ tới đúng một tài khoản
LumiBase. Khi `exchange`:

| Tình huống | Kết quả |
|---|---|
| Danh tính provider đã được liên kết | Đăng nhập vào tài khoản đó (phải ở trạng thái `active`). |
| Như trên, nhưng tài khoản có quyền vào Studio ở **site này** (hoặc là bootstrap admin) | `403 SOCIAL_SIGN_IN_NOT_ALLOWED` — tài khoản staff đăng nhập qua `/auth/login`, nơi yếu tố thứ hai của nó được yêu cầu. Danh tính đã liên kết vẫn đăng nhập được ở những site mà tài khoản chỉ là thành viên. |
| Danh tính mới, **chưa** có tài khoản với email này | Tạo tài khoản `active` với vai trò `subscriber` của site, liên kết danh tính. Cần email đã được provider xác minh. |
| Danh tính mới, đã có tài khoản với email này, provider là provider **có sẵn** (Google, Apple, GitHub) và đã xác minh email, tài khoản đã tự xác minh địa chỉ, và tài khoản chỉ là thành viên | Tự động liên kết, rồi đăng nhập. Nếu tài khoản có yếu tố thứ hai, không có gì được liên kết cho tới khi yếu tố đó được xác minh (§2a). |
| Như trên, nhưng provider là provider **tổng quát** (do site cấu hình), hoặc địa chỉ của tài khoản chỉ được các danh tính tổng quát bảo chứng (không có mật khẩu, mọi danh tính đã liên kết đều từ provider tổng quát) | `409 LINK_REQUIRES_SIGN_IN` — admin site kiểm soát những gì provider tổng quát khẳng định (`email_verified`, `trustEmail`), nên nó không bao giờ tự liên kết vào tài khoản đã có: đăng nhập, rồi liên kết. |
| Như trên, nhưng provider chưa xác minh email | `403 SOCIAL_EMAIL_UNVERIFIED` |
| Như trên, nhưng tài khoản chưa xác minh địa chỉ (`invited`) | `409 LINK_REQUIRES_VERIFIED_ACCOUNT` |
| Như trên, nhưng tài khoản có quyền vào Studio ở bất kỳ site nào (hoặc là bootstrap admin) | `409 LINK_REQUIRES_SIGN_IN` — đăng nhập bình thường, rồi liên kết từ tài khoản. |
| Provider không chia sẻ email | `422 SOCIAL_EMAIL_MISSING` |
| Tài khoản đã bị site admin hoặc SCIM gỡ khỏi site này | `403 MEMBERSHIP_REMOVED` — đăng nhập không bao giờ tạo lại membership; site admin phải thêm lại thành viên. |
| Danh tính mới từ provider tổng quát cấu hình `emailOptional` (không cung cấp địa chỉ đã xác minh, ví dụ Zalo) | Tạo tài khoản không có địa chỉ (một placeholder không gửi được thư); không bao giờ được so khớp hay liên kết qua email. |

Việc so khớp email theo chế độ email-identity của instance
(`apps/cms/src/modules/email-identity/service.ts`): ở chế độ `root` một alias
khớp với hộp thư gốc của nó, ở chế độ `exact` chỉ đúng địa chỉ đó mới khớp.

**Đăng nhập rồi liên kết.** Thành viên đã đăng nhập liên kết provider bằng
`POST /me/identities/{provider}/link` và `POST /me/identities/complete` (cùng
luồng PKCE, `intent=link`). Email của provider không cần khớp — thành viên đã
chứng minh quyền kiểm soát cả hai. Danh tính đã liên kết với người khác bị từ
chối với `409 IDENTITY_ALREADY_LINKED`. Một tài khoản có thể giữ nhiều danh
tính (Google, LINE, IdP doanh nghiệp…), mỗi danh tính liên kết một lần. Với
**tài khoản khách (ẩn danh)**, hoàn tất liên kết sẽ nâng cấp tài khoản tại chỗ
— xem [Tài khoản ẩn danh](anonymous-accounts.md). Thành viên có yếu tố thứ hai phải
chứng minh lại yếu tố đó khi bắt đầu liên kết (§2a).

### 2a. Yếu tố thứ hai

Xác nhận của provider chứng minh quyền kiểm soát một hộp thư hoặc tài khoản
provider — một yếu tố thứ nhất, giống mật khẩu. Nó không bao giờ thay thế yếu
tố thứ hai mà tài khoản đã đăng ký
(`apps/cms/src/modules/social-auth/second-factor.ts`):

- **Staff trước tiên.** Một tài khoản có quyền vào Studio ở site đó (hoặc
  bootstrap admin) bị từ chối với `403 SOCIAL_SIGN_IN_NOT_ALLOWED` trước mọi
  challenge: tài khoản đó đăng nhập qua `/auth/login`. Challenge bên dưới chỉ
  dành cho tài khoản thành viên.
- **Đăng nhập.** Khi tài khoản có TOTP đã xác minh hoặc bất kỳ passkey nào,
  hoặc `auth.frontendMfa.mode` của site là `required`, `exchange` trả đúng
  những gì `/auth/login` trả sau khi nhập đúng mật khẩu:
  `{ data: { status: "mfa_required", challengeToken, expiresIn: 300, methods } }`
  — không có token, không có refresh cookie. Challenge token chính là token
  của luồng mật khẩu (5 phút, dùng một lần, cùng endpoint xác minh và giới hạn
  tần suất) và mang `firstFactor: "fed"`, nên phiên được mở bởi
  `POST /auth/verify-totp` (mã hoặc mã khôi phục), `POST /auth/passkey/verify`
  hoặc `POST /auth/verify-email-otp` có `amr: ["fed","totp"]`,
  `["fed","webauthn"]` hoặc `["fed","otp"]` và `tfaVerified: true`.
- **Các phương thức được đưa ra:** `totp` khi đã đăng ký TOTP (mã khôi phục
  gửi tới cùng endpoint); `webauthn` khi site bật passkey frontend và tài
  khoản có passkey cho site này; `email_otp` chỉ cho tài khoản chưa đăng ký gì
  trên site yêu cầu yếu tố thứ hai. Yếu tố đã đăng ký luôn được hỏi, bất kể
  chế độ của site. Yếu tố không thể dùng ở đây (ví dụ passkey chỉ dành cho
  Studio) trả `401 MFA_REQUIRED` — hãy đăng nhập bằng mật khẩu.
- **Liên kết tự động.** Khi tài khoản khớp có yếu tố thứ hai, danh tính không
  được ghi ở `exchange`; nó chỉ được gắn sau khi yếu tố được xác minh. Thử
  thách bị bỏ dở hoặc thất bại không liên kết gì cả.
- **Liên kết từ tài khoản.** Khi đã đăng ký yếu tố,
  `POST /me/identities/{provider}/link` nhận thêm một bằng chứng mới:
  `code` (TOTP), `recoveryCode`, hoặc `passkey: { ceremonyId, response }` lấy
  từ `POST /me/identities/passkey-options`. Thiếu nó API trả
  `401 SECOND_FACTOR_REQUIRED` kèm `methods`; mã sai trả `401 INVALID_CODE`.
  `complete` từ chối luồng bắt đầu mà không có bằng chứng trong khi tài khoản
  giờ đã có yếu tố (`403 STEP_UP_REQUIRED`).
- **Không có oracle mới.** Thử thách, giống như của luồng mật khẩu, chỉ được
  trả về sau một yếu tố thứ nhất hợp lệ — ở đây là xác nhận của provider đã
  được đổi bằng PKCE verifier của client.
- Tài khoản không có yếu tố, trên site không yêu cầu, không thấy thay đổi nào.

**Huỷ liên kết.** `DELETE /me/identities/{id}` gỡ một provider đã liên kết,
nhưng không bao giờ gỡ cách đăng nhập cuối cùng: khi không có mật khẩu và
không còn danh tính nào khác, API trả `409 LAST_LOGIN_METHOD`. Danh tính đến
từ issuer JWT bên ngoài (backfill từ `users.external_id`) được liệt kê là
`external` và không thể huỷ liên kết ở đây (`409 IDENTITY_MANAGED_EXTERNALLY`).

## 3. Thiết lập provider

Trong Studio mở **Settings → Social login**. Mỗi thẻ provider hiển thị
**callback URL** cần đăng ký với provider, có dạng
`{LUMIBASE_PUBLIC_URL}/api/v1/auth/social/callback/{siteId}/{provider}` (khi
chưa đặt `LUMIBASE_PUBLIC_URL` thì dùng origin của request — hãy đặt biến
này khi chạy sau proxy để URL ổn định). Secret được mã hoá bằng
`ENCRYPTION_KEY` của deployment (cùng kho KeyProvider với seed TOTP) và chỉ
ghi được: trang chỉ cho biết đã lưu hay chưa, không bao giờ hiện giá trị. Lưu
secret khi chưa có `ENCRYPTION_KEY` bị từ chối với
`503 ENCRYPTION_NOT_CONFIGURED`.

### Google

1. Google Cloud Console → **APIs & Services → OAuth consent screen**: thiết
   lập màn hình đồng ý (scope `openid`, `email`, `profile`).
2. **Credentials → Create credentials → OAuth client ID → Web application**.
3. Thêm callback URL từ Studio vào **Authorized redirect URIs**.
4. Dán **Client ID** và **Client secret** vào thẻ Google.

### Apple

1. Apple Developer → **Identifiers → App IDs**: bật *Sign in with Apple* cho
   App ID chính.
2. **Identifiers → Services IDs**: tạo một Services ID (đây là **client
   id**), bật *Sign in with Apple*, thêm domain và callback URL từ Studio làm
   **Return URL**.
3. **Keys**: tạo khoá có *Sign in with Apple*, tải file `.p8` (chỉ tải được
   một lần) và ghi lại **Key ID**.
4. Trong thẻ Apple nhập Services ID, **Team ID**, Key ID, và dán toàn bộ nội
   dung file `.p8` (`-----BEGIN PRIVATE KEY-----…`).

Apple không công bố hỗ trợ PKCE cho đăng nhập web, nên CMS không gửi
challenge tới Apple; code được ràng buộc bằng JWT client-secret, `state` và
`nonce` trong ID token. Địa chỉ private relay
(`…@privaterelay.appleid.com`) là địa chỉ đã xác minh và được dùng làm email
tài khoản.

### GitHub

1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. **Authorization callback URL**: callback URL từ Studio.
3. Tạo client secret; dán **Client ID** và secret vào thẻ GitHub.

### Provider OIDC / OAuth 2.0 tổng quát (không cần code)

Mọi provider khác được thêm bằng cấu hình: `PUT
/api/v1/admin/social-providers/{id}` với id do bạn chọn (slug chữ thường,
`^[a-z][a-z0-9-]{1,31}$`, không trùng provider có sẵn hay tên dành riêng).
Module: `apps/cms/src/modules/social-auth/generic.ts`; preset trong
`generic-presets.ts`.

```json
{
  "enabled": true,
  "displayName": "Acme SSO",
  "clientId": "acme-client",
  "clientSecretRef": "env:LUMIBASE_OAUTH_ACME",
  "allowedRedirectUris": ["https://www.example.com/auth/callback"],
  "config": {
    "kind": "oidc",
    "discoveryUrl": "https://idp.acme.example/.well-known/openid-configuration",
    "scopes": ["openid", "email", "profile"],
    "claims": { "subject": "sub", "email": "email", "emailVerified": "email_verified", "picture": "picture" },
    "pkce": true,
    "trustEmail": false
  }
}
```

| Trường | Ý nghĩa |
|---|---|
| `config.kind` | `oidc` (ID token được xác minh) hoặc `oauth2` (không có ID token; endpoint userinfo là hồ sơ). |
| `config.issuer` / `config.discoveryUrl` | Issuer OIDC; suy ra từ discovery URL kết thúc bằng `/.well-known/openid-configuration`. Tài liệu discovery phải ghi đúng issuer đó (kiểm tra cả khi đọc từ cache). Với `oauth2`, `issuer` là id chuẩn của provider. Issuer đa tenant có thể chứa `{tenantid}` (Microsoft `common`): được thay bằng `tid` của token. Danh tính được lưu dưới khóa `<issuer>#lumibase:<siteId>:<providerId>`, nên provider tổng quát không bao giờ khẳng định được danh tính của provider có sẵn hay của site khác, kể cả khi ghi cùng issuer. Phản hồi (discovery, token, userinfo) bị giới hạn 1 MiB. |
| `config.authorizationEndpoint`, `tokenEndpoint`, `userinfoEndpoint`, `jwksUri` | Endpoint khai báo rõ; được ưu tiên hơn endpoint từ discovery. Tất cả là `https`, không trỏ vào địa chỉ private, loopback hay metadata; được kiểm lại với DNS lúc gọi; không đi theo redirect. |
| `config.scopes` | Scope yêu cầu (`oidc` bắt buộc có `openid`). |
| `config.claims` | Ánh xạ claim, cho phép đường dẫn có dấu chấm: `subject` (mặc định `sub`), `email`, `emailVerified`, `name`, `givenName`, `familyName`, `picture` (ví dụ `picture.data.url`). `null` tắt một claim. |
| `config.pkce` | PKCE S256, **bật** mặc định. |
| `config.tokenAuthMethod` | `client_secret_post` (mặc định), `client_secret_basic`, `client_secret_header` (+ `tokenSecretHeader`), hoặc `none` (public client, bắt buộc PKCE). `clientIdParam` đổi tên `client_id` (Zalo: `app_id`). |
| `config.userinfoAuth` | `bearer` (mặc định), `header` hoặc `query` (+ `userinfoTokenParam`). `useUserinfo` cũng đọc nó với `oidc`; `sub` của nó là bắt buộc và phải bằng của ID token. |
| `config.idTokenAlgs` | Thuật toán ID token được chấp nhận, mặc định `RS256`, `ES256`. Không bao giờ chấp nhận `none`; `HS256` (MAC khoá bằng client secret) chỉ khi được liệt kê. `exp`, `iat` và `sub` là bắt buộc. |
| `config.trustEmail` | **Tắt mặc định.** Một địa chỉ chỉ được coi là đã xác minh khi claim `email_verified` được ánh xạ nói vậy; chỉ bật cho provider chỉ phát hành địa chỉ đã xác minh. |
| `config.emailOptional` | Provider không cung cấp địa chỉ (đã xác minh): tài khoản được tạo không có địa chỉ và không bao giờ được liên kết qua email. |
| `config.authorizationParams` | Tham số authorization bổ sung (`prompt`…); không bao giờ là `state`, `nonce`, `redirect_uri`, `code_challenge`, `scope` hay client id. |
| `clientSecret` / `clientSecretRef` | Secret được niêm phong như của provider có sẵn (chỉ ghi), **hoặc** tham chiếu dạng `env:LUMIBASE_OAUTH_<NAME>` và đọc từ môi trường deploy lúc đăng nhập. Chỉ chấp nhận tiền tố đó, nên một tham chiếu không bao giờ trỏ được tới secret khác của server. Tham chiếu gắn với site: nó chỉ được phân giải khi biến đi kèm `LUMIBASE_OAUTH_<NAME>_SITES` liệt kê id site (phân tách bằng dấu phẩy) hoặc là `*` (mọi site, deploy một tenant); nếu không, đăng nhập thất bại đóng với `SOCIAL_PROVIDER_KEY_UNAVAILABLE`. Thiếu ràng buộc này, admin của một site có thể ghi tên biến của site khác và nhận secret của nó tại token endpoint của chính mình. |
| `preset` | Bắt đầu từ một preset; các trường của bạn ghi đè lên nó. |

**Preset** (`GET /api/v1/admin/social-providers/presets`):

| Preset | Loại | Ghi chú |
|---|---|---|
| `microsoft` | `oidc` | Endpoint đa tenant `common`, issuer `https://login.microsoftonline.com/{tenantid}/v2.0`. Không có claim `email_verified`. |
| `facebook` | `oauth2` | Facebook Login + Graph `/me`; ảnh từ `picture.data.url`. Không có cờ `email_verified`. |
| `line` | `oidc` | LINE Login v2.1; channel ID / channel secret; ID token `ES256` hoặc `HS256`. Không có claim `email_verified`. |
| `zalo` | `oauth2` | `app_id`, secret trong header `secret_key`, token trong header userinfo `access_token`; không có email (`emailOptional`). |

Không preset nào bật `trustEmail`: địa chỉ từ Microsoft, Facebook và LINE là
chưa xác minh (không tự động liên kết, không đăng ký theo địa chỉ) cho tới khi
một admin đã kiểm tra cam kết của provider bật nó. Đăng ký callback URL
(`…/callback/{siteId}/{id}`) với provider giống như provider có sẵn.

### Redirect URI (mọi provider)

Liệt kê mọi URI mà frontend sẽ yêu cầu quay về, mỗi dòng một URI. So khớp là
**chính xác** (scheme, host, port, path, query) — không theo tiền tố, không
wildcard. Bắt buộc `https://`, trừ `http://localhost` khi phát triển; scheme
tuỳ biến như `myapp://oauth` được phép cho ứng dụng native. Một `redirectUri`
không có trong danh sách bị từ chối với `400 REDIRECT_URI_NOT_ALLOWED` trước
khi liên hệ provider, nên callback không bao giờ bị lợi dụng làm open
redirect. Không thể bật provider khi chưa có ít nhất một mục và secret của nó
(`400 PROVIDER_INCOMPLETE`).

## 4. Tích hợp frontend

```ts
const site = 'site_abc';
const api = 'https://cms.example.com/api/v1';

// 1. PKCE pair, kept in sessionStorage across the redirect.
const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
sessionStorage.setItem('lb_pkce', verifier);

// 2. Start.
const start = await fetch(`${api}/auth/social/google/start`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Lumi-Site': site },
  body: JSON.stringify({ redirectUri: 'https://www.example.com/auth/callback', codeChallenge: challenge, state: 'my-csrf' }),
}).then((r) => r.json());
location.href = start.data.authorizationUrl;

// 3. On https://www.example.com/auth/callback?code=…&state=my-csrf
const params = new URLSearchParams(location.search);
if (params.get('error')) showError(params.get('error'));
const session = await fetch(`${api}/auth/social/exchange`, {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json', 'X-Lumi-Site': site },
  body: JSON.stringify({ code: params.get('code'), codeVerifier: sessionStorage.getItem('lb_pkce') }),
}).then((r) => r.json());
// session.data → { token, refreshToken, refreshTokenExpiresAt, user }
// hoặc, với tài khoản có yếu tố thứ hai (§2a):
// session.data → { status: 'mfa_required', challengeToken, expiresIn, methods }
// → hoàn tất đúng như sau mật khẩu, ví dụ POST /auth/verify-totp
//   { challengeToken, code }.
```

Với `@lumibase/sdk`, `lumi.auth.startSocialSignIn(provider, input)` và
`lumi.auth.exchangeSocialCode({ code, codeVerifier })` làm bước 2 và 3;
`exchangeSocialCode` trả cùng kết quả như `login` — một phiên hoặc một thử
thách `mfa_required` — và chỉ nhận phiên trong trường hợp đầu.

Kiểm tra `state` trả về đúng bằng giá trị đã gửi. `GET
/auth/social/providers` liệt kê các provider đang bật, để hiển thị nút đăng
nhập.

## 5. Tham chiếu API

| Method & path | Xác thực | Mục đích |
|---|---|---|
| `GET /api/v1/auth/social/providers` | công khai | Các provider đang bật (`[{ provider, kind, displayName }]`). |
| `POST /api/v1/auth/social/{provider}/start` | công khai, giới hạn tần suất | `{ redirectUri, codeChallenge, codeChallengeMethod?: "S256", state? }` → `{ authorizationUrl, expiresIn }`. |
| `GET` / `POST /api/v1/auth/social/callback/{siteId}/{provider}` | provider | Callback (`POST` = `form_post` của Apple). Redirect `303` về `redirectUri`. |
| `POST /api/v1/auth/social/exchange` | công khai, giới hạn tần suất | `{ code, codeVerifier }` → phiên hoặc thử thách `mfa_required` (cùng dạng với `/auth/login`). |
| `GET /api/v1/me/identities` | phiên | `{ identities: [{ id, provider, issuer, emailAtLink, createdAt, unlinkable }], hasPassword }`. |
| `POST /api/v1/me/identities/{provider}/link` | phiên | Body giống `start`, thêm `code` / `recoveryCode` / `passkey` khi đã đăng ký yếu tố thứ hai; `intent=link`. |
| `POST /api/v1/me/identities/passkey-options` | phiên | Nghi thức passkey step-up cho `link` → `{ ceremonyId, options }`. |
| `POST /api/v1/me/identities/complete` | phiên | `{ code, codeVerifier }` → `{ status: "linked" \| "already_linked", identity }`; với tài khoản khách còn có `session` (nâng cấp xoay vòng phiên, xem tài khoản ẩn danh). |
| `DELETE /api/v1/me/identities/{id}` | phiên | Huỷ liên kết (không phải cách đăng nhập cuối cùng). |
| `GET /api/v1/admin/social-providers` | site admin | Cấu hình provider (secret chỉ báo qua `hasClientSecret` / `hasApplePrivateKey`, tham chiếu báo theo tên) + `callbackUri`; provider có sẵn trước, rồi tới provider tổng quát. |
| `GET /api/v1/admin/social-providers/presets` | site admin | Preset provider tổng quát. |
| `PUT /api/v1/admin/social-providers/{provider}` | site admin | `{ enabled?, clientId, clientSecret?, clientSecretRef?, appleTeamId?, appleKeyId?, applePrivateKey?, allowedRedirectUris, displayName?, preset?, config? }` (ba trường cuối cho provider tổng quát). |
| `DELETE /api/v1/admin/social-providers/{provider}` | site admin | Xoá cấu hình. |

Lỗi trên redirect trả về dạng `?error=<CODE>`: `SOCIAL_CANCELLED`,
`SOCIAL_PROVIDER_ERROR`, `SOCIAL_CODE_REJECTED`, `SOCIAL_ID_TOKEN_INVALID`,
`SOCIAL_PROVIDER_NOT_CONFIGURED`. Lỗi của `exchange` / `complete` dùng body
chuẩn `{ errors: [{ code, message }] }`: `SOCIAL_CODE_INVALID`,
`SOCIAL_PKCE_MISMATCH`, `MFA_REQUIRED`, `SECOND_FACTOR_REQUIRED`,
`INVALID_CODE`, `STEP_UP_REQUIRED`, cùng các mã liên kết ở §2.

## 6. Đa tenant

- **Cô lập theo site:** cấu hình provider (`lumibase_social_auth_providers`,
  RLS `site_isolation`), allow-list redirect, các secret đã mã hoá (ràng buộc
  site + provider qua AAD, nên dòng bị chép sang site khác sẽ không giải mã
  được), state của luồng và code dùng một lần (khoá cache chứa site id và bản
  ghi được kiểm với site của request), bộ đếm rate limit, và membership/vai
  trò mà một lần đăng nhập tạo ra.
- **Dùng chung, có chủ đích:** `lumibase_user_identities`, giống
  `lumibase_users`, là identity-global — một tài khoản Google là cùng một người
  trên mọi site. Đăng nhập ở site B bằng danh tính đã dùng ở site A sẽ thêm
  membership `subscriber` ở B; không bao giờ mang vai trò của A sang. Membership
  bị site admin hoặc SCIM gỡ được ghi vào `lumibase_user_site_removals` và
  không được tạo lại ở lần đăng nhập sau (`403 MEMBERSHIP_REMOVED`); đăng nhập
  cũng không bao giờ đổi vai trò của một membership đã có.
- **Kiểm chứng bằng:** test route hai site (state hoặc code của site A bị từ
  chối ở site B) và test AAD trong
  `apps/cms/src/modules/social-auth/__tests__/config-service.test.ts`.

## 7. Sự kiện audit

`social_login`, `social_account_created`, `social_login_mfa_required` (exchange
trả về thử thách, hoặc `refused: true`),
`social_identity_linked` (`automatic: true|false`), `social_identity_unlinked`,
`anonymous_account_upgraded` (`method: "social"`), `social_login_failed`
(kèm mã `reason`), `social_provider_configured` (chỉ **tên** các trường thay
đổi) và `social_provider_deleted`. Không token, code hay secret nào được ghi
vào audit log.
