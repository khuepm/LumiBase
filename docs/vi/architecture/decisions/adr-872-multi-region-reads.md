---
version: 3
lastUpdated: 2026-12-26T03:56:37.887Z
sourceLang: en
translatedFrom: en
sourceHash: 047680da22be7a01
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T03:56:37.887Z
codeVerifiedHash: 047680da22be7a01
codeVerifiedClaims: 10
---

# ADR-872: Dữ liệu đa vùng — read replica với độ trễ có giới hạn

**Ngày:** 2026-12-16
**Trạng thái:** Đã chấp nhận
**Epic:** #872 (các phần #926–#932)

## Bối cảnh

CMS chạy ở edge hoặc trên nhiều container, nhưng mọi request đều nói chuyện với một PostgreSQL primary duy nhất. Delivery công khai đã được cache ứng dụng và cache edge hấp thụ. Các lượt đọc item có xác thực thì không được cache, nên mỗi lượt đều phải trả chi phí đi về tới vùng của primary.

Trước quyết định này, `DatabaseProvider` của runtime có hai kết nối: `getConnection()` (role ứng dụng, đường request) và `getSystemConnection()` (`BYPASSRLS`, việc chạy nền). Không chỗ nào trong code biết về replica.

Ba điều ràng buộc thiết kế:

1. Với `LUMIBASE_DB_RLS=enforce`, mỗi câu lệnh của request chạy trong transaction riêng có đặt `app.site_id`. Một kết nối replica thiếu lớp bọc đó, hoặc dùng role bỏ qua RLS, là lỗ rò dữ liệu giữa các tenant.
2. Cache schema, cache gói quyền và các cache delivery được dùng chung giữa nhiều principal. Nếu một replica đang trễ nạp lại cache ngay sau khi cache bị xoá, mọi người sẽ thấy giá trị cũ cho tới khi hết hạn, kể cả người vừa ghi.
3. Một lượt đọc item có thể ghi: đọc trường `pii`/`phi` đã giải mã sẽ thêm dòng vào nhật ký truy cập trường, và lỗi giải mã được ghi audit. Standby từ chối các lệnh ghi đó.

## Quyết định

### 1. Mục tiêu: chỉ read replica

Một primary nhận mọi lệnh ghi. Một kết nối đọc tuỳ chọn trỏ tới một **standby streaming vật lý** của primary đó. Việc nâng standby lên primary là thao tác của người vận hành theo runbook, ứng dụng không tự làm.

### 2. Cơ chế

| Runtime | Cấu hình |
|---|---|
| Docker | `DATABASE_READ_URL` (pool thứ hai, kích thước theo `DATABASE_READ_POOL_MAX`) |
| Workers | binding `HYPERDRIVE_READ`: một cấu hình Hyperdrive có origin là standby |

Mỗi deployment có một kết nối đọc. Muốn phục vụ nhiều vùng thì chạy mỗi vùng một deployment với standby gần nhất, hoặc đặt một endpoint định tuyến theo địa lý sau URL đó. Ứng dụng không chọn giữa các replica.

Hãy tạo cấu hình `HYPERDRIVE_READ` với query caching đã tắt. Cache của Hyperdrive trả lời `SELECT` mà không hỏi database, nên nó thêm một khoảng trễ mà phép kiểm tra độ trễ không nhìn thấy.

Khi không cấu hình gì, hành vi giữ nguyên.

### 3. Những gì được đọc từ replica

Chỉ **các dòng nội dung của một lượt đọc item**: danh sách, tổng số, một item và phần mở rộng quan hệ của nó, trên `GET /api/v1/items/:collection` và `GET /api/v1/items/:collection/:id`. Lượt đọc ẩn danh qua role `public` dùng chính các route này nên cũng được tính.

Mọi thứ khác ở lại primary:

- quyền, schema, settings và xác thực, để việc thu hồi quyền có hiệu lực ngay và không cache dùng chung nào được nạp từ replica;
- các lệnh ghi audit và nhật ký truy cập trường do một lượt đọc gây ra;
- delivery công khai có cache, vì lý do cache nêu trên. Khi trúng cache thì vốn cũng không chạm tới database;
- export, GraphQL, revision, content version và mọi request không phải `GET`;
- consumer của queue, cron, CDC outbox, setup và migration;
- các site được một database resolver chuyển sang database khác.

### 4. Cam kết về độ trễ

| Người đọc | Có thể thấy |
|---|---|
| Delivery | Giống như trước quyết định này |
| Principal vừa ghi | Không bao giờ cũ hơn lần ghi đã hoàn tất gần nhất của chính họ |
| Bất kỳ ai đọc một collection vừa được ghi trong cửa sổ thời gian (cache dùng chung có đọc nhất quán mạnh) | Không bao giờ cũ hơn lần ghi đó |
| Principal khác, trong các trường hợp còn lại | Chậm hơn tối đa bằng độ trễ cho phép cộng một chu kỳ probe (mặc định 10 giây) |
| Kiểm tra quyền | Không bao giờ cũ vì replica |

### 5. Đọc lại thứ mình vừa ghi: cửa sổ thời gian

Sau một request có thay đổi dữ liệu, các lượt đọc item của principal đó đi tới primary trong một khoảng thời gian (`LUMIBASE_DB_READ_YOUR_WRITES_MS`, mặc định 15 giây). Cửa sổ này không bao giờ ngắn hơn độ trễ tối đa được chấp nhận cộng chu kỳ probe. Giá trị cấu hình ngắn hơn sẽ được nâng lên, vì nếu không thì cam kết không còn đúng.

Dấu mốc được giữ trong cache dùng chung khi cache đó cho phép đọc nhất quán mạnh (Redis). Workers KV không làm được: một key ghi ở nơi này có thể chưa thấy ở nơi khác trong cả phút. Ở đó, một header của response (`X-LumiBase-Read-After`) mang dấu mốc và client gửi nó trở lại. Client đã đăng nhập mà không gửi header thì luôn được primary phục vụ, nên khi thiếu header hệ quả là "không nhanh hơn", không phải "đọc dữ liệu cũ". Vì vậy trên Workers cam kết áp dụng cho client đã ghi; một client khác của cùng người dùng theo dòng "principal khác" ở bảng trên.

#### Một lần ghi khiến các bên khác đọc lại

Dấu mốc của principal là chưa đủ. Một lần ghi báo cho các bên khác đọc lại: ISR revalidation, webhook, sự kiện realtime. Lượt đọc của họ mang principal khác hoặc không mang principal nào. Trên replica, lượt đọc đó có thể tới trước khi lần ghi được replay, và frontend sẽ dựng lại trang từ dòng cũ rồi giữ nó tới lần ghi sau.

Vì vậy mỗi lần ghi item còn đánh dấu site và collection của nó, trong cùng cache dùng chung và cùng cửa sổ thời gian, trước khi bất cứ thứ gì được gửi đi. Khi dấu còn hiệu lực, mọi lượt đọc item của collection đó trong site đó dùng primary, bất kể ai hỏi. Item service là nơi ghi dấu, nên lần ghi do queue worker hoặc cron thực hiện cũng được tính như một HTTP request. Một lượt ghi hàng loạt lưu dấu nhiều nhất một lần mỗi giây.

Giới hạn của dấu này:

- Nó cần cache có đọc nhất quán mạnh. Trên Workers KV không có dấu, và dòng "principal khác" được áp dụng. Bên nào đọc ngay sau một lần ghi thì gửi `X-LumiBase-Read-After` với một thời điểm trong tương lai gần, điều mà client nào cũng được làm.
- Nó đi theo collection nêu trong request. Lượt đọc một collection khác có mở rộng relation sang collection vừa ghi thì không được tính.
- Một dòng bị sửa không qua item service (SQL trực tiếp) không để lại dấu.
- Nếu không lưu được dấu, tiến trình vừa ghi ngừng dùng replica trong cửa sổ thời gian. Các tiến trình khác không biết về lần ghi đó.

So sánh log sequence number (LSN) theo từng principal sẽ cho kết quả chính xác. Cách đó được ghi lại như một lựa chọn tương lai, chưa chọn lúc này: LSN của commit phải được đọc trong chính phiên đã ghi, mà các kết nối pool theo transaction như Hyperdrive không giữ phiên đó cho request sau khi commit.

### 6. Khi nào replica bị từ chối

Replica chỉ được dùng khi một probe định kỳ xác nhận mọi điều sau. Nếu không, việc đọc dùng primary.

- Kết nối được và đúng là standby (`pg_is_in_recovery()`).
- Độ trễ không vượt `LUMIBASE_DB_READ_MAX_LAG_MS` (mặc định 5 giây).
- Role khớp với chế độ RLS: với `enforce`, role **không** được bỏ qua RLS; khi tắt cờ mà policy đã cài, role phải bỏ qua RLS.

Câu lệnh lỗi trên replica vì lý do của replica (mất kết nối, xung đột recovery, bảng hoặc cột chưa được replay) sẽ được chạy lại trên primary.

### 7. Các dịch vụ PostgreSQL được hỗ trợ

| Dịch vụ | Trạng thái |
|---|---|
| Streaming replication tự vận hành (PostgreSQL 16) | Đã test trong repository này bằng `docker/docker-compose.replica.yml` |
| Read replica của RDS for PostgreSQL, Supabase, Neon | Dự kiến chạy được nếu có các hàm standby bên dưới. **Chưa test** |
| Logical replication | Không hỗ trợ: nó không sao chép role lẫn policy RLS, và probe sẽ từ chối |

Probe cần `pg_is_in_recovery()`, `pg_last_wal_replay_lsn()` và `pg_last_xact_replay_timestamp()` trên replica, cùng `pg_current_wal_lsn()` trên primary. Nhà cung cấp nào không trả về các giá trị đó thì replica bị từ chối.

## Ngoài phạm vi

- Tự động chuyển đổi primary, và mọi hình thức ghi ở nhiều hơn một vùng (multi-writer).
- Chọn giữa nhiều replica trong cùng một deployment.
- Replica cho các database do database resolver cung cấp.
- Nhân bản Redis, object storage hoặc chỉ mục tìm kiếm giữa các vùng.

## Hệ quả

- Lượt đọc item có xác thực có thể được phục vụ gần người đọc. Tra cứu quyền và schema vẫn đi tới primary khi trượt cache, nên mức cải thiện phụ thuộc tỷ lệ trúng cache.
- Mỗi tiến trình web mở thêm một pool. Hãy chọn kích thước theo giới hạn kết nối của standby.
- Primary trả lời thêm một truy vấn nhỏ cho mỗi chu kỳ probe trên mỗi tiến trình.
- Cấu hình sai (logical replica, sai role, standby trễ) làm mất phần tăng tốc và hiện ra ở `/health` cùng phần chẩn đoán ops. Nó không làm thay đổi kết quả.
- Phạm vi các phần: #928 chỉ định tuyến lượt đọc item, và #932 chỉ được công bố số liệu cho những vùng đã thực sự đo.
