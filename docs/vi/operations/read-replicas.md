---
version: 2
lastUpdated: 2026-12-15T20:48:14.030Z
sourceLang: en
translatedFrom: en
sourceHash: 3c737903f0eb0100
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T20:48:14.030Z
codeVerifiedHash: 3c737903f0eb0100
codeVerifiedClaims: 10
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

Mỗi tiến trình mở thêm tối đa `DATABASE_READ_POOL_MAX` kết nối (mặc định 10), tất cả đều tới standby. `DATABASE_READ_URL_FILE` đọc giá trị từ một file.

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
| Người khác | Dữ liệu trễ tối đa bằng độ trễ cho phép cộng một chu kỳ kiểm tra 5 giây: mặc định là 10 giây |

Item mà replica chưa có sẽ được tra trên primary, nên bản ghi mới không bị báo là không tồn tại. Một danh sách có thể thiếu nó cho tới khi replica bắt kịp.

### Sau một lần ghi

Sau mọi request không phải `GET`, việc đọc item của người dùng hoặc API key đó đi tới primary trong `LUMIBASE_DB_READ_YOUR_WRITES_MS` (mặc định 15 giây).

- **Docker (Redis).** Lần ghi được lưu trong Redis và có hiệu lực với mọi client của người dùng hoặc key đó.
- **Workers.** Workers KV quá chậm để chia sẻ thông tin này, nên client tự mang theo: LumiBase trả về header `X-LumiBase-Read-After`, và client gửi lại giá trị lớn nhất đã nhận trong mỗi request. `@lumibase/sdk` làm sẵn việc này. Khi đó cam kết áp dụng cho client đã ghi, không áp dụng cho trình duyệt thứ hai của cùng người dùng. Client đã đăng nhập mà không gửi header luôn đọc từ primary. Khách ẩn danh không cần header.

Quản trị viên có thể gửi `x-lumibase-read-primary: 1` để đọc một lần từ primary. Với người khác, header này không có tác dụng.

### Xem lượt đọc được phục vụ từ đâu

- Metric `lumibase_db_reads_total` đếm lượt đọc item theo `connection` (`primary`, `replica`) và `reason`.
- Dòng log của request có `dbRead` với cùng hai giá trị đó.

| Lý do | Ý nghĩa |
|---|---|
| `healthy` | Replica phục vụ |
| `recent_write` | Người gọi vừa ghi trong cửa sổ thời gian |
| `no_marker` | Không theo dõi được người gọi: thiếu header (Workers), hoặc đăng nhập không có id ổn định |
| `marker_unavailable` | Cache dùng chung không trả lời |
| `replica_unknown` | Không có kết quả kiểm tra trong 5 giây gần nhất, ví dụ ở request đầu tiên của tiến trình |
| `replica_unhealthy` | Lần kiểm tra gần nhất từ chối replica |
| `not_found` | Replica không có item; primary trả lời |
| `fallback` | Truy vấn lỗi trên replica; primary trả lời |
| `override` | Quản trị viên yêu cầu primary |

Trên Workers, mỗi isolate giữ kết quả kiểm tra riêng. Isolate nhận ít hơn một request mỗi vài giây sẽ chủ yếu trả lời từ primary.
