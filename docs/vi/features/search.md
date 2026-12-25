---
version: 12
lastUpdated: 2026-12-25T07:36:26.044Z
sourceLang: en
translatedFrom: en
sourceHash: 69934f946b6917b8
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T07:36:26.044Z
codeVerifiedHash: 69934f946b6917b8
codeVerifiedClaims: 18
---

# Full-text Search

LumiBase tích hợp **MeiliSearch** làm full-text search backend, qua interface
`SearchProvider` trong `@lumibase/runtime`.

## Backend theo runtime

| Runtime | Backend |
|---------|---------|
| Cloudflare | MeiliSearch Cloud qua HTTP |
| Docker | MeiliSearch self-host (port 7700, persistent volume) |

Cả hai cùng implement interface `SearchProvider` — code application không cần
biết cái nào đang chạy.

Để self-host backend Docker trên AWS (Lightsail / ECS Fargate) thay vì chạy
cùng CMS, xem [Deploying MeiliSearch on AWS](../deployment/meilisearch-aws.md).

## API endpoint

`GET /api/v1/search?q=...&collection=...&locale=...&filter=...&sort=...&limit=...&offset=...`

| Param | Mô tả |
|-------|-------|
| `q` (bắt buộc) | Query string |
| `collection` | Giới hạn theo một collection. **Bỏ trống để tìm cross-collection (toàn cục).** |
| `locale` | Tìm theo một ngôn ngữ của field translatable. Xem [Tìm kiếm theo một ngôn ngữ](#tìm-kiếm-theo-một-ngôn-ngữ) |
| `filter` | Biểu thức filter của MeiliSearch |
| `sort` | Sort directive, phân tách bằng dấu phẩy (vd `_updatedAt:desc`) |
| `limit` | Mặc định 20, tối đa 200 |
| `offset` | Con trỏ phân trang |

### Response một collection

```jsonc
{
  "data": [ { "id": "...", "_collection": "articles", "_title": "...", "_updatedAt": "...", /* ...fields */ } ],
  "meta": { "totalHits": 12, "processingTimeMs": 3, "collection": "articles", "query": "ha noi", "limit": 20, "offset": 0, "liveChecked": true }
}
```

`collection` yêu cầu được validate thuộc về site của caller; collection không tồn
tại trả về `404`.

### Response cross-collection (toàn cục)

Khi bỏ trống `collection`, query fan-out qua mọi collection của site (mỗi
collection một lần search scope theo site) rồi gộp kết quả, mỗi hit gắn
`_collection` tương ứng. Fan-out giới hạn 20 collection mỗi request.

```jsonc
{
  "data": [ { "_collection": "articles", "id": "...", "_title": "..." }, { "_collection": "pages", "id": "...", "_title": "..." } ],
  "meta": { "totalHits": 7, "query": "ha noi", "collections": ["articles", "pages"], "truncated": false, "limit": 20, "offset": 0, "liveChecked": true }
}
```

Đây là nền cho command palette toàn cục của Studio (⌘K).

Khi một collection không tìm được (engine hoặc phép kiểm hit của nó bị lỗi), các
collection khác vẫn được trả về và `meta.failedCollections` nêu tên nó: kết quả
chưa đầy đủ, hãy thử lại. Chỉ các collection mà người gọi đọc được mới được nêu
tên. Collection chưa từng được index thì không có hit và không nằm trong danh sách.
Khi mọi collection đã thử đều lỗi, câu trả lời là `503 SERVICE_UNAVAILABLE`.

### Những hit nào được trả về

Index là một bản sao, được cập nhật sau mỗi lần ghi. Trước khi trả về bất cứ gì,
id của các hit được kiểm với item hiện tại theo điều kiện đọc của items API: cùng
site, cùng collection, chưa bị xoá, và thoả row rule của người gọi. Điều này áp
dụng cho mọi người gọi, kể cả site admin. Sau đó quyền theo field của người gọi
được áp dụng. `meta.liveChecked: true` cho biết server có làm việc này.

- **Một trang có thể ngắn hơn `limit`**, hoặc rỗng, vì hit không qua phép kiểm bị bỏ và không được thay thế. Tiếp tục phân trang bằng cách cộng `limit` vào `offset`.
- **`meta.totalHits`** là số hit được trả về khi người gọi có row rule hoặc whitelist field, nên nó không cho biết có bao nhiêu item bị ẩn. Với người gọi khác, đó là ước lượng của engine trừ số hit bị bỏ ở trang này. Khi tìm qua nhiều collection, nó đếm các hit đã gộp.
- **Giá trị trong hit** lấy từ index và có thể cũ hơn item. Hãy đọc item khi cần nội dung hiện tại.
- **Field mã hoá** không nằm trong document của search. Chúng không bao giờ được khớp hay trả về, bất kể ai tìm, và một `filter` hoặc `sort` nhắc tới field như vậy trả về `403 FIELD_FORBIDDEN`. Hãy đọc chúng qua items API, nơi kiểm quyền `read_decrypted`.
- Khi không chạy được phép kiểm, tìm trong một collection trả về `503 SERVICE_UNAVAILABLE`. Hit chưa kiểm không bao giờ được trả về.

### Tìm kiếm theo một ngôn ngữ

`locale=<code>` tìm trên nội dung mà người đọc ngôn ngữ đó nhận được:

- Field translatable được so khớp trên giá trị của ngôn ngữ đó. Khi item không có giá trị ở ngôn ngữ đó, giá trị lấy từ chuỗi fallback của site, rồi tới ngôn ngữ mặc định. Một từ chỉ có ở ngôn ngữ khác của một item đã có giá trị ở ngôn ngữ được yêu cầu thì không khớp.
- Field không translatable được so khớp như thường lệ, ở mọi ngôn ngữ.
- Mỗi hit trả về field translatable dưới dạng một giá trị văn bản của ngôn ngữ đó (hoặc `null`), và `_title` được suy ra từ các giá trị đó. Nội dung block trong hit giữ nguyên như đã lưu. Đọc item với `locale` để hiển thị.
- `meta.locale` nhắc lại ngôn ngữ. Ngôn ngữ không có hoặc đang tắt trả về `400 LOCALE_NOT_SUPPORTED`.
- Field có `searchable: false`, và field mà người gọi không đọc được, không được tìm.
- Chuỗi fallback được áp dụng lúc item được index. Search không có tham số `fallback`.

Không có `locale` thì không có gì thay đổi: mọi ngôn ngữ của field translatable đều được so khớp, và hit trả về map `{ "<code>": value }` đã lưu.

Indexer thêm văn bản theo từng ngôn ngữ vào mỗi document của collection có nội dung translatable, tại thời điểm item được ghi. Sau khi bạn thêm hoặc bật một ngôn ngữ, đổi chuỗi fallback, hoặc đánh dấu một field là translatable, các document sẵn có chưa có văn bản đó. Cho tới khi được reindex, tìm kiếm ở ngôn ngữ đó không tìm thấy các document này, và `meta.reindexRequired` liệt kê collection. Điều này vẫn đúng khi một số item đã được ghi lại: mỗi document ghi lại cấu hình ngôn ngữ lúc được index (`_l10nv`), và lượt tìm kiếm đếm các document được index theo cấu hình khác. Để reindex, xem [Reindex](#reindex).

### SDK

```typescript
import { search } from "@lumibase/sdk";

// Cross-collection (toàn cục)
const { data, meta } = await client.request(search("ha noi"));
// Một collection
await client.request(search("ha noi", { collection: "articles", limit: 10 }));
// One language
await client.request(search("ngua", { collection: "articles", locale: "vi" }));
```

## Hỗ trợ tiếng Việt

MeiliSearch chuẩn hóa dấu sẵn, nên query gõ **không dấu vẫn khớp nội dung có
dấu** — `ha noi` → "Hà Nội", `da nang` → "Đà Nẵng". Không cần cấu hình thêm cho
việc này.

Bên cạnh đó, index được cấu hình (`defaultIndexSettings`) với:

- **Stop words tiếng Việt** (`và`, `của`, `là`, `các`, …) để cải thiện độ liên quan.
- **Nâng ngưỡng typo-tolerance** (`oneTypo: 4`, `twoTypos: 8`) — tiếng Việt nhiều
  từ ngắn, fuzzy match quá mạnh sẽ gây nhiễu.
- **`_title`** chuẩn hóa được ưu tiên cao hơn các field searchable của collection.

## Auto-indexing

Hook chạy tự động:

- **Item create** → enqueue index job qua `QueueProvider`.
- **Item update** → re-index.
- **Item delete** → xóa khỏi index.

Worker `content-indexing` (`registerContentIndexingWorker`) đọc queue và gọi
`searchProvider.index(...)` / `delete(...)`. Docker/Node wire nó trong
`serve.ts`. Cloudflare Workers chạy cùng handler đó từ export `queue()`
(`apps/cms/src/cloudflare-content-queue.ts`), trên queue
`lumibase-content-indexing-<profile>` gắn binding `CONTENT_INDEXING_QUEUE`.
Trước backlog B131, Worker không có queue này, nên trên Workers index không
bao giờ nhận thay đổi nội dung. Khi không có queue, hoặc Worker không có
binding `content-indexing`, `ItemService` index trực tiếp (inline). Trên
Workers không có `MEILISEARCH_HOST`, consumer ack job mà không index.

Job được áp dụng theo thứ tự nhận được, và job lỗi được thử lại sau, khi các job
mới hơn của cùng item có thể đã chạy. Vì vậy worker đọc lại dòng item trước khi
áp dụng snapshot của `search:index`. Item đã xoá hoặc không còn tồn tại thì bị gỡ
khỏi index, nên một lần thử lại không thể làm item đã xoá xuất hiện lại. Mỗi job
mang `dataHash`, là SHA-256 của `data` đã lưu tại lần ghi tạo ra job đó. Nếu dữ
liệu đã lưu thay đổi kể từ đó, snapshot bị bỏ qua, vì lần ghi mới hơn đã enqueue
job riêng của nó. Việc này cần kết nối database trên cả hai runtime (`rotatorDb`
trên Docker, kết nối system trên Workers).

Job được enqueue trước khi có bước kiểm tra này không có `dataHash`. Worker chỉ
index job như vậy khi `data` của nó bằng dữ liệu đã lưu, nếu không thì bỏ job và
ghi cảnh báo, nên snapshot cũ không thể ghi đè entry mới hơn. Sau khi nâng cấp mà
queue vẫn còn job, chạy `lumibase reindex` để khôi phục entry mà job bị bỏ để lại
ở trạng thái cũ.

### Erasure, retention và crypto-shredding

Các đường này không được để lại bản sao trong search engine, nên chúng làm nhiều
hơn một lần xoá thông thường: gọi thẳng engine, đưa thêm một job `search:remove`
vào queue, và báo kết quả.

| Số đếm | Ý nghĩa |
|-------|---------|
| `removed` | Engine đã nhận yêu cầu xoá |
| `queued` | `MEILISEARCH_HOST` không được đặt ở nơi chạy, nên chỉ có job queue được gửi. Việc xoá chưa được xác nhận; một lượt [reindex](#reindex) kết thúc ở `complete` sẽ giải quyết |
| `skipped` | Không cấu hình cả engine lẫn queue |
| `failed` | Engine hoặc queue từ chối. Bản thân item đã bị xoá; document của nó có thể còn trong engine |

- **Erasure:** `POST /api/v1/admin/erasure/:id/execute` trả về các số đếm trong `search`, và mục audit `data_erased` giữ chúng kèm id (`failedIds`, tối đa 100). Khi có lỗi, yêu cầu ở trạng thái `failed` với `completedAt: null`: **item đã bị xoá, chỉ còn việc xoá khỏi search là chưa xong**. Gọi lại `execute` trên chính yêu cầu đó. Nó chỉ lặp lại việc xoá khỏi search, ghi `erasure_search_retried`, và yêu cầu chuyển sang `completed`.
- **Retention** (`hard_delete`, `crypto_shred`): mục audit `retention_applied` giữ cùng các số đếm và id. Item vẫn bị xoá đúng hạn kể cả khi engine ngừng hoạt động. Job queue được thử lại; nếu sau đó engine vẫn còn document, hãy [reindex](#reindex) collection đó.
- **Crypto-shredding** giữ lại item, nhưng document của nó bị xoá, và job index còn đang chờ không được áp dụng. Lần ghi hoặc reindex kế tiếp đưa item trở lại search với những gì items API vẫn hiển thị: các field không mã hoá.

Meilisearch áp dụng một yêu cầu xoá đã nhận theo kiểu bất đồng bộ. `removed` nghĩa là đã nhận.

### Reindex

Một lượt reindex ghi lại mọi item còn sống vào index, rồi xoá mọi document mà item của nó không còn sống: đã bị xoá, đã bị erasure, đang trong thùng rác, hoặc chưa từng tồn tại. Điều này áp dụng cho mọi collection. Document sẵn có được thay tại chỗ, nên item vẫn tìm được trong lúc chạy.

Từ dòng lệnh, với cùng env như server (`DATABASE_URL`, `MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`, `LUMIBASE_RUNTIME`):

```bash
lumibase reindex                      # every collection of every site
lumibase reindex --site <siteId>      # one site
lumibase reindex --site <siteId> --collection posts
```

Lệnh thoát với mã lỗi và nêu tên các index khi có index chưa làm xong.

Qua API, từng trang một: `POST /api/v1/search/reindex` (site admin) với `{ "collection": "posts", "cursor": null, "limit": 200 }`. Gọi lại với `nextCursor` được trả về cho tới khi nó là `null`. `limit` tối đa 500. Câu trả lời là `{ data: { … } }` với:

| Trường | Ý nghĩa |
|--------|---------|
| `indexed` | Số item lần gọi này gửi vào index. Bằng `0` khi đang kiểm document: cứ gọi tiếp |
| `failed` | Số item của trang này mà engine hoặc queue không nhận. Chỉ có khi có item như vậy; hãy chạy lại reindex |
| `nextCursor` | Vị trí để tiếp tục, hoặc `null` khi đã hết |
| `removed` | Số document không có item còn sống mà lần gọi này xoá. Engine áp dụng việc xoá sau đó, nên một document có thể được đếm hai lần |
| `orphanScan` | Ở trang cuối. `complete`: không còn document nào thiếu item còn sống. `partial`: chưa xác nhận được điều đó, vì index liên tục thay đổi hoặc search provider không liệt kê được document; hãy chạy lại vào lúc ít hoạt động hơn |

Khi không gửi được item nào của một trang, hoặc không gọi được engine để kiểm, lời gọi trả về `503`. Gọi lại với cùng cursor. Nếu engine từ chối xoá document của một item bị xoá trong lúc reindex đang chạy, document đó còn lại cho tới lần reindex kế tiếp; search không trả nó về.

## SearchProvider interface

```typescript
interface SearchProvider {
  index(collection: string, documents: Doc[]): Promise<void>;
  search(collection: string, query: string, options?: SearchOptions): Promise<SearchResult>;
  delete(collection: string, ids: string[]): Promise<void>;
  getIndex(collection: string): Promise<IndexInfo>;
  // Optional: the ids of all documents, page by page. A reindex needs it to finish as `complete`.
  documentIds?(collection: string, options: { offset: number; limit: number }): Promise<{ ids: string[]; total: number }>;
  configureIndex(collection: string, settings: SearchIndexSettings): Promise<void>;
}

interface SearchOptions {
  filter?: string;
  sort?: string[];
  limit?: number;
  offset?: number;
  attributesToRetrieve?: string[];
}
```

Filter, sort, phân trang được forward thẳng xuống MeiliSearch — xem
[MeiliSearch search reference](https://www.meilisearch.com/docs/reference/api/search)
để biết syntax.

## Nâng cấp

Chúng tôi khuyên nâng cấp: các thay đổi này nằm trong 2.7.0 và không được backport. Không có migration, không có setting, và không tắt được các phép kiểm.

**Sau khi nâng cấp, hãy [reindex](#reindex)** mọi collection có field mã hoá, và mọi collection từng có item bị erasure, crypto-shred hoặc bị chính sách retention xoá. Khi không chắc, chạy `lumibase reindex` cho toàn bộ instance. Trước lúc đó, document do phiên bản trước ghi vẫn nằm trong engine: field mã hoá của chúng được bỏ khỏi hit, nhưng một truy vấn vẫn có thể khớp trên các field đó.

Thay đổi nhìn thấy được:

- Người gọi có row rule tham chiếu cột hệ thống như `status` nhận được từ search cùng các item như từ items API.
- Item đã xoá không còn xuất hiện, và `totalHits` có thể thấp hơn số đếm của chính engine.
- Không còn tìm, lọc hay sắp xếp theo field mã hoá được nữa, và chúng không có trong hit.
- `meta.liveChecked` là trường mới, và `meta.failedCollections` xuất hiện khi một collection không tìm được. Lượt search qua nhiều collection trả về `503` khi không collection nào tìm được.
- Erasure, retention và crypto-shredding xoá document của search, và một yêu cầu erasure có thể kết thúc ở `failed` khi việc đó chưa được xác nhận.
- Một lượt reindex xoá document của các item không còn sống, ở mọi collection, và báo `orphanScan`. Nó cần nhiều lời gọi hơn trước; cứ đi theo `nextCursor`.

Để rollback, triển khai lại phiên bản trước. Không có dữ liệu nào cần khôi phục. Phiên bản trước ghi field mã hoá như cách cũ, nên hãy reindex lại sau khi bạn nâng cấp lần nữa.

## Agent runbook

| Bước | Việc cần làm |
|------|------------|
| Khám phá | Luôn bật, không có flag. `meta.liveChecked: true` trong response search cho biết phiên bản này có kiểm hit |
| Kiểm trước | Không migration, không biến môi trường. Liệt kê các collection có field mã hoá, từng có erasure hoặc có chính sách retention |
| Bật / tắt | Không thể, có chủ ý: phép kiểm quyền không có công tắc |
| Chỉnh sửa | Không có setting |
| Nâng cấp | Triển khai, rồi reindex các collection đó: xem [Nâng cấp](#nâng-cấp) |
| Xác minh | `GET /api/v1/search?q=a&limit=1` trả về `meta.liveChecked: true` và không có `meta.failedCollections`. Trang cuối của mỗi lượt reindex có `orphanScan: "complete"` và không trang nào có `failed`. Sau một lần erasure, `search.failed` là `0` |
| Rollback | Triển khai lại phiên bản trước |

## Multi-tenancy

Index name luôn là `{siteId}__{collection}` (xem `searchIndexName`). Mọi lệnh
index/search/delete đều đi qua helper này, và route `/search` còn validate
collection yêu cầu thuộc site của caller — nên một tenant không thể đặt tên hay
chạm tới index của tenant khác.

## Configuration

```bash
# Docker
MEILISEARCH_HOST=http://meilisearch:7700
MEILISEARCH_API_KEY=<master key>

# Cloudflare (MeiliSearch Cloud)
MEILISEARCH_HOST=https://<your-instance>.meilisearch.io
MEILISEARCH_API_KEY=<cloud api key>
```

## Alternatives

Xem `apps/docs/content/guides/tooling-recommendations.md` để biết các search
backend thay thế (Typesense, Elasticsearch) — swap bằng cách viết adapter mới cho
`SearchProvider`.
