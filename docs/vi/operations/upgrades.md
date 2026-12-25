---
version: 12
lastUpdated: 2026-12-25T06:44:17.019Z
sourceLang: en
translatedFrom: en
sourceHash: 8630d240ee57fe16
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T06:44:17.019Z
codeVerifiedHash: 8630d240ee57fe16
codeVerifiedClaims: 22
---

# Vận hành nâng cấp

Runbook này định nghĩa luồng nâng cấp tối thiểu cho LumiBase trên môi trường Cloudflare-hosted và Docker self-hosted. Hãy xem mỗi lần nâng cấp là một thay đổi vận hành: chọn phiên bản rõ ràng, sao lưu dữ liệu, chạy migration có kiểm soát, xác minh ứng dụng đang chạy và chuẩn bị kế hoạch rollback có giới hạn.

## Chính sách versioning: fixed-version

LumiBase dùng chính sách vận hành **fixed-version** cho nâng cấp production.

- Pin production vào một release channel hoặc một phiên bản bất biến thay vì tự động theo một target thay đổi liên tục mà chưa được duyệt.
- Ghi lại phiên bản app hiện tại, phiên bản app mục tiêu, migration identifier, Docker image digest nếu có, và thời điểm deploy trong change ticket.
- Promote phiên bản theo thứ tự: development, staging, rồi production.
- Tránh trộn app binary và database schema version ngoài compatibility window được ghi trong release note của từng bản phát hành.

## Release channels

Các release channel được hỗ trợ:

| Channel | Ý nghĩa | Khuyến nghị sử dụng |
|---------|---------|---------------------|
| `edge` | Kênh preview thay đổi nhanh, build từ các thay đổi mới nhất đã được chấp nhận. | Chỉ dùng cho development và tích hợp sớm. |
| `latest` | Bản hiện tại được khuyến nghị chung. | Deployment nhỏ, không quá critical, có review trước khi nhận patch mới. |
| `X.Y` | Nhánh minor release, ví dụ `1.4`. | Production fleet muốn nhận patch trong cùng một minor line. |
| `X.Y.Z` | Patch release cố định đầy đủ, ví dụ `1.4.2`. | Production cần deploy tái lập được và phê duyệt thay đổi rõ ràng. |

Ưu tiên `X.Y.Z` cho production có yêu cầu tuân thủ hoặc high availability. Chỉ dùng `X.Y` khi đội ngũ có cổng kiểm thử staging tự động cho patch release mới.

## Luồng nâng cấp Cloudflare-hosted

1. Đọc release notes của phiên bản mục tiêu và xác định thay đổi cần thiết cho environment variable, binding, queue, R2, KV, Hyperdrive, D1/Postgres và migration.
2. Snapshot cấu hình và metadata secrets mà không lộ giá trị secret.
3. Chạy [backup checklist](#backup-checklist).
4. Deploy phiên bản CMS Worker mục tiêu lên staging trước.
5. Chạy [migration checklist](#migration-checklist) trên staging.
6. Kiểm tra endpoint version của app:

   ```bash
   curl -fsS https://<cms-host>/api/v1/system/version
   ```

7. Smoke test authentication, truy cập Studio, đọc/ghi collection, thao tác file, flows/webhooks và realtime nếu bật.
8. Promote cùng fixed release lên production bằng quy trình deploy Cloudflare đã được duyệt.
9. Chạy lại kiểm tra version và smoke test production.
10. Giữ deployment app trước đó sẵn sàng cho đến khi hết rollback window.

## Luồng nâng cấp Docker self-host

1. Đọc release notes của phiên bản mục tiêu và xác nhận compose file, environment variables, volumes và database version đáp ứng yêu cầu của bản mục tiêu.
2. Chạy [backup checklist](#backup-checklist).
3. Pull image CMS mục tiêu:

   ```bash
   docker compose pull cms
   ```

4. Khởi động riêng service CMS bằng image mới:

   ```bash
   docker compose up -d cms
   ```

5. Chạy [migration checklist](#migration-checklist).
6. Kiểm tra endpoint version của app từ host hoặc load balancer:

   ```bash
   curl -fsS http://localhost:1989/api/v1/system/version
   ```

7. Kiểm tra trạng thái container và logs:

   ```bash
   docker compose ps cms
   docker compose logs --tail=200 cms
   ```

8. Smoke test authentication, truy cập Studio, đọc/ghi collection, thao tác file, flows/webhooks và realtime nếu bật.
9. Giữ image tag hoặc digest trước đó trong local cho đến khi hết rollback window.

## Nút Upgrade trong ứng dụng

**Settings → Updates → Upgrade this deployment** trong Studio chạy các luồng ở
trên bằng một nút. Một instance đang chạy không tự thay thế chính nó được, nên
nút này nhờ một thứ bên ngoài process làm việc đó — một deploy hook do
operator cấu hình — rồi theo dõi `GET /api/v1/system/version` cho tới khi phiên
bản mới trả lời ([#898](https://github.com/khuepm/LumiBase/issues/898)).

Chỉ bootstrap admin thấy và dùng được nút này, và phải đăng nhập với tư cách
một người: API key bị từ chối. Mọi yêu cầu đều được ghi vào audit log ở cấp
instance (`system.upgrade_requested`, `system.upgrade_request_failed`).

**Luồng.**

1. **Preflight** (`GET /api/v1/system/upgrade/preflight`): phiên bản đang chạy,
   bản phát hành mới nhất trên kênh đã cấu hình (đọc từ `releases.json` công
   khai), phiên bản tối thiểu được nâng thẳng lên bản đó, các migration của
   phiên bản đang chạy chưa được áp dụng, cảnh báo migration của bản phát hành,
   ai chạy migration, và đã cấu hình hook hay chưa. Mọi kiểm tra phải đạt.
2. **Xác nhận**: admin xác nhận đã có bản backup database mới nhất
   (bắt buộc `backupAcknowledged: true`).
3. **Gửi yêu cầu** (`POST /api/v1/system/upgrade`): hook được gọi một lần cho
   mỗi phiên bản đích. Gửi lại cho cùng phiên bản thì nhận lại yêu cầu đã ghi
   mà không gọi hook lần nữa; yêu cầu bị lỗi — hoặc sau 30 phút vẫn chưa có
   phản hồi — chỉ được thử lại khi gửi `retry: true`.
4. **Tiến độ**: Studio liên tục hỏi endpoint version. Yêu cầu chuyển sang
   `completed` khi deployment báo đúng phiên bản đích. Sau 30 phút mà chưa có,
   Studio hiển thị hướng dẫn rollback: deploy lại phiên bản trước, và khôi phục
   backup nếu migration đã chạy (xem [Rollback app](#rollback-app)).

**Cấu hình** (chỉ qua biến môi trường; không sửa được từ Studio):

| Biến | Mục đích |
|---|---|
| `LUMIBASE_UPGRADE_PROVIDER` | `webhook` để bật nút; mặc định `none` (Studio hiển thị các kiểm tra và hướng dẫn này). |
| `LUMIBASE_UPGRADE_WEBHOOK_URL` | Nơi nhận yêu cầu: một relay CI, một dịch vụ cập nhật chạy cạnh container, hoặc control plane của LumiBase với instance do LumiBase vận hành. |
| `LUMIBASE_UPGRADE_WEBHOOK_SECRET` | Khoá HMAC để bên nhận kiểm tra yêu cầu. |
| `LUMIBASE_RELEASES_URL` | Manifest phát hành; mặc định `https://docs.lumibase.dev/releases.json`. |
| `LUMIBASE_UPGRADE_CHANNEL` | `stable` (mặc định) hoặc `edge`. |
| `LUMIBASE_MIGRATIONS_RUNNER` | `startup` hoặc `pipeline`; xem bên dưới. |

**Hợp đồng webhook.** Một `POST` với body JSON như sau:

```json
{
  "event": "lumibase.upgrade.requested",
  "requestId": "…",
  "fromVersion": "2.2.0",
  "targetVersion": "2.3.0",
  "channel": "stable",
  "instanceId": "lumibase-production",
  "runtime": "docker",
  "migrationsRunner": "startup",
  "requestedAt": "2026-12-02T10:00:00.000Z"
}
```

Yêu cầu mang các header `X-LumiBase-Event`, `X-LumiBase-Timestamp` (giây Unix)
và `X-LumiBase-Signature: sha256=<hex>`, là HMAC-SHA256 của
`<timestamp>.<raw body>` với khoá `LUMIBASE_UPGRADE_WEBHOOK_SECRET`. Bên nhận
phải kiểm tra chữ ký và từ chối timestamp cũ hơn vài phút. Mọi mã `2xx` đều
nghĩa là đã nhận; body có thể chứa `{ "reference": "<run id>" }`, Studio sẽ
hiển thị giá trị này. Redirect bị từ chối.

**Ai chạy migration.** Nút đi theo chế độ triển khai:

- **Docker / tự host** (`startup`, mặc định): image mới áp dụng migration khi
  khởi động (entrypoint của container chạy migration runner trước server). Bên
  nhận chỉ cần kéo image mới và khởi động lại — ví dụ một dịch vụ cập nhật chạy
  cạnh container. Không bao giờ đưa Docker socket cho container CMS.
- **Cloudflare Workers** (`pipeline`, mặc định ở đây): bên nhận là CI của
  operator, chạy `pnpm db:migrate` rồi `wrangler deploy`, như trong
  [Luồng nâng cấp Cloudflare-hosted](#luồng-nâng-cấp-cloudflare-hosted). CMS
  không giữ token deploy của Cloudflare: secret của webhook chỉ yêu cầu nâng
  cấp được, không thay được code đang chạy.
- **Do LumiBase vận hành**: hook là control plane, nơi triển khai phiên bản
  theo cùng cách đó.

## Backup checklist

Trước mọi lần nâng cấp, cần lưu đủ trạng thái để khôi phục dịch vụ ngoài đường rollback của ứng dụng:

- Database logical backup, kèm kiểm thử restore cho dataset production-critical.
- Backup object storage hoặc snapshot có versioning cho file upload và generated assets.
- Export cấu hình LumiBase cho collections, fields, roles, policies, permissions, flows, webhooks và extensions.
- Inventory environment variables và platform bindings.
- Phiên bản app hiện tại và phiên bản app mục tiêu.
- Docker image tag và digest hiện tại cho cài đặt self-hosted.
- Cloudflare Worker deployment ID hiện tại cho cài đặt Cloudflare-hosted.
- Nội dung migration history table và danh sách pending migration.
- Logs ứng dụng gần nhất và metrics baseline.

## Migration checklist

Chạy migration có chủ đích và xác minh cả schema lẫn hành vi ứng dụng:

- Đọc release notes để nhận diện migration phá huỷ dữ liệu, chạy lâu hoặc cần thao tác thủ công.
- Xác nhận backup database đã hoàn tất và có thể restore.
- Xác nhận không có pending migration bất ngờ trước khi bắt đầu.
- Chạy migration ở staging trước production.
- Với production, đặt maintenance window nếu migration thay đổi bảng lớn, index, constraint, permissions hoặc dữ liệu theo tenant.
- Apply migration bằng cùng phiên bản ứng dụng sẽ phục vụ traffic.
- Xác minh migration history sau khi hoàn tất.
- Nếu deployment dùng RLS backstop, áp lại `packages/database/migrations/rls-policies.sql` bằng owner của database sau khi chạy migration (`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f packages/database/migrations/rls-policies.sql`). File này idempotent. Sau đó kiểm policy như mục "Bảo mật database" trong `DEPLOYMENT-CHECKLIST.md`. Deployment đã áp file trước B125 bắt buộc phải áp lại: bản cũ chỉ có policy restrictive nên role ứng dụng non-superuser không thấy dòng nào. Policy chỉ thực thi khi `LUMIBASE_DB_RLS=enforce` và role ứng dụng NOBYPASSRLS (opt-in, B130). Bật lên không cần migration hay backfill: tạo role ứng dụng và system role, đặt `DATABASE_SYSTEM_URL` (hoặc bind `HYPERDRIVE_SYSTEM`) và cờ, như trong [Scope RLS trên request path](../features/rls-request-scope.md). Để rollback, đặt `LUMIBASE_DB_RLS=off` và trỏ ứng dụng về lại role bypass RLS. Deployment mặc định không cần làm gì; khi tắt cờ, `withRls` không còn chạy câu `set_config` cũ trên mỗi request.
- Smoke test core reads/writes cho ít nhất một site tenant đại diện.
- Ghi lại migration ID đã apply trong lần nâng cấp.

## Nâng cấp lên 1.0

`1.0.0` là bản phát hành đầu tiên có cam kết ổn định theo semver (xem [chính sách versioning](#) trong README). Vì nó freeze public surface, đường nâng cấp lên 1.0 phụ thuộc vào version bạn đang chạy. Đọc hết mục này trước khi bắt đầu — một số version nâng cấp tại chỗ được, số khác cần một bước trung gian, và có một dải version không thể migrate tiến lên.

### Các nguồn nâng cấp được hỗ trợ

| Từ | Đường lên 1.0.0 | Ghi chú |
|------|---------------|-------|
| `0.18.x` – `0.26.x`, `1.0.0-rc.x` | Trực tiếp. | Table prefix và mô hình RBAC đã khớp 1.0. Chạy [migration checklist](#migration-checklist) và [kiểm tra trước 0017](#kiểm-tra-trước-migration-0017); ngoài ra không có bước dữ liệu thủ công. Migration trong dải này thêm bảng, cột và index (`IF NOT EXISTS`), không bao giờ xoá hay đổi tên bảng hoặc cột. Ba migration đổi constraint: `0012` thêm constraint `CHECK` (xem [rollback](#rollback-từ-10)), `0013` bỏ `NOT NULL` khỏi `lumibase_flow_runs.flow_id` và `started_at`, còn `0017` thêm một unique index có thể fail trên dữ liệu đang có. |
| `0.6.x` – `0.17.x` | Trực tiếp, **kèm RBAC post-check bên dưới**. | Migration schema là cộng dồn và idempotent. Migration `0088` chuyển cờ role sang policy; bước kiểm tra thủ công duy nhất là post-check của nó (xem [RBAC backfill role→policy](#rbac-backfill-rolepolicy)). |
| Trước `0.17.0` (bảng chưa có prefix) | **Không hỗ trợ nâng cấp tại chỗ.** | Thay đổi table-prefix ở `0.17.x` chỉ áp dụng cho fresh-install. Instance tạo trước `0.17.0` phải export dữ liệu (collections, items, files, roles/policies/permissions, flows, webhooks) và re-import vào một bản `1.0.0` mới. Không có migration tiến lên cho schema chưa prefix. |
| Trước `0.6.0` | Qua một bản trung gian `0.17.x` – `0.26.x` trước. | Nâng lên một bản `0.x` gần đây (bản này áp dụng RBAC backfill và xử lý prefix), verify, rồi nâng lên `1.0.0`. Không nhảy thẳng. |

Xác định version hiện tại qua `/api/v1/system/version` trước khi chọn dòng phù hợp.

### RBAC backfill role→policy

Từ migration `0088_role_flag_policies` (#358), **policy** là nguồn duy nhất của `admin_access` và `app_access` cho bộ đánh giá quyền. Instance có từ trước mô hình policy lưu các cờ này trên **role**; migration cấp cho mỗi role mang cờ một managed policy chỉ chứa cờ (`lumibase_policies.managed_role_id`) với đúng các giá trị đó, và hai trigger của database giữ nó đồng bộ với role từ đó về sau. Không còn bước backfill thủ công, và cột cờ của role không bao giờ bị sửa.

Policy do bản backfill thủ công trước đây tạo (`legacy_role_flags_<role_key>_<role_id>`) được nhận làm managed policy nếu còn nguyên vẹn; policy đã bị sửa thì vẫn là policy thường. Hợp đồng đầy đủ: [Role Flag to Policy Flag Migration](../features/role-policy-flag-migration.md).

Script đi kèm giờ là công cụ kiểm tra và sửa (sửa cũng chạy post-check và thoát với mã khác 0 nếu lỗi):

```bash
DATABASE_URL=postgresql://... pnpm --filter @lumibase/database backfill:role-policies verify   # post-check only
DATABASE_URL=postgresql://... pnpm --filter @lumibase/database backfill:role-policies          # repair + verify
```

Sau khi nâng cấp, post-check phải trả về **không dòng nào** — mọi role mang cờ có managed policy cùng cờ và không guard, và không role nào không mang cờ lại có policy đó. SQL nằm ở [§5 của tài liệu migration](../features/role-policy-flag-migration.md#5-verification-checklist). Có dòng nghĩa là trigger đã bị bỏ qua (bị tắt, hoặc dữ liệu được khôi phục bằng tay); lệnh sửa sẽ khắc phục.

Rồi xác nhận effective access không đổi: role admin legacy vẫn là admin, role chỉ-app legacy vẫn vào được Studio, và role không có app access vẫn không vào được. Đường này — các dạng role pre-policy → managed policy → post-check không dòng nào → policy bị xóa tự quay lại → lệnh sửa hội tụ — chạy trong CI ở `apps/cms/src/__tests__/upgrade-path.e2e.test.ts` (job `e2e-golden-path`), nên một build xanh chính là bằng chứng cho release gate. Cột cờ role được giữ thêm một bản minor; chúng bị bỏ ở Phase E.

### Kiểm tra trước migration 0017

`0017_one_active_run_per_goal` thêm unique index `agent_runs_one_active_per_goal_idx`: mỗi goal có tối đa một agent run ở trạng thái `queued` hoặc `running`. Nếu dữ liệu đã có goal mang hai run như vậy, việc tạo index bị huỷ và migration dừng lại. Chạy câu sau trước khi nâng cấp; kết quả phải không có dòng nào:

```sql
SELECT site_id, goal_id, count(*), array_agg(id) AS run_ids
FROM lumibase_agent_runs
WHERE status IN ('queued', 'running')
GROUP BY site_id, goal_id
HAVING count(*) > 1;
```

Với mỗi nhóm, giữ run mới nhất và chuyển các run còn lại sang `cancelled`, kèm `error` nêu lý do. Không xoá chúng: một run từng ở `running` có thể đã sửa nội dung, và tool call của nó là bản ghi duy nhất về việc nó đã làm. File migration có sẵn câu `UPDATE` chính xác.

### Rollback từ 1.0

- **Application:** rollback về deployment `0.26.x` hoặc `1.0.0-rc.x` trước đó theo [rollback app](#rollback-app). Migration từ `0.18.x` tới `1.0.0` thêm bảng, cột và index, nên app version đó bỏ qua những gì nó không biết. Không lùi xuống dưới `0.26.0`: từ migration `0013`, run AI chat được lưu trong `lumibase_flow_runs` với `flow_id` null, mà các bản trước không được xây để đọc.
- **Hai constraint cần biết:** migration `0012_public_role_least_privilege` thêm hai constraint `CHECK` — `roles_public_least_privilege` trên `lumibase_roles` (`system_key = 'public'` ⇒ `admin_access` và `app_access` đều false) và `policies_public_least_privilege` trên `lumibase_policies` (`key = 'public'` ⇒ hai cờ đó cộng `enforce_tfa` false). Một cờ elevation trên realm ẩn danh chính là unauthenticated admin bypass, nên nó được ghim ở tầng database chứ không chỉ ở service layer. Chúng từ chối ghi, không xoá gì, và rollback không có gì phải hoàn tác: role public ship *cùng* `0.25.0`, nên không bản nào trước đó tạo ra role vi phạm. Hai hệ quả cần biết:
  - Postgres validate một `CHECK` với các dòng đang có ngay khi thêm, nên nếu một operator từng tự tạo policy key `public` với cờ elevation trước khi nâng cấp thì migration **fail** thay vì âm thầm nới lỏng. Xoá cờ trên dòng đó rồi chạy lại.
  - App version đã rollback nếu cố cấp elevated access cho role public sẽ nhận constraint violation thay vì thành công. Đó là constraint đang làm việc, không phải lỗi rollback.
- **Cờ role RBAC:** cột cờ của role không bị đụng đến, nên rollback ứng dụng vẫn giữ quyền. Đừng xóa managed policy khi bản hiện tại đang phục vụ; để hoàn tác chính migration `0088` xem [§6 Rollback](../features/role-policy-flag-migration.md#6-rollback).
- **Đường re-import pre-0.17:** không có rollback về schema chưa prefix cũ; giữ instance nguồn chạy read-only cho tới khi bản cài 1.0 được verify.

## Cửa sổ rolling

Khi một rollout đang chạy, và sau khi rollback app, hai phiên bản LumiBase dùng chung một database, một cache và một queue. LumiBase chỉ hỗ trợ việc này cho **hai bản phát hành liền nhau** (N và N−1). Muốn nhảy qua một bản thì dừng phiên bản cũ trước.

| Trạng thái chung | Code cũ và mới tương thích bằng cách nào | CI có kiểm |
|---|---|---|
| Database schema | Một bản phát hành chỉ thêm vào schema. Thứ mà bản trước còn dùng được xoá ở bản sau đó. | **Có.** `pnpm db:lint` từ chối migration không additive, và `pnpm db:compat` chạy bản trước trên schema mới, rồi chạy code mới trên schema của bản trước. |
| Migration runner | Runner chấp nhận database mà một bản mới hơn đã migrate (từ 2.7.0). | **Có** |
| Tin nhắn realtime | Mỗi tin nhắn mang một số phiên bản. Replica bỏ qua phiên bản mà nó không biết. | Test có sẵn |
| Release flag | Replica bỏ qua flag mà nó không biết. | Test có sẵn |
| Job trong queue | Job không mang phiên bản. Replica Docker của bản cũ **bỏ** job có tên mà nó không biết và tính là đã xong. Trên Cloudflare, tin nhắn được thử lại rồi vào dead-letter queue, còn trường lạ thì bị loại bỏ. | **Không** |
| Cache | Replica tin giá trị trong cache, bất kể phiên bản nào đã ghi. Giá trị sai hình dạng tồn tại tới khi hết hạn. | **Không** |
| Settings | Một số chỗ đọc settings từ chối giá trị có trường lạ và dùng mặc định. | **Không** |
| Tác vụ định kỳ | Replica nào cũng có thể chạy một tác vụ định kỳ. Trong lúc rollout, đó có thể là replica cũ. | **Không** |

Với các dòng ghi **Không**, tính tương thích dựa vào quy tắc mà người viết code tuân theo, không dựa vào một cổng kiểm. Hai việc giúp giảm rủi ro: chưa bật tính năng mới khi chưa phải mọi replica đều chạy phiên bản mới, và giữ rollout ngắn.

`pnpm db:compat` phủ setup, đăng nhập, tạo collection, ghi, publish và đọc item, và cô lập giữa hai site. Nó không phủ flows, agent run, forms, worker, Studio, container image hay Cloudflare Workers. Trong phép kiểm đó hai phiên bản chạy lần lượt, không chạy cùng lúc.

`packages/database/migrations/rls-policies.sql` được áp bằng tay và không phải là migration. Không phép kiểm nào ở đây phủ file đó. Trước khi áp lại nó trong lúc phiên bản cũ còn phục vụ traffic, hãy đọc các thay đổi của file.

### Runbook cho agent

| Việc | Cách làm |
|---|---|
| Khám phá | Trong repo, `pnpm db:check --json` in ra việc nâng cấp từ bản phát hành gần nhất làm gì với schema. |
| Preflight | Dùng skill `preflightUpgrade`, hoặc `GET /api/v1/system/upgrade/preflight`. Đọc `migrationWarning`, `schema`, `migrations.pending` và `migrations.databaseAhead`. |
| Bật hoặc tắt | Không có công tắc. Cách duy nhất để đi qua lint là một Exception trong `packages/database/migration-policy.json`, do người review và merge. |
| Sửa | Chạy `pnpm db:snapshot` sau khi đổi schema. Agent có thể đề xuất một Exception trong pull request. |
| Nâng cấp | Theo luồng nâng cấp ở trên cho kiểu deployment của bạn. |
| Xác minh | Đọc lại `/api/v1/system/version` và preflight. Trong repo, chạy `pnpm db:check`, và `pnpm db:compat` khi có Postgres và Redis. |
| Rollback | Xem [Rollback app](#rollback-app). `schema.rollbackTo` nêu bản phát hành mà app có thể quay về. |

- `schema.rollingSafe: false` nghĩa là một migration của bản đích làm hỏng bản trước. Hãy dừng phiên bản cũ trước khi nâng cấp, và chuẩn bị restore database thay cho rollback app. `schema.exceptions` nêu lý do.
- Preflight chạy trên phiên bản **đang** được nâng cấp, và `schema` chỉ có từ 2.8.0. Khi nâng cấp từ 2.7.x, hãy đọc `migrationWarning` và release notes.
- `migrations.databaseAhead: true` nghĩa là một bản mới hơn đã migrate database này, ví dụ sau khi rollback app. Nút Upgrade trong ứng dụng không dùng được ở trạng thái đó. Hãy nâng cấp bằng tay.

## Rollback app

Rollback app nghĩa là route traffic về deployment app trước đó trong khi database giữ nguyên trạng thái sau nâng cấp, trừ khi có phê duyệt restore database riêng.

- Cloudflare-hosted: rollback về Worker deployment trước đó hoặc redeploy fixed version trước đó.
- Docker self-host: khởi động lại fixed image tag hoặc digest trước đó.
- Sau rollback, kiểm tra `/api/v1/system/version` và chạy smoke test.
- Xác nhận phiên bản app trước đó tương thích với database schema hiện tại trước khi giữ nó phục vụ traffic.

### Migration runner của phiên bản cũ

Phiên bản cũ tự chạy bước migration của nó khi khởi động, trên một database có những migration mới hơn những gì nó biết.

- **Rollback về 2.7.0 trở lên:** không cần đặt gì. Runner thấy toàn bộ lịch sử của nó đã được áp dụng và theo sau chỉ là migration mới hơn, in `Database is ahead of this build by N migration(s)`, không áp dụng gì và thoát với mã 0. Lịch sử khác đi theo bất kỳ cách nào khác vẫn bị từ chối.
- **Rollback về 2.6.x trở về trước:** tắt bước migration trước. Runner của các bản đó từ chối mọi migration mà nó không biết, nên container dừng sau năm lần thử với `this database carries a migration history that is not in the local journal`. Thông báo đó còn bảo bạn xoá và tạo lại database. **Đừng làm vậy khi rollback: database vẫn khoẻ.** Cũng đừng dùng `FORCE_MIGRATE=true`; nó tắt luôn phép kiểm lịch sử thật sự xa lạ.

| Kiểu deployment | Rollback về 2.6.x trở về trước |
|---|---|
| Docker, Compose | Đặt `SKIP_MIGRATIONS=true` trong môi trường của container `cms` (và của container worker riêng, nếu có) cùng lúc với tag image cũ. Với Compose, đặt nó dưới `environment:` của service; chỉ thêm một dòng vào `.env` thì biến không tới được container. |
| Helm | Đừng dùng `helm rollback`: lệnh đó khôi phục values cũ, và bước migration của chúng sẽ lỗi. Chạy `helm upgrade` với phiên bản chart cũ và `--set migrations.mode=none`. Xem [Kubernetes (Helm chart)](../deployment/kubernetes-helm.md#rollback). |
| Cloudflare Workers | Chỉ rollback Worker. Worker không chạy migration khi khởi động; đừng chạy `pnpm db:migrate` từ checkout cũ. |

Bỏ thiết lập này khi nâng cấp lại, nếu không phiên bản mới sẽ khởi động mà không chạy migration của nó.

## Rollback Docker image

Nên dùng tag hoặc digest bất biến khi có thể:

```bash
# Ví dụ: pin compose file hoặc override về image trước đó trước, rồi restart cms.
docker compose up -d cms
curl -fsS http://localhost:1989/api/v1/system/version
```

Nếu image trước đó chưa có ở local, pull đúng tag hoặc digest trước đó trước khi restart:

```bash
docker compose pull cms
docker compose up -d cms
```

Quay về 2.6.x trở về trước cần `SKIP_MIGRATIONS=true` trên container, xem [Migration runner của phiên bản cũ](#migration-runner-của-phiên-bản-cũ).

Không rollback mù về `latest`; hãy cập nhật image reference trong compose về đúng tag `X.Y.Z` hoặc digest mong muốn trước.

## Giới hạn rollback database

Rollback database có giới hạn và rủi ro cao hơn rollback app.

- LumiBase không giả định mọi migration đều có thể đảo ngược.
- Downgrade migration có thể không tồn tại cho thay đổi schema phá huỷ, data rewrite, backfill hoặc thay đổi permission model.
- Restore database backup có thể làm mất các write phát sinh sau thời điểm backup.
- Chỉ restore database mà không khớp object storage và configuration exports có thể tạo trạng thái không nhất quán.
- Restore database phải được xem là hành động disaster recovery với phê duyệt rõ ràng, write freeze và kiểm tra nhất quán sau restore.
- Ưu tiên forward fix khi database sau nâng cấp vẫn khoẻ và chỉ hành vi ứng dụng cần sửa.
