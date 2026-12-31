---
version: 5
lastUpdated: 2026-12-30T21:34:26.272Z
sourceLang: en
translatedFrom: en
sourceHash: 816b27590504701e
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-30T21:34:26.272Z
codeVerifiedHash: 816b27590504701e
codeVerifiedClaims: 8
---

# Cloudflare Deployment

Hướng dẫn này bao gồm việc triển khai Cloudflare được monorepo sử dụng: CMS API chạy như một Worker và ứng dụng tài liệu được triển khai như một static site trên Cloudflare Pages.

## Prerequisites

- Node.js 22 trở lên.
- `pnpm` khớp với trường `packageManager` ở gốc.
- Wrangler đã xác thực với tài khoản có quyền ghi Workers, Pages, KV, R2, Hyperdrive và Durable Objects.
- Giá trị production cho PostgreSQL, Cloudflare Access và các secret JWT của CMS.

Kiểm tra đăng nhập:

```bash
pnpm exec wrangler whoami
```

## CMS Worker

Worker nằm ở `apps/cms` và sử dụng `apps/cms/wrangler.toml`.

Tạo hoặc gắn các binding production trước khi triển khai:

```bash
pnpm exec wrangler hyperdrive create lumibase-hyperdrive \
  --connection-string="postgres://user:pass@host:5432/lumibase"

pnpm exec wrangler kv namespace create CONFIG_CACHE
pnpm exec wrangler r2 bucket create lumibase-media
```

Cập nhật `apps/cms/wrangler.toml` với các ID được trả về. Giữ các giá trị mặc định local trong khối `[vars]` cấp cao nhất, và giữ các giá trị không nhạy cảm cùng binding cho staging/production trong các profile có tên `[env.staging]` và `[env.production]`. Không đặt các giá trị secret production trong `wrangler.toml`; hãy lưu trữ chúng dưới dạng Cloudflare secrets:

```bash
cd apps/cms
pnpm exec wrangler secret put JWT_SECRET --env production
pnpm exec wrangler secret put CF_ACCESS_CERTS_URL --env production
pnpm exec wrangler secret put CF_ACCESS_AUDIENCE --env production
```

Chạy release guard trước khi triển khai. Nó xác nhận rằng production không sử dụng dev auth, secret JWT phát triển không xuất hiện, và các secret bắt buộc tồn tại trong biến môi trường CI hoặc Cloudflare secrets:

```bash
pnpm release:check
```

Build và triển khai:

```bash
pnpm --filter @lumibase/cms build:production
pnpm --filter @lumibase/cms deploy:production
```

Sau khi triển khai, hãy xác minh:

```bash
curl -fsS https://<worker-host>/health
```

**Setup token cho lần chạy đầu.** Ở production, setup wizard đòi một token
dùng một lần (#992), để không ai tìm thấy Worker trước bạn chiếm được tài khoản
admin. Workers không có bước khởi động để sinh và in token, nên hãy tự đặt token
trước khi mở wizard, nhập nó ở màn hình đầu tiên của wizard, và xoá nó sau khi
setup xong:

```bash
openssl rand -base64 32 | pnpm exec wrangler secret put LUMIBASE_SETUP_TOKEN --env production
# sau khi setup:
pnpm exec wrangler secret delete LUMIBASE_SETUP_TOKEN --env production
```

Thiếu nó thì `POST /api/v1/setup/complete` trả `503 SETUP_TOKEN_NOT_ISSUED`.
`LUMIBASE_REQUIRE_SETUP_TOKEN=false` tắt cổng này có chủ đích.

## Documentation Site

Docs viewer đọc markdown từ thư mục `docs/` ở gốc và build ra `apps/docs/dist`.

```bash
pnpm --filter @lumibase/docs build
pnpm docs:deploy
```

Script deploy ở gốc chạy:

```bash
wrangler pages deploy apps/docs/dist --project-name lumibase-docs
```

## Production Notes

- Không triển khai production với `LUMIBASE_DEV_AUTH="true"` hoặc `JWT_SECRET` phát triển; `pnpm release:check` sẽ chặn các giá trị này trước `wrangler deploy`.
- Giữ các migration của Durable Object trong các mục `[[migrations]]` cấp cao nhất trong `wrangler.toml`.
- Chạy các migration của database trước khi công khai bản build API mới nếu mã phụ thuộc vào các thay đổi schema. Release bằng tag làm việc này tự động; xem [Production database migrations](#production-database-migrations).
- Giữ việc triển khai docs và Worker riêng biệt để các thay đổi chỉ liên quan đến tài liệu không buộc phải triển khai lại API.

## Production database migrations

Worker không có bước khởi động, nên không tự migrate database của mình như entrypoint Docker. Khi push một tag `v*`, `release.yml` chạy job `migrate-production-database` sau khi image Docker đã publish và trước `deploy-cloudflare-worker-cms`. Bước deploy Worker chờ job này, nên một bản release không bao giờ chạy code trên schema cũ hơn.

Job mở một phiên SSH tới một máy kết nối được PostgreSQL production và gửi đúng một lệnh, `migrate <version>`. Trên máy đó, `scripts/release/production-migrate.sh` là forced command của khóa:

1. Script pull `ghcr.io/khuepm/lumibase-cms:<version>` và chạy migrator của chính image đó ở chế độ `preflight`.
2. Không có gì chờ áp thì dừng ở đây.
3. Nếu có, script ghi một bản `pg_dump` vào `BACKUP_DIR` (giữ `BACKUP_KEEP` bản mới nhất), chạy `apply`, rồi chạy preflight lần nữa để chắc không còn gì chờ áp.

Bất kỳ bước nào lỗi thì job fail, và Worker không được deploy. Thông tin đăng nhập database nằm lại trên máy đó, trong `/etc/lumibase-migrate/env`; GitHub chỉ giữ khóa.

### Chọn bản phát hành nào lên production

Tag chỉ deploy CMS đang chạy khi repository variable `DEPLOY_PRODUCTION` là `true`. Khi không có, bản phát hành vẫn có GitHub Release, Docker image, Helm chart, các gói npm, trang docs, landing và marketplace, nhưng không chạy migration và không deploy Worker lẫn Studio. Đặt variable này trước khi push tag của bản cần lên production; job migration của bản đó áp dụng mọi migration mà các bản trước đã bỏ qua.

### Set it up

Trên máy chạy migration, với quyền root:

```bash
useradd --create-home --shell /bin/bash lumibase-migrate
usermod -aG docker lumibase-migrate
install -m 0755 scripts/release/production-migrate.sh /usr/local/bin/lumibase-production-migrate
install -d -m 0700 -o lumibase-migrate -g lumibase-migrate /etc/lumibase-migrate /data/backups/pre-migrate
```

Ghi `/etc/lumibase-migrate/env` (quyền `0600`, chủ sở hữu `lumibase-migrate`) với `DATABASE_URL` là chuỗi kết nối của user sở hữu schema. Phần đầu script liệt kê các khóa tùy chọn. Sau đó thêm một dòng vào `~lumibase-migrate/.ssh/authorized_keys`:

```text
command="/usr/local/bin/lumibase-production-migrate",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 AAAA… lumibase-release-migrate
```

Trong environment `production` của repository, đặt ba secret:

| Secret | Giá trị |
| --- | --- |
| `PROD_MIGRATE_SSH_KEY` | Khóa riêng (private key) của dòng trên |
| `PROD_MIGRATE_SSH_TARGET` | `lumibase-migrate@<host>` |
| `PROD_MIGRATE_SSH_KNOWN_HOSTS` | Khóa của máy, lấy bằng `ssh-keyscan -t ed25519 <host>`; đối chiếu fingerprint với máy trước khi lưu |

Khi đã đặt `CLOUDFLARE_API_TOKEN` mà thiếu một trong các secret này, job sẽ fail thay vì để Worker deploy mà thiếu migration. Để chạy tay đúng bước này, ví dụ sau khi khôi phục backup:

```bash
ssh -i <key> lumibase-migrate@<host> "migrate 2.5.0"
```
