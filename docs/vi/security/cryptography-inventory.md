---
title: Kiểm kê mật mã và mức sẵn sàng hậu lượng tử
sourceLang: en
version: 1
lastUpdated: 2026-12-10T16:31:34.501Z
translatedFrom: en
sourceHash: cc306b4a3b6976f0
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-10T16:31:34.501Z
codeVerifiedHash: cc306b4a3b6976f0
codeVerifiedClaims: 36
---

# Kiểm kê mật mã và mức sẵn sàng hậu lượng tử

> LumiBase dùng mật mã ở đâu, máy tính lượng tử thay đổi điều gì với từng chỗ, và hôm nay đang ép những gì. Ba việc đã được ép hoặc đã dùng được: khoá mã hoá khoá 256 bit, cấu hình băm mật khẩu được kiểm tra và TLS trên các chặng nội bộ; chữ ký lai cho extension và release flag; và việc theo dõi các nhà cung cấp OIDC/JWT.

## Máy tính lượng tử thay đổi điều gì

- **Khoá đối xứng và hàm băm mất một nửa độ mạnh** (thuật toán Grover). AES-256 và SHA-256 vẫn an toàn; AES-128 chỉ còn khoảng 64 bit. Cách khắc phục là kích thước khoá, và nó rẻ: dùng khoá 256 bit.
- **Chữ ký và trao đổi khoá RSA, đường cong elliptic bị phá hoàn toàn** (thuật toán Shor). Cách khắc phục là một thuật toán hậu lượng tử. LumiBase dùng ML-DSA-65 (FIPS 204) cho chữ ký, ghép với thuật toán cổ điển để một lỗ hổng ở riêng một bên là chưa đủ.
- **Thời điểm khác nhau theo từng chỗ dùng.** Dữ liệu mã hoá bị thu lại hôm nay có thể bị giải mã sau này, nên tính bí mật phải sửa trước. Chữ ký chỉ cần đứng vững tới lúc được kiểm, nên có thể chuyển khi cả hai phía hỗ trợ thuật toán mới, nhưng khoá ký sống lâu (extension, release flag) nên chuyển sớm vì chữ ký giả ở đó sẽ chạy được code.

## Bảng kiểm kê

| Chỗ dùng | Thuật toán | Ở đâu | Rủi ro lượng tử | Trạng thái |
|---|---|---|---|---|
| Mã hoá field, secret và seed TOTP (khoá mã hoá khoá) | AES-GCM, khoá từ `ENCRYPTION_KEY` | `apps/cms/src/services/crypto-service.ts` | Độ mạnh khoá giảm một nửa | **Đã ép:** khoá active phải 256 bit |
| Băm mật khẩu | scrypt (mặc định Node/Docker), PBKDF2-SHA256 (mặc định Workers) | `apps/cms/src/services/auth/password.ts` | Không có gì ngoài độ mạnh giảm một nửa | **Đã ép:** scheme và chi phí được kiểm lúc khởi động |
| Token phiên và token nội bộ | HS256 với `JWT_SECRET` | `apps/cms/src/middleware/auth.ts` | Độ mạnh khoá giảm một nửa | `lumibase doctor --security` yêu cầu từ 32 ký tự |
| CMS tới database, Redis, object storage, search, image proxy | TLS | `apps/cms/src/config/production.ts` | Lưu lượng bị ghi lại có thể bị giải mã sau | **Ép theo yêu cầu:** `LUMIBASE_INTERNAL_TLS` |
| Chữ ký bundle extension | Ed25519, hoặc Ed25519 + ML-DSA-65 | `packages/contracts/src/extensions/signature.ts` | Giả mạo khi Ed25519 bị phá | **Đã có chữ ký lai** |
| Manifest release flag | Ed25519, hoặc Ed25519 + ML-DSA-65 | `apps/cms/src/modules/release-flags/manifest.ts` | Giả mạo khi Ed25519 bị phá | **Đã có chữ ký lai** |
| External JWT issuer (IdP của bạn) | `RS*`, `ES*`, `ML-DSA-*` | `packages/contracts/src/schemas/external-issuer.ts` | Giả mạo khi RSA/ECDSA bị phá | Nhận ML-DSA ở runtime kiểm được nó |
| ID token đăng nhập mạng xã hội (Google, Apple) | RS256, ES256 | `apps/cms/src/modules/social-auth/providers.ts` | Giả mạo khi RSA/ECDSA bị phá | **Đang theo dõi:** nhà cung cấp quyết định |
| Assertion của Cloudflare Access | RS256 | `apps/cms/src/middleware/auth.ts` | Giả mạo khi RSA bị phá | **Đang theo dõi:** nhà cung cấp quyết định |
| Chữ ký HTTP của ActivityPub | RSA-SHA256 | `apps/cms/src/modules/activitypub/http-signature.ts` | Giả mạo khi RSA bị phá | Do giao thức quy định |
| Web Push (VAPID) | ES256, ECDH P-256 | `apps/cms/src/modules/notifications/web-push.ts` | Giả mạo và giải mã khi ECC bị phá | Do giao thức quy định |

TLS giữa người truy cập và LumiBase được kết thúc ở edge của bạn (Cloudflare, load balancer hoặc reverse proxy), không phải ở CMS. Chặng đó có dùng trao đổi khoá hậu lượng tử hay không là thiết lập của sản phẩm ấy.

## Cấu hình được ép

Các kiểm tra này chạy trong `validateProductionConfig` khi `NODE_ENV` hoặc `LUMIBASE_ENV` là `production` trên Node/Docker. Entrypoint của Docker áp dụng kiểm tra khoá trước khi migrate, và `lumibase doctor --security` báo tất cả, kể cả với project Cloudflare Workers.

### Khoá mã hoá active là 256 bit

Khoá dùng để mã hoá dữ liệu mới phải giải mã ra 32 byte. Khoá active là khoá được `ENCRYPTION_ACTIVE_KEY_ID` gọi tên; khi không có biến đó thì là khoá duy nhất đang cấu hình, hoặc `ENCRYPTION_KEY` (key id `v0`) khi có nhiều khoá. Khoá 128 hoặc 192 bit vẫn được nhận với vai trò khoá đã nghỉ, để dữ liệu cũ còn đọc được, và CMS ghi một cảnh báo cho nó lúc khởi động.

Mọi template `create-lumibase`, Helm chart và các template one-click đều đã sinh khoá 256 bit. Nếu một deployment được cấp khoá ngắn hơn, đừng thay tại chỗ, vì dữ liệu đã mã hoá bằng nó sẽ không đọc được nữa. Hãy rotate:

```bash
openssl rand -base64 32
```

1. Đặt kết quả làm `ENCRYPTION_KEY_v1` và đặt `ENCRYPTION_ACTIVE_KEY_ID=v1`. Giữ nguyên `ENCRYPTION_KEY`.
2. Khởi động lại. Dữ liệu mới được mã hoá bằng `v1`; dữ liệu cũ vẫn đọc bằng khoá cũ.
3. Giữ khoá cũ trong cấu hình chừng nào còn dữ liệu tham chiếu tới nó. Field của item có thể re-wrap sang khoá mới; seed 2FA TOTP thì không, nên hãy đọc [Encryption keys](../operations/encryption-keys.md) trước khi gỡ một khoá.

| Finding trong `lumibase doctor --security` | Ý nghĩa |
|---|---|
| `encryption-key-short` | Khoá active là 128 hoặc 192 bit. Critical ở production trên Node/Docker. |
| `encryption-key-retired-short` | Một khoá đã nghỉ ngắn hơn 256 bit. Gỡ nó khi không còn gì tham chiếu tới. |

### Cấu hình băm mật khẩu được kiểm tra

`PASSWORD_HASH_SCHEME` phải là `scrypt` hoặc `pbkdf2`, và `PASSWORD_PBKDF2_ITERATIONS` phải là số nguyên từ 100000 đến 2000000. Trước khi có kiểm tra này, một lỗi gõ như `argon2` không gây lỗi: bộ băm lặng lẽ dùng mặc định và người vận hành tin rằng một chính sách khác đang có hiệu lực. Để trống cả hai là cấu hình được khuyến nghị: scrypt trên Node/Docker, PBKDF2 trên Cloudflare Workers.

| Finding | Ý nghĩa |
|---|---|
| `password-hash-scheme-invalid` | Scheme không phải `scrypt` hay `pbkdf2`. |
| `password-pbkdf2-iterations-invalid` | Số vòng lặp nằm ngoài khoảng hoặc không phải số nguyên. |
| `password-hash-not-memory-hard` | `pbkdf2` được chọn trên Node/Docker, nơi có sẵn scrypt. |

### TLS trên các chặng nội bộ

`DATABASE_URL` từ trước đã cần `sslmode=require` hoặc chặt hơn ở production. `LUMIBASE_INTERNAL_TLS` mở rộng cùng ý đó sang các chặng còn lại:

| Chặng | Biến | Được tính là TLS |
|---|---|---|
| Role hệ thống của database | `DATABASE_SYSTEM_URL` | `sslmode=require`, `verify-ca` hoặc `verify-full` |
| Redis | `REDIS_URL` | `rediss://` |
| Object storage | `S3_ENDPOINT` | `https://` |
| Search | `MEILISEARCH_HOST` | `https://` |
| Image proxy | `IMGPROXY_URL` | `https://` |

| `LUMIBASE_INTERNAL_TLS` | Hành vi |
|---|---|
| `warn` (mặc định) | CMS khởi động và ghi một cảnh báo cho mỗi chặng không có TLS. |
| `enforce` | CMS từ chối khởi động khi còn chặng nào không có TLS. |
| `off` | Không kiểm tra. Dùng khi bạn chấp nhận một mạng private. |

Chặng chưa cấu hình, hoặc trỏ tới `localhost`, `127.0.0.1` hay `::1`, không bao giờ bị báo. `DATABASE_SSL_MODE=disable` cũng áp dụng cho `DATABASE_SYSTEM_URL`.

Mặc định là `warn` chứ không phải `enforce`, vì các stack Docker Compose và Helm đi kèm chạy những dịch vụ này trong một mạng private không có TLS. Hãy đặt `enforce` khi các dịch vụ là dịch vụ managed hoặc đi qua nhiều host. Các finding của doctor là `internal-tls-plaintext`, `internal-tls-not-enforced` và `internal-tls-invalid`.

## Chữ ký lai

Thuật toán `ed25519+ml-dsa-65` ký bằng Ed25519 **và** ML-DSA-65. Chữ ký chỉ hợp lệ khi cả hai phần đều hợp lệ, nên nó không giả mạo được chừng nào một trong hai thuật toán còn đứng vững.

- **Khoá công khai:** một chuỗi chứa hai khối PEM `PUBLIC KEY`, Ed25519 và ML-DSA-65, theo thứ tự nào cũng được.
- **Chữ ký:** base64 của chữ ký Ed25519 dài 64 byte nối với chữ ký ML-DSA-65 dài 3309 byte.
- **Thông điệp:** cả hai phần ký một tiền tố cố định rồi mới tới thông điệp, nên không thể cắt phần Ed25519 ra để trình như một chữ ký `ed25519` thường.
- **Không hạ cấp:** khoá có khối ML-DSA chỉ nhận chữ ký lai. Chữ ký Ed25519 thường dưới khoá đó bị từ chối (`hybrid-required` với bundle, `BAD_SIGNATURE` với manifest).

CMS cũ hơn tính năng này không đọc được khoá hay chữ ký lai. Hãy công bố khoá lai dưới một **key id mới**, đặt cạnh khoá Ed25519, và chỉ chuyển bên ký khi các instance kiểm chữ ký đã nâng cấp. Thay khoá Ed25519 bằng khoá lai dưới cùng id sẽ thu hồi mọi thứ khoá cũ đã ký.

### Extension

```bash
lumibase-ext keygen --key-id acme-2027 --hybrid
lumibase-ext sign --bundle ./dist/index.mjs --key ./keys/acme-2027.key.pem --key-id acme-2027
lumibase-ext verify --bundle ./dist/index.mjs --pub ./keys/acme-2027.pub.pem
```

`sign` chọn thuật toán theo khoá: khoá lai ghi `"signatureAlg": "ed25519+ml-dsa-65"` vào sidecar. Đăng ký khoá công khai hai khối trong `MARKETPLACE_PUBLIC_KEYS` hoặc bảng publisher-keys y như một khoá Ed25519, và truyền nguyên `signatureAlg` khi publish hoặc cài đặt.

### Release flag

```bash
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v2 --hybrid
node scripts/release-flags/manifest.mjs sign --key ./keys/lumibase-release-v2.private.pem --key-id lumibase-release-v2 --flags content-environments=on
```

Envelope có thêm `"alg": "ed25519+ml-dsa-65"`. Script dùng ML-DSA từ chính module crypto của Node, nên khoá lai cần Node 24.7 trở lên; workflow release đã chạy Node 24. Xem [Release flags](../features/release-flags.md) để biết runbook của kênh phát hành.

## Nhà cung cấp OIDC / JWT

Bộ kiểm JWT chỉ nhận những thuật toán nó liệt kê, nên không có gì tự chuyển sang thuật toán hậu lượng tử.

- **External issuer do bạn cấu hình** hôm nay đã nhận `ML-DSA-44`, `ML-DSA-65` và `ML-DSA-87` trong `algorithms`. CMS chỉ lưu danh sách như vậy khi runtime của nó kiểm được thuật toán (Node 24.7 trở lên); nếu không, nó trả `422 ALGORITHM_UNSUPPORTED_ON_RUNTIME` thay vì lưu một cấu hình sẽ từ chối mọi token. Hãy liệt kê thuật toán mới cạnh thuật toán cũ, ví dụ `["RS256", "ML-DSA-65"]`, trong lúc IdP của bạn rotate khoá, rồi gỡ thuật toán cũ.
- **Nhà cung cấp có danh sách viết cứng** (đăng nhập Google và Apple, Cloudflare Access) chỉ ký bằng RS256 hoặc ES256. Workflow `.github/workflows/pq-jwt-watch.yml` đọc discovery document và bộ khoá của họ hai lần mỗi tháng và mở một issue khi một bên công bố thuật toán hậu lượng tử.

```bash
node scripts/security/watch-pq-jwt-providers.mjs
```

Khi việc theo dõi báo một nhà cung cấp:

1. Xác nhận trong tài liệu của nhà cung cấp rằng ID token được ký bằng thuật toán mới, chứ không chỉ là một khoá vừa được công bố.
2. Kiểm tra rằng mọi runtime LumiBase phát hành đều kiểm được nó (`apps/cms/src/modules/external-auth/pq-support.ts` chứa phép dò).
3. Thêm thuật toán vào allowlist mà báo cáo chỉ ra, giữ thuật toán cổ điển tới khi nhà cung cấp ngừng dùng.
4. Thêm endpoint mới của nhà cung cấp vào `scripts/security/pq-jwt-providers.json` nếu chúng thay đổi.
