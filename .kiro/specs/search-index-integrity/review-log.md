# Review log — `search-index-integrity` (v2.7.0 · E16, nhóm 1 + slice 1.5)

> Một vòng phản biện spec trước khi code, sau đó verdict trên diff thật. Lời văn trung tính (repo công khai).

## Vòng 1 — phản biện của implementer (2026-12-25)

| # | Chỗ trong spec | Phản biện | Bằng chứng | Cách tôi sẽ làm |
|---|---|---|---|---|
| O1 | Req 3.2/3.3, design §4.3 (`totalHits`) | "Không bị hạn chế" chỉ xét rule và whitelist. Người gọi bị kẹp cohort `live` (`effectivePublicationState`) cũng không đọc được mọi row, nên tổng của engine trừ số Hit bị bỏ **trong Window** vẫn đếm item họ không đọc được | `item-service-factory.ts` kẹp `publicationState` cho anonymous và end user; `list` áp `publicationStateClause` | Người gọi có cohort được tính là Restricted: `totalHits = data.length`. Test + đột biến |
| O2 | Req 3.4 (cross-collection) | Đúng như viết: `merged.length` chỉ gồm Hit đã qua Live check và mask | `routes/search.ts` | Giữ, thêm test |
| O3 | Req 2.2, design §4.2 (cross-collection lỗi) | Chỉ log rồi trả `200` thì người gọi không phân biệt được "không có" với "không kiểm được" | `catch { return [] }` | Thêm `meta.failedCollections: string[]` (chỉ collection người gọi được `read`), cho cả lỗi Live check lẫn lỗi engine. Index chưa từng có (`index_not_found`) không phải lỗi. Studio palette hiện ghi chú; SDK, openapi, docs có trường này |
| O4 | Req 5.4, G1-T3 (`apps/cms/openapi.yaml`) | File chưa có path `/search`, nên không có "schema meta của /search" để sửa | `grep -n "/search" apps/cms/openapi.yaml` rỗng | Thêm path `GET /search` |
| O5 | OD-2 / design §10.1 ("diff chỉ là truyền `queue`") | Không đủ. (a) `cryptoShred` không gọi de-index; (b) `deindexItem` nuốt lỗi; (c) một job `search:index` còn chờ có thể ghi lại tài liệu sau khi shred, vì shred không đổi `data` nên `dataHash` vẫn khớp | Chạy thật: `search-erasure.db.integration.test.ts`, 4/4 ca đỏ trước khi sửa (erasure và retention × `hard_delete`, `crypto_shred`) | Xem dưới |

**Slice 1.5 (OD-2), thiết kế:**

- Trên các đường này việc xoá gọi thẳng engine (để biết kết quả) **và** đưa job `search:remove` vào queue (thử lại,
  chunk của retrieval). Kết quả mỗi item: `removed` (engine nhận), `queued` (không có engine cấu hình ở đây, chỉ vào
  queue), `failed` (engine hoặc queue từ chối, hoặc không có cả hai).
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
