---
sourceLang: en
version: 3
lastUpdated: 2026-12-17T06:53:52.540Z
translatedFrom: en
sourceHash: 873aedfb606c5667
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-17T06:53:52.540Z
codeVerifiedHash: 873aedfb606c5667
codeVerifiedClaims: 26
---

# Chống bot (captcha) cho đăng ký và đăng nhập của người dùng cuối

> **Đối tượng:** người vận hành muốn người dùng cuối của site (realm
> `frontend`) vượt qua captcha trước khi LumiBase tạo tài khoản, kiểm tra mật
> khẩu hay gửi email. Nhân sự đăng nhập Studio nằm ngoài phạm vi và không bao
> giờ bị yêu cầu captcha.

## Bảo vệ những gì

Khi một site bật captcha, các endpoint công khai sau yêu cầu token của widget
trong trường JSON `captchaToken`. Mỗi endpoint có **action** riêng; token
render cho action này bị các endpoint khác từ chối.

| Endpoint | Endpoint id = action |
|---|---|
| `POST /api/v1/auth/register` | `register` |
| `POST /api/v1/auth/login` | `login` |
| `POST /api/v1/auth/forgot-password` | `forgot_password` |
| `POST /api/v1/auth/otp/request` (mã đăng nhập không mật khẩu qua email) | `otp_request` |
| `POST /api/v1/auth/magic-link/request` | `magic_link` |
| `POST /api/v1/auth/resend-verification` (gửi lại email xác minh) | `resend_verification` |

LumiBase không có endpoint đăng ký ẩn danh, nên không còn gì khác cần che.
Các endpoint tiêu thụ token (`verify-email`, `reset-password`, `otp/verify`,
`magic-link/verify`) và các bước yếu tố thứ hai không bị yêu cầu captcha: chúng
vốn đã cần một bí mật mà người dùng nhận qua email hoặc giữ trên thiết bị.

Nhà cung cấp được hỗ trợ là **Cloudflare Turnstile**. Đây là một API HTTPS, nên
cùng một verifier chạy được trên Cloudflare Workers và trong Docker.

## Cấu hình một site

1. Trong dashboard Cloudflare, tạo một widget Turnstile cho các hostname của
   frontend. Ghi lại **site key** (công khai) và **secret key**.
2. Cấp secret cho deployment dưới dạng biến môi trường hoặc Worker secret có
   tên `LUMIBASE_CAPTCHA_SECRET`, hoặc `LUMIBASE_CAPTCHA_SECRET_<NAME>` khi các
   site cần widget khác nhau:
   - Docker: đặt `LUMIBASE_CAPTCHA_SECRET` trong `docker/.env` (xem
     `docker/.env.example`); `docker/docker-compose.yml` truyền nó vào CMS.
     Biến `LUMIBASE_CAPTCHA_SECRET_<NAME>` phải được thêm vào danh sách
     `environment` của service CMS theo cách tương tự.
   - Workers: `wrangler secret put LUMIBASE_CAPTCHA_SECRET`.
   - Gắn mỗi secret có tên với các site của nó (xem [Secret và site](#secret-và-site)):
     `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES=site_a,site_b`.
3. Trong Studio, mở **Settings → Bot protection** (chỉ admin của site), bật
   bảo vệ, dán site key, rồi chọn các endpoint và chính sách khi lỗi.

Trang này ghi site setting `auth.captcha`:

```json
{
  "enabled": true,
  "provider": "turnstile",
  "siteKey": "0x4AAAAAAA...",
  "secretRef": "LUMIBASE_CAPTCHA_SECRET",
  "endpoints": ["register", "login", "forgot_password", "otp_request", "magic_link", "resend_verification"],
  "hostnames": ["shop.example.com"],
  "failurePolicy": "fail_open_with_stricter_limits",
  "degradedLimit": { "maxPerWindow": 5, "windowSeconds": 600 }
}
```

- `secretRef` là tên biến; bản thân secret không bao giờ vào bảng settings.
  Chỉ chấp nhận `LUMIBASE_CAPTCHA_SECRET` và `LUMIBASE_CAPTCHA_SECRET_<NAME>`,
  vì giá trị được gửi tới nhà cung cấp: admin của site không thể trỏ nó sang
  một secret khác của instance, và chỉ dùng được secret đã gắn với site (xem
  bên dưới).
- `endpoints` mặc định là cả sáu. `hostnames` không bắt buộc; khi có, token
  được giải trên hostname khác sẽ bị từ chối.
- Giá trị được kiểm tra khi ghi (`settings-write-guard.ts`) và kiểm tra lại khi
  đọc; giá trị không hợp lệ được đọc như đang tắt.

Có thể ghi cùng giá trị đó bằng `POST /api/v1/settings` (`key:
"auth.captcha"`). Nó không chứa secret, nên bản export settings mang nó theo
một cách an toàn.

### Secret và site

Người vận hành quyết định site nào được dùng secret nào, nên trên một instance
nhiều tenant, một site không thể xác minh bằng (hay tiêu tốn) widget của tenant
khác chỉ bằng cách ghi tên biến của nó:

| Secret | Dùng được bởi |
|---|---|
| `LUMIBASE_CAPTCHA_SECRET` (không tên) | Mọi site, trừ khi `LUMIBASE_CAPTCHA_SECRET_SITES` liệt kê site id; khi đó chỉ các site đó. |
| `LUMIBASE_CAPTCHA_SECRET_<NAME>` | Chỉ các site id được liệt kê (phân cách bằng dấu phẩy) trong `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES`. Không có danh sách đó thì không site nào. |

Danh sách rỗng được tính là không có danh sách, và tên kết thúc bằng `_SITES`
không bao giờ là secret. Việc gắn được kiểm tra khi ghi setting (settings API,
công cụ cấu hình AI và MCP, config import và backup restore từ chối với
`400 SETTING_INVALID` và một thông báo duy nhất không bao giờ nêu tên biến) và
kiểm tra lại ở mỗi lần xác minh: với site chưa được gắn, secret được coi như
không có (sự cố chỉ của riêng site đó, xem bên dưới) và không gì được gửi tới
nhà cung cấp.

## Tích hợp frontend

Trang đăng ký hoặc đăng nhập đọc cấu hình từ endpoint công khai mà nó vốn đã
gọi để lấy quy tắc mật khẩu:

```http
GET /api/v1/auth/password-policy
X-Lumi-Site: <site>
```

```json
{
  "data": {
    "minLength": 12,
    "captcha": {
      "provider": "turnstile",
      "siteKey": "0x4AAAAAAA...",
      "actions": { "register": "register", "login": "login" }
    }
  }
}
```

`captcha` là `null` khi site không dùng captcha, và luôn là `null` với
`?realm=studio`. Chỉ các endpoint có trong `actions` mới cần token. Render
widget Turnstile với `siteKey` và action đó, rồi gửi token:

```ts
import { createLumiClient, getPasswordPolicy, login } from "@lumibase/sdk";

const lumi = createLumiClient({ url, siteId, token: "" });
const { captcha } = await lumi.request(getPasswordPolicy());
// render Turnstile with captcha.siteKey and captcha.actions.login → token
await lumi.request(login({ email, password, captchaToken: token }));
```

`register` nhận `captchaToken` theo cùng cách,
`forgotPassword(email, realm, { captchaToken })` nhận nó ở tham số thứ ba, còn
`resendVerification(email, { captchaToken })` ở tham số thứ hai. Mỗi token chỉ dùng một lần:
render token mới (`turnstile.reset()`) trước khi thử lại một request bị từ
chối.

## Token được kiểm tra thế nào

CMS gọi verifier qua runtime (`c.get('runtime').captcha`, một
`CaptchaVerifier`), không bao giờ qua binding của Cloudflare. Cả hai runtime
factory đều nối bản cài đặt Turnstile (`packages/runtime/src/adapters/captcha/`):

- Token được gửi tới `siteverify` của Turnstile qua HTTPS cùng secret và
  `remoteip`, tức IP client mà CMS tin cậy (`extractClientIp`: `CF-Connecting-IP`
  của edge trên Workers, peer của socket hoặc `X-Forwarded-For` sau
  `LUMIBASE_TRUSTED_PROXIES` trên Docker). IP không xác định thì bỏ qua.
- **Dùng một lần:** SHA-256 của token được claim trong cache của runtime trong
  suốt vòng đời 300 giây của nó trước khi gọi `siteverify`, nên một lần replay
  bị từ chối mà không cần gọi mạng. Turnstile cũng từ chối token dùng lại; câu
  trả lời của nó vẫn là căn cứ cuối cùng khi cache gặp sự cố.
- **Idempotency:** mỗi lần xác minh mang một `idempotency_key`. Lỗi mạng hoặc
  5xx được thử lại một lần với cùng key.
- **Action và hostname:** câu trả lời phải ghi đúng action của endpoint và,
  khi có `hostnames`, một trong các hostname đó.
- Mỗi lần thử hết thời gian chờ sau 3 giây.

## Phản hồi

Cổng captcha chạy trước khi đọc bất kỳ tài khoản nào, nên câu trả lời của nó
không bao giờ phụ thuộc vào email. Sau cổng, mỗi endpoint vẫn giữ câu trả lời
đồng nhất của riêng nó (cùng một `202` cho địa chỉ đã biết và chưa biết, cùng
một `401` cho sai mật khẩu và tài khoản không tồn tại).

| Status | `code` | Khi nào |
|---|---|---|
| `403` | `CAPTCHA_REQUIRED` | Không có token, và nhà cung cấp đang hoạt động. |
| `403` | `CAPTCHA_INVALID` | Token bị từ chối; `reason` là `invalid`, `expired_or_duplicate`, `action_mismatch` hoặc `hostname_mismatch`. |
| `503` | `CAPTCHA_UNAVAILABLE` | Nhà cung cấp không trả lời được và chính sách là `fail_closed` (có `retry-after`). |
| `429` | `RATE_LIMITED` | Nhà cung cấp không trả lời được và giới hạn chặt hơn đã dùng hết. |

## Khi nhà cung cấp không trả lời được

Hết thời gian chờ, lỗi mạng, 5xx, `internal-error` của nhà cung cấp, secret bị
thiếu hoặc bị từ chối, và runtime không có verifier đều được tính là sự cố.
`failurePolicy` của site quyết định:

- `fail_open_with_stricter_limits` (mặc định): request đi tiếp, trong giới hạn
  `degradedLimit` request mỗi IP, mỗi endpoint và mỗi site, sau đó là `429`.
  Sự cố captcha không bao giờ chặn mọi lượt đăng nhập.
- `fail_closed`: `503 CAPTCHA_UNAVAILABLE` cho đến khi nhà cung cấp trả lời lại.

Request không có token chỉ bị từ chối với `CAPTCHA_REQUIRED` khi nhà cung cấp
đang hoạt động: trong lúc sự cố, widget cũng không tạo được token, nên chính
sách khi lỗi được áp dụng thay vào đó. CMS ghi nhớ trạng thái của nhà cung cấp
trong 60 giây cho mỗi site, TTL ngắn nhất mà Workers KV giữ (một lần xác minh
thất bại đánh dấu nó là down; nếu không thì một lần probe nhẹ), nên một loạt request không có token tốn nhiều nhất một lần probe
mỗi cửa sổ. Nếu chính setting `auth.captcha` không đọc được, giới hạn mặc định
chặt hơn được áp dụng.

Mỗi sự cố được ghi log là `[captcha] provider unavailable` kèm site, endpoint và
lý do, không bao giờ kèm token hay secret.

## Đăng nhập của nhân sự, Studio và ứng dụng desktop, mobile

Đăng nhập của nhân sự nằm ngoài phạm vi. Studio và native shell cho desktop,
mobile đăng nhập với `realm: "studio"` và không gửi token; request như vậy
không bị yêu cầu captcha và không bao giờ gọi nhà cung cấp, bất kể chính sách
khi lỗi.

Ghi realm của nhân sự không phải là cách để người dùng cuối né captcha: trên
site không có identity pool riêng, `realm: "studio"` chạm tới cùng các tài
khoản, nên một lượt đăng nhập realm nhân sự không có token được trả lời y hệt
sai mật khẩu, và được tính là một lần thất bại, trừ khi tài khoản hóa ra là
nhân sự của site này. Điều đó áp dụng cho người dùng cuối (token `frontend`),
tài khoản không phải thành viên của site và tài khoản không ở trạng thái hoạt
động: một mật khẩu đúng không bao giờ được xác nhận cho request đã bỏ qua
captcha. Có token hợp lệ thì người dùng cuối đó đăng nhập như trước.
`forgot-password` bị yêu cầu captcha bất kể realm: Studio không gọi nó.

## Kết hợp với auth hook

Chặn email dùng một lần và giới hạn đăng ký theo domain thuộc về auth hook
`beforeSignUp` (xem
[Platform extension points → Auth hooks](../architecture/platform-extension-points.md#auth-hooks)),
không thuộc về captcha. Trên `POST /auth/register`, captcha chạy trước, nên
hook chỉ thấy các request đã qua nó (hoặc được cho qua theo chính sách khi lỗi),
và việc hook từ chối được trả lời như trước (`403 SIGN_UP_DENIED` kèm `reason`
của hook). Kết hợp chúng như sau:

- Captcha: có phải một con người đang đứng trước form không?
- `beforeSignUp`: địa chỉ này có chấp nhận được không (domain dùng một lần,
  quota theo domain, allowlist)?
- Các phanh theo IP và login guard vẫn đếm trong cả hai trường hợp.

## Kiểm thử

Không test nào gọi Turnstile. `@lumibase/runtime` export `NoopCaptchaVerifier`
(cho qua mọi thứ) và `StaticCaptchaVerifier` (trả lời theo bảng), còn class
Turnstile nhận `fetch` được inject. Cloudflare cũng công bố các site key và
secret dùng để test, luôn qua hoặc luôn trượt, để thử frontend với một widget
thật.

## Tài liệu liên quan

- [Cơ chế chống lạm dụng](./anti-abuse.md)
- [Quản lý người dùng và auth realm](./user-management.md)
- [Chính sách mật khẩu](./password-policy.md)
- [Platform extension points](../architecture/platform-extension-points.md)
