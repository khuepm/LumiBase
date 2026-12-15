---
version: 1
lastUpdated: 2026-12-15T20:20:01.108Z
sourceLang: en
translatedFrom: en
sourceHash: cbdf785dcf87ee88
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T20:20:01.108Z
codeVerifiedHash: cbdf785dcf87ee88
codeVerifiedClaims: 4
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
