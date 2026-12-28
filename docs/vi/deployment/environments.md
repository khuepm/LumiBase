---
sourceLang: en
version: 2
lastUpdated: 2026-12-27T17:33:48.079Z
translatedFrom: en
sourceHash: 317e79694620b13e
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-27T17:33:48.079Z
codeVerifiedHash: 317e79694620b13e
codeVerifiedClaims: 28
---

# Môi trường: local, development, staging, production

Một bản triển khai LumiBase gồm một CMS, một Studio và các dịch vụ phía sau
(PostgreSQL, cache, object storage, và search nếu dùng). Một **môi trường** là
một bản sao đầy đủ, tách biệt của cả bộ đó. Trang này nói mỗi môi trường dùng
để làm gì, những gì bắt buộc phải khác nhau giữa chúng, và một phiên bản mới
đi từ môi trường này sang môi trường kế tiếp như thế nào.

Bạn không cần đủ cả bốn. Dự án cá nhân chạy tốt chỉ với **local** và
**production**. Thêm **staging** khi một lần nâng cấp hỏng sẽ gây thiệt hại, và
thêm **development** khi có hơn một người cùng merge.

Hostname bên dưới dùng `example.com`. Hãy thay bằng tên miền của bạn.

## Tóm tắt

| | Local | Development | Staging | Production |
|---|---|---|---|---|
| Mục đích | Viết và debug code | Tích hợp phần đã merge | Diễn tập bản phát hành kế tiếp | Phục vụ người dùng thật |
| Chạy ở | Máy của bạn | Một host dùng chung | Cùng nền tảng với production | Cloudflare Workers hoặc Docker |
| Phiên bản | Working tree của bạn | Đầu nhánh tích hợp | Bản release candidate | Một phiên bản đã phát hành |
| Dữ liệu | Bỏ được | Bỏ được | Bản sao sát thực tế, không bao giờ là dữ liệu thật | Dữ liệu thật, có backup |
| `LUMIBASE_ENV` | `development` | `staging` | `staging` | `production` |
| `LUMIBASE_DEV_AUTH` | được phép `true` | `false` | `false` | `false` |
| Ai vào được | Bạn | Nhóm của bạn | Nhóm của bạn | Người dùng của bạn |

Mỗi môi trường có database, cache, storage bucket, queue và secret **riêng**.
Dùng chung bất kỳ thứ nào giữa các môi trường là làm mất ý nghĩa của việc tách:
khi đó một migration thử hay một webhook thử sẽ chạm vào dữ liệu thật.

## Local

Để viết code. Không gì ở đây truy cập được từ bên ngoài máy của bạn.

```bash
docker compose -f docker/docker-compose.yml up -d
pnpm dev
```

CMS lắng nghe ở `http://localhost:1989` và Studio ở
`http://localhost:2026`. Xem [Local development](./local-development.md).

- `LUMIBASE_DEV_AUTH=true` bỏ qua bước đăng nhập: CMS chấp nhận token `dev:`
  không ký. Biến này chỉ dành cho môi trường này.
- Dữ liệu bỏ được. Cứ reset mỗi khi migration bạn đang viết chạy sai.

## Development

Một bản dùng chung, luôn bật, bám theo nhánh tích hợp của bạn. Việc của nó là
cho thấy phần đã merge vẫn khởi động được và vẫn nói chuyện được với dịch vụ
thật. Nó sẽ hỏng thường xuyên; nó tồn tại để làm việc đó.

- **Deploy sau mỗi lần merge**, tự động. Không ai phải nhớ làm việc này.
- **Dùng runtime nào rẻ nhất để giữ chạy.** Stack Docker trên một VM nhỏ là
  đủ, và nó chạy được các job định kỳ mà một tài khoản Workers bị giới hạn có
  thể không còn chỗ.
- **Xác thực là thật.** Đặt `LUMIBASE_DEV_AUTH=false` và `LUMIBASE_ENV=staging`.
  `development` dành cho máy của riêng bạn.
- **Dữ liệu bỏ được.** Hãy seed; đừng chép production vào đây.

Trên Docker, ghim image vào `edge` (build từ `main` bởi
`.github/workflows/docker-publish.yml`) hoặc vào image bạn tự build từ nhánh
của mình bằng `docker/docker-compose.build.yml`.

## Staging

Một buổi diễn tập của production. Nó chạy phiên bản bạn sắp phát hành, trên
**cùng nền tảng** với production, để thứ gì qua được ở đây thì qua được ở đó.

- **Cùng runtime với production.** Nếu production chạy trên Workers thì staging
  là một môi trường Workers; nếu production là Docker image thì staging là
  chính image đó. Lỗi chỉ có trên một runtime sẽ được tìm ra ở đây, hoặc không
  bao giờ.
- **Cùng hình dạng, kích thước nhỏ hơn.** Cùng dịch vụ, cùng loại database,
  cùng *tên* secret với giá trị khác.
- **Chạy nâng cấp ở đây trước.** Áp migration của bản phát hành vào staging và
  kiểm kết quả trước khi production thấy chúng.
- **Không có tác dụng phụ thật.** Tích hợp thanh toán, email và webhook trỏ tới
  endpoint test hoặc sandbox.

Trên Cloudflare, một môi trường là một khối trong `apps/cms/wrangler.toml` với
tên Worker, route, queue và binding riêng:

```bash
pnpm --filter @lumibase/cms deploy:staging
```

[Shared-domain environments](./shared-domain-environments.md) hướng dẫn phần
thiết lập một lần, gồm cả cách phục vụ Studio và API từ một hostname.

Trên Docker, staging là một bản triển khai thứ hai của
`docker/docker-compose.prod.yml` với `docker/.env` riêng, database riêng và
hostname riêng.

## Production

Môi trường mà người dùng của bạn phụ thuộc vào.

- **Chạy một phiên bản đã phát hành, có ghim.** Trên Docker đặt
  `LUMIBASE_VERSION` thành một bản phát hành chính xác; file compose rơi về
  `latest` khi biến này không đặt, và image không ghim sẽ tự nâng cấp mỗi khi
  container được tạo lại.
- **`LUMIBASE_ENV=production`.** Biến này bật các mặc định chặt hơn:
  `CORS_ALLOWED_ORIGINS` phải liệt kê origin thật (`*` bị từ chối), và
  `POST /api/v1/setup/complete` đòi một setup token dùng một lần, trừ khi
  `LUMIBASE_REQUIRE_SETUP_TOKEN` nói khác.
- **`LUMIBASE_DEV_AUTH` không bao giờ là `true`.** `pnpm release:check` fail
  khi cấu hình production phân giải ra `true`.
- **Quyết định ai được tạo organization.** Để `LUMIBASE_ALLOW_ORG_SIGNUP`
  không đặt nếu chỉ operator bootstrap được tạo, hoặc đặt `true` để người dùng
  Studio đã đăng nhập tự tạo.
- **Backup trước mỗi lần nâng cấp** có liệt kê thay đổi database. Xem
  [Upgrade operations](../operations/upgrades.md).

Hướng dẫn theo nền tảng: [Cloudflare](./cloudflare.md), [Docker](./docker.md),
[Kubernetes](./kubernetes-helm.md), [one-click hosts](./one-click.md).

## Giữ non-production ở chế độ riêng tư

Development và staging chứa tính năng chưa xong và tài khoản test. Không ai
ngoài nhóm của bạn được mở chúng, và công cụ tìm kiếm không bao giờ được index
chúng.

- **Đặt một lớp kiểm soát truy cập trước hostname.** Một identity-aware proxy
  (Cloudflare Access, một OAuth proxy, VPN của bạn) hoặc danh sách IP cho phép
  trên reverse proxy. Làm việc này ở edge, trước cả Studio lẫn API.
- **Cấp credential riêng cho tự động hoá.** Smoke test trong CI dùng service
  token của lớp truy cập, không dùng đăng nhập của một người.
- **Không dùng lại secret của production.** Một secret staging bị lộ không được
  mở được production. Điều này gồm cả `JWT_SECRET` và mọi khoá của provider.
- **Không công bố các hostname đó.** Giữ chúng ngoài tài liệu public, sitemap
  và cấu hình phía client của các site public.

Với Studio production, [Private admin path](./private-admin-path.md) nói về
cách giữ lối vào quản trị không bị quảng bá.

## Đưa một phiên bản qua các môi trường

Một phiên bản đi tới; không gì bị sửa tại chỗ trên đường đi.

1. **Merge** vào nhánh tích hợp. Development tự cập nhật.
2. **Cắt một release candidate** và deploy lên staging. Chạy migration ở đó.
   Trên Docker, xem trước mà không áp gì:

   ```bash
   docker compose -f docker/docker-compose.prod.yml --env-file docker/.env run --rm -e MIGRATION_MODE=preflight cms
   ```

3. **Kiểm staging.** `/health` trả lời khi tiến trình đã lên; `/health/ready`
   chỉ trả 200 khi các phụ thuộc của nó truy cập được.
4. **Gắn tag bản phát hành** và deploy đúng phiên bản đó lên production.
5. **Xác nhận thứ đang chạy.** `GET /api/v1/system/version` báo `version`,
   `gitSha`, `buildTime` và `releaseChannel` của bản build đã deploy.

Nếu một bước fail, sửa trên nhánh rồi bắt đầu lại từ bước 1. Đừng vá tay
staging hay production; lần deploy sau sẽ âm thầm xoá bản vá đó.

Cấu hình site theo cùng quy tắc: giữ nó trong file và áp cùng một manifest lần
lượt cho từng môi trường. Xem
[Multi-tenant deployment topologies](./multi-tenant-topologies.md), mục T7.

## Chạy nhiều hơn một instance production

Một số operator chạy nhiều instance production từ cùng một mã: mỗi vùng một
instance, mỗi khách hàng một instance, hoặc một instance nội bộ bên cạnh một
instance cho khách. Mỗi instance là một môi trường theo nghĩa ở trên, với dữ
liệu và secret riêng.

- **Nâng cấp chúng từ cùng một bản phát hành.** Cho mọi instance cùng một
  phiên bản, thay vì để mỗi instance trôi theo lịch riêng.
- **Đi theo thứ tự.** Nâng cấp instance mà sự cố ở đó ít tốn kém nhất, kiểm nó,
  rồi tiếp tục. Mục 8.1 của
  [Multi-tenant deployment topologies](./multi-tenant-topologies.md) mô tả các
  nhóm wave.
- **Phát hiện lệch phiên bản.** So `version` từ `GET /api/v1/system/version`
  giữa các instance và cảnh báo khi chúng khác nhau lâu hơn thời gian một lần
  nâng cấp.
- **Cho mỗi instance một danh tính riêng.** `apps/cms/wrangler.toml` đặt
  `LUMIBASE_INSTANCE_ID` và `LUMIBASE_RELEASE_CHANNEL` khác nhau cho từng môi
  trường; hãy làm vậy cho mỗi instance bạn thêm.

## Liên quan

- [Deployment overview](./overview.md)
- [Environment variables](./environment-variables.md)
- [Shared-domain environments](./shared-domain-environments.md)
- [Upgrade operations](../operations/upgrades.md)
