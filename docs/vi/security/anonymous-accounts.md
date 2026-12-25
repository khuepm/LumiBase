---
sourceLang: en
version: 4
lastUpdated: 2026-12-17T13:41:50.025Z
translatedFrom: en
sourceHash: 987d5d433800b50f
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-17T13:41:50.025Z
codeVerifiedHash: 987d5d433800b50f
codeVerifiedClaims: 16
---

# Tài khoản ẩn danh (khách)

> **Đối tượng:** người vận hành muốn khách truy cập dùng site trước khi đăng
> ký, và lập trình viên frontend tích hợp phiên khách cùng việc nâng cấp vào
> ứng dụng.
>
> **Tóm tắt:** bật setting `auth.anonymous` của site, gọi
> `POST /api/v1/auth/anonymous` để nhận phiên frontend cho một tài khoản khách
> mới có id ổn định, rồi sau đó nâng cấp **chính** tài khoản đó — bằng mã gửi
> qua email (có thể kèm mật khẩu) hoặc bằng cách liên kết một provider mạng xã
> hội. Tài khoản khách sống ngắn, bị giới hạn tần suất theo IP, không dùng được
> các thao tác nhạy cảm, và việc nâng cấp vào một địa chỉ thuộc tài khoản khác
> bị từ chối mà không tiết lộ địa chỉ đó có tồn tại hay không.

Module: `apps/cms/src/modules/anonymous-auth/` · cột
`lumibase_users.is_anonymous` và `anonymous_expires_at` (migration
`packages/database/drizzle/0084_generic_oidc_anonymous.sql`).

---

## 1. Bật tài khoản khách

Tài khoản khách **tắt** mặc định. Site admin bật bằng setting
`auth.anonymous` (kho Settings, `POST /api/v1/settings`):

```json
{ "enabled": true, "ttlHours": 168, "maxPerIpPerHour": 10 }
```

| Trường | Mặc định | Ý nghĩa |
|---|---|---|
| `enabled` | `false` | `POST /api/v1/auth/anonymous` có tạo tài khoản trên site này hay không. |
| `ttlHours` | `168` (7 ngày) | Thời gian sống của tài khoản khách không bao giờ được nâng cấp (1–2160). |
| `maxPerIpPerHour` | `10` | Số lần tạo tài khoản khách cho mỗi IP client mỗi giờ (1–1000). |

Giá trị được kiểm tra khi ghi (`400 SETTING_INVALID` với trường lạ hoặc số
ngoài khoảng) và kiểm lại khi đọc; giá trị vắng, sai hoặc không đọc được đều
được coi là **tắt**.

## 2. Tạo tài khoản khách

```http
POST /api/v1/auth/anonymous
X-Lumi-Site: site_abc
Content-Type: application/json

{ "captchaToken": "optional-bot-check-response" }
```

Kết quả là một phiên frontend bình thường (cùng dạng với `/auth/login`:
`token`, `refreshToken`, `user`), với `amr: ["anon"]`. Tài khoản:

- có **user id ổn định** — mọi thứ khách tạo ra gắn với id đó và vẫn gắn sau
  khi nâng cấp;
- không có địa chỉ: `email` là một placeholder không gửi được thư thuộc tên
  miền dành riêng `no-email.lumibase.invalid`, không provider nào khẳng định
  được và không quy tắc email nào khớp;
- nhận vai trò `subscriber` của site trong identity pool frontend của site;
- hết hạn sau `ttlHours` kể từ lúc tạo. Quá hạn, token của nó bị từ chối
  (`401`) và job dọn dẹp chạy mỗi giờ sẽ xoá nó (hoặc chuyển sang `deleted`
  khi một bảng khác vẫn tham chiếu nó mà không có cascade).

| Lỗi | Khi nào |
|---|---|
| `404 ANONYMOUS_DISABLED` | Site chưa bật tài khoản khách. |
| `429 RATE_LIMITED` | Đã chạm `maxPerIpPerHour` với IP client này. |
| `403 SIGN_UP_DENIED` / `503 AUTH_HOOK_UNAVAILABLE` | Hook `beforeSignUp` của deployment từ chối. |

**Điểm móc CAPTCHA.** CMS không tự xác minh CAPTCHA. Nó chuyển `captchaToken`
cho auth hook `beforeSignUp` của deployment với `method: "anonymous"` (và
`email` rỗng); hook xác minh bằng dịch vụ CAPTCHA bạn chọn và từ chối việc
đăng ký khi thất bại.

## 3. Những gì tài khoản khách không được làm

`withAuth` đọc cờ khách từ dòng tài khoản ở mỗi request (không đọc từ
token), và `withAnonymousAccountGuard` trả
`403 ANONYMOUS_ACCOUNT_RESTRICTED` với:

- `/api/v1/me/change-password`, `/api/v1/me/tfa…`, `/api/v1/me/passkeys…`,
  `/api/v1/me/passkey-options` — thông tin đăng nhập và yếu tố thứ hai;
- `/api/v1/api-keys…`, `/api/v1/orgs…` — những thứ tồn tại lâu hơn tài khoản
  khách;
- `/api/v1/me/data-export…`.

Studio vốn đã ngoài tầm: phiên khách luôn là `aud: frontend`. Tài khoản khách
được đọc và ghi nội dung theo vai trò, quản lý phiên và consent của mình, tự
xoá mình, và nâng cấp. Hạn chế được gỡ ngay ở request kế tiếp sau khi nâng
cấp.

## 4. Nâng cấp tại chỗ

Việc nâng cấp giữ nguyên user id, nên membership, nội dung và mọi dòng khác
gắn với id đó vẫn ở nguyên chỗ. **Không** hỗ trợ gộp vào tài khoản khác: khi
địa chỉ đích đã thuộc tài khoản khác, việc nâng cấp bị từ chối.

### Bằng mã email (có hoặc không có mật khẩu)

```http
POST /api/v1/me/anonymous/upgrade/email
Authorization: Bearer <guest token>

{ "email": "ann@example.com", "password": "optional — checked against the password policy" }
```

→ `202 { "status": "code_sent", "expiresIn": 600 }`. Một mã 6 chữ số được
gửi tới địa chỉ đó. Câu trả lời **giống hệt** khi địa chỉ thuộc tài khoản khác
— khi đó không mã nào được gửi, nên khách không biết được địa chỉ đã đăng ký
hay chưa. Mật khẩu, nếu có, phải qua password policy (`400` nêu các quy tắc
không đạt) và được băm trước khi lưu cùng mã trong 10 phút. Giới hạn tần suất
theo tài khoản khách và theo IP.

```http
POST /api/v1/me/anonymous/upgrade/email/verify
Authorization: Bearer <guest token>

{ "code": "123456" }
```

→ một **phiên mới** cho cùng tài khoản đó, giờ là tài khoản thường
(`amr: ["pwd", "email_otp"]` khi có mật khẩu, `["email_otp"]` khi không). Giá trị
`tokenVersion` của tài khoản được tăng và mọi refresh token của tài khoản bị
thu hồi (trên mọi site), nên các phiên khách kết thúc — không phiên nào gia hạn
được thành tài khoản đã nâng cấp.

| Lỗi | Khi nào |
|---|---|
| `400 UPGRADE_CODE_INVALID` | Mã sai, hết hạn hoặc đã dùng — kể cả khi không mã nào được gửi. |
| `409 UPGRADE_REFUSED` | Trong lúc đó địa chỉ đã được tài khoản khác đăng ký. |
| `409 NOT_ANONYMOUS` | Tài khoản không phải tài khoản khách. |

### Bằng provider mạng xã hội

Dùng luồng liên kết bình thường từ phiên khách:
`POST /api/v1/me/identities/{provider}/link`, rồi
`POST /api/v1/me/identities/complete` (xem
[Social login](social-login.md)). Hoàn tất luồng này trên tài khoản khách sẽ
nâng cấp tài khoản tại chỗ:

- địa chỉ của provider chỉ trở thành địa chỉ của tài khoản khi provider đã
  xác minh nó (hoặc provider được cấu hình `trustEmail`);
- provider cấu hình `emailOptional` (không có địa chỉ, ví dụ Zalo) nâng cấp
  tài khoản mà không cần địa chỉ;
- địa chỉ chưa xác minh bị từ chối (`403 SOCIAL_EMAIL_UNVERIFIED`), thiếu địa
  chỉ cũng vậy (`422 SOCIAL_EMAIL_MISSING`);
- địa chỉ thuộc tài khoản khác → `409 UPGRADE_REFUSED`; danh tính đã liên
  kết với tài khoản khác → `409 IDENTITY_ALREADY_LINKED`. Cả hai đều để tài
  khoản khách nguyên vẹn (một transaction).

Phiên được xoay vòng như khi nâng cấp bằng email: `tokenVersion` được tăng, mọi
refresh token của tài khoản bị thu hồi, và câu trả lời mang theo một phiên mới
cho cùng tài khoản bên cạnh kết quả liên kết:
`{ status: "linked", identity, session: { token, refreshToken, refreshTokenExpiresAt, user } }`
(`amr: ["social"]`). Hãy chuyển client sang phiên đó.

## 5. Tham chiếu API

| Method & path | Xác thực | Mục đích |
|---|---|---|
| `POST /api/v1/auth/anonymous` | công khai, giới hạn tần suất | `{ captchaToken? }` → phiên của một tài khoản khách mới. |
| `GET /api/v1/me/anonymous` | phiên | `{ isAnonymous, expiresAt }`. |
| `POST /api/v1/me/anonymous/upgrade/email` | phiên khách | `{ email, password? }` → `202 { status: "code_sent", expiresIn }`. |
| `POST /api/v1/me/anonymous/upgrade/email/verify` | phiên khách | `{ code }` → phiên của tài khoản đã nâng cấp. |

SDK (`@lumibase/sdk`, plugin `auth()`): `signInAnonymously({ captchaToken? })`,
`anonymousStatus()`, `startAnonymousUpgrade({ email, password? })`,
`verifyAnonymousUpgrade(code)`; phương thức đăng nhập và verify sẽ nhận phiên
mới vào client.

## 6. Đa tenant và vận hành

- Setting, bộ đếm rate limit, mã nâng cấp đang chờ và membership là theo
  site; tài khoản nằm trong identity pool frontend của site.
- Job dọn dẹp (`runScheduledAnonymousCleanup`) chạy mỗi giờ trên cả hai
  runtime (Docker `node-cron`, Workers Cron Trigger) trên kết nối hệ thống:
  `lumibase_users` là bảng control-plane.
- Sự kiện audit: `anonymous_account_created`, `anonymous_account_upgraded`
  (`method: "password" | "email_otp" | "social"`) và
  `anonymous_upgrade_refused`. Sự kiện auth: `user.created`
  (`method: "anonymous"`) và `user.verified` khi nâng cấp.
