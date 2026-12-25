---
version: 7
lastUpdated: 2026-12-20T08:58:13.826Z
sourceLang: en
translatedFrom: en
sourceHash: b0be9b78425e7501
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-20T08:58:13.826Z
codeVerifiedHash: b0be9b78425e7501
codeVerifiedClaims: 16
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
  "meta": { "totalHits": 12, "processingTimeMs": 3, "collection": "articles", "query": "ha noi", "limit": 20, "offset": 0 }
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
  "meta": { "totalHits": 7, "query": "ha noi", "collections": ["articles", "pages"], "truncated": false, "limit": 20, "offset": 0 }
}
```

Đây là nền cho command palette toàn cục của Studio (⌘K).

### Tìm kiếm theo một ngôn ngữ

`locale=<code>` tìm trên nội dung mà người đọc ngôn ngữ đó nhận được:

- Field translatable được so khớp trên giá trị của ngôn ngữ đó. Khi item không có giá trị ở ngôn ngữ đó, giá trị lấy từ chuỗi fallback của site, rồi tới ngôn ngữ mặc định. Một từ chỉ có ở ngôn ngữ khác của một item đã có giá trị ở ngôn ngữ được yêu cầu thì không khớp.
- Field không translatable được so khớp như thường lệ, ở mọi ngôn ngữ.
- Mỗi hit trả về field translatable dưới dạng một giá trị văn bản của ngôn ngữ đó (hoặc `null`), và `_title` được suy ra từ các giá trị đó. Nội dung block trong hit giữ nguyên như đã lưu. Đọc item với `locale` để hiển thị.
- `meta.locale` nhắc lại ngôn ngữ. Ngôn ngữ không có hoặc đang tắt trả về `400 LOCALE_NOT_SUPPORTED`.
- Field có `searchable: false`, và field mà người gọi không đọc được, không được tìm.
- Chuỗi fallback được áp dụng lúc item được index. Search không có tham số `fallback`.

Không có `locale` thì không có gì thay đổi: mọi ngôn ngữ của field translatable đều được so khớp, và hit trả về map `{ "<code>": value }` đã lưu.

Indexer thêm văn bản theo từng ngôn ngữ vào mỗi document của collection có nội dung translatable, tại thời điểm item được ghi. Sau khi bạn thêm hoặc bật một ngôn ngữ, đổi chuỗi fallback, hoặc đánh dấu một field là translatable, các document sẵn có chưa có văn bản đó. Cho tới khi được reindex, tìm kiếm ở ngôn ngữ đó không tìm thấy các document này, và `meta.reindexRequired` liệt kê collection. Điều này vẫn đúng khi một số item đã được ghi lại: mỗi document ghi lại cấu hình ngôn ngữ lúc được index (`_l10nv`), và lượt tìm kiếm đếm các document được index theo cấu hình khác. Reindex bằng CLI bên dưới, hoặc từng trang qua API:

`POST /api/v1/search/reindex` (site admin) với `{ "collection": "posts", "cursor": null, "limit": 200 }` trả về `{ data: { collection, indexed, nextCursor } }`. Gọi lại với `nextCursor` cho tới khi nó là `null`. `limit` tối đa 500. Trang cuối còn xoá các document vẫn được index theo cấu hình ngôn ngữ cũ mà item không còn tồn tại, và báo số lượng trong `removed`; document của item còn tồn tại không bao giờ bị xoá.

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

### Reindex CLI

Build lại index từ database (khởi tạo instance mới, hoặc rebuild sau thay đổi):

```bash
lumibase reindex                      # every collection of every site
lumibase reindex --site <siteId>      # one site
lumibase reindex --site <siteId> --collection posts
```

Yêu cầu cùng env như server (`DATABASE_URL`, `MEILISEARCH_HOST`,
`MEILISEARCH_API_KEY`, `LUMIBASE_RUNTIME`).

## SearchProvider interface

```typescript
interface SearchProvider {
  index(collection: string, documents: Doc[]): Promise<void>;
  search(collection: string, query: string, options?: SearchOptions): Promise<SearchResult>;
  delete(collection: string, ids: string[]): Promise<void>;
  getIndex(collection: string): Promise<IndexInfo>;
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
