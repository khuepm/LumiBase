---
version: 12
sourceLang: en
lastUpdated: 2026-12-23T10:19:03.871Z
translatedFrom: en
sourceHash: 0406887d8d6ca062
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-23T17:54:22.175Z
codeVerifiedHash: 0406887d8d6ca062
codeVerifiedClaims: 24
---

# Governed retrieval

Governed retrieval đưa cho AI skill những nội dung liên quan tới chỉ dẫn của nó, theo đúng các quy tắc tenant, row và field của items API, kèm một policy tường minh theo từng site về những gì được index hoặc được gửi tới provider bên ngoài. Thiết kế nằm ở ADR-016 (#1025); công việc thuộc epic #1027.

Trạng thái: đã phát hành cùng epic #1027. Mặc định tắt (`LUMIBASE_RETRIEVAL_INDEX`).

## Bật lên thì thay đổi gì

- `aiContentAssist` lấy mẫu các item liên quan nhất tới chỉ dẫn, thay vì ba item được sửa gần nhất.
- Mỗi collection có thêm một search index thứ hai, `{siteId}__{collection}__rag`, bên cạnh index full-text. Mỗi document trong đó là một *chunk*: văn bản của đúng một field của một item.
- Kết quả retrieval được đọc lại qua `ItemService` trước khi dùng, nên một item đã xoá, một field đã bị thu hồi quyền hay một lần sửa mà index chưa cập nhật kịp không bao giờ được trả lời từ index.

## Cách bật

1. Chạy MeiliSearch (`MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`).
2. Đặt `LUMIBASE_RETRIEVAL_INDEX=true`. Khi đó consumer của queue `content-indexing` giữ chỉ mục chunk khớp với dữ liệu ở mỗi lần tạo, sửa và xoá.
3. Tuỳ chọn: cấu hình một provider embedding và một provider rerank (`EMBEDDING_PROVIDER`, `RERANK_PROVIDER`, `VOYAGE_API_KEY`, xem [Biến môi trường](../deployment/environment-variables.md)) và cấp cho site các grant chuyển dữ liệu mà chúng cần (bên dưới). Không có chúng thì retrieval là lexical.

Item có sẵn vào chỉ mục chunk ở lần ghi tiếp theo, hoặc tất cả cùng lúc bằng `rebuildRetrievalIndex` (`apps/cms/src/services/retrieval-index.ts`). Phải rebuild sau khi bật embedding hoặc đổi `EMBEDDING_MODEL` / `EMBEDDING_DIMENSIONS`: vector có phiên bản theo model và số chiều, và không bao giờ được so sánh giữa hai phiên bản.

## Engine

| `LUMIBASE_RETRIEVAL_ENGINE` | Nơi lưu | Cần |
| --- | --- | --- |
| `meili` (mặc định) | index `__rag` bên cạnh mỗi index full-text | MeiliSearch; hybrid search cần Meilisearch 1.11 trở lên |
| `pgvector` | bảng `lumibase_retrieval_chunks` (`apps/cms/src/services/retrieval-vector-store.ts`) | PostgreSQL có extension `vector` (pgvector 0.8 trở lên để quét HNSW có lọc) |

Migration `0076_retrieval_vectors` chỉ tạo bảng pgvector khi extension có sẵn, và không làm gì ở nơi khác. Bảng lưu cả status của item, nên row rule theo status lọc candidate ngay trong engine; index Meilisearch cũng vậy. Vector search sắp các khoảng cách bằng nhau theo id của chunk, nên row bị ẩn không thể đổi thứ tự kết quả nhìn thấy qua các điểm hoà.

## Policy data egress (B179)

Được đọc một item không có nghĩa là được index nó hay gửi nó cho bên thứ ba. Setting `aiRetrieval` của site chứa hai loại grant, theo từng lớp dữ liệu:

- `index`: nội dung thuộc lớp đó được đưa vào chỉ mục chunk do deployment vận hành.
- `transfer` tới một đích: nội dung thuộc lớp đó được rời tới đích ấy, ví dụ một nhà cung cấp model cho embedding hoặc rerank, hoặc một index được host bên ngoài.

Lớp dữ liệu lấy từ định nghĩa field: `none`, `internal`, `pii`, `phi`, cộng thêm `encrypted` cho field mã hoá. Một query do người gõ được xem là `internal`.

```json
POST /api/v1/settings
{
  "key": "aiRetrieval",
  "value": {
    "grants": [
      { "action": "index", "dataClass": "none" },
      { "action": "index", "dataClass": "internal" },
      { "action": "transfer", "dataClass": "none", "destinationId": "voyage" },
      { "action": "transfer", "dataClass": "internal", "destinationId": "voyage" }
    ],
    "semanticRatio": 0.5
  }
}
```

- Không có setting `aiRetrieval`: field `none` và `internal` được index, không có gì được chuyển ra ngoài.
- Một policy đã lưu thay thế hoàn toàn mặc định đó. Policy sai định dạng thì từ chối tất cả.
- Field mã hoá không bao giờ được chia chunk: indexer đọc dữ liệu đã lưu và không giải mã.
- Hybrid search chỉ embed query khi có grant `transfer` lớp `internal` tới provider embedding; nếu không, nó chạy lexical và báo `query-transfer-denied`. Embedding query bị trừ vào budget embedding của site; khi budget từ chối (hoặc không đếm được) thì provider không được gọi, search chạy lexical và báo `query-embedding-quota`.
- Rerank chỉ chạy khi query và mọi candidate đều được phép gửi tới reranker; nếu không thì bỏ qua và báo `rerank-transfer-denied`.
- Rerank bị trừ vào budget rerank của site trước khi gọi (`apps/cms/src/services/rerank-quota.ts`): `AI_SITE_RERANK_REQUESTS_PER_HOUR` (mặc định `1000`) và `AI_SITE_RERANK_TOKENS_PER_DAY` (mặc định `5000000`); site có thể siết chặt cả hai trong setting `aiRerank` (`requestsPerHour`, `budgetPerDay`), không bao giờ nới rộng; `0` là tắt rerank. Đơn vị là token vì reranker tính tiền theo token: token của query × số tài liệu + token của các tài liệu, giữ chỗ theo ước tính của budget embedding và chốt theo số token provider báo về. Lời gọi bị từ chối, hoặc khi không đếm được quota, không gọi provider: các item được trả về theo thứ tự của engine, báo là `rerank-quota`. Lời gọi rerank lỗi ở phía provider, hoặc chạy quá 10 giây, vẫn giữ phần đã trừ quota và cũng trả kết quả theo thứ tự của engine, báo là `rerank-failed`; nguyên nhân được ghi log kèm status và đếm trong `lumibase_ai_rerank_failures_total` theo lý do (`auth`, `client`, `server`, `timeout`, `invalid`, `network`, `other`). Mỗi lời gọi gửi tối đa 100 candidate (phần còn lại giữ thứ tự của engine phía sau), text của mỗi candidate tối đa một chunk (1200 ký tự), và query tối đa 2000 ký tự, cắt theo code point nên không bao giờ tách đôi một ký tự. Field của setting `aiRerank` hoặc `aiEmbedding` có mặt nhưng không hợp lệ thì được hiểu là `0`, không bao giờ là không có giới hạn của site, và API settings từ chối lưu giá trị như vậy (`400 SETTING_INVALID`). Các lần từ chối được đếm trong `lumibase_ai_rerank_refusals_total`.

## Caller quan sát được gì

Một caller bị giới hạn bởi row rule hoặc danh sách field được phép chỉ nhận các item nhìn thấy được, và không nhận gì đếm được những thứ nó không thấy: không có score của engine hay reranker, không có số candidate, không có metadata về cửa sổ. Field bị ẩn không bao giờ là candidate, vì query đã được lọc theo các field đọc được trước khi xếp hạng.

Còn một tín hiệu tồn dư, đã được ghi lại: row rule mà index không biểu diễn được thành filter sẽ được kiểm tra sau khi xếp hạng. Khi đủ nhiều row bị ẩn khớp một query đến mức lấp đầy cửa sổ candidate (gấp năm lần số lượng yêu cầu), số item nhìn thấy trả về sẽ ít hơn. Test trong `apps/cms/src/services/__tests__/retrieval.test.ts` ghim cả các trường hợp được bảo vệ lẫn tín hiệu tồn dư này.

## Provider model

Embedding, rerank và generation được cấu hình riêng, và tất cả đều đi qua một đường phân giải, `apps/cms/src/services/ai-provider-resolution.ts`. Không đăng ký gì thì lời gọi phân giải từ cấu hình instance. Một deployment có thể đăng ký resolver `aiProviders` (`registerPlatformSeams`) trả về, theo từng site và thao tác, một provider, một model, một mã đích và tên secret của instance cần dùng. Resolver lỗi hoặc thiếu credential thì lời gọi dừng với `503 AI_PROVIDER_RESOLUTION_FAILED`; không có chuyện ngầm đổi sang provider khác.

## Kiểm soát chi phí embedding

Mỗi vector là một lần gọi có tính phí tới provider embedding, và mỗi lần ghi item trên một collection có text truy xuất được đều reconcile lại các chunk của item đó. Indexer (`apps/cms/src/services/retrieval-index.ts`) giới hạn chi phí đó như sau:

- **Phát hiện thay đổi.** Mỗi chunk đã embedding được lưu trong `lumibase_retrieval_embeddings` (migration `0077_retrieval_embedding_cache`) cùng SHA-256 của text và `model@dimensions` đã dùng. Chunk có hash và version còn khớp thì dùng lại vector; chỉ text mới hoặc đã đổi mới được gửi tới provider, và các text giống hệt nhau chỉ gửi một lần. Vector được lưu ngay khi provider trả lời, trước khi ghi vào engine, nên job bị queue retry sau khi engine lỗi không phải trả tiền lại.
- **Budget.** Mỗi lần gọi embedding, cả tài liệu lẫn query, đều bị trừ vào quota embedding của site trước khi gửi (`apps/cms/src/services/embedding-quota.ts`): `AI_SITE_EMBEDDING_REQUESTS_PER_HOUR` (mặc định `2000`) và `AI_SITE_EMBEDDING_TOKENS_PER_DAY` (mặc định `5000000`). Site có thể siết chặt cả hai trong setting `aiEmbedding` (`requestsPerHour`, `budgetPerDay`), không bao giờ nới rộng; `0` là tắt embedding. Embedding query dùng bộ đếm riêng với cùng giới hạn, nên lưu lượng tìm kiếm không thể tiêu hết budget giữ cho index cập nhật. Một request đơn lẻ vượt budget trong ngày sẽ được chia nhỏ và thử lại trước khi bị từ chối. Bộ đếm dùng phép tăng nguyên tử của cache runtime; nếu cache không dùng được thì lời gọi bị từ chối. Token được giữ chỗ theo ước tính (ký tự ASCII tính 4 ký tự một token, mọi ký tự khác tính một token) và chốt theo số token provider báo về, nếu provider có báo. Các lần từ chối được đếm trong `lumibase_ai_embedding_refusals_total`.
- **Bị từ chối thì giảm chất lượng, không xóa.** Khi quota từ chối một lời gọi, revision hiện tại của item vẫn được index: chunk giữ vector đã có trong cache, phần còn lại được ghi không có vector, nên item vẫn tìm được theo lexical. Job không bị đánh dấu lỗi. Worker ghi log `retrieval embedding refused by the site budget` kèm mã (`AI_EMBEDDING_QUOTA_EXCEEDED`, `AI_EMBEDDING_BUDGET_EXCEEDED` hoặc `AI_EMBEDDING_QUOTA_UNAVAILABLE`) và kết quả, được đếm trong `lumibase_retrieval_embedding_deferrals_total`:
  - `requeued`: một job `retrieval:reconcile` có delay bổ sung vector sau khi cửa sổ reset (cộng thêm jitter), tối đa 4 lần trong một chuỗi. Mỗi lần giao hàng bị hoãn tối đa 12 giờ; job đến trước khi cửa sổ reset sẽ chờ tiếp mà không tốn một lần thử;
  - `deduplicated`: item đã có job đang chờ (mỗi item một job, dù được ghi bao nhiêu lần);
  - `dropped`: chờ cũng không giúp được (giới hạn `0`, hoặc một đoạn text lớn hơn cả budget trong ngày);
  - `exhausted`: chuỗi đã hết 4 lần thử.

  Sau `dropped` hoặc `exhausted`, lần sửa item kế tiếp sẽ thử lại, và `lumibase reindex --retrieval [--site <id>] [--collection <name>]` dựng lại chỉ mục chunk: chunk không đổi dùng lại vector đã cache, chỉ phần còn thiếu mới được embedding, và vẫn trừ vào cùng budget.
- **Giới hạn.** Mỗi item được index tối đa 16 field text, 32 chunk mỗi field và tổng cộng 128 chunk; mỗi request tới provider mang tối đa 96 text. Một lần bulk create hoặc update xếp một job `retrieval:reconcile` cho mỗi collection và mỗi 100 item, để text của chúng được embedding chung trong ít request nhất có thể (nếu không xếp được job đó thì chuyển sang một job cho mỗi item). Một lần reconcile embedding và ghi tối đa 1024 chunk mỗi đợt.

Retry: queue `content-indexing` giao một job lỗi tổng cộng 3 lần trên cả hai runtime (Cloudflare `max_retries = 2`, sau đó vào dead-letter queue; Docker BullMQ `attempts: 3` với backoff lũy thừa).

## Đánh giá

`pnpm -F @lumibase/cms eval:retrieval` chạy bộ R02 trong `apps/cms/eval/retrieval/`: 80 query thuộc bảy nhóm trên một corpus fixture có site thứ hai, bản nháp và field ẩn. Mỗi chiến lược còn được chạy trên một corpus đối chứng đã bỏ hết dữ liệu ẩn; kết quả nào khác với đối chứng thì tính là rò rỉ. Tiêu chí Gate A trong `criteria.v1.json` đã được chốt trước khi bất kỳ ứng viên nào được so với baseline lexical, và split held-out bị từ chối cho tới khi dataset được người duyệt.

`pnpm -F @lumibase/cms eval:retrieval:gate` áp các tiêu chí đó lên một báo cáo held-out (`apps/cms/eval/retrieval/gate.ts`). Quyết định mà nó hỗ trợ được ghi ở [R06](../architecture/decisions/adr-016-r06.md).
