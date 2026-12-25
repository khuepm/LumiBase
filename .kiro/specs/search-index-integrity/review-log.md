# Review log — `search-index-integrity` (v2.7.0 · E16, nhóm 1 + slice 1.5)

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

## Kết quả thực hiện

**Kiểm đột biến** (mỗi dòng: bỏ phép kiểm ⇒ số test đỏ; đã hoàn nguyên)

| Task | Đột biến | Đỏ |
|---|---|---|
| G1-T1 | (a) `permClause` · (b) `deletedAt` · (c) `scopeSite` · (d) `collectionId` · (e) cohort | 6 · 5 · 6 · 6 · 1 (`item-readable-ids`). (c) ban đầu không đỏ vì `collection_id` đã gắn với một site; thêm ca row của site khác mang id collection này |
| G1-T2 | (a) giữ mọi Hit · (b) rule trên Hit · (c) chỉ kiểm khi có rule | 20 · 19 · 10 (`search-live-check`, `search`, `search-hidden-fields`) |
| G1-T3 | (a) nuốt lỗi Live check · (b) tổng của engine · (c) không báo `failedCollections` | 3 · 4 · 3 |
| 1.5 | shred không xoá · hardDelete không báo · retry bỏ qua item mới · job thiếu `envelope` · nuốt lỗi engine · nuốt lỗi queue · worker bỏ qua DEK mất · retention thiếu engine · trạng thái che lỗi · route thiếu queue · cron thiếu engine · consumer Workers bỏ `envelope` | 3 · 5 · 1 · 1 · 4 · 1 · 1 · 3 · 4 · 1 · 1 · 1 |

**Test có sẵn đã sửa** (chủ ý, đúng danh sách của tasks.md): `search.test.ts`, `search-hidden-fields.test.ts`,
`search-locale.db.integration.test.ts`: spy `PermissionService.matches` chuyển thành spy `ItemService.readableIds` (ca locale chạy Live
check thật), và app giả đặt `c.env = {}` vì route nay dựng `ItemService`. Kỳ vọng về kết quả không đổi.
`cloudflare-cron-parity`, `cloudflare-content-queue`, `worker-queue-consumers.wiring`: chỉ thêm ca.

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
báo lỗi, erasure xoá đúng một tài liệu; `search-locale` cũng xanh với engine này.

**Giới hạn đã biết:** chưa đo trên Workers/Hyperdrive. `removed` nghĩa là engine
đã nhận yêu cầu, vì Meilisearch áp dụng bất đồng bộ.
