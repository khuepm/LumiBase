# Requirements Document — `search-index-integrity` (v2.7.0 · E16)

> Status: **Spec phase 1** (research), đã cập nhật theo quyết định của điều phối và vòng phản
> biện của implementer (2026-12-25). Nhóm 1, gồm cả slice 1.5, 1.7 và 1.8, là **bắt buộc** cho v2.7.0: owner
> chốt không backport, bản sửa chỉ có ở v2.7.0.
> Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E16 · `agent-operability-contract.md` ·
> backlog B181 (`.kiro/steering/out-of-scope-backlog.md`). Cây nguồn khảo sát: ứng viên v2.7.0 tại
> `74cc5ce`.
> Số đặt chỗ: migration `0098` (**không dùng** ở nhóm 1, xem design §9), Setup Impact `660–669`,
> backlog `B410–B419`.
> Phạm vi được chia: **Nhóm 1** là tối thiểu cho v2.7.0; **Nhóm 2** chuyển sang v2.8.0. Đánh giá
> retrieval (`eval:retrieval:gate` trong CI) và endpoint retrieval độc lập **không** thuộc epic này.

## Introduction

`GET /api/v1/search` trả lời bằng tài liệu lấy từ search index. Index là một bản sao được cập
nhật sau khi ghi, theo kiểu best-effort, và không chứa mọi thứ mà quyền đọc của một item phụ
thuộc vào. Items API thì quyết định quyền đọc trên row hiện tại trong Postgres. Hai đường đọc vì
vậy có thể trả lời khác nhau cho cùng một người gọi.

B181 ghi điều này là một suy luận chưa đo. Phase 1 đã đo bằng một phép thử cục bộ (Postgres thật,
`ItemService` thật, route thật, search provider giả điều khiển được lỗi): hai đường đọc **lệch
nhau được**, và nguyên nhân rộng hơn "lần ghi index thất bại". Kết quả chi tiết đã gửi điều phối;
phần tóm tắt trung tính ở design §2.

Epic này làm cho search chỉ trả những item mà items API cũng trả cho cùng người gọi tại thời điểm
đó (Nhóm 1), rồi làm cho index tự lành khi một lần ghi thất bại hoặc bị bỏ qua (Nhóm 2).

## Glossary

- **Hit**: một tài liệu search engine trả về cho một truy vấn.
- **Snapshot**: nội dung của Hit, tức tài liệu như lúc được ghi vào index
  (`buildSearchDocument`, `apps/cms/src/services/search-document.ts:48`).
- **Live row**: dòng `lumibase_items` hiện tại, cùng `site_id` và cùng collection, có
  `deleted_at IS NULL`.
- **Readable**: Live row thoả row rule `read` của người gọi, được biên dịch bằng chính
  `PermissionService.whereFor` mà `ItemService.list` dùng (`item-service.ts:1380-1393`), cộng
  `publicationStateClause` của request.
- **Live check**: phép kiểm một lô id của Hit với Postgres, trả về tập id Readable.
- **Restricted caller**: người gọi có row rule hoặc field whitelist khác `['*']` trên collection
  (`rowRestricted` / `fieldRestricted`, `routes/search.ts:78-85`).
- **Window**: đoạn `[offset, offset + limit)` trong thứ hạng của engine.
- **Cohort caller**: người gọi mà request bị kẹp vào một publication cohort
  (`publicationState` khác `undefined` trên `ItemService` của request). Được coi là Restricted
  caller ở mọi chỗ nói về tổng số.

## Requirements — Nhóm 1 (v2.7.0)

### Requirement 1 — Mọi Hit được kiểm với Live row

**User Story:** Là owner của site, tôi muốn search không bao giờ trả một item mà người gọi không
đọc được qua items API ngay lúc đó, để index chậm hay sai không trở thành một đường đọc thứ hai.

#### Acceptance Criteria

1. WHEN `GET /api/v1/search` nhận Hit từ engine THEN route SHALL chạy Live check cho các id đó
   trước khi trả bất kỳ Hit nào, ở cả nhánh một collection lẫn nhánh cross-collection.
2. Một Hit SHALL chỉ được trả khi id của nó Readable. Hit có row đã soft-delete, đã hard-delete,
   thuộc site khác, thuộc collection khác, hoặc không thoả row rule SHALL bị bỏ.
3. Live check SHALL dùng **cùng** hàm biên dịch rule với `ItemService.list`; route SHALL NOT còn
   đánh giá row rule trên Snapshot. (Snapshot không mang mọi cột mà rule được phép tham chiếu, nên phép đánh giá
   trên Snapshot không tương đương với SQL.)
4. Live check SHALL áp cho **mọi** người gọi, kể cả người không bị hạn chế và admin: một item đã
   xoá không được trả cho ai.
5. Live check SHALL được lọc theo `site_id` của request và theo `collection_id` phân giải từ tên
   collection trong site đó; id trùng ở site khác hay collection khác SHALL NOT làm Hit được giữ.
6. Field mask (`maskSearchHit`), phép bỏ Hit theo `_title` (#738), guard filter/sort
   (`unreadableSearchAttribute`) và phần per-language SHALL giữ nguyên hành vi; chúng chạy trên
   các Hit đã qua Live check.
7. Nội dung của Hit được trả ở Nhóm 1 vẫn là Snapshot (đã mask theo quyền field hiện tại). Giá
   trị một field mà người gọi đọc được có thể chậm hơn row; đây là giới hạn đã biết, đóng ở
   Nhóm 2 (Req 9).

### Requirement 2 — Fail closed

**User Story:** Là operator, tôi muốn một sự cố ở Postgres hay ở engine không bao giờ biến thành
kết quả chưa kiểm.

#### Acceptance Criteria

1. IF Live check ném lỗi ở nhánh một collection THEN route SHALL trả `503`
   `SERVICE_UNAVAILABLE` như lỗi engine hiện nay và SHALL NOT trả Hit nào.
2. IF Live check hoặc engine ném lỗi cho một collection ở nhánh cross-collection THEN collection
   đó SHALL đóng góp 0 Hit, các collection khác không bị ảnh hưởng, lỗi SHALL được log bằng
   `formatSafeError` kèm `siteId` và tên collection (không kèm dữ liệu item), và tên collection
   SHALL nằm trong `meta.failedCollections`. Danh sách này SHALL chỉ chứa collection mà người
   gọi có quyền `read`; index chưa tồn tại (`index_not_found`) SHALL NOT tính là lỗi.
   IF **mọi** collection được search đều lỗi (ít nhất một collection đã được thử) THEN route SHALL
   trả `503` như nhánh một collection, không trả `200` với `data` rỗng.
3. WHEN engine không trả Hit nào THEN route SHALL NOT gọi Postgres cho Live check.
4. Hành vi khi `runtime.search` vắng (`503`) và khi engine lỗi (`503`) SHALL không đổi.

### Requirement 3 — Phân trang và tổng số khi Hit bị bỏ

**User Story:** Là client, tôi muốn biết chính xác trang và tổng số nghĩa là gì khi một số Hit bị
bỏ, và muốn phân trang hiện có không sinh trùng lặp.

#### Acceptance Criteria

1. `offset` và `limit` SHALL tiếp tục chỉ Window trong thứ hạng của engine. Một trang SHALL có
   thể ngắn hơn `limit` khi Hit bị bỏ; route SHALL NOT lấy thêm Hit ngoài Window (client đang
   tăng `offset` theo `limit` không được nhận trùng lặp). Số lần gọi engine cho một collection
   trong một request vì vậy bị chặn ở **một** (cộng phép dò `stale` đã có). Lấp đầy trang là
   việc của Nhóm 2 (Req 10); lý do không làm vòng lấy thêm ở v2.7.0: design K5.
2. Với Restricted caller và Cohort caller, `meta.totalHits` SHALL bằng số Hit trả về trong trang
   (`routes/search.ts:486-490`), để tổng số không cho biết có bao nhiêu item bị ẩn.
3. Với người gọi không bị hạn chế, `meta.totalHits` SHALL bằng tổng của engine trừ số Hit bị
   Live check bỏ trong Window này, không nhỏ hơn số Hit trả về.
4. Ở nhánh cross-collection, `meta.totalHits` SHALL tiếp tục là số Hit sau khi gộp, tính trên
   các Hit đã qua Live check.
5. Response SHALL NOT chứa trường nào cho biết số Hit bị bỏ của một Restricted caller.
6. `meta` SHALL có thêm `liveChecked: true`. Đây là phép kiểm chỉ đọc, máy đọc được, của mục
   "Verify" trong hợp đồng agent.

### Requirement 4 — Chi phí có giới hạn và đã đo

**User Story:** Là operator, tôi muốn biết search chậm thêm bao nhiêu.

#### Acceptance Criteria

1. Live check SHALL là **một** câu truy vấn cho mỗi collection được search, lấy theo khoá chính
   `(site_id, id)`, với tối đa `limit` id (trần hiện có: 200).
2. Ở nhánh cross-collection các Live check SHALL chạy song song trong cùng `Promise.all` với các
   truy vấn engine (trần 20 collection không đổi).
3. Live check SHALL NOT đọc cột `data` hay giải mã field.
4. Báo cáo của implementer SHALL ghi số đo lại trên bảng ≥ 1 000 000 dòng: thời gian thực thi
   của Live check với 20 và 200 id, có và không có row rule. Số đo của phase 1 ở design §7 là
   mốc so sánh; lệch quá 5 lần thì phải giải thích.

### Requirement 5 — Nâng cấp, rollback, tài liệu

#### Acceptance Criteria

1. Nhóm 1 SHALL NOT cần migration, biến môi trường, release flag hay reindex. Index hiện có dùng
   được ngay sau khi nâng cấp.
2. Nhóm 1 SHALL NOT có công tắc tắt: phép kiểm quyền không được tắt theo site (cùng lập luận với
   `decisions.md` D14).
3. Rollback về N-1 SHALL chỉ cần triển khai lại code cũ; không có dữ liệu nào phải hoàn nguyên.
4. `docs/en/features/search.md` và `docs/vi/features/search.md` SHALL mô tả, trong cùng commit:
   Live check, ý nghĩa của trang ngắn và `totalHits`, `meta.liveChecked`,
   `meta.failedCollections`, mục "Upgrade" và mục "Agent runbook". `apps/cms/openapi.yaml` SHALL
   có path `/search` (hiện chưa có) và type của SDK SHALL có hai trường meta mới.
5. `CHANGELOG.md` SHALL có một mục **Security** cho v2.7.0 và docs SHALL có upgrade note: nói
   operator nên nâng cấp, bản sửa không được backport, và điều gì đổi với họ (kết quả search nay
   khớp items API; item đã xoá không còn xuất hiện; erasure/retention nay gỡ tài liệu khỏi
   index và báo khi không gỡ được; sau nâng cấp nên chạy `POST /search/reindex` cho collection
   từng có erasure hoặc retention). Mục này SHALL NOT mô tả cách khai thác bản cũ.

### Requirement 5b — Erasure, retention và crypto-shred gỡ tài liệu khỏi index (slice 1.5)

**User Story:** Là người chịu trách nhiệm tuân thủ, tôi muốn một item đã bị xoá vĩnh viễn hoặc
crypto-shred không còn nằm trong search engine, và muốn biết khi việc gỡ không thành.

Phạm vi: **chỉ** ba đường `ErasureService.execute` (`hard_delete`, `crypto_shred`),
`sweepRetention` (`hard_delete`, `crypto_shred`) và `ItemService.cryptoShred`. Mọi writer khác
thuộc Nhóm 2. Đã xác nhận bằng phép thử cục bộ (research và implementer, độc lập) rằng cả bốn
tổ hợp hiện để lại tài liệu trong engine.

#### Acceptance Criteria

1. WHEN một item bị `hardDelete` hoặc `cryptoShred` qua ba đường trên THEN tài liệu của nó SHALL
   bị gỡ khỏi index bằng lời gọi trực tiếp tới engine (để biết kết quả), và một job
   `search:remove` SHALL được đưa vào queue khi có queue.
2. `ItemService.cryptoShred` SHALL gỡ tài liệu ở mọi nơi gọi, không chỉ ba đường trên.
3. Kết quả từng item (`removed` / `queued` / `failed`) SHALL nằm trong response của
   `execute` và trong metadata của audit entry `data_erased` / `retention_applied`, không kèm
   dữ liệu item.
4. IF việc gỡ thất bại trong erasure THEN các row vẫn SHALL bị xoá, audit `data_erased` vẫn
   SHALL được ghi với số row đã xoá, request SHALL chuyển sang `failed` với các id còn nợ, và
   gọi `execute` lại SHALL chỉ thử lại việc gỡ khỏi index (không xoá lại, không đếm lại).
5. IF việc gỡ thất bại trong retention THEN row SHALL NOT chờ engine; các id thất bại SHALL nằm
   trong audit entry để operator thấy.
6. Khi site không có search provider, kết quả SHALL là một trạng thái riêng (không phải
   `failed`), và request erasure SHALL hoàn tất bình thường.
7. Một job `search:index` còn trong queue của item đã crypto-shred hoặc đã xoá SHALL NOT ghi
   lại tài liệu.
8. Slice này SHALL NOT cần migration.

### Requirement 5c — Field mã hoá không nằm trong tài liệu search (slice 1.7)

**User Story:** Là owner của site, tôi muốn giá trị của field `encrypted` chỉ đi qua đường đọc
có kiểm quyền giải mã, nên search không lưu và không trả chúng.

Đã xác nhận bằng phép thử cục bộ đầu-cuối rằng search và items API có thể trả lời khác nhau cho
field mã hoá (chi tiết đã gửi điều phối).

#### Acceptance Criteria

1. Tài liệu search SHALL NOT chứa field có `encrypted: true`, bất kể ai ghi và bằng đường nào
   (`create`, `patch`, `bulk`, `reindexSearch`, ghi trực tiếp hay qua queue): không có khoá của
   field, không có giá trị thay thế, không có lá `_l10n` / `_flat` của field, và `_title` SHALL
   được suy ra từ dữ liệu đã bỏ các field đó.
2. Payload của job `search:index` SHALL NOT chứa giá trị của field mã hoá. Worker SHALL bỏ các
   field đó khỏi job đã nằm trong queue từ trước nâng cấp.
3. Field mã hoá SHALL NOT nằm trong `attributesToSearchOn` của search theo ngôn ngữ.
4. Route search SHALL bỏ field mã hoá khỏi mọi Hit **cho mọi người gọi**, kể cả admin và người
   có `read_decrypted`, và SHALL thay `_title` bằng giá trị suy ra từ phần còn lại khi `_title`
   đã lưu khác giá trị đó. Phép này chạy trước `maskSearchHit`. (Index có từ trước nâng cấp vẫn
   chứa tài liệu cũ cho tới khi reindex.)
5. Một `filter` hoặc `sort` nhắc tới field mã hoá SHALL bị từ chối như một attribute không đọc
   được (`FIELD_FORBIDDEN`, 403; ở cross-collection thì collection đó bị bỏ qua), với mọi người
   gọi.
6. Upgrade note SHALL yêu cầu operator chạy `POST /search/reindex` cho mọi collection có field
   mã hoá, và nói rõ rằng trước khi reindex một truy vấn vẫn có thể **khớp** trên tài liệu cũ
   (Hit trả về thì đã được bỏ field). CHANGELOG SHALL ghi thay đổi hành vi: field mã hoá không
   còn tìm được và không còn xuất hiện trong kết quả search.
7. Slice này SHALL NOT cần migration.

### Requirement 5d — Reindex xong thì index không còn tài liệu của item không sống (slice 1.8)

**User Story:** Là operator, tôi muốn chạy reindex một collection là đủ để dọn mọi tài liệu mà
item của nó không còn, kể cả những tài liệu có từ trước nâng cấp.

#### Acceptance Criteria

1. WHEN một lượt `POST /search/reindex` của một collection hoàn tất (`nextCursor: null`) THEN
   index của collection đó SHALL NOT còn tài liệu nào mà id không phải Live row của đúng site
   và collection đó. Điều này SHALL đúng cho **mọi** collection, không chỉ collection có nội
   dung theo ngôn ngữ, và không phụ thuộc chữ ký `_l10nv` của tài liệu.
2. Phép quét SHALL đi hết index kể cả khi số tài liệu vượt trần phân trang của search engine
   (Meilisearch: `pagination.maxTotalHits`, mặc định 1000).
3. Công việc của mỗi request SHALL có giới hạn: pha dọn được chia trang qua cùng cơ chế
   `nextCursor` của reindex; client gọi tiếp tới khi `nextCursor` là `null`.
4. Tài liệu của một Live row SHALL NOT bao giờ bị gỡ, và tài liệu mồ côi SHALL NOT bị bỏ sót,
   kể cả khi engine áp dụng lệnh xoá trễ: phép quét chỉ được báo là xong sau một lượt không gỡ
   gì (hoặc khi cả index nằm trong một lần đọc).
5. Response SHALL cho biết số tài liệu đã gỡ (`removed`). IF phép quét không đi hết được THEN
   response SHALL nói rõ điều đó bằng một trường máy đọc được; im lặng coi như xong là không
   được phép.
6. Phép quét SHALL lọc theo `site_id` và `collection_id`; reindex ở site A SHALL NOT gỡ hay giữ
   tài liệu dựa trên row của site B.
7. Slice này SHALL NOT cần migration.

## Requirements — Nhóm 2 (v2.8.0, không làm trong v2.7.0)

Ghi ở mức đủ để lập kế hoạch; sẽ được viết lại thành tiêu chí kiểm được khi nhóm này bắt đầu.

### Requirement 6 — Job index chỉ mang id

1. Job `search:index` SHALL chỉ mang `siteId`, `collection`, `id`; worker SHALL đọc Live row rồi
   dựng tài liệu, như `reconcileRetrievalItems` đã làm cho retrieval index
   (`services/retrieval-index.ts:569-659`). Job `search:remove` SHALL kiểm row trước khi xoá.
2. Job cũ còn trong queue lúc nâng cấp SHALL vẫn được xử lý.

### Requirement 7 — Lần ghi index thất bại được thử lại

1. WHEN `queue.enqueue` hoặc lần ghi trực tiếp thất bại THEN việc đó SHALL được thử lại mà không
   cần item được sửa lần nữa.
2. Mọi `ItemService` ghi item SHALL có `search` hoặc `queue`; một service thiếu cả hai SHALL là
   lỗi cấu hình phát hiện được bằng test wiring, không phải no-op im lặng.
3. Các đường ghi `lumibase_items` không qua `ItemService` SHALL phát job index cho row đã đổi.

### Requirement 8 — Đối soát định kỳ

1. Một sweep trên khung cron sẵn có (`serve.ts` và `cloudflare-cron-parity.ts`) SHALL phát job
   cho item đổi từ lần quét trước và xoá tài liệu không còn Live row.
2. Một endpoint chỉ đọc cho admin SHALL báo độ lệch giữa index và Postgres theo collection.
3. Xoá hoặc đổi tên collection, xoá site SHALL xoá index tương ứng.

### Requirement 9 — Nội dung Hit lấy từ Live row

1. Tài liệu SHALL mang phiên bản của row; Hit có phiên bản khác Live row SHALL được dựng lại từ
   Live row hoặc bị bỏ.
2. Phần còn lại của field mã hoá sau slice 1.7: tự reindex khi nâng cấp hoặc khi một field
   được đổi thành `encrypted`, để không còn tài liệu cũ chờ operator.

### Requirement 10 — Trang đầy và con trỏ

1. Route SHALL lấp đầy trang khi Hit bị bỏ và trả một con trỏ để client đi tiếp không trùng lặp.

## Ngoài phạm vi

- `eval:retrieval:gate` trong CI và endpoint retrieval độc lập (portfolio §E16 có nêu; điều phối
  đã loại khỏi epic này).
- B216 (trường hiển thị cấu hình theo collection, `attributesToSearchOn` theo whitelist) — vẫn mở.
- Retrieval của agent (`services/retrieval-service.ts`): đã kiểm Live row và phiên bản
  (`authorize()`, `:462-493`); không đổi.
