---
title: Git Integration (GitHub / GitLab)
version: 8
lastUpdated: 2026-12-19T02:57:21.021Z
sourceLang: en
translatedFrom: en
sourceHash: 5a49287ccc647a5b
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-19T02:57:21.021Z
codeVerifiedHash: 5a49287ccc647a5b
codeVerifiedClaims: 10
---

# Git Integration (GitHub / GitLab)

Nối repository GitHub hoặc GitLab vào một site LumiBase để theo dõi pull request
và CI, xem/lưu CI log, đăng ngược lại một status kiểm tra nội dung, reconcile các
content intent khai báo (GitOps), và chạy các môi trường preview tạm thời theo
từng PR (opt-in). Spec: `.kiro/specs/git-integration/`.

## 1. Mục tiêu & mô hình

- **Theo tenant:** một site nối một hoặc nhiều repo; mọi row đều có `site_id`.
- **Không phụ thuộc provider:** business logic phụ thuộc vào interface
  `GitProvider`; các adapter `GitHubProvider` / `GitLabProvider` chỉ dùng `fetch`
  (REST), nên chúng chạy được trên cả Cloudflare Workers và Docker qua runtime
  chung.
- **Earned autonomy:** một agent role `git-sync` được seed ở mức thận trọng L1
  (PROPOSE) khi kết nối lần đầu; việc tạo goal vẫn chỉ dành cho planner.

## 2. Auth

- **App install** (`authMethod: 'app'`) — GitHub App / GitLab App; installation
  token được mint theo yêu cầu (GitHub App JWT là RS256 trên một key PKCS#8).
- **OAuth / PAT** (`authMethod: 'pat'`) — người dùng dán một token, hoặc cấp phép
  qua luồng OAuth (`GET /:id/oauth/authorize` trả về một URL; callback công khai
  được ràng vào một `state` trong cache dùng một lần).

## 3. Bảo mật token

- Access token và webhook secret được mã hoá at rest qua `CryptoService`
  (AES-GCM), với AAD ràng vào `{ siteId, integrationId, field }` — một ciphertext
  không thể replay sang site khác hay field khác. Cần có `ENCRYPTION_KEY`.
- Token không bao giờ được API trả về (chỉ có boolean `hasToken`) và không bao giờ
  bị log (dùng fingerprint `maskToken`).

## 4. Webhook & CI

- Receiver công khai `POST /api/v1/integrations/git/webhook/:provider/:siteId/:integrationId`.
  GitHub được verify bằng HMAC-SHA256 (`X-Hub-Signature-256`), GitLab bằng shared
  token (`X-Gitlab-Token`), so sánh theo constant time. Request chưa verify nhận
  `401 INVALID_SIGNATURE` trước khi có bất kỳ state nào bị chạm tới. Event được
  log idempotent theo `(provider, delivery_id)` và xử lý async vào cache PR/CI.
  Một CI run thất bại sẽ ghi một `agent_incident` + audit `git_ci_failed`.
- CI log được lấy qua provider và cache trong blob storage của runtime, nên vẫn
  xem được sau khi provider đã hết hạn bản gốc.

## 5. GitOps

`POST /:id/gitops/sync` đọc `lumibase/intents.json` từ repo, upsert từng định
nghĩa vào `content_intents` (qua `IntentService`), rồi chạy một lượt quét drift +
reconcile để các item ngoài policy trở thành agent goal; provenance được ghi theo
từng intent.

**JSON hoặc YAML.** Mỗi file cấu hình mà sync đọc có thể viết dưới dạng `.json`,
`.yaml` hoặc `.yml` (`lumibase/intents.yaml`, `lumibase/schema.yml`, …); cả hai
đều parse ra cùng một định nghĩa. YAML chỉ được đọc theo JSON schema: không anchor
hay alias, không tag tuỳ biến, và `yes`/`no` vẫn là chuỗi. File lớn hơn 1 MiB bị
từ chối. Mỗi file chỉ giữ đúng một biến thể — repo có cả `intents.json` lẫn
`intents.yaml` bị báo lỗi thay vì âm thầm chọn một.

### 5a. Schema từ repo (qua cổng HITL)

Cùng lượt sync đó còn đọc `lumibase/schema.json` — định dạng config manifest
(`version`, `collections`, `fields`, `relations`, tùy chọn `managedScopes`). File
này **không bao giờ được apply trực tiếp**:

1. File được dry-run với site trong phạm vi schema (chỉ collection, field và
   relation). `webhooks` và `settings` trong file bị bỏ qua và liệt kê ở
   `ignored`, nên cổng schema không thể đổi URL webhook hay một setting.
2. Diff khác rỗng trở thành một row pending trong bảng approval của site
   (`lumibase_ai_approvals`, `agentName = lumibase-gitops`,
   `skillName = gitops:schema-apply`), lưu manifest, diff và hash của diff. Diff
   sạch là no-op; sync lại cùng nội dung khi approval còn pending sẽ trả về chính
   approval đó; trạng thái repo mới hơn sẽ thay thế nó.
3. Một người đã đăng nhập quyết định trong Studio (Settings → Git repositories →
   GitOps sync) hoặc qua `POST /:id/gitops/approvals/:approvalId/decide`. API key
   và agent không được quyết định. Khi approve, hệ thống chạy lại dry run và từ
   chối với `PLAN_STALE` nếu diff không giống hệt diff đã hiển thị, kiểm tra lại
   người yêu cầu còn quyền ghi schema, apply trong một transaction, và ghi một
   row provenance `schema` cho mỗi collection bị chạm tới theo commit.

Manifest không có `managedScopes` chỉ có thể thêm và sửa (`merge`). Có
`managedScopes` thì các collection và field trong các scope đó mà file không còn
sẽ được đề xuất xóa (`replace-managed`). Các mục phá hủy — xóa collection hoặc
field, đổi kiểu field, nới relation thành `cascade` — được liệt kê ở
`destructive` và cần `confirmDestructive: true` khi quyết định. Không mức
autonomy nào tự apply thay đổi schema từ Git.

`POST /:id/gitops/schema/plan?ref=` trả về cùng diff và đánh giá đó mà không ghi
gì.

### 5b. Ghi ngược về repo dưới dạng pull request

`POST /:id/gitops/export` (Studio: GitOps sync → **Export to repository**)
serialize site thành chính các file mà lượt sync đọc lại, rồi đề xuất chúng
bằng một pull request:

| File | Nội dung |
|------|---------|
| `lumibase/schema.json` | config manifest, phạm vi schema (collection, field, relation) |
| `lumibase/intents.json` | content intent, sắp theo tên |
| `lumibase/access.json` | role, policy và liên kết role→policy (chỉ export; sync không đọc file này) |

- **Tất định:** key và mảng được sắp xếp, JSON thụt hai dấu cách, có dòng mới
  cuối file, không có timestamp. Site không đổi sẽ export ra file giống hệt từng
  byte, nên lần export không có thay đổi trả `no_changes` và không mở gì.
- **Không có secret:** không webhook hay setting, không API key, không liên kết
  user hay API key.
- **Không bao giờ ghi nhánh mặc định:** thay đổi được commit lên nhánh
  `lumibase/sync-<timestamp>` (thêm hậu tố số khi tên đã tồn tại) và PR nhắm vào
  nhánh mặc định, hoặc `base` trong body. Khi PR của lần export trước còn mở, lần
  export sau commit lên nhánh đó thay vì mở PR mới (`sync_config.lastExport`).
- **Credential:** token đã lưu của integration, do provider factory resolve. Lỗi
  từ provider chỉ nêu đường dẫn API và status, không bao giờ nêu token; metadata
  audit chỉ chứa đường dẫn file, nhánh và số PR.
- **Khứ hồi:** merge PR rồi chạy `gitops/sync` không thay đổi gì — diff schema
  sạch và các intent không đổi báo `unchanged`.

**Auto-export (opt-in).** Khi integration đang kết nối có
`sync_config.autoExport: true`, mỗi lần ghi schema thành công dưới `/collections`
hoặc `/relations` sẽ lên lịch một lượt export chạy nền dưới dạng PR **draft**,
với điều kiện grant autonomy của role `git-sync` cho `git:pr` tối thiểu là L1
(PROPOSE). Grant được seed ở L1 khi kết nối; đặt về L0 để dừng PR tự động. Mỗi
lượt chạy được audit với actor `system`.

### 5c. Tự động reconcile khi merge

Một lần merge vào branch được theo dõi sẽ chạy sync mà không ai phải bấm nút.
Webhook xác minh chữ ký và repository **trước khi** đọc payload; sau đó một
`push` của GitHub vào `refs/heads/<branch>` hoặc một pull request đã merge vào đó
(GitLab: Push Hook, Merge Request Hook đã merge) cho ra commit đầu, và chạy nền:

- **Intent** được upsert và reconcile y như trong `gitops/sync`; reconciler vẫn
  tôn trọng maintenance window của từng intent.
- **Schema** thay đổi trở thành một approval đang chờ, do agent role `git-sync`
  yêu cầu (§5a) — trigger không bao giờ tự áp dụng.
- **Commit status** `lumibase/gitops-reconcile` được gắn vào commit: `success`
  (kèm tóm tắt ngắn như "1 intent(s) changed; schema change awaiting approval"),
  `failure` khi một file không hợp lệ, hoặc `pending` khi bị bỏ qua.
- **Audit** `git_gitops_auto_synced` (hoặc `git_gitops_auto_sync_skipped`) với
  actor `system` và sha của commit.

Trigger được gộp theo từng integration: mỗi commit chỉ được reconcile một lần
(push và sự kiện PR-merged của cùng một commit chỉ kích hoạt một lượt), và các
lần merge đến trong lúc một lượt đang chạy được gộp thành đúng một lượt nữa cho
commit mới nhất. Site có agent đang bị đóng băng (kill switch: scope site hoặc
role `git-sync`) không được reconcile; commit nhận status `pending` nêu rõ lý do.

Bật mặc định cho mọi integration đang kết nối. Tắt bằng
`sync_config.autoSync: false`; đặt `sync_config.branch` để theo dõi một branch
khác branch mặc định của repository.

### 5d. Agent git-sync: đề xuất sửa khi CI lỗi (opt-in)

Khi có `sync_config.ciFix: true`, một CI run lỗi đã được xác minh (GitHub
`workflow_run` completed với `failure`; GitLab Pipeline Hook `failed`) sẽ khởi
động agent `git-sync` chạy nền:

1. **Cổng kiểm tra.** Bỏ qua khi branch lỗi là một trong các branch
   `lumibase/fix-ci-*` của chính nó, khi run đã được xử lý, khi agent bị đóng
   băng (kill switch), khi grant của `git-sync` cho `git:pr` dưới L1, khi ngân
   sách ghi theo site (2 PR sửa mỗi phút) đã hết, hoặc khi site chưa cấu hình
   model generation.
2. **Ngữ cảnh.** CI log đã lưu (log store lấy về và giữ lại, §4) được che —
   token của provider, khoá cloud, JWT, header `Bearer`, thông tin đăng nhập
   trong URL, private key và các biến dạng `*_TOKEN`/`*_SECRET`/`*_PASSWORD` —
   rồi cắt lấy phần cuối trước khi đưa vào prompt.
3. **Vòng lặp.** Model có thể xin đọc tối đa 4 file mỗi lượt (tổng cộng 8, tại
   commit lỗi, che theo cùng cách), sau đó đề xuất nội dung mới đầy đủ của file
   hoặc bỏ cuộc. Một lượt chạy dừng sau 4 lượt model hoặc $0.50 chi phí model;
   quota generation của site áp dụng thêm.
4. **Đề xuất.** Tối đa 5 file thay đổi, commit lên một branch mới
   `lumibase/fix-ci-<run id>` tách từ commit lỗi, kèm một PR **draft** vào
   branch lỗi. Agent không bao giờ push lên một branch đã có.

**Đầu vào không tin cậy.** Log và các file là dữ liệu: chúng được gửi như một
lượt user có phân tách rõ, chỉ dẫn nằm ở slot system của provider, và không gì
model trả về được thực thi. File CI và tự động hoá repository (`.github/`,
`.gitlab-ci.yml`, `.gitlab/`, `.circleci/`, `.buildkite/`, `.husky/`,
`CODEOWNERS`, `.git*`) cùng cấu hình LumiBase (`lumibase/`) không thể đọc hay
sửa — branch PR trong cùng repository chạy workflow của chính nó với secret của
repository, nên một chỉnh sửa bị prompt injection ở đó sẽ làm lộ chúng.

**Lỗi lặp lại.** Sau 3 lần thử trên cùng một job (tên workflow + branch) mà
không có lần chạy xanh nào xen giữa, agent ghi một `agent_incident` (không gắn
capability, nên grant không bị hạ) và ngừng thử lại job đó cho đến khi nó pass.

**Autonomy.** Mọi mức từ L1 trở lên hành xử như nhau — một PR draft để người
review. Việc nâng mức đi qua trust ledger thông thường; ở đây không gì nâng
grant. Mỗi lượt chạy được audit với actor `system`: `git_sync_fix_proposed`,
`git_sync_fix_not_proposed`, `git_sync_fix_skipped`, `git_sync_fix_incident`,
`git_sync_fix_failed`.

## 6. Môi trường preview (opt-in)

Khi `sync_config.preview = true`, một PR được mở sẽ provision một site tạm thời
dẫn xuất (`${siteId}__pr-${number}`), được seed từ site gốc (xem *Seed*), phục vụ
tại `/api/v1/deliver/page/${ephemeralSiteId}/…`. Nó refresh khi có push và được
dọn sạch (cascade-delete) khi close/merge.

- **Status.** Kết quả được gắn lên commit đầu của PR dưới dạng commit status
  `lumibase/preview`: `success` kèm URL preview, hoặc `failure` khi chạm quota
  hay provision lỗi.
- **Quota.** Tối đa `sync_config.previewMaxConcurrent` preview đang chạy cho mỗi
  site (mặc định 5, tối đa 50). PR vượt giới hạn không được tạo site; cập nhật
  một preview đã có không bao giờ bị chặn, và đóng một PR sẽ giải phóng chỗ.
- **Hạn cứng.** `expiresAt` được đặt 7 ngày lúc tạo preview và không được kéo
  dài bởi các lần push sau.
- **Sweep.** Một job chạy mỗi giờ (cả hai runtime) huỷ các preview đã quá
  `expiresAt`, các preview có PR đã đóng hoặc merge (webhook bị lỡ), và các site
  tạm có lifecycle row không còn hoạt động (một lượt teardown hỏng giữa chừng).
  Một site chỉ bị xoá khi có lifecycle row của preview nêu tên nó.
- **Khi lỗi.** Lỗi provision sẽ xoá site dựng dở và đánh dấu lifecycle row là
  `error`; push lại để thử lại.
- **Seed.** `sync_config.previewSeed`: `snapshot` (mặc định — collection, field,
  mọi item chưa xoá và page), `subset` (như trên nhưng chỉ lấy
  `previewSeedLimit` item mới nhất mỗi collection, mặc định 50) hoặc `schema`
  (collection và field, không có nội dung). Item trong preview có id mới, nên dữ
  liệu item lưu id của item khác vẫn trỏ về id ở site gốc.
- **Cách ly.** Mọi row được copy nhận id mới và `site_id` của preview; ghi vào
  preview không bao giờ chạm tới site gốc.

Preview vẫn **opt-in** cho đến khi toàn bộ vòng đời được verify trên staging
(một bước của owner, theo dõi ở #352); sau đó mặc định sẽ bật cho các kết nối
mới, với `sync_config.preview: false` để tắt.

## 7. Multi-tenancy

**Dùng chung cho cả deployment** (định danh/cấu hình của server, không phải dữ
liệu tenant):

- `ENCRYPTION_KEY` (KEK để mã hoá token), credential OAuth & App `GITHUB_*` /
  `GITLAB_*`, `LUMIBASE_PUBLIC_URL`. Chúng định danh *server/app*, không phải một
  tenant, và không bao giờ mang dữ liệu tenant.

**Cách ly theo tenant (`site_id`):**

- Cả sáu bảng (`lumibase_git_integrations`, `_git_pull_requests`, `_git_ci_runs`,
  `_git_webhook_events`, `_git_preview_envs`, `_git_provenance`) đều có `site_id`;
  mọi `GitIntegrationService` / query đều scope `where(eq(table.siteId, siteId))`;
  cả sáu đều được đăng ký cho RLS `site_isolation` trong
  `packages/database/migrations/rls-policies.sql`.
- **Định tuyến webhook:** receiver công khai nhúng `siteId` + `integrationId` vào
  URL và scope các lệnh đọc theo `siteId` đó — nó chỉ có thể chạm tới row của
  đúng một site, và chữ ký bằng secret riêng theo từng integration là cửa xác
  thực. Các truy vấn của nó chạy trên `scopedDbFor(c, siteId)`, nên với
  `LUMIBASE_DB_RLS=enforce` database cũng scope chúng theo site đó (B130).
  Việc dựng preview scope mỗi truy vấn theo đúng site nó tác động (site gốc
  hoặc site tạm thời).
- **Preview:** id của site tạm thời được dẫn xuất từ `siteId` gốc
  (`${siteId}__pr-${n}`); nội dung preview nằm ở row `sites` riêng của nó, cách ly
  khỏi nội dung production của site gốc. Việc provision là một lần ghi *system*
  xuyên site có chủ đích (đọc site gốc dưới context RLS của site gốc, ghi site tạm
  thời dưới context của site tạm thời).
- **Crypto token:** AAD ràng ciphertext vào `{ siteId, integrationId }`, nên một
  row token được copy sang site khác sẽ không giải mã được.

**Cách verify cách ly giữa hai site** (staging, với Postgres):

1. Nối repo R vào site **A** và (riêng biệt) vào site **B**.
2. `GET /api/v1/integrations/git` với `X-Lumi-Site: A` chỉ trả về integration của
   A; không bao giờ của B. Tương tự với `/pull-requests`, `/ci`, `/provenance`.
3. `webhookUrl` của từng integration nhúng `siteId` riêng của nó; hãy gửi một
   webhook đã ký tới URL của A và xác nhận chỉ cache PR/CI của A đổi.
4. Với `sync_config.preview`, mở một PR trên A → site preview `A__pr-N` được tạo;
   xác nhận nó không nhìn thấy được dưới `X-Lumi-Site: B` và nội dung của nó không
   chạm tới item production của A.

Độ phủ tự động: `crypto.test.ts` chứng minh cách ly AAD xuyên site;
`git-service-tenant.test.ts` chứng minh việc map webhook URL / resource theo
site. Phần cách ly list/query giữa hai site có DB thật được verify trên staging
theo các bước ở trên (môi trường CI không có Postgres).

## 8. Ghi chú thiết lập

- **Không có bước setup-wizard / seed / capability flag.** Integration được tạo
  sau khi setup, tại **Studio → Settings → Integrations → Git repositories**.
- **Migration** `0009_git_integration` là additive (`CREATE TABLE IF NOT EXISTS`,
  tiền tố `lumibase_git_*` theo ADR-010) — không backfill. Xem row git-integration
  trong Setup Impact Registry.
- Role `git-sync` được seed lười; grant autonomy L1 của nó được seed ở lần kết nối
  repo đầu tiên (idempotent, không bao giờ ghi đè mức do operator đặt).
