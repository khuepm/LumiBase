---
version: 6
lastUpdated: 2026-12-26T17:06:39.136Z
sourceLang: en
translatedFrom: en
sourceHash: c0e38dc4678807a3
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T17:06:39.136Z
codeVerifiedHash: c0e38dc4678807a3
codeVerifiedClaims: 20
---

# Read replica

Read replica là một bản sao của database ở nơi khác, luôn chạy theo primary. Khi có cấu hình, LumiBase có thể phục vụ việc đọc item có xác thực từ bản sao đó. Mọi lệnh ghi, và mọi lượt đọc khác, vẫn ở primary. Thiết kế và các giới hạn nằm trong [ADR-872](../architecture/decisions/adr-872-multi-region-reads.md).

Không có gì thay đổi cho tới khi bạn cấu hình một kết nối đọc.

## Yêu cầu

- Một **standby dạng streaming vật lý** của primary. Logical replication không được hỗ trợ: nó không sao chép role lẫn policy row-level security. Một logical replica sẽ bị phát hiện và không được dùng.
- Kết nối đọc dùng **cùng role** với kết nối chính. Role và policy được sao chép theo, nên không cần cấp thêm quyền.
- Role đó chạy được `pg_last_wal_replay_lsn()` và `pg_last_xact_replay_timestamp()` trên standby, và `pg_current_wal_lsn()` trên primary. Bản cài PostgreSQL mặc định cho phép điều này.

## Cấu hình

**Docker.** Đặt chuỗi kết nối rồi khởi động lại:

```bash
DATABASE_READ_URL=postgresql://lumibase:change-me@replica-host:5432/lumibase?sslmode=require
```

Mỗi tiến trình mở thêm tối đa `DATABASE_READ_POOL_MAX` kết nối (mặc định 10), tất cả đều tới standby, và dành cho việc kiểm tra replica thêm một kết nối tới primary cùng một kết nối tới standby. Việc kiểm tra có kết nối riêng để vẫn nhận được câu trả lời khi mọi kết nối của các pool phục vụ request đều đang bận. `DATABASE_READ_URL_FILE` đọc giá trị từ một file.

**Workers.** Tạo một config Hyperdrive có origin là standby, với query caching tắt, và gắn nó thành `HYPERDRIVE_READ` trong `apps/cms/wrangler.toml`:

```bash
wrangler hyperdrive create lumibase-read --caching-disabled \
  --connection-string="postgresql://lumibase:change-me@replica-host:5432/lumibase"
```

Query caching phải tắt. Kết quả được cache còn cũ hơn độ trễ replication, và phép kiểm tra độ trễ không nhìn thấy điều đó.

## Kiểm tra

`GET /api/v1/ops/diagnostics` trả về `readReplica.configured`, `readReplica.state` và `readReplica.lagMs`. Mọi trạng thái khác `healthy` thêm một finding `READ_REPLICA_UNUSABLE` kèm cách sửa:

| Trạng thái | Ý nghĩa |
|---|---|
| `healthy` | Là standby của primary, trong mức trễ chấp nhận được |
| `lagging` | Trễ hơn `LUMIBASE_DB_READ_MAX_LAG_MS` |
| `unreachable` | Không kết nối được, hoặc không trả lời trong 2 giây |
| `primary-unreachable` | Primary không trả lời, hoặc không trả lời trong 2 giây đó, nên không đánh giá được replica |
| `not-standby` | Server nhận lệnh ghi: là primary, standby đã promote hoặc logical replica |
| `wrong-database` | Là standby của cluster khác, hoặc tên database khác |
| `role-mismatch` | Với `LUMIBASE_DB_RLS=enforce` role bỏ qua RLS, hoặc với `off` policy đã cài mà role không bỏ qua chúng |
| `unsupported` | Server không báo vị trí replay của nó |

Ở mọi trạng thái khác `healthy`, LumiBase không dùng replica. Điều này chỉ tốn tốc độ và không bao giờ làm đổi kết quả.

## Lượt đọc nào dùng replica

Chỉ `GET /api/v1/items/:collection` và `GET /api/v1/items/:collection/:id`. Quyền, schema và xác thực luôn đọc từ primary, nên một quyền bị thu hồi có hiệu lực ngay. Export, GraphQL, revision, public delivery, worker và cron không bao giờ dùng replica.

| Người đọc | Có thể thấy |
|---|---|
| Người vừa ghi | Không bao giờ thấy dữ liệu cũ hơn lần ghi của chính họ |
| Bất kỳ ai đọc một collection vừa được ghi (Docker) | Không bao giờ thấy dữ liệu cũ hơn lần ghi đó |
| Người khác | Dữ liệu trễ tối đa bằng độ trễ cho phép cộng một chu kỳ kiểm tra 5 giây: mặc định là 10 giây |

Item mà replica chưa có sẽ được tra trên primary, nên bản ghi mới không bị báo là không tồn tại.

### Sau một lần ghi

Sau mọi request không phải `GET`, việc đọc item của người dùng hoặc API key đó đi tới primary trong `LUMIBASE_DB_READ_YOUR_WRITES_MS` (mặc định 15 giây).

- **Docker (Redis).** Lần ghi được lưu trong Redis và có hiệu lực với mọi client của người dùng hoặc key đó. Publishable key (`lbk_pub_…`) là ngoại lệ: mọi khách truy cập của site đều gửi key này, nên lần ghi được lưu theo cả key lẫn địa chỉ của client. Lần ghi của một khách không đưa các khách khác về primary. Điều này cần địa chỉ thật của client: nếu đứng sau reverse proxy, hãy khai báo proxy đó trong `LUMIBASE_TRUSTED_PROXIES`. Nếu không, mọi khách đều đến với địa chỉ của proxy và dùng chung một bản ghi, và một request không phải `GET` của một khách sẽ đưa mọi khách của key đó về primary trong cửa sổ thời gian.
- **Workers.** Workers KV quá chậm để chia sẻ thông tin này, nên client tự mang theo: LumiBase trả về header `X-LumiBase-Read-After`, và client gửi lại giá trị lớn nhất đã nhận trong mỗi request. `@lumibase/sdk` làm sẵn việc này. Khi đó cam kết áp dụng cho client đã ghi, không áp dụng cho trình duyệt thứ hai của cùng người dùng. Client đã đăng nhập mà không gửi header luôn đọc từ primary. Khách ẩn danh không cần header.

Một lần ghi cũng đưa những người đọc khác về primary. Khi một item được ghi, frontend có thể được báo revalidate, hoặc một consumer của webhook hay realtime đọc lại item đó. Lượt đọc này không được tới một replica chưa replay lần ghi.

- **Docker (Redis).** Mỗi lần ghi item đánh dấu site và collection của nó trong Redis. Trong cùng cửa sổ thời gian, mọi lượt đọc item của collection đó trong site đó đi tới primary, với mọi người gọi, đã đăng nhập hay chưa. Điều này cũng đúng với lần ghi do worker và cron thực hiện. Nhờ vậy một trang được dựng lại ngay sau khi publish sẽ nhận nội dung mới.
- **Workers.** Không có dấu này. Handler revalidation hoặc consumer của webhook đọc ngay sau một lần ghi phải gửi `X-LumiBase-Read-After` với một thời điểm sau hiện tại vài giây (epoch mili giây, ví dụ hiện tại cộng 15 000). Client nào cũng được gửi header này.

Header chỉ được tin trong phạm vi mà server có thể đã đặt. Giá trị vượt quá cửa sổ thời gian cộng 5 phút bị bỏ qua, nên một giá trị bịa ra không giữ được người gọi ở primary. 5 phút đó dành cho đồng hồ của client chạy nhanh.

Header không được ký. Người gọi gửi một thời điểm trong tương lai gần ở mọi request sẽ có mọi lượt đọc item của mình do primary phục vụ. Đó cũng là mức tải mà chính người gọi đó đặt lên primary khi không có replica, và rate limit áp dụng cho nó như với mọi request.

Dấu đi theo collection trong URL của request. Lượt đọc một collection khác có mở rộng relation sang collection vừa ghi vẫn có thể đến từ replica. Một dòng bị sửa bằng SQL trực tiếp không để lại dấu.

Quản trị viên có thể gửi `x-lumibase-read-primary: 1` để đọc một lần từ primary. Với người khác, header này không có tác dụng.

### Xem lượt đọc được phục vụ từ đâu

- Metric `lumibase_db_reads_total` đếm lượt đọc item theo `connection` (`primary`, `replica`) và `reason`.
- Dòng log của request có `dbRead` với cùng hai giá trị đó.

| Lý do | Ý nghĩa |
|---|---|
| `healthy` | Replica phục vụ |
| `recent_write` | Người gọi vừa ghi trong cửa sổ thời gian |
| `collection_write` | Có người vừa ghi collection này trong cửa sổ thời gian |
| `no_marker` | Không theo dõi được người gọi: thiếu header (Workers), hoặc đăng nhập không có id ổn định |
| `marker_unavailable` | Cache dùng chung không trả lời, hoặc không ghi nhận được một lần ghi vào đó |
| `replica_unknown` | Không có kết quả kiểm tra trong 5 giây gần nhất, ví dụ ở request đầu tiên của tiến trình |
| `replica_unhealthy` | Lần kiểm tra gần nhất từ chối replica |
| `primary_unreachable` | Primary không trả lời kịp lần kiểm tra gần nhất, nên không biết độ trễ của replica. Lỗi không nằm ở replica |
| `not_found` | Replica không có item; primary trả lời |
| `fallback` | Truy vấn lỗi hoặc hết thời gian trên replica; primary trả lời |
| `override` | Quản trị viên yêu cầu primary |

Trên Workers, mỗi isolate giữ kết quả kiểm tra riêng. Isolate nhận ít hơn một request mỗi vài giây sẽ chủ yếu trả lời từ primary.

### Truy vấn chậm và các chi phí đã biết

- Câu lệnh mất quá 8 giây trên replica bị bỏ, và lượt đọc chạy lại trên primary (`fallback`). 8 giây này tính cả thời gian câu lệnh chờ một kết nối trống của pool đọc, nên một lượt đọc xếp sau các lượt chậm có thể bị bỏ trước khi kịp chạy. LumiBase yêu cầu PostgreSQL huỷ câu lệnh. Với kết nối trực tiếp (Docker) việc này đã được kiểm thử; qua Hyperdrive trên Workers thì chưa được xác minh, và ở đó câu lệnh có thể chạy tới hết trên standby. Điều này không nói gì về sức khoẻ của replica: những người đọc khác vẫn dùng nó. Chỉ khi mất kết nối, hoặc một lần kiểm tra thất bại, replica mới bị ngừng dùng.
- Lượt đọc chạy lại trên primary không có giới hạn thời gian riêng, giống mọi lượt đọc khác trên primary.
- Item mà replica không có tốn hai truy vấn, một trên replica và một trên primary. Với nó, primary chịu tải như khi không có replica.
- Nếu Redis ngừng trả lời, mọi lượt đọc item đã đăng nhập chuyển sang primary cùng lúc (`marker_unavailable`), vì không ai biết được ai vừa ghi. Hãy tính dung lượng primary cho toàn bộ tải đọc; replica thêm tốc độ và dung lượng, và không thay thế được điều đó.

## Health

`GET /health` báo cáo về replica và cho người gọi được xem chi tiết thấy `readReplica` (`state`, `lagMs`, `checkedAt`) cùng `region`. Nó dùng kết quả mà việc định tuyến đọc đã có nếu kết quả đó không cũ quá 5 giây; nếu không, nó kiểm tra một lần và giữ kết quả riêng trong 5 giây, dù có bao nhiêu người gọi. Lần kiểm tra riêng này không bao giờ thay đổi kết nối nào phục vụ lượt đọc. Một replica hỏng hai lần kiểm tra liên tiếp làm `status` thành `degraded`. `GET /health/ready` bỏ qua replica, nên orchestrator không khởi động lại hay rút instance vì nó.

Sau khi độ trễ vượt giới hạn, replica chỉ được dùng lại khi độ trễ xuống dưới một nửa giới hạn. Nhờ vậy nó không bị bật tắt liên tục.

Hãy cảnh báo khi `lumibase_db_replica_usable == 0` trong vài phút, và theo dõi `lumibase_db_replica_lag_seconds`.

## Runbook: replica hỏng hoặc bị trễ

Không có việc gì phải làm gấp: việc đọc item dùng primary. Hãy kiểm tra primary có chịu được phần tải thêm hay không.

1. Đọc trạng thái trong `/health` hoặc ops diagnostics.
2. `unreachable`: kiểm tra standby có đang chạy và CMS có kết nối tới được không.
3. `lagging`: xem việc replay trên standby, và kết thúc truy vấn đang chặn nó nếu có:
   ```sql
   SELECT now() - pg_last_xact_replay_timestamp() AS lag;
   SELECT pid, now() - query_start AS running, left(query, 80) FROM pg_stat_activity WHERE state = 'active' ORDER BY query_start;
   ```
4. Trên primary, xác nhận standby đang kết nối: `SELECT client_addr, state, replay_lag FROM pg_stat_replication;`
5. Nếu không cứu được standby, bỏ `DATABASE_READ_URL` (hoặc gỡ binding `HYPERDRIVE_READ`), deploy lại, rồi dựng standby mới.

LumiBase tự dùng lại replica. Không cần khởi động lại.

Một đường mạng âm thầm làm rơi gói tin có thể để lại kết nối chết trong pool nhiều phút sau khi đã hồi phục. Hãy khởi động lại CMS nếu replica vẫn `unreachable` trong khi `psql` kết nối được.

## Runbook: mất primary

LumiBase không bao giờ tự promote standby. Khi primary ngừng, lệnh ghi thất bại và `/health/ready` trả 503. Việc đọc item cũng thất bại, vì đăng nhập và quyền cần primary. Trong thời gian đó, request có phiên hợp lệ nhận 401, nên người dùng đang đăng nhập có thể phải đăng nhập lại.

Streaming replication mặc định là bất đồng bộ: **các lệnh ghi chưa tới standby sẽ mất.** Hãy quyết định chờ primary hay promote.

1. **Dừng hẳn primary cũ.** Bảo đảm nó không thể nhận lệnh ghi nữa: dừng server và cơ chế tự khởi động lại, hoặc chặn mạng của nó. Hai server cùng nhận lệnh ghi thì không thể gộp lại.
2. Ghi lại vị trí cuối cùng của standby:
   ```sql
   SELECT pg_last_wal_replay_lsn(), pg_last_xact_replay_timestamp();
   ```
3. Promote nó: `SELECT pg_promote(true, 60);`. Sau đó `SELECT pg_is_in_recovery();` phải trả về `f`.
4. Trỏ CMS sang server vừa promote: `DATABASE_URL` và `DATABASE_SYSTEM_URL` (Docker), hoặc origin của các config `HYPERDRIVE` và `HYPERDRIVE_SYSTEM`. Role, mật khẩu và policy RLS đã có sẵn ở đó.
5. Bỏ `DATABASE_READ_URL` / `HYPERDRIVE_READ`. Nếu quên, phép kiểm tra replica báo `not-standby` và không dùng nó.
6. Khởi động lại hoặc deploy lại mọi tiến trình CMS và worker.
7. Kiểm tra `GET /health/ready` (200), đăng nhập, đọc một item và lưu một item.
8. Dựng standby mới từ server vừa promote bằng `pg_basebackup`, rồi đặt lại kết nối đọc.

Với database được quản lý, dùng chức năng promote của nhà cung cấp thay cho bước 1 đến 3.

### Biên bản diễn tập

Chạy ngày 2026-12-16 với `docker/docker-compose.replica.yml` (PostgreSQL 16, một máy, 20 item mỗi site, `LUMIBASE_DB_RLS=enforce`) và CMS chạy trên đó. Nó chứng minh các bước, không chứng minh thời gian của một lần failover thật.

| Bước | Kết quả |
|---|---|
| Hoạt động bình thường | Danh sách 200, lưu 200, `/health` `healthy`, replica `healthy` |
| Dừng standby | Danh sách 200, lưu 200, `/health` `degraded`, `/health/ready` 200 |
| Bật lại standby | Replica `healthy` trở lại mà không cần khởi động lại CMS |
| Dừng primary | Lưu thất bại, `/health/ready` 503 |
| `SELECT pg_promote(true, 60)` trên standby | `t`, sau đó `pg_is_in_recovery()` là `f` |
| Chạy CMS với cả hai URL trỏ tới server vừa promote và không có kết nối đọc | Danh sách 200, lưu 200, `/health/ready` 200, `/health` `healthy` |
| Tìm ba chỉnh sửa thực hiện trước khi primary dừng | Còn đủ cả ba (standby đã bắt kịp) |

Chưa bao gồm: primary hỏng khi standby đang trễ, mạng bị chia cắt, database được quản lý, và việc dựng lại standby.
