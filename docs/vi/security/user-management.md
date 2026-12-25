---
version: 47
lastUpdated: 2026-12-20T08:44:44.417Z
sourceLang: en
translatedFrom: en
sourceHash: a978be16891b01d5
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-20T08:44:44.417Z
codeVerifiedHash: a978be16891b01d5
codeVerifiedClaims: 220
---

# User Management Best Practices

> **Đối tượng:** operator và integrator đang nối một frontend công khai (ví
> dụ Next.js) tới một site LumiBase nơi khách truy cập đăng ký, đăng nhập và
> đọc nội dung — trong khi staff quản lý nội dung đó trong Studio.
>
> **TL;DR:** Một bảng `users` toàn cục duy nhất là ổn và đúng chủ đích. Thứ
> giữ cho nó an toàn là **ranh giới phân quyền giữa các realm**, không phải
> các bảng riêng biệt. Khách tự phục vụ nhận role `subscriber` đặc quyền tối
> thiểu (`appAccess: false`); staff chỉ được onboard qua invite với role
> Studio; session token mang một claim `aud` để một token frontend không bao
> giờ có thể chạm tới Studio. Xem **ADR-011** để có bản ghi quyết định.

---

## 1. Câu hỏi cốt lõi: bảng dùng chung vs. realm riêng biệt

Một câu hỏi thường gặp: *"Nếu khách frontend đăng ký vào chung một bảng với
admin thì không nguy hiểm sao?"*

Có hai cách hiểu:

| Cách diễn giải | Phán quyết |
|----------------|-----------|
| Cấp cho user tự đăng ký một **admin role** | ❌ Không bao giờ. Thảm họa. |
| Lưu họ trong **cùng bảng `users`**, role khác nhau | ✅ Ổn — *với điều kiện* phân tách realm nghiêm ngặt |

Rủi ro nằm ở **ranh giới phân quyền**, không phải ở bảng. LumiBase giữ một
kho định danh duy nhất và phân tách *realm* theo role + token audience. Lợi
ích của một kho duy nhất: một định danh con người duy nhất (một người có thể
là staff ở một site và là subscriber ở một site khác), auth đồng nhất, không
có sự trôi dạt do tài khoản trùng lặp.

### Tổng quan các realm

| Realm | Ai | Role | `appAccess` | Onboarding | Auth |
|-------|-----|------|-------------|------------|------|
| **Staff** | editor, admin, đồng đội | `administrator`, `member` | `true` | Invite-only (`POST /users/invite`) | CF Access JWT, hoặc password `/login` (Studio token) |
| **Frontend end-user** | khách công khai / subscriber | `subscriber` | `false` | Tự phục vụ công khai (`POST /auth/register`) | password `/login` (frontend token) |
| **Integration** | server-to-server (ISR, build) | n/a (API key) | theo policy đính kèm | Admin tạo API key | `Authorization: Bearer lbk_…` |
| **Organization key** | tự động hóa organization | `admin` cố định | kế thừa administrator tại site | Owner/admin tạo qua `/orgs/:orgId/keys` | `Authorization: Bearer lbo_…` |

---

## 2. Data model (kho định danh duy nhất)

```
users (global)                 ← one row per human identity
  ├─ id (nanoid), email, passwordHash?, status (active|invited|suspended)
  └─ isBootstrap
user_sites (membership N–N)     ← which sites + the PRIMARY role there
  └─ (userId, siteId) → roleId
roles (per site)                ← administrator | member | subscriber | custom
  └─ adminAccess, appAccess, systemKey
policies → permissions          ← what a role can actually do (Policy DSL, ADR-008)
organization_members (membership N–N)
  └─ (userId, organizationId) → owner | admin | billing | member
organizations → sites.organizationId
api_keys → site role/policy links OR fixed organization admin (scope=organization)
```

- Query thuộc site lọc theo `site_id`; query thuộc organization lọc theo `organization_id`. Postgres RLS là lớp phòng thủ chiều sâu khi `LUMIBASE_DB_RLS=enforce` (B130; mặc định tắt).
- **`subscriber`** là role frontend đặc quyền tối thiểu. Nó không cấp gì cho
  tới khi bạn gắn quyền đọc nội dung vào nó (ví dụ `articles::read WHERE
  status = 'published'`). Nó được tạo idempotent ở lần đăng ký đầu tiên
  (`ensureSubscriberRole`), nên các instance hiện có không cần backfill.

> ⚠️ **Không bao giờ gắn policy Studio/admin vào `subscriber`.** Toàn bộ mục
> đích của role đó là làm mặt sàn an toàn cho các đăng ký tự phục vụ.

---

## 2b. Chính sách định danh email (alias)

`users` là định danh toàn cục, nên câu hỏi "hai địa chỉ này có phải cùng một
tài khoản không?" là câu hỏi ở cấp instance. Trước #794 quy tắc duy nhất là
`lower(email)`: `test+a@gmail.com`, `test+b@gmail.com` và `t.est@gmail.com` là
ba tài khoản cùng nhận thư vào một hộp thư. Giờ policy được chọn tường minh, ở
hai tầng — và một site chỉ có thể **chặt hơn** instance:

| Mode của instance | Site `strict` | Kết quả |
|---|---|---|
| `exact` (mặc định) | tắt (mặc định) | Hành vi trước #794: mỗi địa chỉ khác nhau là một tài khoản riêng |
| `exact` | bật | Alias vẫn tồn tại toàn cục, nhưng site chỉ nhận một membership cho mỗi hộp thư gốc |
| `root` | bất kỳ | Một hộp thư gốc = một tài khoản trên toàn instance; cờ của site không có tác dụng |

Hộp thư gốc: `+tag` bị bỏ khỏi phần local trên mọi domain (giữ `+` ở đầu);
với Gmail phần local còn bỏ dấu chấm và `googlemail.com` quy về `gmail.com`.

> **Đây là một policy, không phải bảo đảm về việc giao thư.** Sub-addressing
> (`+tag`) là quy ước của từng nhà cung cấp. Trên domain không hỗ trợ nó,
> `a+b@example.com` có thể là hộp thư khác với `a@example.com`, nhưng mode
> `root` (hoặc site strict) vẫn coi chúng là một định danh — nên các chủ hộp thư
> đó tranh nhau một tài khoản hoặc một membership. Chỉ chọn `root` / strict khi
> chấp nhận được đánh đổi này với tập người dùng của mình; mode mặc định `exact`
> không bao giờ áp dụng nó.

Quy tắc nằm ở hai nơi, `emailRoot()`
(`apps/cms/src/modules/email-identity/normalize.ts`) và hàm SQL
`lumibase_email_root()` (migration `0027`); một integration test ghim cả hai
vào cùng một danh sách fixture. Cả hai bắt đầu từ cùng một normaliser — trim
các ký tự whitespace mà JS `trim()` loại bỏ, rồi chuyển chữ thường — trong
`normalizeEmail()` và trong `lumibase_email_normalize()` (migration `0041`),
cũng là khoá tài khoản ở mode `exact`. SCIM trim `userName` và từ chối giá trị
không phải địa chỉ email. Trigger database ghi `users.email_canonical` /
`users.email_root` và `user_sites.identity_key`, nên mọi writer — register,
invite, SCIM, setup, seed — đều gán khoá giống nhau, và unique index (không
phải kiểm-tra-rồi-chèn) bảo đảm kết quả.

**Chọn và thay đổi.** Mode của instance được chọn trong Setup Wizard (bước
Security, hoặc bước review của quick setup); instance hiện có được backfill
thành `exact`, nên nâng cấp không thay đổi gì. Về sau chỉ bootstrap admin đổi
được (`PUT /api/v1/admin/email-identity/instance`); site admin bật/tắt strict
cho site của mình (`PUT /api/v1/admin/email-identity/site`). Siết chặt sẽ kiểm
tra trước và từ chối bằng `409 IDENTITY_COLLISION` kèm danh sách tài khoản xung
đột — gộp hoặc đổi địa chỉ các tài khoản đó rồi thử lại. Nới lỏng luôn thành
công. Cả hai nhận `dryRun: true`, và mọi thay đổi được áp dụng đều có audit log.

**Quyết định.**

- **Dưới `root`, đăng nhập bằng alias nào cũng được.** `POST /auth/login` (và
  forgot-password / resend-verification) resolve địa chỉ được gõ về tài khoản
  theo hộp thư gốc, nên `test+anything@gmail.com` đăng nhập vào tài khoản
  `test@gmail.com` bằng mật khẩu của tài khoản đó. Đây là hệ quả của "một hộp
  thư = một tài khoản": mọi alias đều giao thư vào cùng inbox, nên không cấp
  thêm quyền nào mà chủ hộp thư chưa có.
- **Lockout theo từng hàng tài khoản, không theo địa chỉ được gõ.** Lần thất
  bại được đếm theo địa chỉ đã lưu của tài khoản được resolve và khoá được đặt
  lên chính hàng đó theo khoá chính; bước pre-check đọc khoá qua cùng phép
  resolve. Xoay vòng alias không reset bộ đếm và không né được khoá. Lần thử với
  địa chỉ không khớp tài khoản nào vẫn được đếm theo địa chỉ được gõ (và theo
  IP) như trước.
- **Chống dò tài khoản (anti-enumeration) không đổi.** `/register` trả cùng
  `202` chung dù địa chỉ, một alias của nó, hay một alias trên site strict đã
  tồn tại; tài khoản và membership được commit trong một transaction, nên
  membership bị từ chối không bao giờ để lại tài khoản mồ côi.
- **Membership bị từ chối là lỗi, không bao giờ là thành công âm thầm.** Mọi
  writer của `user_sites` đặt `(user_id, site_id)` làm conflict target, nên
  "đã là thành viên" vẫn là no-op, còn alias của một thành viên hiện có trên
  site strict thì lộ ra thành lỗi: setup trả `409 EMAIL_IDENTITY_CONFLICT`.
  (SCIM `POST /Groups` không còn ghi membership nào: mọi thành viên phải đã là
  người dùng của site của token, nếu không sẽ trả `400 invalidValue`.)
- **SSO JIT không bao giờ liên kết theo email.** Một lần đăng nhập external-JWT
  có claim email xung đột với tài khoản khác (alias dưới `root`, hoặc alias của
  một thành viên trên site strict) bị từ chối với `403` — log server và dòng
  audit `external_auth_denied` ghi `EMAIL_IDENTITY_CONFLICT` — thay vì lỗi 500.
  Tài khoản hiện có không được liên kết: claim email từ IdP không chứng minh
  quyền kiểm soát hộp thư đó. Tài khoản JIT và membership của nó được commit
  trong một transaction.
- **Strict áp dụng cả cho quyền kế thừa từ organization.** Owner hoặc admin
  của organization vào được các site của organization mà không cần dòng
  `user_sites`. Trên site strict, role kế thừa đó bị bỏ khi một alias khác của
  cùng hộp thư gốc đang giữ chỗ của site: alias là thành viên site, hoặc, nếu
  không có alias nào là thành viên, alias được tạo sớm nhất có role owner/admin
  trong organization.

Có thể liên kết nhiều định danh ngoài vào một tài khoản qua bảng
`lumibase_user_identities` (mỗi cặp `(issuer, subject)` một dòng). Thành viên
dùng bảng này cho đăng nhập mạng xã hội — xem [Social login](./social-login.md);
việc tự động liên kết ở đó chỉ xảy ra khi provider khẳng định email đã được
xác minh, và việc so khớp email theo chế độ ở trên.

---

## 2c. Identity pools (tách các tập người dùng cuối)

Mặc định một instance chỉ có một tập người dùng: mỗi địa chỉ một tài khoản,
dùng chung cho mọi site người đó tham gia. **Identity pools** (#1202,
amendment của ADR-011) cho phép một site giữ người dùng cuối của mình tách
riêng. Khi có pool, cùng một địa chỉ có thể đăng ký độc lập trên hai site,
thành hai tài khoản với hai mật khẩu.

```
identity_pools                  ← '__default__' (created by migration 0080) + one per population
  └─ id, name, policy (password / lockout / session overrides, stricter only)
users.pool_id      NOT NULL     ← the account's pool; never changes
sites.end_user_pool_id          ← NULL = the default pool (behaviour as before)
```

- **Tính duy nhất theo pool.** `email`, email chuẩn hoá (§2b), `external_id`
  và `(issuer, subject)` của định danh mạng xã hội là duy nhất bên trong một
  pool. Staff luôn ở pool mặc định, nên tài khoản staff và một người dùng cuối
  có thể dùng chung một địa chỉ. Trên site strict (§2b) chúng là hai identity
  key khác nhau.
- **Realm trước, tài khoản sau.** Các route public auth (`/auth/login`,
  `/auth/register`, `/auth/forgot-password`, `/auth/reset-password`,
  `/auth/resend-verification`, mã và link không mật khẩu, passkey, đăng nhập
  mạng xã hội) nhận một `realm` tuỳ chọn, là `"studio"` hoặc `"frontend"`.
  Trên site **có** pool, `studio` đọc pool mặc định (staff), còn `frontend`
  hoặc không có realm thì đọc pool của site. Trên site **không có** pool,
  realm bị bỏ qua và mọi thứ hoạt động như trước. Studio luôn gửi
  `realm: "studio"`. Một ngoại lệ: `/auth/register` bỏ qua `realm` ở mọi
  nơi và luôn tạo người dùng cuối (vào pool của site trên site có pool), nên
  đăng ký công khai không bao giờ tạo được tài khoản ở pool staff. Đăng nhập
  passkey của Studio thử lại một lần không kèm `realm` khi CMS cũ trả
  `400 VALIDATION` cho `realm: "studio"`.
- **Người dùng cuối vẫn là người dùng cuối.** Tài khoản ngoài pool mặc định
  luôn nhận audience `frontend` và chỉ role của nó trên site đó. Nó không
  bao giờ thừa hưởng role tổ chức hay quyền bootstrap, và đăng nhập passkey
  vào Studio từ chối nó.
- **Tài khoản trong pool không bao giờ là staff.** Pool của tài khoản được
  mời hoặc đến từ external issuer đi theo role của nó: role có quyền Studio
  (hoặc không có role) là staff ở pool mặc định, nên issuer ánh xạ tới role
  Studio sẽ khớp tài khoản staff hiện có theo `external_id` thay vì tạo tài
  khoản thứ hai; chỉ role không có quyền Studio mới đưa tài khoản vào pool
  của site. Gán role Studio cho tài khoản trong pool (`PATCH /users/:id`,
  `POST /roles/:id/users`, công cụ access của AI, access import) hoặc bật
  quyền Studio cho role mà tài khoản trong pool đang giữ (`PATCH /roles/:id`)
  đều bị từ chối với `409 POOLED_ACCOUNT_STUDIO_ROLE`.
- **Token gắn với pool.** Token xác minh email, đặt lại mật khẩu, thử thách
  MFA và link đăng nhập không mật khẩu mang claim `poolId` khi nằm ngoài pool
  mặc định. Chúng bị từ chối với tài khoản của pool khác, và chỉ được phát
  cho thành viên của site đang yêu cầu. Token của pool mặc định không đổi.
- **Khoá tài khoản theo pool.** Lần thử thất bại ngoài pool mặc định được
  đếm dưới một key có tiền tố pool, nên khoá một địa chỉ ở pool này không
  khoá cùng địa chỉ đó ở pool khác.
- **Database thực thi membership.** Một user chỉ được tham gia site khi user
  ở pool mặc định hoặc ở pool của site. `users.pool_id` không thể thay đổi,
  và pool của site không thể đổi khi còn thành viên là người dùng cuối của
  pool khác. Cả ba đều raise `23514`.

### Policy theo pool

`policy` của một pool có thể ghi đè policy mật khẩu (`minLength`,
`requireLowercase`, `requireUppercase`, `requireDigit`, `requireSpecial`,
`minStrength`, `breachCheck`), khoá tài khoản (`userMaxFailedAttempts`,
`userLockoutDurationSeconds`) và thời hạn phiên (`accessTtlSeconds`,
`refreshTtlSeconds`). Nó được gộp với policy của instance bằng cách lấy giá
trị **chặt hơn** của từng quy tắc, nên một pool có thể nâng mức sàn nhưng
không bao giờ hạ được. Pool mặc định không có ghi đè: quy tắc của nó chính là
policy của instance. `GET /auth/password-policy` trên site có pool trả về
quy tắc đã gộp (`?realm=studio` trả về quy tắc của instance). Vì câu trả lời
khác nhau theo site, nó được gửi với `Cache-Control: private, max-age=60` và
`Vary: X-Lumi-Site`, nên cache dùng chung không bao giờ trả quy tắc của site
này cho site khác.

### Quản lý pool

Chỉ bootstrap admin (`/api/v1/admin/identity-pools`):

| Method | Path | Ghi chú |
|--------|------|---------|
| `GET` | `/admin/identity-pools` | Liệt kê pool; pool mặc định có `isDefault: true` |
| `POST` | `/admin/identity-pools` | `{ name, policy? }` → `201` |
| `PATCH` | `/admin/identity-pools/:id` | `{ name?, policy? }`; đặt policy cho pool mặc định → `409 DEFAULT_POOL_POLICY` |
| `PUT` | `/admin/identity-pools/sites/:siteId` | `{ poolId \| null }`; `409 POOL_IN_USE` khi site còn người dùng cuối của pool khác; `409 SITE_HAS_END_USERS` (kèm `members`) khi gán pool cho site đã có người dùng cuối ở pool mặc định; `403 LIMIT_EXCEEDED` khi quyền lợi của bản triển khai không gồm `identity.enabled` |

Mỗi thay đổi đều được audit (`identity_pool_created`, `identity_pool_updated`,
`site_identity_pool_changed`). Pool ở cấp instance, giống `users`, và không có
RLS policy.

**Gán pool cho site trước khi site có người dùng cuối.** Tài khoản không bao
giờ chuyển pool, nên site mà thành viên ở pool mặc định có người dùng cuối
(role không có quyền Studio, hoặc không có role) bị từ chối gán pool với
`409 SITE_HAS_END_USERS` kèm số lượng: họ sẽ không đăng nhập được vào site đó
nữa. Thành viên staff (role Studio) không bị tính. Hiện chưa có đường migrate
cho người dùng cuối đã có.

**Chỉ tạo pool sau khi mọi instance đã chạy phiên bản này.** Migration `0080`
giữ nguyên tên unique index, nên instance của phiên bản trước vẫn trả `409`
cho địa chỉ đã dùng trong lúc rolling upgrade. Nhưng nó không biết về pool:
nó đọc tài khoản chỉ theo địa chỉ. Không có gì ghi lại phiên bản app nào còn
chạy, nên admin API không thể từ chối thay bạn; hãy hoàn tất rollout trước
khi tạo pool hoặc gán pool cho site.

Các tra cứu cố ý giữ ở pool mặc định: Cloudflare Access và principal chỉ có
external id (identity provider của staff), khôi phục bootstrap, setup và
membership tổ chức. Các định danh đó luôn là staff.

---

## 3. Các phương thức xác thực

`withAuth` (`apps/cms/src/middleware/auth.ts`) thử, theo thứ tự:

1. **Dev token** (`Bearer dev:<email>:<role>`) — chỉ dùng cho dev cục bộ,
   được gate ba lớp.
2. **Cloudflare Access JWT** (header `cf-access-jwt-assertion`) — luồng
   **staff/Studio** chính trong production.
3. **API key** (`Authorization: Bearer lbk_…`) — integration principal.
4. **Custom JWT** (`Authorization: Bearer <HS256>`) — phát bởi
   `POST /auth/login` cho cả staff (khi không dùng CF Access) và subscriber
   frontend.

### Token audiences (`aud`)

Custom JWT mang một claim `aud` được ghim tại thời điểm ký
(`services/auth/token-audience.ts`):

| `aud` | Ý nghĩa | Chạm được Studio? | Access TTL | Refresh TTL |
|-------|---------|-------------------|-----------|-------------|
| `studio` | bootstrap admin hoặc một role có `appAccess` | ✅ (vẫn phụ thuộc `appAccess`/TFA) | `12h` (`STUDIO_SESSION_TTL`) | `30d` (`STUDIO_REFRESH_TTL`) |
| `frontend` | subscriber / role không có appAccess | ❌ **bị `withStudioAccess` từ chối cứng** | `15m` (`FRONTEND_SESSION_TTL`) | `90d` (`FRONTEND_REFRESH_TTL`) |
| `email-verify` | token link đăng ký dùng một lần | n/a (không phải session token) | 24h (link) | — |
| `password-reset` | token link đặt lại mật khẩu dùng một lần | n/a (không phải session token) | 1h (link) | — |
| `mfa-challenge` | token step-up dùng một lần, giữa mật khẩu và TOTP (§4f) | n/a (không phải session token) | 5m | — |

**TTL theo từng realm** (`sessionTtlFor` / `refreshTtlFor`): hai realm không
dùng chung một vòng đời. Access JWT là credential làm việc; refresh token
(§4d) âm thầm gia hạn nó cho tới chân trời refresh, và chính refresh token
giữ cho user luôn đăng nhập. Access token của subscriber sống `15m`: một
dịch vụ kiểm token cục bộ từ JWKS không thấy việc đăng xuất hay một session
bị thu hồi cho tới khi token hết hạn, nên đây là thời gian để một lần đăng
xuất lan tới mọi API. Subscriber vẫn đăng nhập suốt chân trời refresh `90d`
như trước.

Các giá trị override chấp nhận một duration gọn (`15m`, `12h`) hoặc một số
giây. `FRONTEND_SESSION_TTL` phải nằm trong khoảng `60` giây tới `30d`: server
Node từ chối khởi động với `Invalid session configuration` nêu rõ giá trị, còn
một bản triển khai Workers (không có bước khởi động) ghi log cùng thông báo đó
và dùng `15m`. Một `STUDIO_SESSION_TTL` sai định dạng rơi về `12h`.

**Nâng cấp từ v2.5 trở về trước**, khi mặc định của frontend là `30d`: các
access token đã phát giữ nguyên `exp` của chúng và còn hiệu lực tới khi hết
hạn, nên không ai bị đăng xuất vì lần nâng cấp; mọi token phát sau đó sống
`15m` và được refresh token gia hạn. Để giữ hành vi cũ, đặt
`FRONTEND_SESSION_TTL=30d`. `accessTtlSeconds` của một identity pool (§2c) chỉ
có thể rút ngắn vòng đời, nên một giá trị pool trên `900` không còn tác dụng
với mặc định mới.

Bức tường audience là **defense-in-depth**: kể cả khi một role bị cấu hình
sai để cấp `appAccess`, một token `frontend` vẫn bị từ chối trước khi bundle
policy được tra cứu.

Bản thân việc đăng nhập là dùng chung, nên một tài khoản không có `appAccess`
vẫn nhận được phiên. Khi request đầu tiên của Studio trả về `403 APP_ACCESS_DENIED`,
Studio mở trang **No access to Studio** (`/no-access`, nằm dưới admin path nếu
có), giải thích lý do từ chối và cho phép đăng xuất.

**Chữ ký.** Mặc định token phiên dùng HS256 với `JWT_SECRET`. Một deployment
có thể ký chúng bằng cặp khoá ES256, để dịch vụ khác kiểm được qua
`/.well-known/jwks.json`; xem
[Khoá ký token](../operations/token-signing-keys.md). Các token một mục đích
trong bảng vẫn dùng HS256.

---

## 4. Luồng tự đăng ký (khách frontend)

```
Visitor (Next.js)            CMS                              Email
     │  POST /auth/register   │                                 │
     │ {email,password,name}  │  rate-limit per IP (cache)       │
     │───────────────────────▶│  create user status=invited     │
     │                        │  bind subscriber role (server)   │
     │                        │  sign email-verify JWT ──────────▶ verification link
     │   202 (generic)        │  audit: user_registered          │
     │◀───────────────────────│                                 │
     │                                                          │
     │  click link → frontend reads ?token=…                    │
     │  POST /auth/verify-email {token}                         │
     │───────────────────────▶│  verify JWT, status→active       │
     │   {status:'verified'}  │  audit: email_verified           │
     │◀───────────────────────│                                 │
     │  POST /auth/login {email,password}                       │
     │───────────────────────▶│  LoginGuard + anomaly checks     │
     │  {token (aud=frontend)} │  status must be 'active'         │
     │◀───────────────────────│                                 │
     │  GET /items/articles  (Authorization: Bearer <token>)    │
```

### Endpoints

| Endpoint | Auth | Ghi chú |
|----------|------|-------|
| `POST /api/v1/auth/register` | public | Tạo `subscriber`, `status=invited`. Rate-limit theo IP. Trả về `202` chung (không enumeration). Site đặt `auth.registration` là `{ "enabled": false }` sẽ trả `403 REGISTRATION_DISABLED` trước mọi xử lý khác (#994). |
| `POST /api/v1/auth/verify-email` | public | Body `{token}` (hoặc `?token=`). Lật `invited`→`active`. Idempotent (`already_verified`). |
| `POST /api/v1/auth/login` | public | Phát JWT `frontend`/`studio`. Bị gate bởi `status='active'`, LoginGuard, bộ dò bất thường. |
| `POST /api/v1/auth/resend-verification` | public | Body `{email}`. Rate-limit theo IP. `202` chung; chỉ gửi lại link kích hoạt cho một tài khoản dựa-trên-mật-khẩu chưa active và có quyền truy cập site gửi request (khôi phục khi mất email). |
| `POST /api/v1/auth/forgot-password` | public | Body `{email}`. Rate-limit theo IP. `202` chung (không enumeration); chỉ gửi link reset cho một tài khoản active, dựa-trên-mật-khẩu và có quyền truy cập site gửi request (cùng quy tắc với `/login`). Xem [Link reset đi qua đâu](#link-reset-đi-qua-đâu). |
| `POST /api/v1/auth/reset-password` | public | Body `{token,password}`. Tiêu thụ một token `password-reset` stateless (TTL 1h), kiểm tra lại quyền truy cập site, đặt hash mật khẩu mới, và revoke tất cả refresh token trên mọi site. |
| `POST /api/v1/auth/accept-invite` | public | Body `{token,password,firstName?,lastName?}`. Tiêu thụ token `invite-accept` trong email mời (TTL 7 ngày), đặt mật khẩu đầu tiên và lật người được mời đang chờ `invited`→`active` trong một lệnh update có điều kiện (dùng một lần). Không bao giờ khớp tài khoản tự đăng ký hoặc tài khoản đã active. Trả về admin path để Studio dẫn sang trang đăng nhập. |
| `POST /api/v1/auth/site-invite` | public | Body `{token,action}` với `action` là `preview` hoặc `accept`. Tiêu thụ token `site-join` (TTL 7 ngày) mà một tài khoản đã có nhận được khi một site mời nó. `preview` trả `{siteName,email}` và không thay đổi gì; `accept` thêm tài khoản vào site với role được mời (bỏ role nếu nó không còn thuộc site). Chấp nhận lần nữa không làm gì; một lần gỡ khỏi site được ghi nhận sau khi link được tạo sẽ vô hiệu hóa link. |
| `POST /api/v1/auth/refresh` | public | Xoay refresh token được trình ra (cookie hoặc body `{refreshToken}`) → access JWT mới + refresh token đã xoay. Việc dùng lại một token đã revoke sẽ revoke toàn bộ family. |
| `POST /api/v1/auth/logout` | public | Revoke family của refresh token được trình ra và xóa cookie. Idempotent. |

**Băm mật khẩu (#994, B230).** Mật khẩu mới được băm bằng scheme do
`PASSWORD_HASH_SCHEME` chọn:

- `scrypt` (mặc định trên Node/Docker): memory-hard, N=2^15, r=8, p=3
  (32 MiB cho mỗi hash, mức tối thiểu của OWASP), lưu dạng
  `scrypt$N$r$p$salt$hash`. Node tính nó bằng mã native.
- `pbkdf2` (mặc định trên Cloudflare Workers): PBKDF2-SHA256, 100.000 vòng,
  nâng bằng `PASSWORD_PBKDF2_ITERATIONS` (100.000–2.000.000). Trên Workers, hash
  PBKDF2 *mới* giữ ở 100.000 vì Web Crypto từ chối mức cao hơn.

Một lần đăng nhập thành công sẽ băm lại mật khẩu đang lưu bằng scheme khác hoặc
chi phí thấp hơn mục tiêu, nên các hash PBKDF2 hiện có chuyển dần sang scrypt
khi user đăng nhập. Nhánh "email không tồn tại" dùng một hash giả cùng scheme và
chi phí, để thời gian đăng nhập không lộ email nào có thật.

Mọi hash đã lưu đều xác minh được trên mọi runtime, nên chuyển database từ
Docker sang Workers không khoá ai. Workers xác minh hash scrypt và hash PBKDF2
trên 100.000 vòng bằng JavaScript thay vì Web Crypto, tốn khoảng 300 ms (scrypt)
tới 1 s (PBKDF2 ở 600.000 vòng) CPU cho mỗi lần đăng nhập. Trên gói Workers có
giới hạn CPU chặt, hãy giữ `PASSWORD_HASH_SCHEME=pbkdf2` ngay từ đầu, hoặc chấp
nhận rằng lần đăng nhập của user được băm ở nơi khác cần mức CPU đó. Chỉ đặt
`PASSWORD_HASH_SCHEME=scrypt` trên Workers khi gói của bạn có giới hạn CPU đủ
cho nó.
| `POST /api/v1/me/change-password` | bearer | Body `{currentPassword,newPassword}`. Xác minh mật khẩu hiện tại, đặt hash mới, revoke tất cả refresh token. |
| `GET /api/v1/me/sessions` | bearer | Các session đang hoạt động của caller (refresh token còn sống), đã redact. |
| `DELETE /api/v1/me/sessions/:id` | bearer | Revoke một trong các session của chính caller (`:id` = `sessionId`); có hiệu lực ngay. |
| `DELETE /api/v1/me/sessions` | bearer | Revoke TẤT CẢ session của caller (logout mọi nơi); `?scope=others` giữ lại session hiện tại. |
| `GET /api/v1/me/delete` | bearer | Preflight xoá tài khoản: `{email,password,secondFactors,recoveryCodes,blockers,reauthAvailable}`. |
| `POST /api/v1/me/delete/passkey-options` | bearer | Bắt đầu một ceremony passkey step-up gắn với caller (dùng khi xoá tài khoản). |
| `POST /api/v1/me/delete` | bearer | Body `{confirmEmail,password?,code?,recoveryCode?,passkey?}`. Soft delete tài khoản của caller (§4e). |
| `GET /api/v1/auth/me` | bearer | Principal hiện tại kèm `isFrontendUser`. |

### Guardrail được nướng sẵn vào

1. **Role do server quyết định** — body của request không thể chọn role.
2. **Xác minh email** — chưa active cho tới khi verify; JWT `email-verify`
   stateless (24h), không bảng token, dùng một lần qua chuyển trạng thái.
3. **Rate limit theo IP** — `DEFAULT_REGISTRATION_RATE_LIMIT` (5/giờ),
   best-effort, fail open khi cache gặp sự cố.
4. **Chống liệt kê** — `202` giống hệt nhau bất kể email có tồn tại hay không;
   chỉ hash mật khẩu trên đường dẫn email-mới.

### Cấu hình bắt buộc

| Env | Mục đích |
|-----|---------|
| `JWT_SECRET` | Ký Custom JWT **và** token email-verify/reset. Bắt buộc. |
| `STUDIO_SESSION_TTL`, `FRONTEND_SESSION_TTL` | TTL access-token theo từng realm, tùy chọn (mặc định `12h` / `15m`; `FRONTEND_SESSION_TTL` nhận từ `60` giây tới `30d`). |
| `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` | Cửa sổ ân hạn refresh của realm `frontend`, tùy chọn, số giây nguyên `0`–`60` (mặc định `10`, `0` = tắt; xem §4d). |
| `STUDIO_REFRESH_REUSE_GRACE_SECONDS` | Cửa sổ ân hạn refresh của realm `studio` (nhân viên), tùy chọn, số giây nguyên `0`–`60` (mặc định `0` = tắt: nhân viên giữ phát hiện dùng lại nghiêm ngặt; xem §4d). |
| `STUDIO_REFRESH_TTL`, `FRONTEND_REFRESH_TTL` | TTL refresh-token / chân trời đăng nhập theo từng realm, tùy chọn (mặc định `30d` / `90d`). |
| `REFRESH_COOKIE_SAMESITE`, `REFRESH_COOKIE_DOMAIN`, `REFRESH_COOKIE_SECURE` | Thuộc tính refresh-cookie cross-domain, tùy chọn (xem §4d). |
| `LUMIBASE_SMTP_URL`, `LUMIBASE_MAIL_FROM` | Email xác minh gửi đi. Thiếu nó, user vẫn ở `invited` (không link nào được gửi). |
| `CORS_ALLOWED_ORIGINS` | Phải bao gồm origin Next.js của bạn. |
| site `siteUrl` | Dựng link `…/verify-email?token=` trong email, trừ khi bật `auth.hostedPages` (§4h). |

---

## 4b. Cấp cho subscriber quyền đọc nội dung

Một subscriber vừa đăng ký có thể đăng nhập nhưng **không thấy gì** — role
`subscriber` trống theo thiết kế. Cấp quyền đọc nội dung một cách tường minh
(chỉ admin, `requireSiteAdmin`):

```
# Subscribers can read PUBLISHED articles (default publishedOnly=true)
POST /api/v1/users/subscriber-access
  { "collection": "articles" }

# All rows, only some fields:
POST /api/v1/users/subscriber-access
  { "collection": "pages", "publishedOnly": false, "fields": ["title","body"] }

GET    /api/v1/users/subscriber-access            # list current grants
DELETE /api/v1/users/subscriber-access/articles   # revoke
```

Việc này gắn quyền `read` (Policy DSL) vào một policy `subscriber` dùng chung
được bind với role — `publishedOnly: true` biên dịch thành bộ lọc cấp hàng
`{ status: { _eq: 'published' } }`. Các cấp quyền có hiệu lực trong khoảng
~60s đối với các subscriber đã xác thực từ trước (TTL cache bundle của
PermissionService).

> Dùng cách này thay vì sửa tay policy trong Studio khi bạn chỉ muốn
> "subscriber có thể đọc X đã publish" — đó là primitive tối thiểu, có audit.

### Email templates

Các email verification, resend, và reset render một template DB của site khi
có một template tồn tại (và được bật), nếu không thì dùng một fallback inline
tích hợp sẵn — nhờ vậy các luồng hoạt động ngay từ đầu. Để tùy biến, thêm một
email template đã bật với key:

| Key | Được dùng bởi | Vars |
| --- | --- | --- |
| `email_verification` | register + resend-verification | `email`, `siteName`, `siteUrl`, `verifyUrl`, `token` |
| `password_reset` | forgot-password | `email`, `siteName`, `siteUrl`, `resetUrl`, `token` |

`verifyUrl`/`resetUrl` rỗng khi site không có `siteUrl`; nếu không thì link là
`${siteUrl}/verify-email?token=…` / `${siteUrl}/reset-password?token=…`.

## 4c. Quên / đặt lại mật khẩu (người dùng cuối)

Khôi phục mật khẩu tự phục vụ (khác với khôi phục bằng backup-code của admin
trong Setup Wizard):

```
POST /auth/forgot-password { email }      → generic 202; emails a 1h reset link
   (link → frontend /reset-password?token=…)
POST /auth/reset-password  { token, password }  → sets new password hash
```

Token reset là một JWT `password-reset` stateless (cùng khuôn với xác minh
email). Đánh đổi: không revoke được theo từng token và link giữ hiệu lực cho
tới hết TTL 1h; rotate `JWT_SECRET` để vô hiệu hóa tất cả các link còn treo.
Một lần reset thành công **revoke tất cả refresh token** của user trên mọi
site (mật khẩu là toàn cục), nên các
session hiện có không thể được âm thầm gia hạn nữa (bất kỳ access JWT nào còn
hợp lệ chỉ sống sót cho tới khi hết TTL ngắn của nó).

### Link reset đi qua đâu

Mật khẩu mở được mọi site mà tài khoản thuộc về, nhưng URL của site và template
`password_reset` lại do admin của site đó chỉnh sửa. Vì vậy link phụ thuộc vào
phạm vi của tài khoản:

| Tài khoản | Link |
| --- | --- |
| Không có quyền truy cập site gửi request | Không gửi email; vẫn trả `202` chung |
| Chỉ thuộc site gửi request | Link của site: `${siteUrl}/reset-password?token=…`, template của site |
| Còn thuộc site khác, nằm trong một tổ chức, hoặc là bootstrap admin | Link của instance: trang Studio `${LUMIBASE_STUDIO_URL}/reset-password` (hoặc `${LUMIBASE_PUBLIC_URL}/reset-password`), email tích hợp sẵn |

**Hãy đặt `LUMIBASE_STUDIO_URL`** là origin phục vụ Studio khi nó khác origin của
API; nếu Studio và API dùng chung một origin thì chỉ cần `LUMIBASE_PUBLIC_URL`. Nếu
không có biến nào, các tài khoản ở dòng cuối không nhận được email reset và server
ghi một cảnh báo. Link không bao giờ được dựng từ `Host` hay `Origin` của request.

## 4d. Gia hạn session âm thầm (refresh tokens)

Access JWT (`12h`/`15m`) là một credential làm việc ngắn; một **refresh
token** xoay vòng, được server theo dõi sẽ gia hạn nó mà không cần nhập lại
credential, lên tới chân trời refresh của realm (mặc định `studio` 30d /
`frontend` 90d, env `STUDIO_REFRESH_TTL` / `FRONTEND_REFRESH_TTL`).

```
POST /auth/login    → { token, refreshToken, refreshTokenExpiresAt }  (+ httpOnly cookie)
POST /auth/refresh  → { token, refreshToken, refreshTokenExpiresAt }  (rotates; cookie or body)
POST /auth/logout   → revokes the family + clears the cookie
```

Mô hình bảo mật (`services/auth/refresh-token.ts`, bảng
`lumibase_refresh_tokens`):

- **Hash khi lưu trữ (at rest)** — chỉ `sha256(plaintext)` được lưu; plaintext
  được trả về một lần cho mỗi lần login/refresh.
- **Xoay vòng (rotation)** — mỗi lần refresh revoke hàng được trình ra và phát
  một kế nhiệm trong cùng `familyId` (dùng một lần).
- **Phát hiện dùng lại** — trình ra một token đã bị revoke (tín hiệu bị đánh
  cắp) sẽ revoke toàn bộ family, buộc phải đăng nhập lại.
- **Cửa sổ ân hạn** — với access token `15m`, hai tab hoặc hai instance
  serverless thường refresh cùng lúc bằng cùng một token. Một token `frontend`
  vừa xoay chưa tới `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` giây (mặc định `10`, `0` để tắt, tối
  đa `60`) mà được trình ra lần nữa sẽ nhận **cùng** refresh token kế nhiệm mà
  bên gọi đầu tiên đã nhận, kèm một access token cho cùng session, thay vì bị
  revoke family. Mọi điều kiện phải đúng: token bị thu hồi do xoay vòng (không
  phải do đăng xuất), kế nhiệm thuộc cùng family và chưa được dùng hay bị
  revoke, request mang cùng `User-Agent` mà kế nhiệm được phát cho, và ân hạn
  chưa được dùng — nó chỉ được cấp **một lần cho mỗi lần xoay** (cột
  `grace_used_at`, migration `0083`). Mọi trường hợp khác là dùng lại, y như
  trước. Cửa sổ được đo bằng đồng hồ của database, nên lệch giờ giữa các
  instance ứng dụng không làm xê dịch nó. Một lần đăng xuất hay revoke đang
  diễn ra luôn thắng: dòng kế nhiệm
  bị khoá trước khi trả lời, nên không bao giờ trả ra một kế nhiệm đã bị
  revoke. Realm `studio` (nhân viên) giữ phát hiện dùng lại nghiêm ngặt trừ
  khi bật `STUDIO_REFRESH_REUSE_GRACE_SECONDS`. Secret của kế nhiệm được dẫn
  xuất từ token được trình ra bằng HMAC-SHA256 với một khoá con theo mục đích
  của `JWT_SECRET` (`HMAC(JWT_SECRET, "lumibase:refresh-successor:v1")`), nên
  có thể trả lại mà không cần lưu plaintext. Đổi `JWT_SECRET` chỉ ảnh hưởng
  các lần xoay trong vài giây trước khi đổi: trình lại token của chúng bị coi
  là dùng lại. `User-Agent` không phải bí mật: ai giữ một token vừa xoay vài
  giây trước và gửi cùng `User-Agent` cũng nhận được kế nhiệm, một lần. Đó là
  cái giá của cửa sổ; đặt `0` ở nơi không bao giờ có refresh kép. Mọi câu trả
  lời ân hạn đều được ghi lại: một dòng audit `refresh_grace_used` và sự kiện
  auth `session.refresh_grace`, với id người dùng và id phiên, realm, tuổi của
  lần xoay tính bằng ms và một hash có khoá theo từng site của `User-Agent` —
  không token, không IP, không `User-Agent` gốc.
- **Realm không bao giờ mở rộng** — mỗi lần gia hạn đều tính lại role và realm,
  nên một role bị hạ khỏi Studio sẽ gia hạn thành `frontend`. Chiều ngược lại
  bị từ chối: một family `frontend` (đăng nhập social, mã qua email, magic link,
  passkey của site — không luồng nào yêu cầu yếu tố thứ hai của staff) mà tài
  khoản giờ có quyền vào Studio ở site đó sẽ bị revoke với
  `401 SIGN_IN_REQUIRED`, và người dùng đăng nhập lại qua `/auth/login`.

**Transport — cả hai:** token được đặt như một cookie `httpOnly` (scope theo
path `/api/v1/auth`) **và** được trả về trong body. Cookie hợp với ứng dụng
trình duyệt; giá trị trong body hợp với SPA/SDK cross-origin nơi cookie có thể
bị bỏ.

Thuộc tính cookie có thể cấu hình qua env cho các thiết lập cross-domain
(`refreshCookieSettings`):

| Env | Mặc định | Ghi chú |
| --- | --- | --- |
| `REFRESH_COOKIE_SAMESITE` | `Lax` | Đặt `None` khi frontend nằm trên một **site khác** với API (cross-site). `None` buộc `Secure`. `Strict` cũng được chấp nhận. |
| `REFRESH_COOKIE_DOMAIN` | _(host-only)_ | ví dụ `.example.com` để chia sẻ cookie qua các subdomain (`app.` ↔ `api.`). |
| `REFRESH_COOKIE_SECURE` | `true` | Chỉ đặt `false` cho dev `http` cục bộ. Bị bỏ qua (buộc `true`) khi SameSite=`None`. |

Đối với một frontend trình duyệt cross-site, bạn cũng phải: phục vụ cả hai qua
HTTPS, đặt `CORS_ALLOWED_ORIGINS` thành đúng origin frontend (không `*`), và
để client gửi `credentials: 'include'`.

**CSRF:** vì cookie là ambient (tự động gửi dưới `SameSite=None`), `/refresh`
và `/logout` yêu cầu một header tùy chỉnh **`X-LumiBase-Refresh`** khi token
đến từ cookie. Một simple request cross-site không thể đặt một header tùy
chỉnh (và làm vậy từ JS sẽ kích hoạt một CORS preflight mà server gate), nên
điều này trung hòa CSRF cho đường cookie. Các caller dùng body-token được
miễn. Header này nằm trong allow-list của CORS; các client cross-site phải gửi
nó (bất kỳ giá trị non-empty nào).

## 4e. Tự phục vụ tài khoản (đã xác thực)

Đối với một user đã đăng nhập (`bearer`, dưới `/api/v1/me`):

- **Đổi mật khẩu** — `POST /me/change-password` xác minh mật khẩu hiện tại,
  đặt hash mới, và revoke tất cả refresh token để các session khác không thể
  âm thầm được gia hạn. Tài khoản SSO/passwordless nhận `NO_PASSWORD`.
- **Quản lý session** — giờ đây khi refresh token được theo dõi,
  `GET /me/sessions` liệt kê các session đang hoạt động của caller (không có
  vật liệu token), `DELETE /me/sessions/:id` revoke một cái, và
  `DELETE /me/sessions` revoke tất cả (logout mọi nơi). Các hàng đã
  hết-hạn/revoke được dọn bởi tiến trình prune hằng giờ (§4d).
- **Session & thiết bị (#730).** Một *session* là một rotation family của
  refresh token. Mỗi lần login và refresh đều ký family id vào access JWT
  dưới dạng `sid`, nên:
  - mỗi hàng của `GET /me/sessions` có `sessionId` ổn định (giữ nguyên qua
    rotation), `startedAt` (token cũ nhất còn lưu của session),
    `lastSeenAt` (lần refresh gần nhất), `lastIp`, `lastUserAgent` và
    `current: true` cho session đang gửi request;
  - `DELETE /me/sessions/:id` nhận `sessionId` (row `id` đang sống vẫn dùng
    được cho client cũ) và trả về `{ sessionId, revoked, current }`; revoke
    session hiện tại thì cookie refresh cũng bị xoá;
  - `DELETE /me/sessions?scope=others` đăng xuất mọi session trừ session
    hiện tại (`{ status: 'other_sessions_revoked', revoked }`). Token không
    có `sid` nhận `409 NO_CURRENT_SESSION` thay vì bị coi là "all";
  - **revoke có hiệu lực ngay trên cả hai runtime**: `withAuth` từ chối
    access JWT có `sid` không còn hàng refresh nào sống (một lookup có index
    mỗi request bearer, chạy trên system handle để token Studio thao tác ở
    site anh em vẫn resolve được). Access token ký trước khi có `sid` bỏ qua
    kiểm tra này cho tới khi hết hạn;
  - **xác nhận enroll TOTP** (`POST /me/tfa/confirm`) đăng xuất mọi session
    *khác* — chúng được xác thực chỉ bằng mật khẩu — và giữ lại thiết bị vừa
    enroll. Khi đó là yếu tố đầu tiên (TOTP hoặc passkey đầu tiên), chính
    session đang enroll được nâng lên trạng thái đã xác minh 2FA và response
    trả về cặp token mới của nó (#1048). Đổi/reset mật khẩu vẫn huỷ mọi
    session, kể cả session hiện tại (tăng `tokenVersion`);
  - audit event: `session_revoked` (`sessionId`, `current`) và
    `sessions_revoked` (`scope: all | others`, `revoked`); `mfa_enrolled`
    có thêm `revokedOtherSessions`.

  Studio hiển thị danh sách ở **Settings → Security → Active sessions**,
  với nút "Sign out" cho từng thiết bị và "Sign out other sessions".

- **Xoá tài khoản (#1049).** `POST /me/delete` (POST chứ không phải
  `DELETE /me`: request mang theo bí mật, và một số proxy bỏ body của
  DELETE). `GET /me/delete` là preflight mà Studio đọc trước.
  - **Gõ để xác nhận**: `confirmEmail` phải trùng email của tài khoản
    (không phân biệt hoa thường, đã trim), nếu không trả
    `400 EMAIL_CONFIRMATION_MISMATCH`.
  - **Xác thực lại**, do tài khoản quyết định chứ không do body: tài khoản
    có mật khẩu gửi `password` (`400 PASSWORD_REQUIRED`,
    `401 INVALID_CREDENTIALS`) cùng một yếu tố thứ hai đã enroll — `code`
    (TOTP), `recoveryCode`, hoặc `passkey` — nếu không trả
    `401 SECOND_FACTOR_REQUIRED` (kèm `methods`), `401 INVALID_CODE`,
    `401 INVALID_PASSKEY`. Tài khoản không có mật khẩu phải trình một
    passkey có user verification (`401 PASSKEY_REQUIRED`); riêng recovery
    code là không đủ trong trường hợp này. Tài khoản không có cả mật khẩu
    lẫn passkey (SSO, Cloudflare Access) nhận `409 REAUTH_UNAVAILABLE`: chỉ
    có một session còn sống thì không phải là xác thực lại, nên quản trị
    viên (hoặc SCIM) sẽ gỡ tài khoản đó. Passkey lấy từ
    `POST /me/delete/passkey-options` → `{ceremonyId, options}`, một
    ceremony `stepup` gắn với caller và không dùng để đăng nhập được.
    Mỗi lần thử đều trừ vào hạn mức verify TOTP của caller (`429`).
  - **Chặn** (`409`, mỗi điều kiện chặn là một error, mỗi error có `ids`):
    `LAST_ORGANIZATION_OWNER` (owner *đang active* duy nhất của một
    organization), `LAST_SITE_ADMIN` (giữ role `admin_access` trên một site
    mà không còn tài khoản active nào khác quản trị được — người giữ role
    admin khác, owner/admin của organization, hoặc bootstrap admin), và
    `LAST_INSTANCE_ADMIN` (bootstrap admin trong khi không còn tài khoản
    active nào khác giữ role administrator). Các kiểm tra này chạy trước
    khi kiểm tra mật khẩu và yếu tố thứ hai, nên recovery code không bao
    giờ bị tiêu cho một request bị từ chối.
  - **Khi thành công** (`{ data: { status: 'deleted' } }`), trong một
    transaction: `users.status = 'deleted'`, `tokenVersion + 1` (mọi access
    JWT chết), `passwordChangedAt = now` (mọi link reset chết), mọi refresh
    token trên **mọi** site bị revoke, passkey, TOTP credential và recovery
    code bị xoá, API key do user tạo bị revoke. Cookie refresh bị xoá và
    sự kiện `account_deleted` được ghi audit (phương thức xác thực lại và
    các con số nằm trong `metadata`).
  - `deleted` là trạng thái **cuối**: login, refresh, đăng nhập bằng
    passkey và social, Cloudflare Access, reset mật khẩu, xác minh email và
    gửi lại email xác minh, invite, SCIM `PUT`/`PATCH`/`DELETE` và
    `PATCH /users/:id` của admin đều không bao giờ đưa nó về lại `active`
    (thao tác của admin trả `409 ACCOUNT_DELETED`; đặt `status: 'deleted'`
    ở đó bị từ chối vì sẽ bỏ qua bước thu hồi credential).
  - **Ngoài phạm vi** hiện tại: xử lý profile và nội dung, item, revision
    do user tạo (xoá cứng, ẩn danh hoá, thời gian ân hạn), admin xoá tài
    khoản của người khác, và xử lý yêu cầu GDPR Art. 17. Hàng `users`,
    các membership và email vẫn giữ nguyên; không đăng ký lại được bằng
    địa chỉ đó.

  Studio: **Settings → Security → Delete account**, một khu vực danger
  zone có nút "Download my data" (`GET /me/data-export`) và một hộp thoại
  hỏi email, mật khẩu, và mã TOTP chỉ khi đã enroll TOTP (hoặc recovery
  code hay passkey). Khi thành công, Studio đăng xuất cục bộ và quay về
  trang đăng nhập.

## 4f. Xác thực hai yếu tố (TOTP)

Native, theo từng user, **opt-in**. Việc enroll nằm trong Studio ở
**Settings → Security**; không có bước wizard và không có công tắc ở mức
tenant (chính cờ policy `enforceTfa` sẵn có mới là thứ làm 2FA thành bắt
buộc cho một role). Chỉ realm `studio` bị thử thách — login của subscriber
(`frontend`) không bị ảnh hưởng, trừ khi site bật `auth.frontendMfa` (§4g).

**Login thành hai chặng.** `POST /auth/login` xác minh mật khẩu như trước,
rồi nếu user có credential TOTP đã verify, nó trả về
`{ status: 'mfa_required', challengeToken, expiresIn }` thay vì một session.
Client post token đó cùng một code tới `POST /auth/verify-totp`, và nhận lại
payload login thông thường với `amr: ["pwd", "totp"]`.

Challenge token là một JWT HS256 sống 5 phút trên audience `mfa-challenge`,
nên `withAuth` sẽ không bao giờ nhận nó như một session. Mỗi challenge cho
phép 5 lần thử yếu tố thứ hai: một mã sai dùng một lần và để challenge vẫn dùng
được, mã sai thứ năm thì tiêu nó, còn một mã đúng tiêu nó ngay (chỉ một session
cho mỗi challenge, kể cả khi hai mã đúng được gửi cùng lúc). Số lần thử được đếm
trong cache provider theo `jti` của challenge, nên một token bị chặn bắt cũng
không replay được (`takeMfaChallengeAttempt` / `completeMfaChallenge` trong
`apps/cms/src/modules/mfa/totp-service.ts`). Khi bộ đếm lỗi (Redis ngừng hoặc
đang kết nối lại), lần thử bị từ chối với `401 INVALID_TOKEN`; chỉ một bản triển
khai hoàn toàn không có bộ đếm (Workers không có Durable Object bộ đếm) mới quay
về một lần thử cho mỗi challenge. `verify-totp` là public path (caller chưa có session) nên nó nằm trong
các tập public của `withAuth`, `site-membership` và `studio-access` — handler
lấy `userId`/`siteId` từ challenge đã ký, không bao giờ từ input của client,
và kiểm lại `siteId` của challenge với tenant đã resolve. Số lần thử bị giới
hạn theo user (10) và theo IP (30) mỗi 15 phút.

**Secret nằm ở đâu.** Seed base32 chỉ được ghi dưới dạng envelope AEAD của
KeyProvider (`lumibase_user_totp_credentials.secret_ciphertext` +
`secret_key_id`), nên enroll ở production đòi `ENCRYPTION_KEY`. Seed thô được
trả về đúng một lần, bởi `POST /me/tfa/setup`, và sau đó không đọc lại được.
Tám recovery code hiện một lần và được lưu dưới dạng hash PBKDF2
(`lumibase_user_totp_recovery_codes`), dùng-một-lần, có ghi lại IP đã dùng.
Replay trong cùng cửa sổ verify bị `last_used_step` chặn. `users.tfa` chỉ giữ
trạng thái enrollment không bí mật.

**Mỗi lần xác nhận chỉ dùng cho một lần setup.** Chỉ lần `POST /me/tfa/setup`
mới nhất xác nhận được: gọi `POST /me/tfa/confirm` với secret của lần trước đó
(một tab thứ hai) sẽ nhận `409 SETUP_SUPERSEDED`. Khi hai request confirm chạy
song song, một cái thành công và cái kia nhận `409 TFA_ALREADY_ENABLED`, nên
các recovery code trên màn hình luôn là bộ đã được lưu. Một lần setup chưa được
xác nhận thì không bật gì cả và hết hạn sau 10 phút (`410 SETUP_EXPIRED`).

**Đừng rời trang trước khi lưu recovery code.** Trong lúc đang kiểm tra mã, và
cho đến khi bạn chọn **I have saved these codes** (Tôi đã lưu các mã này),
Studio sẽ hỏi lại trước khi bạn rời trang. Nếu tab vẫn bị đóng hoặc mất kết
nối, **Settings → Security** trong cùng trình duyệt sẽ cho tạo bộ mã mới bằng
mật khẩu và một mã chưa dùng (`POST /me/tfa/recovery-codes`); các mã cũ không
còn dùng được.

**Thay đổi 2FA cần step-up.** Setup, tạo lại recovery code, và tháo — cả ba
đều đòi mật khẩu hiện tại; hai cái sau còn đòi thêm yếu tố thứ hai — một TOTP
code sống, hoặc, chỉ với thao tác tháo, một recovery code, để user có seed
không còn giải mã được vẫn tháo được yếu tố đã chết. Tháo
2FA sẽ bump `tokenVersion` và thu hồi refresh token, nên một session bị đánh
cắp không thể âm thầm hạ mức bảo vệ của tài khoản. Enroll và tháo đều ghi
audit event (`mfa_enrolled` / `mfa_disabled`); verify thất bại ghi
`mfa_verify_failed`. TOTP code, seed, recovery code và challenge token đều
nằm trong danh sách loại bỏ của audit logger, nên không cái nào chạm được
vào audit trail.

**Vòng đời khoá.** Seed được bọc bằng khoá đang active tại thời điểm enroll,
và dòng dữ liệu ghim version đó ở `secret_key_id`; lúc giải mã thì khoá được
lấy theo envelope. Hai hệ quả mà operator hay hiểu sai: migration envelope
(`POST /admin/encryption/envelope/migrate`) chỉ bọc lại field item và không
bao giờ chạm bảng này, nên **khoá cũ phải được giữ trong cấu hình chừng nào
còn seed tham chiếu tới nó**; và vì một khoá dùng chung toàn deployment bọc
mọi seed, **rotate sau khi lộ khoá không bảo vệ được các enrollment đã có** —
những user đó phải enroll lại. AAD (`totp-secret|<userId>`) chặn việc replay
ciphertext của user này dưới id của user khác; nó không phải một biên bảo
mật. Quy trình đầy đủ ở
[Vận hành khoá mã hoá](../operations/encryption-keys.md).

**Đa tenant.** Một credential TOTP thuộc về **định danh**, không thuộc về
site — các bảng chỉ khoá theo `user_id`, khớp với kho định danh duy nhất (§2)
và bảng `lumibase_admin_backup_codes` sẵn có. Enroll một lần là bảo vệ login
của user trên mọi site họ thuộc về, và đó là hành vi mong muốn; không có
enroll theo từng site và không có gì phải cô lập theo `site_id`. Các tác dụng
phụ có phạm vi tenant thì vẫn có: audit event được ghi với `siteId` của
request, và tháo 2FA thu hồi refresh token của site hiện tại. Các env knob là
ở mức deployment: `ENCRYPTION_KEY` (bắt buộc để enroll) và
`LUMIBASE_TOTP_ISSUER` (nhãn trong app authenticator, mặc định `LumiBase`).

**Passkey.** Passkey (WebAuthn) đứng cạnh TOTP: là yếu tố thứ hai sau mật khẩu
(`amr: ["pwd","webauthn"]`) hoặc đăng nhập staff không mật khẩu
(`amr: ["webauthn"]`), cả hai đều đặt `tfaVerified`. Khi người dùng có passkey,
`/auth/login` trả `methods` trong phản hồi `mfa_required`. Mã khôi phục dùng
chung với TOTP. Xem [Passkey](./passkeys.md).

**`enforceTfa` áp dụng ở đâu.** Một policy có `enforceTfa: true` yêu cầu
session đã verify TFA trên **mọi** route mà session đó gọi tới — items, files,
media, flows, imports, releases, AI và MCP cũng như API quản trị Studio — bất
kể client là gì (Studio, SDK, script hay `curl`). Trước #987, phép kiểm chỉ
chạy với request tự nhận là Studio hoặc đi vào một prefix quản trị Studio, nên
một user chưa đăng ký 2FA dưới policy `enforceTfa` vẫn ghi được nội dung từ
client không phải Studio. Quy tắc:

- User bắt buộc có 2FA nhưng chưa đăng ký chỉ gọi được các endpoint đăng ký
  (`/me/tfa`, `/me/tfa/setup`, `/me/tfa/confirm`, `/me/passkeys`,
  `/me/passkeys/registration-options`); mọi request khác trả
  `403 TFA_REQUIRED`.
- User đã đăng ký cần một session có token mang `tfaVerified` (hoặc `amr` có
  `totp` / `webauthn`); session chỉ có mật khẩu trả `403 TFA_REQUIRED`. Ngoại
  lệ là session enroll yếu tố đầu tiên: chứng minh được yếu tố đó sẽ nâng cấp
  session, và response enroll mang cặp token đã xác minh 2FA của nó (#1048).
- API key là credential không tương tác và **không** chịu `enforceTfa`; hãy
  giới hạn chúng bằng policy và thời hạn riêng. Request ẩn danh (role public)
  không có session nên cũng không bị ảnh hưởng.
- `appAccess` không đổi: vẫn chỉ được kiểm trên bề mặt Studio.
- Các lệnh đọc lúc khởi động của Studio (`GET /permissions/me`,
  `GET /me/preferences`, `GET /me/admin-path`) cũng mở cho người dùng chưa
  đăng ký, để Studio tải được và điều hướng họ.
- Mỗi `403 TFA_REQUIRED` cho biết lý do trong `errors[0].details.reason`:
  `enrollment_required` (đăng ký một yếu tố) hoặc `verification_required` (đăng
  nhập lại bằng yếu tố đó). Studio dùng nó: trường hợp đầu đưa người dùng tới
  **Settings → Security** kèm một banner, trường hợp sau đăng xuất họ về màn
  hình đăng nhập kèm một thông báo. Sau khi đăng ký, session vẫn chỉ có mật
  khẩu, nên request kế tiếp trả `verification_required` và người dùng đăng nhập
  thêm một lần bằng yếu tố mới.

**MFA cho Administrator lúc setup.** Wizard setup gắn một policy
**Administrator MFA** (key `administrator_mfa`, `enforceTfa: true`, không cấp
quyền nào khác) vào role Administrator khi `LUMIBASE_ADMIN_REQUIRE_MFA` là
`true`, hoặc, khi biến đó không được đặt, ở production (`LUMIBASE_ENV` hoặc
`NODE_ENV` là `production`) và đã cấu hình khoá mã hoá — thiếu khoá thì không
đăng ký TOTP được. `LUMIBASE_ADMIN_REQUIRE_MFA=false` tắt nó. Muốn bỏ về sau,
gỡ hoặc xoá policy trong Settings → Access. Các site tạo sau này từ một
organization không có policy này; hãy tự thêm `enforceTfa` vào policy của
chúng.

**Yếu tố thứ hai qua các lần gia hạn.** Family refresh token ghi lại `amr` của
lần đăng nhập (`lumibase_refresh_tokens.amr`, migration `0044`), nên
`/auth/refresh` cấp lại `tfaVerified` + `amr` cho session bắt đầu bằng TOTP
hoặc passkey. Family tạo trước `0044` gia hạn không kèm claim này — những user
đó đăng nhập lại một lần để bắt đầu family có mang nó.

## 4g. Yếu tố thứ hai và đăng nhập không mật khẩu cho subscriber (realm frontend)

Mặc định tắt. Một site bật nó bằng setting site `auth.frontendMfa` (ghi qua
`POST /api/v1/settings`, nơi giá trị được kiểm tra và trả
`400 SETTING_INVALID` nếu đường đăng nhập không dùng được):

```json
{
  "mode": "optional",
  "passkeys": true,
  "emailOtp": true,
  "passwordless": true,
  "origins": ["https://shop.example.com"],
  "rpId": "example.com"
}
```

| `mode` | Đăng nhập bằng mật khẩu của `frontend` làm gì |
|---|---|
| `off` (cả khi thiếu hoặc sai định dạng) | Đúng như trước: cấp token chỉ từ mật khẩu. |
| `optional` | Thử thách user có TOTP, hoặc có passkey trên site này. |
| `required` | Luôn thử thách, nên token `frontend` không bao giờ được cấp chỉ từ mật khẩu. User chưa đăng ký yếu tố nào được đề nghị mã gửi qua email. |
| `risk` | Chỉ thử thách khi bộ phát hiện bất thường kích hoạt. Không có yếu tố nào để đề nghị: `401 MFA_REQUIRED`. |

Challenge là cùng phản hồi `mfa_required` như của Studio. `methods` liệt kê
`totp` của user, `webauthn` (passkey đã đăng ký trên site này, khi
`passkeys: true`). `email_otp` chỉ được liệt kê cho user không có cả hai (khi
`emailOtp: true`, hoặc luôn có dưới `required`): mã gửi qua email không bao giờ
thay cho một yếu tố đã đăng ký. Mỗi loại hoàn tất ở endpoint riêng, và chúng dùng chung
5 lần thử của challenge: một yếu tố sai dùng một lần, một yếu tố đúng thì tiêu challenge
(một session cho mỗi challenge, §4f):

- `totp`: `POST /api/v1/auth/verify-totp`, như ở §4f. TOTP vẫn theo từng user,
  nên subscriber enroll nó qua cùng các endpoint `/me/tfa/*`.
- `webauthn`: `POST /api/v1/auth/passkey/options` + `/passkey/verify`, trên
  relying party riêng của site. Xem [Passkey §9](./passkeys.md).
- `email_otp`: `POST /api/v1/auth/email-otp/send` với `challengeToken` gửi mã
  sáu chữ số qua email (`202`); `POST /api/v1/auth/verify-email-otp` với
  `challengeToken` và `code` trả session, `amr: ["pwd","otp"]` và `tfaVerified`.

Mã được lưu trong runtime cache dưới dạng HMAC có khóa là `JWT_SECRET`, trong
10 phút, tối đa 5 lần thử và chỉ dùng một lần
(`apps/cms/src/services/auth/email-otp.ts`). Việc gửi bị giới hạn theo user (5)
và theo IP (20) mỗi 15 phút; việc kiểm tra theo user (10) và theo IP (30).

**Không mật khẩu (`passwordless: true`).** Một công tắc tách khỏi `emailOtp`,
chỉ được phép với `mode: "optional"`: chỉ hộp thư thì yếu hơn mật khẩu cộng một
yếu tố, và đăng nhập không mật khẩu không chạy bộ phát hiện bất thường, nên nó
không thể đi cùng `required` hay `risk` (setting bị từ chối khi ghi). Bốn
endpoint public, trả `404 PASSWORDLESS_DISABLED` khi site chưa bật:

| Endpoint | Body | Kết quả |
|---|---|---|
| `POST /api/v1/auth/otp/request` | `{ email }` | luôn `202` |
| `POST /api/v1/auth/otp/verify` | `{ email, code }` | session, `amr: ["email_otp"]` |
| `POST /api/v1/auth/magic-link/request` | `{ email, redirectUrl }` | luôn `202`; `400 REDIRECT_NOT_ALLOWED` khi `redirectUrl` không nằm trên một trong các `origins` |
| `POST /api/v1/auth/magic-link/verify` | `{ token }` | session, `amr: ["email_link"]` |

Một request trả cùng `202` cho mọi địa chỉ. Mã hoặc link (15 phút, dùng một
lần, gắn vào `redirectUrl` dưới dạng `?token=`) chỉ được gửi tới một thành viên
đang active, không bị khóa của site này, có role không được vào Studio,
**chưa enroll yếu tố thứ hai nào** (tài khoản có TOTP hoặc passkey thì đăng nhập
bằng nó, không đi vòng qua nó) và **chỉ thuộc site này**. Session luôn là
`frontend` và **không** được xác minh TFA (một yếu tố: hộp thư). Email dùng
template `login_code` / `login_link` của site khi template đó đang bật, nếu
không thì dùng nội dung dựng sẵn.

**Tài khoản thuộc nhiều hơn site này không bao giờ đăng nhập mà thiếu mật khẩu.**
Tài khoản đồng thời thuộc site khác hoặc một tổ chức, hay tài khoản bootstrap
(mức `instance` của password reset), không nhận mã hay link ở đây; mã hoặc link
đã gửi trước khi tài khoản thuộc thêm nơi khác bị từ chối ở bước `verify` với
`403 PASSWORDLESS_NOT_ALLOWED`. Admin của site này sửa được cả template email
lẫn các `origins` mà link trỏ tới, nên đọc được cả hai; khi đó session sẽ dùng
được cho tài khoản ấy ở mọi nơi (một danh tính social đã liên kết sẽ đăng nhập
ở các site khác của nó, nơi `/auth/refresh` xác định realm Studio). Cũng vì lý
do đó, mã yếu tố thứ hai `email_otp` của tài khoản như vậy luôn được gửi bằng
nội dung dựng sẵn, không bao giờ qua template `login_code` của site.

**Mọi đường đều kết thúc ở cùng một cổng.** Mọi session ở trên đều được tạo bởi
`completePasswordLoginSession`, nên auth hook chạy trước và lần đăng nhập chỉ
được ghi nhận (`login_success` với `method: email_otp` / `magic_link`) sau khi
hook cho qua.

**Fail closed.** Đăng nhập frontend không đọc được `auth.frontendMfa` sẽ trả
`503 AUTH_POLICY_UNAVAILABLE` thay vì bỏ qua một yếu tố mà site có thể yêu cầu.
Đăng nhập Studio không bao giờ đọc setting này. Quy tắc nằm ở
`apps/cms/src/services/auth/frontend-mfa-settings.ts`; các endpoint ở
`apps/cms/src/routes/frontend-otp.ts`.

## 4h. Trang auth do instance phục vụ (site không có frontend web)

Một site mà người dùng cuối đăng nhập từ app desktop hay mobile không có trang
web nào cho các link trong email xác thực và email đặt lại mật khẩu, vốn được
dựng thành `${siteUrl}/verify-email?token=…` và `${siteUrl}/reset-password?token=…`.
Setting site `auth.hostedPages` cho instance tự phục vụ hai trang đó (ghi qua
`POST /api/v1/settings`, endpoint trả `400 SETTING_INVALID` với giá trị không
dùng được):

```json
{
  "enabled": true,
  "returnUrl": "wordai://auth/callback",
  "appName": "WordAI"
}
```

| Trường | Ý nghĩa |
|---|---|
| `enabled` | Bắt buộc. `true` thì email trỏ tới các trang hosted. |
| `returnUrl` | Tuỳ chọn. Nút "Mở app" hiện sau khi xong, kèm thêm `event=email_verified` hoặc `event=password_reset`. Kiểm tra theo allowlist: URL `https` (`http` chỉ cho loopback), hoặc URL scheme riêng của app dạng `myapp://…` (hoặc scheme reverse-DNS như `com.example.app:/…`). Scheme nội bộ của trình duyệt và scheme handler của hệ điều hành (`javascript:`, `file:`, `ms-msdt:`, `search-ms:`, `intent:` …) bị từ chối. Không bao giờ mang token: app đăng nhập lại qua `/auth/login`. |
| `appName` | Tuỳ chọn, 1–60 ký tự. Tên hiện trên trang; mặc định là display title của site. |

**Trang nằm ở đâu.** `GET /api/v1/hosted-auth/verify-email` và
`GET /api/v1/hosted-auth/reset-password`, trên host riêng của site: domain
primary đang active, nếu không có thì một free subdomain đang active
(`<label>.lumibase.dev`, xem
[Free subdomain cho trang hosted](#free-subdomain-cho-trang-hosted)), nếu không
thì bất kỳ domain active nào, cuối cùng là `LUMIBASE_PUBLIC_URL` của instance.
Không có cái nào thì email giữ link `siteUrl`. Link mang `?site=<id>` và đặt
token trong fragment (`#token=…`), nên token không bao giờ tới access log của
server; script của trang xoá nó khỏi thanh địa chỉ.

**Trang làm gì.** Không có logic riêng. Script của trang
(`/api/v1/hosted-auth/hosted-auth.js`, cùng origin, không có inline script) gọi
`POST /api/v1/auth/verify-email` hoặc `POST /api/v1/auth/reset-password` kèm
`X-Lumi-Site`, nên rate limit, password policy, kiểm tra identity pool và quyền
vào site cùng audit event của các endpoint đó áp dụng y nguyên. Host là domain
của một site chỉ phục vụ trang của site đó (`?site=` trỏ site khác trả `400`).
`?site=` chỉ chọn site trên host dùng chung: host của `LUMIBASE_PUBLIC_URL`,
`api.<free suffix>` (`api.lumibase.dev`), các host khác của nền tảng hoặc
`localhost`; mọi host khác không phải domain của một site trả `400`. Site chưa
bật trang trả `404`, cùng một trang tiếng Anh như với site id không tồn tại.
Trang mở bằng `?site=` trên host dùng chung bị tính vào giới hạn nhỏ theo IP
(vượt quá trả `429`). Sau lỗi mạng, lỗi server hoặc `429`, trang xác nhận có nút
"Thử lại" dùng lại cùng token. Trang theo `defaultLanguage` của site (tiếng
Việt hoặc tiếng Anh) và `branding.brandColor`.

**Phạm vi.** Chỉ hai email của site thay đổi. Email đặt lại mật khẩu cho tài
khoản vươn ra ngoài site (reach `instance`) vẫn trỏ tới trang reset của Studio.
Trang không đăng nhập ai; app desktop đăng nhập bằng `/auth/login`, hoặc bằng
mã gửi qua email ở §4g (`/auth/otp/*`), cách này không cần trang nào.

### Free subdomain cho trang hosted

Site nhận `<label>.lumibase.dev` bằng
`POST /api/v1/domains` `{ "kind": "subdomain", "hostname": "<label>" }`
(admin của site). Dòng trong `lumibase_site_domains` active ngay và map host
về site; không cần deploy hay đổi cấu hình cho từng site. Mapping host được cache không hết hạn và bị xoá cùng domain. Khi cache không
có, middleware tenant đọc `lumibase_site_domains` trên database mặc định rồi
ghi lại cache, trong giới hạn số lần tra cứu theo IP. Domain của site thuộc
control plane: nằm trên database mặc định kể cả với site chạy trên database
riêng (database routing), nên site đó cũng được tìm theo cách này. Các label dành riêng (`api`, `studio`,
`docs`, `www` …, `RESERVED_SUBDOMAIN_LABELS` trong `@lumibase/contracts`) và
host của `LUMIBASE_PUBLIC_URL`, `LUMIBASE_STUDIO_URL` không thể được nhận (lỗi
validation, hoặc `409 DOMAIN_RESERVED`) và không bao giờ route về một site.
Một deployment phục vụ các host này
khi có bản ghi DNS wildcard cho hậu tố free domain
(`LUMIBASE_FREE_DOMAIN_SUFFIX`) trỏ về API. Trên Cloudflare Workers route
`*.<suffix>/api/*` đã bao luôn các trang hosted.

## 5. Onboarding staff (KHÔNG dùng tự phục vụ)

Staff được tạo **invite-only**:

```
POST /api/v1/users/invite     (requireSiteAdmin)
  { "email": "editor@acme.com", "roleId": "<member|administrator role id>" }
```

Việc này tạo/liên kết user với một role Studio (`appAccess: true`) và gửi một
email mời best-effort. Người được mời mới là một placeholder đang chờ
(`status: 'invited'`, chưa có mật khẩu), nên email có link chấp nhận dẫn tới
trang Studio `/accept-invite?token=…`, nơi họ đặt mật khẩu đầu tiên
(`POST /api/v1/auth/accept-invite`) và tài khoản chuyển sang `active`. Link được
dựng từ `Origin` của request mời, chỉ khi origin đó đã được tin cậy (cùng
origin với API, `LUMIBASE_PUBLIC_URL`, hoặc `CORS_ALLOWED_ORIGINS`); nếu không
thì email không có link. Link hết hạn sau 7 ngày; mời lại cùng địa chỉ sẽ gửi
link mới. Đồng đội được mời trong Setup Wizard nhận cùng email này khi setup
hoàn tất.

Một địa chỉ đã thuộc về một tài khoản nằm ngoài site thì **không** được thêm
chỉ vì người mời yêu cầu: tài khoản có phạm vi toàn instance, nên làm vậy cho
phép bất kỳ admin site nào đưa tài khoản của người khác vào site của mình. Chủ
tài khoản nhận thông điệp dựng sẵn (không bao giờ dùng template
`teammate_invite` của site) với link tới `/accept-invite?mode=join&token=…`,
trang này nêu tên site và chỉ thêm họ khi họ xác nhận
(`POST /api/v1/auth/site-invite`). Trước đó, phản hồi của lời mời chỉ chứa id
tài khoản và địa chỉ đã nhập, và tài khoản không xuất hiện trong danh sách
thành viên của site. Skill AI `inviteUser` không gửi được link đó và từ chối
địa chỉ như vậy với `CONSENT_REQUIRED`. Điều tương tự áp dụng cho một lời mời
đang chờ của **site khác**: tài khoản giữ chỗ chỉ được gắn trực tiếp khi nó
không vươn ra ngoài site đang mời (không có membership ở site khác, không là
thành viên organization). Email mời luôn gửi tới địa chỉ đang lưu của tài
khoản, không bao giờ tới alias người mời đã gõ (dưới mode định danh `root`, hai
địa chỉ đó có thể là hai hộp thư khác nhau).

Template `teammate_invite` của site do admin site chỉnh sửa, nên một link đặt
mật khẩu chỉ được đi qua nó khi tài khoản chỉ thuộc riêng site đó. Với tài
khoản vươn ra ngoài site, link chỉ được gửi trong thông điệp dựng sẵn, và
`POST /api/v1/auth/accept-invite` từ chối một link được tạo lúc tài khoản còn
chỉ thuộc site một khi tài khoản đã vươn ra ngoài site (hãy xin lời mời mới).
SCIM theo cùng quy tắc đồng ý: `POST /Users` không bao giờ gắn tài khoản đã
có, `POST /Groups` chỉ nhóm người dùng của chính site, và
`PUT`/`PATCH`/`DELETE` không bao giờ ghi đè một tài khoản vươn ra ngoài site. `POST /api/v1/roles/:id/users` và việc
import quyền chỉ đổi role của người đã ở trong site; không cái nào tạo
membership. Cưỡng chế TFA trên các admin role qua một policy với
`enforceTfa: true` (`withStudioAccess` khi đó yêu cầu một session đã verify
TFA trên mọi route, không chỉ trong Studio — xem §4f).

### Mời teammate trong lúc setup

Danh sách **Invite teammates (optional)** của quick setup wizard gửi
`invites: [{ email, role }]` cùng `POST /api/v1/setup/complete`. Mỗi người được
mời được tạo thành một user `status: 'invited'` trong cùng transaction với
bootstrap admin. Các role, từ cao xuống thấp (một dòng mới mặc định là `member`):

| Role | Setup ghi gì | Quyền khi tài khoản đã active |
|------|--------------|-------------------------------|
| `owner` | `organization_members` role `owner` trên organization mà setup tạo, cộng `user_sites` và `user_roles` với role `administrator` của site mặc định | Quyền của bootstrap admin — mọi site và project của organization, thành viên, key và billing — nhưng không có `isBootstrap` |
| `admin` | `user_sites` với role `administrator` | Administrator của site mặc định; không là thành viên organization |
| `member` | `user_sites` với role `member` | Quyền Studio tiêu chuẩn, không có đặc quyền admin |

- Chỉ bootstrap admin chạy setup, nên chỉ bootstrap admin cấp được `owner` ở
  đó. Thay đổi về sau đi qua `POST /api/v1/orgs/:orgId/members`, nơi chỉ một
  owner mới thêm hoặc đổi được một owner.
- Cho phép nhiều owner. Xoá hoặc hạ cấp owner cuối cùng vẫn bị từ chối với
  `409 LAST_OWNER`.
- Các dòng membership có ngay từ đầu nhưng không có tác dụng khi tài khoản còn
  `invited`: quyền organization yêu cầu `status: 'active'`.
- Setup chỉ tạo một site, nên `admin` ở đó vốn đã giới hạn trong site này.
  Quyền admin cho site khác được cấp sau, từ trang **Users** của site đó (xem
  bên dưới).

### Phạm vi admin và phân quyền

Quyền admin đi theo mô hình dữ liệu hiện có; không có cấp project riêng dưới
site:

| Cấp | Cách nắm giữ | Quản trị |
|------|----------------|-------------|
| Organization | `organization_members` role `owner` hoặc `admin`, hoặc bootstrap admin | Mọi site của organization (role administrator kế thừa, ghi audit `organization_site_access`) |
| Site | `user_sites` / `user_roles` với role `administrator` của site đó | Chỉ site đó |
| Member | Role khác bất kỳ của site | Những gì policy của role cho phép |

Quyền chỉ được uỷ xuống dưới:

- Owner và admin của organization được quản lý tại
  `/api/v1/orgs/:orgId/members`. Chỉ owner mới thêm, đổi hoặc gỡ được owner, và
  `LAST_OWNER` vẫn áp dụng.
- Trên `/api/v1/users` (`requireSiteAdmin`), `roleId` khi invite và update phải
  là một role của site đang chọn, nếu không trả `400 ROLE_NOT_IN_SITE`.
- Admin chỉ của site (không phải owner/admin của organization) không update hay
  gỡ được bootstrap admin hoặc owner/admin của organization sở hữu site:
  `403 OUTRANKS_SCOPE`.
- `status` áp dụng cho cả tài khoản, nên admin chỉ của site chỉ đổi được nó cho
  người không thuộc site nào khác: `403 STATUS_OUTSIDE_SCOPE`. Gửi lại status
  không đổi kèm thay đổi role thì không tính là thay đổi.
- Lệnh tạm ngưng ghi lại nguồn của nó (`suspended_by`: `admin`,
  `directory_sync`, `anomaly`), và chỉ nguồn đó gỡ được (#1250).
  `PATCH /api/v1/users/:id` tạm ngưng với nguồn `admin`, và kích hoạt lại tài
  khoản do nguồn khác tạm ngưng trả `409 SUSPENSION_SOURCE_MISMATCH` kèm
  `suspendedBy`, không gì thay đổi. SCIM tạm ngưng với nguồn `directory_sync`
  và `active: true` của nó chỉ gỡ lệnh tạm ngưng của nguồn đó; lệnh khác được
  giữ nguyên và resource đọc là `active: false`.
- Không có endpoint impersonation. Token mang claim `act` (RFC 8693, do host
  phát hành) bị từ chối các thao tác tự phục vụ chỉ dành cho chủ tài khoản với
  `403 IMPERSONATION_FORBIDDEN`; xem
  [Platform extension points](../architecture/platform-extension-points.md#hành-động-thay-người-dùng-impersonation).
- `GET /api/v1/users` trả về `organizationRole` (`owner`, `admin` hoặc null) và
  `manageable` cho từng thành viên. Trang Users của Studio hiện role organization
  và không có thao tác sửa hay gỡ với thành viên mà người gọi không quản lý được.

---

## 6. Ghi chú tích hợp frontend (Next.js)

- **Lưu token** như một cookie httpOnly, `Secure`, `SameSite` được đặt bởi
  route handler Next.js của bạn — không phải trong `localStorage` (rò rỉ do
  XSS).
- **Gửi tenant**: đính kèm `X-Lumi-Site: <siteId>` (hoặc dựa vào phân giải
  subdomain) trên mọi lời gọi CMS.
- **Không bao giờ gọi các Studio API** (`/collections`, `/roles`, `/users`,
  …) từ frontend công khai — chúng yêu cầu một token `studio` và `appAccess`;
  một token `frontend` bị từ chối theo thiết kế.
- **Dùng một API key cho các đọc server-to-server** ở build-time/ISR, không
  phải một user token; scope nó về một policy chỉ-đọc.
- **Vòng đời token** là 24h; hãy hiện thực một UX refresh/re-login.

---

## 7. Quản lý user và organization qua MCP

Stdio server trong `packages/mcp-server` đã có quản lý user/team của site, gồm `list_users`, `get_user`, `invite_user`, `update_user` và `remove_user`. ADR-013 thêm phạm vi organization riêng; cấp administrator ở site không cấp quyền organization.

### Cấu hình credential

| Credential | Tool được công bố | Định tuyến site |
|---|---|---|
| `lbk_` | Danh sách tool site hiện có | Bắt buộc `LUMIBASE_SITE_ID` |
| `lbo_` ghim site | Tool site cộng `get_organization`, `list_sites` | Site đã ghim |
| `lbo_` không ghim | Tám tool organization cộng tool site | Mỗi tool site cần `site`; lời gọi organization không gửi header site |

`LUMIBASE_READ_ONLY=true` ẩn tool ghi ở mọi cấu hình. Role organization cố định: owner/admin quản trị organization, billing/member không kế thừa quyền site. Organization key luôn là admin, không bao giờ là owner, và không thể thay đổi ai nắm quyền: thao tác ghi thành viên, organization key và settings organization yêu cầu phiên người dùng, nên key bị lộ không thể thêm người giữ nó làm admin, tạo key thay thế hay tự bật tool MCP của mình. Key yêu cầu các thay đổi này qua MCP organization để người dùng duyệt; `create_org_key` được duyệt hiển thị key mới một lần cho người duyệt và biên nhận được lưu không chứa key dạng rõ. Cùng một người phải sở hữu cả hai organization để duyệt chuyển site. Owner được đổi slug `default` của personal organization. Settings hiển thị Organization cho owner/admin ngay cả khi chỉ có một organization; chỉ switcher được ẩn trong trường hợp đó.

### Phê duyệt organization bắt buộc

Tool organization chịu gate `contentOs.mcp.allowOrganizationTools` (mặc định tắt), có thể bị ép tắt bằng `LUMIBASE_MCP_ORG_TOOLS=off`. Thao tác ghi luôn dùng harness organization và `ai_approvals`, bất kể chế độ quản trị site cũ. `confirm=true` không thể cấp quyền phê duyệt hay kích hoạt fallback sang REST.

User/key yêu cầu được lưu và kiểm tra lại trước khi thực thi. Một người dùng owner/admin quyết định qua API approval organization hoặc Studio. Thay đổi dành riêng cho owner vẫn cần owner, và organization key không được đọc hay quyết định biên nhận dành cho người dùng. Ghi domain và biên nhận commit nguyên tử nên retry không tạo site hay key trùng. Organization key mới chỉ hiện trong biên nhận của người duyệt. Audit run chứa `organizationId` và `runId`, kể cả request organization không có site.

### Quản lý site và ranh giới xác thực

Tool site cũ giữ các chế độ quản trị hiện có. `LUMIBASE_MCP_GOVERNED=on` từ chối thao tác ghi thiếu mapping quản trị canonical; chế độ tương thích có thể dùng REST. Không được coi các chế độ site đó là hợp đồng phê duyệt organization bắt buộc. Xem [Hợp đồng tool có quản trị](../mcp/governed-tool-contract.md).

Đăng ký công khai, đăng nhập mật khẩu, xác minh và reset vẫn là luồng xác thực HTTP thay vì tool MCP. Kích hoạt danh tính nhân sự và membership organization là thao tác riêng. Dùng luồng mời hiện có để kích hoạt tài khoản nhân sự mới. Xem [Cài đặt Organization](../features/organizations.md) về quy trình của người dùng và giới hạn phục hồi khi không còn site.

---

## 8. Tham chiếu nhanh — files

| Mối bận tâm | File |
|---------|------|
| Register / verify-email / resend-verification / login / forgot+reset password | `apps/cms/src/routes/auth.ts` |
| Endpoint truy cập nội dung của subscriber | `apps/cms/src/routes/users.ts` |
| Phương thức auth + parse audience | `apps/cms/src/middleware/auth.ts` |
| Truy cập Studio + bức tường frontend | `apps/cms/src/middleware/studio-access.ts` |
| Cấp phát role subscriber | `apps/cms/src/services/auth/frontend-role.ts` |
| Cấp quyền đọc nội dung cho subscriber | `apps/cms/src/services/auth/subscriber-access.ts` |
| Token audience + helper access/refresh TTL | `apps/cms/src/services/auth/token-audience.ts` |
| Refresh token xoay vòng (issue/rotate/revoke) | `apps/cms/src/services/auth/refresh-token.ts` (bảng `lumibase_refresh_tokens`) |
| Token email-verify / password-reset | `apps/cms/src/services/auth/{email-verification,password-reset}.ts` |
| Rate limit theo IP (register/resend/forgot) | `apps/cms/src/modules/auth/registration-guard.ts` |
| Identity pools (realm → pool, token gắn pool, admin API) | `apps/cms/src/services/auth/identity-pool.ts` · `apps/cms/src/routes/admin-identity-pools.ts` |
| Chính sách định danh email (chuẩn hoá, tra cứu, đổi mode có kiểm soát, invite) | `apps/cms/src/modules/email-identity/` · `apps/cms/src/routes/admin-email-identity.ts` |
| Email verification / reset | `apps/cms/src/modules/email/{verify-email,password-reset}.ts` |
| Bản ghi quyết định | `docs/en/architecture/decisions/adr-011-user-management-realms.md` |

---

## 9. Ghi chú gia cố (hardening) & giới hạn đã biết

Các bản vá đã xác minh ship kèm feature này (xem CHANGELOG):

- **Password-reset dùng một lần (H1).** `users.password_changed_at` (migration
  `0006`) được đóng dấu ở mỗi lần reset/change; một token reset có `iat` sớm
  hơn nó sẽ bị từ chối (`isResetTokenStale`). Một link bị rò rỉ hay replay
  không thể đặt mật khẩu lần thứ hai, và phát một reset mới hơn sẽ vô hiệu hóa
  các link cũ.
- **Email duy nhất toàn cục (H3).** Unique index trên `lower(email)`
  (migration `0006`) là lớp DB dự phòng đằng sau check-then-insert trong
  `/register`; một race đăng ký bị thua sẽ hiện ra như cùng một `202` chung.
- **Xoay refresh atomic (M1).** Rotation giành hàng bằng một
  `UPDATE … WHERE revoked_at IS NULL` có điều kiện; một bên thua đồng thời
  được coi là dùng lại và family bị revoke, trừ khi đó là cùng client trong
  cửa sổ ân hạn `frontend` (§4d), khi đó nó nhận kế nhiệm của bên thắng.
- **Session verify ghim audience (M5).** `verifyCustomJwt` yêu cầu
  `aud ∈ {studio, frontend}`; một JWT `email-verify`/`password-reset` một-mục
  đích không bao giờ có thể bị replay như một session token. Các token được
  đúc trước khi audience-theo-realm tồn tại sẽ bị từ chối → người giữ phải
  re-authenticate.
- **`/refresh` kiểm tra lại realm (M4).** Membership được xác minh lại và
  audience được tính lại từ `appAccess` *hiện tại* của role ở mỗi lần gia hạn.
- **IP client ngoài Cloudflare (H2, B160).** Trên runtime Docker/Node, IP
  client là TCP socket peer. `X-Forwarded-For` chỉ được dùng khi peer đó nằm
  trong `LUMIBASE_TRUSTED_PROXIES`, và được duyệt từ phải sang trái qua các
  proxy có trong danh sách, nên phần bên trái do client tự viết bị bỏ qua.
  Trên Node, `CF-Connecting-IP` hoàn toàn không được tin. Vì vậy client không
  thể xoay header để thoát giới hạn theo IP, cũng không thể gộp mọi caller vào
  một bucket `unknown`. Cloudflare Workers vẫn dùng `CF-Connecting-IP`.

Giới hạn đã biết — **follow-up được theo dõi, chưa vá** (chấp nhận hoặc xử lý
trước khi dựa vào chúng trong một triển khai thù địch):

- **M2 — không có vòng đời session tuyệt đối.** Xoay refresh cấp một TTL mới ở
  mỗi bước, nên một chuỗi refresh ít nhất một lần trong mỗi cửa sổ refresh-TTL
  sẽ sống vô thời hạn. Chỉ một lần đổi mật khẩu (vốn revoke tất cả token) hoặc
  logout/session-revoke tường minh mới kết thúc nó. Thêm một mức chặn
  family-origin nếu cần một giới hạn tuyệt đối.
- **L2 — cookie refresh scope theo host xuyên các tenant.** Cookie
  `lumibase_refresh` dùng một tên cho mỗi host; trên một triển khai
  multi-tenant chia sẻ host, đăng nhập vào site B ghi đè cookie của site A
  (một lời gọi `/refresh` sau đó của cookie site-A sẽ 401 và xóa). Transport
  body-token không bị ảnh hưởng — các SPA cross-tenant nên ưu tiên nó.

Ghi chú vận hành — unique index `lower(email)` (`0006`) tạo thất bại nếu bảng
`users` đã chứa các email trùng lặp không phân biệt hoa/thường. Khử trùng lặp
trước:

```sql
SELECT lower(email), count(*) FROM users GROUP BY 1 HAVING count(*) > 1;
```
