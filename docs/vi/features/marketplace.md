---
version: 11
lastUpdated: 2026-12-27T01:31:19.548Z
sourceLang: en
contentHash: 61568f4c636b3be9
codeVerified: 2026-12-27T01:31:19.548Z
codeVerifiedHash: 724cd8b99cbeef52
codeVerifiedClaims: 36
translatedFrom: en
sourceHash: 724cd8b99cbeef52
mtEngine: manual
syncStatus: human-translated
---

# Marketplace cho Extensions

LumiBase Marketplace cho phép publish và install extension đã được **ký số** (signed bundle). Bundle bị verify bằng SHA-256 + ed25519/RSA-PSS qua WebCrypto trước khi mount.

## Tables

`extensions` (xem `data-model.md` mục 7) có thêm các cột marketplace từ POST-GA5:

| Column | Mục đích |
|--------|----------|
| `signature` | Detached signature (base64) trên SHA-256 của bundle |
| `signatureAlg` | Algorithm: `ed25519`, `ed25519+ml-dsa-65` (lai, xem [Hybrid signatures](#hybrid-signatures-post-quantum)) hoặc `rsa-pss-sha256` (được nhận diện nhưng verify luôn trả `unsupported-alg`) |
| `publisherKeyId` | Key ID dùng để sign — lookup vào registry |
| `publisher` | Tên organization/author |
| `marketplaceSlug` | Slug để build public detail URL |
| `publishedAt` | Null khi chưa publish |
| `bundleSha256` | SHA-256 hex của bundle để verify integrity |
| `downloadCount` | Tổng số lượt tải package (tăng qua `/download`) |
| `submissionStatus` | Trạng thái community submission: `pending` / `approved` / `rejected` (null = không phải submission) |
| `submittedBy` | User đã gửi extension qua luồng community |
| `isOfficial` | Cờ official do **server suy ra**: chỉ true khi tên nằm trong namespace `lumibase-` **và** bundle verify được với một key có cờ `official`. Không bao giờ lấy từ client hay manifest |
| `autoInstall` | Tự động cài khi setup bootstrap / reconcile lúc tạo site |
| `enabledByDefault` | Giá trị `enabled` ban đầu lúc cài (admin có thể tắt sau) |
| `verifiedAt` | Thời điểm verify chữ ký thành công gần nhất (điều khiển badge) |

`extension_votes` ghi lại lượt upvote trên marketplace — mỗi `(userId, marketplaceSlug)` một dòng, được đảm bảo bằng unique index nên vote là idempotent. Vote được khoá theo slug nên vẫn giữ nguyên khi lên version.

| Column | Mục đích |
|--------|----------|
| `marketplaceSlug` | Listing được vote |
| `userId` | Người vote (FK → `users`, cascade delete) |
| `createdAt` | Thời điểm vote |

## Public keys registry

Public keys được khai báo trong env var `MARKETPLACE_PUBLIC_KEYS` dưới dạng JSON map:

```json
{
  "lumibase-official-2025": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----",
  "vendor-acme-2025-01":     "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
}
```

Env map được parse lại mỗi lần resolve key, không cache lâu dài (có thể rotate qua env update + redeploy).

Ngoài env, key còn được đăng ký trong bảng `lumibase_publisher_keys` (`keyId` duy nhất, `publicKeyPem`, `publisher`, `official`, `revoked`). Khi resolve một `publisherKeyId`, dòng trong DB được ưu tiên hơn env, nên một env var bị sửa không thể đánh dấu key là official hay gỡ revoke cho nó. Key chỉ có trong env luôn được coi là third-party (`official: false`, `revoked: false`); key đã revoke luôn verify thất bại. Key official của LumiBase được seed vào bảng này lúc setup.

Implementation: `apps/cms/src/services/extension-verifier.ts`.

### Hybrid signatures (post-quantum)

Một publisher key có thể là **key lai** (ADR-017): `publicKeyPem` chứa hai block `PUBLIC KEY` trong cùng một chuỗi, một Ed25519 và một ML-DSA-65 (FIPS 204). Bundle ký bằng key lai mang `signatureAlg` là `ed25519+ml-dsa-65` và `signature` có dạng `<base64 Ed25519>.<base64 ML-DSA-65>`; cả hai nửa đều ký trên bytes thô của bundle và bundle chỉ verify khi **cả hai** đều đúng.

```bash
lumibase-ext keygen --key-id vendor-acme-2027-01 --hybrid
lumibase-ext sign --bundle ./dist/index.mjs --key ./keys/vendor-acme-2027-01.key.pem --key-id vendor-acme-2027-01
```

`sign` tự chọn thuật toán theo file key. Thuật toán phải khớp với key: key lai chỉ verify chữ ký `ed25519+ml-dsa-65`, và key chỉ có Ed25519 chỉ verify `ed25519` — lệch nhau trả `unsupported-alg`. Nhờ vậy không thể cắt nửa ML-DSA-65 rồi gắn lại nhãn `ed25519`. Chuyển một publisher sang chữ ký lai nghĩa là đăng ký một `keyId` mới và ký lại bundle; key Ed25519 cũ vẫn dùng được cho tới khi bị revoke.

Chữ ký lai dài khoảng 4,5 nghìn ký tự base64 và key công khai lai khoảng 2,8 nghìn; cả hai vẫn nằm trong các cột text hiện có. Implementation: `packages/contracts/src/extensions/hybrid.ts`.

## API endpoints

```
GET    /api/v1/marketplace/extensions              List published extensions
GET    /api/v1/marketplace/extensions/:slug        Detail (kèm signature)
GET    /api/v1/marketplace/extensions/:slug/download   Tải package (302 → bundle; ?redirect=0 → JSON)
POST   /api/v1/marketplace/extensions/:slug/install    Install vào site hiện tại
GET    /api/v1/marketplace/updates                 Bản cập nhật cho các extension đã cài trên site hiện tại
POST   /api/v1/marketplace/extensions/:slug/vote       Upvote (cần auth; idempotent)
DELETE /api/v1/marketplace/extensions/:slug/vote       Bỏ upvote (cần auth)
POST   /api/v1/marketplace/publish                 Publish một extension đã upload (đã ký)
POST   /api/v1/marketplace/submit                  Gửi extension từ cộng đồng để duyệt (cần auth)
GET    /api/v1/marketplace/submissions?status=&published=&page=&perPage=   Danh sách submission để kiểm duyệt (extensions:configure)
POST   /api/v1/marketplace/submissions/:id/review  Duyệt / từ chối một submission (extensions:configure)
```

Implementation: `apps/cms/src/routes/marketplace.ts`.

Catalog projection thêm ba field suy ra bên cạnh các field public ổn định:
`verified` (true khi listing có `verifiedAt` — chỉ được ghi sau khi verify chữ ký
thật lúc publish/install — hoặc `isOfficial`; với các dòng cũ publish trước khi có
bước ghi nhận này thì fallback về việc có đủ signature + publisher key id + hash
integrity — field này điều khiển badge "Verified" và đường install tin cậy),
`voteCount`, và `hasVoted` (cho caller đã xác thực). `totalDownloads` giờ phản ánh
`downloadCount`.

## Download

`GET /extensions/:slug/download` tăng `downloadCount` trên version publish mới nhất
và mặc định trả `302` redirect tới `bundleUrl` đã ký, để bundle lớn không bao giờ đi
qua Worker. Client lập trình truyền `?redirect=0` để nhận metadata của bundle (URL,
hash, signature, key id, số lượt mới) dưới dạng JSON.

## Voting

Mọi user đã xác thực đều có thể upvote một listing. `POST …/vote` insert một dòng với
`ON CONFLICT DO NOTHING` dựa trên unique index `(userId, marketplaceSlug)`, nên vote
lặp lại không có tác dụng; `DELETE …/vote` rút lại vote. Cả hai đều trả về
`{ voteCount, hasVoted }` mới nhất.

## Community submissions

`POST /submit` cho phép mọi user đã xác thực đề xuất một extension cho catalog công
khai. Endpoint validate payload (name, `version` theo SemVer, `type`, slug, bundle
URL, description/publisher/repo/capabilities tùy chọn), từ chối slug đã đang live
trong catalog (`409 SLUG_TAKEN`), và tạo một dòng **global, chưa publish**
(`siteId = null`, `publishedAt = null`) với `submissionStatus = 'pending'` và
`submittedBy = <user>`. Vì chưa publish nên nó không bao giờ xuất hiện trong catalog
công khai cho tới khi moderator duyệt (`/submissions/:id/review`) **và** một bundle
đã ký được publish qua `/publish`. Các endpoint kiểm duyệt yêu cầu permission
`extensions:configure`.

Giới hạn của `/submit`: slug tối đa 100 ký tự, `bundleUrl` và `repositoryUrl` tối đa
2048 ký tự, tối đa 50 capability, mỗi capability tối đa 100 ký tự.

Quy tắc của `/submit` về slug và số lượng (kiểm tra và ghi trong một transaction, có khoá theo tài khoản và theo slug):

- Slug đã publish chỉ nhận submission từ tài khoản đã submit phiên bản đang publish (phiên bản tiếp theo của chính họ); tài khoản khác nhận `409 SLUG_TAKEN`.
- Slug chưa publish mà tài khoản khác đang có submission `pending` hoặc `approved`: `409 SLUG_TAKEN`. Submission bị từ chối thì slug được dùng lại.
- Mỗi tài khoản có một dòng chưa publish cho mỗi slug: submit lại slug đó sẽ thay dòng cũ (kể cả dòng đã `approved` hoặc `rejected`), đưa nó về `pending`, và trả về `200` thay cho `201`.
- Mỗi tài khoản có tối đa 10 submission chưa publish ở trạng thái `pending` hoặc `approved`; submission tiếp theo trả về `429 SUBMISSION_LIMIT` cho tới khi một submission được publish hoặc bị từ chối.
- Mỗi tài khoản giữ 20 submission `rejected` mới nhất; các dòng cũ hơn bị xoá ở lần submit kế tiếp.

`GET /submissions` trả về từng trang, mới nhất trước: `status` là `pending` (mặc
định), `approved` hoặc `rejected` (giá trị khác trả về `400`); `published=false` chỉ
lấy dòng chưa publish, `published=true` chỉ lấy dòng đã publish; `page` bắt đầu từ 1 (tối đa 10000),
`perPage` mặc định 50, tối đa 100. Response có `meta` gồm `page`, `perPage`, `total`
và `totalPages`.

## Verification flow

Khi `POST /install`:

1. Fetch bundle từ `bundleUrl` (R2/S3/external).
2. Recompute SHA-256 → so sánh với `bundleSha256`.
3. Lookup `publisherKeyId` trong `lumibase_publisher_keys`, rồi tới `MARKETPLACE_PUBLIC_KEYS` (xem [Public keys registry](#public-keys-registry)).
4. Verify `signature` qua `crypto.subtle.verify(algorithm, key, signatureBytes, sha256Bytes)`.
5. Nếu thất bại → reject install, không mount: `400 SIGNATURE_INVALID` kèm lý do, hoặc `400 BUNDLE_UNAVAILABLE` khi không tải được bundle, nên chữ ký chưa hề được kiểm tra (thử lại sau).
6. Nếu thành công → ghi extension vào DB cho `siteId` hiện tại với `enabled: false` mặc định, admin enable thủ công.

Bản được cài là phiên bản đã publish mới nhất của slug. Mỗi site chỉ có một bản của một extension: cài lần thứ hai trả về `409 ALREADY_INSTALLED`. Unique index `extensions_site_marketplace_slug_uq` trên `(site_id, marketplace_slug)` (migration `0096`) bảo đảm điều này cả khi hai lần cài chạy cùng lúc.

Migration `0096` thêm index trước. Nếu không có bản cài trùng thì nó dừng ở đó. Nếu có, nó xoá các bản trùng rồi thêm index. Sao lưu database trước khi chạy. Với mỗi site và slug, một bản được giữ lại, là bản đứng đầu theo thứ tự:

1. Bản đang bật trước bản đang tắt.
2. Version, đọc theo dạng `[v]MAJOR.MINOR.PATCH[-prerelease][+build]`: version đúng dạng này trước version không đúng dạng (ví dụ `latest`, `3.1` hoặc chuỗi rỗng); rồi `MAJOR`, `MINOR`, `PATCH` lớn hơn (so sánh theo số); rồi bản release trước bản pre-release có cùng ba số. Chữ `v` ở đầu và phần `+build` bị bỏ qua.
3. Bản mới nhất theo `created_at`. Bước này cũng quyết định giữa hai bản pre-release cùng ba số và giữa các version không đúng dạng.
4. `id` lớn nhất.

Bản được giữ lại giữ nguyên capability đã cấp của chính nó; capability đã cấp cho các bản bị xoá không được chuyển sang, hãy cấp lại nếu cần. Không dòng nào bị mất:

- Mỗi dòng extension bị xoá được chép nguyên vẹn (cột `row`, kiểu jsonb) vào bảng `lumibase_extensions_dedupe_0096` cùng `kept_id` (bản được giữ lại) và `removed_at`.
- Dòng `lumibase_agent_tools` của bản bị xoá: với mỗi tên tool mà bản được giữ lại chưa có, dòng mới nhất được chuyển sang bản được giữ lại. Mọi dòng khác được chuyển vào bảng `lumibase_agent_tools_dedupe_0096` (cột `row`), để định nghĩa tool của bản được giữ lại vẫn là định nghĩa có hiệu lực.

Hai bảng này chỉ được tạo khi có dòng để chép, chỉ owner của database và role `BYPASSRLS` đọc được, và có thể drop sau khi đã xem.

Migration chạy được với owner không phải superuser khi `lumibase_extensions` đang `FORCE ROW LEVEL SECURITY`: chỉ trong trường hợp đó, và chỉ khi có bản trùng, nó bỏ `FORCE` trong transaction của mình rồi đặt lại, và giữ khoá `ACCESS EXCLUSIVE` trên bảng cho tới khi lượt migration commit. Migration chờ khoá tối đa 30 giây; nếu bảng đang bận, nó dừng với một lỗi nêu rõ lý do và không thay đổi gì, hãy chạy lại.

## Publish flow

`POST /publish` yêu cầu:

- Bundle đã upload (URL trong R2/S3).
- SHA-256 hex chính xác.
- Signature + `publisherKeyId`.
- Slug duy nhất + `publisher` info.

Slug của `/publish` là slug của dòng được publish: nếu dòng đã có `marketplaceSlug` mà request gửi slug khác, `/publish` trả về `409 SLUG_MISMATCH`. Slug bắt đầu bằng `lumibase-` cần chữ ký official, giống như tên bắt đầu bằng `lumibase-`.

Slug thuộc về publisher đã publish nó. Khi slug đã có phiên bản được publish, `/publish` trả về `409 SLUG_TAKEN` trừ khi phiên bản mới đến từ cùng publisher:

- Các phiên bản đã publish có chữ ký đã verify: chữ ký mới cũng phải verify, và đến từ cùng `publisherKeyId`, hoặc từ tài khoản đã submit một phiên bản đang publish (đổi key, kể cả key chỉ khai báo trong `MARKETPLACE_PUBLIC_KEYS`), hoặc từ một key chưa bị revoke có cùng `publisher` trong `lumibase_publisher_keys`.
- Các phiên bản đã publish chưa từng được verify (chỉ có khi `LUMIBASE_EXT_SIGNATURE_POLICY=warn`): dòng được publish phải có cùng `submittedBy`.
- Dòng không có `submittedBy` (được ghi thẳng vào DB) chỉ publish được dưới một slug đang có chủ bằng key của chủ.

Việc kiểm tra và ghi chạy trong một transaction có khoá theo slug, nên hai dòng không thể cùng lúc nhận một slug còn trống.

Chỉ moderator có permission `extensions:configure` được phép — cùng guard với `/submissions/:id/review`, vì publish ghi vào catalog global dùng chung cho mọi tenant.

Trong Studio, hộp thoại **Publish extension** liệt kê các submission đã duyệt mà chưa publish (đọc tối đa 1000 dòng), và điền sẵn slug, publisher cùng SHA-256 đã gửi. Khi không có submission nào, ô chọn bị khoá với mục "No item" và có hướng dẫn bên dưới. Studio chưa có màn hình duyệt submission; hãy duyệt bằng `/submissions/:id/review`.

## Roadmap

- [x] Trình duyệt marketplace trong Studio UI (duyệt + cài 1-click).
- [x] Versioning + thông báo auto-update.
- [x] Trang marketplace công khai (apps/marketplace) dùng catalog API thật.
- [x] Chia sẻ doanh thu cho extension thương mại: ra mắt theo hướng **Free-first**; phần checkout/payout được theo dõi trong một backlog thương mại riêng.

## Public marketplace launch

`apps/marketplace` là một Next.js static export deploy lên Cloudflare Pages. Nó đọc dữ liệu catalog từ CMS qua:

```
GET /api/v1/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/marketplace/extensions/:slug
```

Response của catalog công khai được projection từ `extensions.manifest.marketplace` trước, rồi fallback về dòng `extensions` hiện có. Các field public ổn định gồm `slug`, `name`, `description`, `readme`, `category`, `tags`, `publisherName`, `latestVersion`, `publishedAt`, `updatedAt`, `licenseType`, `repositoryUrl` và `documentationUrl`. Các field cũ (`marketplaceSlug`, `publisher`, `version`, `type`) được giữ lại để tương thích với Studio.

Checklist ra mắt:

- Đặt `NEXT_PUBLIC_USE_REAL_API=true`.
- Đặt `NEXT_PUBLIC_CMS_API_URL` là URL CMS production.
- Build bằng `pnpm marketplace:build`.
- Deploy bằng `pnpm marketplace:deploy` hoặc Cloudflare Pages với `apps/marketplace/out`.
- Smoke test `/`, `/extensions/`, `/categories/seo/` và `/extensions/<slug>/`.
- Seed metadata của listing trong `manifest.marketplace` nếu các dòng production thiếu dữ liệu description/category/tags/license/link.

## Revenue sharing status

Marketplace lúc ra mắt theo hướng free-first. Ở giai đoạn này LumiBase không xử lý checkout cho extension trả phí, license entitlement, payout, hoàn tiền hay thuế.

Backlog cho extension thương mại:

- Các field giá cho listing extension.
- Tài khoản publisher và hồ sơ payout.
- Commission mặc định của nền tảng theo phần trăm.
- License entitlement khi cài extension trả phí.
- Tích hợp nhà cung cấp checkout.
- Revenue ledger, vòng đời payout và vòng đời hoàn tiền.

## Cấu trúc Phiên bản & Thông báo Cập nhật (Versioning & Auto-update)

### 1. Mô hình Phiên bản (Versioning Model)
Để hỗ trợ nhiều phiên bản của một tiện ích mở rộng trong hệ thống:
* **Định danh Tiện ích (Identity):** `marketplaceSlug` đại diện cho định danh duy nhất của tiện ích mở rộng trên Marketplace (ví dụ: `custom-analytics`).
* **Phiên bản (SemVer):** Cột `version` tuân thủ chuẩn Semantic Versioning (ví dụ: `1.0.0`, `1.1.0`).
* **Global Extensions (Marketplace Registry):** Các hàng có `siteId IS NULL` lưu trữ các phiên bản được xuất bản trên Marketplace. Một tiện ích có thể có nhiều hàng global đại diện cho các phiên bản khác nhau. Phiên bản mới nhất được xác định là phiên bản có số SemVer cao nhất có `publishedAt IS NOT NULL`.
* **Installed Extensions (Tenant):** Khi cài đặt, phiên bản cụ thể được sao chép vào site của tenant (`siteId = activeSiteId`). Tại một thời điểm, một site chỉ có tối đa một phiên bản hoạt động của tiện ích đó.

### 2. Luồng Kiểm tra Cập nhật (Update Check Flow)
Hệ thống cung cấp một API kiểm tra cập nhật khả dụng cho các tiện ích đã cài đặt trên site:

```
GET /api/v1/marketplace/updates
```

**Thuật toán xử lý:**
1. Lấy danh sách các tiện ích đã cài đặt trên site hiện tại từ bảng `extensions` (các hàng có `siteId = activeSiteId`).
2. Với mỗi tiện ích đã cài đặt, truy vấn bảng `extensions` các hàng global (`siteId IS NULL`) có cùng `marketplaceSlug`.
3. Lọc ra các phiên bản global được xuất bản (`publishedAt IS NOT NULL`) có số phiên bản lớn hơn phiên bản hiện tại.
4. Trả về danh sách các tiện ích có bản cập nhật mới nhất, bao gồm `version`, `bundleUrl`, và `manifest` mới.

### 3. Thông báo tự động (Auto-update Notifications)
* **Kích hoạt (Trigger):** Khi gọi `POST /api/v1/marketplace/publish` để xuất bản một phiên bản tiện ích mới thành công.
* **Bộ điều phối (Dispatcher):** Hệ thống quét toàn bộ các site đang cài đặt tiện ích đó ở phiên bản cũ hơn.
* **Kênh thông báo:** Gửi thông báo bảo mật loại `marketplace.extension.update_available` vào hòm thư nội bộ của các quản trị viên site (inbox notification) và kích hoạt webhook thông báo.
