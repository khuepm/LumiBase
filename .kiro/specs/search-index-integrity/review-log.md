# Review log — `search-index-integrity` (v2.7.0 · E16, nhóm 1 + slice 1.5, 1.7, 1.8)

> Một vòng phản biện spec trước khi code, sau đó verdict trên diff thật. Lời văn trung tính (repo công khai).

## Vòng 1 — phản biện của implementer (2026-12-25)

| # | Chỗ trong spec | Phản biện | Bằng chứng | Cách tôi sẽ làm |
|---|---|---|---|---|
| O1 | Req 3.2/3.3, design §4.3 (`totalHits`) | **Đã rút, tôi đọc sai.** Tôi cho rằng người gọi ẩn danh luôn bị kẹp cohort `live` nên phải tính là Restricted | `effectivePublicationState(undefined, …)` trả `undefined`: chỉ kẹp khi request xin một cohort, mà `/search` không có tham số đó. `list` không tham số và Live check vì vậy cùng tập row | Giữ đúng spec: Restricted = rule hoặc whitelist. Test cho cả hai loại người gọi |
| O2 | Req 3.4 (cross-collection) | Đúng như viết: `merged.length` chỉ gồm Hit đã qua Live check và mask | `routes/search.ts` | Giữ, thêm test |
| O3 | Req 2.2, design §4.2 (cross-collection lỗi) | Chỉ log rồi trả `200` thì người gọi không phân biệt được "không có" với "không kiểm được" | `catch { return [] }` | Thêm `meta.failedCollections: string[]` (chỉ collection người gọi được `read`), cho cả lỗi Live check lẫn lỗi engine. Index chưa từng có (`index_not_found`) không phải lỗi. Studio palette hiện ghi chú; SDK, openapi, docs có trường này |
| O4 | Req 5.4, G1-T3 (`apps/cms/openapi.yaml`) | File chưa có path `/search`, nên không có "schema meta của /search" để sửa | `grep -n "/search" apps/cms/openapi.yaml` rỗng | Thêm path `GET /search` |
| O5 | OD-2 / design §10.1 ("diff chỉ là truyền `queue`") | Không đủ. (a) `cryptoShred` không gọi de-index; (b) `deindexItem` nuốt lỗi; (c) một job `search:index` còn chờ có thể ghi lại tài liệu sau khi shred, vì shred không đổi `data` nên `dataHash` vẫn khớp | Chạy thật: `search-erasure.db.integration.test.ts`, 4/4 ca đỏ trước khi sửa (erasure và retention × `hard_delete`, `crypto_shred`) | Xem dưới |

**Slice 1.5 (OD-2), thiết kế:**

- Trên các đường này việc xoá gọi thẳng engine (để biết kết quả) **và** đưa job `search:remove` vào queue (thử lại,
  chunk của retrieval). Kết quả mỗi item: `removed` (engine nhận), `queued` (không có engine cấu hình ở đây, chỉ vào
  queue), `skipped` (không cấu hình cả engine lẫn queue: không có index nào), `failed` (engine hoặc queue từ chối).
- Erasure: row vẫn bị xoá trước; kết quả nằm trong response của `execute` và metadata của audit `data_erased`. Có item
  `failed` ⇒ request có trạng thái `failed`, id còn lại lưu trong `scope.searchPending`; gọi lại `execute` chỉ làm lại
  việc xoá khỏi search, xong thì `completed`. Không migration.
- Retention: kết quả và id nằm trong metadata của audit `retention_applied`. Row không chờ engine: hạn lưu trữ không
  phụ thuộc vào search.
- Job `search:index` mang `envelope: true` khi row có DEK; worker thấy DEK đã mất thì xoá tài liệu thay vì ghi.

**Các nơi khác dùng search provider:**

| Nơi | Kiểm row hiện tại? |
|---|---|
| `routes/search.ts` GET | Có, sau nhóm 1. Studio palette, SDK `search()`, MCP server (`packages/mcp-server`, tool `search`) đều đi qua route này |
| `services/retrieval-service.ts` (agent chat, `/ai`, `/mcp` của CMS) | Có sẵn: `authorize()` đọc lại từng item bằng `ItemService.list` của người gọi, kèm version; `diagnostics` không trả cho người gọi bị hạn chế |
| `services/retrieval-index.ts`, `content-indexing-worker.ts`, `scripts/reindex.ts`, `POST /search/reindex` | Không trả nội dung cho người gọi (ghi/xoá/dọn index) |
| `routes/health.ts` | Chỉ `getIndex` |
| GraphQL, `routes/deliver.ts` | Không gọi search provider (`grep` toàn `apps/cms/src`) |

## Vòng 2 — slice 1.7 và 1.8 (2026-12-25)

| # | Chỗ trong spec | Phản biện | Bằng chứng | Cách làm |
|---|---|---|---|---|
| O6 | design §4.7 (con trỏ tiến theo số tài liệu được giữ, không bỏ sót khi engine xoá trễ) | Có thể bỏ sót. Phần đọc chồng lấn đếm tài liệu sống hai lần; khi lệnh xoá của nhiều trang cùng có hiệu lực, offset đã vượt phần chưa đọc | Trang 500: đọc 0-499 (100 mồ côi) ⇒ 400; đọc 400-899 trước khi xoá có hiệu lực ⇒ 800, trong khi phần chưa đọc bắt đầu ở 720. Ca `batch: 2`, `batch: 3` đỏ khi bỏ lượt quét lại | Một lượt nhiều trang có xoá, hoặc thấy tổng giảm, thì có lượt kế; `complete` chỉ khi cả lượt không thấy gì để xoá, hoặc một trang chứa cả index. Quá 10 lượt ⇒ `partial`. `documentIds` trả thêm `total` |
| O7 | design §4.7 (dọn lỗi chỉ được log như hiện nay) | Không phải thành công: người gọi thấy `nextCursor: null` | Ca `a removal the engine refuses…` | `503`, gọi lại cùng con trỏ. Trang ghi có `failed` khi engine hoặc queue không nhận item |
| O8 | design §4.7 (`orphans:<offset>` mở đầu ở request riêng) | Trang quét đầu chạy ngay trong request ghi cuối: collection nhỏ vẫn xong trong một lần gọi như trước | `search-locale` không đổi kỳ vọng | Mỗi request vẫn có tối đa một trang ghi và một lần liệt kê |
| O9 | design §4.6 (thay `_title` khi khác giá trị suy ra) | Chỉ khi Hit còn mang field mã hoá. Với tài liệu mới, field rich text đã thành text thuần nên giá trị suy ra từ Hit có thể khác dù không có gì phải giấu | `withoutEncryptedFields` | `_title` chỉ có thể đến từ một field còn nằm trong tài liệu |
| O10 | Req 5d với item đã crypto-shred | Row vẫn sống và items API vẫn trả field không mã hoá, nên reindex ghi lại tài liệu với đúng các field đó | Bản mã không còn DEK giống bản mã kế thừa không tiền tố, nên row không có dấu để nhận ra | Ghi rõ trong docs |

Reindex không còn giải mã gì, nên không dừng ở item đã mất khoá.

## Verdict 1 của research (diff tới `01178e0`): changes required

| # | Phát hiện | Xử lý |
|---|---|---|
| F1 | Lần thử lại của erasure chỉ xét id theo site, không theo collection | Dùng `liveItemIds` (site + collection). Ca "a retry removes the document when the id is in use in another collection only", đỏ trước khi sửa |
| F2 | Job xếp hàng trước nâng cấp, không có `envelope`, của item đã shred | Worker bỏ field mã hoá (1.7); ca "is taken out of a job queued before an item lost its key". Tài liệu còn lại chỉ có field mà items API vẫn trả (O10, research chấp nhận) |
| F3 | TS2353 trong `cloudflare-content-queue.test.ts` | Sửa kiểu |
| F4 | Reindex dừng ở item đã shred | Reindex không còn giải mã; ca "a reindex goes past an item whose key was destroyed" |
| F5 | CHANGELOG chưa nói không backport | Thêm |
| F6 | Request `failed` có `completedAt` | `null` cho tới khi việc xoá khỏi search xong; docs nói rõ item đã bị xoá |

O6 và O10 được research chấp nhận.

## Verdict 2 của research (diff tới `f6f08ea`): changes required

| # | Phát hiện | Xử lý |
|---|---|---|
| F7 | Pha quét của reindex phải xác nhận collection thuộc site như pha ghi | Route kiểm ở mọi lời gọi, `404` như pha ghi. Ca "the scan needs a collection of the site" |
| F8 | `indexItem` khi không có schema | Không index, tính là `failed`; `scripts/reindex.ts` cũng vậy. Ca "an item is not indexed while the schema…" |

O6 tới O10 được chấp nhận. Tên index: B419.

## Kết quả thực hiện

**Kiểm đột biến** (mỗi dòng: bỏ phép kiểm ⇒ số test đỏ; đã hoàn nguyên)

| Task | Đột biến | Đỏ |
|---|---|---|
| G1-T1 | (a) `permClause` · (b) `deletedAt` · (c) `scopeSite` · (d) `collectionId` · (e) cohort | 6 · 5 · 6 · 6 · 1 (`item-readable-ids`). (c) ban đầu không đỏ vì `collection_id` đã gắn với một site; thêm ca row của site khác mang id collection này |
| G1-T2 | (a) giữ mọi Hit · (b) rule trên Hit · (c) chỉ kiểm khi có rule | 20 · 19 · 10 (`search-live-check`, `search`, `search-hidden-fields`) |
| G1-T3 | (a) nuốt lỗi Live check · (b) tổng của engine · (c) không báo `failedCollections` | 3 · 4 · 3 |
| 1.5 | shred không xoá · hardDelete không báo · retry bỏ qua item mới · job thiếu `envelope` · nuốt lỗi engine · nuốt lỗi queue · worker bỏ qua DEK mất · retention thiếu engine · trạng thái che lỗi · route thiếu queue · cron thiếu engine · consumer Workers bỏ `envelope` | 3 · 5 · 1 · 1 · 4 · 1 · 1 · 3 · 4 · 1 · 1 · 1 |
| 1.7 | không bỏ field ở `indexItem` · ở worker · tên field trong `l10n` của job cũ · ở route · route chỉ bỏ cho người bị hạn chế · `filter`/`sort` không xét · `searchLocalizationFor` giữ field · giữ `_title` | 5 · 1 · 1 · 3 · 2 · 3 · 1 · 3 (`search-encrypted-fields`; trước khi sửa: các ca ghi, Hit, `filter`/`sort` đều đỏ) |
| 1.8 | chỉ dọn collection có ngôn ngữ · giấu lỗi dọn · tiến theo số id đã đọc · bỏ `scopeSite` · bỏ collection · tính cả thùng rác · không có lượt kế · không xét tổng giảm · đọc id bằng `search('')` · trần một lượt | 11 · 1 · 1 · 1 · 1 · 1 · 5 · 1 · 6 · 6 (`search-reindex-orphans`) |
| F9 | không trả 503 · coi "không có gì để tìm" là lỗi · không tính index chưa có là đã trả lời · một lỗi là đủ 503 | 2 · 1 · 1 · 4 (`search`) |
| F11 | không trả 503 · 503 cả khi chỉ lỗi một phần | 1 · 1 (`search-reindex-orphans`) |

**Test có sẵn đã sửa** (chủ ý, đúng danh sách của tasks.md): `search.test.ts`, `search-hidden-fields.test.ts`,
`search-locale.db.integration.test.ts`: spy `PermissionService.matches` chuyển thành spy `ItemService.readableIds` (ca locale chạy Live
check thật), và app giả đặt `c.env = {}` vì route nay dựng `ItemService`. Kỳ vọng về kết quả không đổi.
Slice 1.7: hai file route và `content-queue-fallback` dùng DB giả, nên thêm stub `SchemaService.getCompiled` (không field mã hoá).
`cloudflare-cron-parity`, `cloudflare-content-queue`, `worker-queue-consumers.wiring`: chỉ thêm ca.
F9: ca "never names a collection the caller cannot read" (`search.test.ts`) thêm một collection trả lời được, vì khi mọi collection đều lỗi
thì nay là 503; kỳ vọng `failedCollections` giữ nguyên. `search-locale`: ca reindex đi theo `nextCursor` tới hết khi chạy với engine thật
(quét từng trang, slice 1.8); với provider giả vẫn đòi `null` ngay.

**G1-T4, độ trễ.** Postgres 16 cục bộ, 1 000 000 dòng trong một collection (1,5 GB, 2 % đã soft delete), cache ấm. Câu SQL thật của
`readableIds`, đo bằng `auto_explain` (`log_analyze`), trung vị của khoảng 30 lần trở lên, id ngẫu nhiên mỗi lần. Cả 260 lần đều là Index
Scan trên `lumibase_items_pkey`.

| Số id | Không rule | `status` | Hai khoá `data` | Mốc design §7 |
|---|---|---|---|---|
| 20 | 0,26 ms | 0,26 ms | 0,19 ms | 0,21 / 0,18 / 0,16 |
| 200 | 1,72 ms | 1,84 ms | 1,49 ms | 1,26 / 1,27 / 1,32 |

Đầu-cuối của route với provider trong bộ nhớ (trung vị 150 lần mỗi bên, xen kẽ, không có cache schema): 20 Hit 2,94 ms so với 0,70 ms khi
bỏ Live check; 200 Hit 5,25 ms so với 1,47 ms. Phần thêm gồm cả việc đọc schema của collection.

**Meilisearch thật** (v1.7.6 cục bộ, cả hai adapter Docker và Workers): search qua nhiều collection, collection chưa từng index không bị
báo lỗi, erasure xoá đúng một tài liệu; `search-locale` cũng xanh với engine này. Slice 1.8: 2 500 tài liệu,
1 200 mồ côi, qua adapter Docker, adapter Workers và `scripts/reindex.ts`: còn đúng 1 300 tài liệu.

**Ca của phiên chất lượng**: `search-callers` (chuỗi đăng nhập thật, đối chứng `GET /items`) và `search-reindex-upgrade` (nâng cấp, ghi và
xoá trong lúc quét, hai lượt cùng lúc, CLI). `search-real-engine` chạy khi có `MEILI_TEST_HOST`: reindex 2 500 tài liệu và erasure; xanh với
v1.7.6. F10: `removed` có thể đếm một tài liệu hai lần vì cursor không mang được danh sách id; đã ghi trong docs và SDK, phần còn lại là B440.

**Toàn bộ kiểm tra** trên `c9ff197` (Postgres 16, Redis, `JWT_SECRET` như CI): CMS 13 188 xanh, 34 bỏ qua, 0 đỏ (4 shard, mỗi shard một
database); `packages/runtime` 344 và `packages/sdk` 329 xanh; `pnpm typecheck` 26/26 và `pnpm lint` 6/6 thành công.

**Giới hạn đã biết:** chưa đo trên Workers/Hyperdrive. `removed` nghĩa là engine
đã nhận yêu cầu, vì Meilisearch áp dụng bất đồng bộ. Trước khi reindex, một truy vấn vẫn có thể khớp trên field mã hoá của tài liệu
cũ. Một lần ghi đưa job index vào queue khi transaction của người gọi còn mở có thể mất tài liệu vì lượt dọn chạy cùng lúc, cho tới lần
ghi kế (nhóm 2).
