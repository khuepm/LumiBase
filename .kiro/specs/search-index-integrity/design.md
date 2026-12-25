# Design — `search-index-integrity` (v2.7.0 · E16)

> Đi kèm `requirements.md`. Mọi `file:line` là của ứng viên v2.7.0 tại `74cc5ce`; đường dẫn tính
> từ `apps/cms/src/` trừ khi ghi đủ. **[Đã đo]** là điều tôi đã chạy trong phase 1 (phép thử cục
> bộ, không commit). **[Chỉ đọc]** là điều rút ra từ đọc code, chưa chạy. Chi tiết của phép thử
> đã gửi điều phối và cố ý không nằm trong file này.

## 1. Quyết định chính

| # | Quyết định | Vì sao | Đã cân nhắc và bỏ |
|---|---|---|---|
| K1 | Live check là một method hẹp mới trên `ItemService`: `readableIds(collection, ids)`, dùng `this.perm(collection, 'read')` + `permissions.whereFor` + `publicationStateClause` như `list` | Một nơi biên dịch rule cho cả items API lẫn search; route không tự viết SQL quyền | (a) Gọi `list(collection, { filter: { id: { _in } } })` như `retrieval-service.ts:468`: đúng nhưng đọc `data`, giải mã, mask và dựng relation cho tối đa 200 dòng mà Nhóm 1 không dùng. (b) Viết truy vấn trong `routes/search.ts`: nhân đôi điều kiện đọc, sẽ lệch khi `list` thêm điều kiện |
| K2 | Bỏ hẳn phép đánh giá rule trên Hit (`permissionService.matches(p, hit)`, `routes/search.ts:173,403,482`) | Snapshot không có các cột mà rule được phép tham chiếu (`STRUCTURAL_FIELDS`, `services/permission-dsl.ts:42-50`), nên phép đánh giá đó không tương đương SQL **[Đã đo]** | Giữ cả hai (rule trên Hit rồi Live check): phép thứ nhất vẫn bỏ nhầm Hit hợp lệ khi rule nhắc tới cột hệ thống |
| K3 | Live check cho mọi người gọi, không chỉ Restricted caller | Item đã xoá mà lần xoá khỏi index thất bại hiện được trả cho cả admin **[Đã đo]** | Chỉ kiểm khi có row rule: tiết kiệm một truy vấn ~0,2 ms, để lại Hit ma |
| K4 | Nội dung Hit ở Nhóm 1 vẫn là Snapshot | Dựng lại từ Live row đụng tới giải mã và phần per-language (`localizeSearchHit`), quá lớn cho một bản phát hành sắp xong | Dựng lại từ row ngay (`buildSearchDocument` trên row vừa đọc): đúng hơn, chuyển sang Nhóm 2 (Req 9, §10) |
| K5 | Không lấp đầy trang ở Nhóm 1; `offset`/`limit` vẫn là Window của engine; đúng một lần gọi engine cho mỗi collection | Lấp đầy mà không đổi hợp đồng thì client tăng `offset` theo `limit` nhận trùng lặp. Muốn tránh trùng lặp phải trả con trỏ; con trỏ là offset của engine thì cho Restricted caller biết có bao nhiêu Hit bị ẩn trong đoạn đã quét, trái với Req 3.5; con trỏ mờ (ký/mã hoá) là việc của Nhóm 2. Trang ngắn với Restricted caller là hành vi **đang có** **[Đã đo]**; Nhóm 1 không làm nó tệ hơn về bản chất | Vòng lấy thêm + `nextOffset`: đúng hướng, cần đổi hợp đồng và client (Req 10) |
| K6 | Không flag, không migration | Phép kiểm quyền không được tắt (D14); không có trạng thái mới để lưu | Flag `search.live-check` để tắt khi chậm: số đo ở §7 không biện minh cho một công tắc bỏ kiểm quyền |
| K7 | Nhóm 2 không thêm bảng outbox: thử lại qua queue sẵn có + sweep theo `updated_at` | CDC outbox (`packages/database/src/schema/cdc.ts:130`) chỉ được ghi khi site bật feed, ghi sau commit kiểu best-effort và đã mask PII **[Chỉ đọc]**, nên không thay được; sweep đọc thẳng `lumibase_items` thì bắt được cả đường ghi không qua `ItemService` | Bảng `search_index_pending`: bền hơn giữa hai lần sweep nhưng thêm migration, RLS, test hai site cho một việc mà sweep đã phủ |

## 2. Kết quả tái lập B181 (tóm tắt)

Phép thử cục bộ: Postgres 16 thật, `ItemService` thật (đường ghi index trực tiếp), route
`GET /api/v1/search` thật, `PermissionService.matches` thật; `canAccess` được thay bằng một quyền
`read` cho trước; search provider trong bộ nhớ có thể làm lỗi `index`/`delete`. Đối chứng là
`ItemService.list` của cùng người gọi.

| # | Tình huống | Search và items API | Ghi chú |
|---|---|---|---|
| T0 | Index khoẻ, rule trên field trong `data`, item rời khỏi rule | Khớp | Đối chứng |
| T1 | Như T0 nhưng lần ghi index thất bại | **Lệch** | B181 đúng như ghi, với rule trên field trong `data` |
| T2 | Soft delete / hard delete, lần xoá khỏi index thất bại | **Lệch**, cả với người gọi không bị hạn chế | `totalHits` cũng đếm Hit đó |
| T3 | Index khoẻ, rule trên cột hệ thống | **Lệch** | Không cần lỗi nào; nằm ngoài mô tả của B181 |
| T4 | Quyền field đổi | Khớp | Mask dùng quyền hiện tại lúc truy vấn |
| T5 | Restricted caller, `limit` nhỏ | Trang ngắn, `totalHits` theo trang | Hành vi đang có |

Kết luận: B181 **tái lập được**; epic không co lại. Ví dụ cụ thể mà B181 nêu (rule trên `status`,
item chuyển `published` → `draft`) lại **không** tái lập đúng như viết, vì T3. Nhóm 1 đóng T1, T2,
T3 ở phía đọc. Nhóm 2 sửa nguyên nhân ở phía ghi.

## 3. Chỗ portfolio nói chưa đúng về code

1. `item-service.ts:3606,3650` đã trôi: chỗ nuốt lỗi nay ở `services/item-service.ts:3662-3665`
   (`indexItem`) và `:3712-3715` (`deindexItem`).
2. Portfolio gắn "lỗi index/de-index chỉ log" cho **B216**. B216 là chuyện khác (oracle 1 bit
   qua `_title`); việc chỉ log là một phần của B181.
3. "Search lọc theo row rule trên bản chụp trong index" đúng, nhưng thiếu ý quan trọng hơn: bản
   chụp **không chứa** các cột mà rule được phép tham chiếu (T3). Sửa việc ghi index cho thật
   bền cũng không đóng được T3; chỉ kiểm trên Live row mới đóng.
4. "Outbox + retry cho index": queue đã retry khi **handler** lỗi (BullMQ 3 lần,
   `packages/runtime/src/adapters/docker/queue.ts:31-36`; Workers `max_retries = 2` + DLQ không
   có consumer, `apps/cms/wrangler.toml:168-173`) **[Chỉ đọc]**. Chỗ không có retry là khi
   `enqueue` ném lỗi và khi service được dựng thiếu `search`/`queue`.
5. "Rủi ro: độ trễ search tăng": đã đo, §7. Một lượt khứ hồi Postgres cho mỗi collection.
6. Retrieval của agent **đã** kiểm Live row và phiên bản (`services/retrieval-service.ts:462-493`);
   lỗ chỉ nằm ở `routes/search.ts` và ba client đi qua nó: Studio search palette, SDK
   (`packages/sdk/src/rest/index.ts:73`), MCP tool `search`
   (`packages/mcp-server/src/tools/search-media.ts:27`). GraphQL và `routes/deliver.ts` không
   đọc search provider.

## 4. Live check

### 4.1 `ItemService.readableIds`

File: `services/item-service.ts`, đặt cạnh `list`.

```ts
/**
 * Of `ids`, those that exist in `collectionName`, are not deleted, and the
 * active principal may read: the same site, collection, row-rule and
 * publication-state conditions as `list`, without loading `data`.
 */
async readableIds(collectionName: string, ids: readonly string[]): Promise<Set<string>>
```

- `ids` rỗng ⇒ trả `Set` rỗng, không truy vấn.
- `coll = await this.resolveCollection(collectionName)` (ném `NOT_FOUND` như `list`).
- `perm = await this.perm(collectionName, 'read')` (ném `FORBIDDEN` khi bị từ chối);
  `permClause = this.permissions?.whereFor(perm) ?? undefined`, đúng như `list`.
- Một câu `SELECT id FROM lumibase_items WHERE` `scopeSite(items.siteId, siteId)` `AND`
  `collection_id = coll.id` `AND id = ANY(ids)` `AND deleted_at IS NULL` `AND permClause` `AND`
  `publicationStateClause(this.deps.publicationState)`.
- Khử trùng id trước khi truy vấn; nhiều hơn 500 id thì ném `VALIDATION` (route không bao giờ
  gửi quá 200).
- Không ghi activity, không ghi field-access log, không phát event: đây không phải một lần đọc
  nội dung.

Điều kiện đọc của `list` còn có `params.status`, filter của client, tree scope: đều là tham số
của request items, không phải quyền, nên không thuộc Live check.

### 4.2 `routes/search.ts`

- Dựng một `ItemService` cho request (`itemServiceForRequest(c)`), dùng chung cho mọi collection.
- `visibleHits` nhận thêm tập id Readable thay cho callback `matches`:

```ts
const ids = result.hits.map((h) => String((h as { id?: unknown }).id ?? '')).filter(Boolean);
const readable = ids.length > 0 ? await itemService.readableIds(name, ids) : new Set<string>();
// trong vòng lặp: if (!readable.has(String(hit.id))) continue;  rồi mask như cũ
```

- Hit không có `id` dạng chuỗi/số ⇒ bỏ.
- Nhánh một collection: lời gọi nằm trong `try` hiện có ⇒ lỗi thành `503` (Req 2.1).
- Nhánh cross-collection: lời gọi nằm trong `try` của từng collection ⇒ collection đó trả `[]`;
  thêm `console.warn('[search] live check failed', { siteId, collection, err: formatSafeError(err) })`.
  `catch {}` hiện tại nuốt mọi lỗi không log (`routes/search.ts:407-410`); chỉ thêm log, không
  đổi kết quả.
- `PermissionService.canAccess` vẫn được route gọi trước engine (để quyết định 403 và để mask);
  `readableIds` gọi lại nó qua `ItemService`, kết quả lấy từ bundle đã cache trong request.

### 4.3 Tổng số và `meta`

| Người gọi | `meta.totalHits` |
|---|---|
| Restricted, một collection | `data.length` (không đổi) |
| Không hạn chế, một collection | `max(data.length, result.totalHits - dropped)`, `dropped` = số Hit của Window bị Live check bỏ |
| Cross-collection | `merged.length` (không đổi; `merged` nay đã qua Live check) |

`meta.liveChecked: true` ở cả hai nhánh. Không có `dropped` trong response (Req 3.5).

Trang ngắn: với người gọi không hạn chế chỉ xảy ra khi index còn tài liệu của item đã xoá, tức
hiếm và tự hết sau Nhóm 2. Với Restricted caller đã xảy ra từ trước (T5).

### 4.4 Các nơi đọc search provider

| Nơi đọc | Kết luận |
|---|---|
| `routes/search.ts` `GET /` (`:236,241`) | Nhận Live check (epic này) |
| Studio search palette, SDK `search()`, MCP tool `search` (`packages/mcp-server/src/tools/search-media.ts:27`) | Gọi `GET /api/v1/search` qua HTTP ⇒ được phủ |
| Retrieval của agent (`services/retrieval-service.ts:389`), dùng bởi skill `aiContentAssist` qua `routes/ai.ts` và `routes/mcp.ts` | Không cần: `authorize()` (`:462-493`) đọc row qua `ItemService.list` của request, bỏ row không còn, row ngoài rule và row có phiên bản khác index; snippet lấy từ row |
| `routes/search.ts:259` (dò `stale`), `:299` (dọn mồ côi sau reindex) | Chỉ trả số đếm 0/1 cho `reindexRequired` hoặc chạy cho admin; không trả nội dung |
| `services/retrieval-index.ts:400,723` | Bảo trì index, không trả cho người gọi |
| `routes/health.ts:157` | `getIndex('_health')` |
| GraphQL, `routes/deliver.ts` | Không đọc search provider (`graphql/schema-builder.ts:498-499` ghi rõ) |

G1-T2 có một test wiring quét `apps/cms/src` tìm `.search.search(` / `search.search(` ngoài danh
sách trên, để một nơi đọc mới phải được xét.

### 4.5 Slice 1.5 — gỡ tài liệu khi erasure, retention, crypto-shred (Req 5b)

Thiết kế do implementer đề xuất ở vòng phản biện (O5), research chấp nhận:

- `ErasureService` và `sweepRetention` nhận `search`/`queue` từ runtime
  (`routes/admin-erasure.ts:42`, `scheduler-worker.ts:254`).
- Việc gỡ gọi engine trực tiếp để biết kết quả, đồng thời enqueue `search:remove`.
- `ItemService.cryptoShred` (`item-service.ts:2881`) gỡ tài liệu; hiện không gọi `deindexItem`.
- Kết quả từng item vào response của `execute` và metadata audit.
- Erasure gỡ thất bại: row vẫn xoá, request thành `failed`, id còn nợ lưu trong
  `scope.searchPending`, `execute` lần sau chỉ thử lại việc gỡ. Không migration.
- Job index mang `envelope: true`; worker gỡ tài liệu khi DEK không còn, để một job đến muộn
  không ghi lại tài liệu (Req 5b.7).

Điều research yêu cầu thêm: audit `data_erased` vẫn được ghi ở lần `execute` đầu với số row đã
xoá (bằng chứng xoá không phụ thuộc engine); lần thử lại không ghi `data_erased` thứ hai với số
đếm khác; `subjectHash` không đổi khi `scope` có thêm `searchPending`.

### 4.6 Slice 1.7 — field mã hoá (Req 5c)

Phía ghi:

- `ItemService.indexItem` (`item-service.ts:3628`) bỏ các field `encrypted` của schema đã biên
  dịch khỏi `data` **trước** khi dựng job hoặc tài liệu, ở cả hai nhánh (queue, trực tiếp).
  `dataHash` không đổi (băm của dữ liệu đã lưu).
- `searchLocalizationFor` (`services/search-localization.ts:44`) loại field mã hoá khỏi
  `fields`, `blocks`, `plain` ⇒ không có lá `_l10n` / `_flat` và không vào
  `attributesToSearchOn`.
- Worker (`content-indexing-worker.ts`, `processSearchIndexJob`): đọc danh sách field mã hoá
  của collection (cache theo batch) và bỏ chúng khỏi `payload.data` trước `buildSearchDocument`,
  để job xếp hàng từ trước nâng cấp không ghi giá trị cũ.
- Bỏ khoá, không ghi giá trị thay thế: một chuỗi thay thế vẫn là text tìm được và vẫn có thể
  thành `_title`.

Phía đọc (`routes/search.ts`), cho mọi người gọi, trước `maskSearchHit`:

- lấy tập field mã hoá từ `schemaService.getCompiled(collection)`;
- bỏ các khoá đó khỏi Hit; tính lại `deriveTitle(id, phần còn lại, _lang)`; nếu khác `_title`
  đã lưu thì ghi đè `_title`. Không bỏ Hit: item vẫn đọc được, chỉ giá trị là không;
- `unreadableSearchAttribute` coi field mã hoá là không đọc được với mọi người gọi (kể cả khi
  `fields = ['*']`).

Đã kiểm các đường lân cận **[Chỉ đọc]**: adapter không yêu cầu highlight/snippet/`_formatted`
của engine (`packages/runtime/src/adapters/*/search.ts`); retrieval index bỏ qua field mã hoá
và đọc dữ liệu đã lưu, không giải mã (`services/retrieval-index.ts:24,215`); embedding chỉ được
tạo từ chunk của retrieval index. Không nơi nào trong ba đường đó cần đổi.

Giới hạn còn lại sau slice này (B415): tài liệu cũ nằm trong engine tới khi operator reindex;
trong lúc đó truy vấn không có `locale` vẫn có thể khớp trên chúng.

### 4.7 Slice 1.8 — reindex dọn mọi tài liệu mồ côi (Req 5d)

Hiện trạng: `removeOrphanedDocuments` (`routes/search.ts:282-316`) chỉ chạy cho collection có
`SearchLocalization`, chỉ xét tài liệu có `_l10nv` cũ hoặc thiếu, và đọc id bằng `search('')` với
`offset`, nên dừng ở trần phân trang của engine (Meilisearch mặc định 1000 kết quả cho một
truy vấn, bất kể `offset`) **[Chỉ đọc]**.

Thiết kế:

- `SearchProvider` có thêm `documentIds(index, { offset, limit })`, đọc qua API liệt kê tài
  liệu của engine (Meilisearch: `GET /indexes/{uid}/documents?fields=id`), không qua search nên
  không chịu trần phân trang. Cài ở cả hai adapter (`packages/runtime/src/adapters/docker/search.ts`,
  `cloudflare/search.ts`) và các provider giả trong test.
- Reindex có hai pha dùng chung `nextCursor`: pha ghi (như hiện nay, keyset theo id của item),
  rồi pha dọn với con trỏ dạng `orphans:<offset>`. Mỗi request của pha dọn đọc một trang id
  (tối đa `limit`, trần 500 như pha ghi), hỏi Postgres các id sống trong trang đó
  (`site_id`, `collection_id`, `deleted_at IS NULL`), gỡ phần còn lại, rồi trả con trỏ kế.
- Con trỏ tiến thêm **số tài liệu được giữ** của trang. Một lượt như vậy **không đủ** khi engine
  áp dụng lệnh xoá trễ: trang sau đọc lại một đoạn đã đọc và đếm tài liệu sống trong đoạn đó
  lần nữa, nên khi lệnh xoá có hiệu lực con trỏ đã đi quá và bỏ sót tài liệu (implementer chỉ
  ra bằng ví dụ ở vòng phản biện; lập luận ban đầu của research ở đây là sai). Vì vậy pha dọn
  chạy theo **lượt**: một lượt gỡ được tài liệu nào, hoặc thấy tổng số tài liệu của engine giảm,
  thì được theo sau bởi một lượt nữa. `documentIds` trả thêm `total` cho việc này.
- Pha dọn là `orphanScan: 'complete'` chỉ sau một lượt không gỡ gì, hoặc khi một trang chứa cả
  index (một lần đọc). Hết số lượt tối đa (hằng số cố định) mà chưa đạt thì trả
  `orphanScan: 'partial'`. Không lượt nào gỡ tài liệu của row sống (Req 5d.4): mỗi trang hỏi
  Postgres ngay trước khi gỡ. Response mỗi request có `removed`.
- Item đã crypto-shred vẫn là Live row và items API vẫn trả các field không mã hoá của nó; sau
  slice 1.7 reindex ghi lại tài liệu của nó không có field mã hoá, cùng nội dung items API cho
  thấy. Đây là hành vi chủ ý (row không có dấu hiệu "đã shred" để loại hẳn khỏi search) và
  được ghi trong docs.
- Provider không có `documentIds` (provider của bên thứ ba): rơi về cách cũ và trả
  `orphanScan: 'partial'` (Req 5d.5).
- Client có sẵn (`apps/cms/scripts/reindex.ts`, Studio nếu có nút reindex, CLI) chỉ cần tiếp
  tục vòng `nextCursor` như đang làm; kiểm lại rằng không client nào tự dừng khi `indexed = 0`.

## 5. Ma trận quyền (sau Nhóm 1)

| Người gọi | Collection không có quyền `read` | Row ngoài rule | Row đã xoá | Field ngoài whitelist | Hit của site khác |
|---|---|---|---|---|---|
| Anonymous (role `public`) | 403 / bỏ qua ở cross-collection | bỏ (SQL) | bỏ | mask | không thể: index theo `siteId` + Live check theo `siteId` |
| User / API key có row rule | như trên | bỏ (SQL) | bỏ | mask | như trên |
| User không có rule | — | — | bỏ | mask nếu có whitelist | như trên |
| Admin của site | — | — | bỏ | — | như trên |

`/api/v1/search` nằm trong allowlist anonymous (`middleware/auth.ts:735-737`), nên dòng đầu là
bề mặt công khai. `POST /search/reindex` không đổi (`requireSiteAdmin`).

## 6. Lỗi và đồng thời

- Item bị sửa giữa lúc engine trả lời và lúc Live check chạy: Live check thắng, vì nó chạy sau.
- Item bị sửa sau Live check, trước khi response đi: cùng cửa sổ với một lần đọc items API.
- Quyền đổi giữa request: `PermissionService` dùng một bundle cho cả request, nên mask và Live
  check cùng một phiên bản quyền.
- Rule có magic var không phân giải được: `compileWhere` sinh `false` (fail closed,
  `permission-dsl.ts:164-167`) ⇒ không Hit nào qua.

## 7. Độ trễ **[Đã đo]**

Postgres 16 cục bộ, một collection 1 000 000 dòng (1,5 GB, `data` ~1,2 KB mỗi dòng, 2 % đã soft
delete), cache ấm, trung vị của 5 lần `EXPLAIN ANALYZE`. Kế hoạch: Index Scan trên
`lumibase_items_pkey (site_id, id)`.

| Số id | Không rule | `status = …` | Hai điều kiện trên `data->>` |
|---|---|---|---|
| 20 (mặc định) | 0,21 ms | 0,18 ms | 0,16 ms |
| 200 (trần) | 1,26 ms | 1,27 ms | 1,32 ms |

Cộng một lượt khứ hồi tới Postgres cho mỗi collection (cross-collection: tối đa 20, song song).
Chưa đo: Hyperdrive trên Workers, cache nguội, rule có subquery sang collection liên quan
(#1256). Implementer đo lại theo Req 4.4.

## 8. Mô hình đe doạ (Nhóm 1)

| Đe doạ | Sau Nhóm 1 |
|---|---|
| Index chậm hoặc sai so với row (ghi thất bại, đường ghi bỏ qua index) | Hit bị bỏ nếu row không còn Readable |
| Rule tham chiếu cột không có trong tài liệu | Rule chạy trên row |
| Tài liệu của collection đã xoá rồi tạo lại cùng tên | Bỏ, trừ khi id trùng một item mới (khoá chính do người gọi chọn); khi đó Hit mang nội dung cũ của một id đang Readable. Đóng ở Req 8.3 / Req 9 |
| Oracle đếm qua `totalHits` | Không đổi với Restricted caller |
| Oracle thời gian (Live check nhanh/chậm theo số Hit) | Không đáng kể; số Hit engine trả đã ảnh hưởng thời gian từ trước |
| Giá trị cũ của field đọc được còn trong Hit | **Còn** (K4); Nhóm 2 |
| Nội dung còn nằm trong engine sau khi item bị xoá | **Còn** ở phía lưu trữ, không còn trả qua API; Nhóm 2 |

## 9. Nâng cấp và rollback

- Không migration (`0098` bỏ), không env, không flag, không reindex.
- Chạy lẫn N-1 và N trong lúc rolling deploy: pod N-1 trả lời như cũ, pod N kiểm; không có
  trạng thái chung.
- Rollback: triển khai lại code cũ.
- Thay đổi hành vi nhìn thấy được, ghi CHANGELOG + mục "Upgrade" của docs: (a) người gọi có rule
  trên cột hệ thống nay nhận kết quả khớp items API (trước đó có thể rỗng); (b) item đã xoá
  không còn xuất hiện; (c) `totalHits` của người gọi không hạn chế có thể nhỏ hơn tổng của
  engine; (d) `meta.liveChecked`.

## 10. Nhóm 2 (v2.8.0) — phác thảo

Thứ tự đề xuất, mỗi mục là một slice độc lập:

1. **Wiring** **[Chỉ đọc]**: các `ItemService` dựng thiếu `search`/`queue` làm `indexItem` /
   `deindexItem` thành no-op: erasure (`services/erasure-service.ts:65-68`), retention
   (`services/scheduler-worker.ts:254`), import nền (`services/import-service.ts:343-347`),
   release theo lịch (`services/release-service.ts:122-125`), resume của environment apply
   (`services/environments/apply-job.ts:748-761`), `ai-chat-run-worker.ts:132-138`,
   `ai-automation-ops.ts:257-261`. Truyền `queue` vào và thêm test wiring. Riêng erasure và
   retention đã chuyển về v2.7.0 (§4.5).
2. **Job chỉ mang id** (Req 6): bỏ `data`/`dataHash`/`l10n` khỏi payload, worker đọc row và tự
   lấy `SearchLocalization`. Đồng thời hết lớp lỗi "hash lệch nên bỏ job" khi một đường ghi thô
   đổi `data`.
3. **Thử lại** (Req 7): `enqueue` lỗi ⇒ rơi về ghi trực tiếp; vẫn lỗi ⇒ để sweep bắt. Consumer
   cho DLQ trên Workers.
4. **Sweep** (Req 8): theo `items_site_coll_updated_idx`, dấu mốc theo site trong cache; quét
   mồ côi theo trang id của index (mẫu: `removeOrphanedDocuments`, `routes/search.ts:282-316`).
   Đăng ký ở `serve.ts` (`leaderLockedCallback`) và `cloudflare-cron-parity.ts`; phải an toàn
   khi chạy chồng. Các đường ghi thô (`editorial-service.ts:187`, `scheduler-worker.ts:115,167`,
   `schema-service.ts:1945,2005`, `dependents-service.ts:374`) cần chắc là có cập nhật
   `updated_at`, nếu không sweep không thấy.
5. **Vòng đời index** (Req 8.3): `SearchProvider.deleteIndex`, gọi khi xoá/đổi tên collection
   và xoá site.
6. **Nội dung từ Live row + phiên bản** (Req 9), **field mã hoá** (Req 9.2), **trang đầy + con
   trỏ** (Req 10).

## 11. Backlog đề xuất (B410–B419)

Implementer thêm vào `.kiro/steering/out-of-scope-backlog.md` ở task tài liệu, lời văn trung tính.

| Id | Tóm tắt | Nhóm |
|---|---|---|
| B410 | Trang search ngắn hơn `limit` khi Hit bị bỏ; cần lấp đầy + con trỏ | 2 (Req 10) |
| B411 | Một số service ghi item được dựng thiếu `search`/`queue` nên không cập nhật index | 2 (Req 7.2) |
| B412 | Một số đường ghi `lumibase_items` không qua `ItemService` nên không phát job index | 2 (Req 7.3) |
| B413 | Lỗi `enqueue` của job index không được thử lại; không có đối soát định kỳ (phần còn lại của B181) | 2 (Req 7, 8) |
| B414 | Index không bị xoá khi xoá/đổi tên collection hoặc xoá site | 2 (Req 8.3) |
| B415 | Sau slice 1.7: index có từ trước nâng cấp cần operator reindex; chưa tự reindex khi nâng cấp hoặc khi một field được đổi thành `encrypted` | 2 (Req 9.2) |
| B416 | Nội dung Hit là Snapshot, có thể chậm hơn row | 2 (Req 9.1) |
| B417 | Consumer queue trên Workers có vẻ làm rơi `l10n` của job index (`cloudflare-content-queue.ts:46-51`) **[Chỉ đọc]** | 2 |
| B418 | `apps/cms/scripts/reindex.ts`: phân trang OFFSET không ORDER BY, không xoá mồ côi | 2 |

B181 đóng một phần sau Nhóm 1 (phía đọc); đóng hẳn sau Nhóm 2. Hàng Setup Impact `660`: `n/a`
(không seed, không env, không bước wizard).

## 12. Agent runbook (hợp đồng §1) — nội dung cho docs

| Năng lực | Nhóm 1 |
|---|---|
| Discover | Luôn bật, không có flag. `meta.liveChecked: true` trong mọi response search cho biết bản đang chạy có Live check |
| Preflight | Không có điều kiện: không migration, không env |
| Enable / disable | Không áp dụng (không tắt được, có chủ ý; lệch với hợp đồng theo cùng lý do của D14) |
| Modify | Không có cấu hình |
| Upgrade | Mục "Upgrade" trong `features/search.md`; không cần reindex |
| Verify | `GET /api/v1/search?q=…&limit=1` ⇒ `meta.liveChecked === true` và không có `meta.failedCollections`; response của erasure `execute` cho biết kết quả gỡ từng item |
| Roll back | Triển khai lại bản trước; không có dữ liệu để hoàn nguyên |

## 13. Giả định chưa kiểm

- Mọi mục **[Chỉ đọc]** ở §3.4, §10, §11.
- `readableIds` với rule tham chiếu collection liên quan (#1256): `whereFor` không nhận alias
  nên dùng bảng `items` mặc định, như `list`. Chưa chạy.
- Meilisearch thật trả `id` đúng kiểu đã ghi (chuỗi). Phép thử dùng provider trong bộ nhớ.

## 14. Quyết định còn mở cho điều phối

- **OD-1 (đã chốt):** dựng nội dung Hit từ Live row ⇒ v2.8.0.
- **OD-2 (đã chốt):** erasure, retention hard-delete và crypto-shred gỡ tài liệu ⇒ slice 1.5,
  v2.7.0 (§4.5). Mọi writer khác ⇒ Nhóm 2.
- **OD-3 (đã chốt):** B415 và B417 ⇒ Nhóm 2, v2.8.0.
- **OD-4 (đã chốt):** không có vòng lấy thêm ở v2.7.0: một lần gọi engine, trang có thể ngắn
  và được ghi trong docs; con trỏ mờ ở Nhóm 2.
- **OD-5 (đã chốt):** field mã hoá ⇒ slice 1.7, v2.7.0 (§4.6).
