---
title: Caching
description: HTTP cache ở edge, CacheProvider tầng ứng dụng, và các lớp phòng thủ cache penetration
translatedFrom: en
sourceHash: 8cba38fa1fe623f9
version: 15
lastUpdated: 2026-12-12T19:06:15.684Z
sourceLang: en
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-12T19:06:15.684Z
codeVerifiedHash: 8cba38fa1fe623f9
codeVerifiedClaims: 24
---

# Caching

LumiBase cache trên ba tầng: HTTP/edge (`Cache-Control` + ETag trên Delivery API), application cache (`CacheProvider` — Workers KV hoặc Redis), và các process cache ngắn hạn. Invalidation theo tag ở những provider hỗ trợ (xem [ADR-004](../architecture/decisions/adr-004-tag-based-cache-invalidation.md)).

## Invalidation đi được tới đâu

Một request được trả lời bởi tầng đầu tiên có sẵn dữ liệu, và trên đường về mỗi tầng giữ lại một bản. Vì vậy "xoá cache" bắt buộc phải nói rõ **tầng nào** — tag purge chạm đúng một tầng, còn các tầng phía trước nó tự hết hạn theo đồng hồ riêng:

| Tầng | Ai giữ bản sao | Thu hồi bằng cách nào | Stale tối đa |
|------|----------------|------------------------|--------------|
| Browser | Cache của chính người dùng | **Không gì chạm tới được.** Phải đổi URL — xem mục phía trên | Bằng đúng `max-age` bạn đã hứa |
| CDN / edge | `EdgeCacheProvider` (`caches.default` trên Workers; no-op trên Docker) | `purge({urls, tags})` — purge theo tag, lùi về theo URL; xem bên dưới | `s-maxage` (mặc định 60s) khi không purge được |
| Reverse proxy | Caddy | Không phải cache — chỉ proxy, không cấu hình directive cache nào | n/a |
| In-process | `withProcessCache` cho permission bundle, cộng map single-flight trong `createSwrCache` | Không invalidate — entry chỉ chạm tới được qua key có version, nên bump version làm nó thành không địa chỉ hoá được | TTL 5s trong process |
| Application cache | `CacheProvider` — Redis hoặc Workers KV | `invalidateByTag`, `POST /api/v1/utils/cache/purge` | Tức thì với Redis; KV eventually consistent (~60s) |
| Database | Buffer pool Postgres, page cache OS | Không thuộc quyền quản lý của ta | n/a |

**Tầng browser không có kênh thu hồi nào cả**, do bản chất HTTP. Đó là lý do quy tắc `immutable` phía trên là một luật chứ không phải một sở thích.

### Purge tầng edge

Purge theo tag là một lời gọi bất kể bao nhiêu URL bị ảnh hưởng, và nó chạm được cả những bản mà tiến trình này chưa từng ghi lại. Purge theo URL không cần CDN hỗ trợ tag, nhưng chỉ chạm được những gì ta đã index. Việc một tài khoản có làm được cách thứ nhất hay không thì code không nhìn thấy, nên LumiBase không bắt bạn cấu hình câu trả lời — nó thử tag trước rồi tự lùi:

1. Mỗi response delivery công khai mang `Cache-Tag: deliver:<siteId>, items:<siteId>:<collection>` và ghi URL của nó dưới đúng các tag đó trong `edgeurls:<tag>` — giới hạn 200 URL mỗi tag.
   Mỗi URL được thêm vào một tập hợp chứ không nối vào một danh sách dùng chung, nên các cache miss đồng thời không bao giờ làm rơi URL của nhau: một Redis sorted set (`lumi:set:edgeurls:<tag>`, cắt còn 200 mục mới nhất khi ghi), hoặc trên Workers KV là một key cho mỗi lần thêm (`lumi:set:edgeurls:<tag>:<reverse time>:<sha256(url)>`, nên `list` trả về mục mới nhất trước và một lần purge lấy 200 mục mới nhất dù có bao nhiêu lần thêm; phần còn lại hết hạn theo TTL). Một URL được ghi lại sẽ thay key cũ của nó thông qua một con trỏ cho từng URL (`lumi:setptr:edgeurls:<tag>:<sha256(url)>`), nên một URL nóng chỉ giữ một key và không đẩy các URL mới khác ra khỏi lượt đọc.
2. Một lần ghi gọi `invalidateItemsTag` / `invalidateDeliverTag`, hàm này đọc tập hợp đó và đưa **cả tag lẫn URL** cho `EdgeCacheProvider.purge()`. Chỉ sau khi lời gọi purge trả về thì URL mới bị xoá khỏi index, và chỉ những URL purge đã chạm tới: nếu nó ném lỗi, hoặc provider báo những URL không purge được (`EdgeCacheProvider.purgeWithOutcome` — Cloudflare provider nêu từng lô URL bị zone API từ chối), các URL đó vẫn nằm trong index và lần purge tag kế tiếp sẽ thử lại, cho tới khi hết TTL — cũng là thời gian sống của bản ở edge. Danh sách JSON từ trước khi nâng cấp được giữ nguyên cả danh sách khi có bất kỳ URL nào của nó thất bại.
3. Provider xoá colo cục bộ qua `caches.default.delete`, rồi — khi có `CF_PURGE_ZONE_ID` + `CF_PURGE_API_TOKEN` — gọi zone purge API bằng **tag**, và chỉ khi lời gọi đó bị từ chối mới thử lại bằng danh sách **URL**, theo lô 30.

Chính cơ chế lùi này là lý do index URL tồn tại. Ở nơi purge theo tag chạy được, index là thừa; ở nơi không chạy được, nó là toàn bộ cơ chế.

URL được ghi vào đó là key edge **chuẩn hoá**, không phải URL thô của request: chỉ giữ `locale`, `lang`, `provenance=true` và `preview=true` (hoặc `draft=true`, lưu thành `preview=true`), theo đúng thứ tự đó. Mọi query parameter khác bị bỏ trước `edgeCache.match/put`, nên `?utm_source=…` hay `?r=<random>` không tạo thêm bản edge mới và không đẩy URL trang thật ra khỏi index 200 entry. Một lượt đọc preview (`preview=true` hoặc `draft=true`) không bao giờ chạm tới edge: nó bỏ qua `edgeCache.match/put` và application cache, trả `Cache-Control: no-store`, nên trang vừa lưu hiện ra ngay và response preview không bao giờ thành bản dùng chung.

`304 Not Modified` không bao giờ được ghi vào edge. Nó chỉ trả lời request có điều kiện của một client, mà key edge không mang header nào của request, nên một 304 đã lưu sẽ bị trả với body rỗng cho client kế tiếp chưa có bản cache nào. Khi hit edge, route tự trả lời `If-None-Match` bằng cách so với `ETag` của bản đã lưu.

Không có hai biến đó thì purge tụt xuống mức colo-local, và đấy **không phải** invalidate toàn cầu: các PoP khác vẫn phục vụ bản cũ tới hết `s-maxage`. Hãy cấu hình chúng cho mọi triển khai mà một lần sửa nội dung phải tới đích nhanh hơn cửa sổ `s-maxage`.

Mọi thứ trên đường này đều degrade an toàn. Mất một entry index, token hết hạn, purge API trả 403 — mỗi trường hợp đều lùi về hành vi cũ (hết hạn theo `s-maxage`) và không trường hợp nào làm hỏng lần ghi đã kích hoạt purge. `lumibase_cache_operations_total{op="purgeEdge"}` tách `ok` khỏi `error` để nhìn ra khác biệt đó.

| Biến | Ý nghĩa |
|------|---------|
| `CF_PURGE_ZONE_ID` | Zone id Cloudflare cho purge edge toàn cầu. Vắng → chỉ purge colo cục bộ. |
| `CF_PURGE_API_TOKEN` | API token có quyền `Cache Purge` trên zone đó. |

### Tầng in-process

Một hit ở Redis hay Workers KV vẫn tốn một round-trip mạng; hit trong bộ nhớ process thì không. `withProcessCache` giữ giá trị đã giải mã ngay trong isolate đã tính ra nó, đứng trước shared cache.

Hiện chỉ áp cho **một** thứ: compiled permission bundle, thứ được đọc ở gần như mọi request đã xác thực. Hai quy tắc làm cho việc đó an toàn, và cả hai đều chịu lực:

- **Chỉ những key mang segment version.** `perm:{site}:v{n}:{principal}` trỏ tới một giá trị bất biến — đổi quyền thì bump pointer, lần đọc kế tiếp trỏ sang key khác, và entry cũ không bao giờ được đọc lại. Không gì ở tầng này invalidate được xuyên instance, nên tuyệt đối không bọc một key mà giá trị của nó đổi được ngay dưới chân.
- **Tuyệt đối không cache chính version pointer.** Pointer đó được đọc từ shared cache ở mọi request. Cache nó lại sẽ làm việc thu hồi quyền chậm đi đúng bằng TTL của process, tức phá đúng cái bảo đảm mà key versioning sinh ra để giữ (Property P9: thu hồi → request kế tiếp bị từ chối, không phải chờ hết TTL). Một lần đọc mạng mỗi request chính là cái giá của bảo đảm đó.

Store nằm ở cấp module và có chặn trên (256 entry, TTL 5s). Cả hai đều quan trọng: store theo từng request sẽ không bao giờ hit, còn store không chặn thì rò rỉ — process Docker sống lâu, và isolate Workers được tái dùng cho request của **nhiều tenant khác nhau**. Mọi key đều mang `siteId`, nên không tầng nào phía trên phải tách tenant hộ.

`lumibase_cache_operations_total{backend="process"}` báo hit và miss, nên việc tầng này có đáng giữ hay không là thứ đo được chứ không phải tin.

**`{principal}` gồm những gì.** Segment principal nêu đủ mọi đầu vào định danh mà bundle được compile từ đó: `api_key:{id}`, `user:{id}` và `role:{id}`, nối bằng `|` khi có nhiều hơn một (ví dụ `user:{id}|role:{id}` khi resolve capability trên các đường AI), và là `anon` khi không có cái nào. Trước #583, một context mang cả user lẫn role chỉ được key theo role, nên hai thành viên của cùng một role dùng chung một bundle, kể cả policy cấp trực tiếp cho một user.

**Policy phụ thuộc request không được phục vụ từ cache.** Một policy có danh sách IP allow/deny hoặc khoảng hiệu lực (`ip_allow`, `ip_deny`, `valid_from`, `valid_until`, hoặc cùng các key đó trong `rules`) có hiệu lực hay không tuỳ vào ip và đồng hồ của request. Khi bất kỳ policy ứng viên nào của một principal có guard như vậy, entry trong cache chỉ ghi lại điều đó, và bundle được compile cho từng request. Principal không có guard vẫn đi đường cache. Trên một lần chạy pg17 cục bộ của `apps/cms/eval/permission-cache/bench.ts` (500 lần resolve, 3 lượt, cache in-process), một lần resolve có cache mất p95 2.0–2.8 ms, không cache 22.8–31.9 ms, và principal có IP guard 8.1–10.0 ms.


### Trang được cá nhân hoá

Khi site có audience ([Cá nhân hoá](./personalisation.md)), route page của
delivery xác định audience trước mọi tầng và dùng nó làm key cho mọi tầng: URL
edge có thêm `__aud=<key>`, app-cache key và `ETag` chứa audience, và `Vary`
liệt kê các header mà nó phụ thuộc. Số bản cache bị chặn bởi số audience cộng
một, không bao giờ bởi các thuộc tính thô của request. Ghi audience hoặc biến
thể sẽ bỏ danh sách audience đang cache và purge tag `deliver:<site>` của site.

## URL media và lời hứa `immutable`

`Cache-Control: immutable` là một lời hứa không rút lại được. Một khi browser đã lưu response, không lệnh purge nào chạm tới được — không phải CDN purge, không phải `POST /api/v1/utils/cache/purge`, cũng không phải một lần deploy lại. Lời hứa đó chỉ đúng khi **URL** là hàm của **nội dung**, để bytes thay đổi thì phải đi qua một URL khác.

`POST /api/v1/media/:key` ghi đè tại chỗ dưới một key do client đặt, nên riêng key không phải là hàm đó. Vì vậy URL media mang một version pin tường minh:

| URL | `Cache-Control` |
|-----|-----------------|
| `/api/v1/media/logo.png` | `<scope>, max-age=300, must-revalidate` |
| `/api/v1/media/logo.png?v=<contentHash>` (pin khớp bytes đang lưu) | `<scope>, max-age=31536000, immutable` |
| `/api/v1/media/logo.png?v=<stale>` (pin đã cũ, không khớp) | `<scope>, max-age=300, must-revalidate` |

`<scope>` quyết định ai được lưu response (#1012). Mọi lần đọc media đều kiểm
`media:read` của người gọi, nên cache dùng chung hay CDN chỉ được giữ những
byte mà bất kỳ ai cũng đọc được:

- `public`, kèm `Vary: X-Lumi-Site`, khi role ẩn danh `public` của site được
  cấp `media:read` không kèm row rule. Site công khai vẫn giữ được cache CDN,
  và bộ chọn site nằm trong cache key.
- `private` trong mọi trường hợp còn lại: không có truy cập công khai, quyền
  công khai bị giới hạn bởi row rule, hoặc không xác định được kết quả kiểm
  tra. Chỉ trình duyệt của chính người gọi lưu nó.

Fingerprint được ghi vào metadata của storage (`contentHash`) lúc upload và trả về trong response upload dưới trường `version`. Một `GET` thường cũng báo giá trị này qua header `X-Lumi-Media-Version`, nên client dựng được URL có pin mà không cần thấy response upload. Response mang một `ETag` weak tính trên fingerprint và trả `304` cho `If-None-Match`.

Hai trường hợp có chủ đích không bao giờ nhận chính sách immutable:

- **Object không có fingerprint** — upload từ trước khi có trường này, hoặc ghi qua receiver dạng stream `PUT /api/v1/files/upload/:key` vốn không buffer body nên không hash được.
- **Đường transform redirect** (CF Image Resizing / Imgproxy) khi pin không kiểm được — ở đó source không bao giờ được đọc, nên pin được chấp nhận nguyên trạng còn URL không pin thì revalidate.

**Quy tắc cho endpoint mới:** nếu bạn không nói được thay đổi nội dung tương ứng với thay đổi URL nào, thì bạn không được dùng `immutable`. Hãy dùng `must-revalidate` kèm `ETag` — tốn một conditional request nhưng vẫn thu hồi được.

## Cache penetration

*Cache penetration* là trường hợp một key không tồn tại ở cả cache lẫn database — mọi request đều rơi xuống Postgres. Nó khác với *cache breakdown* (một hot key **có** dữ liệu hết hạn và dồn tải về origin) và khác với rate limiter chung của API đã xác thực.

Ba lớp phòng thủ xếp chồng trên các đường đọc công khai (`GET /api/v1/deliver/*`, tra cứu schema/collection):

1. **Shape guard** — kiểm regex/độ dài trên `site_id`, `slug`, và tên collection. Sai hình dạng trả **404** (không phải 400) với zero query DB, để endpoint không bị dùng làm oracle cho "hình dạng này hợp lệ". Ngoại lệ là header `X-Lumi-Site`: giá trị sai định dạng trả `400 TENANT_INVALID` vì client đã chủ động đặt header đó.
2. **Negative cache (tombstone)** — khi DB xác nhận không tồn tại, một tombstone ngắn hạn được ghi dưới `neg:${siteId}:${kind}:${id}` (TTL `LUMIBASE_NEGATIVE_CACHE_TTL`, mặc định 30s, jitter ±20%). Các lần dò lặp lại cùng một key thiếu sẽ được trả lời từ cache. Request có credential / preview không bao giờ đọc tombstone. Tạo resource sẽ xoá tombstone tương ứng ngay lập tức (TTL là lưới an toàn, không phải đường invalidate chính).
3. **Delivery IP rate limit** — `LUMIBASE_DELIVER_RATE_LIMIT` (mặc định 1200 req/phút/IP, `0` = tắt) trên `/api/v1/deliver/*`, khoá `rl:deliver:${ip}` (không có `siteId` — một IP tấn công N site dùng chung một budget). Vượt ngưỡng → `429` + `Retry-After` + `Cache-Control: no-store`. Request bị rate-limit không ghi tombstone.

### Vì sao không dùng Bloom filter?

Không dùng cho cache penetration. URL rác đã được tombstone trả lời, bộ nhớ tombstone vẫn nhỏ nhờ IP rate limit và TTL 30s, còn nội dung thay đổi thường xuyên hơn nhiều so với nhịp rebuild được một filter.

Có một chỗ tra cứu dùng nó: kiểm tra tài khoản theo lô trên site rất lớn. Xem [Account filter](#account-filter).

### Observability

Counter Prometheus:

- `lumibase_cache_negative_hits_total` — số lần đọc được trả lời từ tombstone
- `lumibase_cache_negative_writes_total` — số tombstone được ghi sau một miss đã xác nhận

Giữ hai chỉ số này tách khỏi hit/miss dương để người vận hành phân biệt được "hit vì ta có dữ liệu" với "hit vì ta đã biết là nó không tồn tại".

### Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|------|----------|---------|
| `LUMIBASE_NEGATIVE_CACHE_TTL` | `30` | TTL tombstone tính bằng giây, trước khi áp jitter ±20%. `0` tắt tombstone. |
| `LUMIBASE_DELIVER_RATE_LIMIT` | `1200` | Số request Delivery API tối đa mỗi phút cho mỗi IP client. `0` tắt. |

Đánh đổi: TTL tombstone ngắn nghĩa là một page vừa tạo vẫn có thể 404 trong khoảng ~TTL nếu đường ghi không `forget` được tombstone. Hãy sửa forget hook thay vì nâng TTL. Tạo page / đổi slug đi qua `POST|PATCH /api/v1/pages` (`PageService`), nơi gọi `forgetNegative` cho slug mới và cho slug cũ khi đổi tên.

## Multi-tenancy

Khoá cache penetration theo đúng cách chia shared-vs-isolated như phần còn lại của cache stack (design §17):

| Resource | Phạm vi | Khoá / hành vi | Vì sao |
|----------|---------|----------------|--------|
| Tombstone page / collection / item | **Cô lập** | `neg:${siteId}:page:${slug}`, `neg:${siteId}:collection:${name}`, `neg:${siteId}:item:${collection}:${id}` | Dữ liệu tenant — Property P20 khẳng định tombstone của site A không bao giờ ảnh hưởng site B |
| Tombstone cấp site (llms.txt) | **Cô lập (phẳng)** | `neg:site:${siteId}` | Bản thân khoá *là* site id; không có tenant cha để lồng vào |
| Delivery rate limit | **Chia sẻ theo IP** | `rl:deliver:${ip}` | Công khai, không xác thực. Cố ý **không** tách theo site để một IP tấn công N site dùng chung một budget (cùng tiền lệ với `rl:recovery:${ip}`) |
| Shape guard | n/a | Thuần regex, không lưu trữ | Cùng body/header 404 như một miss thật — không bao giờ là oracle cho hình dạng hợp lệ |

**Kiểm chứng thế nào:** Properties P17–P20 mức unit/integration trong `apps/cms/src/__tests__/cache-penetration.test.ts` (cô lập tombstone hai site + bypass khi có credential); wiring tripwire cho `withDeliverRateLimit` trong `security-guards.wiring.test.ts`.


### Định tuyến mô hình, thời hạn và kiểm tra tải

Cả sáu adapter mô hình qua mạng dùng thời hạn upstream 20 giây cho đến khi đọc xong nội dung phản hồi. Hủy từ caller và thời hạn quyết định ngắn hơn vẫn có hiệu lực. Chat thông thường gửi một yêu cầu. Khi upstream lỗi, hệ thống trả lỗi trước khi chuyển provider hoặc thực thi công cụ. Echo cấu hình rõ và fallback khi thiếu thông tin xác thực vẫn đi qua kiểm tra phân quyền của harness. Kỹ năng sinh nội dung cần provider đã cấu hình.

Chạy `pnpm -F @lumibase/cms bench:model-routing` để đo chi phí đóng gói, phân tích phản hồi và fallback cục bộ với phản hồi provider tổng hợp. Tải thử xuất p50/p95/p99, số lần gọi/lỗi, token tổng hợp và USD ước lượng theo đơn giá fixture. Mỗi kịch bản cần p95 cục bộ dưới 100 ms, đúng một lần gọi upstream cho mỗi yêu cầu provider và không gọi upstream với echo. Dùng `apps/cms/eval/permission-cache/bench.ts` trên PostgreSQL dùng riêng để đo phân giải quyền khi cache hit/miss. Baseline mô tả chi phí cục bộ và giá kiểm thử. Độ trễ provider production và hóa đơn cần phép đo riêng.

## Account filter

`POST /api/v1/admin/account-existence/check` cho biết địa chỉ nào trong tối đa 1000 email thuộc về một thành viên của site đang chọn. Khi `LUMIBASE_ACCOUNT_FILTER=true`, mỗi site giữ một Bloom filter chứa địa chỉ chuẩn hoá của các thành viên (`users.email_canonical`):

- Filter báo không có nghĩa là địa chỉ đó không phải thành viên, và không có query tài khoản nào chạy cho nó.
- Filter báo có nghĩa là "có thể có". Mọi địa chỉ như vậy trong một request được xác nhận bằng một query duy nhất, nên một lần nhầm chỉ tốn một lượt tra và không bao giờ cho kết quả sai.

Cách này chỉ tiết kiệm khi phần lớn địa chỉ được kiểm tra **không** phải thành viên, ví dụ lọc một danh sách trước khi import. Nếu phần lớn đã tồn tại thì hãy để tắt: riêng query có index cũng làm đúng chừng đó việc.

| Runtime | Nơi chứa các bit | Yêu cầu |
|---------|---------------------|-------------|
| Docker | Lệnh `BF.*` của Redis | Redis 8 hoặc Redis Stack. Trên Redis 7 thường, bản mà file Compose đi kèm đang chạy, filter tự báo không khả dụng và database trả lời |
| Cloudflare | Durable Object `MembershipFilter`, mỗi object 16 MiB bit, lớn hơn thì chia ra nhiều object | Binding `MEMBERSHIP_FILTER`. Địa chỉ được băm ngay trong Worker; object không bao giờ nhận được địa chỉ |

**Khi nào không dùng filter.** Database trả lời mọi địa chỉ khi tính năng đang tắt, backend thiếu hoặc lỗi, chưa có filter nào được dựng, chế độ định danh email của instance đã đổi kể từ lần dựng, hoặc sweep hằng giờ đã 3 giờ chưa đồng bộ filter. `meta.source` trong response cho biết đường nào đã trả lời.

**Cách giữ filter cập nhật.** Request thêm thành viên hoặc đổi địa chỉ sẽ cập nhật filter sau khi database commit. Một sweep hằng giờ (`sweepAccountFilters`; phút 37 trên Docker, Cron Trigger hằng giờ trên Workers) bổ sung những gì bị sót, và dựng lại filter khi nó chưa có, cũ hơn `LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS`, hoặc quá đầy. Khi dựng lại, một filter mới được đổ dữ liệu bên cạnh filter đang dùng, thành viên mới được ghi vào cả hai, rồi mới tráo. Nếu một lần cập nhật thất bại, chẳng hạn khi Redis ngừng hoạt động, thành viên đó có thể bị báo là không tồn tại cho tới lần sweep kế tiếp, nên hãy xem kết quả như công cụ sàng lọc. Việc tạo tài khoản vẫn được các unique index bảo vệ.

**Tài khoản đã xoá và thành viên bị gỡ.** Chúng được báo là không tồn tại ngay lập tức, vì mọi lượt filter báo có đều được xác nhận trong database. Bloom filter không thể gỡ riêng một địa chỉ, nên địa chỉ của chúng vẫn nằm trong filter, tốn một lượt tra mỗi khi được kiểm tra, cho tới khi lần dựng lại kế tiếp bỏ chúng ra.

**Kích thước.** Filter được tính cho gấp đôi số thành viên của site tại lúc dựng, tối đa `LUMIBASE_ACCOUNT_FILTER_CAPACITY`. Ở mức 1%, mỗi thành viên cần khoảng 9,6 bit: 10 triệu thành viên chiếm khoảng 12 MB. Đo ở 10 triệu thành viên với mục tiêu 1%: adapter Durable Object nhầm 1,01% và Redis 8 nhầm 0,50%, không có lượt nào báo thiếu sai.

Môi trường không có Cron Trigger (`dev` và `demo` trong `wrangler.toml`) không bao giờ dựng filter, nên ở đó database trả lời.

| Metric | Ý nghĩa |
|--------|---------|
| `lumibase_account_filter_checks_total` | Số địa chỉ đã kiểm tra, theo `result`: `miss` (không query tài khoản), `hit` (đã xác nhận), `false_positive` (database bác bỏ), `fallback` (không có filter dùng được) |
| `lumibase_account_filter_write_failures_total` | Số lần cập nhật thất bại, đang chờ sweep |
| `lumibase_account_filter_fill_ratio_max` | Filter đầy nhất ở lần sweep gần nhất. Trên 0.5 thì tỉ lệ nhầm vượt mục tiêu; hãy tăng capacity |
| `lumibase_account_filter_oldest_build_timestamp_seconds` | Thời điểm dựng của filter cũ nhất |

Tỉ lệ `hit` cao nghĩa là phần lớn tài khoản được kiểm tra đã tồn tại và filter không đáng với bộ nhớ nó chiếm.
