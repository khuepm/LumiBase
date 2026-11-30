---
version: 2
sourceLang: en
lastUpdated: 2026-11-30T20:38:04.221Z
translatedFrom: en
sourceHash: 3c4d195d644114eb
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-11-30T20:38:04.221Z
codeVerifiedHash: 3c4d195d644114eb
codeVerifiedClaims: 12
---

# Governed retrieval

Governed retrieval đưa cho AI skill những nội dung liên quan tới chỉ dẫn của nó, theo đúng các quy tắc tenant, row và field của items API, kèm một policy tường minh theo từng site về những gì được index hoặc được gửi tới provider bên ngoài. Thiết kế nằm ở ADR-016 (#1025); công việc thuộc epic #1027.

Trạng thái: đang phát triển trên `epic/1027-governed-retrieval`. Mặc định tắt.

## Bật lên thì thay đổi gì

- `aiContentAssist` lấy mẫu các item liên quan nhất tới chỉ dẫn, thay vì ba item được sửa gần nhất.
- Mỗi collection có thêm một search index thứ hai, `{siteId}__{collection}__rag`, bên cạnh index full-text. Mỗi document trong đó là một *chunk*: văn bản của đúng một field của một item.
- Kết quả retrieval được đọc lại qua `ItemService` trước khi dùng, nên một item đã xoá, một field đã bị thu hồi quyền hay một lần sửa mà index chưa cập nhật kịp không bao giờ được trả lời từ index.

## Cách bật

1. Chạy MeiliSearch (`MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`).
2. Đặt `LUMIBASE_RETRIEVAL_INDEX=true`. Khi đó consumer của queue `content-indexing` giữ chỉ mục chunk khớp với dữ liệu ở mỗi lần tạo, sửa và xoá.
3. Tuỳ chọn: cấu hình một provider embedding và một provider rerank (`EMBEDDING_PROVIDER`, `RERANK_PROVIDER`, `VOYAGE_API_KEY`, xem [Biến môi trường](../deployment/environment-variables.md)) và cấp cho site các grant chuyển dữ liệu mà chúng cần (bên dưới). Không có chúng thì retrieval là lexical.

Item có sẵn vào chỉ mục chunk ở lần ghi tiếp theo, hoặc tất cả cùng lúc bằng `rebuildRetrievalIndex` (`apps/cms/src/services/retrieval-index.ts`).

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
- Hybrid search chỉ embed query khi có grant `transfer` lớp `internal` tới provider embedding; nếu không, nó chạy lexical và báo `query-transfer-denied`.
- Rerank chỉ chạy khi query và mọi candidate đều được phép gửi tới reranker; nếu không thì bỏ qua và báo `rerank-transfer-denied`.

## Caller quan sát được gì

Một caller bị giới hạn bởi row rule hoặc danh sách field được phép chỉ nhận các item nhìn thấy được, và không nhận gì đếm được những thứ nó không thấy: không có score của engine hay reranker, không có số candidate, không có metadata về cửa sổ. Field bị ẩn không bao giờ là candidate, vì query đã được lọc theo các field đọc được trước khi xếp hạng.

Còn một tín hiệu tồn dư, đã được ghi lại: row rule mà index không biểu diễn được thành filter sẽ được kiểm tra sau khi xếp hạng. Khi đủ nhiều row bị ẩn khớp một query đến mức lấp đầy cửa sổ candidate (gấp năm lần số lượng yêu cầu), số item nhìn thấy trả về sẽ ít hơn. Test trong `apps/cms/src/services/__tests__/retrieval.test.ts` ghim cả các trường hợp được bảo vệ lẫn tín hiệu tồn dư này.

## Provider model

Embedding, rerank và generation được cấu hình riêng, và tất cả đều đi qua một đường phân giải, `apps/cms/src/services/ai-provider-resolution.ts`. Không đăng ký gì thì lời gọi phân giải từ cấu hình instance. Một deployment có thể đăng ký resolver `aiProviders` (`registerPlatformSeams`) trả về, theo từng site và thao tác, một provider, một model, một mã đích và tên secret của instance cần dùng. Resolver lỗi hoặc thiếu credential thì lời gọi dừng với `503 AI_PROVIDER_RESOLUTION_FAILED`; không có chuyện ngầm đổi sang provider khác.

## Đánh giá

`pnpm -F @lumibase/cms eval:retrieval` chạy bộ R02 trong `apps/cms/eval/retrieval/`: 80 query thuộc bảy nhóm trên một corpus fixture có site thứ hai, bản nháp và field ẩn. Tiêu chí Gate A trong `criteria.v1.json` đã được chốt trước khi bất kỳ ứng viên nào được so với baseline lexical, và split held-out bị từ chối cho tới khi dataset được người duyệt.
