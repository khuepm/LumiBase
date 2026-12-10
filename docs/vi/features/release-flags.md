---
version: 8
lastUpdated: 2026-12-10T16:31:35.389Z
sourceLang: en
translatedFrom: en
sourceHash: aeba5d9377ba02f8
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-10T16:31:35.389Z
codeVerifiedHash: aeba5d9377ba02f8
codeVerifiedClaims: 50
---

# Release Flags

Release flag cho phép merge một tính năng vào `main` và triển khai nó ở trạng
thái **dark**: code được phát hành, nhưng không chạy cho tới khi LumiBase phát
hành nó bằng một manifest có chữ ký, hoặc operator ép bật. Sau khi được phát
hành, admin của site chọn có dùng nó cho site của mình hay không.

Đây là phần đầu của [#869](https://github.com/khuepm/LumiBase/issues/869). Nút
**Upgrade** trong ứng dụng, phần thứ hai, được mô tả ở
[Nâng cấp](../operations/upgrades.md).

## Cách quyết định một flag

Mỗi flag được khai báo một lần, trong `apps/cms/src/modules/release-flags/registry.ts`,
kèm stage, issue sở hữu và ngày phải gỡ. Trạng thái của nó được tính qua hai
lớp.

**1. Cổng phát hành (toàn deployment).** Nguồn đầu tiên có giá trị sẽ thắng:

| Thứ tự | Nguồn | Ai đặt |
|---|---|---|
| 1 | `LUMIBASE_RELEASE_FLAGS` | Operator (env). Đây là công tắc tắt khẩn cấp. |
| 2 | Manifest có chữ ký đã được chấp nhận | LumiBase |
| 3 | Stage của flag | Code: `ga` là đã phát hành, `dark` và `beta` thì chưa |

**2. Lựa chọn của site.** Chỉ áp cho flag đã phát hành và khai báo `siteToggle`.
Nguồn đầu tiên có giá trị sẽ thắng:

| Thứ tự | Nguồn | Ai đặt |
|---|---|---|
| 1 | Lựa chọn của site | Admin của site (`PUT /api/v1/release-flags/site`) |
| 2 | Mặc định của organization | Owner hoặc admin của organization sở hữu site (`PUT /api/v1/orgs/{orgId}/release-flags`) |
| 3 | `siteDefault` của flag | Code |

Một site không bao giờ bật được tính năng mà cổng phát hành đang giữ tắt, và
organization của nó cũng vậy. Mặc định của organization chỉ điền vào cho những
site chưa từng chọn: nó không bao giờ đè lên lựa chọn của admin site. Owner
hoặc admin của organization vốn đã quản trị mọi site của organization
([ADR-013](../architecture/decisions/adr-013-organization-plane.md)), nên một
lựa chọn buộc phải giữ trên một site cụ thể thì đặt ngay trên site đó.

Mặc định của organization chỉ áp cho các flag lưu lựa chọn của site dưới
`release.flags`. Các công tắc có từ trước registry (xem
[Các công tắc có sẵn](#các-công-tắc-có-sẵn)) giữ lựa chọn trong settings riêng
của từng site và không nhận mặc định của organization: reader của tính năng coi
"chưa chọn" là tắt, và mặc định của organization không được phép bật, chẳng
hạn, `/api/v1/mcp` trên những site mà admin chưa từng opt-in.

Bộ giải quyết nằm ở `apps/cms/src/modules/release-flags/resolver.ts`.

## Phát hành một tính năng (phía LumiBase)

Manifest liệt kê các flag cần phát hành và được ký bằng Ed25519. Dùng
`scripts/release-flags/manifest.mjs`:

```bash
# once: create the key pair; keep the private key out of the repository
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v1

# each release: sign the full set of flags you want released
node scripts/release-flags/manifest.mjs sign \
  --key ./keys/lumibase-release-v1.private.pem --key-id lumibase-release-v1 \
  --flags content-environments=on --out manifest.json
```

Manifest mới thay thế toàn bộ manifest trước. Hãy liệt kê mọi flag muốn phát
hành, không chỉ flag vừa đổi. `sign` từ chối manifest không có flag nào, vì nó
sẽ rút lại mọi tính năng đã phát hành; thêm `--allow-empty` nếu đó đúng là ý
bạn.

Một instance chỉ chấp nhận manifest khi đủ tất cả các điều kiện sau:

- key id có trong `LUMIBASE_RELEASE_PUBLIC_KEYS` và chữ ký hợp lệ;
- `issuedAt` không vượt quá thời điểm hiện tại hơn 5 phút;
- `notAfter`, nếu có, chưa qua;
- `audience` là `"*"` hoặc có chứa `LUMIBASE_INSTANCE_ID`;
- `issuedAt` muộn hơn manifest đã chấp nhận. Gửi lại đúng manifest đó thì không
  có tác dụng gì.

Điều kiện cuối ngăn việc phát lại một manifest cũ để quay flag về trạng thái
trước. Muốn tắt một tính năng, hãy ký một manifest mới hơn với flag đặt `off`.

### Khoá ký lai (hậu lượng tử)

`keygen --hybrid` tạo một cặp khoá Ed25519 + ML-DSA-65. `sign` đọc scheme từ
khoá và thêm `"alg": "ed25519+ml-dsa-65"` vào envelope; chữ ký chỉ hợp lệ khi
cả hai phần đều hợp lệ. Khoá lai cần Node 24.7 trở lên.

```bash
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v2 --hybrid
```

Instance chỉ nhận envelope lai dưới một khoá lai, nên việc bỏ `alg` hoặc chỉ
gửi phần Ed25519 bị từ chối như một chữ ký sai. Instance cũ hơn tính năng này
từ chối envelope lai, và việc đổi PEM phía sau một key id đang có sẽ thu hồi
những gì khoá đó đã ký. Hãy đưa khoá lai vào như một lần xoay khoá sang một
**key id mới** (bên dưới), sau khi các instance trên kênh đã nâng cấp. Định
dạng và lý do:
[Kiểm kê mật mã](../security/cryptography-inventory.md).

## Đưa manifest tới instance

Có hai kênh. Cả hai đi qua cùng một bước xác minh.

- **Push.** Bootstrap admin gửi envelope tới
  `PUT /api/v1/release-flags/manifest`. Cách này chạy được khi không có kết nối
  mạng ra ngoài.
- **Pull (phải bật).** Đặt `LUMIBASE_RELEASE_MANIFEST_URL` là một URL
  `https://` trả về envelope. Instance tải nó ở nền, tối đa mỗi
  `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` giây một lần (mặc định 300, tối thiểu
  60). Bootstrap admin có thể yêu cầu tải ngay bằng
  `POST /api/v1/release-flags/manifest/pull`.

  Kênh pull không chờ có traffic: instance còn tải một lần khi khởi động và
  theo lịch mỗi phút (`node-cron` trong process worker của Docker, handler
  Cron Trigger `scheduled` trên Workers). Lần tải theo lịch chỉ chạy khi đã qua
  `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` kể từ lần thử gần nhất của bất kỳ
  replica nào, nên nhiều replica vẫn chỉ tải khoảng một lần mỗi chu kỳ.

Nếu tải lỗi hoặc manifest bị từ chối, instance giữ manifest đã chấp nhận trước
đó. Mất kết nối tới LumiBase không bao giờ làm tắt một tính năng đã phát hành.
Kênh pull không đi theo redirect.

Mọi manifest được chấp nhận hay bị từ chối, từ kênh nào cũng vậy, đều được ghi
vào audit log ở cấp instance (không gắn site), với sự kiện
`release_flags.manifest_accepted` hoặc `release_flags.manifest_rejected`.

**Thu hồi khoá.** Manifest đã lưu chỉ có hiệu lực khi khoá đã ký nó vẫn nằm
trong `LUMIBASE_RELEASE_PUBLIC_KEYS` với cùng PEM. Gỡ một khoá, ví dụ sau khi
khoá bị lộ, sẽ rút lại mọi manifest khoá đó đã ký: các flag quay về mặc định
theo stage cho tới khi có manifest ký bằng khoá còn được tin cậy.

## Vận hành kênh phát hành (phía LumiBase)

Đây là cách LumiBase vận hành phía phát hành. Operator tự host chỉ cần khoá
công khai và, nếu đã bật, URL pull.

**Giữ khoá.** Khoá riêng để phát hành chỉ tồn tại ở hai nơi: secret
`LUMIBASE_RELEASE_SIGNING_KEY` của GitHub environment `release-manifest`, và một
bản sao lưu offline do maintainer giữ. Khoá không bao giờ được commit, không
bao giờ được ghi vào log CI hay ra đĩa, và không bao giờ nằm trên instance —
instance chỉ giữ khoá công khai. Environment này đòi reviewer phê duyệt và chỉ
cho phép nhánh `main`, nên một manifest do một người phát hành và một người
khác duyệt.

**Phát hành.** Chạy workflow **Release manifest**
(`.github/workflows/release-manifest.yml`, chạy tay) với một kênh và danh sách
đầy đủ các flag được phát hành. Workflow hiển thị manifest đang được công bố
trên kênh đó, ký manifest mới bằng `manifest.mjs sign --key-env` (khoá đọc từ
biến môi trường, không phải file), xác minh bằng `manifest.mjs verify` với các
khoá công khai đang công bố và audience của kênh, tải lên
`<bucket>/flags/<channel>.json`, và giữ envelope làm artifact của lần chạy. Nó
cần các thiết lập sau trên environment `release-manifest`:

| Tên | Loại | Giá trị |
|---|---|---|
| `LUMIBASE_RELEASE_SIGNING_KEY` | secret | Khoá riêng (PEM): Ed25519, hoặc hai khối của một khoá lai |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | secret | Quyền ghi R2 vào bucket chứa manifest |
| `LUMIBASE_RELEASE_KEY_ID` | variable | Key id của khoá ký, ví dụ `lumibase-release-v1` |
| `LUMIBASE_RELEASE_PUBLIC_KEYS` | variable | Đúng JSON mà các instance dùng |
| `LUMIBASE_RELEASE_MANIFEST_BUCKET` | variable | Bucket R2 phục vụ các manifest |
| `LUMIBASE_RELEASE_MANIFEST_BASE_URL` | variable | URL công khai `https://` của bucket đó |

**Audience.** Mỗi môi trường do LumiBase vận hành có kênh và instance id riêng,
đặt trong `apps/cms/wrangler.toml`: `lumibase-staging`, `lumibase-production`,
`lumibase-demo`, `lumibase-dev`. Manifest phát hành cho một môi trường mang id
đó làm `audience`, nên không thể phát lại sang môi trường khác. Trỏ
`LUMIBASE_RELEASE_MANIFEST_URL` của mỗi môi trường tới
`<base>/flags/<instance id>.json`. Kênh `public` được ký với audience `"*"` cho
các instance tự host đã bật pull.

**Xoay khoá.**

1. Chạy `manifest.mjs keygen --key-id lumibase-release-v2` trên một máy offline.
2. Thêm khoá công khai mới bên cạnh khoá cũ trong `LUMIBASE_RELEASE_PUBLIC_KEYS`
   ở mọi nơi (các instance và variable của workflow) rồi deploy. Lúc này cả hai
   khoá đều được tin cậy.
3. Thay `LUMIBASE_RELEASE_SIGNING_KEY` và `LUMIBASE_RELEASE_KEY_ID` bằng khoá mới
   và phát hành manifest mới trên mọi kênh.
4. Khi mọi instance đã báo manifest mới (`acceptedIssuedAt` trong `/health`), gỡ
   khoá công khai cũ ở mọi nơi. Từ đó các manifest do khoá cũ ký không còn hiệu
   lực.
5. Nếu khoá bị lộ, bỏ qua giai đoạn song song: gỡ khoá cũ trước (các flag quay
   về mặc định theo stage) rồi phát hành bằng khoá mới.

**Giám sát.** Với quyền xem observability (thông tin đăng nhập `/metrics`),
`GET /health` thêm `releaseManifest`: `pull` (`not-configured`, `pending`, `ok`
hoặc `failing`), `lastAttemptAt`, `lastSuccessAt`, `acceptedIssuedAt`,
`consecutiveFailures` và `lastError`. Lịch sử này dùng chung cho mọi replica qua
cache của runtime. Pull lỗi không bao giờ làm giảm trạng thái health, vì
manifest đã chấp nhận vẫn có hiệu lực. `/metrics` có
`lumibase_release_manifest_pulls_total{outcome}`,
`lumibase_release_manifest_consecutive_failures` và
`lumibase_release_manifest_last_success_timestamp_seconds`.

## Cấu hình

| Biến | Mục đích |
|---|---|
| `LUMIBASE_RELEASE_PUBLIC_KEYS` | JSON `{ "keyId": "<PEM>" }` gồm các khoá ký được tin cậy. Nhiều khoá cho phép xoay khoá. Khoá lai là một chuỗi chứa cả hai khối `PUBLIC KEY`. Thiếu biến này thì mọi manifest đều bị từ chối. |
| `LUMIBASE_RELEASE_FLAGS` | Ghi đè của operator, ví dụ `content-environments=on,other=off`. Key không khai báo sẽ bị bỏ qua và ghi log. |
| `LUMIBASE_RELEASE_MANIFEST_URL` | URL cho kênh pull (phải bật). `http` thường chỉ được phép với loopback. |
| `LUMIBASE_RELEASE_MANIFEST_REFRESH_S` | Chu kỳ pull, tính bằng giây. |
| `LUMIBASE_INSTANCE_ID` | Định danh của deployment này, dùng để so với `audience` của manifest. |

## API

| Phương thức và đường dẫn | Ai | Mục đích |
|---|---|---|
| `GET /api/v1/release-flags` | Mọi thành viên | Thành viên chỉ nhận `{ key, enabled }` của các flag đã phát hành, nên key chưa phát hành vẫn bị ẩn; admin của site nhận mọi flag kèm stage, nguồn quyết định, owner và ngày gỡ. |
| `PUT /api/v1/release-flags/site` | Admin của site | `{ "flags": { "<key>": true \| false \| null } }`. `null` xoá lựa chọn. |
| `GET /api/v1/orgs/{orgId}/release-flags` | Thành viên organization (`org:read`), kể cả key `lbo_` | Các flag mà organization đặt mặc định được, kèm trạng thái phát hành của deployment, `siteDefault` và `organizationValue` của organization. Vai trò không có `org:settings:write` chỉ thấy flag đã phát hành. |
| `PUT /api/v1/orgs/{orgId}/release-flags` | Owner hoặc admin của organization (`org:settings:write`), là người | `{ "flags": { "<key>": true \| false \| null } }`. `null` xoá mặc định. Từ chối `UNKNOWN_FLAG`, `NOT_SITE_TOGGLE` và `NOT_ORGANIZATION_DEFAULT` (công tắc có từ trước registry). Key organization nhận `403`, như các settings khác của organization. |
| `GET /api/v1/release-flags/manifest` | Bootstrap admin | Manifest đã chấp nhận (kèm `trusted`: khoá ký còn được tin cậy hay không), các key id được tin cậy, kết quả lần pull gần nhất. |
| `PUT /api/v1/release-flags/manifest` | Bootstrap admin | Gửi một envelope có chữ ký. |
| `POST /api/v1/release-flags/manifest/pull` | Bootstrap admin | Tải ngay từ URL đã cấu hình. |

Các endpoint manifest từ chối API key. Manifest bị từ chối trả về
`MANIFEST_REJECTED` kèm `reason`: `422` khi chữ ký sai, key lạ, hết hạn, chưa
tới hiệu lực, sai audience hoặc payload sai dạng; `409` khi `STALE` (cũ hơn bản
đã chấp nhận) hoặc khi chưa cấu hình khoá tin cậy nào.

Mặc định của organization lưu trong `lumibase_organizations.settings` dưới
`releaseFlags`. `PATCH /api/v1/orgs/{orgId}` cũng ghi được object đó; chỉ giá
trị boolean của các flag nhận mặc định organization mới được đọc, nên mọi giá
trị khác ở đó bị bỏ qua. Mỗi thay đổi qua `PUT /api/v1/orgs/{orgId}/release-flags`
được audit là `release_flags.organization_updated` ở phạm vi instance, bên cạnh
mục `organization_mutation` chung.

## Studio

**Settings → System → Release flags** liệt kê các flag của site đang chọn.

- Admin của site thấy mọi flag đã khai báo: mô tả, giai đoạn, deployment này
  đã phát hành flag hay chưa và vì sao (do operator, theo manifest của LumiBase
  hoặc theo mặc định của giai đoạn), flag có đang bật cho site này không và vì
  sao (theo trạng thái phát hành, đã chọn cho site, mặc định của organization,
  hoặc mặc định của site), người phụ trách và ngày gỡ.
- Flag đã phát hành và khai báo `siteToggle` có công tắc cho site, và nút
  **Dùng mặc định** xoá lựa chọn của site (`null`). Khi organization đã đặt mặc
  định, nút này là **Dùng mặc định của organization**. Công tắc bị khoá kèm lời giải
  thích khi deployment chưa phát hành flag.
- Thành viên chỉ thấy các flag đã phát hành và trạng thái bật/tắt, chỉ đọc.
- Quản lý manifest có chữ ký vẫn là API dành cho bootstrap admin; Studio không
  có trang cho việc này.

**Organization → Release flags** liệt kê các flag mà organization đặt mặc định
được. Owner và admin bật hoặc tắt mặc định cho các site của organization, hoặc
xoá nó bằng **Clear default**; các vai trò khác chỉ xem.

Các màn hình khác của Studio ẩn giao diện của tính năng có flag đang tắt bằng
`useReleaseFlag(key)` hoặc `<ReleaseFlagGate flag="…">` trong
`apps/studio/src/lib/release-flags.tsx`. Danh sách được đọc một lần mỗi phiên
và mỗi site; nếu đọc lỗi thì tính năng vẫn bị ẩn. Việc ẩn chỉ để tiện — server
vẫn trả `404` cho route có gắn cờ.

## Gắn cờ vào code (cho developer)

```ts
import { requireReleaseFlag, isReleaseFlagEnabled } from '../modules/release-flags';

// A whole route: answers 404 NOT_FOUND, like an unknown route, while off.
router.post('/environments', requireReleaseFlag('content-environments'), handler);

// A branch inside a handler.
if (await isReleaseFlagEnabled(c, 'content-environments')) { /* ... */ }
```

Key có kiểu: một key không khai báo trong registry sẽ không biên dịch được.
Trạng thái được tính một lần mỗi request và giữ trên context của request.

Quy tắc cho một flag mới:

1. Khai báo trong `registry.ts` với `stage: 'dark'`, một issue `owner` và ngày
   `removeBy`. Một test sẽ fail khi đã qua ngày `removeBy`.
2. **Flag chặn code, không chặn schema.** Migration chạy dù flag bật hay tắt,
   nên mọi migration nằm sau một flag phải là thay đổi cộng thêm và an toàn khi
   tính năng đang tắt.
3. Khi tính năng đã phổ biến, xoá flag và các chỗ kiểm tra nó.

## Các công tắc có sẵn

Trước khi có registry, một số tính năng đã có công tắc riêng theo site trong
`lumibase_settings`. Mỗi công tắc hoặc là một **cổng phát hành** (quyết định một
tính năng đã triển khai có chạy hay không), hoặc là một **giá trị cấu hình**
(điều chỉnh cách một tính năng đã có hoạt động). Chỉ cổng phát hành mới thuộc về
registry ([#896](https://github.com/khuepm/LumiBase/issues/896)).

Cổng phát hành được khai báo trong registry với `stage: 'ga'`, `siteToggle` và
`siteDefault: false`, và giữ nguyên chỗ lưu cũ thông qua `siteSetting`. Không
giá trị nào bị chuyển chỗ:

| Flag | Lưu ở | Hàm đọc |
|---|---|---|
| `content-os.reconciler` | `contentOs.reconciler` | `getContentOsFlags` |
| `content-os.veto-window` | `contentOs.vetoWindow` | `getContentOsFlags` |
| `content-os.agent-review` | `contentOs.agentReview` | `getContentOsFlags` |
| `content-os.mcp` | `contentOs.mcp` | `getContentOsFlags` |
| `ai-decisions.flows` | `aiDecisions.flows` | `readDecisionSettings` |
| `ai-decisions.drift` | `aiDecisions.drift` | `readDecisionSettings` |

Điều thay đổi và điều không đổi:

- Khi không có manifest và không có `LUMIBASE_RELEASE_FLAGS`, mọi site hoạt
  động như trước: `ga` đã được phát hành, nên giá trị đã lưu quyết định.
- Manifest hoặc `LUMIBASE_RELEASE_FLAGS` giờ có thể **rút lại** một trong các
  tính năng này trên toàn deployment, ví dụ `content-os.mcp=off`. Chúng không
  bao giờ bật tính năng cho một site chưa chọn bật.
- `PUT /api/v1/release-flags/site` ghi lựa chọn vào đúng object cũ
  (`contentOs`, `aiDecisions`), nên hàm đọc của tính năng và các màn hình
  settings hiện có thấy cùng một giá trị.
- `ai-decisions.flows` và `ai-decisions.drift` còn cần site đồng ý dùng AI
  decisions (`aiDecisions.enabled`); riêng flag không gửi nội dung tới provider.
- Code chạy ngoài request (chu kỳ reconciler, consumer của queue) đọc cổng phát
  hành bằng `resolveStoredSiteFlags` trong `modules/release-flags/gate.ts`. Nếu
  không đọc được manifest, manifest gần nhất mà process đã đọc vẫn có hiệu lực,
  nên lỗi đọc không bao giờ bật lại một tính năng đã bị rút.

Giá trị cấu hình giữ nguyên chỗ, đọc qua endpoint riêng của chúng:

| Key settings | Vì sao là cấu hình |
|---|---|
| `aiDecisions` (`enabled`, giới hạn, `review`) | `enabled` là sự đồng ý của site để gửi nội dung tới provider và là công tắc khẩn của site; `review` là pilot theo từng collection. |
| `files.dam` | Chính sách xoá, thời gian giữ phiên bản, metadata và tuỳ chọn quét mã độc. |
| `openapi` | Có công khai tài liệu OpenAPI trực tiếp hay không và cho những ai. |
| `encryption.envelope` | Chế độ bảo mật kèm migration chạy nền, đổi bằng step-up auth. |
| `deployment.environments` | Ánh xạ target triển khai vào môi trường và cổng phê duyệt. |
| `cdc_feed`, `erasureDualControl`, `media.signedTransform`, `upload_policy`, `password_policy`, `login_security_policy`, `preview`, `locales`, `revalidation.targets`, `retention.policies` | Thiết lập vận hành, không phải công tắc tính năng. |

## Giới hạn

- **Không phải rào chắn bảo mật hay bản quyền trên instance tự host.** Code và
  repository là mở, và operator đặt được `LUMIBASE_RELEASE_FLAGS`. Dùng flag để
  phát hành theo giai đoạn, không dùng để giới hạn tính năng trả phí.
- **Kênh pull liên lạc với một máy chủ của LumiBase.** Nó tắt trừ khi
  `LUMIBASE_RELEASE_MANIFEST_URL` được đặt.
- **Thay đổi không lan ngay lập tức giữa các replica.** Replica chấp nhận
  manifest dùng nó ngay; các replica khác đọc được trong vòng 30 giây. Lựa chọn
  của site đặt qua API có hiệu lực ở request tiếp theo. Ghi qua endpoint
  settings chung vào `release.flags`, `contentOs` hoặc `aiDecisions` sẽ xoá bản
  cache, nên cũng có hiệu lực ở request tiếp theo; thay đổi sửa thẳng trong
  database có thể mất tới 60 giây. Mặc định của organization ghi qua một trong
  hai endpoint organization có hiệu lực ở request tiếp theo; ghi thẳng trong
  database có thể mất tới 60 giây, và site chuyển sang organization khác nhận
  mặc định của organization mới trong vòng 10 phút (cache site → organization).

## Đa tenant

| Tài nguyên | Phạm vi | Lý do |
|---|---|---|
| Manifest đã chấp nhận (`lumibase_release_manifests`, một dòng) | Toàn deployment | Ghi nhận những gì deployment đã phát hành. Không chứa dữ liệu tenant. |
| `LUMIBASE_RELEASE_FLAGS`, khoá tin cậy, URL pull | Toàn deployment | Cấu hình của operator. |
| Lựa chọn của site (`lumibase_settings`, key `release.flags`, và `contentOs` / `aiDecisions` cho các công tắc có sẵn) | Theo site | Nằm dưới policy RLS `site_isolation` sẵn có. |
| Cache `release-flags:site:v2:{siteId}` | Theo site | Key chứa site id. |
| Mặc định của organization (`lumibase_organizations.settings.releaseFlags`) | Theo organization | Đọc cho một site qua chính `organization_id` của site; chỉ ghi qua các route organization có kiểm tra thành viên của organization đó. |
| Cache `release-flags:org:v1:{organizationId}` | Theo organization | Key chứa organization id. |

Kiểm chứng bằng `apps/cms/src/modules/release-flags/__tests__/release-flags.db.integration.test.ts`
, `legacy-switches.db.integration.test.ts` và `routes.db.integration.test.ts`
trong cùng thư mục: lựa chọn ở một site không
làm đổi site khác, và một route có gắn cờ chỉ mở trên site đã chọn bật.
`organization-defaults.db.integration.test.ts` kiểm tra rằng mặc định của một
organization chỉ tới các site của organization đó, và organization khác, key
site và key organization không đổi được nó.
