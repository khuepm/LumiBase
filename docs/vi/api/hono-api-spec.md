---
title: Đặc tả Hono API — LumiBase
version: 120
lastUpdated: 2026-12-30T22:18:21.655Z
sourceLang: en
translatedFrom: en
sourceHash: c6c1149b697231c0
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-30T22:18:21.655Z
codeVerifiedHash: c6c1149b697231c0
codeVerifiedClaims: 1008
---

<!-- check-parity: allow inline-code -->

# Đặc tả Hono API — LumiBase

> **Dành cho AI agent:** Trang này cũng có sẵn dưới dạng Markdown sạch. Thêm `/index.md` vào bất kỳ URL tài liệu LumiBase nào.
>
> **Base URL:** `https://api.<your-site>.lumibase.dev` (hoặc `http://localhost:1989` trong môi trường phát triển local)
>
> Tất cả điểm cuối đều được đánh phiên bản dưới `/api/v1`. Mọi request phải bao gồm:
> - `Authorization: Bearer <token>` — `token` đăng nhập, hoặc API key (`lbk_…`)
> - `X-Lumi-Site: <siteId>` — định danh site (hoặc được định tuyến qua subdomain)

---

## Cấu trúc Response

Tất cả phản hồi đều tuân theo cấu trúc sau:

```json
{
  "data": <T>,
  "meta": {
    "total": 123,
    "page": 1,
    "pageSize": 50,
    "filter_count": 50
  }
}
```

Phản hồi lỗi:

```json
{
  "errors": [
    {
      "code": "PERMISSION_DENIED",
      "message": "You don't have permission to read field 'secret'.",
      "path": ["fields", "secret"],
      "extensions": { "reason": "field_policy" }
    }
  ]
}
```

### Mã lỗi (Error codes)

| Mã | HTTP | Mô tả |
|------|------|-------------|
| `PERMISSION_DENIED` | 403 | Kiểm tra policy thất bại |
| `RECORD_NOT_FOUND` | 404 | Mục không tồn tại hoặc không hiển thị với role này |
| `VALIDATION_FAILED` | 400 | Lỗi xác thực schema dữ liệu đầu vào |
| `CONFLICT` | 409 | Vi phạm ràng buộc duy nhất (unique constraint) |
| `RATE_LIMITED` | 429 | Vượt quá giới hạn tốc độ — tuân thủ `Retry-After` |
| `RATE_LIMIT_UNAVAILABLE` | 503 | Cache phía sau của rate limiter không khả dụng và bản triển khai chạy throttle ở chế độ **fail-closed** (`LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true`). Tạm thời — thử lại với lùi thời gian (backoff). Không xuất hiện trong cấu hình mặc định fail-open |
| `SITE_NOT_FOUND` | 404 | Header `X-Lumi-Site` trỏ tới tenant không tồn tại |
| `TENANT_READ_ONLY` | 403 | Site đang ở chế độ chỉ đọc: `GET` / `HEAD` / `OPTIONS` được phục vụ, mọi method khác bị từ chối, trừ dưới `/api/v1/auth` (nhưng không gồm `POST /api/v1/auth/register` và `POST /api/v1/auth/site-invite`, vốn thêm một người vào site) và `/api/v1/me` và các route ticket realtime. `reasonCode` của guard chỉ có khi người gọi là thành viên hoặc API key của site. Chỉ phát ra khi deployment đăng ký một tenant state guard — xem [Điểm mở rộng nền tảng](../architecture/platform-extension-points.md#tenant-state-guard) |
| `TENANT_SUSPENDED` | 403 | Site đang bị đình chỉ: mọi request có xác thực bị từ chối, trừ `/api/v1/auth` (ngoại trừ `POST /api/v1/auth/register` và `POST /api/v1/auth/site-invite`) và `/api/v1/me/data-export`. Chỉ thành viên hoặc API key của site nhận mã này; người khác, và mọi bề mặt công khai, nhận `404 TENANT_NOT_FOUND` thay vào đó. Chỉ phát ra khi deployment đăng ký một tenant state guard |
| `TOKEN_EXPIRED` | 401 | JWT đã hết hạn — làm mới và thử lại |
| `SKILL_DENIED` | 403 | AI skill yêu cầu một capability mà phiên làm việc thiếu |
| `HITL_REQUIRED` | 202 | Thao tác nguy hiểm cần sự phê duyệt của con người (Human-In-The-Loop) |
| `VALIDATION` | 400 | Payload organization không hợp lệ |
| `SCOPE_NOT_ALLOWED` | 400 | Organization key phải được tạo qua API organization |
| `ORGANIZATION_FORBIDDEN` | 403 | Phạm vi credential hoặc role organization không cho phép thao tác |
| `ORG_SIGNUP_DISABLED` | 403 | Tạo organization bị tắt đối với bên gọi này |
| `SITE_NOT_IN_ORGANIZATION` | 403 | Site đã chọn không thuộc organization của key |
| `ORGANIZATION_NOT_EMPTY` | 409 | Organization phải không còn site trước khi xóa |
| `LAST_OWNER` | 409 | Phải giữ ít nhất một owner |
| `REQUESTER_REVOKED` | 409 | Bên yêu cầu không còn quyền organization hiện tại |
| `APPROVAL_ALREADY_DECIDED` | 409 | Quyết định phê duyệt trái ngược đã được commit |
| `POOLED_ACCOUNT_STUDIO_ROLE` | 409 | Tài khoản thuộc identity pool của một site không thể giữ role có quyền Studio (#1202) |
| `SITE_HAS_END_USERS` | 409 | Site đã có người dùng cuối ở pool mặc định nên không thể gán identity pool (`members` = số lượng) (#1202) |
| `IMPERSONATION_FORBIDDEN` | 403 | Access token mang claim `act` (RFC 8693), và thao tác tự phục vụ (`action`: `password`, `mfa`, `linked_identities`, `sessions`, `consents`, `account_deletion`, `data_export`, `api_keys`) chỉ chủ tài khoản được làm (#1250) |
| `ACCOUNT_NOT_VERIFIED` | 403 | Đăng nhập đúng mật khẩu vào tài khoản chưa xác minh địa chỉ email; tài khoản bị tạm ngưng là `ACCOUNT_DISABLED` (#1250) |
| `SUSPENSION_SOURCE_MISMATCH` | 409 | `PATCH /users/:id` không thể kích hoạt lại tài khoản do nguồn khác (`suspendedBy`: `directory_sync`, `anomaly`) tạm ngưng (#1250) |
| `LIMIT_EXCEEDED` | 429 / 403 | Entitlement resolver đã đăng ký từ chối: `429` với dimension theo request (`api.requests`, `delivery.requests`), `403` với dimension đếm (`sites`, `seats`, `hostnames`, `storage.bytes`, `agent.runs`) kèm `dimension`, `limit`, `retryable`, `current` và `helpUrl` / `upgradeUrl` tuỳ chọn. Không bao giờ xuất hiện khi không có resolver nào được đăng ký. Xem [Platform extension points](../architecture/platform-extension-points.md#dimension-đếm) |

> **Giới hạn mềm.** Khi có entitlement resolver được đăng ký, response có thể kèm
> `X-Lumi-Entitlement-Warning: <dimension>; code=<code>[; limit=<n>][; current=<n>]`
> khi một dimension đếm sắp chạm giới hạn. Request vẫn thành công; header chỉ để
> thông báo.

> **Tín hiệu Deprecation.** Một điểm cuối sắp ngưng hoạt động sẽ trả về các header response IETF `Deprecation` và `Sunset` (RFC 8594) cộng với `Link rel="deprecation"` dẫn tới changelog. Phía client nên log các header này và chuyển đổi trước ngày `Sunset`. Xem `docs/en/security/owasp-api-top-10-audit.md` (API9).

---

## Tham số truy vấn chuẩn (List endpoints)

| Tham số | Ví dụ | Mô tả |
|-----------|---------|-------------|
| `fields` | `fields=id,title,author.name` | Chọn các trường cụ thể + quan hệ lồng nhau |
| `filter` | `filter[status][_eq]=published` _hoặc_ `filter={"status":{"_eq":"published"}}` | Lọc bằng toán tử quy tắc — xem [Định dạng bộ lọc](#filter-forms) |
| `sort` | `sort=-updated_at,title` | Phân cách bằng dấu phẩy, tiền tố `-` cho DESC (giảm dần) |
| `page` | `page=2` | Số trang (bắt đầu từ 1) |
| `limit` | `limit=25` | Số mục mỗi trang (tối đa 200) |
| `aggregate[count]` | `aggregate[count]=*` | Các hàm gom nhóm (aggregate) |
| `groupBy` | `groupBy=status` | Gom nhóm kết quả aggregate |
| `deep` | `deep[author][fields]=name,avatar` | Tham số truy vấn cho quan hệ lồng nhau; quan hệ to-many còn nhận `deep[tags][limit]` |

> Tìm kiếm toàn văn (Full-text search) là một **điểm cuối riêng biệt**, `GET /api/v1/search` (MeiliSearch), không phải tham số của list-endpoint. Nó hỗ trợ truy vấn đơn collection lẫn xuyên collection (bỏ qua `collection`) và không phân biệt dấu tiếng Việt. `locale=<code>` tìm và trả về field translatable theo một ngôn ngữ; `POST /api/v1/search/reindex` (site admin) dựng lại document của một collection theo từng trang và xoá document không có item còn sống (`orphanScan`). Không tìm được theo field mã hoá và chúng không có trong hit. Các hit được kiểm với item hiện tại (`meta.liveChecked`), và `meta.failedCollections` nêu các collection không tìm được. Xem [features/search.md](../features/search.md).

### Toán tử bộ lọc (Filter operators)

| Toán tử | Mô tả |
|----------|-------------|
| `_eq` | Bằng (Equals) |
| `_neq` | Khác (Not equals) |
| `_lt`, `_lte`, `_gt`, `_gte` | So sánh (<, <=, >, >=) |
| `_in`, `_nin` | Nằm trong / Không nằm trong mảng |
| `_null`, `_nnull` | Là null / Khác null |
| `_contains`, `_icontains` | Chứa (phân biệt / không phân biệt hoa thường) |
| `_starts_with`, `_ends_with` | Tiền tố / Hậu tố chuỗi |
| `_between` | Khoảng (mảng hai phần tử) |
| `_and`, `_or` | Gom nhóm logic |
| `_json_contains` | JSONB `@>` — chứa giá trị / sub-object / phần tử mảng |
| `_has_key` | Trường JSON object có chứa key này |
| `_has_any_keys`, `_has_all_keys` | Trường JSON object chứa bất kỳ / tất cả các key này (mảng chuỗi) |
| `_near`, `_within_bbox` | Trường geopoint: trong bán kính `{ lat, lng, radius }` mét / trong khung `[minLng, minLat, maxLng, maxLat]` — xem [Trường geopoint](../features/geopoint.md) |

**Tìm kiếm bên trong JSON.** Một key trường lọc có thể là **đường dẫn dấu chấm** vào trường JSON/JSONB lồng nhau — ví dụ `filter={"metadata.author.country":{"_eq":"VN"}}` biên dịch thành tra cứu `data #>> '{metadata,author,country}'`. Các phân đoạn đường dẫn bị giới hạn trong `[A-Za-z0-9_]` và được bind dưới dạng tham số (an toàn trước SQL injection); độ sâu tối đa là 8. Các toán tử `_json_contains` / `_has_*` chạy trên JSONB và sử dụng index GIN hiện có. Các key cấp cao nhất và các trường cấu trúc hoạt động chính xác như trước.

**Sắp xếp và lọc qua quan hệ.** Khi phân đoạn đầu của key có dấu chấm là một quan hệ many-to-one của collection, key đó chỉ một field của item liên kết thay vì đường dẫn JSON: `sort=author.name`, `filter[author.name][_starts_with]=Ad`. Chỉ một cấp; quan hệ to-many không sắp xếp hay lọc được. Người dùng cần quyền đọc collection liên kết và field đó, nếu không request bị từ chối với `403 FIELD_FORBIDDEN` trước khi chạy truy vấn — cùng câu trả lời như với field bị ẩn của collection. Chỉ những dòng liên kết người dùng được đọc, trong `publicationState` được yêu cầu, mới tham gia; item có dòng liên kết nằm ngoài phạm vi đó được sắp như thể field rỗng và không khớp. Xem [Editorial UX](../features/editorial-ux.md#sorting-and-filtering-through-a-relation).

**So sánh theo kiểu (Cast_Rule).** Giá trị item được lưu dạng JSONB, nên phép so sánh thô là so sánh chuỗi (`'10' > '9'` là false). Vì vậy `_eq`, `_neq`, `_in`, `_nin`, `_gt`, `_gte`, `_lt` và `_lte` ép kiểu cả hai vế theo kiểu dữ liệu:

| Trường / giá trị | Phép so sánh |
|------------------|--------------|
| Trường cấp cao nhất kiểu `integer`, `bigInteger`, `decimal`, `float` | `numeric` |
| Trường cấp cao nhất kiểu `boolean` | `boolean` |
| Trường cấp cao nhất kiểu `date`, `datetime`, `timestamp` | `timestamptz` |
| Đường dẫn lồng nhau, trường `json` hoặc key không có trong schema, với giá trị JSON là số / boolean | `numeric` / `boolean`, suy ra từ giá trị |
| Mọi trường hợp khác (`string`, `text`, `uuid`, giá trị chuỗi trên đường dẫn lồng nhau) | chuỗi, như trước |

Vế dữ liệu được ép kiểu có kiểm tra trước: một dòng có giá trị không giống kiểu đích (ví dụ `"n/a"` trong trường `decimal`) được so sánh như `NULL` và bị loại, thay vì làm hỏng cả truy vấn. Giá trị lọc không ép kiểu được (ví dụ `{"price":{"_gt":"cheap"}}`) bị từ chối với `400 INVALID_FILTER`. Các toán tử chuỗi (`_contains`, `_starts_with`, `_ends_with`) luôn so sánh chuỗi. Sắp xếp theo trường số, boolean hoặc ngày ở cấp cao nhất dùng cùng phép ép kiểu, nên `sort=-price` sắp theo thứ tự số. Các trường cấu trúc (`id`, `status`, `sort`, `created_at`, …) giữ kiểu cột gốc.

```
GET /api/v1/items/products?filter={"price":{"_gt":10}}&sort=-price
GET /api/v1/items/products?filter={"metadata.rating":{"_gte":4.5}}
```

Để một bộ lọc có kiểu trên đường dẫn được truy vấn nhiều dùng được index, hãy hỏi [index advisor](#json-path-index-advisor) để lấy DDL khớp.

### Định dạng bộ lọc (Filter forms)

List endpoints chấp nhận tham số truy vấn `filter` ở **hai định dạng tương đương** — dùng định dạng nào thuận tiện hơn. Cả hai đều tạo ra cùng một filter object ở phía server.

**1. Dạng ngoặc vuông (Bracket form)** — tiện dụng cho URL viết tay và HTML form:

```
GET /api/v1/items/articles?filter[status][_eq]=published&filter[views][_gte]=100
```

- Lồng nhau ánh xạ trực tiếp: `filter[field][_op]=value`.
- Giá trị được ép kiểu: `true`/`false` → boolean, `null` → null, số nguyên/thập phân sạch → number (chuỗi có số 0 ở đầu như `007` giữ nguyên chuỗi), mọi thứ khác → string.
- Toán tử mảng (`_in`, `_nin`, `_between`) chấp nhận các giá trị phân cách bằng dấu phẩy: `filter[status][_in]=published,scheduled`. Một danh sách `_in` / `_nin` chứa tối đa 1000 giá trị; dài hơn thì bị từ chối với `400 INVALID_FILTER`.
- Các nhóm logic dùng chỉ số phân đoạn: `filter[_and][0][status][_eq]=published`.

**2. Dạng JSON (JSON form)** — tốt hơn cho các bộ lọc phức tạp/lập trình và SDK:

```
GET /api/v1/items/articles?filter={"status":{"_eq":"published"}}
```

> Nếu **cả hai** đều được cung cấp trong cùng một request, **dạng JSON sẽ ưu tiên**. Một `filter` JSON sai định dạng trả về `400 VALIDATION`; key ngoặc vuông sai định dạng sẽ bị bỏ qua thay vì làm thất bại toàn bộ request.

---

## 1. Auth

> **Captcha (#1261):** trên site có setting `auth.captcha` đang bật,
> `register`, `login`, `forgot-password`, `otp/request`, `magic-link/request`
> và `resend-verification` cần token Turnstile trong trường body `captchaToken`
> (`403 CAPTCHA_REQUIRED` / `CAPTCHA_INVALID`; khi nhà cung cấp gặp sự cố thì
> theo chính sách khi lỗi của site: `503 CAPTCHA_UNAVAILABLE` hoặc giới hạn chặt hơn).
> `GET /api/v1/auth/password-policy` trả site key và các action trong
> `data.captcha`. Đăng nhập của nhân sự (`realm: "studio"`) không bị yêu cầu
> captcha. Xem [Chống bot](../security/captcha.md).

| Phương thức | Đường dẫn | Auth | Mô tả |
|--------|------|------|-------------|
| `POST` | `/api/v1/auth/login` | public | Đổi email + mật khẩu lấy access JWT + rotating refresh token (hoặc một MFA challenge khi cần yếu tố thứ hai) |
| `POST` | `/api/v1/auth/register` | public | Đăng ký subscriber tự phục vụ (generic 202, chống liệt kê tài khoản, giới hạn tốc độ) |
| `POST` | `/api/v1/auth/verify-email` | public | Kích hoạt tài khoản tự phục vụ từ token gửi qua email |
| `POST` | `/api/v1/auth/resend-verification` | public | Gửi lại email kích hoạt (generic 202, giới hạn tốc độ) |
| `POST` | `/api/v1/auth/forgot-password` | public | Gửi email link đặt lại mật khẩu cho tài khoản có quyền truy cập site này (generic 202, giới hạn tốc độ) |
| `POST` | `/api/v1/auth/reset-password` | public | Sử dụng token đặt lại, thiết lập mật khẩu mới, thu hồi các refresh token trên mọi site |
| `POST` | `/api/v1/auth/accept-invite` | public | Đặt mật khẩu đầu tiên cho đồng đội được mời từ link trong email mời và kích hoạt tài khoản (dùng một lần) |
| `POST` | `/api/v1/auth/site-invite` | public | Xem trước hoặc chấp nhận link tham gia mà một tài khoản đã có nhận được khi một site mời nó; chỉ `accept` mới thêm membership |
| `POST` | `/api/v1/auth/refresh` | public | Xoay vòng (rotate) refresh token (cookie hoặc body) → access JWT mới + refresh token mới |
| `POST` | `/api/v1/auth/logout` | public | Thu hồi họ (family) refresh token được xuất trình + xóa cookie |
| `GET` | `/.well-known/jwks.json` | public | Khoá công khai (JWK Set) để kiểm token phiên ES256; `404` khi chưa cấu hình khoá ký — xem [Khoá ký token](../operations/token-signing-keys.md) |
| `POST` | `/api/v1/auth/verify-totp` | public | Chặng thứ hai của login hai bước (Studio, hoặc `frontend` trên site đã bật `auth.frontendMfa`) — đổi MFA challenge token + TOTP code (hoặc recovery code) lấy một session |
| `POST` | `/api/v1/auth/email-otp/send` | public | Gửi mã sáu chữ số qua email cho challenge `frontend` có `methods` chứa `email_otp` → `202` |
| `POST` | `/api/v1/auth/verify-email-otp` | public | Hoàn tất challenge `frontend` bằng mã đã gửi (mã đúng thì tiêu challenge; mã sai dùng một trong 5 lần thử của nó) → session, `amr: ["pwd","otp"]` |
| `POST` | `/api/v1/auth/otp/request` | public | Mã đăng nhập không mật khẩu cho realm frontend (`auth.frontendMfa.passwordless`); `202` chung |
| `POST` | `/api/v1/auth/otp/verify` | public | Đổi mã không mật khẩu → session `frontend`, `amr: ["email_otp"]` |
| `POST` | `/api/v1/auth/magic-link/request` | public | Gửi link đăng nhập dùng một lần tới `redirectUrl` (một trong các `auth.frontendMfa.origins` của site); `202` chung |
| `POST` | `/api/v1/auth/magic-link/verify` | public | Đổi token của link → session `frontend`, `amr: ["email_link"]` |
| `GET` | `/api/v1/auth/me` | bearer | Lấy thông tin người dùng hiện tại |
| `GET` | `/api/v1/me/tfa` | bearer | Trạng thái enroll TOTP (`{ enabled, enrolledAt, recoveryCodesRemaining }`) |
| `POST` | `/api/v1/me/tfa/setup` | bearer | Bắt đầu enroll (step-up mật khẩu) → `secret` + `otpauthUrl` dùng một lần |
| `POST` | `/api/v1/me/tfa/confirm` | bearer | Xác nhận enroll bằng một code sống → recovery code dùng-một-lần + `session` (cặp token đã xác minh 2FA, chỉ với yếu tố đầu tiên) |
| `POST` | `/api/v1/me/tfa/recovery-codes` | bearer | Tạo lại recovery code (mật khẩu + TOTP code) |
| `DELETE` | `/api/v1/me/tfa` | bearer | Tắt TOTP (mật khẩu + một TOTP code hoặc một recovery code); thu hồi session và tăng `tokenVersion` |
| `POST` | `/api/v1/auth/passkey/options` | public | Options xác thực passkey: có `challengeToken` = yếu tố thứ hai, không có = đăng nhập staff không mật khẩu, có `realm: "frontend"` = đăng nhập không mật khẩu vào frontend của site này → `{ ceremonyId, options }` |
| `POST` | `/api/v1/auth/passkey/verify` | public | Hoàn tất nghi thức passkey → cùng payload session với login (`amr` chứa `webauthn`, `tfaVerified`) |
| `GET` | `/api/v1/me/passkeys` | bearer | Các passkey của người gọi + `recoveryCodesRemaining`, `totpEnabled`, `available` |
| `POST` | `/api/v1/me/passkeys/registration-options` | bearer | Bắt đầu đăng ký passkey (step-up mật khẩu) → `{ ceremonyId, options }` |
| `POST` | `/api/v1/me/passkeys` | bearer | Hoàn tất đăng ký → `{ passkey, recoveryCodes, session }` (chỉ có code và `session` khi là yếu tố đầu tiên) |
| `PATCH` | `/api/v1/me/passkeys/:id` | bearer | Đổi tên passkey |
| `DELETE` | `/api/v1/me/passkeys/:id` | bearer | Xóa passkey (mật khẩu); yếu tố thứ hai cuối cùng sẽ thu hồi session và tăng `tokenVersion` |
| `POST` | `/api/v1/me/passkeys/recovery-codes` | bearer | Tạo lại recovery code (mật khẩu + phiên mở bằng passkey) |
| `POST` | `/api/v1/me/change-password` | bearer | Xác nhận mật khẩu hiện tại, đặt hash mới, thu hồi refresh token trên mọi site + tăng `tokenVersion` |
| `GET` | `/api/v1/me/sessions` | bearer | Liệt kê các phiên hoạt động của người gọi (live refresh tokens, đã ẩn thông tin nhạy cảm) |
| `DELETE` | `/api/v1/me/sessions/:id` | bearer | Thu hồi một phiên làm việc của người gọi |
| `DELETE` | `/api/v1/me/sessions` | bearer | Thu hồi tất cả các phiên làm việc của người gọi; `?scope=others` giữ lại phiên hiện tại |
| `GET` | `/api/v1/me/metadata` | bearer | `publicMetadata` của người gọi trên site này |
| `GET` | `/api/v1/me/security-history` | bearer | Các sự kiện bảo mật của chính người gọi (đăng nhập, thiết bị mới, đổi mật khẩu/MFA, thu hồi phiên), đã che bớt; `?cursor=&limit=&scope=site\|account` — xem [Lịch sử bảo mật](../security/security-history.md) |
| `GET` | `/api/v1/me/security-history/export` | bearer | Tải về cùng lịch sử đó; `?format=json\|csv&scope=` (tối đa 5.000 dòng, 10 lần xuất / 15 phút) |
| `GET` | `/api/v1/auth/social/providers` | public | Các provider đăng nhập mạng xã hội đang bật cho site |
| `POST` | `/api/v1/auth/social/:provider/start` | public | Bắt đầu đăng nhập với provider có sẵn (Google / Apple / GitHub) hoặc provider OIDC / OAuth 2.0 tổng quát đã cấu hình (PKCE) → `authorizationUrl` |
| `GET`/`POST` | `/api/v1/auth/social/callback/:siteId/:provider` | provider | Callback của provider (`POST` = `form_post` của Apple); redirect về URI trong allow-list kèm code dùng một lần |
| `POST` | `/api/v1/auth/social/exchange` | public | Đổi code dùng một lần bằng `codeVerifier` của client → phiên (`aud: frontend`) |
| `GET` | `/api/v1/me/identities` | bearer | Các danh tính đăng nhập đã liên kết + `hasPassword` |
| `POST` | `/api/v1/me/identities/:provider/link` | bearer | Bắt đầu liên kết một provider với tài khoản đang đăng nhập |
| `POST` | `/api/v1/me/identities/complete` | bearer | Hoàn tất liên kết (code dùng một lần + `codeVerifier`) |
| `DELETE` | `/api/v1/me/identities/:id` | bearer | Huỷ liên kết một provider (không bao giờ là cách đăng nhập cuối cùng) |
| `POST` | `/api/v1/auth/anonymous` | public | Tạo tài khoản khách (ẩn danh) và đăng nhập; bật theo từng site (`auth.anonymous`), giới hạn tần suất theo IP — xem [Tài khoản ẩn danh](../security/anonymous-accounts.md) |
| `GET` | `/api/v1/me/anonymous` | bearer | `{ isAnonymous, expiresAt }` của tài khoản đang đăng nhập |
| `POST` | `/api/v1/me/anonymous/upgrade/email` | bearer | Nâng cấp tài khoản khách: gửi mã tới `{ email, password? }` (cùng một `202` dù địa chỉ còn trống hay không) |
| `POST` | `/api/v1/me/anonymous/upgrade/email/verify` | bearer | Hoàn tất nâng cấp bằng `{ code }` → vẫn tài khoản đó, phiên mới |
| `GET` | `/api/v1/admin/social-providers` | site-admin | Cấu hình provider mạng xã hội theo site (secret chỉ ghi) |
| `GET` | `/api/v1/admin/social-providers/presets` | site-admin | Preset provider tổng quát (Microsoft, Facebook, LINE, Zalo) |
| `PUT`/`DELETE` | `/api/v1/admin/social-providers/:provider` | site-admin | Cấu hình / xoá một provider — xem [Social login](../security/social-login.md) |
| `POST` | `/api/v1/users/subscriber-access` | site-admin | Cấp quyền `read` cho subscriber trên một collection (Policy DSL) |
| `GET`/`DELETE` | `/api/v1/users/subscriber-access[/:collection]` | site-admin | Liệt kê / thu hồi quyền đọc của subscriber |
| `GET` | `/api/v1/me/preferences` | bearer | Blob tùy chọn của người dùng hiện tại (toàn cục identity) |
| `PATCH` | `/api/v1/me/preferences` | bearer | Gộp nông (shallow-merge) bản vá tùy chọn |
| `GET` | `/api/v1/me/consents` | bearer | Liệt kê các quyết định chấp thuận (consent) của người dùng hiện tại |
| `PUT` | `/api/v1/me/consents/:type` | bearer | Cấp hoặc rút lại chấp thuận (GDPR Art. 7, PDPD) |
| `GET` | `/api/v1/me/data-export` | bearer | Tải về dữ liệu cá nhân của người dùng hiện tại (GDPR Art. 15/20) |
| `GET` | `/api/v1/me/delete` | bearer | Preflight xoá tài khoản: yêu cầu xác thực lại (`password`, `secondFactors`, `recoveryCodes`, `reauthAvailable`) và `blockers` |
| `POST` | `/api/v1/me/delete/passkey-options` | bearer | Bắt đầu passkey step-up để xoá tài khoản → `{ ceremonyId, options }` |
| `POST` | `/api/v1/me/delete` | bearer | Tự xoá tài khoản (#1049): `{ confirmEmail, password?, code? \| recoveryCode? \| passkey? }`; soft delete (`status: deleted`), thu hồi mọi session trên mọi site, passkey, TOTP, recovery code và API key của user; `409` `LAST_ORGANIZATION_OWNER` / `LAST_SITE_ADMIN` / `LAST_INSTANCE_ADMIN` / `REAUTH_UNAVAILABLE` — xem [Quản lý người dùng §4e](../security/user-management.md) |
| `GET` | `/api/v1/me/restriction` | bearer | Trạng thái hạn chế xử lý dữ liệu hiện tại (GDPR Art. 18) |
| `PUT` | `/api/v1/me/restriction` | bearer | Đặt hạn chế xử lý dữ liệu (`{ restricted, reason? }`) |
| `GET` | `/api/v1/me/automated-decisions` | bearer | Các bản sửa đổi do Agent tạo trên nội dung của người dùng (GDPR Art. 22) |
| `GET` | `/api/v1/retention` | admin | Báo cáo khoảng thời gian lưu trữ (retention horizon) đã cấu hình |
| `POST` | `/api/v1/retention/run` | admin | Cắt tỉa `activity` + `notifications` đã xử lý vượt quá thời gian lưu trữ |
| `GET` | `/api/v1/activity?limit=&offset=&sort=` | site-admin | Activity log, mới nhất trước. `sort`: `created_at`, `user_id`, `action`, `collection` hoặc `ip`, tiền tố `-` cho DESC; giá trị bằng nhau xếp theo bản mới nhất, rồi id |

Các endpoint `/auth/refresh` + `/auth/logout` lấy từ Cookie yêu cầu header `X-LumiBase-Refresh` (chống CSRF). Refresh token được cung cấp dưới dạng `httpOnly` cookie và trong response body; xem `docs/en/security/user-management.md` §4d để biết TTL theo từng realm và env cookie cross-domain (`REFRESH_COOKIE_SAMESITE`/`_DOMAIN`/`_SECURE`).

> Việc xóa tài khoản (GDPR Art. 17) và Yêu cầu truy cập của chủ thể (SAR) được phục vụ bởi tính năng regulated-content-readiness tại `/api/v1/admin/erasure` và `/api/v1/admin/sar`.

**Login hai yếu tố (TOTP).** Tuỳ chọn và theo từng user. Khi một user đã enroll
TOTP đăng nhập vào realm Studio, `POST /api/v1/auth/login` **không** trả về một
session. Nó trả về một challenge:

```jsonc
// POST /api/v1/auth/login  →  200
{ "data": { "status": "mfa_required",
            "challengeToken": "eyJ…",   // aud: mfa-challenge, 5 min TTL
            "expiresIn": 300 } }

// POST /api/v1/auth/verify-totp  →  200 (cùng shape với login thường)
{ "challengeToken": "eyJ…", "code": "123456" }
// …hoặc, nếu mất authenticator:
{ "challengeToken": "eyJ…", "recoveryCode": "XXXX-XXXX-XXXX" }
```

Challenge token mang audience `mfa-challenge` nên không thể replay như một
session JWT. `jti` của nó cho phép 5 lần thử yếu tố thứ hai (được theo dõi
trong cache provider): mã sai dùng một lần, mã đúng thì tiêu challenge, nên một
challenge mở được nhiều nhất một session. Verify bị giới hạn tần suất theo user và theo IP. Verify thành công thì access
JWT được cấp với `amr: ["pwd", "totp"]`. Step-up theo policy
(`anomalyAction: 'require_mfa'`) dùng đúng luồng challenge này khi user đã
enroll TOTP, và vẫn trả `401 MFA_REQUIRED` khi họ chưa enroll.

Enroll là luồng hai bước có step-up mật khẩu: `POST /me/tfa/setup` trả secret
base32 và `otpauthUrl` một lần (không đọc lại được), rồi `POST /me/tfa/confirm`
chứng minh sở hữu bằng một code sống và trả về tám recovery code dùng-một-lần.
Khi đây là yếu tố thứ hai đầu tiên của tài khoản, response còn có
`session: { token, refreshToken, refreshTokenExpiresAt }`: chính session hiện
tại, được nâng lên trạng thái đã xác minh 2FA (giữ nguyên `sid`, `amr` thêm
`totp`), nên policy `enforceTfa` không từ chối nó ngay sau khi enroll. Refresh
cookie cũng được xoay vòng. `session` là `null` với token không có `sid`.
`POST /me/passkeys` làm tương tự với passkey đầu tiên (`amr` thêm `webauthn`).
Seed TOTP chỉ được lưu dưới dạng envelope AEAD của KeyProvider, nên enroll ở
production đòi `ENCRYPTION_KEY`; recovery code được lưu dưới dạng hash PBKDF2.
Đặt `LUMIBASE_TOTP_ISSUER` để điều khiển nhãn hiện trong app authenticator (mặc
định `LumiBase`).

`confirm` từ chối bằng `400 INVALID_CODE` (mã sai, thử lại với cùng secret),
`410 SETUP_EXPIRED` (không có setup nào đang chờ), `409 SETUP_SUPERSEDED`
(secret thuộc về một lần setup đã được bắt đầu lại sau đó) hoặc
`409 TFA_ALREADY_ENABLED` (đã xác nhận rồi, ví dụ bởi một request song song
hoặc gửi lại).

Tình trạng khoá được báo tường minh chứ không phải `500`: `setup` trả
`503 ENCRYPTION_NOT_CONFIGURED` khi deployment không có khoá active nào, còn
verify / regenerate trả `409 TFA_KEY_UNAVAILABLE` khi khoá đã bọc chính seed đó
không còn trong cấu hình. Ở trường hợp sau, `DELETE /me/tfa` chấp nhận một
**recovery code** thay cho TOTP code, để user tháo được một enrollment mà seed
của nó không còn giải mã được. Xem
[Vận hành khoá mã hoá](../operations/encryption-keys.md).

**Passkey (WebAuthn).** Khi user có thêm (hoặc chỉ có) passkey, phản hồi
`mfa_required` có thêm `methods` (`["totp"]`, `["webauthn"]` hoặc cả hai), và
challenge có thể hoàn tất bằng `POST /auth/passkey/options` +
`POST /auth/passkey/verify` thay cho `verify-totp`. Cùng hai endpoint đó khi
không có `challengeToken` cho đăng nhập staff không mật khẩu. Xem
[Passkey](../security/passkeys.md).

**Yếu tố thứ hai và đăng nhập không mật khẩu cho frontend.** Tắt, trừ khi site
đặt `auth.frontendMfa` (`mode`: `off` · `optional` · `required` · `risk`; xem
[Quản lý người dùng §4g](../security/user-management.md)). Khi đó đăng nhập
`frontend` có thể trả cùng challenge `mfa_required`, với `methods` có thể chứa
`email_otp`, hoàn tất bằng `POST /auth/email-otp/send` +
`POST /auth/verify-email-otp`; TOTP và passkey của site hoàn tất như ở trên. Mã
lỗi mà các đường này thêm vào:

| Mã | Status | Khi nào |
|---|---|---|
| `AUTH_POLICY_UNAVAILABLE` | 503 | Một đường frontend không đọc được `auth.frontendMfa` (fail closed) |
| `MFA_NOT_SUPPORTED` | 403 | Realm của challenge hoặc mode của site không cho phép yếu tố này, hoặc tài khoản đã đăng ký TOTP hay passkey (mã gửi qua email không bao giờ thay thế các yếu tố đó) |
| `INVALID_CODE` | 401 | Mã email sai, hết hạn hoặc đã dùng |
| `PASSWORDLESS_DISABLED` | 404 | Site chưa bật `passwordless` |
| `PASSWORDLESS_NOT_ALLOWED` | 403 | Tài khoản được vào Studio trên site này, đã enroll yếu tố thứ hai, hoặc thuộc nhiều hơn site này (site khác, một tổ chức, tài khoản bootstrap) |
| `REDIRECT_NOT_ALLOWED` | 400 | `redirectUrl` không nằm trên một trong các origin của site |
| `MAGIC_LINK_INVALID` | 401 | Link đăng nhập không tồn tại, hết hạn hoặc đã dùng |
| `PASSKEY_NOT_ENABLED` | 403 | Passkey frontend đang tắt với site này |
| `PASSKEY_REALM_MISMATCH` | 403 | Passkey frontend của một tài khoản đăng nhập qua Studio |
| `SETTING_INVALID` | 400 | `POST /settings` với giá trị `auth.frontendMfa` không hợp lệ, hoặc một setting quota AI (`aiGeneration`, `aiEmbedding`, `aiRerank`) có field không xác định hoặc không phải số nguyên lớn hơn hoặc bằng mức tối thiểu |

**Quản lý chấp thuận (Consent management)** (`:type` ∈ `marketing` · `analytics` · `personalization` · `functional` · `sale_share`):

```jsonc
// PUT /api/v1/me/consents/marketing
{ "granted": true, "source": "preference_center", "version": "v1" }

// Response
{ "data": { "consentType": "marketing", "granted": true,
            "grantedAt": "2026-06-24T10:00:00.000Z", "withdrawnAt": null,
            "source": "preference_center", "version": "v1",
            "updatedAt": "2026-06-24T10:00:00.000Z" } }
```

Mỗi thay đổi sẽ ghi lại một sự kiện audit `consent_granted` / `consent_withdrawn`. Chỉ người dùng (không phải API key) mới có thể quản lý chấp thuận. Trạng thái hiện tại được lưu theo `(site_id, user_id, consent_type)` trong `user_consents`; lịch sử đầy đủ nằm trong log audit.

**Hủy đăng ký email & chặn gửi (CAN-SPAM):**

| Phương thức | Đường dẫn | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/email/unsubscribe?token=…` | public | Hủy đăng ký 1-click (hiển thị trang xác nhận HTML) |
| `POST` | `/api/v1/email/unsubscribe` | public | RFC 8058 1-click (token trong query hoặc form body) |
| `GET` | `/api/v1/email/suppressions` | admin | Liệt kê các địa chỉ bị chặn |
| `POST` | `/api/v1/email/suppressions` | admin | Thêm địa chỉ bị chặn (`{ email, reason? }`) |
| `DELETE` | `/api/v1/email/suppressions/:email` | admin | Xóa địa chỉ khỏi danh sách chặn (đăng ký lại) |

Token hủy đăng ký là một HS256 JWT không lưu trạng thái (`{ siteId, email }`, không hết hạn) được ký bằng `JWT_SECRET`. Việc gửi email Marketing (`EmailModuleService.send({ category: 'marketing' })`) sẽ lọc người nhận đối chiếu với `email_suppressions` trước khi gửi. Việc hủy đăng ký / chặn gửi ghi nhận audit `email_unsubscribed` / `email_suppressed` / `email_unsuppressed`.

**Trang auth hosted** (site không có frontend web; xem
[Quản lý người dùng §4h](../security/user-management.md#4h-trang-auth-do-instance-phục-vụ-site-không-có-frontend-web)):

| Method | Path | Auth | Mô tả |
|--------|------|------|-------|
| `GET` | `/api/v1/hosted-auth/verify-email?site=…#token=…` | public | Trang xác thực email (HTML); `404` trừ khi setting site `auth.hostedPages.enabled` là `true` |
| `GET` | `/api/v1/hosted-auth/reset-password?site=…#token=…` | public | Trang đặt lại mật khẩu (HTML); cùng điều kiện |
| `GET` | `/api/v1/hosted-auth/hosted-auth.js` | public | Script của trang; gọi `POST /api/v1/auth/verify-email` / `reset-password` |

Site lấy từ host khi host là domain của một site (`?site=` khác trả `400`), nếu không thì từ `?site=`.

**Tùy chọn & hành động lưu.** `PATCH /api/v1/me/preferences` gộp nông bản vá đã xác thực vào `users.preferences` (các phần khác như `language` / `keybindings` được giữ nguyên). Gửi `{ "saveAction": "stay" | "return" | "create_new" }` để đặt điều hướng sau khi lưu của trình chỉnh sửa Studio; gửi `{ "saveAction": null }` để quay về mặc định của site (`sites.default_save_action`, đặt qua `PATCH /api/v1/site`). Enum không hợp lệ → 400.

### Release flags

Tính năng merge vào `main` ở trạng thái dark được phát hành cho từng deployment
bằng một manifest có chữ ký, và được chọn bật theo từng site. Hướng dẫn đầy đủ:
[Release flags](../features/release-flags.md).

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/release-flags` | member | `{ key, enabled }[]` chỉ gồm flag đã phát hành của site đang chọn; admin của site nhận mọi flag cùng stage, `releasedBy`, `enabledBy` (`release` / `site` / `organization` / `site-default`), `siteValue`, `organizationValue`, owner và `removeBy` |
| `PUT` | `/api/v1/release-flags/site` | site-admin | Body `{ flags: { "<key>": true \| false \| null } }`; `null` xoá lựa chọn. Các công tắc có trước registry (`content-os.*`, `ai-decisions.flows`/`drift`) được ghi vào object settings gốc (`contentOs`, `aiDecisions`). `400 UNKNOWN_FLAG` / `NOT_SITE_TOGGLE`; `403 HUMAN_REQUIRED` khi API key hoặc token của connector bật một flag `humanOnly`. Được ghi vào lịch sử tính năng |
| `GET` | `/api/v1/orgs/{orgId}/release-flags` | thành viên org (`org:read`) | Các flag mà organization đặt mặc định được: trạng thái phát hành, `siteDefault`, `organizationValue`. Vai trò không có `org:settings:write` chỉ thấy flag đã phát hành |
| `PUT` | `/api/v1/orgs/{orgId}/release-flags` | owner/admin của org (`org:settings:write`), chỉ người | Body `{ flags: { "<key>": true \| false \| null } }`; `null` xoá mặc định. Lựa chọn riêng của site vẫn thắng. `400 UNKNOWN_FLAG` / `NOT_SITE_TOGGLE` / `NOT_ORGANIZATION_DEFAULT`; `403` với key organization |
| `GET` | `/api/v1/release-flags/manifest` | bootstrap admin | Manifest đã chấp nhận, các key id được tin cậy, cấu hình pull, kết quả lần pull gần nhất trong process này (`lastPull`) và lịch sử pull chung của deployment (`pullHistory`) |
| `PUT` | `/api/v1/release-flags/manifest` | bootstrap admin | Body `{ keyId, payload, signature }` (Ed25519 trên payload sau khi giải base64). `422` / `409` `MANIFEST_REJECTED` kèm `reason` |
| `POST` | `/api/v1/release-flags/manifest/pull` | bootstrap admin | Tải ngay từ `LUMIBASE_RELEASE_MANIFEST_URL`. `409 PULL_NOT_CONFIGURED`, `502 PULL_FAILED` |

Các endpoint manifest từ chối API key. Route có gắn cờ trả `404 NOT_FOUND` khi
cờ đang tắt, giống một route không tồn tại.

### Feature discovery

Những tính năng bổ sung mà một deployment cung cấp cho site đang chọn, để client
bỏ qua UI của các module chưa được cài. Hướng dẫn:
[Điểm mở rộng nền tảng](../architecture/platform-extension-points.md#feature-gate).

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/features` | member | `{ data: { features: string[] } }` — tên các tính năng, đã sắp xếp, không trùng lặp. Luôn là `{ "features": [] }` trừ khi deployment đăng ký một feature gate. `Cache-Control: private, no-store` |

Danh sách chỉ mô tả phần bổ sung. Không endpoint có sẵn nào được bật tắt theo nó.

### Feature catalog

Trạng thái, phép kiểm, thay đổi và lịch sử của từng tính năng trên site. Chỉ
admin của site. API key không bật được flag `humanOnly` và không đổi được trường
cấu hình chỉ con người được đổi (`403 HUMAN_REQUIRED`). Hướng dẫn:
[Vòng đời tính năng](../features/feature-lifecycle.md).

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/feature-catalog` | site-admin | Mọi tính năng kèm trạng thái trên site: công tắc, giá trị cấu hình, phụ thuộc, tắt nó thì gây ra điều gì |
| `GET` | `/api/v1/system/feature-catalog/features/:key` | site-admin | Một tính năng, thêm JSON Schema của từng trường cấu hình, `requires` và `checks`. `404 FEATURE_NOT_FOUND` |
| `POST` | `/api/v1/system/feature-catalog/features/:key/preflight` | site-admin | Body `{ change?: { flags?, config?, unset? } }` → `{ ok, findings, fingerprint, effective }`. Không đổi gì |
| `GET` | `/api/v1/system/feature-catalog/features/:key/verify` | site-admin | `{ ok, findings, checkedAt }` cho tính năng ở trạng thái hiện tại |
| `POST` | `/api/v1/system/feature-catalog/features/:key/changes` | site-admin | Body `{ flags?, config?, unset?, reason, expectedFingerprint? }` → `{ change, feature }`. `409 PREFLIGHT_FAILED` (`meta.findings`) / `STALE_PROPOSAL` / `NO_CHANGE`, `403 HUMAN_REQUIRED`, `503 HISTORY_UNAVAILABLE` |
| `GET` | `/api/v1/system/feature-catalog/changes` | site-admin | Lịch sử, mới nhất trước. `?feature=`, `?limit=` 1–100 (mặc định 25), `?cursor=` với `meta.nextCursor` của trang trước |
| `POST` | `/api/v1/system/feature-catalog/changes/:id/rollback` | site-admin | Body `{ reason }`. Trả lại các giá trị trước thay đổi. `404 CHANGE_NOT_FOUND`, `409 ROLLBACK_CONFLICT` (`meta.targets`) / `ALREADY_ROLLED_BACK`, `403 HUMAN_REQUIRED` |

### Nâng cấp trong ứng dụng

Một instance đang chạy không tự thay thế chính nó được: các endpoint này kiểm tra việc nâng cấp có an toàn
không và nhờ deploy hook của operator triển khai bản mới. Hướng dẫn đầy đủ: [Vận hành nâng cấp](../operations/upgrades.md#nút-upgrade-trong-ứng-dụng).

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/system/upgrade/preflight` | bootstrap admin (không API key) | Preflight cho nâng cấp trong ứng dụng (#898): phiên bản hiện tại và đích, `minimumSafeUpgradeVersion`, migration chưa áp dụng, `migrationWarning`, ai chạy migration, cấu hình provider, `checks[]`, `canUpgrade`, yêu cầu gần nhất |
| `POST` | `/api/v1/system/upgrade` | bootstrap admin (không API key) | Body `{ targetVersion, backupAcknowledged: true, retry? }`. Gọi upgrade hook đã cấu hình một lần cho mỗi phiên bản đích; `202` khi tạo yêu cầu mới, `200` + `meta.idempotent` khi yêu cầu đã được ghi. `422 BACKUP_NOT_ACKNOWLEDGED`, `409 TARGET_MISMATCH` / `PREFLIGHT_FAILED` / `PREVIOUS_ATTEMPT_FAILED`, `502 UPGRADE_HOOK_FAILED`; ghi audit ở cấp instance |
| `GET` | `/api/v1/system/upgrade` | bootstrap admin (không API key) | Yêu cầu nâng cấp gần nhất; `completed` khi deployment báo đúng phiên bản đích, `overdue` sau 30 phút |

### Chính sách định danh email

`users` là bảng định danh toàn cục (một hàng cho mỗi người trên mọi site), nên
quy tắc quyết định hai địa chỉ có phải cùng một tài khoản hay không được đặt ở
hai tầng. Một site chỉ có thể **chặt hơn** instance, không bao giờ lỏng hơn.

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/admin/email-identity` | site-admin | `{ instanceMode, siteStrict, effective }` của site đang chọn |
| `PUT` | `/api/v1/admin/email-identity/instance` | bootstrap admin | Đổi mode của instance — body `{ mode: "exact" \| "root", dryRun? }` |
| `PUT` | `/api/v1/admin/email-identity/site` | site-admin | Bật/tắt strict theo site — body `{ strict: boolean, dryRun? }` |

- **Mode của instance** (`exact` mặc định, `root`). `exact` giữ mỗi địa chỉ
  khác nhau là một tài khoản riêng. `root` biến một hộp thư gốc thành một tài
  khoản trên toàn instance: `+tag` bị bỏ trên mọi domain, và với Gmail phần
  local còn bỏ dấu chấm và `googlemail.com` quy về `gmail.com`. Bỏ `+tag` trên
  mọi domain là lựa chọn policy, không bảo đảm alias tới cùng hộp thư
  (sub-addressing là quy ước của nhà cung cấp). Mode được chọn
  trong Setup Wizard (`emailIdentityMode` trong body
  `POST /api/v1/setup/complete`; bỏ trống → `exact`) và về sau chỉ bootstrap
  admin đổi được — phải là user principal, không bao giờ là API key (ngược lại
  trả `403 FORBIDDEN`).
- **Strict theo site** (mặc định `false`). Dưới `exact`, một site strict chỉ
  cho phép một membership cho mỗi hộp thư gốc, được bảo đảm bằng unique index
  trên `(site_id, identity_key)` thay vì kiểm-tra-rồi-chèn. Dưới `root`, cờ
  của site không có tác dụng (`effective: "root"`).
- **Siết chặt** (`exact → root`, `strict: false → true`) kiểm tra dữ liệu hiện
  có trước và trả `409 IDENTITY_COLLISION` kèm các tài khoản xung đột — không
  có gì thay đổi. **Nới lỏng** luôn thành công. `dryRun: true` chạy cùng
  transaction rồi rollback.

```jsonc
// PUT /api/v1/admin/email-identity/instance  { "mode": "root" }  →  409
{ "errors": [{ "code": "IDENTITY_COLLISION",
               "message": "Existing accounts share a root mailbox; resolve them before tightening the policy.",
               "collisions": [{ "root": "test@gmail.com",
                                "accounts": [{ "userId": "u_1", "email": "test@gmail.com" },
                                             { "userId": "u_2", "email": "t.est+news@gmail.com" }] }] }] }

// …sau khi xử lý các tài khoản trùng  →  200
{ "data": { "previous": "exact", "current": "root", "changed": true, "dryRun": false } }
```

Mỗi thay đổi được áp dụng đều ghi một audit event (`email_identity_mode_changed`
/ `site_email_identity_changed`). Ảnh hưởng tới các endpoint khác:

- `POST /api/v1/auth/register` vẫn trả đúng `202` chung khi địa chỉ — hoặc,
  dưới `root`, bất kỳ alias nào của nó — đã tồn tại, hoặc khi một site strict
  đã có thành viên cùng hộp thư gốc. Tài khoản và membership được commit trong
  một transaction, nên membership bị từ chối không bao giờ để lại tài khoản mồ
  côi.
- `POST /api/v1/auth/login`, `/forgot-password` và `/resend-verification`
  resolve tài khoản theo mode của instance: dưới `root`, alias nào cũng tới
  được tài khoản. Lockout được theo dõi trên hàng tài khoản đã resolve, nên
  xoay vòng alias không reset hay né được lockout.
- `POST /api/v1/users/invite` tra tài khoản không phân biệt hoa/thường (và theo
  hộp thư gốc dưới `root`) và chỉ trả các trường công khai. Mời một alias của
  thành viên hiện có trên site strict trả `409 EMAIL_IDENTITY_CONFLICT`.
  Một tài khoản đã có chỉ được gắn khi hộp thư của nó đã được chứng minh
  (#856): tài khoản mật khẩu đã xác minh email, một lời mời đang chờ, hoặc tài
  khoản đăng nhập mạng xã hội được liên kết dưới chính địa chỉ đó. Mọi kết quả
  khớp khác (tài khoản SSO JIT hoặc SCIM có email lấy từ IdP, hoặc tài khoản tự
  đăng ký chưa xác minh) trả `409 INVITEE_EMAIL_UNVERIFIED` và không được gắn.
  Quy tắc này cũng áp dụng cho `POST /api/v1/orgs/:orgId/members` khi mời bằng
  `email`.
  Một tài khoản đã chứng minh hộp thư nhưng chưa ở trong site vẫn không được
  lời mời gắn vào: chủ tài khoản được gửi email một link tham gia và chỉ được
  thêm khi chấp nhận nó (`POST /api/v1/auth/site-invite`). Chỉ thành viên hiện
  có, và lời mời đang chờ không vươn ra ngoài site (không có membership ở site
  khác, không là thành viên organization), mới được gắn trực tiếp; lời mời
  đang chờ của site khác cũng nhận link tham gia. Email mời gửi tới địa chỉ
  đang lưu của tài khoản, không bao giờ tới alias được gõ.
- SCIM `POST /scim/v2/Users` chỉ tạo tài khoản mới. Một địa chỉ resolve tới
  bất kỳ tài khoản nào đã có trả một `409` chung với `scimType: "uniqueness"`
  và không gắn gì: tài khoản đã ở site này, tài khoản của site khác (đã chứng
  minh hộp thư hay chưa), hoặc xung đột trên site strict. Token SCIM không bao
  giờ đưa một tài khoản đã có vào site của nó: chủ tài khoản chỉ tham gia khi
  chấp nhận link tham gia. `409` cho một địa chỉ mà site không liệt kê được có
  cho biết một tài khoản tồn tại ở nơi khác; chỉ quản trị viên site mới tạo
  được token SCIM. `userName` được trim; giá trị không phải một token
  `local@domain` duy nhất trả `400` với `scimType: "invalidValue"`.
- SCIM `POST /scim/v2/Groups` chỉ nhóm người dùng của site của token. Một
  `members[].value` không phải người dùng đó trả `400` với
  `scimType: "invalidValue"` và không tạo gì; group không bao giờ thêm
  membership của site.
- SCIM `PUT`, `PATCH` và `DELETE /scim/v2/Users/:id` trên một tài khoản vươn ra
  ngoài site của token (thành viên site khác, thành viên organization, hoặc
  bootstrap admin) không thay đổi chính tài khoản đó. Thay đổi `userName` và
  tên bị bỏ qua, và response trả về giá trị đang lưu. `active: false` và
  `DELETE` gỡ tư cách thành viên của tài khoản ở site của token và giữ tài
  khoản hoạt động. Tài khoản chỉ thuộc site của token vẫn được cập nhật và tạm
  ngưng như trước.
- `POST /api/v1/admin/security/unlock-user`, `/admin/security/recover` và
  `/admin/security/forgot-path` resolve tài khoản theo mode của instance giống
  như login.

### Identity pools

Một instance có thể tách riêng nhiều tập người dùng cuối (#1202, amendment của
ADR-011). Mỗi tài khoản thuộc một identity pool; email, email chuẩn hoá,
`external_id` và `(issuer, subject)` của định danh mạng xã hội là duy nhất
theo pool. Staff luôn ở pool mặc định (`__default__`, do migration `0080`
tạo). Site có `end_user_pool_id` giữ người dùng cuối của nó trong pool đó;
site không có thì hoạt động y hệt như trước.

| Method | Path | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/admin/identity-pools` | bootstrap admin | Liệt kê pool → `{ data: [{ id, name, isDefault, policy, createdAt, updatedAt }] }` |
| `POST` | `/api/v1/admin/identity-pools` | bootstrap admin | Tạo pool — body `{ name, policy? }` → `201` |
| `PATCH` | `/api/v1/admin/identity-pools/:id` | bootstrap admin | Đổi tên hoặc đặt policy — body `{ name?, policy? }`; đặt policy cho pool mặc định → `409 DEFAULT_POOL_POLICY`; id không tồn tại → `404` |
| `PUT` | `/api/v1/admin/identity-pools/sites/:siteId` | bootstrap admin | Đặt pool người dùng cuối của site — body `{ poolId: string \| null }` (`null` hoặc `"__default__"` = pool mặc định); `409 POOL_IN_USE` kèm `members` khi site còn người dùng cuối của pool khác; `409 SITE_HAS_END_USERS` kèm `members` khi gán pool cho site mà thành viên ở pool mặc định có người dùng cuối (role không có quyền Studio, hoặc không có role); `403 LIMIT_EXCEEDED` (`dimension: identity.enabled`) khi quyền lợi của bản triển khai không gồm Identity |

`policy` là `{ password?, lockout?, session? }`: `password` nhận các key của
policy mật khẩu instance, `lockout` nhận `userMaxFailedAttempts` (3–20) và
`userLockoutDurationSeconds` (60–86400), còn `session` nhận `accessTtlSeconds`
và `refreshTtlSeconds`. Mỗi giá trị được gộp với policy của instance bằng giá
trị chặt hơn. Key lạ trả `400`. Cả bốn route trả `403 FORBIDDEN` cho bất kỳ ai
không phải bootstrap admin (không bao giờ là API key), và mỗi thay đổi đều được
audit (`identity_pool_created`, `identity_pool_updated`,
`site_identity_pool_changed`). Chỉ tạo pool và gán pool cho site sau khi mọi
instance đã chạy phiên bản có migration `0080`: instance cũ đọc tài khoản
không theo pool, và không có gì ghi lại phiên bản nào còn chạy.

Ảnh hưởng tới các route public auth:

- `POST /api/v1/auth/login`, `/register`, `/forgot-password`,
  `/reset-password`, `/resend-verification`, `/otp/*`, `/magic-link/*` và
  `/passkey/options` nhận một `realm` tuỳ chọn (`"studio"` | `"frontend"`;
  giá trị khác → `400`). Trên site có pool, `studio` đọc pool mặc định còn
  `frontend` hoặc không có realm thì đọc pool của site. Trên site không có
  pool, realm bị bỏ qua. `/register` nhận `realm` nhưng không bao giờ đọc nó:
  luôn tạo người dùng cuối (vào pool của site trên site có pool).
- Tài khoản ngoài pool mặc định luôn nhận `aud: frontend` và chỉ role của nó
  trên site đó. Gán role Studio cho nó (`PATCH /users/:id`,
  `POST /roles/:id/users`) hoặc bật `appAccess` cho role nó đang giữ
  (`PATCH /roles/:id`) trả `409 POOLED_ACCOUNT_STUDIO_ROLE`.
- External issuer tin cậy của site có pool cấp tài khoản theo role: role
  Studio (hoặc không có role) là tài khoản staff ở pool mặc định, khớp theo
  `external_id`; role không có quyền Studio là tài khoản của pool của site.
- Token xác minh, đặt lại mật khẩu, thử thách MFA và link không mật khẩu mang
  claim `poolId` khi nằm ngoài pool mặc định và bị từ chối với tài khoản của
  pool khác. Token của pool mặc định không đổi.
- `GET /api/v1/auth/password-policy` trên site có pool trả về quy tắc đã gộp
  của pool của site; `?realm=studio` trả về quy tắc của instance. Gửi kèm
  `Cache-Control: private, max-age=60` và `Vary: X-Lumi-Site`.

### Kiểm tra tài khoản tồn tại

| Phương thức | Đường dẫn | Auth | Mô tả |
|--------|------|------|-------------|
| `POST` | `/api/v1/admin/account-existence/check` | bootstrap admin | Địa chỉ nào trong 1 đến 1000 địa chỉ thuộc về một thành viên của site đang chọn — body `{ emails: string[] }` |

```jsonc
// POST /api/v1/admin/account-existence/check  { "emails": ["a@example.com", "b@example.com"] }  →  200
{ "data": [{ "email": "a@example.com", "exists": true },
           { "email": "b@example.com", "exists": false }],
  "meta": { "source": "filter" } }
```

- Kết quả giữ đúng thứ tự trong request. Địa chỉ được so khớp theo chế độ định
  danh email của instance, và tài khoản đã xoá được tính là không tồn tại. Tài
  khoản chỉ thuộc site khác được báo là không tồn tại.
- `exists: false` không có nghĩa là địa chỉ còn trống để đăng ký: tài khoản đã
  xoá vẫn giữ địa chỉ của nó, và tài khoản ở site khác cũng vậy.
- `meta.source` là `filter` khi [account filter](../features/caching.md#account-filter)
  trả lời các địa chỉ không tồn tại, và là `database` khi mọi địa chỉ đều được
  tra trong database.
- Câu trả lời tiết lộ ai có tài khoản, nên chỉ bootstrap admin đăng nhập với tư
  cách người dùng mới gọi được, không bao giờ là API key (`403 FORBIDDEN`). Giới
  hạn 60 request mỗi phút (`429 RATE_LIMITED`) và từ chối bằng
  `503 RATE_LIMIT_UNAVAILABLE` khi bộ giới hạn ngừng hoạt động.
- Mỗi lần gọi ghi một audit event `account_existence_checked` chỉ có số lượng,
  không có địa chỉ.

### Xác thực External JWT

Một site có thể tin tưởng các JWT được cấp bởi IdP bên ngoài (Okta, Entra, Auth0, Logto, Keycloak, Cloudflare Access…). Xuất trình token dưới dạng `Authorization: Bearer <jwt>` kèm theo `X-Lumi-Site`. Chuỗi xác thực xác minh nó đối với **JWKS công khai** của nhà phát hành (giữa nhánh API-key và internal-JWT): khớp `iss` của token với nhà phát hành tin tưởng được đăng ký cho site đó, xác minh chữ ký + `aud`/`exp`/`nbf` với các thuật toán được phép (chỉ bất đối xứng) của nhà phát hành, ánh xạ claim role sang role LumiBase (**mặc định từ chối** — không có ánh xạ nghĩa là 403, không bao giờ tự động cho admin), bắt buộc bất kỳ claim `siteId` nào phải bằng site của request, và tùy chọn JIT-provisioning người dùng. Token có `iss` không tin tưởng sẽ bị bỏ qua (chuyển sang internal auth); một khi nhà phát hành đã khớp, xác minh sẽ hoạt động theo chế độ fail-closed.

CRUD quản trị cho các nhà phát hành tin tưởng (chỉ admin):

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/admin/auth/issuers` | Liệt kê các nhà phát hành bên ngoài tin tưởng |
| `POST` | `/api/v1/admin/auth/issuers` | Đăng ký một nhà phát hành |
| `GET` | `/api/v1/admin/auth/issuers/:id` | Lấy chi tiết một nhà phát hành |
| `PATCH` | `/api/v1/admin/auth/issuers/:id` | Cập nhật |
| `DELETE` | `/api/v1/admin/auth/issuers/:id` | Xóa |

**Cấu hình Issuer:** `{ issuer, jwksUri | discoveryUrl, audience, algorithms (RS*/ES* only), claimMapping: { email, roles, siteId?, externalId? }, roleMapping: { "<claim role>": { roleId | systemKey } }, defaultRoleId?, jitProvisioning, clockSkewSeconds (≤300), enabled }`. Errors: `VALIDATION_FAILED` (422, bao gồm thuật toán HS*/`none`), `ISSUER_ALREADY_EXISTS` (409), `NOT_FOUND` (404).

**Request đăng nhập:**
```json
{
  "email": "admin@example.com",
  "password": "your-password"
}
```

**Response đăng nhập:** một bearer `token` đơn lẻ cộng với thông tin người dùng. Gửi token dưới dạng `Authorization: Bearer <token>` ở các request tiếp theo.

```json
{
  "data": {
    "token": "eyJ...",
    "user": {
      "id": "usr_abc123",
      "email": "admin@example.com",
      "firstName": "Admin",
      "lastName": "User",
      "avatar": null
    }
  }
}
```

> Cho việc truy cập server-to-server dài hạn, hãy tạo một API key (`POST /api/v1/api-keys`, tiền tố token `lbk_`) thay vì dùng token đăng nhập. Key tạo mà không có `expiresAt` sẽ hết hạn sau `API_KEY_DEFAULT_TTL_DAYS` (mặc định 90); gửi `"expiresAt": null` để có key không bao giờ hết hạn (#994). `POST /api/v1/api-keys/:id/rotate` thay token của một key còn dùng hoặc đã hết hạn; key đã thu hồi thì vẫn bị thu hồi (`409 API_KEY_REVOKED`), hãy tạo key mới. `GET /api/v1/api-keys/unused?days=90` liệt kê các key còn hiệu lực nhưng không được dùng trong số ngày đó, hoặc chưa từng được dùng — đó là những key cần xem lại và thu hồi.
> `agentScope` gắn key mới với một agent bên ngoài, chỉ gửi được agent goal và đọc run
> của chính nó, khi `agent-runs.scoped-credentials` đang bật (nếu không thì `400
> VALIDATION`). Xem [hợp đồng agent run](../features/agent-run-contract.md).

---

## 1b. Organizations (ADR-013)

Request organization dùng danh tính đã xác thực và organization đích, không cần `X-Lumi-Site`. Organization key (`lbo_`) gắn với một organization và có vai trò admin cố định, trừ việc thay đổi ai nắm quyền: `PATCH /orgs/:orgId`, thao tác ghi thành viên và ghi organization key yêu cầu phiên người dùng và trả `403 ORGANIZATION_FORBIDDEN` cho key. Key yêu cầu các thay đổi này qua MCP organization, nơi người dùng duyệt. Danh tính nhân sự dùng membership organization hiện tại. Site key (`lbk_`), publishable key (`lbk_pub_`) và phiên frontend không được vào phạm vi này. Thiếu membership hoặc tài nguyên ngoài organization đã chọn trả `404 NOT_FOUND`.

| Method | Endpoint | Quyền / payload |
|---|---|---|
| `GET` | `/api/v1/orgs` | Liệt kê organization của bên gọi; organization key chỉ nhận đúng organization của mình |
| `POST` | `/api/v1/orgs` | Bootstrap operator, hoặc user Studio với `LUMIBASE_ALLOW_ORG_SIGNUP=true`; `{ name, slug }`; bên gọi thành owner |
| `GET` | `/api/v1/orgs/:orgId` | `org:read`; kèm role của bên gọi |
| `PATCH` | `/api/v1/orgs/:orgId` | `org:settings:write`; `{ name?, slug?, settings? }`; chỉ owner được đổi slug |
| `DELETE` | `/api/v1/orgs/:orgId` | Owner; `X-Confirm-Delete: <orgId>`; organization phải không còn site |
| `GET` | `/api/v1/orgs/:orgId/sites` | `org:read` |
| `POST` | `/api/v1/orgs/:orgId/sites` | `org:sites:create`; `{ name, id?, slug? }`; `id` và `slug` phải khớp nếu cùng được gửi |
| `DELETE` | `/api/v1/orgs/:orgId/sites/:siteId` | Owner; `X-Confirm-Delete: <siteId>` |
| `POST` | `/api/v1/orgs/:orgId/sites/:siteId/transfer` | Cùng một người phải là owner ở cả hai organization; `{ toOrganizationId }` |
| `GET` | `/api/v1/orgs/:orgId/members` | `org:read` |
| `POST` | `/api/v1/orgs/:orgId/members` | `org:members:manage`; `{ userId?, email?, role }`; đúng một trường danh tính |
| `PATCH` | `/api/v1/orgs/:orgId/members/:userId` | `org:members:manage`; `{ role }` |
| `DELETE` | `/api/v1/orgs/:orgId/members/:userId` | `org:members:manage` |
| `GET` | `/api/v1/orgs/:orgId/keys` | `org:read`; chỉ metadata |
| `POST` | `/api/v1/orgs/:orgId/keys` | `org:keys:manage`; `{ name, description?, expiresAt? }`; token rõ chỉ trả lúc tạo |
| `POST` | `/api/v1/orgs/:orgId/keys/:keyId/rotate` | `org:keys:manage`; token cũ ngừng hoạt động; token rõ trả lúc xoay |
| `DELETE` | `/api/v1/orgs/:orgId/keys/:keyId` | `org:keys:manage`; thu hồi key |
| `GET` | `/api/v1/orgs/:orgId/approvals` | Chỉ người dùng owner/admin; bản tóm tắt không có bí mật trong kết quả |
| `GET` | `/api/v1/orgs/:orgId/approvals/:approvalId` | Chỉ người dùng owner/admin; key mới không bao giờ được lưu hay trả lại (`tokenRedacted: true`) |
| `POST` | `/api/v1/orgs/:orgId/approvals/:approvalId/decide` | Người dùng owner/admin; `{ decision: "approved" }` / `{ decision: "rejected" }`; vẫn kiểm tra quyền owner theo thao tác; duyệt `org:create_org_key` trả key dạng rõ chỉ trong response này |

Thao tác tạo trả `201`, các thao tác thành công khác trả `200`, dùng envelope `data` chuẩn. Role organization gồm `owner`, `admin`, `billing` và `member`. Admin không được thêm/đổi/xóa owner; không thể xóa hay hạ cấp owner cuối. Owner/admin kế thừa quyền administrator tại site thuộc organization; billing/member không kế thừa. Organization key luôn là admin và không tự thực thi thao tác dành riêng cho owner. Email thành viên chưa có danh tính sẽ tạo danh tính ở trạng thái invited; membership organization tách biệt với luồng kích hoạt tài khoản nhân sự.

Tạo site dùng cùng provisioning với setup. Khi gửi `settings`, toàn bộ object settings được thay thế, nên phải giữ các trường không liên quan. Owner được đổi slug `default`, sau đó slug này lại có thể dùng. `POST /api/v1/api-keys` vẫn thuộc phạm vi site và từ chối `scope="organization"`; organization key chỉ được tạo site key cho site thuộc organization của mình.

### Phê duyệt MCP organization

MCP organization tắt cho tới khi `settings.contentOs.mcp.allowOrganizationTools=true`; `LUMIBASE_MCP_ORG_TOOLS=off` có quyền tắt ưu tiên. Mọi thao tác ghi organization tạo approval chờ duyệt với cha organization thật. `confirm=true` không thể duyệt thay người dùng, và các tool MCP này không fallback sang REST. Agent nhận `pending_approval`, `approvalId`, `organizationId` và run id; agent không nhận organization key mới.

Phê duyệt kiểm tra lại quyền hiện tại của bên yêu cầu và người duyệt. Thao tác và biên nhận được commit nguyên tử. Lặp cùng quyết định trả lại biên nhận cũ; quyết định trái ngược trả `409 APPROVAL_ALREADY_DECIDED`. Không thể duyệt yêu cầu đã bị thu hồi quyền (`409 REQUESTER_REVOKED`), nhưng vẫn có thể từ chối. Xóa organization đích không chặn việc từ chối yêu cầu chuyển còn chờ hay đọc lại biên nhận đã commit. Thực thi yêu cầu chuyển còn chờ vẫn cần cả hai organization và người sở hữu chúng. Tắt MCP chặn phê duyệt (`403 MCP_DISABLED`) nhưng không chặn từ chối. Discovery khi MCP tắt trả `404 MCP_DISABLED`. Xem [Cài đặt Organization](../features/organizations.md) và [MCP](../mcp/index.md).

Mã lỗi organization bổ sung gồm `400 VALIDATION`, `400 SCOPE_NOT_ALLOWED`, `403 ORGANIZATION_FORBIDDEN`, `403 ORG_SIGNUP_DISABLED`, `403 SITE_NOT_IN_ORGANIZATION`, `404 NOT_FOUND`, `409 LAST_OWNER`, `409 ORGANIZATION_NOT_EMPTY` và `409 CONFLICT`.

### Cấp phát ở instance plane (ADR-013 §6)

`POST /api/v1/instance/organizations` tạo một organization cùng site đầu tiên trong một transaction. Đây không phải route của tenant: không có `X-Lumi-Site`, không session, không API key. Bên gọi gửi `Authorization: Bearer <LUMIBASE_INSTANCE_TOKEN>` và header bắt buộc `Idempotency-Key` (8–128 ký tự ASCII nhìn thấy được). Khi chưa cấu hình `LUMIBASE_INSTANCE_TOKEN`, hoặc credential sai, route trả `404 NOT_FOUND`. Đây là route duy nhất của instance plane: nó tạo mới, và không có gì dưới `/api/v1/instance` đọc, sửa hay xóa.

```json
{
  "organization": { "slug": "acme", "name": "Acme" },
  "site": { "id": "acme-main", "name": "Acme" },
  "owner": { "email": "owner@acme.example" },
  "subdomain": "acme",
  "inviteOrigin": "https://studio.example.com"
}
```

`organization.slug`, `site.id`, `subdomain` và `inviteOrigin` là tùy chọn; field lạ bị từ chối.

`organization.slug` theo cùng quy tắc với `POST /orgs` (chữ thường, chữ số, `-` và `_`, bắt đầu bằng chữ hoặc số, tối đa 64 ký tự) và không được là tên dành riêng: mọi nhãn subdomain miễn phí dành riêng (`api`, `admin`, `studio`, `www` …) cùng `default`, `instance`, `lumibase`, `new`, `null`, `org`, `orgs`, `organization`, `organizations`, `owner`, `platform`, `settings`, `setup`, `signup`, `site`, `sites`, `system` và `undefined` (`RESERVED_ORGANIZATION_SLUGS` trong `@lumibase/contracts`). Slug dành riêng hoặc sai định dạng trả `400 VALIDATION`. Slug do bên gọi gửi được dùng nguyên văn, không bao giờ bị sửa. Khi không gửi, server suy ra slug từ `name` (bỏ dấu, ký tự khác thành `-`, tối đa 48 ký tự: `Công ty Đà Lạt` → `cong-ty-da-lat`) và thêm hậu tố ngẫu nhiên 6 ký tự (`acme-k3x9q2`) khi slug đó đã bị dùng, là tên dành riêng hoặc rỗng. Lần gửi lại trả về slug đã lưu từ lần đầu. Response là `201` với `{ data: { organization: { id, slug, name }, site: { id, name }, owner: { userId, email, role: "owner", created }, subdomain: { id, hostname } | null } }`.

| Trường hợp | Response |
|---|---|
| Request đầu tiên với một key | `201`; user (tạo ở trạng thái lời mời đang chờ, hoặc gắn tài khoản có sẵn), organization, membership `owner`, site đầu tiên cùng các role của nó và subdomain tùy chọn commit cùng nhau |
| Cùng key, cùng payload | `201` với kết quả đã lưu và `Idempotency-Replayed: true`; không tạo thêm gì. `inviteOrigin` không nằm trong phép so payload, nên có thể gửi lại key với origin khác hoặc không có origin |
| Cùng key, payload khác | `422 IDEMPOTENCY_KEY_REUSED` |
| Thiếu key hoặc key sai định dạng | `400 IDEMPOTENCY_KEY_REQUIRED` |
| Slug do bên gọi chọn, site id hoặc subdomain đã được dùng (kể cả request đồng thời commit trước) | `409 ORGANIZATION_SLUG_TAKEN` / `409 SITE_ID_TAKEN` / `409 DOMAIN_TAKEN`; không tạo gì |
| Subdomain trùng một host của chính instance (`LUMIBASE_PUBLIC_URL`, `LUMIBASE_STUDIO_URL`), như `POST /domains` từ chối | `409 DOMAIN_RESERVED`; không tạo gì |
| Email owner khớp một tài khoản chưa chứng minh hộp thư, hoặc không ở trạng thái active | `409 OWNER_NOT_ELIGIBLE` |
| Vượt giới hạn theo IP (`LUMIBASE_INSTANCE_RATE_LIMIT`, mặc định 30/phút) | `429 RATE_LIMITED`; `503 RATE_LIMIT_UNAVAILABLE` khi limiter không trả lời được. Khi không biết IP client, người giữ credential và mọi người khác được tính vào hai bucket riêng |

Request bị từ chối không lưu gì, nên key của nó dùng lại được. Tài khoản owner mới chưa có mật khẩu: khi `inviteOrigin` là origin mà instance đã tin cậy và email đã được cấu hình, owner nhận cùng loại link accept-invite như lời mời đồng đội. Mỗi lần cấp phát ghi một dòng audit `instance_organization_provisioned` kèm `organizationId` và fingerprint không bí mật của credential.

Sau khi commit, route hoàn tất cache của site, ghi host mapping của subdomain và gửi lời mời. Nếu một bước trong số này lỗi, response vẫn là `201` và có `meta: { effects: "pending" }`, đồng thời ghi một dòng cảnh báo `instance_provisioning_effect_failed`. Gửi lại với cùng key để sửa. Lần gửi lại kiểm tra các dòng hiện tại trước: nó không sửa một site đã bị xóa, hay một hostname nay thuộc về site khác.

---

## 2. Schema Admin

### Collections

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/collections` | Liệt kê tất cả collections |
| `POST` | `/api/v1/collections` | Tạo một collection mới |
| `GET` | `/api/v1/collections/:name` | Lấy chi tiết collection |
| `PATCH` | `/api/v1/collections/:name` | Cập nhật meta collection (tên hiển thị, icon, ghi chú) |
| `DELETE` | `/api/v1/collections/:name` | Xóa mềm collection |
| `GET` | `/api/v1/collections/:name/schema` | Xuất schema collection dạng JSON |
| `PUT` | `/api/v1/collections/:name/schema` | Áp dụng schema (idempotent, nhận biết diff) |
| `POST` | `/api/v1/collections/diff` | So sánh schema bundle với hiện tại |
| `GET` | `/api/v1/collections/:name/index-advice?path=&cast=` | Gợi ý index cho đường dẫn JSON (chỉ đọc, `schema:read`) |
| `GET` | `/api/v1/collections/:name/form-layout` | Bố cục form item: tab, nhóm, đường phân cách, điều kiện (`schema:read`); xem [Bố cục form](../features/form-layout.md) |
| `PUT` | `/api/v1/collections/:name/form-layout` | Thay (hoặc với `null` thì xóa) bố cục form (`schema:update`) |

**Request tạo collection:**
```json
{
  "name": "articles",
  "displayName": "Articles",
  "icon": "article",
  "note": "Blog articles",
  "singleton": false,
  "status_field": "status",
  "sort_field": "sort"
}
```

#### JSON path index advisor

`GET /api/v1/collections/:name/index-advice?path=<dot.path>[&cast=numeric|boolean|timestamp|text]` trả về DDL `CREATE INDEX` có biểu thức khớp chính xác với biểu thức mà bộ dựng filter sinh ra cho đường dẫn và kiểu ép đó, để Postgres dùng được index cho các filter `_eq`/`_in`/khoảng có kiểu. Index là partial theo collection (`WHERE collection_id = … AND deleted_at IS NULL`). `cast` mặc định lấy theo kiểu khai báo của trường cấp cao nhất; bắt buộc với đường dẫn lồng nhau hoặc trường `json`. Endpoint không bao giờ tự chạy DDL: người vận hành xem lại rồi chạy ngoài transaction (`CONCURRENTLY`). `timestamp` trả về `ddl: null`, vì phép ép `timestamptz` không `IMMUTABLE` nên Postgres từ chối tạo index.

```json
{
  "data": {
    "path": "price",
    "cast": "numeric",
    "indexName": "items_products_price_numeric_idx",
    "expression": "(case when (data ->> 'price') ~ '…' then (data ->> 'price')::numeric end)",
    "ddl": "CREATE INDEX CONCURRENTLY IF NOT EXISTS items_products_price_numeric_idx ON lumibase_items ((…)) WHERE collection_id = '…' AND deleted_at IS NULL;",
    "notes": ["Run outside a transaction (CONCURRENTLY).", "…"]
  }
}
```

Lỗi: `400 VALIDATION` (thiếu/sai `path`, `cast` không hợp lệ, hoặc thiếu `cast` cho đường dẫn lồng nhau), `404 NOT_FOUND` (collection hoặc trường cấp cao nhất).

Client: `client.schema.indexAdvice(collection, path, cast?)` trong SDK, và tab **Indexes** ở **Data model → collection** trong Studio, hiển thị biểu thức, DDL kèm nút sao chép, và các ghi chú.

### Fields

Trường nằm dưới collection của nó. Không có route `/api/v1/fields` riêng.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/collections/:name/fields` | Liệt kê các trường trong collection (`schema:read`) |
| `PUT` | `/api/v1/collections/:name/fields/:field` | Tạo hoặc cập nhật một trường (`schema:update`) |
| `DELETE` | `/api/v1/collections/:name/fields/:field` | Xóa trường (`schema:delete`); query `force`, `backupToRevisions`, `confirmRiskyChange` |
| `POST` | `/api/v1/collections/:name/translatable/preview` | Việc bật hoặc tắt bản dịch sẽ làm gì (#1164): body `{ enable?, disable? }` (tên trường), trả về `{ collection, defaultLanguage, fields[{ field, action, changed, items, losingTranslations, refusal }] }`. Không ghi gì (`schema:read`) |
| `POST` | `/api/v1/collections/:name/translatable` | Đặt hoặc bỏ cờ `translatable` trên nhiều trường và chuyển đổi giá trị đã lưu: bật thì bọc mỗi giá trị thành `{ [defaultLanguage]: value }`, tắt thì giữ giá trị của ngôn ngữ mặc định. Từ chối toàn bộ khi có một trường không dịch được (`schema:update`) |

Tên trường lấy từ đường dẫn. `PUT` tạo trường khi chưa có và cập nhật khi đã
có; gửi `renameFrom` để đổi tên một trường đang có (giá trị trong các item
chuyển sang key mới).

**Request tạo trường** (`PUT /api/v1/collections/articles/fields/title`):
```json
{
  "type": "string",
  "interface": "input",
  "display": "raw",
  "options": { "placeholder": "Article title" },
  "required": true,
  "sortOrder": 1
}
```

### Relations

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/relations` | Liệt kê tất cả các quan hệ |
| `POST` | `/api/v1/relations` | Tạo quan hệ |
| `DELETE` | `/api/v1/relations/:id` | Xóa quan hệ |

### Code-First Configuration (Config Manifest)

Xuất / diff / áp dụng **cấu hình schema** của một site — collections, fields, relations, settings và webhooks — dưới dạng một file JSON manifest khai báo có thể quản lý phiên bản (`lumibase.config@v1`). Được xây dựng cho CI/CD và đồng bộ môi trường (giống như Directus schema snapshot/apply). **Chỉ dành cho Admin.** **Không** bao gồm các mục nội dung, secrets, hay kiểm soát truy cập (dùng `/api/v1/access/*` cho loại sau).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/config/export?scope=all\|schema\|settings\|webhooks` | Xuất config manifest |
| `POST` | `/api/v1/config/import?dryRun=true&mode=<mode>` | Xác thực + diff manifest (không ghi) |
| `POST` | `/api/v1/config/import?mode=<mode>&allowDestructive=true` | Áp dụng manifest trong một transaction. Setting do nền tảng sở hữu (`environment.*`) hoặc sẽ nâng giới hạn của nền tảng không bao giờ được ghi hay xoá, ở mọi mode; chúng được liệt kê trong `warnings[]` (`{ code, key, message }`, code `SETTING_RESERVED` hoặc `SETTING_LIMIT_EXCEEDS_PLATFORM`), cả khi dry run. Trừ khi người import là con người đã đăng nhập, một release flag `humanOnly` mà manifest sẽ bật được giữ nguyên giá trị của site, kèm cảnh báo `SETTING_HUMAN_ONLY_FIELD`; phần còn lại của setting đó vẫn được áp dụng |

`mode` ∈ `merge` (chỉ tạo/cập nhật — không bao giờ xóa), `replace-managed` (xóa cả tài nguyên nằm trong `managedScopes` của manifest), `replace-all` (đồng bộ hoàn toàn — xóa bất kỳ thứ gì không có trong manifest). Các thay đổi phá hủy rủi ro cao (xóa collection/field đang có dữ liệu, đổi kiểu dữ liệu trường, mở rộng `onDelete` của quan hệ sang `cascade`) bị từ chối trừ khi `allowDestructive=true`.

**Response Export** (`{ data: ConfigManifest }`):
```json
{
  "data": {
    "version": "lumibase.config@v1",
    "exportedAt": "2026-06-22T00:00:00.000Z",
    "collections": [{ "name": "articles", "label": "Articles", "versioning": true }],
    "fields": [{ "collection": "articles", "field": "title", "type": "string", "interface": "input" }],
    "relations": [],
    "webhooks": [],
    "settings": [{ "key": "login_security_policy", "value": { } }],
    "managedScopes": ["articles"]
  }
}
```

**Response Dry-run / apply** (`{ data: { valid, errors, diff, applied? } }`): phần `diff` liệt kê số lượng `create | update | unchanged | delete` theo từng tài nguyên và `risk` cấp cao nhất (`low | medium | high`). Khi áp dụng, `applied` báo cáo `{ created, updated, deleted }`. Lỗi xác thực dùng các mã `UNSUPPORTED_MANIFEST_VERSION`, `DANGLING_REFERENCE`, `DUPLICATE_KEY`; áp dụng phá hủy bị chặn trả về HTTP 409 `DESTRUCTIVE_BLOCKED`.

CLI: `pnpm --filter @lumibase/cms config export|diff|apply` — xem [`docs/en/contributing/code-first-config.md`](../contributing/code-first-config.md).

---

## 3a. Pages (Delivery page-builder rows)

CRUD đã xác thực Studio trên `lumibase_pages` (được tiêu thụ bởi `GET /api/v1/deliver/page/:site_id/:slug`). Việc tạo và đổi tên slug sẽ xóa ngay lập tức các tombstone negative-cache tương ứng.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/pages` | Liệt kê các trang của site đang hoạt động |
| `POST` | `/api/v1/pages` | Tạo `{ slug, title, layoutConfig? }`. `400 VALIDATION` (`field: sections.N.source.status`) khi một `source` của section đòi status khác `published` (#1006). `403 SOURCE_FORBIDDEN` khi một `source` của section trỏ tới collection mà người gọi không đọc được toàn bộ (mọi field, không có bộ lọc dòng) |
| `GET` | `/api/v1/pages/blocks` | Các page block đã đăng ký (collection có `meta.pageBlock: true`) cùng field của chúng — bảng block của composer |
| `GET` | `/api/v1/pages/:id` | Lấy chi tiết một trang |
| `PATCH` | `/api/v1/pages/:id` | Cập nhật một phần (`slug` / `title` / `layoutConfig`). `400 VALIDATION` khi `source.status` không phải published, như khi tạo. `403 SOURCE_FORBIDDEN` khi layout mới thêm `source` trên collection mà người gọi không đọc được toàn bộ; các source trang đã có thì không kiểm tra lại |
| `DELETE` | `/api/v1/pages/:id` | Xóa trang |

Định dạng slug khớp với quy tắc kiểm tra của Delivery (`^[a-z0-9]+(?:[/_-][a-z0-9]+)*$`, ≤200).

**Layout của composer** (`layoutConfig.version: 1`, epic #667 V06) được kiểm khi
tạo và khi patch: mọi `sections[].component` phải là một page block đã đăng ký,
`data` được kiểm theo field của block đó (gồm cả field `blocks` lồng nhau; từ
chối field lạ, field mã hoá và field pii/phi), region phải được khai trong
`regions`, và `source` chỉ đọc item đã xuất bản. Lỗi trả `400` với mỗi vấn đề
một mục, mỗi mục có đường dẫn `field` như `sections.2.data.title`. Layout không
có `version` vẫn được lưu như trước, ngoại trừ quy tắc `source.status` chỉ
published ở trên (#1006). Định dạng được mô tả ở
[Page composer](../features/page-composer.md); delivery không đổi.
**Quyền truy cập (#986).** Trang được phát công khai sau khi deliver, nên mọi route cần permission `lumibase_pages::<action>` (`read` / `create` / `update` / `delete`); site admin được bỏ qua. Thiếu quyền thì route trả `403 FORBIDDEN`. Rule theo dòng của grant được đánh giá trên `{ id, slug, title }` — ví dụ `{ "slug": { "_starts_with": "landing/" } }` giới hạn một editor vào các trang landing. Trang nằm ngoài phạm vi của caller trả `404`, còn thao tác tạo hoặc đổi tên khiến trang rơi ra ngoài phạm vi trả `403`. Field whitelist và preset trên permission `lumibase_pages` không được áp dụng. Mỗi lần ghi tạo một dòng `activity` (collection `lumibase_pages`) với người thực hiện cùng slug, title và SHA-256 của layout trước và sau.

Admin cache purge (control-plane): `POST /api/v1/utils/cache/purge` với `{ tags?: string[], keys?: string[] }` — mọi tag/key phải chứa `siteId` đang hoạt động.

---

## 3. Items (Generic CRUD)

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/items/:collection` | Liệt kê các mục (có phân trang, bộ lọc). `?locale=<code>&fallback=true\|false\|<code,code>` trả về mỗi field translatable dưới dạng một giá trị, lọc và sắp xếp theo ngôn ngữ đó, và thêm `meta.locale: { locale, fallback[], fallbacks: { <itemId>: { <fieldPath>: <code> } } }`; `400 LOCALE_NOT_SUPPORTED` ([Translations và i18n](../features/translations-i18n.md)) |
| `POST` | `/api/v1/items/:collection` | Tạo mục (hoặc mảng cho hàng loạt) |
| `GET` | `/api/v1/items/:collection/export` | Xuất collection dạng CSV hoặc JSON theo luồng ([Data export](../features/data-export.md)) |
| `GET` | `/api/v1/items/:collection/:id` | Lấy một mục duy nhất; trả `ETag`. Với `?locale=` (và `fallback=` tùy chọn) field translatable là một giá trị, phản hồi thêm `meta.locale`, và không gửi `ETag` |
| `PATCH` | `/api/v1/items/:collection/:id` | Cập nhật một phần; tôn trọng `If-Match`. Map ngôn ngữ của field translatable được gộp vào giá trị đang lưu; `null` cho một ngôn ngữ xoá ngôn ngữ đó |
| `PUT` | `/api/v1/items/:collection/:id` | Thay thế hoàn toàn; tôn trọng `If-Match` |
| `DELETE` | `/api/v1/items/:collection/:id` | Xóa mục — **409 nếu bị chặn bởi phụ thuộc** |
| `GET` | `/api/v1/items/:collection/:id/dependents` | Liệt kê các bản ghi tham chiếu tới mục này |
| `POST` | `/api/v1/items/:collection/:id/resolve-dependents` | Xử lý hàng loạt các phụ thuộc của quan hệ |
| `POST` | `/api/v1/items/:collection/:id/reorder` | Sắp xếp thủ công trên collection có `meta.manualSort`: `{ after: id \| null }` hoặc `{ before: id }` ([Editorial UX](../features/editorial-ux.md#sắp-xếp-thủ-công)) |
| `POST` | `/api/v1/items/:collection/:id/duplicate` | Lưu thành bản sao: một bản sao `draft` với trường duy nhất được thêm hậu tố (`relations` trong body; xem bên dưới) |
| `POST` | `/api/v1/items/:collection/:id/move` | Di chuyển một item cùng cây con của nó trong collection dạng cây; liệt kê với `?tree=children\|subtree\|ancestors` ([Collection phân cấp](../features/hierarchical-collections.md)) |
| `GET` | `/api/v1/items/:collection/:id/translation-status` | Trạng thái bản dịch của item theo field và ngôn ngữ, một trạng thái cho mỗi ngôn ngữ, và `writableLanguages` (`null` = tất cả) |
| `PATCH` | `/api/v1/items/:collection/:id/translation-status` | `{ language, status, fields? }` → đánh dấu các giá trị đang có của một ngôn ngữ là `machine`, `draft`, `review` hoặc `approved`. `403 LOCALE_FORBIDDEN` với ngôn ngữ mà người gọi không được ghi |
| `GET` | `/api/v1/items/:collection/:id/revisions` | Liệt kê các bản sửa đổi (revisions) |
| `POST` | `/api/v1/items/:collection/:id/revert` | Khôi phục lại một bản sửa đổi |
| `GET` | `/api/v1/items/:collection/:id/revisions/compare?from=&to=` | So sánh theo trường giữa hai snapshot: `from` = id revision hoặc `empty` (mặc định), `to` = id revision hoặc `current` (mặc định); che theo quyền đọc ([Editorial UX](../features/editorial-ux.md#so-sánh-revision)) |
| `POST` | `/api/v1/items/:collection/:id/revisions/:revisionId/restore` | Khôi phục `{ fields?: string[] }` (tất cả khi bỏ trống) từ một revision qua PATCH; ghi một revision mới |
| `GET` | `/api/v1/items/:collection/:id/versions` | Liệt kê các bản nháp có tên (mỗi bản có cờ `mainChanged`) |
| `POST` | `/api/v1/items/:collection/:id/versions` | Tạo bản nháp `{ key, name }` (chụp lại main hiện tại) |
| `GET` | `/api/v1/items/:collection/:id/versions/:key` | Lấy chi tiết một bản nháp |
| `PATCH` | `/api/v1/items/:collection/:id/versions/:key` | Cập nhật bản nháp `{ data?, name? }` (không chạm vào main) |
| `DELETE` | `/api/v1/items/:collection/:id/versions/:key` | Xóa một bản nháp |
| `GET` | `/api/v1/items/:collection/:id/versions/:key/compare` | Diff các trường với main → `{ main, version, changes }` |
| `POST` | `/api/v1/items/:collection/:id/versions/:key/promote` | Áp dụng bản nháp vào main (ghi một revision); `meta.mainDiverged` |

**Kết quả trả về của thao tác ghi.** Mọi thao tác ghi trả về một mục (tạo, hàng
loạt, `PATCH`, `PUT`, revert, restore, promote) đều áp quyền `read` của người gọi
lên mục đó, giống `GET`: các trường bị che được bỏ ra, và `data` là `{}` khi người
gọi không có quyền `read` hoặc quy tắc dòng không khớp với mục vừa ghi. Các cột
cấu trúc (`id`, `status`, `version`, …) luôn có mặt. `data` của một bản nháp vừa
cập nhật cũng theo quy tắc này. Pin và trạng thái bản dịch chỉ nêu tên các trường
người gọi được đọc, và pin tuân theo quy tắc dòng của `read` và `update`.

**Sửa đồng thời (`ETag` / `If-Match`).** Mỗi item có bộ đếm `version`, tăng lên
sau mỗi lần ghi làm đổi nội dung item. `GET /items/:collection/:id` trả nó dưới
dạng `ETag` mạnh (`"3"`), và cũng có trong body response dưới tên `version`. Gửi
lại nó qua `If-Match: "3"` khi `PATCH` hoặc `PUT` để lần ghi có điều kiện: nếu
người khác đã sửa item trước, lần ghi thất bại với **412 `PRECONDITION_FAILED`**
và không có gì được ghi. Phép kiểm tra nằm trong cùng câu `UPDATE`, nên hai bên
ghi cầm cùng một tag không thể cùng thành công. Không có `If-Match` thì lần ghi
ghi đè vô điều kiện, như trước. `*` chấp nhận mọi version; tag yếu (`W/"3"`)
không bao giờ khớp. Response `PATCH`/`PUT` thành công mang `ETag` mới. Client
khác origin gửi được `If-Match` và đọc được `ETag` (cả hai đã có trong danh sách
allow/expose của CORS). SDK nhận tag qua
`items(name).patch(id, input, { ifMatch: row.version })`.

**Toàn vẹn dữ liệu khi ghi (B240–B242).** Giá trị field nằm trong JSONB, nên
item service thực thi những gì schema khai báo trên mọi đường ghi (REST, MCP,
flow, import và seed của template):
- **Default.** Khi tạo, một field có `defaultValue` mà payload không gửi sẽ nhận
  giá trị đó trước khi validate, nên field vừa `required` vừa có default có thể
  bỏ trống. Giá trị tường minh, kể cả `null`, được giữ nguyên. Cập nhật không bao
  giờ điền default.
- **Unique.** Field `unique` từ chối giá trị mà một item còn sống khác cùng site
  và collection đang giữ: **409 `RECORD_NOT_UNIQUE`**, khi tạo, tạo hàng loạt
  (cả trong cùng lô) và cập nhật. Các lần ghi đồng thời cùng một giá trị được
  xếp tuần tự trong cơ sở dữ liệu, nên đúng một lần thành công. Item đã xoá mềm
  giải phóng giá trị của nó. Field mã hoá không được kiểm tra (ciphertext khác nhau).
- **Tham chiếu.** Giá trị m2o (và foreign key ở phía many của o2m) phải là id
  của một item còn sống thuộc collection liên quan trong cùng site: nếu không là
  **400 `INVALID_FOREIGN_KEY`**, và item đích bị khoá cho tới khi lần ghi commit.
  Quan hệ tới collection hệ thống hoặc external không được kiểm tra. Cập nhật chỉ
  kiểm tra các giá trị nó thay đổi, nên một giá trị treo có sẵn không chặn một
  lần sửa không liên quan.

**Các bản ghi phụ thuộc (Dependent records).** Vì các tham chiếu item nằm trong JSONB (không phải cột FK vật lý), `onDelete` của một quan hệ được thực thi ở lớp ứng dụng. Khi `DELETE`, nếu một quan hệ khai báo `restrict` vẫn còn bản ghi trỏ tới item, lệnh xóa sẽ bị chặn với **409 `DEPENDENT_RECORDS_EXIST`** và một mảng `dependents`. (`set null`/`cascade` **không** tự động áp dụng khi xóa mềm — điều đó sẽ làm hỏng khả năng phục hồi của xóa mềm; trình biên tập phải xóa chúng một cách tường minh.) Rich text liên kết tới hoặc nhúng item cũng chặn lệnh xóa: các nhóm đó có `kind: "richtext"`, `relation: "richtext:<collection>.<field>"` và `onDelete: "restrict"`, và được gỡ bằng cách sửa nội dung đang tham chiếu (xem [Rich text](../features/rich-text.md)). `GET …/dependents` trả về `{ data: { blocking, dependents: [{ relation, kind, collection, field, onDelete, count, sample }] } }`. `POST …/resolve-dependents` nhận `{ action: "set_null"|"delete"|"reassign", relation, newTargetId?, hard? }` và chạy trong một transaction (lệnh delete ủy quyền cho đường dẫn xóa item thông thường). Lỗi: `DEPENDENT_RECORDS_EXIST` (409), `FIELD_REQUIRED` (409, set_null trên trường bắt buộc), `INVALID_TARGET` (422, reassign), `RICHTEXT_REFERENCE` (422, không thể xử lý hàng loạt nhóm rich text), `NOT_FOUND` (404).

**Export.** `GET /items/:collection/export?format=csv|json&fields=&locales=&relations=id|slug|embed&filter=&sort=&status=` xuất theo luồng mọi dòng khớp (phân trang keyset, nên không giới hạn kích thước). Endpoint dùng quyền `read` của người gọi và cú pháp `filter`/`sort` của endpoint danh sách, chạy hook `items.export.before` của extension cho từng dòng, và ghi một mục audit `items_exported`. CSV ghi một cột `field.locale` cho mỗi locale của trường dịch được và vô hiệu hoá công thức bảng tính; JSON có dạng `{ collection, format: "lumibase-export@1", exportedAt, fields, locales, relations, items: [{ id, status, sort, created_at, updated_at, data }] }`. Lỗi trả về trước khi bắt đầu stream: `400 VALIDATION` / `400 UNKNOWN_FIELD` / `400 INVALID_FILTER`, `403 FORBIDDEN`, `404 NOT_FOUND`. Xem [Data export](../features/data-export.md).

**Imports.** Job chạy nền đọc lại các định dạng export:

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/imports?collection=&format=csv\|json&mode=create\|upsert` | Upload một file (multipart `file` hoặc body thô) → `202 { data: job }` |
| `GET` | `/api/v1/imports?collection=&status=&limit=` | Các job gần đây (của mình; admin của site thấy tất cả) |
| `GET` | `/api/v1/imports/:id` | Tiến độ và các bộ đếm của job |
| `GET` | `/api/v1/imports/:id/errors` | Lỗi theo dòng; `?format=csv` để tải về |
| `POST` | `/api/v1/imports/:id/cancel` | Dừng một job đang chờ hoặc đang chạy |

File không hợp lệ bị từ chối với `400 VALIDATION` / `413 PAYLOAD_TOO_LARGE` trước khi tạo job; thiếu quyền `create` (hoặc `update` với `upsert`) trả `403`. Xem [Data import](../features/data-import.md#job-import-chạy-nền).

**Phân trang danh sách & Tổng số.** `GET /items/:collection` chấp nhận `limit` (1–200, mặc định 25), `offset`, và `meta`:

- `meta=total_count` (mặc định) — phản hồi là `{ data, meta: { total, limit, offset } }`.
- `meta=none` — bỏ qua câu lệnh aggregate `count(*)` để truy vấn rẻ hơn; phản hồi là `{ data, meta: { limit, offset } }` (không có `total`). Dùng cho dạng cuộn vô tận (infinite-scroll) / bảng tin không bao giờ hiển thị tổng số trang.

Mặc định không đổi, nên các client hiện tại tiếp tục nhận `meta.total`. `@lumibase/sdk` `readItems` chấp nhận tùy chọn `meta` tương tự.

**Trạng thái xuất bản, nhóm (cohort) và bản sao (epic #668).**

- **Dấu thời gian xuất bản (#687).** Mỗi item mang `firstPublishedAt` (gán
  ở lần xuất bản đầu tiên, không bao giờ đổi), `publishedAt` (lần xuất bản gần
  nhất, giữ nguyên khi gỡ xuất bản) và `hasUnpublishedChanges`. Một lần ghi là
  *xuất bản* khi item chuyển sang `published`, hoặc khi body gửi rõ
  `status: "published"` (xuất bản lại). Sửa dữ liệu của item đã từng được xuất
  bản sẽ đặt `hasUnpublishedChanges: true`; lần xuất bản kế tiếp xoá cờ này.
  Lưu mà không đổi gì thì không đổi gì. `GET /items/:collection?modifiedSincePublish=true`
  chỉ liệt kê item đã bị sửa. GraphQL trả các giá trị này qua `_firstPublishedAt`,
  `_publishedAt` và `_hasUnpublishedChanges`.
- **Cohort (#688).** `GET /items/:collection` và `GET /items/:collection/:id`
  nhận `publicationState=live|preview|all`: `live` = `published` và nằm trong
  khung xuất bản, `preview` = `draft` + `published`, `all` = không lọc theo
  cohort. Phần mở rộng quan hệ lồng nhau (`fields=rel.*`, `deep`) theo cùng
  cohort. Người gọi ẩn danh và người dùng realm frontend luôn nhận `live`, bất
  kể yêu cầu gì. Không truyền tham số thì hành vi không đổi (chỉ RBAC quyết
  định). Giá trị lạ trả `400 VALIDATION`. Trường danh sách và `_by_id` của
  GraphQL nhận cùng đối số `publicationState`; quan hệ lồng nhau đi theo nó.
- **Nhân bản (#689).** `POST /items/:collection/:id/duplicate` với body tuỳ
  chọn `{ relations?: "reference"|"deep"|"none", translations?: boolean,
  locale?: string, overrides?: object }` tạo một bản sao `draft` qua đường tạo
  item thông thường (cần `read` trên bản gốc và `create` trên collection).
  Trường chuỗi duy nhất (và `slug`) được thêm hậu tố `-copy`, `-copy-2`, …;
  giá trị duy nhất khác bị bỏ. `reference` (mặc định) sao chép liên kết m2m,
  `deep` sao chép thêm một tầng item con o2m, `none` chỉ sao chép item.
  `translations: false` chỉ giữ `locale` (mặc định: locale mặc định của site)
  của các trường `translatable-text`. Phản hồi `201 { data, meta: { sourceId,
  related } }`; một mục audit `item_duplicated` ghi lại bản gốc.
- **Bỏ qua revision (#693).** `PATCH`/`PUT ?saveRevision=false` ghi item mà
  không tạo dòng revision (autosave, ghi bằng máy). Lần ghi do agent thực hiện
  luôn ghi revision (provenance). Collection có thể giới hạn lịch sử bằng
  `meta.revisionRetention: { maxRevisions?, maxAgeDays? }`; một lượt quét mỗi
  giờ xoá revision cũ nhưng luôn giữ revision mới nhất của mỗi item, revision
  đang staged, revision được release ghim và revision của agent.

Xem [Editorial UX](../features/editorial-ux.md).

**Header tùy chọn:**
- `X-Lumi-Draft: true` — lấy phiên bản nháp
- `X-Lumi-Locale: vi` — áp dụng dịch ở phía server

**Tạo mục:**
```json
{ "title": "Hello World", "status": "draft", "author": "usr_abc123" }
```

**Tạo hàng loạt (body dạng mảng):**
```json
[
  { "title": "Article 1", "status": "published" },
  { "title": "Article 2", "status": "draft" }
]
```

---

## 3b. Content Releases

Một **Release** gom các bản sửa đổi mục cụ thể trên nhiều collection thành một gói có tên để xuất bản tất cả cùng lúc — thủ công hoặc lên lịch theo ngày/giờ (giống Directus Releases). Xuất bản ủy quyền cho đường dẫn cập nhật item, do đó các cổng biên tập, xác thực, quyền và hook đều được áp dụng.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/releases` | Tạo release (`draft`, hoặc `scheduled` nếu `publishAt` được đặt) |
| `GET` | `/api/v1/releases` | Liệt kê các release (`?status=&page=&limit=`) |
| `GET` | `/api/v1/releases/:id` | Chi tiết release + các mục của nó |
| `PATCH` | `/api/v1/releases/:id` | Cập nhật meta, `addItems`/`removeItems`, đặt `publishAt` |
| `GET` | `/api/v1/releases/:id/validate` | Tóm tắt kiểm tra hợp lệ trước khi xuất bản (#692) |
| `POST` | `/api/v1/releases/:id/publish` | Xuất bản ngay (thủ công) |
| `DELETE` | `/api/v1/releases/:id` | Xóa release (xóa nối tiếp các mục) |

**Body Tạo / Patch:**
```json
{
  "name": "Spring launch",
  "atomicityMode": "all_or_nothing",
  "publishAt": "2026-07-01T09:00:00Z",
  "maintenanceWindow": { "windows": [{ "dow": 1, "start": "09:00", "end": "17:00" }] },
  "addItems": [
    { "collection": "articles", "itemId": "itm_1", "targetStatus": "published", "revisionId": "rev_3" }
  ]
}
```

`atomicityMode`: `all_or_nothing` (kiểm tra trước mọi mục có thể xuất bản được — tồn tại, chưa bị xóa, thỏa mãn cổng biên tập — và không xuất bản gì nếu có bất kỳ mục nào bị chặn) hoặc `best_effort` (xuất bản độc lập từng mục, ghi nhận kết quả từng mục). `revisionId` ghim snapshot của bản sửa đổi cụ thể; bỏ qua để xuất bản trạng thái live của mục tại thời điểm xuất bản.

**Response Xuất bản** (`{ data: { release, status, outcomes } }`): `status` là `published` | `partially_failed` | `failed`; mỗi outcome là `{ collection, itemId, outcome: 'published'|'skipped'|'failed', reason? }`. Xuất bản một phần / thất bại vẫn trả về **HTTP 200** kèm kết quả.

**Mã lỗi:** `EMPTY_RELEASE` (422), `ALREADY_PUBLISHED` (409), `RELEASE_IMMUTABLE` (409, chỉnh sửa các mục của release đã xuất bản), `ITEM_NOT_FOUND` (404), `REVISION_STAGED` (409, ghim bản sửa đổi chưa commit), `VALIDATION_FAILED` (422, bao gồm `publishAt` trong quá khứ). Các yếu tố chặn xuất bản từng mục xuất hiện dưới dạng lý do outcome `EDITORIAL_GATE_REQUIRED` / `ITEM_DELETED` / `FORBIDDEN`.

**Quyền.** Thêm một item cần `update` trên item đó gồm cả `status`; sửa, lên
lịch, xuất bản hoặc xóa một release cần quyền đó trên mọi item trong release
(`403 FORBIDDEN`). Khi đọc, các item mà người gọi không được đọc bị bỏ qua;
release không còn item nào là `404`, trừ khi nó rỗng và do chính người gọi tạo.
Site admin thấy và xóa được mọi release. Phiên của người dùng cuối và người dùng
không có quyền truy cập Studio nhận `403 APP_ACCESS_DENIED`; API key dùng quyền
của chính nó.

**Tóm tắt kiểm tra hợp lệ (#692).** `GET /releases/:id/validate` kiểm tra đầy đủ
(gồm cả trường bắt buộc và điều kiện form-layout) mọi item mà release sẽ xuất
bản — dùng snapshot của revision được ghim nếu có. Phản hồi:
`{ data: { valid, checked, items: [{ collection, itemId, issues: [{ field, code, message }] }] } }`;
`items` chỉ liệt kê item có vấn đề, và `field` là đường dẫn dạng dấu chấm tới
trường lỗi. Khi xuất bản, cùng phép kiểm tra này chạy trước: item không hợp lệ
không bao giờ được xuất bản và nhận lý do outcome `VALIDATION_FAILED` kèm
`issues`. Ở chế độ `all_or_nothing` điều đó làm cả release thất bại; ở
`best_effort` các item hợp lệ vẫn được xuất bản. Trang **Releases** của Studio
hiển thị bản tóm tắt với liên kết mở trình soạn item ngay tại trường lỗi
(`#field=<name>`).

Các release lên lịch được xuất bản qua nhịp `content-scheduler` dùng chung (`sweepDueReleases`) — idempotent và nhận biết `maintenanceWindow`. Chúng được
xuất bản với quyền mà người lên lịch đang có tại thời điểm đó. Khi không rõ người
lên lịch hoặc người đó không còn được phép, release chuyển sang `failed`, và
`statusReason` bắt đầu bằng `SCHEDULER_UNKNOWN`, `PRINCIPAL_NOT_MEMBER`,
`PRINCIPAL_INACTIVE`, `API_KEY_REVOKED` hoặc `APP_ACCESS_DENIED`. Release thất bại
có thể được lên lịch lại.

---

## 3c. Live preview (epic #667)

Preview token cho phép frontend đọc nội dung draft trong thời gian ngắn. Mô hình
bảo mật: [ADR-014](../architecture/decisions/adr-014-preview-bridge-threat-model.md);
hướng dẫn: [Live preview & visual editing](../features/visual-editing.md).

| Method | Path | Mô tả |
|--------|------|-------|
| `POST` | `/api/v1/preview/token` | Mint token (chỉ user principal; 30/phút/user → `429`) |
| `GET` | `/api/v1/preview/tokens` | Token còn sống (site admin: tất cả; người khác: của mình) |
| `POST` | `/api/v1/preview/tokens/:id/revoke` | Thu hồi một token (site admin: bất kỳ; người khác: của mình) |
| `POST` | `/api/v1/preview/tokens/revoke-all` | Xoay vòng — thu hồi mọi token còn sống của site (site admin) |
| `GET` | `/api/v1/preview/settings` | `{ allowedOrigins, ttlSeconds }` |
| `PUT` | `/api/v1/preview/settings` | Cập nhật (site admin; chỉ origin chính xác) |
| `GET` | `/api/v1/deliver/preview/:site_id` | Public: token nhắm tới gì (+ item / thành viên release) |
| `GET` | `/api/v1/deliver/preview/:site_id/items/:collection` | Public: item đang live + overlay của token (`?limit=&offset=`, tối đa 100) |
| `GET` | `/api/v1/deliver/preview/:site_id/items/:collection/:id` | Public: một item qua overlay |
| `GET` | `/api/v1/deliver/preview/:site_id/page/:slug` | Public: một trang, mỗi `source` của section được đọc qua overlay (`{ data: { page, sections }, meta }`). Đây là cách đọc duy nhất hiện item chưa xuất bản trên trang |

**Body khi mint** — một item (+ `versionKey` tuỳ chọn) hoặc một release:
```json
{ "collection": "posts", "itemId": "itm_1", "versionKey": "redesign", "locale": "vi", "ttlSeconds": 900 }
```
`201 { data: { id, token, expiresAt, url, … } }` — `token` chỉ hiện một lần;
`url` dựng từ `meta.previewUrl` của collection (hoặc `null`).

**Lần đọc public** nhận token ở header `x-lumibase-preview` hoặc `?__preview=`.
Mọi lỗi (sai định dạng, site khác, hết hạn, bị thu hồi, người tạo mất quyền) đều
là `401 { errors: [{ code: "PREVIEW_UNAUTHORIZED" }] }` với body giống hệt nhau.
Response: `Cache-Control: private, no-store`, `X-Robots-Tag: noindex, nofollow`,
`Referrer-Policy: no-referrer`. Sự kiện audit: `preview.token_minted`,
`preview.read`, `preview.token_rejected`, `preview.token_revoked`,
`preview.tokens_rotated`, `preview.settings_updated`.

---

## 3d. Content Environments (#853)

Fork một site thành một site con cô lập, rồi promote schema và nội dung về lại.
Nằm sau release flag `content-environments` (mọi route trả `404` khi tắt),
control-plane guard và `requireSiteAdmin()` trên site của request (origin). Chỉ
staff user: API key bị từ chối với `403 STAFF_USER_REQUIRED`. Environment luôn
được nạp dưới site của request, nên key của site khác là `404 NOT_FOUND`. Hướng
dẫn: [Content Environments](../features/content-environments.md).

| Method | Path | Mô tả |
|---|---|---|
| `GET` | `/api/v1/environments` | Các environment của site này: `{ data: [{ id, key, name, status, statusReason, siteId, originSiteId, contentScope, progress, forkedAt, mergedAt, createdAt, updatedAt }] }`. `siteId` là site con. |
| `POST` | `/api/v1/environments` | Fork `{ key, name, contentScope }` → `202` với `status: "forking"`. `contentScope`: `{ mode: "none" }`, `{ mode: "all" }` hoặc `{ mode: "collections", collections }`. `400 VALIDATION`, `400 UNKNOWN_COLLECTION`, `409 ENVIRONMENT_KEY_TAKEN`, `409 ENVIRONMENT_LIMIT_REACHED` (`ENVIRONMENTS_MAX_PER_SITE`, mặc định 3; setting `environments.maxPerSite` chỉ được hạ xuống), `409 ENVIRONMENT_ORGANIZATION_LIMIT_REACHED` (`ENVIRONMENTS_MAX_PER_ORGANIZATION`, mặc định 20), `409 ENVIRONMENT_TOO_LARGE` (`ENVIRONMENTS_MAX_ITEMS_PER_FORK`, mặc định 50 000, hạ được bằng setting `environments.maxItemsPerFork`; `ENVIRONMENTS_MAX_FILES_PER_FORK`; `ENVIRONMENTS_MAX_SCHEMA_ROWS_PER_FORK`), `429 ENVIRONMENT_RATE_LIMITED` (`ENVIRONMENTS_FORKS_PER_SITE_PER_HOUR` theo site, `ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR` theo organization, mặc định 30; kèm `Retry-After`), `409 ENVIRONMENT_NESTING_UNSUPPORTED` |
| `GET` | `/api/v1/environments/:key` | Chi tiết kèm `originChanged`, `changedItems` (tối đa 1 000) và `truncated` |
| `DELETE` | `/api/v1/environments/:key` | Xoá site con. `409 ENVIRONMENT_BUSY` khi đang merging hoặc khi một bước fork đang giữ lease |
| `POST` | `/api/v1/environments/:key/retry` | Chạy tiếp một fork `failed` từ cursor của nó (`202`). `409 ENVIRONMENT_NOT_RETRYABLE` |
| `POST` | `/api/v1/environments/:key/promote/schema` | `{ dryRun = true, resolutions?, confirmRiskyChange?, migrationPlans? }` → `{ data: { dryRun, plan, mergeRunId?, applied? } }`. `plan.entries[]`: `{ kind, key, collection, action, renameFrom?, changes?, risk, requires?, reason? }`, `action` là một trong `unchanged`, `origin-only`, `create`, `update`, `rename`, `delete`, `conflict`, `blocked`. Lỗi khi áp dụng (`422`, `details.blockers`): `UNRESOLVED_CONFLICTS`, `RISKY_CHANGE_UNCONFIRMED`, `MIGRATION_PLAN_REQUIRED`, `MIGRATION_PLAN_UNSUPPORTED` (strategy không biết, hoặc không có cho kiểu mới), `MIGRATION_FAILED` (một giá trị đã lưu không chuyển được: `details.items`, không ghi gì), `COLLECTION_RENAME_UNSUPPORTED`, `ENCRYPTED_FIELD_RENAME_UNSUPPORTED`, `ENCRYPTION_CHANGE_UNSUPPORTED`, `RELATION_IDENTITY_CHANGED`. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST` |
| `POST` | `/api/v1/environments/:key/promote/content` | `{ dryRun = true, items?: [{ collection, itemId }] }` → `{ data: { dryRun, plan, mergeRunId?, outcomes?, counts? } }`. `plan.items[]`: `{ collection, itemId, action, reason?, changedFields? }`, `action` là một trong `unchanged`, `origin-only`, `promote`, `create`, `delete`, `conflict`, `skip`, `blocked`; `plan.truncated` khi vượt 2 000 item. `outcomes[]`: `{ collection, itemId, action, outcome, reason?, revisionId? }`, `outcome` là một trong `promoted`, `created`, `deleted`, `conflict`, `skipped`, `failed`, `unchanged`. Lý do: `ORIGIN_CHANGED`, `ORIGIN_DELETED`, `ITEM_ID_EXISTS`, `SCHEMA_NOT_PROMOTED`, `DEPENDENCY_NOT_PROMOTED`, `EXTERNAL_REFERENCE`, hoặc mã lỗi của ItemService. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST` (khoá đã bị tiếp quản; run dừng trước lần ghi kế tiếp), `429 ENVIRONMENT_DRY_RUN_BUSY` (đã có `ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS` dry run đang chạy). Lần áp dụng có hơn `ENVIRONMENTS_SYNC_APPLY_MAX_WRITES` lần ghi (mặc định 100) trả `202` với `{ mergeRunId, async: true, status: "running", progress: { done, total } }` và chạy tiếp ở nền (lease + tick mỗi phút, quyền của người tạo được kiểm lại ở mỗi bước); poll `GET …/merge-runs/:id`. Khoá được giữ tới khi nó kết thúc. |
| `POST` | `/api/v1/environments/:key/merge` | Merge ba chiều. `{ dryRun = true, items?, resolutions?: { "<collection>/<itemId>": { "<field>" \| "<field>:<locale>" \| "$item": "origin" \| "environment" \| { custom } } } }` → cùng dạng với content promote; item trong plan có thể có thêm `action: "merge"` và mang `auto[]`, `conflicts[]` (`{ key, field, locale?, reason?, base?, origin?, env?, redacted? }`, `reason` là một trong `BOTH_CHANGED`, `PINNED`, `BASE_MISSING`; `redacted` `encrypted` hoặc `hidden` giữ lại các giá trị), `itemConflict` (`ENV_DELETED_ORIGIN_CHANGED`, `ORIGIN_DELETED_ENV_CHANGED`) và `unresolved[]`; `plan.unresolved` đếm số item còn mở. Outcome có thêm `merged` (lý do `NOTHING_TO_WRITE`, `KEPT_ORIGIN`, `TOOK_ENVIRONMENT_DELETE`) và `revertible`. `422 UNRESOLVED_CONFLICTS` (kèm `details.items`) và không ghi gì khi còn conflict chưa có resolution. `409 ENVIRONMENT_BUSY`, `409 ENVIRONMENT_NOT_READY`, `409 MERGE_LOCK_LOST`, `429 ENVIRONMENT_DRY_RUN_BUSY`. Lần áp dụng lớn trả `202` như content promote |
| `GET` | `/api/v1/environments/:key/merge-runs` | Các lần promote, merge và hoàn tác đã áp dụng, mới nhất trước, theo trang: `?limit=` 1–100 (mặc định 20), `?before=<runId>` cho trang kế → `{ data, meta: { limit, nextCursor } }`. Dòng tóm tắt: `{ id, siteId, environmentId, kind, status, plan, revertible, counts, error, startedBy, startedAt, finishedAt, progress }` (`progress`: `{ done, total }` số item một lần áp dụng đã ghi, `null` với run schema và revert) (`plan` không có danh sách theo item); `kind` là một trong `schema`, `content`, `merge`, `revert`; `status` là một trong `running`, `succeeded`, `failed`, `reverted`; `plan.undoExpired` khi dữ liệu hoàn tác đã bị bỏ. `400 VALIDATION` |
| `GET` | `/api/v1/environments/:key/merge-runs/:id` | Một run đầy đủ: cùng các field cộng `plan` trọn vẹn và `outcomes` (mỗi cái mang `revertible`). Dữ liệu hoàn tác không bao giờ rời server. `404 NOT_FOUND`, kể cả với run của environment hay site khác |
| `POST` | `/api/v1/environments/:key/merge-runs/:id/revert` | Hoàn tác một merge run đã thành công, hoặc phần mà một run thất bại đã ghi trước khi dừng → `{ data: { revertRunId, outcomes, counts } }`; `outcome` là một trong `reverted`, `conflict` (`ORIGIN_CHANGED`, `ORIGIN_DELETED`: đã bị sửa từ đó, không bị đụng), `skipped` (`DELETE_NOT_REVERTIBLE`, `NOTHING_WRITTEN`, `NO_UNDO_DATA`), `failed`. `404 NOT_FOUND`, `409 NOT_REVERTIBLE` (run schema hoặc content, đã hoàn tác, hoặc dữ liệu hoàn tác đã hết hạn: `details.reason: "UNDO_EXPIRED"`, xem `ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS` / `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS`), `409 ENVIRONMENT_BUSY`, `409 MERGE_LOCK_LOST` |

Ghi nội dung đi qua item service của người gọi ở origin với `If-Match` là
`version` của origin lúc lập kế hoạch; lần ghi thua cuộc đua được báo là
`conflict`. Revision do promote ghi mang
`sources: [{ type: "environment", environmentId, mergeRunId }]`.

Site con mang setting của nền tảng `environment.origin`;
`POST /api/v1/settings` và `DELETE /api/v1/settings/:key` trả
`403 SETTING_RESERVED` cho mọi key `environment.*`. Delivery công khai của một
environment trả `X-Robots-Tag: noindex, nofollow`.

---

## 4. Permissions, Roles & Policies

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/permissions/me` | Ma trận quyền hiệu lực của người dùng hiện tại |
| `POST` | `/api/v1/permissions/check` | Debug: đánh giá một quy tắc policy |
| `GET/POST/PATCH/DELETE` | `/api/v1/roles` | CRUD Role. `parentId` khiến role kế thừa permission row của các tổ tiên ([ADR-357](../architecture/decisions/adr-357-role-inheritance.md)); role cha là chính nó, không thuộc site, tạo chu trình, vượt 8 cấp hoặc đặt trên role public sẽ trả `400` với `ROLE_PARENT_SELF` / `ROLE_PARENT_NOT_FOUND` / `ROLE_PARENT_CYCLE` / `ROLE_PARENT_TOO_DEEP` / `ROLE_PARENT_PUBLIC`. `GET /api/v1/roles/:id` thêm `inherited` và `inheritance.status` |
| `GET/POST/PATCH/DELETE` | `/api/v1/policies` | CRUD Policy. Policy có `managedRoleId` mang cờ Admin access / App access của một role và do database giữ: sửa hoặc xóa nó, thêm dòng quyền hoặc user, gắn nó vào role khác hoặc API key, hay gỡ nó khỏi role của nó đều trả `409 ROLE_FLAG_POLICY_MANAGED` |
| `GET/POST/DELETE` | `/api/v1/policies/:id/permissions` | Các quy tắc quyền trong một policy |
| `POST` | `/api/v1/policies/:id/attach` | Gắn policy cho một role, user, hoặc team |

**Cấu trúc quy tắc quyền:**
```json
{
  "collection": "articles",
  "action": "read",
  "fields": ["id", "title", "status"],
  "conditions": { "status": { "_eq": "published" } }
}
```

---

## 5. Users & Teams

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET/POST` | `/api/v1/users` | Liệt kê / tạo người dùng |
| `GET/PATCH/DELETE` | `/api/v1/users/:id` | Lấy / cập nhật / xóa người dùng |
| `GET`/`PATCH` | `/api/v1/users/:id/metadata` | Đọc / thay `publicMetadata` và `privateMetadata` của một thành viên trên site này (quản trị site) |
| `POST` | `/api/v1/users/invite` | Gửi email mời |
| `GET` | `/api/v1/users/:id/sessions` | Liệt kê các phiên hoạt động |
| `DELETE` | `/api/v1/sessions/:id` | Thu hồi một phiên làm việc |
| `GET/POST/PATCH/DELETE` | `/api/v1/teams` | CRUD Team |

---

## 6. Files & Assets

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/files/presigned-url` | Lấy URL PUT presigned của R2/S3 |
| `POST` | `/api/v1/files` | Đăng ký metadata file sau khi upload; điền `contentHash` + metadata nhúng, trả `meta.duplicates` |
| `GET` | `/api/v1/files` | Liệt kê file: `?folder=<id\|root>&subfolders=true&search=&mime=image/*,application/pdf&ids=&limit=&offset=` → `meta.total` |
| `GET` | `/api/v1/files/:id` | Metadata file |
| `PATCH` | `/api/v1/files/:id` | Đổi tên (`filenameDownload`), di chuyển (`folder`), `metadata` biên tập; id và storage key không bao giờ đổi |
| `DELETE` | `/api/v1/files/:id` | Xoá an toàn: `409 FILE_IN_USE` kèm tham chiếu trừ khi `?confirm=true` (policy `confirm`); không bao giờ xoá với policy `block` |
| `PUT` | `/api/v1/files/:id/content` | Thay byte tại chỗ (cùng id/key/tham chiếu, `version`+1, bản cũ được giữ để hoàn tác); `If-Match: "v<n>"`, `?filename=` |
| `GET` | `/api/v1/files/:id/content` | Phân phối byte hiện tại; `?v=<version>` → immutable; `423` khi quét mã độc đang chờ/thất bại |
| `GET` | `/api/v1/files/:id/versions` | Các binary trước đó trong thời gian lưu giữ |
| `POST` | `/api/v1/files/:id/versions/:versionId/restore` | Khôi phục một binary trước đó (bản thân nó là một lần thay) |
| `GET` | `/api/v1/files/:id/usage` | Item và page tham chiếu file |
| `POST` | `/api/v1/files/:id/scan` | Chạy lại quét mã độc (site admin) |
| `GET` | `/api/v1/files/duplicates?hash=` | File cùng nội dung (SHA-256 hex); cũng có `POST` với `{ hash }` |
| `POST` | `/api/v1/files/bulk` | `{ ids, folder?, metadata? }` di chuyển / metadata biên tập hàng loạt; `meta.skipped` |
| `GET/PUT` | `/api/v1/files/settings` | Thiết lập DAM (`files.dam`); `PUT` cần site admin |
| `GET` | `/api/v1/files/folders` · `/folders/tree` | Thư mục (dạng phẳng / lồng nhau kèm `path`) |
| `POST/PATCH/DELETE` | `/api/v1/files/folders[/:id]` | Tạo / đổi tên+di chuyển (`409 FOLDER_CYCLE`) / xoá thư mục rỗng (`409 FOLDER_NOT_EMPTY`); site admin |
| `OPTIONS` | `/api/v1/files/tus` | Khám phá TUS 1.0: `Tus-Version`, `Tus-Extension: creation,termination,expiration`, `Tus-Max-Size` |
| `POST` | `/api/v1/files/tus` | Tạo upload tiếp tục được: `Upload-Length` + `Upload-Metadata` (`filename`, `filetype`, tuỳ chọn `folder`, `alt`) → `201` kèm `Location`, `Upload-Expires` |
| `HEAD` | `/api/v1/files/tus/:id` | `Upload-Offset` / `Upload-Length` đã ghi; `X-Lumi-File-Id` khi hoàn tất; `410` khi đã hết hạn |
| `PATCH` | `/api/v1/files/tus/:id` | Nối một chunk tại `Upload-Offset` (`application/offset+octet-stream`), tất cả hoặc không; `409 OFFSET_MISMATCH`; chunk cuối tạo file (`X-Lumi-File-Id`) |
| `DELETE` | `/api/v1/files/tus/:id` | Huỷ: abort multipart upload và xoá các phần đã lưu |
| `GET` | `/api/v1/files/:id/captions` | Các track phụ đề/caption của video dưới dạng dữ liệu `<track>` (`kind`, `locale`, `label`, `isDefault`, `src` ghim version) (#871) |
| `POST` | `/api/v1/files/:id/captions` | Gắn file WebVTT: `{ captionFileId, locale, kind?, label?, isDefault? }`; `409 CAPTION_EXISTS`, `415 CAPTION_NOT_VTT`, `422 LOCALE_NOT_ENABLED` |
| `PATCH/DELETE` | `/api/v1/files/:id/captions/:captionId` | Sửa track (một mặc định mỗi kind) / gỡ track (file WebVTT vẫn giữ) |
| `GET` | `/api/v1/files/:id/video` | Trạng thái xử lý video (`uploaded`/`processing`/`ready`/`failed`); `meta.enabled`, `meta.providerConfigured` (#871) |
| `POST` | `/api/v1/files/:id/video/retry` | Gửi lại video thất bại hoặc đang xếp hàng (files `update`); `409 VIDEO_NOT_RETRYABLE`, `503 VIDEO_PROVIDER_NOT_CONFIGURED` |
| `GET` | `/api/v1/files/:id/video/playback` | `{ hls, poster, expiresAt }`, do provider ký và có hạn khi bật `video.signedPlayback`; `409 VIDEO_NOT_READY` |
| `POST` | `/api/v1/video/webhook/:provider` | **Công khai**, callback của provider được kiểm chữ ký (`cloudflare-stream`, `mux`); `401` khi chữ ký sai |
| `GET` | `/api/v1/video/source/:token` | **Công khai**, URL có chữ ký sống ngắn để provider kéo bản gốc; một `404` cho mọi lỗi |
| `GET` | `/api/v1/assets/:id` | Phục vụ/biến đổi hình ảnh (tham số query bên dưới) |
| `POST` | `/api/v1/media/:key` | Upload bytes media thô (RBAC `media:create`; bảo vệ upload áp dụng) |
| `GET` | `/api/v1/media/:key` | Tải về media (phục vụ dạng `attachment` + `nosniff`); kèm tham số biến đổi → 302 tới file biến đổi |
| `DELETE` | `/api/v1/media/:key` | Xóa media object |
| `GET` | `/api/v1/transform-presets` | Liệt kê các preset biến đổi hình ảnh có tên (RBAC `media:read`) |
| `POST` | `/api/v1/transform-presets` | Tạo preset `{ key, name, dsl }` (RBAC `media:create`) |
| `PATCH` | `/api/v1/transform-presets/:id` | Cập nhật preset (RBAC `media:update`) |
| `DELETE` | `/api/v1/transform-presets/:id` | Xóa preset (RBAC `media:delete`) |
| `GET` | `/api/v1/uploads/config` | Policy upload hiệu lực + danh mục kiểu file (bất kỳ thành viên nào) |
| `PUT` | `/api/v1/uploads/config` | Cập nhật danh sách cho phép / giới hạn kích thước (site admin) |

**DSL biến đổi hình ảnh (`/api/v1/media/:key` và `/api/v1/assets/:id`):**
```
?width=800&height=600&format=webp&quality=80&fit=cover&focal=0.5,0.5
?preset=thumbnail
```
Tại `/media/:key`, các tham số biến đổi được xác thực đối với `transformDslSchema` (`@lumibase/contracts`; `MAX_DIM=5000`) và request chuyển hướng 302 tới URL hình ảnh runtime (CF Image Resizing / Imgproxy). Không có tham số → bytes gốc. `?preset=<key>` giải quyết một hàng `transform_presets` đã lưu cho site. Xem `.kiro/specs/image-transform-dsl`.

**Quyền truy cập `/api/v1/files`.** Site admin có toàn quyền; thành viên khác cần một policy permission `files` mà rule của nó được đánh giá trên từng file theo `folder`, `folder_path`, `uploaded_by`, `mime` và `id` (phân quyền theo thư mục). Xem `docs/en/features/digital-asset-management.md` (epic #670).

**Chính sách upload (`/api/v1/uploads/config`).** Được thực thi bởi bộ bảo vệ `file-upload-policy` trên mọi bề mặt upload (`POST /api/v1/files`, `PUT /api/v1/files/upload/:key`, `PUT /api/v1/files/:id/content`, `POST /api/v1/media/:key`, và khai báo tạo TUS `POST /api/v1/files/tus`): role public không thể upload; body bị giới hạn dung lượng trên độ dài byte thực tế; MIME được khai báo phải nằm trong danh sách cho phép và khớp với đuôi file; bytes thô được kiểm tra nội dung (magic bytes) và các file thực thi / SVG nội dung hoạt động bị từ chối; hình ảnh raster được quét payload script/executable chèn vào (polyglot) và bị từ chối. Danh sách cho phép + giới hạn giải quyết `per-site DB (settings key upload_policy) → env (FILE_UPLOAD_*, bị giới hạn theo catalogue loại upload trừ khi FILE_UPLOAD_ALLOW_UNCATALOGUED_MIME=true) → default`; đường upload ký sẵn dùng site của token. Key presigned gắn theo site (`sites/<siteId>/files/…`) và `POST /api/v1/files` từ chối `filenameDisk` nằm ngoài site của người gọi (`400 FILENAME_DISK_OUT_OF_SCOPE`, #993). Mỗi key presigned được gắn với principal đã xin nó: chỉ principal đó đăng ký được key, một lần và chỉ sau khi bytes đã upload xong (`400 UPLOAD_CLAIM_INVALID`, `409 UPLOAD_NOT_COMPLETE`), và key đã đăng ký từ chối mọi PUT ký sẵn tiếp theo (`409 UPLOAD_ALREADY_REGISTERED`; thay file qua `PUT /api/v1/files/:id/content`). Xem spec tính năng `.kiro/specs/upload-file-controls/` và `docs/en/security/runtime-security-guards-plan.md` §3 để biết các đảm bảo đầy đủ.

```
GET  /api/v1/uploads/config
→ { data: { maxBytes, allowedMimeTypes[], allowedExtensions[], catalogue[] } }

PUT  /api/v1/uploads/config           # chỉ site admin
{ "maxBytes": 5242880, "allowedMimeTypes": ["image/png","image/jpeg"] }
```

### 6b. View presets (collection views + bookmarks)

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/presets/effective?collection=` | View mặc định hiệu lực (độ ưu tiên user > role-chain > global), kèm `sourceScope` |
| `GET` | `/api/v1/presets/bookmarks?collection=` | Các bookmark có tên hiển thị cho người gọi, kèm `sourceScope` |
| `GET` | `/api/v1/presets` | Liệt kê các preset (tùy chọn `?collection=`) |
| `POST` | `/api/v1/presets` | Tạo preset/bookmark; phạm vi user tự quản lý, role/global yêu cầu admin |
| `PATCH` | `/api/v1/presets/:id` | Cập nhật (được ủy quyền dựa trên phạm vi hiện tại của hàng) |
| `DELETE` | `/api/v1/presets/:id` | Xóa (user sở hữu của mình; role/global yêu cầu admin) |

Phạm vi được suy ra từ các cột sở hữu: `userId` được đặt → user, `roleId` được đặt → role, không có gì → global. Các preset role kế thừa theo chuỗi `roles.parentId`. Xem `.kiro/specs/presets-inheritance`.

### 6c. Translation memory

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/tm?source=&target=&entrySource=&limit=&offset=` | Liệt kê các mục TM (phân trang; `meta { total, limit, offset }`) |
| `POST` | `/api/v1/tm` | Upsert một mục |
| `PATCH` | `/api/v1/tm/:id` | Sửa target/quality/source (phạm vi siteId, 404 cross-tenant) |
| `DELETE` | `/api/v1/tm/:id` | Xóa một mục (phạm vi siteId) |
| `POST` | `/api/v1/tm/lookup` | Trực quan khớp mờ tốt nhất `{ query, sourceLang, targetLang, threshold? }` → `{ match: { entry, score } | null }`, `meta { threshold, limited }` |
| `POST` | `/api/v1/tm/translate` | Pipeline dịch máy `{ text, from, to, provider? }` (TM → thuật ngữ → nhà cung cấp). `503 MT_NOT_CONFIGURED` khi site chưa có nhà cung cấp dịch |
| `POST` | `/api/v1/tm/translate-item` | `{ collection, from, to, values, provider? }` → giá trị field đã dịch cho một ngôn ngữ; không có gì được lưu |

Mọi route `/api/v1/tm` từ chối publishable API key và session frontend (subscriber) với `403 FORBIDDEN`; caller khác cần quyền `lumibase_translation_memory` read (liệt kê, tra cứu), create, update hoặc delete, và `lumibase_machine_translation` `create` cùng quyền đọc memory cho `translate` và `translate-item` (quản trị site được miễn). `POST /tm` trả `409 TM_FULL` khi chạm `TM_MAX_ENTRIES_PER_SITE`. Một đoạn văn bản tối đa 20.000 ký tự; một lần gọi `translate-item` nhận tối đa 500 đoạn và 100.000 ký tự (`413 MT_REQUEST_TOO_LARGE`). Lệnh gọi DeepL được tính vào budget MT của site (`429 MT_QUOTA_EXCEEDED` / `MT_PRINCIPAL_QUOTA_EXCEEDED` / `MT_BUDGET_EXCEEDED` kèm `Retry-After`, `503 MT_QUOTA_UNAVAILABLE`); xem `MT_SITE_*` trong `deployment/environment-variables.md`. `translate` và `translate-item` dùng lại bản dịch đã trả phí của đúng văn bản đó (cùng provider và model, cặp ngôn ngữ, thuật ngữ và hướng dẫn văn phong) trong 24 giờ mà không tính phí (`cached`); kết quả của provider không bao giờ được ghi vào translation memory, mục `mt` (kết quả provider chưa được duyệt) chỉ được khớp chính xác, và gợi ý locale được duyệt riêng được lưu là `human` (gợi ý duyệt qua `decide-bulk` vẫn là `mt`). `MT_PRINCIPAL_QUOTA_EXCEEDED` kèm `Retry-After` nghĩa là job vừa với phần mỗi ngày của một user hoặc key nhưng không vừa phần còn lại trong ngày; không kèm `Retry-After` nghĩa là job lớn hơn cả phần đó (hãy chia nhỏ); `MT_BUDGET_EXCEEDED` không kèm `Retry-After` nghĩa là job lớn hơn cả budget ngày của site. Tra cứu mờ lấy ứng viên của từng đoạn theo độ dài gần nhất trước (code point), tối đa 5.000 mỗi đoạn: trong giới hạn đó kết quả bằng một lần quét toàn bộ; vượt quá thì bản khớp gần có thể bị bỏ lỡ (với chuỗi ngắn, khi vượt khoảng 5.000 mục), và khi đó `meta.limited` / `memory.limited` là `true`, cũng như khi giới hạn công việc cắt ngắn một lần tra cứu. Một lần bỏ lỡ không bao giờ im lặng. Tìm kiếm tương tự có chỉ mục (`pg_trgm`) là bước tiếp theo.

`TM_DEFAULT_THRESHOLD = 75` (`@lumibase/contracts`). Học-TM (Studio) upsert các bản dịch người dùng khi lưu nếu `translations.learnTm` được bật. Xem `.kiro/specs/translation-memory-ui`.

---

## 7. Flows / Automation

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/flows/operations` | Các key thao tác đã đăng ký + gợi ý tùy chọn (editor palette / `validateGraph` knownKeys) |
| `GET` | `/api/v1/flows` | Liệt kê các flow (lọc theo `status`, `trigger`) |
| `POST` | `/api/v1/flows` | Tạo flow mới (xác thực đồ thị khi `active`; flow lịch trình yêu cầu cron hợp lệ) |
| `GET` | `/api/v1/flows/:id` | Lấy chi tiết flow + đồ thị |
| `PATCH` | `/api/v1/flows/:id` | Cập nhật flow (đồ thị, trạng thái, tùy chọn) |
| `DELETE` | `/api/v1/flows/:id` | Xóa flow |
| `POST` | `/api/v1/flows/:id/run` | Kích hoạt thủ công với body làm đầu vào |
| `POST` | `/api/v1/flows/:id/trigger` | **Webhook trigger** — không có phiên CMS; xác thực bằng token theo flow (`x-flow-token` header hoặc `Bearer`), so sánh thời gian hằng số. Input = `{ body, headers, query }` (header chứng thư bị loại bỏ). 404 cho non-webhook/inactive flows; 401 `WEBHOOK_NOT_CONFIGURED`/`UNAUTHENTICATED` |
| `GET` | `/api/v1/flows/:id/runs` | Lịch sử thực thi |
| `GET` | `/api/v1/flows/:id/runs/:runId` | Chi tiết một lần chạy (kết quả các bước) |
| `GET` | `/api/v1/flows/doctor` | Admin. Các phép kiểm chỉ đọc (`checks[]` với `pass`/`warn`/`fail`/`off`) và các Condition cần được chọn (`upgrade.flows[]`) |
| `POST` | `/api/v1/flows/:id/upgrade` | Admin. Body `{ baseUpdatedAt, choices: [{ nodeId, action }] }`, `action` = `no-branch` \| `error-edge` \| `end-on-false`; `400 FLOW_UPGRADE_CHOICE_INVALID` |
| `GET` | `/api/v1/flows/:id/revisions` | Admin. Các phiên bản trước, mới nhất trước (tối đa 50) |
| `POST` | `/api/v1/flows/:id/revisions/:revisionId/revert` | Admin. Body `{ baseUpdatedAt }`; khôi phục phiên bản đó và giữ token webhook hiện tại |

**Phiên bản và cảnh báo:** `PATCH /api/v1/flows/:id` nhận `baseUpdatedAt` (giá trị `updatedAt` bạn đã đọc); upgrade và revert bắt buộc phải có. Nếu flow đã đổi từ lúc đó, server trả `409 FLOW_VERSION_CONFLICT` và không ghi gì. Tạo và cập nhật trả `meta.warnings` (`UNREACHABLE_NODE`, `BRANCH_MISSING`, `CONDITION_UNBRANCHED`, `CONDITION_LEGACY_NO_EDGE`, `MAIL_BODY_MISSING`), không bao giờ chặn việc lưu. Xem [Flows](../features/flows-automation.md).

**Cổng kiểm tra khi lưu:** một flow `active` phải vượt qua xác thực đồ thị dùng chung — nếu không sẽ trả về `400` với `GRAPH_DANGLING_EDGE` / `GRAPH_CYCLE` / `GRAPH_NO_ENTRY` / `GRAPH_UNKNOWN_OPERATION` (+ `nodeId`); bản nháp có thể giữ công việc dở dang không hợp lệ. Các flow lịch trình xác thực `triggerOptions.cron` (5 trường, UTC): `400 CRON_INVALID` khi biểu thức sai định dạng, `400 CRON_REQUIRED` khi kích hoạt mà thiếu cron; `next_run_at` được tính khi lưu và tiến tới bởi scheduler sweep trước mỗi lần xếp hàng chạy (idempotent).

**Triggers:** các flow `event` kích hoạt khi mục được tạo/cập nhật/xóa qua hàng đợi `flow-events` (bộ lọc `triggerOptions.collection` / `.action`, chuỗi hoặc mảng, thiếu = tất cả); các flow `schedule` được quét mỗi nhịp scheduler; các flow `webhook` dùng điểm cuối ở trên; các lần chạy `manual` chạy inline qua `/run`.

**Kích hoạt một flow:**
```bash
POST /api/v1/flows/flw_abc123/run
Content-Type: application/json
Authorization: Bearer <token>

{ "userId": "usr_xyz", "action": "welcome" }
```

**Response:**
```json
{
  "data": {
    "runId": "run_def456",
    "status": "running",
    "startedAt": "2026-06-07T00:00:00Z"
  }
}
```

---

## 7c. Deployments

Deployment target theo site (Vercel / Netlify), kích hoạt deploy thủ công,
trạng thái build và log (spec `deployment-integrations`), cùng môi trường, promote
và phê duyệt deploy (#743, xem `docs/en/features/deployment-environments.md`). Mọi
route trừ inbound webhook cần site admin hoặc một capability `deploy:*`
(permission row `lumibase_deploy:<scope>`): `400 TENANT_REQUIRED` khi không
resolve được site, `403 FORBIDDEN` khi không có cả hai. Tạo/sửa/xoá target,
`PUT /environments` và `GET /:id/logs` vẫn chỉ dành cho site admin (`requireSiteAdmin`).
Token của
Provider được mã hoá khi ghi và không bao giờ được trả về. Body được xác thực bằng
`DeploymentTargetCreateSchema` / `DeploymentTargetUpdateSchema` /
`DeployTriggerSchema` (`@lumibase/contracts`); parse lỗi trả về
`400 VALIDATION`. `400 UNKNOWN_PROVIDER` nghĩa là target đã lưu ghi một
Provider không được đăng ký trong deployment này (chỉ có `vercel` và
`netlify`).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/deployments/targets` | Liệt kê target của site (bỏ các cột token) |
| `POST` | `/api/v1/deployments/targets` | Tạo `{ provider (vercel\|netlify), name, projectId, token, defaultBranch?, productionUrl? }` → `201`. Token được kiểm với Provider trước khi lưu bất cứ thứ gì: `400 TOKEN_INVALID` |
| `PATCH` | `/api/v1/deployments/targets/:id` | Cập nhật `{ name?, projectId?, token?, defaultBranch?, productionUrl?, status? (active\|inactive) }`. Có `token` thì token được kiểm lại và mã hoá lại (rotation). `404 NOT_FOUND`, `400 TOKEN_INVALID`, `400 UNKNOWN_PROVIDER` (chỉ khi có gửi `token`) |
| `DELETE` | `/api/v1/deployments/targets/:id` | Xoá target (các deployment của nó bị xoá theo cascade) → `{ data: null }`. `404 NOT_FOUND` |
| `POST` | `/api/v1/deployments/targets/:id/deploy` | Kích hoạt build `{ branch?, reason? }` → `201` kèm dòng deployment mới (`triggerSource: "manual"`). Cần `deploy:trigger:<targetId>`, `deploy:trigger:<env>` của một môi trường chứa nó, hoặc `deploy:trigger:*`; khi một trong các môi trường đó có `requiresApproval` thì response là `202 { data: { status: "pending_approval", environment, approval } }` và không có gì được dispatch. `403 FORBIDDEN`, `404 NOT_FOUND`, `400 TARGET_INACTIVE`, `400 UNKNOWN_PROVIDER`, `429 RATE_LIMITED`, `502 TRIGGER_FAILED` (gọi Provider thất bại; vẫn ghi một dòng `error`) |
| `GET` | `/api/v1/deployments` | Liệt kê deployment, mới nhất trước (`createdAt` giảm dần, `id` giảm dần để phân định khi trùng). Lọc `?targetId=&status=&limit=`. `limit` phải là số nguyên không âm: mặc định 50 khi vắng hoặc rỗng, `0` trả danh sách rỗng, giá trị trên 200 bị giới hạn ở 200. Mọi giá trị khác (`abc`, `-5`, `1.5`) trả `400 VALIDATION`. Không có `meta` |
| `GET` | `/api/v1/deployments/:id` | Lấy một deployment. `404 NOT_FOUND` |
| `GET` | `/api/v1/deployments/:id/logs` | Lấy build log từ Provider, đã che secret → `{ data: { log } }`. `404 NOT_FOUND` khi deployment không tồn tại hoặc chưa có id phía Provider, `400 UNKNOWN_PROVIDER` khi target hoặc Provider của nó không khả dụng |
| `POST` | `/api/v1/deployments/:id/refresh` | Ép đồng bộ trạng thái từ Provider (không làm gì khi trạng thái đã là terminal). `404 NOT_FOUND` khi deployment không tồn tại. Khi chưa có id phía Provider, hoặc target hay Provider không khả dụng, dòng được trả về nguyên trạng (`200`, không bao giờ `UNKNOWN_PROVIDER`) |
| `GET` | `/api/v1/deployments/access` | `{ admin, capabilities, humanDecider, environments: [{ key, canTrigger, canApprove }] }` của người gọi |
| `GET` | `/api/v1/deployments/environments` | Bản đồ môi trường (settings key `deployment.environments`, mặc định `preview` / `staging` → `production` / `production` có `requiresApproval`). `500 ENVIRONMENTS_INVALID` khi bản đồ đã lưu không hợp lệ |
| `PUT` | `/api/v1/deployments/environments` | Site admin. Thay bản đồ `{ environments: [{ key, name, targetIds, requiresApproval, promotesTo }] }` (`DeploymentEnvironmentsUpdateSchema`). `400 VALIDATION` (trùng key, `promotesTo` không tồn tại), `400 UNKNOWN_TARGET` |
| `POST` | `/api/v1/deployments/environments/:key/deploy` | Deploy mọi target của môi trường `{ branch?, reason? }`. Cần `deploy:trigger:<key>` (hoặc trên mọi target, hoặc `*`). `201 { data: { status: "dispatched", environment, results: [{ targetId, ok, deployment, error? }] } }`, hoặc `202 { data: { status: "pending_approval", environment, approval } }` khi `requiresApproval`. `403 FORBIDDEN`, `404 ENVIRONMENT_NOT_FOUND`, `409 NO_TARGETS` |
| `POST` | `/api/v1/deployments/environments/:key/promote` | Promote deployment `ready` mới nhất của môi trường (hoặc `{ deploymentId }`) vào môi trường `promotesTo` của nó `{ deploymentId?, reason? }`; dùng đúng bản build khi Provider hỗ trợ promote, nếu không thì kích hoạt lại cùng commit. Cần quyền trigger trên môi trường đích. `201` / `202` như trên. `404 NOT_FOUND` (deployment không thuộc môi trường), `409 NO_PROMOTION_TARGET`, `409 SOURCE_NOT_READY` |
| `GET` | `/api/v1/deployments/approvals` | Các approval deploy, mới nhất trước, mặc định `?status=pending` (`status=all` cho mọi trạng thái), mỗi cái kèm `canDecide` cho người gọi |
| `POST` | `/api/v1/deployments/approvals/:id/decide` | `{ decision: "approved" \| "rejected", reason? }` (`DeployApprovalDecisionSchema`). Phê duyệt cần một người đã đăng nhập, không phải người yêu cầu, có `deploy:approve:<env>` hoặc `deploy:approve:*`; người yêu cầu được từ chối (rút lại) yêu cầu của mình. `403 HUMAN_APPROVER_REQUIRED` / `SELF_APPROVAL_FORBIDDEN` / `FORBIDDEN`, `404 NOT_FOUND`, `409 APPROVAL_ALREADY_DECIDED` / `APPROVAL_EXPIRED` / `REQUESTER_REVOKED` / `PLAN_STALE` |

Công khai (không có phiên; xác thực bằng chữ ký):

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/deployments/webhook/:provider/:siteId` | Inbound status webhook (`vercel` \| `netlify`) mang tenant trong path (hoạt động trên shared API host mà không cần `X-Lumi-Site`). `404 UNKNOWN_PROVIDER`, `400 TENANT_INVALID` / `TENANT_MISMATCH`, `401 INVALID_SIGNATURE`, `429 RATE_LIMITED` (theo IP, `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT`); còn lại `200 { data: null }`, kể cả khi body không khớp deployment nào |
| `POST` | `/api/v1/deployments/webhook/:provider` | Inbound status webhook (`vercel` \| `netlify`). Tenant lấy từ `withTenant` (`X-Lumi-Site` hoặc host mapping). `404 UNKNOWN_PROVIDER`, `401 INVALID_SIGNATURE`, `429 RATE_LIMITED` (theo IP, `LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT`); còn lại `200 { data: null }`, kể cả khi body không khớp deployment nào |

**Shape của target** (`data` của các route target): `{ id, provider, name, projectId, defaultBranch, productionUrl, status, createdAt, updatedAt }`.

**Shape của deployment** (`data` của các route deployment và của trigger): `{ id, siteId, targetId, provider, providerDeploymentId, status (queued|building|ready|error|canceled), branch, commitSha, commitMessage, url, triggeredBy, triggerSource (manual|auto|agent), errorMessage, logExcerpt, createdAt, updatedAt, completedAt }`.

**Giới hạn tần suất trigger:** mỗi target có ngân sách hai tầng, 5 trigger mỗi 60 s và 30 mỗi 3600 s, khoá theo site và target (`apps/cms/src/services/deployment/trigger-rate-limit.ts`). Giới hạn áp cho mọi `triggerSource` (`manual`, `auto`, `agent`). Một auto trigger được gộp (coalesced) dùng lại build gần đây và không tiêu ngân sách. Khi backend của limiter không truy cập được thì trigger được cho qua (fail-open). Trigger bị từ chối không tạo dòng nào và trả về:

```json
{
  "errors": [
    {
      "code": "RATE_LIMITED",
      "message": "Too many deploy triggers for this target. Please try again later.",
      "retryAfterSeconds": 42
    }
  ]
}
```

kèm header `Retry-After: 42` tương ứng.

**Chữ ký webhook:** secret là setting theo site `deployment.webhook.<provider>` (giá trị `{ "secret": "…" }`), không bao giờ lấy từ request header. Secret rỗng hoặc vắng thì mọi request bị từ chối (fail-closed). Vercel gửi `x-vercel-signature`, là HMAC-SHA1 dạng hex chữ thường của raw body. Netlify gửi `x-webhook-signature`, một JWS compact (HS256) có claim `sha256` phải bằng SHA-256 hex digest của raw body (JWS có payload chính là raw body cũng được chấp nhận). Cả hai phép so sánh đều thời gian hằng số.

**Kích hoạt một deploy:**
```bash
POST /api/v1/deployments/targets/dpt_abc123/deploy
Content-Type: application/json
Authorization: Bearer <token>
X-Lumi-Site: <siteId>

{ "branch": "main", "reason": "Homepage copy update" }
```

**Response (`201`, rút gọn):**
```json
{
  "data": {
    "id": "dep_def456",
    "targetId": "dpt_abc123",
    "provider": "vercel",
    "status": "queued",
    "branch": "main",
    "triggerSource": "manual"
  }
}
```

---

## 8. AI Copilot

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/ai/chat` | Gửi câu lệnh ngôn ngữ tự nhiên tới AI Copilot. `403 FORBIDDEN` trước khi đọc body với publishable API key, session audience `frontend`, principal không resolve được và role không có permission nào. `429` / `503` từ quota generation theo site (bên dưới), từ chối trước khi lưu lượt. `503 LLM_NOT_CONFIGURED` khi `LLM_PROVIDER` là tên lạ hoặc thiếu credential |
| `GET` | `/api/v1/ai/approvals` | Liệt kê các phê duyệt HITL đang chờ |
| `POST` | `/api/v1/ai/approvals/:id/decide` | Phê duyệt hoặc từ chối một hành động đang chờ. Duyệt một [kỹ năng chỉ người duyệt](../ai-skills.md) cần người dùng đã đăng nhập vào LumiBase, nếu không thì `403 HUMAN_APPROVAL_REQUIRED`. API key không quyết định được gì: `403 HUMAN_APPROVAL_REQUIRED` cho cả duyệt lẫn từ chối. `403 EXPIRED` khi đã quá hạn. Các lần từ chối khác của harness cũng giữ mã riêng |
| `GET` | `/api/v1/ai/conversations` | Liệt kê lịch sử hội thoại |
| `GET` | `/api/v1/ai/conversations/:id/messages` | Lấy danh sách tin nhắn trong một hội thoại |
| `DELETE` | `/api/v1/ai/conversations/:id` | Xóa một hội thoại |
| `POST` | `/api/v1/ai/decisions` | Hỏi decision model (TypeSafe Jev hoặc tương đương) các câu hỏi có kiểu |
| `GET` | `/api/v1/ai/review-profiles` | Liệt kê các review profile đang hoạt động (`?collection=`) |
| `GET` | `/api/v1/ai/review-profiles/:key` | Lấy một review profile (`?version=` cho phiên bản cũ) |
| `POST` | `/api/v1/ai/review-profiles` | Tạo phiên bản 1 của một review profile (admin) |
| `POST` | `/api/v1/ai/review-profiles/:key/versions` | Phát hành phiên bản tiếp theo của một review profile (admin) |
| `POST` | `/api/v1/ai/reviews` | Review một item hoặc bản nháp chưa lưu theo một profile (chỉ đề xuất) |
| `GET` | `/api/v1/ai/reviews?collection=&itemId=` | Liệt kê các lần review của một item |
| `GET` | `/api/v1/ai/reviews/:id` | Lấy một lần review kèm trạng thái stale |
| `POST` | `/api/v1/ai/reviews/:id/feedback` | Ghi nhận accept / edit / reject cho câu trả lời của một lần review |
| `GET` | `/api/v1/ai/reviews/rollout?collection=` | Chế độ pilot kiểm tra bản nháp của một collection: `off`, `baseline` hoặc `assisted` |
| `POST` | `/api/v1/ai/reviews/sessions` | Ghi một phiên kiểm tra của biên tập viên trên collection pilot (đo thời gian) |
| `GET` | `/api/v1/ai/reviews/metrics?from=&to=` | Số liệu pilot kiểm tra bản nháp (admin) |
| `GET` | `/api/v1/ai/automation/templates` | Template flow tự động hoá Jev (admin) |
| `POST` | `/api/v1/ai/automation/templates/:key/build` | Dựng flow thủ công dạng nháp từ template; không ghi gì (admin) |
| `GET` | `/api/v1/ai/automation/actions` | Lịch sử hành động tự động hoá kèm chuỗi kiểm toán (admin) |
| `GET` | `/api/v1/ai/automation/actions/:id` | Một hành động tự động hoá kèm chuỗi kiểm toán (admin) |
| `POST` | `/api/v1/ai/automation/actions/:id/feedback` | Accept / override / reject quyết định đằng sau một hành động (admin) |
| `POST` | `/api/v1/ai/automation/actions/:id/revert` | Khôi phục giá trị trước một hành động đã áp dụng (admin) |
| `GET` | `/api/v1/ai/automation/metrics?from=&to=` | Precision và coverage ở chế độ shadow trong vùng tự động (admin) |

**Quota generation.** Mọi lệnh gọi generation trả phí ngoài decision — lượt Copilot (`POST /api/v1/ai/chat`, đồng bộ và async), các skill generation từ Copilot, MCP `tools/call` và agent run, `POST /api/v1/intents/compile`, `POST /api/v1/agent/constitution/compile` và LLM judge (`POST /api/v1/agent/constitution/:id/dry-run` trả lời từ chối bằng cùng `429`/`503`; trong publish gate nó vẫn là lỗi evaluator chặn, fail closed) — đều bị tính vào quota theo site trước khi gọi provider: số lệnh gọi mỗi site mỗi giờ (`AI_SITE_REQUESTS_PER_HOUR`, mặc định 300), số lệnh gọi mỗi user hoặc API key trên mỗi site mỗi giờ (`AI_PRINCIPAL_REQUESTS_PER_HOUR`, mặc định 120), số lệnh gọi đang chạy (`AI_SITE_MAX_CONCURRENT`, mặc định 4) và số token ước lượng mỗi ngày UTC (`AI_SITE_TOKENS_PER_DAY`, mặc định 5.000.000, quyết toán theo usage provider trả về). Site có thể siết các giới hạn này qua setting `aiGeneration`, không thể nâng lên. Vượt giới hạn → `429 AI_GENERATION_QUOTA_EXCEEDED` / `AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED` / `AI_GENERATION_CONCURRENCY_LIMITED` / `AI_GENERATION_BUDGET_EXCEEDED` kèm `Retry-After` (và `retryAfterSeconds` trong lỗi); không dùng được bộ đếm → `503 AI_GENERATION_QUOTA_UNAVAILABLE` (fail closed). Trên MCP và trong agent run, lý do từ chối là `code` của kết quả tool. Bộ đếm tách riêng với quota decision, và decision không bị tính ở đây. Không cấu hình provider (`echo`): không tính gì.

**Request chat:**
```json
{ "message": "Create a collection called 'products' with title, price, and status fields" }
```

**Đính kèm ảnh và PDF** (#709). `attachments` gửi tối đa 4 file trong thư viện
media cùng lượt chat. Loại được nhận là ảnh PNG, JPEG, GIF và WebP (≤ 5 MB mỗi
file) và PDF (≤ 10 MB mỗi file), 20 MB mỗi lượt. File được đọc bằng chính quyền
`files::read` của người gọi. Tin nhắn được lưu giữ `{ fileId, name, mimeType, size }`
trong `metadata.attachments`, không bao giờ giữ nội dung file, và các lượt cũ
không được gửi lại kèm file. Lượt có file luôn chạy đồng bộ, kể cả khi có
`Prefer: respond-async`. Response trả lại `attachments`. Lỗi:
`403 FORBIDDEN` (không có quyền file), `404 NOT_FOUND`, `409 FILE_NOT_AVAILABLE`
(đang cách ly, chưa quét xong hoặc thiếu nội dung), `413 ATTACHMENT_TOO_LARGE`,
`415 UNSUPPORTED_MEDIA_TYPE`, `422 LLM_ATTACHMENTS_UNSUPPORTED` (Workers AI).
Xem [AI skills → Ảnh và PDF](../ai-skills.md#ảnh-và-pdf-làm-đầu-vào-709).
```json
{ "message": "Write alt text for this image", "attachments": [{ "fileId": "f_8Kq2" }] }
```

**Response skill an toàn:**
```json
{
  "data": {
    "status": "executed",
    "data": { "collectionName": "products", "fieldsCreated": 3 }
  }
}
```

**Response yêu cầu HITL (skill nguy hiểm):**
```json
{
  "data": {
    "status": "pending_approval",
    "approvalId": "apr_ghi789",
    "message": "Creating a collection requires admin approval."
  }
}
```

**Quyết định phê duyệt:**
```json
{ "decision": "approved" }
```

**Request decision** (`POST /api/v1/ai/decisions`) — **Experimental trong `1.0.0`** (cùng với `/api/v1/ai/review-profiles*`, `/api/v1/ai/reviews*` và `/api/v1/ai/automation*`; nằm ngoài cam kết semver freeze `1.0` theo [`contributing/versioning-policy.md`](../contributing/versioning-policy.md) cho tới khi hoàn tất nghiệm thu dữ liệu live `#548`). 1–32 câu hỏi, key theo `[A-Za-z0-9_-]{1,64}`; `noul` = có/không, `choice` = 2–255 lựa chọn, `score` = 2–10 mức rubric (thấp nhất trước). `state` là string, object hoặc array. Toàn bộ request (state, instructions, criteria và cấu trúc lồng) phải nằm trong budget đầu vào: ≤ `DECISION_MAX_INPUT_BYTES` byte UTF-8 (mặc định 131,072) **và** ≤ `DECISION_MAX_INPUT_TOKENS` token ước lượng (mặc định 24,000), được kiểm tra trước khi gọi provider. Chỉ đọc nên không cần phê duyệt HITL:
```json
{
  "state": { "title": "Summer sale", "body": "Buy now!!!" },
  "questions": {
    "spam": {
      "type": "noul",
      "instructions": "Is this post spam?",
      "criteria": { "true": "spam", "false": "legitimate" }
    },
    "topic": {
      "type": "choice",
      "instructions": "Pick the topic",
      "criteria": { "promo": "Promotion", "news": null }
    },
    "quality": {
      "type": "score",
      "instructions": "Rate editorial quality",
      "criteria": ["poor", "ok", "great"]
    }
  }
}
```

**Response decision** — `calibrated` là `false` khi `DECISION_PROVIDER=llm`, vì xác suất do chính LLM tự báo. `usage.inputTokens` / `usage.outputTokens` là `null` khi provider không báo số token (không biết, không bao giờ là `0` tự đặt):
```json
{
  "data": {
    "provider": "typesafe",
    "model": "jev-1.13",
    "calibrated": true,
    "answers": {
      "spam": { "type": "noul", "noul": 0.12 },
      "topic": { "type": "choice", "choice": "promo", "probabilities": { "promo": 0.9, "news": 0.1 }, "confidence": 0.9 },
      "quality": { "type": "score", "score": 1.4, "legend": { "0": "poor", "1": "ok", "2": "great" }, "probabilities": { "0": 0, "1": 0.6, "2": 0.4 }, "confidence": 0.6 }
    },
    "usage": { "inputTokens": 120, "outputTokens": 0 }
  }
}
```

Lỗi: `403 FORBIDDEN` (không có `ai:decide`, hoặc caller là publishable API key hay session `frontend`), `403 DECISION_DISABLED`, `422 DECISION_FIELD_NOT_ALLOWED`, `429 DECISION_QUOTA_EXCEEDED` / `DECISION_CONCURRENCY_LIMITED`, `503 DECISION_QUOTA_UNAVAILABLE` (xem phần Governance bên dưới), `400 VALIDATION`, `413 DECISION_INPUT_TOO_LARGE` (vượt budget byte hoặc token; message chỉ nêu kích thước), `503 DECISION_NOT_CONFIGURED` (chưa đặt `DECISION_PROVIDER`), `429 DECISION_RATE_LIMITED`, `503 DECISION_UNAVAILABLE` (upstream quá tải hoặc không kết nối được), `504 DECISION_TIMEOUT`, `499 DECISION_CANCELLED` (client đã đóng request), `422 DECISION_VALIDATION`, `502 DECISION_AUTH` / `DECISION_UPSTREAM` / `DECISION_PARSE_FAILED`.

Deadline và retry: mỗi decision có một deadline tổng (`DECISION_TIMEOUT_MS`, mặc định 20 giây) bao gồm mọi lần retry và thời gian chờ backoff, và mỗi lần gọi upstream có timeout riêng (`DECISION_ATTEMPT_TIMEOUT_MS`, mặc định 8 giây, không vượt phần còn lại của deadline). Chỉ `429`/`503`/`529`, lỗi mạng và timeout của một lần gọi mới được retry, tối đa `DECISION_MAX_RETRIES` lần (mặc định 2), với exponential backoff có full jitter và tôn trọng `Retry-After`. Lần chờ nào sẽ vượt deadline thì không bắt đầu. Lỗi auth, validation và parse không bao giờ được retry. Khi client ngắt kết nối, lần gọi upstream đang chạy bị huỷ và không retry nữa. Provider `llm` bị giới hạn bởi cùng deadline và budget nhưng chỉ gọi một lần; deadline và việc client ngắt kết nối sẽ huỷ request LLM đó.

Số token là ước lượng, không phải tokenizer của provider: khoảng 4 ký tự ASCII cho một token, và mỗi code point không phải ASCII (ví dụ chữ tiếng Việt có dấu) tính là một token. Cách đếm cố ý đếm dư; mặc định 24,000 chừa 25% dư địa dưới context 32,000 token của Jev.

CMS kiểm tra câu trả lời upstream trước khi trả về: giá trị bắt buộc phải hữu hạn và nằm trong miền hợp lệ, phân phối Choice/Score phải có đúng các phương án/mức đã khai báo và có tổng bằng 1 với sai số tuyệt đối tối đa `1e-6`, Score phải nằm trong `0..N-1`. Câu trả lời thiếu hoặc sai định dạng trả `502 DECISION_PARSE_FAILED`; giá trị không bị ép miền hoặc gán mặc định thành quyết định. Choice/Score bắt buộc có confidence, không suy ra từ xác suất của phương án thắng. Provider LLM áp dụng cùng validation.

**`DECISION_PROVIDER=llm`** là provider tương đương do bạn chọn qua cấu hình; nó **không** phải cơ chế tự động chuyển khi lỗi (failover), và không có gì tự chuyển sang nó khi Jev lỗi. Nó gọi `LLM_PROVIDER` ở chế độ decision có cấu trúc: system prompt riêng cho decision, không có skill của Copilot và không cho tool calling. Câu trả lời Score từ LLM là mức kỳ vọng có trọng số `Σ i·p(i)` tính từ xác suất các mức đã được kiểm tra, cùng thang `0..N-1` với Jev và không làm tròn; mức mà model tự nêu bị bỏ qua, nên cùng một phân phối cho cùng một score trên mọi adapter. Vì xác suất không được hiệu chuẩn, không dùng nguyên ngưỡng đã chỉnh cho Jev cho `llm`. Câu trả lời chỉ có tool call hoặc không phải JSON sẽ lỗi `502 DECISION_PARSE_FAILED`. Với `llm`, kích thước ước lượng của câu trả lời đầy đủ cũng được so với `DECISION_LLM_MAX_OUTPUT_TOKENS` trước khi gọi (`413 DECISION_INPUT_TOO_LARGE`), câu trả lời 2xx không phải JSON hoặc sai envelope là `502 DECISION_PARSE_FAILED` (giống Jev), provider không kết nối được là `503 DECISION_UNAVAILABLE`, status HTTP của upstream được map sang cùng mã như Jev, và body lỗi của upstream không bao giờ được ghi log hay trả về.

**Governance (#511).** Mọi cổng dưới đây chạy trước khi gọi provider, theo đúng thứ tự này; request bị chặn ở một cổng thì không bao giờ tới provider:

1. **Capability `ai:decide`.** Cấp bằng permission `create` của policy trên collection dành riêng `lumibase_ai_decisions`; site admin đã có sẵn. Permission này không cấp thêm quyền nào khác (không có `items:write`). Không có → `403 FORBIDDEN`. Caller ẩn danh, member không có capability và principal của site khác đều bị từ chối ở bước này. Publishable API key (`lbk_pub_…`) và session có audience `frontend` luôn bị từ chối ở bước này với `403 FORBIDDEN`, kể cả khi role hay policy cấp `create` trên `lumibase_ai_decisions` hoặc quyền admin (#562). Các credential này nằm trong trình duyệt và app, nên lời gọi decision trả phí phải đến từ người dùng Studio hoặc từ một server giữ secret API key. Việc từ chối xảy ra trước khi đọc body. Nó áp dụng cho mọi route `ai:decide` (decisions, review profiles, reviews, feedback, rollout, sessions) và cho node Flows `ai:decision`. Các lần từ chối ở bước này được ghi audit gộp, không phải một event mỗi request (xem đoạn audit bên dưới).
2. **Đã cấu hình provider** → nếu chưa thì `503 DECISION_NOT_CONFIGURED`.
3. **Site opt-in.** Site chỉ gửi nội dung tới provider sau khi site admin lưu setting `aiDecisions` với `enabled: true` (`POST /api/v1/settings`). Mặc định là tắt, và giá trị sai định dạng được coi là tắt. Đặt lại `false` (hoặc xoá key) là kill switch theo site: request kế tiếp nhận `403 DECISION_DISABLED`. Chỉ các endpoint decision, draft review và node Flows `ai:decision` đọc setting này, nên việc soạn thảo, publish và chat Copilot không bị ảnh hưởng. Bỏ đặt `DECISION_PROVIDER` là công tắc cho toàn nền tảng.
4. **Danh sách field được phép.** Khi đặt `allowedStateFields`, `state` phải là object và mọi key cấp đầu đều nằm trong danh sách; nếu không thì `422 DECISION_FIELD_NOT_ALLOWED`.
5. **Budget đầu vào** → `413 DECISION_INPUT_TOO_LARGE` (ở trên).
6. **Quota theo site**, hạch toán atomic bằng counter của runtime (Redis `INCRBY` trên Docker, Durable Object `PageviewCounter` theo site trên Cloudflare): số decision được nhận mỗi giờ, số decision đang chạy, và số token ước lượng mỗi ngày UTC. Lượng token giữ chỗ là trường hợp xấu nhất, tính cả mọi lần gọi mà provider có thể gửi: với Jev/OpenRouter là (input ước lượng + output ước lượng) × (`DECISION_MAX_RETRIES` + 1); với `llm`, vốn chỉ gửi một request và không bao giờ retry, là input ước lượng + trần output gửi lên upstream (đã gồm headroom thinking). Khi provider trả lời, site bị tính usage đã báo cộng với ước lượng cho mỗi lần gọi lỗi trước đó, phần còn lại được hoàn. Số token không biết được tính theo ước lượng, không bao giờ coi là miễn phí. Timeout hoặc lỗi sau khi đã gửi request thì tính theo từng lần gọi; request chưa tới provider được hoàn toàn bộ. Nếu sẽ vượt giới hạn → `429 DECISION_QUOTA_EXCEEDED` hoặc `429 DECISION_CONCURRENCY_LIMITED` kèm `Retry-After`. Request mà riêng lượng giữ chỗ xấu nhất đã vượt budget token cả ngày thì không bao giờ được nhận, nên `429 DECISION_QUOTA_EXCEEDED` của nó không kèm `Retry-After`. Nếu backend counter không hoạt động hoặc trả về giá trị không phải số, request bị chặn (fail closed) với `503 DECISION_QUOTA_UNAVAILABLE`. `Retry-After` có trong `Access-Control-Expose-Headers`, nên caller cross-origin (Studio trên Pages, shell desktop, SDK trên trình duyệt) đọc được nó.

Setting `aiDecisions` của site có thể siết các mức trần của nền tảng, nhưng không thể nâng lên:

```json
{ "key": "aiDecisions", "value": { "enabled": true, "allowedStateFields": ["title", "body"], "requestsPerHour": 100, "maxConcurrent": 2, "budgetPerDay": 200000 } }
```

Mỗi lần gọi được nhận, và mỗi lần gọi bị từ chối sau bước đầu tiên này, ghi một audit event `ai_decision` gồm request ID, principal (loại và ID), provider, model, dấu vân tay rubric (`sha256:` của questions, nên cùng rubric thì cùng version), loại câu hỏi, outcome, HTTP status, latency, usage đã báo, số lần gọi, và số token đã giữ chỗ và đã tính. Event không bao giờ ghi `state`, instructions, criteria, câu trả lời, email của người gọi hay IP của client. Audit tuân theo thời hạn lưu của audit log (`LUMIBASE_AUDIT_RETENTION_DAYS`, mặc định 90 ngày). `POST /ai/decisions` không lưu nội dung decision. Các lần review bản nháp (bên dưới) lưu câu trả lời, không bao giờ lưu nội dung được review. Việc provider giữ lại gì do điều khoản của chính provider quy định.

**Lần từ chối được ghi audit gộp (#564).** Một `403 FORBIDDEN` ở bước 1 không ghi một event cho mỗi request, nên một loạt request bị từ chối không thể làm ngập audit log. Lần từ chối được đếm theo site, lý do từ chối và chủ thể: principal (loại và ID), hoặc hash có khoá của IP client khi không có principal. Lần từ chối đầu tiên trong mỗi cửa sổ `DECISION_REFUSAL_AUDIT_WINDOW_SECONDS` (mặc định 300 giây) ghi một event với `refusal.count: 1`. Các lần từ chối sau trong cùng cửa sổ chỉ ghi lại khi bộ đếm đạt 10, 100, 1000, v.v. Event đầu tiên của cửa sổ kế tiếp mang `refusal.previousWindowCount`, số đếm chính xác của cửa sổ trước. Nếu không có lần từ chối nào tiếp theo, số đếm của event cuối là cận dưới, còn metric `lumibase_ai_decision_refusals_total{reason,principal,audit}` có số chính xác của mọi lần từ chối. Nếu kho bộ đếm không dùng được, mọi lần từ chối đều ghi event (không bao giờ bỏ bằng chứng). `0` tắt việc gộp. Mỗi event từ chối có `metadata.refusal` (`reason`, `count`, `dedup`: `first` / `checkpoint` / `unbounded`, `windowStart`, `windowSeconds`) và `clientIpHash`: HMAC-SHA256 của site và IP với khoá `JWT_SECRET`, 16 ký tự hex, hoặc `null` khi không biết IP. Cột `ip` để trống. Đổi `JWT_SECRET` thì hash đổi theo. `refusal.reason` là một trong `publishable_api_key`, `frontend_session`, `unclassified_caller`, `capability_missing`, `principal_unresolved`, `principal_site_mismatch`, `principal_not_found`, `principal_inactive`, `principal_not_member`, `api_key_revoked`, `api_key_expired`, `dev_principal_forbidden`, `principal_denied`, `other`. Key của site khác được báo là `principal_not_found`.

**Giới hạn chống lạm dụng cho `/api/v1/ai/*` (#564).** Mọi request dưới `/api/v1/ai` được tính vào giới hạn theo IP client và theo site, `LUMIBASE_AI_IP_RATE_LIMIT` (mặc định 300 mỗi phút, cửa sổ 60 giây, `0` = tắt). Nó chạy sau bước kiểm tra site và trước xác thực, nên request bị chặn không tốn kiểm tra token hay API key, không giữ chỗ quota, không gọi provider và không ghi audit event. Vượt giới hạn → `429 RATE_LIMITED` kèm `Retry-After` (có trong `Access-Control-Expose-Headers`); bộ đếm là `lumibase_ai_ip_rate_limited_total`. Nếu kho của limiter không dùng được, request được cho qua, hoặc nhận `503 RATE_LIMIT_UNAVAILABLE` khi `LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true` (cùng quy tắc với các limiter khác). Giới hạn được bỏ qua khi không xác định được IP client. Trên Docker, IP client là TCP socket peer; sau reverse proxy, khai báo proxy trong `LUMIBASE_TRUSTED_PROXIES` để client được đọc từ `X-Forwarded-For` của nó (từ phải sang trái, bỏ qua các proxy có trong danh sách). Từ mọi peer khác, `X-Forwarded-For` bị bỏ qua, và trên Docker `CF-Connecting-IP` bị bỏ qua với mọi peer.

Làm lớp phòng thủ bên ngoài, thêm một rule rate limiting của Cloudflare WAF trước Worker hoặc origin Docker: biểu thức `(http.request.uri.path wildcard "/api/v1/ai/*")` (tuỳ chọn thêm `and http.request.method eq "POST"`), đếm theo IP, ví dụ 120 request mỗi 1 phút, hành động **Block** trong 1 phút (chặn, không phải challenge, vì caller là API). Các giới hạn của CMS vẫn có hiệu lực phía sau.

**Review bản nháp (#512).** Review profile là một rubric có phiên bản: các field cấp cao nhất mà review đọc và các câu hỏi Decision mà nó hỏi (cùng dạng như trên). Một lần review (run) áp một phiên bản profile lên một item, hoặc lên một bản nháp chưa lưu, qua đường đi có governance ở trên (nên capability `ai:decide`, opt-in của site, allowlist field, các budget và audit event `ai_decision` đều áp dụng), rồi lưu câu trả lời cùng provenance. Review chỉ đề xuất: không endpoint nào ở đây thay đổi item.

- **Profile.** Đọc cần `ai:decide`; tạo và tạo phiên bản cần site admin. Các dòng là bất biến: `POST /review-profiles/:key/versions` thêm phiên bản + 1 và archive phiên bản đang hoạt động trước đó trong cùng một transaction, nên một run luôn trỏ tới đúng bộ câu hỏi đã được trả lời. Profile có thể gắn với một `collection` (collection khác nhận `422 REVIEW_COLLECTION_MISMATCH`) và có thể đặt `minConfidence`.
- **Preset.** `taxonomy` là một câu `choice` trên `presetOptions.categories` cộng thêm `other` và `unknown`. `brand-voice` chấm độ khớp giọng điệu và độ rõ ràng theo rubric 5 mức nguyên tử (so với `presetOptions.voice`) và thêm cờ `needs_review`. `brief-alignment` đối chiếu nội dung với `sourceField` (brief hoặc nguồn do biên tập viên cung cấp). Không có `sourceField` thì nó chỉ kiểm tra tính nhất quán nội tại và profile lưu ghi chú `no source — not a fact-check`. Không preset nào tuyên bố kiểm chứng sự thật.
- **Đọc nội dung.** Với `itemId`, server đọc các field của profile bằng chính quyền row và field của người gọi. Field mà người gọi không đọc được sẽ không được gửi đi và được liệt kê trong `omittedFields`. Với `snapshot` (bản nháp chưa lưu), mỗi key phải là một field của profile và là field người gọi được đọc và ghi (`create`, hoặc `update` khi có cả `itemId`). Nếu không, request lỗi `422 REVIEW_FIELD_NOT_ALLOWED` trước mọi lần gọi provider. Nội dung chỉ đi trong `state` và câu hỏi lấy từ profile đã lưu, nên văn bản bên trong nội dung không thể thay đổi điều được hỏi.
- **Provenance và stale.** Một run ghi provider, model thực tế, `calibrated`, key và phiên bản profile, revision live mới nhất, principal, latency, usage và `contentHash` (`sha256:` của JSON chuẩn hoá của các field được review). `GET /reviews/:id` tính lại hash và revision. Khi một trong hai thay đổi, run trả về `stale: true` kèm `staleReason` là `content_changed`, `revision_changed` hoặc `item_unavailable`. Người gọi không còn đọc được một field mà run đã review sẽ nhận `404`. Run từ snapshot chỉ hiển thị cho người tạo và admin.
- **Abstain.** `status` là `abstained` khi mọi câu trả lời `choice` là `other`/`unknown`, hoặc khi có confidence thấp hơn `minConfidence` của profile.
- **Idempotency.** Key được giới hạn theo người gọi: cùng `idempotencyKey` (body) hoặc header `Idempotency-Key` từ cùng principal trả về cùng run (`200`) mà không gọi provider lần hai, còn principal khác dùng cùng key sẽ có run riêng. Run kết thúc bằng `error` được thử lại tại chỗ, nên không bao giờ thành dòng thứ hai. Lần thử lại đọc lại item và gắn lại run (content hash, revision, phiên bản profile, các trường bị bỏ qua) với đúng nội dung đã được review. Run vẫn `running` sau năm phút kể từ khi bắt đầu (tiến trình đã chết) cũng được lấy lại như vậy; trước thời điểm đó, replay trả về run ở trạng thái `running`. Nếu lần gọi ban đầu vẫn hoàn tất sau đó, câu trả lời của nó bị bỏ: run chỉ được hoàn tất bởi lần thử đang giữ claim hiện tại, nên response của lần gọi trễ là run như đang lưu.
- **Feedback.** `POST /reviews/:id/feedback` nhận `entries` dạng `{ questionKey, verdict: accept | edit | reject, editedValue? }`. Mỗi run, câu hỏi và principal chỉ có một dòng; gửi lại không thêm dòng nào và trả về các dòng đã lưu. Verdict đầu tiên là cuối cùng: gửi lại verdict (hoặc `editedValue`) khác cho cùng câu hỏi không ghi đè, và response chứa verdict đã lưu, nên hãy so sánh với giá trị bạn đã gửi. `accept` hoặc `edit` trên run đã stale trả `409 REVIEW_STALE` trừ khi body có `acknowledgeStale: true`, nên review không bao giờ được âm thầm áp vào một revision khác. Với run từ snapshot, gửi `contentHash` của bản nháp hiện tại để có cùng kiểm tra. `reject` luôn được chấp nhận.
- **Thời hạn lưu.** Job chạy mỗi giờ xoá các run cũ hơn `DECISION_REVIEW_RETENTION_DAYS` (mặc định 180), feedback bị xoá theo. Profile được giữ lại.
- **Rollout pilot (#516).** Setting `aiDecisions` có object `review`: `{ enabled, pilotCollections, mode: 'baseline' | 'assisted' }`. Thiếu hoặc sai định dạng thì coi là tắt. `POST /reviews` và feedback mới cần collection nằm trong pilot ở chế độ `assisted` (chế độ này cũng cần `aiDecisions.enabled`); nếu không thì trả `403 DECISION_DISABLED` trước khi đọc nội dung. `GET /reviews/rollout?collection=` báo chế độ hiện tại (`ai:decide`). Tắt pilot không xoá gì: run, feedback và session vẫn đọc được.
- **Flows (#517).** Node flow `ai:decision` chạy một review với `profileVersion` cố định trên một item và trả `branch`: `true`/`false`/`unknown` cho câu hỏi `noul` (`noulThreshold`), key của lựa chọn hoặc `unknown` cho câu hỏi `choice` (`minConfidence`, abstention), hoặc `error`. Node cần setting `aiDecisions` có cả `enabled: true` lẫn `flows: true`; `flows` mặc định tắt. Khi node chạy, server resolve lại principal đã khởi chạy run, kiểm `ai:decide` trên grant hiện hành và đọc lại cả hai công tắc, nên grant bị thu hồi hay kill switch bật sau đó cũng dừng các run đang trong hàng đợi. Chỉ run thủ công (`POST /flows/:id/run`) mang principal; run từ event, schedule và webhook bị từ chối (`FORBIDDEN`). Lỗi (forbidden, disabled, quota, timeout, cancel, lỗi provider) đi vào nhánh `error` của node nếu nhánh đó được nối, nếu không thì node thất bại (`onError`); không bao giờ thành `true`. Idempotency key của review là `flow:<flowRunId>:<nodeId>`, nên chạy lại cùng một run sẽ replay quyết định đã lưu mà không gọi provider lần hai. Xem [Flows](../features/flows-automation.md).
- **Session.** `POST /reviews/sessions` (`ai:decide`, chỉ người dùng đã đăng nhập: API key và dev principal nhận `403 FORBIDDEN`) ghi `{ collection, itemId?, mode, runId?, viewedQuestions?, durationMs, locale? }`: một phiên biên tập từ lúc mở trình soạn thảo tới lần lưu đầu tiên. Chế độ phải khớp chế độ hiện tại của collection (`409 REVIEW_SESSION_MODE_MISMATCH`), collection phải nằm trong pilot (`403 DECISION_DISABLED`), và `runId` phải là run của chính người gọi trên cùng collection và item, với `viewedQuestions` là các câu nó đã trả lời (`422 REVIEW_SESSION_RUN_INVALID`). Không lưu nội dung. Job xoá run theo thời hạn lưu set `run_id` về null và giữ session.
- **Số liệu.** `GET /reviews/metrics?from=&to=` (site admin, khoảng tối đa 366 ngày, mặc định 30 ngày gần nhất) trả thời gian mỗi item (baseline so với assisted, p50/p95), tỷ lệ accept/edit/reject/không phản hồi chỉ trên các gợi ý **đã được xem** kèm khoảng Wilson 95%, coverage, abstention, tỷ lệ lỗi, latency p50/p95, token mỗi run, tách theo locale, provider và phiên bản profile, số mẫu (kèm số biên tập viên và item khác nhau mỗi chế độ), và các tiêu chí đăng ký trước của protocol `jev-pilot-v1` kèm cờ `insufficientSample`. Chỉ phiên và phán quyết của principal `user` được tính. Số run chỉ là mẫu số vận hành, không bao giờ là giá trị người dùng. Xem [Pilot kiểm tra bản nháp](../features/jev-draft-review-pilot.md).
- **Tự động hoá (#518).** Node flow `ai:apply-tags` và `editorial:route` đọc một `ai:decision` phía trước và ghi một dòng cho mỗi flow run, node và item vào `lumibase_ai_automation_actions`. Mặc định là **shadow**: đề xuất được ghi lại và không ghi gì vào item. Một đề xuất chỉ live khi `aiDecisions.automation` có `mode: 'live'`, một `gate` (`approvedBy`, `approvedAt`, `evidenceRef`) và một ngưỡng cho locale của item và hành động, với `provider`, `model`, `profileKey`, `profileVersion` và `questionKey` khớp quyết định (đọc từ review run đã lưu, run này phải nói về đúng item của node), và độ tin cậy đạt `minConfidence` của ngưỡng đó; mọi trường hợp khác (kể cả khối cấu hình sai định dạng) là shadow. Đề xuất live đi qua harness có quản trị (`updateItem`, agent `jev-automation`, `autonomyCap: 1`), nên nó thành một approval hoặc bị từ chối ở L0; tự động hoá không bao giờ ghi trực tiếp. Lời gọi `updateItem` mang `expect: { <field>: <giá trị mà đề xuất được tính từ đó> }`, harness kiểm lại khi lần ghi đã duyệt chạy; field mà một người đã đổi ở giữa làm approval thất bại với `ITEM_PRECONDITION_FAILED` và không có gì được ghi (dòng `denied`, lý do `stale_at_approval`). `expect` là tham số tuỳ chọn của `updateItem` cho mọi caller. Chỉ field đích được đề xuất, không bao giờ `status`, xoá hay schema; chuyển trạng thái `submit_review` chỉ được đề xuất. Quyết định stale, quyết định biên tập viên đã override, field bị ghim hoặc không đọc được đều bị bỏ qua và được ghi lại. `/api/v1/ai/automation/*` là control plane (site admin). `POST /automation/actions/:id/revert` khôi phục `previous` của một hành động đã áp dụng qua ItemService của người gọi, và từ chối bằng `409 AUTOMATION_REVERT_CONFLICT` khi field đã đổi sau đó. `GET /automation/metrics` báo precision và coverage trong vùng tự động kèm `insufficientSample` và `shadowRequired`; nó không bật gì cả. Xem [Tự động hoá Jev](../features/jev-automation.md).

```json
POST /api/v1/ai/reviews
{ "profile": "spam-check", "collection": "posts", "itemId": "itm_1", "idempotencyKey": "review-itm_1-0001" }
```

Lỗi: `403 FORBIDDEN`, `404 REVIEW_PROFILE_NOT_FOUND` / `REVIEW_ITEM_NOT_FOUND` / `REVIEW_RUN_NOT_FOUND`, `409 REVIEW_PROFILE_EXISTS` / `REVIEW_PROFILE_CONFLICT` / `REVIEW_STALE` / `REVIEW_NOT_COMPLETE`, `422 REVIEW_FIELD_NOT_ALLOWED` / `REVIEW_COLLECTION_MISMATCH` / `REVIEW_SESSION_RUN_INVALID`, `409 REVIEW_SESSION_MODE_MISMATCH`, `400 VALIDATION`, cùng mọi lỗi decision ở trên.

### Agent API (Content OS)

Tất cả các tuyến được gắn dưới chuỗi đã xác thực; các role của token là tập hợp capability.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET/POST` | `/api/v1/agent/goals` | Liệt kê / tạo goal (`execution: 'async'` xếp hàng chạy). `dispatchKey` làm cho lần gửi không bị trùng: gửi lại trả `200` với `replayed: true`, request khác dưới cùng key trả `409 DISPATCH_KEY_CONFLICT`. `GET` nhận `?dispatchKey&status&limit&cursor`; `GET :id` trả một goal |
| `POST` | `/api/v1/agent/goals/:id/decompose` | Planner: tạo sub-goal theo vai trò kế thừa ngân sách còn lại |
| `POST` | `/api/v1/agent/goals/:id/settle` | Giải quyết goal cha từ trạng thái kết thúc của các goal con |
| `GET` | `/api/v1/agent/run-contract` | Phiên bản hợp đồng, giới hạn, điều kiện tiên quyết (`checks[]`) và bên gọi là ai (`principal`). Chỉ đọc. Xem [hợp đồng agent run](../features/agent-run-contract.md) |
| `GET` | `/api/v1/agent/runs[/:id]` | Danh sách run, mới nhất trước: `?goalId&status&stopReason&limit` (mặc định 50, tối đa 200) `&cursor`, `meta: { nextCursor, limit }`; một run có thêm `terminal`, `stopReason` và `counts`. `400 INVALID_CURSOR`; `404` với run không tồn tại, thuộc tenant khác hoặc của agent khác |
| `GET` | `/api/v1/agent/runs/:id/result` | Tài liệu kết quả có phiên bản (`?schemaVersion=1`): run, goal, tool call, approval, question, artifact, usage; secret được che, giá trị quá 64 KB bị cắt. `400 UNSUPPORTED_SCHEMA_VERSION` |
| `POST` | `/api/v1/agent/runs/:id/cancel` | Huỷ một run chưa kết thúc, body `{ reason? }`. `409 NOT_CANCELLABLE` |
| `POST` | `/api/v1/agent/runs/:id/retry` | Chạy lại một run `failed`/`cancelled` dưới dạng run mới ở `queued` (`retryOfRunId` → run gốc), đưa vào hàng đợi `agent-runs` với quyền của người yêu cầu thử lại, được resolve lại. Chỉ lần thử mới nhất của goal, chỉ khi goal không còn run nào đang chạy — mỗi request sinh nhiều nhất một lần thực thi mới. `201` `{ goalId, runId, agentName, status, retryOfRunId }`; `404` run không tồn tại hoặc thuộc tenant khác; `409` không thử lại được, đang chạy, tác động đã được ghi (`RUN_EFFECT_RECORDED`), đã bị thay thế, goal đã đóng hoặc đang bận, intent không active, hoặc không khôi phục được tác vụ; `423` đang đóng băng; `400` không có queue adapter; `503` enqueue thất bại. Xem [agent harness](../features/agent-harness-layer.md) |
| `GET/POST/PATCH/DELETE` | `/api/v1/agent/roles[/:name]` | CRUD thư viện vai trò Agent (admin) — khởi tạo sẵn với Planner, Writer, … |
| `GET` | `/api/v1/agent/autonomy` | Sổ bộ tin cậy: quyền hạn + sự cố đang mở |
| `GET/POST` | `/api/v1/agent/autonomy/promotions[...]` | Đề xuất thăng cấp; `POST :id/decide` là con đường duy nhất lên cấp cao hơn (admin, đăng nhập vào LumiBase; nếu không thì `403 HUMAN_APPROVAL_REQUIRED`) |
| `GET` | `/api/v1/agent/receipts` | Agent receipts (#713): tổng hợp chỉ-đọc về run (theo status/agent, tỉ lệ lỗi), tool call theo skill × kết cục kèm latency p50, approval (status, người duyệt, latency p50/p90/trung bình), veto, câu hỏi `askUser`, lần con người bác bỏ, chi phí token/USD, drift, incident, autonomy grant và thăng cấp, chuỗi theo ngày và các ngưỡng cảnh báo bị vượt. `?since&until` (ISO, mặc định 30 ngày gần nhất, tối đa 180 ngày; `400 VALIDATION` / `WINDOW_TOO_WIDE`). Admin (control plane). Xem [agent receipts](../features/agent-receipts.md) |
| `GET` | `/api/v1/agent/receipts/export` | CSV (`text/csv`) của `?kind=runs` (mặc định) \| `tool_calls` \| `approvals` trong cùng cửa sổ, tối đa 10.000 dòng (`X-Export-Rows`, `X-Export-Truncated`). Không bao giờ xuất input/output của tool; ô văn bản bắt đầu bằng `= + - @` được thêm tiền tố `'` |
| `GET/PUT` | `/api/v1/agent/receipts/alerts` | Ngưỡng cảnh báo (`maxRunFailureRate`, `maxVetoRate`, `maxOverrideRate`, `maxApprovalLatencyP90Minutes`, `maxCostUsd`, `maxTokens`, `maxOpenDrift`, `maxIncidents`); khoá vắng thì không kiểm. Lưu ở setting `agent.receipts.alerts`; khoá lạ hoặc tỉ lệ ngoài 0–1 → `400 VALIDATION` |
| `GET` | `/api/v1/languages` | Danh mục ngôn ngữ của site (#1164): `{ version, defaultLanguage, languages[{ code, name, direction, enabled, fallback }], supported }`. Mọi thành viên của site. `GET /api/v1/languages/catalog` liệt kê ngôn ngữ gợi ý; `GET /api/v1/languages/:code/usage` trả `{ items, strings }` đang có ở ngôn ngữ đó và `GET /api/v1/languages/completeness` trả `[{ code, filled, total, percent }]` trên mọi giá trị dịch được (cả hai cần site admin) |
| `POST` | `/api/v1/languages` | Thêm ngôn ngữ `{ code, name?, direction?, enabled?, fallback? }`; `code` là tag BCP-47, được lưu ở dạng chuẩn. `201`; `400 VALIDATION` / `LANGUAGE_FALLBACK_*`; `409 LANGUAGE_DUPLICATE`. Site admin |
| `PATCH` | `/api/v1/languages/:code` | Sửa `name`, `direction`, `enabled`, `fallback` (khóa không gửi thì giữ nguyên). `404 LANGUAGE_NOT_FOUND`; `409 LANGUAGE_DEFAULT_DISABLED`; `400 LANGUAGE_FALLBACK_SELF` / `_UNKNOWN` / `_DISABLED` / `_CYCLE`. Site admin |
| `PUT` | `/api/v1/languages/order` \| `/default` | `{ codes }` sắp xếp lại (phải liệt kê đủ mọi ngôn ngữ, mỗi mã một lần, nếu không `400 LANGUAGE_ORDER_MISMATCH`); `{ code }` chọn một ngôn ngữ đã đăng ký làm mặc định của site (`sites.default_language`). Site admin |
| `DELETE` | `/api/v1/languages/:code` | Xóa khỏi danh mục. Nội dung không bao giờ bị xóa: `409 LANGUAGE_IN_USE` kèm `usage` khi còn item hoặc translation string có giá trị ở ngôn ngữ đó, cho tới khi gọi lại với `?confirm=true`; `409 LANGUAGE_IS_DEFAULT` với ngôn ngữ mặc định. Site admin. Xem [translations](../features/translations-i18n.md) |
| `POST` | `/api/v1/locale-generation/jobs` | Trình tạo bản dịch một lần cho locale mới (#714). Body `{ locale, sourceLocale? = 'en', collections, includeUi? = true, provider? }`; thêm locale vào setting `locales` và xếp hàng một job dịch các giá trị `translatable-text` và UI string `ui` còn thiếu (translation memory → glossary → MT) vào hàng đợi review. `202` kèm job; `400` `VALIDATION` / `NO_TRANSLATABLE_FIELDS` / `PROVIDER_UNAVAILABLE`; `409 JOB_ACTIVE`. Control plane (site administrator). Xem [locale generator](../features/locale-generator.md) |
| `GET` | `/api/v1/locale-generation/jobs[/:id]` | Danh sách job với `status`, `cursor`, `counters`; một job có thêm `review` (suggestion theo trạng thái) |
| `POST` | `/api/v1/locale-generation/jobs/:id/cancel` \| `/resume` | Huỷ job queued/running giữa hai chunk; đưa job failed/cancelled trở lại hàng đợi tại cursor (`409` nếu không) |
| `GET` | `/api/v1/locale-generation/suggestions` | Hàng đợi review, `?locale&status&jobId&collection&limit&offset`, `{ data, meta: { total, limit, offset } }` |
| `POST` | `/api/v1/locale-generation/suggestions/:id/decide` | `{ decision: 'approve', text? }` \| `{ decision: 'reject' }`. Duyệt ghi qua item service của reviewer (RBAC, validation, revision); `{ status: 'stale' }` khi nguồn đã đổi hoặc locale đã được ghi; `409 ALREADY_DECIDED`; `422` khi lần ghi bị từ chối (suggestion vẫn pending) |
| `POST` | `/api/v1/locale-generation/suggestions/decide-bulk` | `{ decision, locale, ids?, jobId?, collection?, limit? ≤ 200 }` → `{ approved, rejected, stale, failed, processed, failures }` |
| `GET/POST` | `/api/v1/agent/staged[...]` | Cửa sổ veto: các bản staging đang chờ bổ sung `approvalId/collection/itemId/patch/agentRole` từ bản sửa đổi staging (trường null khi staging không còn); `POST :id/veto` loại bỏ một staging |
| `GET` | `/api/v1/agent/approvals` | Hộp thư approval, mới nhất trước, tối đa 100 dòng. `?status=pending` (mặc định) \| `deciding` \| `approved` \| `rejected` \| `expired` \| `cancelled` \| `failed` \| `all`; giá trị khác → `400 VALIDATION`. Không bao giờ liệt kê câu hỏi `askUser` (xem `/questions`) |
| `GET/PUT` | `/api/v1/agent/approvals/policy` | Policy của approval: `{ ttlHours, source, bounds, counts: { pending, pendingWithoutExpiry, expiringWithin24h, expiredLast30d }, nextExpiryAt, humanOnlySkills, findings }`. Body `PUT` `{ ttlHours }` (1–2160 hoặc `null`) đặt thời gian chờ cho approval được giữ lại từ lúc đó; chỉ admin đã đăng nhập vào LumiBase (`403 HUMAN_APPROVAL_REQUIRED` cho key, token hoặc agent), `400 APPROVAL_TTL_INVALID` khi ngoài khoảng. Xem [hết hạn](../features/agent-harness-layer.md#55-approval-chỉ-người-duyệt-và-hết-hạn) |
| `POST` | `/api/v1/agent/approvals/:id/decide` | Quyết định của con người cho một hành động đang bị giữ. Body `{ decision: 'approved' \| 'rejected', reason? }`; cần `approvals:decide` (nếu không thì 403), `404` cho id không tồn tại hoặc thuộc tenant khác, `409` khi approval đã rời `pending`, `409 EXPIRED` khi đã quá `expiresAt`. Bên gọi không có user id (mọi API key) nhận `403 HUMAN_APPROVAL_REQUIRED` cho cả hai quyết định. Với `approved`, harness là nơi duy nhất đổi trạng thái, nên việc thực thi và việc ghi status xảy ra đúng một lần. Lúc thực thi, quyền của **người yêu cầu** được resolve lại và hành động chạy với `requester ∩ decider`: approval mà người yêu cầu đã bị thu hồi, hạ quyền hay rời site sẽ bị từ chối, và approval không có thông tin người yêu cầu (bị giữ từ trước khi có cột provenance) bị từ chối với `APPROVAL_PROVENANCE_MISSING`. Approval lưu với `approvalPolicy: human_required` (mọi [external-action tool](../features/external-action-tools.md) và mọi [kỹ năng chỉ người duyệt](../ai-skills.md)) chỉ được giải phóng bởi một người dùng đã đăng nhập: API key, connector token hoặc agent nhận `403 HUMAN_APPROVAL_REQUIRED`, và approval vẫn ở `pending`. Kỹ năng chỉ người duyệt còn từ chối phiên từ JWT của external issuer tin cậy |
| `POST` | `/api/v1/agent/approvals/:id/reopen` | Đưa một approval đang ở `failed` về `pending` để quyết định lại. Body `{ reason }` là **bắt buộc** và được ghi audit; cần `approvals:decide`. Một skill đã chạm tới service rồi mới lỗi thì bị giữ lại chứ không tự mời lại, vì thử lại có thể lặp một phép ghi không idempotent — đây là đường về có chủ ý. Approval nhận hạn mới; approval `expired` thì không reopen được. Một approval `veto` mà patch đã staged của nó đã live (một lần commit chết sau khi áp patch) thì trả `409 VETO_ALREADY_APPLIED`, vì reopen sẽ áp patch đó lần thứ hai |
| `POST` | `/api/v1/agent/approvals/:id/agent-decide` | Quyết định của Agent với tư cách người đánh giá (cần `review:<domain>`; cấm tự đánh giá). `403 HUMAN_ONLY` cho approval chỉ người mới được quyết định, `409 EXPIRED` khi đã quá hạn |
| `GET` | `/api/v1/agent/questions` | Các câu hỏi làm rõ `askUser`, mới nhất trước. `?status=pending` (mặc định) \| `answered` \| `expired` \| `cancelled` \| `all`. Mỗi phần tử: `{ id, runId, goalId, toolCallId, agentName, question, options, allowFreeText, context, status, expiresAt, createdAt, answer, answeredAt, answeredBy }`. Câu hỏi không xuất hiện trong `/approvals`, và `/approvals/:id/decide` cùng `/reopen` trả `409 NOT_AN_APPROVAL` cho id của câu hỏi. Xem [agent harness](../features/agent-harness-layer.md#54-hỏi-người-dùng-askuser-710) |
| `GET` | `/api/v1/agent/questions/:id` | Một câu hỏi, cho quản trị viên hoặc người dùng đã đăng nhập mà run của họ đã hỏi; `404` cho id không tồn tại hoặc thuộc tenant khác, và cho câu hỏi của người khác |
| `POST` | `/api/v1/agent/questions/:id/answer` | Trả lời một câu hỏi và tiếp tục run `waiting_user` của nó. Body `{ answer }` (1–2000 ký tự, đã trim; phải là một trong `options` khi `allowFreeText` là false). Chỉ user đã đăng nhập mới trả lời được: mọi API key, scope site hay organization và dù mang capability gì, đều nhận `403`. Được phép với người giữ `approvals:decide` (hoặc control-plane admin) và với **user** đã yêu cầu run, không cần là quản trị viên. Việc claim và việc tiếp tục run là một transaction. `200` kèm câu hỏi đã trả lời (run `succeeded`); `400` `VALIDATION` / `ANSWER_INVALID` / `ANSWER_NOT_AN_OPTION`; `403`; `404`; `409` `ALREADY_ANSWERED`, `EXPIRED`, `QUESTION_CLOSED`, `RUN_NOT_WAITING`, `REQUESTER_REVOKED` (người yêu cầu đã mất quyền; run bị fail); `423` `FROZEN` (run bị huỷ) |
| `GET/POST` | `/api/v1/agent/constitution[...]` | Các phiên bản, bản nháp, `/compile` (NL→đánh giá), `:id/dry-run`, `:id/activate` |
| `*` | `/api/v1/agent/skills[...]` | Site Skills — playbook được chèn vào các agent run khớp: CRUD theo id hoặc slug, `:id/activate\|archive\|draft`, `:id/versions`, `:id/versions/:version/restore`, `/import`, `/export`, `/match`. Mọi thao tác ghi cần control-plane admin (nếu không thì `403 FORBIDDEN`; không có tác giả được uỷ quyền và `riskClass` chỉ là nhãn). `PATCH` nhận `expectedVersion` và các thao tác status nhận `version` (`409 VERSION_MISMATCH`); `DELETE` từ chối skill đã từng active (`409 SKILL_HAS_BEEN_ACTIVE`); `/import` từ chối thay đổi nội dung của skill active trừ khi `updateActive: true` (`ACTIVE_SKILL_CHANGE`). Xem [features/site-skills.md](../features/site-skills.md) |
| `GET/PUT/DELETE` | `/api/v1/agent/tool-secrets[/:name]` | Bí mật của external-action tool, theo site. `GET` liệt kê tên, phiên bản khoá và mốc thời gian; `PUT /:name` với `{ value }` (8 đến 8192 ký tự) lưu hoặc thay thế; `DELETE /:name` xoá. Không route nào trả giá trị. Tất cả cần một quản trị viên site đã đăng nhập: API key hoặc connector token nhận `403 FORBIDDEN` kể cả khi có quyền quản trị. `400` khi tên hoặc giá trị không hợp lệ, `404` khi xoá tên không tồn tại, `503 KEYS_UNAVAILABLE` khi chưa cấu hình `KeyProvider`. Xem [features/external-action-tools.md](../features/external-action-tools.md) |
| `GET/POST` | `/api/v1/agent/kill-switch[/lift]` | Dừng ở 4 phạm vi (`run/intent/role/site`); việc đóng đóng băng cần `agents:freeze`. Đóng băng một role hoặc cả site, tạm dừng một intent và huỷ một run cũng huỷ các run đang chờ câu hỏi `askUser` trong phạm vi đó (`stopReason: frozen`) và đóng câu hỏi của chúng |
| `*` | `/api/v1/agent/intents[...]` | CRUD ý định nội dung, `:id/pause|resume|scan|drifts`, `/compile` |
| `POST` | `/api/v1/intents/:id/scan` | Một chu kỳ reconcile: `{ scan, reconcile, dispatch }`. `dispatch` đẩy mỗi reconciler goal tiến một bước (draft → promote → verify) và báo `dispatched/completed/skipped/blocked` cùng `queueUnavailable` trên runtime không có queue adapter. Xem [vòng sửa của reconciler](../features/reconciler-repair-loop.md). Khi intent có rule `semantic`, `scan.semantic` báo pass ngữ nghĩa có budget riêng (`status` `ran`/`off`/`unavailable`, các số đếm, `completed`, `cursor`), và `scan.semanticOrphansResolved` đếm các hàng của rule ngữ nghĩa bị gỡ mà scan đã resolve. Cập nhật intent làm một rule ngữ nghĩa đã lưu đổi profile, câu hỏi, context hoặc fields mà không tăng `version` trả về `422 SEMANTIC_RULE_VERSION_REQUIRED`; xem [drift ngữ nghĩa](../features/jev-semantic-drift.md) |
| `POST` | `/api/v1/mcp` | MCP server (Streamable HTTP, JSON-RPC 2.0) — được bảo vệ bởi cờ `contentOs.mcp`. Ngoài `tools/*`, `prompts/list` và `prompts/get` phơi bày các skill active của site cho control-plane admin (rỗng với mọi caller khác). Một `tools/call` tới `askUser` trả về một tool result bình thường với `status: "waiting_user"`, `questionId` và `runId` |
| `POST` | `/api/v1/mcp/sites/:siteId` | Cùng MCP server, site lấy từ path (cho OAuth connector được host không gửi được `X-Lumi-Site`) |
| `GET` | `/.well-known/oauth-protected-resource/api/v1/mcp[/sites/:siteId]` | RFC 9728 Protected Resource Metadata (public; `404` trừ khi MCP bật và có trusted issuer liệt kê resource URI trong `audience`) — xem [OAuth connector](../agent-setup/oauth-connector.md) |
| `GET/DELETE` | `/api/v1/items/:collection/:id/pins[/:field]` | Ghim Law Zero: liệt kê / giải phóng |
| `GET` | `/api/v1/deliver/llms.txt/:site_id` | Chỉ mục llms.txt công khai mỗi site |

---

## 9. Realtime (WebSocket)

**Điểm cuối:** `wss://api.<your-site>.lumibase.dev/api/v1/realtime`

**Auth (đổi vé):** trình duyệt không thể gửi `Authorization` trong bắt tay WS, vì vậy đổi phiên lấy một vé ngắn hạn (1 phút) trước: `POST /api/v1/realtime/ticket` (studio) hoặc `POST /api/v1/realtime/audience-ticket` (người dùng cuối), sau đó kết nối:
```
wss://...realtime?ticket=<ticket>
```
Vé studio nhúng các collection mà người gọi có thể `read`; hub từ chối bất kỳ `subscribe` nào khác với `{ "type": "error", "code": "SUBSCRIBE_FORBIDDEN" }`.

**Đăng ký nhận tin collection** (tùy chọn bộ lọc kiểu Directus `filter`, được đánh giá ở phía server trên phong bì sự kiện `collection`/`action`/`itemId`):
```json
{ "type": "subscribe", "collection": "articles", "filter": { "action": { "_eq": "delete" } } }
```

**Sự kiện từ Server** — chỉ phát tín hiệu: không có dữ liệu hàng trên đường truyền (client fetch lại qua `/items`, nơi thực thi RBAC + ẩn trường):
```json
{ "type": "event", "collection": "articles", "action": "update", "itemId": "art_001", "payload": null }
```

**Khung thông báo từ Server** (tính năng push-noti) — phát tới mọi phiên làm việc của site (không giới hạn collection):
```json
{ "type": "notification", "notification": { "id": "…", "kind": "approval", "severity": "info", "title": "…", "body": "…", "deepLink": "/mission-control/inbox?entry=approval:…", "entityId": "…", "ts": "2026-06-23T01:00:00Z" } }
```

Xem [features/websockets-realtime.md](../features/websockets-realtime.md) để biết tham chiếu giao thức đầy đủ.

---

## 9b. Push notifications

Web Push (VAPID) + realtime trong ứng dụng cho các sự kiện agent. Giới hạn theo tenant; VAPID key là tài nguyên triển khai dùng chung. Cần quyền vào Studio. Xem [features/push-notifications.md](../features/push-notifications.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/push/vapid-public-key` | Public key của Application-server (`404 PUSH_NOT_CONFIGURED` khi chưa đặt). Cùng một key cho mọi tenant. |
| `GET` | `/api/v1/push/status` | `{ vapidConfigured, realtimeAvailable, subscriptions }` cho site đang hoạt động. |
| `POST` | `/api/v1/push/test` | Gửi một thông báo `test` tới site đang hoạt động (cả hai phương thức truyền tải). Chỉ site admin. |
| `POST` | `/api/v1/push/subscriptions` | Upsert một đăng ký trình duyệt: `{ endpoint, keys: { p256dh, auth } }`. `endpoint` là một URL `https` công khai (nếu không thì `400 PUSH_ENDPOINT_NOT_ALLOWED`); 10 cho mỗi người và 500 cho mỗi site (`409 PUSH_SUBSCRIPTION_LIMIT`). |
| `DELETE` | `/api/v1/push/subscriptions` | Xóa đăng ký theo `{ endpoint }`. |

---

## 9c. Cùng chỉnh sửa field

Field rich-text được nhiều người sửa cùng lúc (#854). Nằm sau release flag
`co-editing` (stage `dark`): tắt trừ khi instance đã phát hành nó (manifest,
hoặc `LUMIBASE_RELEASE_FLAGS=co-editing=on`) và site đã bật nó bằng
`PUT /api/v1/release-flags/site` (mọi route trả `404` khi tắt). Chỉ dành cho người dùng Studio: API key, phiên frontend và người gọi ẩn
danh nhận `403`. Hướng dẫn đầy đủ: [Cùng chỉnh sửa field](../features/co-editing.md).

`doc` là `collection/item/version|~/field/locale|~` (`formatCoEditDocKey`).

| Method | Path | Mô tả |
|--------|------|-------|
| `GET` | `/api/v1/coedit/state?doc=&sv=` | Trạng thái tài liệu (update Yjs dạng base64), hoặc chỉ phần mà state vector `sv` còn thiếu; kèm `generation`, `stateVector`, `canEdit`, `pending` (`{ updates, bytes, overdue }`), `checkpointError` và một doc `grant` 60 giây, dùng một lần, cho phòng realtime. Cần quyền đọc field, không bị che. Người chỉ đọc nhận generation `0` cho tới khi có người được sửa field tham gia. `409 NOT_COEDITABLE` khi giá trị đã lưu vượt giới hạn cấu trúc (sửa bằng cách lưu bình thường). |
| `POST` | `/api/v1/coedit/updates` | `{ doc, generation, updateId, update }` → `{ status, duplicate, generation, checkpointed, itemBehind, checkpointError? }`. Được lưu trước khi xác nhận và chuyển tiếp; `updateId` lặp lại chỉ được lưu một lần (`duplicate: true`). Cần quyền cập nhật field. Header `X-Lumi-Realtime-Session` tránh gửi ngược lại. `409 GENERATION_CHANGED` (kèm `generation`), `413 TOO_LARGE` (riêng nội dung đã vượt giới hạn kích thước và update làm nó lớn hơn; nếu không, tài liệu đầy sẽ được nén), `409 NOT_COEDITABLE` (giá trị đã lưu vượt giới hạn cấu trúc), `400 INVALID_UPDATE`, `422 VALIDATION` (tài liệu không chuyển được thành rich text; các luật của chính field do checkpoint kiểm tra), `429 RATE_LIMITED` (300 update mỗi người trên mỗi tài liệu mỗi phút, hoặc một lần nén khôi phục chưa tới 60 giây sau lần trước; kèm `Retry-After`). Khi update làm checkpoint tới hạn, `generation` là generation sau checkpoint đó. |
| `POST` | `/api/v1/coedit/checkpoint` | `{ doc }`. Gộp các update đang chờ vào item (hoặc content version) cùng một revision liệt kê `contributors`. `409 CHECKPOINT_CONFLICT`, `409 CHECKPOINT_REFUSED`, `422 VALIDATION` |
| `POST` | `/api/v1/coedit/reset` | `{ doc }`. Bỏ các update đang chờ và bắt đầu một generation mới từ giá trị đã lưu. Cần quyền cập nhật, và một tài liệu không còn lưu được mà toàn bộ update đang chờ là của bạn (hoặc admin). Được ghi vào activity log (`coedit.reset`). `409 RESET_NOT_ALLOWED` |

Frame realtime trên socket studio: client `doc.join` (`{ doc, grant }`),
`doc.leave`, `doc.awareness`; server `doc.joined`, `doc.left`, `doc.update`,
`doc.reset`, `doc.awareness`, `doc.error`.

---

## 10. Settings

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/settings` | Lấy tất cả cài đặt của site |
| `PATCH` | `/api/v1/settings` | Cập nhật nhiều cài đặt |
| `GET` | `/api/v1/settings/:key` | Lấy một cài đặt theo key |
| `PUT` | `/api/v1/settings/:key` | Đặt một cài đặt |
| `POST` | `/api/v1/settings/export` | Xuất cài đặt dạng gói JSON |
| `POST` | `/api/v1/settings/apply` | Áp dụng gói cài đặt |

Ghi một key settings của [feature catalog](../features/feature-lifecycle.md)
(`contentOs`, `aiDecisions`, `release.flags`) bằng `POST /api/v1/settings` hoặc
`DELETE /api/v1/settings/:key` thì được thêm vào lịch sử tính năng. Route trả
`403 HUMAN_REQUIRED` khi API key hoặc token của connector định bật một flag
`humanOnly` bằng đường đó.

### Cấu hình Site

Định danh, thương hiệu và giao diện mặc định của site đang hoạt động nằm ở hàng `sites` (không phải bảng key/value `settings`). Được giới hạn theo tenant đang hoạt động qua header `X-Lumi-Site`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/site` | Lấy cấu hình của site đang hoạt động |
| `PATCH` | `/api/v1/site` | Cập nhật định danh / thương hiệu / giao diện của site (một phần) |

`PATCH /api/v1/site` chấp nhận bất kỳ tập hợp con nào của: `name`, `displayTitle`, `siteUrl`, `descriptor`, `domain`, `defaultLanguage`, `defaultAppearance` (`auto`\|`light`\|`dark`), `defaultSaveAction` (`stay`\|`return`\|`create_new` — hành động lưu mặc định toàn site mà tùy chọn cá nhân người dùng có thể ghi đè), `branding` (`{ logoUrl, faviconUrl, brandColor }`), `themeOverrides` (bản đồ `{ light, dark }` của các token CSS trong danh sách cho phép → giá trị `H S% L%`), và `customCss`. Một chuỗi rỗng sẽ xóa trường có thể null. Một `domain` bị trùng trả về `409 { errors: [{ code: 'DOMAIN_TAKEN' }] }`.

Mô hình giao diện (Theme model): site giữ các mặc định toàn cục; giao diện/thương hiệu/ngôn ngữ đè của từng người dùng (được giải quyết ở phía client) được ưu tiên.

---

## 10b. Regulated / sensitive content (admin)

Tập hợp capability dạng opt-in (spec: `regulated-content-readiness`). Tất cả tuyến admin yêu cầu role `admin`; giải mã ở cấp trường yêu cầu thêm quyền `read_decrypted`. Các lần đọc trường nhạy cảm `pii`/`phi` được ghi vào `field_access_log`; thất bại giải mã sẽ fail closed (`500 DECRYPTION_FAILED`) và được audit — không bao giờ trả về placeholder.

### Mã hóa — keys & envelope mode

Key **material** chỉ nằm trong `KeyProvider` runtime (Workers Secrets / env: `ENCRYPTION_KEY_<id>` + `ENCRYPTION_ACTIVE_KEY_ID`); các bề mặt này ghi lại metadata + audit và thực hiện migration.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET`  | `/api/v1/admin/encryption/keys` | Liệt kê metadata key đã cấu hình (id/status/algo). |
| `POST` | `/api/v1/admin/encryption/keys/rotate` | Chuyển một key đã khởi tạo lên active; cho key trước đó nghỉ. Body `{ keyId }`. Audit `encryption_key_rotated`. `422 KEY_NOT_PROVISIONED` nếu thiếu bytes. |
| `POST` | `/api/v1/admin/encryption/keys/rewrap` | Mã hóa lại ciphertext của key đã nghỉ (và mã hóa lại DEK theo từng bản ghi) lên key active. Idempotent, có thể tiếp tục, giới hạn mỗi lần gọi. |
| `GET`  | `/api/v1/admin/encryption/envelope` | Cài đặt chế độ envelope hiện tại + tiến độ migration. |
| `POST` | `/api/v1/admin/encryption/envelope` | Bật/tắt chế độ envelope (DEK theo từng bản ghi). Body `{ enabled, password }` — **xác thực nâng cao (step-up auth)** xác nhận lại mật khẩu admin (`401 INVALID_CREDENTIALS` khi không khớp). Ghi `encryption.envelope`, audit `envelope_mode_changed`, xếp hàng migration chạy ngầm và xử lý một đợt inline giới hạn. |
| `POST` | `/api/v1/admin/encryption/envelope/migrate` | Xử lý thêm các đợt migration (có thể tiếp tục). Polling cho đến khi `{ done: true }`. |

### Đánh giá biên tập → xuất bản

Gắn tại `/api/v1/editorial`. Bật/tắt theo từng collection qua collection `meta.editorialWorkflow`; `meta.requireSeparateReviewer` bắt buộc người đánh giá khác với tác giả. Các chuyển trạng thái audit `editorial_transition`.

Mọi route cần `update` trên item, và chuyển trạng thái làm đổi `status` cần quyền
ghi `status`; duyệt một item có `publishAt` cần quyền xuất bản item đó. Duyệt và từ
chối cần một người đã đăng nhập: API key hoặc phiên mạo danh nhận
`403 HUMAN_REVIEWER_REQUIRED`. Phiên của người dùng cuối và người dùng không có
quyền truy cập Studio nhận `403 APP_ACCESS_DENIED`. Item bị thay đổi trong lúc
chuyển trạng thái trả `409 ITEM_CHANGED`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET`  | `/api/v1/editorial/reviews` | Liệt kê yêu cầu đánh giá của các item mà người gọi được đọc (lọc theo trạng thái/người được giao). |
| `POST` | `/api/v1/editorial/:collection/:id/submit-review` | Chuyển `draft → in_review`; giao cho người đánh giá. |
| `POST` | `/api/v1/editorial/:collection/:id/approve` | `in_review → approved` (→ xuất bản theo workflow). |
| `POST` | `/api/v1/editorial/:collection/:id/reject` | `in_review → rejected`. Body `{ reason }`. |

### Xóa GDPR (kiểm soát kép)

Gắn tại `/api/v1/admin/erasure`. Hủy mã hóa (bỏ DEK từng bản ghi) hoặc xóa cứng `items` + `revisions` trong khi **bảo toàn** log audit chống sửa đổi `data_erased` (không cascade). Kiểm soát kép qua cài đặt `erasureDualControl`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/admin/erasure` | Tạo yêu cầu xóa. Body `{ collection, filter }` + lý do. Lưu hash của chủ thể, không bao giờ lưu văn bản rõ. |
| `POST` | `/api/v1/admin/erasure/:id/confirm` | Admin thứ hai xác nhận (kiểm soát kép). |
| `POST` | `/api/v1/admin/erasure/:id/execute` | Thực thi việc xóa đã xác nhận; audit `data_erased` kèm `recordCount`. Đồng thời xóa các item khỏi search engine và trả về kết quả trong `search`; khi một lần xóa chưa được xác nhận, yêu cầu có trạng thái `failed`, và gọi lại `execute` chỉ thử lại phần đó. |

### Field access log & Subject Access Request

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET`  | `/api/v1/admin/field-access-log` | Truy vấn audit đọc đã giải mã của các trường `pii`/`phi` (không bao giờ lưu giá trị). |
| `POST` | `/api/v1/admin/sar/export` | Yêu cầu truy cập của chủ thể: xuất các bản ghi đã giải mã + nguồn gốc của một chủ thể. Bắt buộc tạo một mục `field_access_log` (Req 13.2). Scope `forms:submissions` được phân trang: gửi lại `nextCursor` trong `cursor`. |

---

## 11. Extensions

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/extensions` | Liệt kê các extension đã cài đặt |
| `POST` | `/api/v1/extensions/upload` | Upload gói extension (multipart) |
| `POST` | `/api/v1/extensions/:id/enable` | Bật extension |
| `POST` | `/api/v1/extensions/:id/disable` | Tắt extension |
| `POST` | `/api/v1/extensions/:id/capabilities` | Cấp các capability |
| `GET` | `/api/v1/extensions/ui/manifest` | UI manifest cho Studio import động |

**Ký tên & các extension chính thức.** Mọi đường dẫn cài đặt/tải (marketplace install, CRUD chung `POST /extensions`, điểm cuối gắn động, và điều phối hook) đều định tuyến qua một trình xác minh dùng chung. Chữ ký Ed25519 đính kèm được kiểm tra đối chiếu với key nhà xuất bản từ `MARKETPLACE_PUBLIC_KEYS` (env) gộp với bảng `lumibase_publisher_keys` (**DB ghi đè env** cho `official`/`revoked`). `isOfficial` được suy ra ở phía server (tên trong namespace `lumibase-` **và** chữ ký bởi key chính thức) — không bao giờ lấy từ khai báo manifest. Các extension chính thức hoạt động theo chế độ **fail-closed**: gói không thể xác minh sẽ không bao giờ tải. Việc thực thi phía thứ ba tuân theo `LUMIBASE_EXT_SIGNATURE_POLICY` (mặc định `require`, hoặc `warn`). Namespace `lumibase-` được bảo lưu: cộng đồng `/marketplace/submit` sẽ từ chối nó, và các extension chính thức có `autoInstall`/`enabledByDefault` sẽ được cài đặt trong quá trình setup / khi tạo site bởi reconciler. Ký gói với `@lumibase/extension-cli` (`lumibase-ext keygen|sign|verify`).

Một lần `POST /extensions` trực tiếp (hoặc `PATCH /extensions/:id` với bundle mới) mang metadata chữ ký trong body: `bundleSha256` (64 ký tự hex), `signature` (base64), `publisherKeyId` và `signatureAlg` (`ed25519`, hoặc `ed25519+ml-dsa-65` với publisher key lai — ADR-017). Metadata này được xác minh lúc cài và lưu trên dòng dữ liệu, và mọi lần tải sau đều xác minh theo nó. Thay đổi bất kỳ trường nào trong số này sẽ được xác minh lại như một bundle mới. Nếu thiếu, site theo chính sách `require` trả `400 SIGNATURE_REQUIRED` và nêu tên các trường còn thiếu (B228).

---

## 11a. Pageviews (visitor counting)

Beacon công khai + đọc đã xác thực cho module pageview tích hợp sẵn. Cấu hình theo từng site nằm trong key cài đặt `pageviews` (`scope: 'module'`): `strategy` (mặc định `db-rollup` | `hot-counter` | `cdc` | `hll`), `userTable`, `respectConsent`, `botFilter`, `hashSalt`, `flushIntervalS`. Các lượt xem đã xác thực được gán cho người dùng chỉ khi có chấp thuận `analytics`; lượt xem ẩn danh dùng hash salted (không bao giờ dùng IP thô). Các bộ đếm xả vào `lumibase_pageview_daily` mỗi 5 phút.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/pageviews/:site_id/hit` | Beacon công khai; được lọc bot/DNT/GPC, giới hạn tốc độ; trả về `204` |
| `GET` | `/api/v1/pageviews/stats?from=&to=&path=` | Số lượt xem/lượt xem duy nhất hằng ngày trong một khoảng. Chỉ site admin; `400 INVALID_QUERY` khi khoảng dài hơn 366 ngày hoặc `to` trước `from` |

---

## 11b. Email (templates, layouts, send)

Phạm vi site-admin (`requireSiteAdmin`). Được hỗ trợ bởi EmailService dùng chung (SMTP / MailChannels) + kho lưu trữ template/layout theo từng site. Hướng dẫn đầy đủ: `docs/en/features/email-service.md`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/email/capabilities` | Tính khả dụng của phương thức truyền tải + `from` mặc định |
| `GET` | `/api/v1/email/layouts` | Liệt kê các layout |
| `POST` | `/api/v1/email/layouts` | Tạo layout (vỏ HTML với `{{content}}`) |
| `PATCH` | `/api/v1/email/layouts/:id` | Cập nhật layout |
| `DELETE` | `/api/v1/email/layouts/:id` | Xóa layout |
| `GET` | `/api/v1/email/templates` | Liệt kê các template |
| `POST` | `/api/v1/email/templates` | Tạo template |
| `PATCH` | `/api/v1/email/templates/:id` | Cập nhật template |
| `DELETE` | `/api/v1/email/templates/:id` | Xóa template |
| `POST` | `/api/v1/email/templates/:key/preview` | Xem trước mà không gửi |
| `POST` | `/api/v1/email/send` | Render (nếu có `templateKey`) + gửi — điểm truy cập extension |
| `POST` | `/api/v1/email/test` | Gửi một email thử nghiệm đơn lẻ |

Body `POST /api/v1/email/send`: `{ to[], cc?, replyTo?, variables?, ` và chính xác một trong `templateKey` hoặc `inline: { subject, html?, text? }` `}`. Trả về `502 DELIVERY_FAILED`, `404 NOT_FOUND` (template), hoặc `503 EMAIL_NOT_CONFIGURED` (chế độ suy giảm).

### Biểu mẫu (epic #870)

Hướng dẫn: [features/forms.md](../features/forms.md). `:formId` là id hoặc khoá. Hai route công khai không bao giờ đọc token; các route nhân viên kiểm tra quyền `lumibase_forms` và `lumibase_form_submissions`. Khi release flag `forms` tắt, tất cả trả `404 NOT_FOUND`, trừ route kiểm tra trạng thái sau khi biểu mẫu đã được phát hành.

| Method | Path | Auth | Mô tả |
|--------|------|------|-------|
| `GET` | `/api/v1/forms/:formId/public` | public | Biểu mẫu như khách truy cập được thấy: field, nội dung và phiên bản đồng ý, lời cảm ơn, bước xác minh. Không có người nhận, thời hạn lưu giữ hay thiết lập spam. Cache được khi `?site=` ghi tên site. `404` với bản nháp, `410 FORM_CLOSED`, `429 RATE_LIMITED` |
| `POST` | `/api/v1/forms/:formId/submissions` | public | Gửi câu trả lời: `{ data, consent?, challengeToken?, idempotencyKey?, elapsedMs?, website? }`. `201 { id }`; `422 VALIDATION` với `field` = `data.<name>`; `422 CONSENT_OUTDATED`, `CHALLENGE_FAILED`; `403 ORIGIN_NOT_ALLOWED`; `413 PAYLOAD_TOO_LARGE`; `429 RATE_LIMITED` (theo IP, theo biểu mẫu, hoặc theo site và ngày); `503 RATE_LIMIT_UNAVAILABLE`, `CHALLENGE_UNAVAILABLE` |
| `GET` | `/api/v1/forms/status` | site admin | Biểu mẫu có chạy được ở đây không: `released`, `enabled`, `status` xấu nhất, `checks` kèm `code` từng mục, và `counts`. Vẫn trả lời khi site đang tắt biểu mẫu |
| `GET` | `/api/v1/forms` | nhân viên | Danh sách biểu mẫu, kèm số câu trả lời theo trạng thái trong `meta.counts` |
| `POST` | `/api/v1/forms` | nhân viên | Tạo biểu mẫu. `409 KEY_TAKEN`; `422 ENCRYPTION_UNAVAILABLE` khi mở ngay với câu hỏi cá nhân mà chưa cấu hình khoá |
| `GET` | `/api/v1/forms/:id` | nhân viên | Một biểu mẫu |
| `PATCH` | `/api/v1/forms/:id` | nhân viên | Sửa biểu mẫu. Nội dung đồng ý đã sửa trở thành phiên bản mới |
| `DELETE` | `/api/v1/forms/:id` | nhân viên | Xoá biểu mẫu cùng các câu trả lời (có audit) |
| `GET` | `/api/v1/forms/:id/submissions` | nhân viên | Câu trả lời, mới nhất trước: `?status=&from=&to=&cursor=&limit=`. Dữ liệu cá nhân là `[masked]`; `?reveal=true` cần `read_decrypted` và có audit |
| `GET` | `/api/v1/forms/:id/submissions/export` | nhân viên | `?format=csv` hoặc `json`, cùng bộ lọc và cách che (có audit). Tệp lớn dừng sớm; lấy tiếp bằng `?cursor=` với giá trị ở header `X-LumiBase-Next-Cursor` |
| `PATCH` | `/api/v1/forms/:id/submissions/:submissionId` | nhân viên | `{ status }`: `received`, `processed` hoặc `spam` (có audit) |
| `DELETE` | `/api/v1/forms/:id/submissions/:submissionId` | nhân viên | Xoá một câu trả lời (có audit) |
| `POST` | `/api/v1/forms/block/install` | site admin | Thêm collection block `form_embed` (idempotent). `409 COLLECTION_EXISTS` khi site có sẵn collection của riêng mình với tên đó |

### Memberships & newsletters (epic #672)

Hướng dẫn: [features/memberships.md](../features/memberships.md). Route admin chỉ dành cho site-admin (`requireSiteAdmin`) và nằm trên Studio plane; route Portal là công khai hoặc cần session member `frontend`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET/PATCH` | `/api/v1/members/settings` | Công tắc Portal, `allowSelfSignup`, `redirectUris` (landing của magic link, khớp chính xác), `defaultNewsletterIds`, `signupCopy` theo locale, `senderName` |
| `GET/POST` | `/api/v1/members` | Liệt kê (`?limit&offset&search&segmentId&filter&sort`, `{ data, meta: { total, limit, offset } }`) / tạo `{ email, name?, status, tierId?, tierExpiresAt?, labels?, note?, newsletterIds? }`. `409 MEMBER_EXISTS`, `400 TIER_REQUIRED` / `TIER_STATUS_MISMATCH` |
| `GET/PATCH/DELETE` | `/api/v1/members/:id` | Một member; đổi status/tier sẽ đồng bộ lại policy của tier trên tài khoản member và tăng permission version |
| `PUT` | `/api/v1/members/:id/newsletters/:newsletterId` | Bật tắt `{ subscribed }` |
| `GET/POST` | `/api/v1/members/tiers` | Tier (`memberCount`) / tạo `{ key, name, kind, prices?, currency?, benefits?, externalIds? }`; mỗi tier có một policy `member-tier:<key>` |
| `PATCH/DELETE` | `/api/v1/members/tiers/:id` | Cập nhật (key và kind không đổi được); chỉ xoá khi không còn member (`409 TIER_IN_USE`) |
| `GET/PUT` | `/api/v1/members/tiers/:id/access` | Các grant đọc của policy tier / cấp `{ collection, publishedOnly?, fields? }` (chỉ read) |
| `DELETE` | `/api/v1/members/tiers/:id/access/:collection` | Thu hồi |
| `GET/POST` | `/api/v1/members/segments` | Segment đã lưu với `count` trực tiếp / tạo `{ name, description?, filter }` |
| `POST` | `/api/v1/members/segments/preview` | `{ filter, limit? }` → `{ count, sample }` mà không lưu |
| `GET/PATCH/DELETE` | `/api/v1/members/segments/:id` | Một segment |
| `GET/POST` | `/api/v1/members/newsletters` | Newsletter (`subscriberCount`) / tạo `{ key, name, senderEmail?, audience, subscribeOnSignup, trackOpens, trackClicks, layoutKey? }` |
| `PATCH/DELETE` | `/api/v1/members/newsletters/:id` | Cập nhật; xoá sẽ archive một newsletter đã có lần gửi |
| `GET` | `/api/v1/members/newsletters/:id/audience` | `?segmentId` → `{ count }` |
| `GET/POST` | `/api/v1/members/newsletters/:id/sends` | Các issue / gửi một item `{ collection, itemId, segmentId?, publish?, compose? }` → `202`. `409 ALREADY_SENT` / `SENDER_DOMAIN_UNVERIFIED` / `NEWSLETTER_ARCHIVED`, `503 EMAIL_NOT_CONFIGURED` |
| `GET` | `/api/v1/members/sends/:id` | Trạng thái và bộ đếm (`recipients, sent, failed, skipped, opened, clicked`) |
| `POST` | `/api/v1/members/sends/:id/cancel` | Huỷ một issue đang chờ hoặc đang gửi |
| `GET` | `/api/v1/members/sequences/templates` | `welcome`, `onboarding`, `win-back` |
| `POST` | `/api/v1/members/sequences/from-template` | `{ template, key?, segmentId?, fromEmail?, fromName? }` → một sequence draft |
| `GET/POST` | `/api/v1/members/sequences` | Sequence kèm số ghi danh / tạo `{ key, name, trigger, triggerOptions, steps[], status }` |
| `GET/PATCH/DELETE` | `/api/v1/members/sequences/:id` | Một sequence |
| `GET` | `/api/v1/members/sequences/:id/enrollments` | Ghi danh (`stepIndex`, `status`, `nextRunAt`, `stoppedReason`) |
| `POST` | `/api/v1/members/sequences/:id/enroll` | `{ memberId }`; `409 SEQUENCE_NOT_ACTIVE` |
| `POST` | `/api/v1/members/signup-card/install` | Cài block template `signup_card` (idempotent) |
| `GET/POST` | `/api/v1/email/sending-domains` | Domain kèm record DNS + trạng thái / thêm `{ domain }` (DKIM 2048-bit) |
| `GET/DELETE` | `/api/v1/email/sending-domains/:id` | Một domain |
| `POST` | `/api/v1/email/sending-domains/:id/check` | Tra SPF / DKIM / DMARC (alignment) ngay |
| `POST` | `/api/v1/email/sending-domains/:id/rotate` | Bắt đầu xoay DKIM; `409 ROTATION_IN_PROGRESS` |

Member Portal (`404 PORTAL_DISABLED` cho tới khi bật):

| Phương thức | Đường dẫn | Auth | Mô tả |
|--------|------|------|-------------|
| `GET` | `/api/v1/portal/config?locale=` | public | Newsletter, tier đang hoạt động, copy signup đã giải |
| `GET` | `/api/v1/portal/signup-card?locale=` | public | Copy signup card đã giải |
| `POST` | `/api/v1/portal/magic-link` | public | `{ email, name?, newsletters?, redirectUri?, intent, locale? }` → `202` (chống dò tài khoản); `400 REDIRECT_NOT_ALLOWED`, `429 RATE_LIMITED` |
| `POST` | `/api/v1/portal/magic-link/verify` | public | `{ token }` → session `frontend` (cùng hình dạng với `/auth/login`); `400 MAGIC_LINK_INVALID`, `409 PASSWORD_LOGIN_REQUIRED` với tài khoản staff |
| `GET/PATCH/DELETE` | `/api/v1/portal/me` | member | Hồ sơ; `{ name?, newsletters?: { [id]: boolean }, unsubscribeAll? }`; rời đi |
| `POST` | `/api/v1/portal/me/tier` | member | `{ tier, interval?, returnUrl? }` → `{ status: 'switched' }` (free tier) hoặc `{ status: 'checkout', checkoutUrl }`; `402 PAYMENT_PROVIDER_NOT_CONFIGURED` |
| `GET` | `/api/v1/portal/comments?collection=&item=` | người đọc (phiên member hoặc role `public`) | Bình luận đã duyệt + bình luận đang bị giữ của chính người đọc. `404 COMMENTS_DISABLED` trừ khi collection mở bình luận; `404` khi người gọi không đọc được item (#725) |
| `POST` | `/api/v1/portal/comments` | member; bất kỳ ai khi `access = 'open'` | `{ collection, itemId, body, parentId?, name?, website? }` (honeypot `website`). Được sàng lọc: từ bị chặn, link, trùng lặp → `pending`. `401 MEMBERS_ONLY`, `403 PAID_MEMBERS_ONLY`, `404 PARENT_NOT_FOUND`, `429 RATE_LIMITED` |
| `PATCH/DELETE` | `/api/v1/portal/comments/:id` | tác giả | Sửa trong `editWindowMinutes` (`409 EDIT_WINDOW_CLOSED`), xoá |
| `GET` | `/api/v1/comments?status=&collection=&before=` | site-admin | Hàng chờ kiểm duyệt kèm `flags`, `memberEmail`; `meta.counts` theo status |
| `POST` | `/api/v1/comments/moderate` | site-admin | `{ ids, status: pending \| approved \| rejected \| spam }` |
| `DELETE` | `/api/v1/comments/:id` | site-admin | Xoá (cùng các trả lời của nó) |
| `GET/PUT` | `/api/v1/comments/settings` | site-admin | `enabled`, `access`, `moderation`, `collections`, `blockedTerms`, `maxLinks`, `editWindowMinutes`, `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` |
| `GET/PUT` | `/api/v1/activitypub/settings` | site-admin | `enabled`, `baseUrl` (origin https), `handle`, `displayName`, `summary`, `iconUrl`, `collections` (`[{ collection, titleField, summaryField?, contentField?, urlTemplate, mode: summary \| full }]`), `maxFollowersPerDomain` (null = mặc định của deployment), `uncappedFollowerDomains`. Bật sẽ tạo khoá của actor (#724). Chỉ đọc: `followerLimit` (số lần bị giới hạn follower từ chối), `deploymentFollowerCaps` |
| `GET` / `DELETE` | `/api/v1/activitypub/followers[/:id]` | site-admin | Danh sách follower / xoá một follower |
| `POST` | `/api/v1/activitypub/sync` | site-admin | Đăng ngay các `Create` / `Update` / `Delete` đang chờ |
| `GET` | `/.well-known/webfinger?resource=acct:handle@host` | public | JRD trỏ tới actor; `404` khi đang tắt |
| `GET` | `/api/ap/actor`, `/api/ap/outbox[?page=]`, `/api/ap/followers`, `/api/ap/objects/:collection/:id` | public | `application/activity+json`; `404` khi đang tắt |
| `POST` | `/api/ap/inbox` | HTTP Signature | `Follow` / `Undo` / `Delete` có chữ ký; người ký phải là actor của activity. Ngược lại `401`, `413` khi quá 256 KiB |
| `GET/POST` | `/api/v1/portal/email/unsubscribe?token=` | public | Huỷ đăng ký của member. `GET` chỉ hiển thị form xác nhận và không thay đổi gì (trình quét email tải trước link); `POST` là thao tác thay đổi duy nhất: one-click RFC 8058 (`List-Unsubscribe=One-Click` → `200`, rỗng) hoặc form (→ trang xác nhận) |
| `GET` | `/api/v1/portal/email/o?t=` | public | Pixel mở thư (theo dõi phải bật) |
| `GET` | `/api/v1/portal/email/c?t=` | public | Redirect click chỉ tới URL đã ký |

---

## 12. Firebase Sync

Đồng bộ nội dung (`items`) sang mục tiêu Firebase — Cloud Firestore hoặc Realtime Database — theo thời gian thực. Tất cả điểm cuối yêu cầu **quyền admin trong phạm vi site**. Chứng thư Firebase là **write-only** (cung cấp khi tạo/cập nhật, được mã hóa khi lưu bằng `ENCRYPTION_KEY`, không bao giờ trả về). Xem [features/firebase-sync.md](../features/firebase-sync.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/firebase-sync/pipelines` | Liệt kê các pipeline đồng bộ của site đang hoạt động |
| `POST` | `/api/v1/firebase-sync/pipelines` | Tạo một pipeline |
| `GET` | `/api/v1/firebase-sync/pipelines/:id` | Chi tiết pipeline (bỏ qua chứng thư) |
| `PATCH` | `/api/v1/firebase-sync/pipelines/:id` | Cập nhật cấu hình / xoay vòng chứng thư |
| `DELETE` | `/api/v1/firebase-sync/pipelines/:id` | Xóa pipeline (xóa nối tiếp log của nó) |
| `GET` | `/api/v1/firebase-sync/pipelines/:id/log` | Các lần thử đồng bộ gần đây |
| `POST` | `/api/v1/firebase-sync/pipelines/:id/backfill` | Đẩy tất cả các mục khớp sang Firebase ngay lập tức |

**Tạo một pipeline (Firestore):**
```bash
POST /api/v1/firebase-sync/pipelines
Content-Type: application/json
Authorization: Bearer <token>
X-Lumi-Site: <siteId>

{
  "name": "blog-to-firestore",
  "target": "firestore",
  "projectId": "my-firebase-project",
  "credentials": {
    "project_id": "my-firebase-project",
    "client_email": "svc@my-firebase-project.iam.gserviceaccount.com",
    "private_key": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
  },
  "collections": ["articles", "authors"],
  "targetPath": "content/{collection}",
  "syncOnCreate": true,
  "syncOnUpdate": true,
  "syncOnDelete": true
}
```

Với `target: "rtdb"`, `credentials` là `{ "databaseUrl": "https://<project>.firebaseio.com", "secret": "<rtdb-secret>" }`.

**Response (201):**
```json
{
  "data": {
    "id": "V1StGXR8_Z5jdHi6B-myT",
    "name": "blog-to-firestore",
    "target": "firestore",
    "status": "active",
    "projectId": "my-firebase-project",
    "collections": ["articles", "authors"],
    "targetPath": "content/{collection}",
    "syncOnCreate": true,
    "syncOnUpdate": true,
    "syncOnDelete": true,
    "lastSyncAt": null,
    "lastSyncItemCount": null,
    "createdAt": "2026-06-17T00:00:00Z",
    "updatedAt": "2026-06-17T00:00:00Z"
  }
}
```

**Response Backfill:**
```json
{ "data": { "scanned": 120, "pushed": 118, "failed": 2, "truncated": false } }
```

Mã lỗi riêng cho phần này: `ENCRYPTION_KEY_REQUIRED` (400 — `ENCRYPTION_KEY` chưa được cấu hình, không thể mã hóa chứng thư), `VALIDATION_ERROR` (400 — cấu trúc body / chứng thư không khớp với `target` được chọn).

---

## 12a. Translation Memory

Bản dịch có thể tái sử dụng cung cấp dữ liệu cho pipeline MT (TM → thuật ngữ → nhà cung cấp).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/tm` | Liệt kê các mục; bộ lọc `?source=&target=&entrySource=`; phân trang `?limit=&offset=` → `{ data, meta: { total, limit, offset } }` |
| `POST` | `/api/v1/tm` | Upsert một mục TM |
| `PATCH` | `/api/v1/tm/:id` | Cập nhật `targetText`/`quality`/`context`/`source` |
| `DELETE` | `/api/v1/tm/:id` | Xóa một mục |
| `POST` | `/api/v1/tm/lookup` | Khớp mờ (ngưỡng mặc định 75, dùng chung `TM_DEFAULT_THRESHOLD`) |
| `POST` | `/api/v1/tm/translate` | Pipeline đầy đủ (TM → thuật ngữ → nhà cung cấp MT) |

---

## 12b. Insights (Dashboards)

Dashboard do người dùng xây dựng gồm các panel tổng hợp trên các collection. Truy vấn panel được thực thi an toàn: mọi trường được tham chiếu phải nằm trong danh sách trắng trường của collection và truy vấn được giới hạn trong site đang hoạt động — không có đầu vào người dùng nào tới định danh SQL.

Một truy vấn panel là một lần đọc collection của nó và chỉ trả về những gì người gọi đọc được qua `/items`: không có quyền `read` trên collection thì trả `403 { errors: [{ code: 'FORBIDDEN' }] }` (trước khi cho biết collection có tồn tại hay không), các hàng được thu hẹp bằng cùng luật lọc hàng, và một trường bị quyền che không dùng được làm `field`, `groupBy`, khoá trong `filter` hay `dateRange.field` (`400 INVALID_FIELD`). Người gọi chỉ được đọc một số hàng luôn đọc từ kho item, kể cả với panel dùng nguồn materialized. Tạo, sửa và xoá dashboard và panel cần một role có quyền vào Studio (hoặc quyền admin), nếu không trả `403 FORBIDDEN`; liệt kê, đọc và hai route truy vấn mở cho mọi principal của site.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/dashboards` | Liệt kê các dashboard |
| `POST` | `/api/v1/dashboards` | Tạo dashboard `{ name, icon?, color?, note? }` |
| `GET` | `/api/v1/dashboards/:id` | Lấy chi tiết dashboard |
| `PATCH` | `/api/v1/dashboards/:id` | Cập nhật dashboard |
| `DELETE` | `/api/v1/dashboards/:id` | Xóa dashboard |
| `GET` | `/api/v1/dashboards/:id/panels` | Liệt kê các panel |
| `POST` | `/api/v1/dashboards/:id/panels` | Tạo panel `{ name, type, position, query }` |
| `PATCH` | `/api/v1/dashboards/:id/panels/:panelId` | Cập nhật panel (bao gồm `position` cho layout) |
| `DELETE` | `/api/v1/dashboards/:id/panels/:panelId` | Xóa panel |
| `POST` | `/api/v1/dashboards/:id/panels/:panelId/data` | Chạy panel → `{ data, meta: { executedAt, rowCount, durationMs } }` |
| `POST` | `/api/v1/dashboards/:id/panels/preview` | Chạy thử `PanelQuery` (xem trước trong trình chỉnh sửa) |

`PanelQuery` (hợp đồng dùng chung `@lumibase/contracts`): `{ collection, aggregate (count|sum|avg|min|max), field?, groupBy?, filter? (quy tắc điều kiện), dateRange?, limit? }`. `field` is required for non-`count` aggregates. Trường nằm ngoài danh sách trắng của collection sẽ trả về `400 { errors: [{ code: 'INVALID_FIELD' }] }`.

### Experiments (thử nghiệm A/B, #763)

Chỉ site admin. Một experiment chia lưu lượng của một trang hoặc một item giữa
các arm; arm thắng chỉ được promote qua phê duyệt. Xem
[Thử nghiệm A/B](../features/experiments.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET/POST` | `/api/v1/experiments` | Liệt kê (`?status=`) / tạo `{ key, name, hypothesis?, subjectType, subjectId, goal, minSampleSize?, arms[] }`; `404 SUBJECT_NOT_FOUND`, `409 EXPERIMENT_KEY_TAKEN` |
| `GET/PATCH/DELETE` | `/api/v1/experiments/:id` | Chi tiết kèm `report` / cập nhật (`arms` chỉ khi còn `draft`) / xoá (không xoá khi đang `running`) |
| `POST` | `/api/v1/experiments/:id/start` | `draft`/`stopped` → `running`; `409 SUBJECT_BUSY`, `409 TOO_MANY_RUNNING` (5 mỗi site) |
| `POST` | `/api/v1/experiments/:id/stop` | `running` → `stopped` |
| `GET` | `/api/v1/experiments/:id/report` | `{ experiment, report: { arms[], totals, sampleReached, recommendation }, daily[] }` |
| `POST` | `/api/v1/experiments/:id/promote` | `{ arm, rationale? }` → `202` kèm một approval `promoteExperimentWinner` đang chờ; không bao giờ promote trực tiếp |
| `POST` | `/api/v1/experiment-events/:site_id` | Beacon công khai `{ events: [{ experiment, arm, kind, goal? }] }` (≤ 10), cần `X-Lumi-Consent: analytics` và `X-Lumi-Visitor`. Theo khách: một exposure, ở arm mà phép gán dành cho họ, và tối đa một chuyển đổi sau đó, phải mang `goal` của experiment. Luôn `204`, trừ `400` khi chuyển đổi không có `goal`, thiếu hoặc sai dạng `X-Lumi-Visitor`, hoặc body sai dạng |

Arm: 2–4, một arm `control` (không ghi đè). Với mỗi arm, báo cáo cho exposure,
chuyển đổi, `rate`, `uplift`, `z`, `pValue` (kiểm định z hai tỉ lệ so với
control) và `significant` (alpha 0.05, hiệu chỉnh Bonferroni).

### Bố cục dashboard trang chủ Studio

Lưới widget của trang chủ Studio (`/dashboard`). Một bố cục là
`{ version: 1, widgets: [{ id, type, x, y, w, h, title?, config? }] }` trên lưới
12 cột (`x + w ≤ 12`, tối đa 40 widget, `config` ≤ 4 KB, `id` không trùng);
`type` là tên một widget có sẵn hoặc `extension:<name>` cho một UI extension
slot `panel`. Bố cục không hợp lệ trả về `400 { errors: [{ code: 'VALIDATION' }] }`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/dashboard/layout` | Bố cục hiệu lực của người gọi → `{ data: { layout, source } }`, `source` là một trong `user`, `site`, `default` (`layout: null` nghĩa là bố cục mặc định có sẵn). |
| `PUT` | `/api/v1/dashboard/layout` | Lưu bố cục riêng của người gọi `{ layout }`. Cần người dùng đã đăng nhập (`403 USER_REQUIRED` với API key). |
| `DELETE` | `/api/v1/dashboard/layout` | Bỏ bố cục riêng; trả về bố cục hiệu lực được dùng thay thế. |
| `GET` | `/api/v1/dashboard/layout/site-default` | Bố cục mặc định của site. Chỉ admin site. |
| `PUT` | `/api/v1/dashboard/layout/site-default` | Đặt bố cục mặc định `{ layout }`. Chỉ admin site; ghi audit `dashboard_default_set`. |
| `DELETE` | `/api/v1/dashboard/layout/site-default` | Xoá bố cục mặc định. Chỉ admin site; ghi audit `dashboard_default_cleared`. |

### Mốc kích hoạt

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/activation` | Phễu mốc của site đang hoạt động → `{ data: { siteId, milestones, reached, total } }`. Chỉ admin site (`403 FORBIDDEN`). |

Mỗi phần tử của `milestones` là `{ key, reachedAt, source, secondsSinceSiteCreated }`, với `key` là một trong `site_created`, `item_published`, `delivery_request`, `agent_run`. Mốc chỉ ghi một lần và theo phạm vi site. Xem [Mốc kích hoạt và telemetry sử dụng](../operations/usage-telemetry.md).

---

## 12c. Git Integration (GitHub / GitLab)

Kết nối theo từng site tới các kho lưu trữ mã nguồn: theo dõi pull request + CI, xem/lưu log CI, gửi lại trạng thái xác thực nội dung, giải quyết các ý định khai báo (GitOps), và chạy các môi trường xem trước tự động. Các tuyến đã xác thực yêu cầu admin của site và `ENCRYPTION_KEY` (token được lưu mã hóa, không bao giờ trả về).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/git` | Liệt kê các tích hợp cho site |
| `POST` | `/api/v1/integrations/git` | Tạo `{ provider (github\|gitlab), repoFullName, displayName, authMethod (app\|pat), token?, installationId? }` → 409 khi trùng `(provider, repo)` |
| `GET` | `/api/v1/integrations/git/:id` | Lấy chi tiết một tích hợp |
| `PATCH` | `/api/v1/integrations/git/:id` | Cập nhật tên hiển thị / token / trạng thái / cấu hình đồng bộ |
| `DELETE` | `/api/v1/integrations/git/:id` | Ngắt kết nối (quên token) |
| `POST` | `/api/v1/integrations/git/:id/rotate-secret` | Xoay vòng secret của webhook |
| `GET` | `/api/v1/integrations/git/:id/oauth/authorize` | Trả về `{ authorizeUrl }` (trạng thái cache dùng một lần) |
| `GET` | `/api/v1/integrations/git/:id/pull-requests` | Liệt kê các PR đã cache |
| `POST` | `/api/v1/integrations/git/:id/pull-requests/refresh` | Tải các PR trực tiếp từ nhà cung cấp (upsert cache) |
| `GET` | `/api/v1/integrations/git/:id/pull-requests/:number/ci` | Các lượt chạy CI cho tích hợp |
| `POST` | `/api/v1/integrations/git/:id/pull-requests/:number/validate` | Xác thực cấu hình + gửi trạng thái commit `lumibase/content-validation` |
| `GET` | `/api/v1/integrations/git/:id/ci-runs/:runId/logs` | Tải + cache log CI (lưu trữ blob) |
| `POST` | `/api/v1/integrations/git/:id/gitops/sync` | Đối soát `lumibase/intents.json` vào các ý định nội dung (+ quét/đối soát sai lệch); `lumibase/schema.json` trở thành một approval schema đang chờ (`data.schema`) |
| `POST` | `/api/v1/integrations/git/:id/gitops/schema/plan` | Dry run: diff + rủi ro của `lumibase/schema.json` so với site (không ghi) |
| `GET` | `/api/v1/integrations/git/:id/gitops/approvals` | Các approval schema GitOps đang chờ (`?status=all` để xem lịch sử) |
| `POST` | `/api/v1/integrations/git/:id/gitops/approvals/:approvalId/decide` | Approve/reject một lần apply schema; `{ decision, reason?, confirmDestructive? }` — chỉ người đã đăng nhập |
| `POST` | `/api/v1/integrations/git/:id/gitops/export` | Ghi ngược schema + intent + role/policy thành PR trên `lumibase/sync-<timestamp>`; `{ base?, draft? }` → `opened` / `updated` / `no_changes` |
| `GET` | `/api/v1/integrations/git/:id/provenance` | Nguồn gốc `?collection=&itemId=` — commit/PR nào đã thay đổi một mục |

Public (không có phiên làm việc; xác minh chữ ký hoặc trạng thái dùng một lần):

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/git/oauth/:provider/callback` | Mã OAuth → trao đổi token (gắn với trạng thái cache) |
| `POST` | `/api/v1/integrations/git/webhook/:provider/:siteId/:integrationId` | Bộ nhận webhook — GitHub HMAC-SHA256 (`X-Hub-Signature-256`) / GitLab token (`X-Gitlab-Token`); idempotent theo delivery id |

Môi trường xem trước là opt-in cho từng tích hợp (`sync_config.preview = true`): khi PR mở/đồng bộ, LumiBase khởi tạo một site tạm thời (`${siteId}__pr-${number}`) được phục vụ tại `/api/v1/deliver/page/${ephemeralSiteId}/...`; khi đóng/gộp PR nó sẽ bị hủy. Thất bại CI ghi lại một `agent_incident` (role `git-sync`) + một mục audit `git_ci_failed`.

---

## 12d. Nhập từ Figma (#758)

Chỉ site admin. Biến một frame Figma thành block template (collection ẩn với
các trường đã ánh xạ + display template). Xem
[Nhập từ Figma](../features/figma-import.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/figma` | `{ hasToken }` |
| `PUT/DELETE` | `/api/v1/integrations/figma/token` | Lưu `{ token }` (tool secret mã hoá `FIGMA_TOKEN` của site, không bao giờ trả về) / xoá nó |
| `POST` | `/api/v1/integrations/figma/preview` | `{ url, collection?, label? }` → `{ collection, label, fields, displayTemplate, tokens, theme, warnings, source }`; không ghi |
| `POST` | `/api/v1/integrations/figma/import` | `{ url, collection?, label?, addToBlocksField?: { collection, field } }` → `201`; `409 COLLECTION_EXISTS`, `404 BLOCKS_FIELD_NOT_FOUND`, `422 FIGMA_NO_FIELDS` |

Lỗi Figma: `400 FIGMA_URL_INVALID`, `422 FIGMA_TOKEN_REJECTED` (cả khi chưa lưu
token), `404 FIGMA_NOT_FOUND`, `422 FIGMA_NOT_A_FRAME`, `429 FIGMA_RATE_LIMITED`,
`502 FIGMA_UNAVAILABLE`. Các agent skill `mapDesignTokens` (chỉ đọc) và
`applyThemeOverrides` (được quản trị, HITL) ánh xạ `tokens` của bản xem trước
sang theme override của Studio.

---

## 12e. Commerce adapters (#764)

Site admin kết nối Medusa hoặc Shopify; sản phẩm và khuyến mãi được đồng bộ
vào các collection `commerce_products` / `commerce_promotions`. Xem
[Nội dung thương mại](../features/commerce.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/integrations/commerce` | Các nhà cung cấp kèm `connected`, `apiUrl` / `shopDomain` và `webhookUrl` (không bao giờ trả secret) |
| `PUT` | `/api/v1/integrations/commerce/:provider` | Kết nối `medusa` `{ apiUrl, apiKey, webhookSecret }` hoặc `shopify` `{ shopDomain, accessToken, webhookSecret }`; thông tin xác thực được kiểm tra trước (`?verify=false` bỏ qua); `422 COMMERCE_CREDENTIALS_REJECTED`, `502 COMMERCE_UNREACHABLE` |
| `DELETE` | `/api/v1/integrations/commerce/:provider` | Ngắt kết nối |
| `POST` | `/api/v1/integrations/commerce/:provider/sync` | Đồng bộ toàn bộ → `{ products, promotions, truncated }` (số lượng created / updated / deleted) |
| `POST` | `/api/v1/commerce-webhooks/:site_id/:provider` | Webhook **công khai** có chữ ký của nhà cung cấp (`X-Lumi-Signature` cho Medusa, `X-Shopify-Hmac-Sha256` cho Shopify); `401` sai chữ ký, `404` chưa kết nối |

## 12f. Backend templates (catalog)

Catalog template riêng của mỗi site (#902, epic #900). Chỉ dành cho site admin;
gắn với site của request. Xem [Backend templates](../features/backend-templates.md#catalog).

| Method | Path | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/backend-templates` | Template của site (`?limit=&offset=`), kèm `meta.total` |
| `GET` | `/api/v1/backend-templates/official` | Template chính thức chỉ đọc đi kèm CMS |
| `POST` | `/api/v1/backend-templates` | Tạo draft `{ document }` (object hoặc văn bản JSON thô) → `201`; `409 CONFLICT` khi slug trùng |
| `GET` | `/api/v1/backend-templates/:id` | Một template theo id hoặc slug: draft, `draftRevision`, `validation`, các revision |
| `PATCH` | `/api/v1/backend-templates/:id` | Thay draft `{ document, draftRevision }`; `409 DRAFT_CONFLICT` nếu draft đã đổi |
| `POST` | `/api/v1/backend-templates/:id/validate` | `{ valid, digest }` hoặc `{ valid: false, errors }` |
| `POST` | `/api/v1/backend-templates/:id/publish` | Publish một revision bất biến (`{ draftRevision? }`) → `201`, hoặc `200` khi publish lại y hệt; `409 IMMUTABLE_REVISION`; `422 INVALID_TEMPLATE` |
| `GET` | `/api/v1/backend-templates/:id/revisions/:version` | Document canonical đã publish (export) |
| `POST` | `/api/v1/backend-templates/capture` | Draft từ chính schema của site `{ collections, slug, displayName, templateVersion?, description?, seed? }` → `201`; `422 MISSING_DEPENDENCY` (kèm `missing`); `403` nếu không đọc được item để seed |
| `POST` | `/api/v1/backend-templates/plans` | Xem trước một lần cài (#903) `{ template: { source, sourceSiteId?, slug \| displayName, version, digest? }, targetSiteId, namespace?, seedMode? (none\|pack), seedPack? }` → `201` plan kèm `report`; `400 MISSING_INPUT` / `SITE_MISMATCH`; `409 AMBIGUOUS_TEMPLATE` / `NAME_CONFLICT`; `422 INCOMPATIBLE_RUNTIME` / `INVALID_TEMPLATE`. Không ghi schema hay content |
| `GET` | `/api/v1/backend-templates/plans/:planId` | Đọc một plan (chỉ site đích) |
| `POST` | `/api/v1/backend-templates/plans/:planId/verify` | Kiểm tra lại thời hạn, fingerprint đích và runtime; `409 STALE_PLAN` đóng plan |
| `POST` | `/api/v1/backend-templates/installations` | Áp dụng một plan một cách nguyên tử (#904) `{ planId, idempotencyKey }` → `201`, hoặc `200` (`meta.replayed`) khi thử lại; `409 STALE_PLAN` / `NAME_CONFLICT` / `IDEMPOTENCY_CONFLICT`; `403` nếu không còn là site admin; `422 INCOMPATIBLE_RUNTIME` |
| `GET` | `/api/v1/backend-templates/installations/:installationId` | Đọc một bản cài (định danh, digest, namespace, seed pack, baseline, tài nguyên) |

---

## 12g. Chat agent (Slack / webhook chung)

Content Agent từ một công cụ chat (#711). Tin nhắn của một user chat **đã liên kết**
chạy một lượt Copilot (`POST /api/v1/ai/chat`) **với tư cách user LumiBase đó**,
với capability, mức autonomy, quy trình phê duyệt và audit trail của họ. Một
approval được quyết định với tư cách user đã liên kết của người bấm nút. Route
admin cần site admin và `ENCRYPTION_KEY`; secret được lưu mã hoá và không bao
giờ được trả về, trừ webhook secret được sinh ra, chỉ xuất hiện một lần trong
response tạo (và rotate). Xem [Chat agent](../features/chat-agent.md).

| Method | Path | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/chat-agent/integrations` | Liệt kê integration kèm `endpoints` (không có secret) |
| `POST` | `/api/v1/chat-agent/integrations` | Cài `{ provider (slack\|webhook), name, externalId?, signingSecret?, botToken? }`. Slack cần `externalId` (`team_id` của workspace) và `signingSecret`; webhook tự sinh secret → `201` kèm `signingSecret` một lần |
| `PATCH` | `/api/v1/chat-agent/integrations/:id` | Cập nhật `name`, `enabled`, `externalId`, `signingSecret`, `botToken` (`null` để gỡ) |
| `POST` | `/api/v1/chat-agent/integrations/:id/rotate-secret` | Chỉ webhook: `signingSecret` mới (hiện một lần); secret cũ ngừng xác minh được |
| `DELETE` | `/api/v1/chat-agent/integrations/:id` | Gỡ cài đặt (liên kết và event bị xoá theo) |
| `GET` | `/api/v1/chat-agent/integrations/:id/links` | Các user chat đã liên kết |
| `PUT` | `/api/v1/chat-agent/integrations/:id/links/:externalUserId` | Liên kết `{ userId }` (phải là thành viên của site; nếu không trả `400`) |
| `DELETE` | `/api/v1/chat-agent/integrations/:id/links/:externalUserId` | Huỷ liên kết |

Public (không session; xác minh chữ ký; site và integration nằm trong path):

| Method | Path | Mô tả |
|--------|------|-------------|
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/events` | Slack Events API: `url_verification`; `app_mention` → một lượt với tư cách user đã liên kết, trả lời trong thread (`chat.postMessage`, bot token). Phản hồi ngay; idempotent theo `event_id` |
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/commands` | Slash command → "Working on it…" (ephemeral), câu trả lời gửi qua `response_url` |
| `POST` | `/api/v1/chat-agent/slack/:siteId/:integrationId/interactions` | Nút Approve / Reject → `POST /ai/approvals/:id/decide` với tư cách liên kết của người bấm |
| `POST` | `/api/v1/chat-agent/webhook/:siteId/:integrationId/messages` | `{ userId, text, threadId? }` → kết quả Copilot đồng bộ (`+ threadId`). Cùng một request đã ký gửi lại nhận `409 DUPLICATE_DELIVERY`; `X-Lumibase-Delivery` (tuỳ chọn) cũng chống trùng một lần retry được ký lại |
| `POST` | `/api/v1/chat-agent/webhook/:siteId/:integrationId/approvals/:approvalId/decide` | `{ userId, decision: approved\|rejected }` → quyết định với tư cách user đã liên kết. Bên gọi tự nêu ai quyết định, nên không duyệt được [kỹ năng chỉ người duyệt](../ai-skills.md) (`403 HUMAN_APPROVAL_REQUIRED`) |

Chữ ký: Slack `X-Slack-Signature: v0=hex(HMAC-SHA256(secret, "v0:" + ts + ":" + body))`
kèm `X-Slack-Request-Timestamp`; webhook `X-Lumibase-Signature: v1=hex(HMAC-SHA256(secret, ts + "." + body))`
kèm `X-Lumibase-Timestamp`. Cả hai từ chối timestamp lệch quá 300 giây.
Lỗi: `401 INVALID_SIGNATURE`, `403 WRONG_WORKSPACE` (`team_id` của Slack khác),
`403 USER_NOT_LINKED` (webhook), `404 NOT_FOUND` (integration không tồn tại, đã
tắt, khác provider hoặc thuộc site khác), `500 SECRET_UNAVAILABLE`.
Mọi request chat-agent public đi qua bộ giới hạn theo IP client trước
(`LUMIBASE_CHAT_AGENT_RATE_LIMIT`, mặc định 600 req/phút, khoá chỉ theo IP): vượt
ngưỡng thì route trả `429 RATE_LIMITED` kèm `Retry-After` trước khi nạp integration
hay giải mã secret (bỏ qua khi không biết IP client; tính theo địa chỉ proxy khi đứng sau
reverse proxy không được tin cậy); khi bộ giới hạn lỗi thì theo `LUMIBASE_RATE_LIMIT_FAIL_CLOSED`
(`503 RATE_LIMIT_UNAVAILABLE` khi là `true`). Chữ ký bị từ chối được ghi audit theo
integration, lý do và cửa sổ (`LUMIBASE_CHAT_AGENT_AUDIT_WINDOW_SECONDS`, mặc định
300): lần từ chối đầu tiên rồi lần thứ 10, 100, … ghi một dòng
`chat_agent_signature_rejected` có `metadata.rejection.count`; metric
`lumibase_chat_agent_signature_rejections_total` giữ tổng chính xác.

---

## 13. Delivery (Public)

Không cần header `Authorization`. Quyền được áp dụng qua role `public`.

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/deliver/page/:slug` | Cung cấp dữ liệu trang trong 1 roundtrip. `?locale=<code>&fallback=` làm phẳng field translatable của item trong section và thêm khóa `locale` ở cấp cao nhất; khóa cache và `ETag` dùng chuỗi ngôn ngữ đã phân giải; ngôn ngữ không hỗ trợ trả về `400 LOCALE_NOT_SUPPORTED` kèm `no-store` |
| `GET` | `/api/v1/deliver/items/:collection` | Danh sách mục công khai |
| `GET` | `/api/v1/deliver/menu/:key` | Cấu hình menu |

**HTTP caching** (`GET /deliver/page/:site_id/:slug`): các phản hồi không có chứng thư có thể chia sẻ cache để bất kỳ CDN/proxy nào cũng có thể hấp thụ các lượt đọc lặp lại.

| Request | Response headers |
|---------|------------------|
| Không có chứng thư (mặc định) | `Cache-Control: public, s-maxage=60, stale-while-revalidate=300` · `ETag: W/"…"` · `Vary: X-Lumi-Site` |
| Có header `Authorization` | `Cache-Control: private, no-store` (không có `ETag` dùng chung) |
| Không tìm thấy trang | `404` + `Cache-Control: no-store` |
| Định dạng identifier không hợp lệ (`site_id` / `slug`) | `404` + `Cache-Control: no-store` (body giống hệt với trang không tìm thấy thật — không phải `400`) |
| IP client vượt quá `LUMIBASE_DELIVER_RATE_LIMIT` | `429` + `Retry-After` + `Cache-Control: no-store` |

Conditional requests: gửi `If-None-Match` kèm theo `ETag` mới nhất; nếu khớp sẽ trả về `304 Not Modified` với body rỗng và bỏ qua hoàn toàn việc lấy dữ liệu các section. ETag là dấu vân tay nội dung cấp site — bất kỳ thao tác ghi item nào (hoặc việc xuất bản/hủy xuất bản theo lịch có hiệu lực) đều làm xoay vòng nó, vì vậy 304 cũ không bao giờ được phục vụ đổi lại tỷ lệ revalidation thấp hơn.

Các biến có thể điều chỉnh (env): `LUMIBASE_DELIVER_SMAXAGE` (giây, mặc định `60`, `0` tắt shared cache), `LUMIBASE_DELIVER_SWR` (giây, mặc định `300`), `LUMIBASE_NEGATIVE_CACHE_TTL` (giây, mặc định `30`, `0` tắt tombstone), `LUMIBASE_DELIVER_RATE_LIMIT` (request/phút/IP, mặc định `1200`, `0` tắt). Xem [Caching — penetration](../features/caching.md).

**Cá nhân hoá** (#762): khi site có audience, route page xác định một audience
từ `CF-IPCountry` / `X-Vercel-IP-Country` / `CloudFront-Viewer-Country`,
`?locale=`, `utm_*` và `X-Lumi-Attrs` (hai cái cuối chỉ khi có
`X-Lumi-Consent: personalization`; `DNT` / `Sec-GPC` rút lại consent), áp dụng
các biến thể page và item đã xuất bản của audience đó, và trả về
`personalisation: { audience, variants }` cùng `X-Lumi-Variant: <key|_>`. Khi
đó `Vary` liệt kê các header này, và edge key, app-cache key cùng `ETag` đều
chứa audience. Với `X-Lumi-Consent: analytics`, mỗi ngày, slug và audience
được tính một exposure. Xem [Personalisation](../features/personalisation.md).

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET/POST` | `/api/v1/personalisation/audiences` | Liệt kê / tạo audience (site admin); `409 AUDIENCE_EXISTS` |
| `PATCH/DELETE` | `/api/v1/personalisation/audiences/:id` | Cập nhật / xoá (các biến thể của nó cũng bị xoá) |
| `GET/POST` | `/api/v1/personalisation/variants` | Liệt kê (`?subjectType=&subjectId=&audienceId=`) / tạo `{ subjectType, subjectId, audienceId, overrides, status? }`; `404 SUBJECT_NOT_FOUND` / `AUDIENCE_NOT_FOUND`, `409 VARIANT_EXISTS`, `413 OVERRIDES_TOO_LARGE` |
| `PATCH/DELETE` | `/api/v1/personalisation/variants/:id` | `{ overrides?, status? }` / xoá |
| `GET` | `/api/v1/personalisation/exposures` | Số exposure theo ngày, slug và audience (`?from=&to=`, ≤ 366 ngày) kèm `meta.totals` |

**Thử nghiệm A/B** (#763): khi có experiment đang chạy chạm tới trang, khách
gửi `X-Lumi-Visitor` và `X-Lumi-Consent: analytics` được gán một arm một cách
tất định và nhận nội dung của arm đó, kèm
`experiments: [{ key, arm }]` và `X-Lumi-Experiments: key=arm,…`. Không có
chúng, khách nhận `control` và không được liệt kê. `Vary` thêm
`X-Lumi-Visitor`; key edge (`__exp=`), key app-cache và `ETag` chứa các arm
được gán, không bao giờ chứa id khách. Xem
[Thử nghiệm A/B](../features/experiments.md).

---

## 14. Utility endpoints

| Phương thức | Đường dẫn | Mô tả |
|--------|------|-------------|
| `GET` | `/api/v1/utils/health` | Kiểm tra sức khỏe (DB, cache, storage, search, queue) |
| `GET` | `/api/v1/utils/version` | Thông tin phiên bản API |
| `POST` | `/api/v1/utils/render-template` | Render một display template phía server. Cần người dùng đã đăng nhập hoặc API key |
| `POST` | `/api/v1/utils/revalidate` | Gửi các cache tag `{ tags }` tới những đích revalidation của site. Chỉ site admin |
| `POST` | `/api/v1/utils/jsonata/test` | Đánh giá biểu thức JSONata |
| `GET` | `/api/v1/metrics` | Prometheus metrics (chỉ ở chế độ Docker) |
| `GET` | `/api/v1/openapi.json` | Tài liệu OpenAPI 3.1 trực tiếp theo site và quyền của người gọi — `404` cho tới khi được bật |
| `GET` | `/api/v1/openapi/config` | Đọc công tắc OpenAPI trực tiếp (site admin) |
| `PUT` | `/api/v1/openapi/config` | `{ enabled, realms }` — bật và chọn realm (site admin, có audit) |

Tài liệu OpenAPI trực tiếp được mô tả trong [Tài liệu OpenAPI trực tiếp](live-openapi.md).

**Phản hồi sức khỏe (Health response):**
```json
{
  "data": {
    "status": "healthy",
    "checks": {
      "database": "ok",
      "cache": "ok",
      "storage": "ok",
      "search": "ok",
      "queue": "ok"
    },
    "version": "1.0.0",
    "runtime": "cloudflare"
  }
}
```

---

## 15. Rate limits

| Phạm vi | Giới hạn |
|-------|-------|
| Các điểm cuối Auth | 30 req/phút mỗi IP |
| Ghi Items | 600 req/phút mỗi người dùng |
| Đọc Items | 6,000 req/phút mỗi người dùng |
| Upload File | 100 req/phút mỗi người dùng |
| Kết nối Realtime | 50 đồng thời mỗi site |
| AI Chat | 60 req/phút mỗi người dùng |
| Route AI (`/api/v1/ai/*`), trước xác thực | 300 req/phút mỗi IP client mỗi site (`LUMIBASE_AI_IP_RATE_LIMIT`) |

Header rate limit:
```
X-RateLimit-Limit: 600
X-RateLimit-Remaining: 598
X-RateLimit-Reset: 1749254460
```

---

## 16. Versioning

Các thay đổi có tính breaking change sẽ có tiền tố đường dẫn mới (`/api/v2`). Phiên bản trước đó được duy trì trong ít nhất 12 tháng.

Gửi `X-Lumi-API-Version: 1` để ghim tới một phiên bản API cụ thể. Mặc định là bản ổn định mới nhất.


## Change Feed (`/api/v1/cdc` — spec cdc-extension-integration)

Được gắn trên ứng dụng `api` đã xác thực TRƯỚC router control-plane ClickHouse CDC. Token thuộc realm frontend bị từ chối ở mọi tuyến (ADR-011).

| Phương thức | Đường dẫn | Bảo vệ (Guard) | Mô tả |
|---|---|---|---|
| GET | `/cdc/events` | capability `cdc:subscribe` (admin mặc định có) | Sự kiện thay đổi được phân trang theo keyset. Query: `cursor`, `collections` (CSV), `operations` (CSV), `limit` (≤500), `wait` (giây long-poll ≤25 — giữ lượt đọc đầu tiên rỗng cho đến khi có sự kiện). Trả về `{ data, meta: { nextCursor, hasMore } }`. Phong bì `type` là `<resource>.<operation>` (`items.*` nội dung, `collections.*`/`fields.*` schema, `settings.*` setting của site với secret đã được che). 400 cursor sai định dạng; 410 `CURSOR_EXPIRED` + `earliestCursor` vượt quá thời gian lưu trữ. |
| GET | `/cdc/stream` | capability `cdc:subscribe` (admin mặc định có) | Cùng feed đó qua Server-Sent Events. Query: `cursor` (hoặc header `Last-Event-ID`), `from` (`earliest`\|`now`), `collections` (CSV), `operations` (CSV), `payload` (`snapshot`\|`reference`), `heartbeat` (giây, 5–60). Sự kiện: `change` (data = phong bì, `id` SSE = cursor của nó), `end` sau năm phút (kết nối lại), `error`. At-least-once; tiếp tục bằng id cuối. 400 cursor sai định dạng; 410 `CURSOR_EXPIRED` + `earliestCursor` trước khi stream mở. |
| GET/POST | `/cdc/subscriptions` | site admin | Liệt kê (với độ trễ từng đăng ký) / tạo (tối đa 50 mỗi site → 403; trùng tên → 409; `kind=webhook` yêu cầu một webhook **có secret** → 400). |
| GET/PATCH/DELETE | `/cdc/subscriptions/:id` | site admin | Chi tiết / cập nhật bộ lọc + tạm dừng/tiếp tục (chuyển trạng thái không hợp lệ → 409) / xóa (có audit). |
| POST | `/cdc/subscriptions/:id/ack` | capability `cdc:subscribe` | Commit một checkpoint pull. Chỉ tiến lên — lùi lại → 409 `ACK_REGRESSION`. Loại khác → 409 `ACK_NOT_ALLOWED`. |
| POST | `/cdc/subscriptions/:id/replay` | site admin | Tua lại trong phạm vi thời gian lưu trữ (`{cursor}` xor `{occurred_after}`); đặt lại chết/cũ → active. Được audit. |
| POST | `/cdc/subscriptions/:id/dispatch` | site admin | Điều phối theo yêu cầu (dự phòng khi không có hàng đợi). 202. |
| GET | `/cdc/subscriptions/:id/deliveries` | site admin | Lịch sử thử giao hàng, mới nhất trước (`limit`, `page`; `meta.total`). |

Giao hàng Webhook được ký: `X-LumiBase-Signature: t=<unix>,v1=<hmac_sha256_hex>` trên `` `${t}.${rawBody}` `` — xem `docs/en/features/cdc-change-feed.md` để biết đoạn code xác minh và tham chiếu phong bì.
