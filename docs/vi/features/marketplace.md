---
version: 11
lastUpdated: 2026-12-04T02:03:40.570Z
sourceLang: vi
contentHash: 4e5a2db27f955e12
codeVerified: 2026-12-04T02:03:40.570Z
codeVerifiedHash: 4e5a2db27f955e12
codeVerifiedClaims: 96
---

# Marketplace cho Extensions

LumiBase Marketplace cho phép publish và install extension đã được **ký số** (signed bundle). Bundle bị verify bằng SHA-256 + ed25519/RSA-PSS qua WebCrypto trước khi mount.

## Tables

`extensions` (xem `data-model.md` mục 7) có thêm các cột marketplace từ POST-GA5:

| Column | Mục đích |
|--------|----------|
| `signature` | Detached signature (base64) trên SHA-256 của bundle |
| `signatureAlg` | Algorithm: `ed25519` hoặc `rsa-pss-sha256` |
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
GET    /api/v1/marketplace/submissions?status=     Danh sách submission để kiểm duyệt (extensions:configure)
POST   /api/v1/marketplace/submissions/:id/review  Duyệt / từ chối một submission (extensions:configure)
GET    /api/v1/public/marketplace/extensions[/:slug[/download]]  Catalog công khai ẩn danh (opt-in; xem Public catalog API)
```

Implementation: `apps/cms/src/routes/marketplace.ts`.

Catalog projection thêm ba field suy ra bên cạnh các field public ổn định:
`verified` (true chỉ khi listing có `verifiedAt` — chỉ được ghi sau khi verify chữ
ký thật thành công lúc publish/install — hoặc `isOfficial`; việc dòng có đủ
signature + publisher key id + hash **không** đủ, vì publish dưới
`LUMIBASE_EXT_SIGNATURE_POLICY=warn` giữ các field đó dù verify thất bại, nên dòng
cũ không có `verifiedAt` hiển thị chưa verify cho tới khi publish lại — field này
điều khiển badge "Verified" và đường install tin cậy),
`voteCount`, và `hasVoted` (cho caller đã xác thực). `totalDownloads` giờ phản ánh
`downloadCount`.

## Download

`GET /extensions/:slug/download` tăng `downloadCount` trên version publish mới nhất
và mặc định trả `302` redirect tới `bundleUrl` đã ký, để bundle lớn không bao giờ đi
qua Worker. Client lập trình truyền `?redirect=0` để nhận metadata của bundle (URL,
hash, signature, key id, số lượt mới) dưới dạng JSON. Chỉ redirect tới URL
`https:`; dòng cũ có `bundleUrl` khác → `409 BUNDLE_URL_NOT_HTTPS`.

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

## Verification flow

Khi `POST /install` (và mọi đường cài đặt khác — xem bên dưới):

1. Tải bundle từ `bundleUrl` qua bộ tải đã gia cố (xem [Tải bundle an toàn](#tải-bundle-an-toàn)).
2. Tính lại SHA-256 → so sánh với `bundleSha256` của **dòng đã publish**. Khác → `409 BUNDLE_DIGEST_MISMATCH`.
3. Lookup `publisherKeyId` trong `lumibase_publisher_keys`, rồi tới `MARKETPLACE_PUBLIC_KEYS` (xem [Public keys registry](#public-keys-registry)).
4. Verify `signature` qua `crypto.subtle.verify(algorithm, key, signatureBytes, sha256Bytes)`.
5. Nếu thất bại → reject install, không mount, không ghi dòng cài cho site.
6. Nếu thành công → ghi extension vào DB cho `siteId` hiện tại với `enabled: false` mặc định, admin enable thủ công.

Việc kiểm lại hash + chữ ký đối chiếu với dòng đã publish (#647) chạy **tại thời điểm cài**, không chỉ lúc publish, ở mọi đường:
`POST /marketplace/extensions/:slug/install`, `POST /extensions` (CRUD chung), reconciler tự cài extension official, và khi admin bật `enabled=true` cho một extension đang tắt. Sandbox cũng tải bundle qua cùng bộ tải khi load.

Lỗi bundle (tải bị từ chối, hoặc hash khác bản publish) **luôn** chặn cài, kể cả khi `LUMIBASE_EXT_SIGNATURE_POLICY=warn` — `warn` chỉ nới lỏng chữ ký bị thiếu, không bao giờ nới lỏng một bundle không phải bản đã publish.

### Tải bundle an toàn

`bundleUrl` là URL ngoài do publisher kiểm soát, nên mỗi lần CMS tải bundle đều đi qua cùng một hàm (`apps/cms/src/services/bundle-fetch.ts`):

| Kiểm tra | Quy tắc | Mã lỗi |
|----------|---------|--------|
| Scheme | Chỉ `https:`, cổng 443, không có userinfo trong URL | `400 BUNDLE_URL_NOT_HTTPS` / `400 BUNDLE_URL_INVALID` |
| Host allowlist | Nếu đặt `LUMIBASE_EXT_BUNDLE_HOSTS`, URL đầu **và mọi bước redirect** phải khớp (`host` hoặc `*.suffix`) | `400 BUNDLE_HOST_NOT_ALLOWED` |
| SSRF | IP literal và mọi địa chỉ mà tên miền phân giải ra phải là public unicast: chặn loopback, RFC 1918, link-local, CGNAT, metadata (`169.254.169.254`, `100.100.100.200`), ULA/link-local IPv6, IPv4-mapped/NAT64/6to4 trỏ vào dải private, `localhost`, `*.internal`, `*.local`, tên một nhãn | `400 BUNDLE_SSRF_BLOCKED` |
| Redirect | Tự theo (`redirect: 'manual'`), tối đa 3 bước, mỗi bước kiểm lại toàn bộ; hạ cấp HTTPS → HTTP bị chặn | `502 BUNDLE_TOO_MANY_REDIRECTS` |
| Thời gian | Một deadline cho cả lượt tải (mọi bước + body), mặc định 10 s (`LUMIBASE_EXT_BUNDLE_TIMEOUT_MS`) | `504 BUNDLE_TIMEOUT` |
| Kích thước | Mặc định 5 MB (`LUMIBASE_EXT_BUNDLE_MAX_BYTES`, trần 25 MB). `Content-Length` lớn hơn → từ chối trước khi đọc; body được đọc theo stream và huỷ ngay khi vượt, không bao giờ đọc hết vào bộ nhớ Worker | `413 BUNDLE_TOO_LARGE` |
| Content-Type | `application/javascript`, `text/javascript` hoặc `application/octet-stream` | `415 BUNDLE_CONTENT_TYPE` |
| Archive | Bundle là một ES module duy nhất; không có đường giải nén nào trong LumiBase. Bytes là zip/gzip/tar/xz/zstd/7z/rar/bzip2 bị từ chối, nên path traversal, symlink và zip bomb không thể xảy ra | `415 BUNDLE_ARCHIVE_REFUSED` |
| Host sập | Lỗi mạng/DNS, hoặc host trả status khác 2xx | `502 BUNDLE_UNREACHABLE` / `502 BUNDLE_UPSTREAM_STATUS` |

Trên Node/Docker, `serve.ts` đăng ký một transport ghim kết nối: `lookup` của socket tự phân giải tên và chỉ trao cho socket địa chỉ public, nên một câu trả lời DNS-rebinding (TTL 0: public lúc kiểm, private lúc kết nối) cũng bị chặn (`BUNDLE_SSRF_BLOCKED`). Transport này yêu cầu `Accept-Encoding: identity` và từ chối body đã nén (`415 BUNDLE_CONTENT_ENCODING`). Khi đặt `HTTPS_PROXY`, proxy là điểm kết nối và là lớp kiểm soát egress, nên CMS giữ `fetch` (kiểm tra DNS trước khi kết nối vẫn chạy). Trên Workers dùng `fetch` của runtime (Workers không có module DNS và không có đường tới mạng private của bạn); giới hạn kích thước tính trên bytes đã giải nén nên compression bomb vẫn bị cắt.

### Integrity failure

Khi bytes tại `bundleUrl` không còn khớp `bundleSha256` của dòng đã publish (bundle bị thay sau khi publish), lượt cài bị từ chối với `409 BUNDLE_DIGEST_MISMATCH` và dòng publish được đóng dấu `integrity_failed_at` (migration `0059`). Dòng có dấu bị ẩn khỏi catalog (kể cả catalog công khai) và không cài được nữa; nếu listing còn version cũ hợp lệ thì version đó trở thành latest. CMS ghi một dòng log `[marketplace] integrity failure: <name>@<version> …` để cảnh báo dựa trên log.

Gỡ dấu là quyết định của moderator sau khi điều tra (`UPDATE lumibase_extensions SET integrity_failed_at = NULL WHERE id = '<id>';`). Thông thường bundle sửa được phát hành dưới version mới — version đã publish là bất biến, publish lại cùng version với bytes khác vẫn là `409 VERSION_IMMUTABLE`.

Nên dùng URL bất biến cho `bundleUrl`: asset của GitHub Release theo tag, hoặc object R2/S3 có version hay hash trong đường dẫn. URL trỏ tới branch (`main`) hay `latest` có thể đổi nội dung bất cứ lúc nào và sẽ làm listing bị đóng dấu. GitHub Release redirect sang `objects.githubusercontent.com` / `release-assets.githubusercontent.com`; khi dùng `LUMIBASE_EXT_BUNDLE_HOSTS` hãy liệt kê cả các host đó.

## Publish flow

`POST /publish` ghi catalog global dưới dạng **một dòng cho mỗi `(marketplaceSlug, version)`** (`siteId IS NULL`) — publish version mới không ghi đè version cũ. Endpoint nhận hai dạng body:

- **Package** (CLI/CI, kể cả extension official `lumibase-*`): `name`, `version` (SemVer), `type`, `marketplaceSlug`, `publisher`, `bundleUrl` (chỉ `https://`), `bundleSha256`, `signature`, `signatureAlg`, `publisherKeyId`, và tuỳ chọn `capabilities`, `manifest.marketplace{description, category, tags, licenseType, repositoryUrl, documentationUrl, readme, pricing}`. Toàn bộ `manifest` khi serialize tối đa 128 000 ký tự. Tạo dòng mới → `201`.
- **Submission đã duyệt**: `extensionId` + các field chữ ký; publish dòng submission có sẵn → `200`.

Quy tắc:

- Chữ ký được verify bằng `ExtensionVerifierService.verifyByMetadata` **trước** mọi thao tác ghi; `isOfficial` và `verifiedAt` do server suy ra, không bao giờ lấy từ client.
- Một version đã publish là **bất biến**: cùng `(slug, version)` + cùng `bundleSha256` → `200` idempotent (không ghi gì); khác hash → `409 VERSION_IMMUTABLE` (sửa = bump version). Partial unique index `extensions_published_slug_version_unique` (migration `0058`) giữ quy tắc này khi hai request publish chạy đồng thời; nếu cuộc đua đó rơi vào đường publish submission, unique violation cũng trả `409 VERSION_IMMUTABLE` (không phải `500`).
- Số version không bao giờ được dùng lại: dòng global đã từng được ký để publish (`signature` có giá trị) vẫn giữ `(slug, version)` và quyền sở hữu slug kể cả khi `published_at` bị xoá về `NULL` (tombstone), nên không thể publish lại cùng version với bytes khác để trỏ một pin `bundleSha256` sang bundle khác. `/submit` cũng từ chối slug như vậy (`409 SLUG_TAKEN`).
- `bundleUrl` phải là `https://` (publish và `/submit`); `javascript:`, `file:`, `data:` và `http:` → `400 VALIDATION`. Submission cũ có URL không phải HTTPS không publish được.
- Publish version thấp hơn latest (patch cho major cũ) được phép và không đổi `latestVersion`.
- `lumibase-*` (tên hoặc slug) bắt buộc ký bằng key `official` → nếu không: `400 RESERVED_NAMESPACE`. Key `revoked` hoặc chữ ký sai → `400 SIGNATURE_INVALID`.
- Submission `pending`/`rejected` → `409 NOT_APPROVED`.
- Slug đã có version publish bởi publisher khác → `403 SLUG_OWNED`. Định danh publisher là `publisher` của signing key trong registry (`lumibase_publisher_keys`), nên xoay key trong cùng publisher vẫn giữ slug. Key chỉ có ở env (`MARKETPLACE_PUBLIC_KEYS`) không mang publisher riêng và do operator của instance cài, nên mọi key env dùng chung **một** định danh `operator`: xoay key env vẫn giữ slug, nhưng hai publisher cùng được cấp key env không thể chặn nhau — hãy cấp key registry cho publisher bên thứ ba. Dòng cũ không có key so sánh text `publisher` (trim, không phân biệt hoa thường). Kiểm tra này chạy trước bước verify chữ ký; `403` chỉ cho biết slug tồn tại, điều mà chính catalog đã liệt kê. Từ #649, quyền sở hữu tường minh được ưu tiên: slug đã được publisher claim (`lumibase_marketplace_slugs`), hoặc slug chưa publish nằm trong namespace đã verify của một publisher, chỉ nhận key đã đăng ký cho đúng publisher đó — kể cả khi người gọi là moderator (xem [Publisher self-service](#publisher-self-service)).
- `latestVersion` = SemVer stable cao nhất; prerelease (`1.1.0-rc.1`) chỉ là latest khi listing chỉ có prerelease. `versions[]` liệt kê `{ id, version, publishedAt, sha256 }` của mọi version, mới nhất trước.
- Prerelease không bao giờ gửi thông báo cập nhật và không xuất hiện trong `/updates`.

Chỉ moderator có permission `extensions:configure` được phép (thiếu → `403 FORBIDDEN`) — cùng guard với `/submissions/:id/review`, vì publish ghi vào catalog global dùng chung cho mọi tenant. Ngoại lệ duy nhất (#649): owner/admin của một publisher publish **package** lên slug mà publisher đó đã claim, ký bằng key đã đăng ký cho publisher đó; lần publish này được audit (`marketplace_publisher_version_published`). Publish submission (`extensionId`) vẫn chỉ dành cho moderator.

## Vòng đời version (yank, unpublish, deprecate)

Ba thao tác của publisher (#646) thay đổi trạng thái listing mà **không** làm hỏng site đã cài:

```
POST /api/v1/marketplace/extensions/:slug/versions/:version/yank   { reason, disableInstalled? }
POST /api/v1/marketplace/extensions/:slug/unpublish
POST /api/v1/marketplace/extensions/:slug/deprecate                { message, replacedBy? } | { clear: true }
```

Implementation: `apps/cms/src/routes/marketplace-lifecycle.ts`, `apps/cms/src/services/marketplace-lifecycle.ts`. Migration `0059` thêm `yanked_at`, `yanked_reason`, `unpublished_at`, `deprecated`.

- **Bất biến & không tái dùng số version:** yank/unpublish chỉ đặt cờ, dòng vẫn giữ `published_at`, nên `(slug, version)` đã dùng không bao giờ được publish lại (`409 VERSION_YANKED` kể cả cùng hash) và slug vẫn thuộc chủ cũ. Listing đã unpublish không nhận version mới (`409 LISTING_UNPUBLISHED`).
- **Yank** ẩn *một* version khỏi catalog (authenticated + public), `/updates`, install mới và reconciler official. `latestVersion` được tính lại từ các version còn lại; hết version → listing biến mất khỏi catalog (`listingState: "unlisted"`). Yank lặp lại là idempotent và không ghi đè lý do đầu. Download count/vote giữ theo slug.
- **Site đã cài vẫn chạy:** admin mỗi site nhận thông báo "version đã bị gỡ, nâng cấp lên X"; `GET /marketplace/updates` trả thêm `yanked: { reason, yankedAt }` và `latestVersion` = version cao nhất còn published (`null` nếu không còn). `disableInstalled: true` (yank vì lỗi bảo mật) ép `enabled=false` ở mọi site đang chạy version đó và ghi vào audit.
- **Unpublish** ẩn cả listing, chỉ trong `MARKETPLACE_UNPUBLISH_WINDOW_HOURS` (mặc định 72h) kể từ lần publish đầu tiên; sau đó → `409 UNPUBLISH_WINDOW_EXPIRED` và phải yank từng version.
- **Deprecate** gắn `deprecated: { since, message, replacedBy? }` lên mọi dòng của slug; catalog trả field `deprecated` để Studio/FE cảnh báo (manifest `marketplace.deprecated` cũng được đọc, cột ưu tiên hơn). `clear: true` gỡ cảnh báo.
- **Chỉ chủ slug mới đổi được trạng thái:** cần `extensions:configure` (hoặc, từ #649, là owner/admin của publisher đã claim slug và ký bằng key của publisher đó) **và** một *chứng minh chủ sở hữu* — chữ ký Ed25519 của key thuộc publisher đang sở hữu slug (cùng quy tắc định danh như `SLUG_OWNED`; `lumibase-*` cần key official) trên thông điệp UTF-8 `lumibase-marketplace-action/v1\n<yank|unpublish|deprecate>\n<slug>\n<version or *>\n<issuedAt ISO>`. Body mang `publisherKeyId`, `signature`, `issuedAt` (lệch tối đa 5 phút). Lỗi: `400 PROOF_EXPIRED`, `403 PROOF_INVALID`, `403 NOT_SLUG_OWNER`, `404 NOT_FOUND`.
- **Audit:** `marketplace_version_yanked`, `marketplace_listing_unpublished`, `marketplace_listing_deprecated`, `marketplace_listing_undeprecated` (id uuidv7, kèm slug/version/lý do/key).

## Publisher self-service

Publisher bên thứ ba tự quản lý khoá ký, namespace và slug của mình qua API (#649), không cần sửa env hay SQL. Triển khai: `apps/cms/src/routes/marketplace-publishers.ts`, `apps/cms/src/services/marketplace-publishers.ts`, `apps/cms/src/services/publisher-ownership.ts`. Migration `0061` thêm các bảng `lumibase_publishers`, `lumibase_publisher_members`, `lumibase_publisher_namespaces`, `lumibase_marketplace_slugs` và các cột `publisher_id`, `created_by`, `revoked_at`, `revoked_reason` cho `lumibase_publisher_keys`.

Catalog là global (`site_id IS NULL`), nên các bảng publisher cũng global, không có `site_id`: quyền truy cập do `lumibase_publisher_members` quyết định, không phải site đang gọi.

```
POST   /api/v1/marketplace/publishers                          Tạo publisher (người gọi thành owner)
GET    /api/v1/marketplace/publishers                          Các publisher mà người gọi là thành viên
GET    /api/v1/marketplace/publishers/:id                      Chi tiết + thành viên
POST   /api/v1/marketplace/publishers/:id/members              Thêm / đổi vai trò thành viên (owner)
DELETE /api/v1/marketplace/publishers/:id/members/:userId      Xoá thành viên (owner)
GET    /api/v1/marketplace/publishers/:id/keys                 Public key đã đăng ký
POST   /api/v1/marketplace/publishers/:id/keys                 Đăng ký public key { keyId, publicKeyPem, proof }
POST   /api/v1/marketplace/publishers/:id/keys/:keyId/revoke   Thu hồi key { reason } (không đảo ngược)
GET    /api/v1/marketplace/publishers/:id/namespaces
POST   /api/v1/marketplace/publishers/:id/namespaces           Claim namespace { namespace } → pending
POST   /api/v1/marketplace/publishers/:id/namespaces/:namespace/verify   Moderator: { decision: verify | reject }
GET    /api/v1/marketplace/publishers/:id/slugs
POST   /api/v1/marketplace/publishers/:id/slugs                Claim slug { slug, acknowledgeSimilar? }
GET    /api/v1/marketplace/publishers/:id/listings             Listing của publisher, gồm cả version yanked / unpublished
```

- **Phân quyền:** mọi route cần user đã đăng nhập (`401 UNAUTHENTICATED`). Đọc cần là thành viên; ghi cần vai trò `owner` hoặc `admin`; quản lý thành viên chỉ `owner`, và không xoá/hạ vai trò owner cuối cùng (`409 LAST_OWNER`). Người không phải thành viên nhận `404`, nên không dò được id publisher.
- **Chỉ public key:** `publicKeyPem` phải là khối SPKI `-----BEGIN PUBLIC KEY-----` Ed25519. Bất cứ thứ gì giống private key (PKCS#8, OpenSSH, PGP) bị từ chối trước khi parse → `400 PRIVATE_KEY`, và nội dung không bao giờ được lưu, log hay trả lại. Key không phải Ed25519 / sai định dạng → `400 INVALID_KEY`.
- **Chứng minh sở hữu key:** `proof` là chữ ký Ed25519 (base64), bằng chính key đó, trên thông điệp UTF-8 `lumibase-publisher-key/v1\n<publisherId>\n<keyId>` (`400 PROOF_INVALID` nếu sai). Nhờ vậy không ai đăng ký được public key của người khác để publish lại bundle họ đã ký dưới tên mình. Tạo key cục bộ: `npx lumibase-ext keygen`.
- **Key trùng:** `keyId` đã có (registry hoặc `MARKETPLACE_PUBLIC_KEYS`) → `409 KEY_ID_TAKEN`; cùng key material dưới id khác → `409 KEY_ALREADY_REGISTERED`; `keyId` thuộc namespace `lumibase-` hoặc giả tên dành riêng → `400 RESERVED_KEY_ID`. `official` không bao giờ tự cấp — chỉ operator đặt.
- **Thu hồi:** đặt `revoked=true`, `revokedAt`, `revokedReason`. Key bị thu hồi trượt mọi bước verify (publish, install, chứng minh lifecycle). Site đã cài vẫn chạy; cài mới cần version ký lại bằng key khác.
- **Namespace:** 2–32 ký tự `[a-z0-9]`, gạch nối đơn ở giữa, lưu chữ thường. Bị từ chối: tên dành riêng hoặc giả tên dành riêng (`lumibase*`, `1umibase`, `official`, `admin`, `api`… → `400 RESERVED_NAME`), đã có người claim (`409 NAMESPACE_TAKEN`), chồng lấn namespace khác (`acme` ↔ `acme-labs` → `409 NAMESPACE_OVERLAP`), giả dạng ký tự (`acrne` ↔ `acme` → `409 NAMESPACE_CONFUSABLE`), đã bị từ chối (`409 NAMESPACE_REJECTED`). Tên cách một lần sửa được ghi vào `similarTo` để moderator xem. Claim ở trạng thái `pending`; **verify là quyết định của moderator** (`extensions:configure`), vì một namespace rào toàn bộ slug `ns-*`.
- **Slug:** lưu chữ thường, unique không phân biệt hoa thường. Phải nằm trong namespace đã verify của publisher (`ns` hoặc `ns-*`, nếu không → `403 NAMESPACE_NOT_VERIFIED`); không được là tên dành riêng (`400 RESERVED_NAME`); đã có publisher khác claim → `409 SLUG_TAKEN`. Slug đã publish trước khi có claim chỉ claim được nếu version đầu tiên ký bằng key của chính publisher đó (`409 SLUG_TAKEN`). Chống typosquat so với slug của publisher khác và mọi slug trong catalog: cùng "bộ khung" ký tự (`acmes-eo` ↔ `acme-seo`) → `409 SLUG_CONFUSABLE`, luôn từ chối; cách một lần sửa → `409 SLUG_TOO_SIMILAR` kèm `meta.similarTo`, gửi lại với `acknowledgeSimilar: true` để claim (việc xác nhận được audit).
- **Quyền sở hữu khi publish:** slug đã claim chỉ nhận version ký bằng key của publisher claim; slug chưa publish trong namespace đã verify cũng vậy. Slug cũ chưa claim giữ quy tắc "publish đầu tiên thắng" ở [Publish flow](#publish-flow).
- **Listing của tôi:** slug đã claim cùng slug cũ có version ký bằng key của publisher, với mọi version và trạng thái `live`, `yanked`, `unpublished`, `integrity_failed`, `pending`, `rejected`.
- **Audit:** `marketplace_publisher_created`, `marketplace_publisher_member_added`, `marketplace_publisher_member_role_changed`, `marketplace_publisher_member_removed`, `marketplace_publisher_key_registered` (chỉ lưu fingerprint, không lưu PEM), `marketplace_publisher_key_revoked`, `marketplace_publisher_namespace_claimed`, `marketplace_publisher_namespace_verified`, `marketplace_publisher_namespace_rejected`, `marketplace_publisher_slug_claimed`, `marketplace_publisher_version_published` (id uuidv7).

## Roadmap

- [x] Trình duyệt marketplace trong Studio UI (duyệt + cài 1-click).
- [x] Versioning + thông báo auto-update.
- [x] Trang marketplace công khai (apps/marketplace) dùng catalog API thật.
- [x] Chia sẻ doanh thu cho extension thương mại: ra mắt theo hướng **Free-first**; phần checkout/payout được theo dõi trong một backlog thương mại riêng.

## Public catalog API

Catalog đọc ẩn danh (#645) cho FE tĩnh và CLI — không cần `X-Lumi-Site`, không cần xác thực:

```
GET /api/v1/public/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/public/marketplace/extensions/:slug
GET /api/v1/public/marketplace/extensions/:slug/download?version=&redirect=0
```

Implementation: `apps/cms/src/routes/marketplace-public.ts`, mount trong `apps/cms/src/index.ts` trước chuỗi tenant/auth của `api`.

- **Opt-in:** chỉ trả lời khi `MARKETPLACE_PUBLIC_CATALOG=true`; không đặt thì route là `404` bình thường, nên instance self-hosted không cấu hình marketplace không đổi hành vi.
- **Chỉ dữ liệu global:** đọc các dòng `siteId IS NULL`, đã publish, và là publish trực tiếp hoặc submission `approved`. Submission `pending`/`rejected` và dòng chưa publish không bao giờ lộ ra. Handler không đọc `c.get('auth')`, nên response không phụ thuộc người gọi.
- **Projection:** cùng shape với catalog đã xác thực (kể cả `versions[]`, `voteCount`), bỏ `hasVoted`; không có `submittedBy`, `installedBy`, `siteId`, trạng thái kiểm duyệt. `manifest` **không** phải manifest đã lưu (do publisher kiểm soát) mà là một tập con allowlist chỉ gồm string: `name`, `version`, `type`, `description`, `publisher` và `marketplace{description, category, tags, licenseType, license, repositoryUrl, documentationUrl, publisherName}` — key lạ, `capabilities`, `permissions`, `pricing`, `readme` (đã có ở cấp trên) không bao giờ lộ ra. List trả `{ data, meta: { total, page, perPage, totalPages } }` (kèm bản sao `total`/`page`/`perPage`/`totalPages` ở cấp trên cho client đang đọc shape cũ).
- **Validation:** slug phải khớp `^[a-z0-9-]+$` (sai → `400 INVALID_SLUG`); slug không tồn tại → `404 NOT_FOUND`. `perPage` bị cắt ở 50; `sort` ngoài `latest|name|popular`, `page`/`perPage` không phải số nguyên dương → `400 VALIDATION`.
- **Cache:** `Cache-Control: public, max-age=60, stale-while-revalidate=300` và `ETag` theo nội dung (`If-None-Match` khớp → `304`). Header do handler đặt, nên runtime Workers và Docker trả giống nhau. Lỗi và download dùng `no-store`. Phía server, catalog đã projection được giữ trong `runtime.cache` (key `mkt:public:catalog:v1`, TTL 60 giây): list lọc/sắp xếp/phân trang trong bộ nhớ từ bản đó, nên dù có bao nhiêu query khác nhau thì mỗi phút tối đa một lần quét các dòng listable. Không có cache (hoặc cache lỗi) thì đọc database.
- **CORS:** không credentials; `Access-Control-Allow-Origin: *` trừ khi `MARKETPLACE_PUBLIC_CORS_ORIGINS` thu hẹp thành allowlist.
- **Rate limit:** `withMarketplaceCatalogRateLimit` theo IP (`LUMIBASE_MARKETPLACE_RATE_LIMIT`, mặc định 300 req/phút) → `429 RATE_LIMITED` kèm `Retry-After`. Không xác định được IP client (Docker không có proxy đặt `CF-Connecting-IP`) → mọi client như vậy dùng chung một bucket thô `rl:marketplace:no-ip` với ngân sách gấp 10 lần, và một cảnh báo được log một lần.
- **Download:** `302` tới `bundleUrl` của version stable mới nhất (hoặc `?version=`), kèm header `X-Bundle-Sha256`; `?redirect=0` trả metadata JSON. Chỉ redirect tới URL `https:` (khác → `409 BUNDLE_URL_NOT_HTTPS`). `downloadCount` tăng nguyên tử, tối đa một lần cho mỗi IP mỗi slug mỗi giờ (qua `runtime.cache`), không bao giờ cho crawler/bot, và không đếm khi không xác định được IP client.
- **`totalDownloads` là chỉ số mềm:** bộ lọc bot chỉ là regex trên User-Agent mà client nào cũng né được, và bộ đếm là thao tác ghi trên GET. Dùng nó như gợi ý độ phổ biến (sort `popular`), không dùng cho quyết định về độ tin cậy hay xếp hạng nhạy cảm.

## Public marketplace launch

`apps/marketplace` là một Next.js static export deploy lên Cloudflare Pages. Nó đọc dữ liệu catalog từ CMS qua:

```
GET /api/v1/public/marketplace/extensions?q=&category=&tags=&page=&perPage=&sort=
GET /api/v1/public/marketplace/extensions/:slug
```

Response của catalog công khai được projection từ `extensions.manifest.marketplace` trước, rồi fallback về dòng `extensions` hiện có. Các field public ổn định gồm `slug`, `name`, `description`, `readme`, `category`, `tags`, `publisherName`, `latestVersion`, `publishedAt`, `updatedAt`, `licenseType`, `repositoryUrl` và `documentationUrl`. Các field cũ (`marketplaceSlug`, `publisher`, `version`, `type`) được giữ lại để tương thích với Studio.

Checklist ra mắt:

- Đặt `MARKETPLACE_PUBLIC_CATALOG=true` trên CMS (và `MARKETPLACE_PUBLIC_CORS_ORIGINS` nếu muốn giới hạn origin).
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
* **Global Extensions (Marketplace Registry):** Các hàng có `siteId IS NULL` lưu trữ các phiên bản được xuất bản trên Marketplace. Một tiện ích có thể có nhiều hàng global đại diện cho các phiên bản khác nhau. Phiên bản mới nhất được xác định là phiên bản stable có số SemVer cao nhất có `publishedAt IS NOT NULL` (prerelease chỉ được chọn khi listing không có version stable nào). Install thủ công và reconciler auto-install luôn cài đúng version này.
* **Installed Extensions (Tenant):** Khi cài đặt, phiên bản cụ thể được sao chép vào site của tenant (`siteId = activeSiteId`). Tại một thời điểm, một site chỉ có tối đa một phiên bản hoạt động của tiện ích đó.

### 2. Luồng Kiểm tra Cập nhật (Update Check Flow)
Hệ thống cung cấp một API kiểm tra cập nhật khả dụng cho các tiện ích đã cài đặt trên site:

```
GET /api/v1/marketplace/updates
```

**Thuật toán xử lý:**
1. Lấy danh sách các tiện ích đã cài đặt trên site hiện tại từ bảng `extensions` (các hàng có `siteId = activeSiteId`).
2. Với mỗi tiện ích đã cài đặt, truy vấn bảng `extensions` các hàng global (`siteId IS NULL`) có cùng `marketplaceSlug`.
3. Lọc ra các phiên bản global được xuất bản (`publishedAt IS NOT NULL`), không phải prerelease, có số phiên bản lớn hơn phiên bản hiện tại.
4. Trả về danh sách các tiện ích có bản cập nhật mới nhất, bao gồm `version`, `bundleUrl`, và `manifest` mới.

### 3. Thông báo tự động (Auto-update Notifications)
* **Kích hoạt (Trigger):** Khi gọi `POST /api/v1/marketplace/publish` để xuất bản một phiên bản tiện ích mới thành công (không áp dụng cho prerelease, cũng không cho lần publish lại idempotent).
* **Bộ điều phối (Dispatcher):** Hệ thống quét toàn bộ các site đang cài đặt tiện ích đó ở phiên bản cũ hơn.
* **Kênh thông báo:** Gửi thông báo bảo mật loại `marketplace.extension.update_available` vào hòm thư nội bộ của các quản trị viên site (inbox notification) và kích hoạt webhook thông báo.
