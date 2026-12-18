---
version: 3
lastUpdated: 2026-12-15T21:33:19.665Z
sourceLang: en
translatedFrom: en
sourceHash: 4a24caa5fdb6fd81
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-15T21:33:19.665Z
codeVerifiedHash: 4a24caa5fdb6fd81
codeVerifiedClaims: 8
---

# Tinh chỉnh hiệu năng — Hướng dẫn cho nhà vận hành

High-load-cache-readiness (Req 16.6): chiến lược chỉ mục (index) và triển khai an toàn cho các phiên bản Postgres trên production.

## Các index được tích hợp sẵn (migration `0013_high_load_flow_runs_items_idx`)

| Index | Mục đích |
|-------|---------|
| `items_site_coll_updated_idx` | Sắp xếp danh sách mặc định `(site_id, collection_id, updated_at)` |
| `items_deliver_idx` | Bộ lọc cửa sổ xuất bản deliver một phần (`deleted_at IS NULL`) |
| `flow_runs_site_flow_created_idx` | Lịch sử chạy flow theo site + flow |

### Triển khai trên instance lớn (`CONCURRENTLY`)

Các migration của Drizzle chạy trong một transaction. **`CREATE INDEX CONCURRENTLY` không thể chạy trong một transaction.** Đối với các bảng có hàng triệu dòng:

1. Áp dụng migration trên bản sao staging và ghi lại thời gian tạo index.
2. Trên production, chạy DDL tạo index thủ công **bên ngoài** bộ chạy migration:

```sql
-- Mỗi đợt bảo trì tạo một index; theo dõi dung lượng ổ đĩa và `pg_stat_progress_create_index`.
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_coll_updated_idx
  ON lumibase_items (site_id, collection_id, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS items_deliver_idx
  ON lumibase_items (site_id, collection_id, status, publish_at, unpublish_at)
  WHERE deleted_at IS NULL;
```

3. Nếu bộ chạy migration đã tạo các index thường (non-concurrent), bỏ qua bước 2.

## Expression index cho các trường JSON hay truy vấn

LumiBase lưu trữ các trường của mục trong `lumibase_items.data` (JSONB). Các bộ lọc so sánh bằng trên một trường được truy vấn thường xuyên sẽ được hưởng lợi từ một expression index **cho từng khối lượng công việc của site** (nhà vận hành thêm thủ công các index này — không được gửi kèm trong các migration cốt lõi).

### Xác định các trường ứng viên

```sql
-- Ví dụ: tìm các bộ lọc chậm (yêu cầu pg_stat_statements)
SELECT query, calls, mean_exec_time
FROM pg_stat_statements
WHERE query ILIKE '%lumibase_items%'
ORDER BY mean_exec_time DESC
LIMIT 20;
```

### Mẫu: tạo index cho một trường chuỗi hay dùng

Thay thế `posts` / `slug` / `site_id` bằng tên bộ sưu tập và tên trường của bạn.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_posts_slug_idx
  ON lumibase_items (site_id, (data->>'slug'))
  WHERE deleted_at IS NULL;
```

### Mẫu: key sắp xếp dạng số bên trong JSON

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_site_products_price_idx
  ON lumibase_items (site_id, ((data->>'price')::numeric))
  WHERE deleted_at IS NULL;
```

### An toàn Đa thuê bao (Multi-tenant)

Luôn đưa `site_id` làm cột dẫn đầu để index hỗ trợ các truy vấn trong phạm vi tenant và giữ dung lượng nhỏ hơn cho mỗi site.

### Xác minh bằng EXPLAIN

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, data
FROM lumibase_items
WHERE site_id = 'YOUR_SITE_ID'
  AND collection_id = 'YOUR_COLLECTION_ID'
  AND deleted_at IS NULL
  AND data->>'slug' = 'hello-world'
LIMIT 20;
```

Tìm dòng `Index Scan` có sử dụng expression index của bạn, thay vì `Seq Scan` trên partition.

## Tùy chỉnh biến môi trường (P2)

| Biến | Mặc định | Tác dụng |
|------|----------|----------|
| `LUMIBASE_BULK_MAX` | `500` | Số item tối đa cho mỗi `POST /items/:collection/bulk` |
| `LUMIBASE_FLOW_SYNC_TIMEOUT` | `30000` | Giới hạn thời gian chạy flow đồng bộ (ms) khi không có worker hàng đợi |

Xem `docs/en/deployment/environment-variables.md` để biết danh sách đầy đủ.

## Khoảng cách tới database (benchmark read replica)

Một lượt đọc item có xác thực không được cache, nên độ trễ của nó đi theo khoảng cách giữa CMS và PostgreSQL. `apps/cms/scripts/bench-read-replica.ts` đo điều đó cho danh sách item (25 dòng kèm tổng số) và cho một item, cùng với độ trễ của một lệnh cập nhật.

```bash
docker compose -f docker/docker-compose.replica.yml up -d --wait
DATABASE_URL=postgresql://lumibase:lumibase@localhost:55872/lumibase \
LUMIBASE_TEST_REPLICA_URL=postgresql://lumibase:lumibase@localhost:55873/lumibase \
  pnpm -F @lumibase/cms exec tsx scripts/bench-read-replica.ts
```

**Các số liệu này là mô phỏng.** CMS và cả hai database chạy trên một máy, và một TCP proxy cộng thêm thời gian đi về cố định. Chúng cho biết một request phải trả bao nhiêu lượt đi về, không cho biết người dùng ở vùng khác thực sự thấy gì. Để đo một deployment thật, hãy chạy chính script này từ vùng cần đo với `BENCH_BASE_URL`, `BENCH_TOKEN`, `BENCH_SITE` và `BENCH_COLLECTION`.

Số liệu nền, trước khi có hỗ trợ read replica (2026-12-16, Apple M3, Node 24, PostgreSQL 16, 2.000 item mỗi site, 300 request cho mỗi kịch bản đọc với độ song song 8, cập nhật chạy lần lượt):

| Thời gian đi về cộng thêm | Kịch bản | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|
| 2 ms | list | 119.2 | 241.6 | 268.3 |
| 2 ms | get | 63.2 | 104.9 | 119.1 |
| 2 ms | update | 222.6 | 355.7 | 433.4 |
| 80 ms | list | 600.5 | 737.4 | 956.3 |
| 80 ms | get | 428.8 | 528.5 | 712.0 |
| 80 ms | update | 2739.8 | 3724.3 | 7055.1 |

Với khoảng cách 80 ms, một danh sách tốn khoảng bảy lượt đi về nối tiếp và một item khoảng năm lượt. Client của database cần hai lượt đi về cho một truy vấn có tham số, nên một danh sách dùng khoảng bốn lượt cho hai truy vấn nội dung của nó.

### Khi có read replica

Cùng script đó với một [read replica](../operations/read-replicas.md), chạy sau đó trong cùng ngày khi máy rảnh hơn. Hãy so các dòng trong bảng này với nhau, không so với số liệu nền ở trên.

| Thời gian đi về tới primary | Tới replica | Kịch bản | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|---|
| 2 ms | — | list | 35.0 | 45.1 | 62.0 |
| 2 ms | — | get | 24.3 | 36.2 | 56.1 |
| 2 ms | — | update | 110.0 | 301.6 | 393.5 |
| 80 ms | — | list | 529.7 | 598.4 | 782.3 |
| 80 ms | — | get | 388.0 | 517.4 | 755.4 |
| 80 ms | — | update | 2682.9 | 2863.0 | 3916.5 |
| 80 ms | 2 ms | list | 186.8 | 202.7 | 386.7 |
| 80 ms | 2 ms | get | 182.1 | 190.4 | 203.3 |
| 80 ms | 2 ms | update | 2674.7 | 2842.7 | 3751.4 |

- **Đọc:** khi primary cách 80 ms và replica ở gần, trung vị của danh sách giảm 65% thời gian và của một item giảm 53%. Replica phục vụ toàn bộ 600 lượt đọc này.
- **Phần còn lại:** khoảng 180 ms, tức hai lượt đi về. Xác thực và kiểm tra quyền truy cập vẫn hỏi primary.
- **Ghi:** không đổi (2.675 ms so với 2.683 ms). Mọi lệnh ghi vẫn đi tới primary.
- **Ở gần primary thì không được lợi gì:** khi primary gần ngang replica, hãy để trống kết nối đọc.
- **Độ trễ replication** ở khoảng 1.400 lệnh cập nhật mỗi giây: p50 4,3 ms, p95 15,2 ms, tối đa 98 ms, với cả hai server trên một máy.

Chưa đo: hai vùng thật, database được quản lý, Cloudflare Workers với Hyperdrive, và `LUMIBASE_DB_RLS=enforce`, vốn thêm lượt đi về cho mỗi câu lệnh.
