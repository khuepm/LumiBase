# Review log — Forms landing (E07, epic #870)

Tham chiếu `file:line` là trên cây sau merge của nhánh `claude/v270-forms-landing`. `forms/` =
`apps/cms/src/modules/forms/`. Trạng thái do phiên research điền: `accepted` / `rejected`.

## S1 — ghi nhận khi merge

- Tôi merge `origin/epic/870-forms` vào nhánh spec (cùng cây với thứ tự trong spec). Đúng 23 file
  conflict như `design.md` §2.1, không có file ngoài bảng.
- `pnpm db:migrate`: 95 migration trên database sạch; database dừng ở `0093` nhận đúng 1 migration
  và có đủ ba bảng.

## Vòng 1 — phản biện của implementer

Mức: **A** = làm theo spec thì sai hoặc mở lỗ mới · **B** = đơn giản hơn hoặc thiếu ca · **C** = câu chữ.

### P1 (A) — §2.2 #1: đặt `forms` bắt buộc không sửa được lỗi typecheck

`gitops-schema.test.ts:28` dựng một `ConfigDiff` **không có** `forms`, nên chính việc bắt buộc gây
`TS2322` (đã chạy: `pnpm typecheck` báo đúng lỗi đó khi `ConfigDiff.forms` bắt buộc). Cách duy nhất
không sửa test của `main`: `forms?: ResourceDiff` trong `ConfigDiff`; `buildConfigDiff` vẫn luôn trả
nó. **Đã làm vậy trong S1.**

### P2 (A) — conflict #6 thiếu một nửa: `restrictToScope` vẫn giữ `forms`

Chặn `applyForms` bằng `scope === 'all'` là chưa đủ. `restrictToScope`
(`services/config-import-service.ts`) chỉ bỏ `webhooks` và `settings`, nên dry-run `scope: 'schema'`
của một manifest có `forms` vẫn báo "tạo form", vẫn chạy `unpublishableForms` (một form lỗi trong
repo chặn cả lần áp schema), và người duyệt GitOps thấy thay đổi sẽ không bao giờ xảy ra.
**Đã sửa trong S1**; test `forms-merge.db.integration.test.ts` (diff rỗng, không tạo, không xoá).

### P3 (A) — R5.1 / §5: trần theo ngày đặt trước challenge là một công tắc tắt form của người khác

Thứ tự trong §5 trừ trần `site-day` **trước** challenge và trước validate. Hệ quả:

- Request không có token challenge, hoặc có câu trả lời sai, vẫn ăn trần ngày dù không lưu gì.
- Trần IP mặc định 20/phút: **một** IP chạm 5 000 sau 250 phút, rồi mọi form của site trả `429` cho
  tới hết cửa sổ 24 giờ. Bật challenge không cứu được, vì trần bị trừ trước nó.

Trần này sinh ra để chặn dung lượng lưu, nên chỉ nên đếm thứ sắp được lưu. Đề xuất:

1. Trừ trần ngày ngay trước khi mã hoá và `INSERT`: sau challenge, sau validate, sau nhánh spam
   `drop`. Vẫn thoả câu "trước khi mã hoá" của R5.1.
2. Thêm phần chia theo IP trong cùng ngày: một IP bucket dùng tối đa 1/10 trần site
   (`rl:forms:site-day-ip:<siteId>:<ipBucket>`, suy từ cùng biến môi trường, không thêm biến), trừ
   trước trần site. Một IP không còn khoá được site; cần ít nhất mười.
3. Docs nói rõ phần còn lại: kẻ tấn công phân tán vẫn dùng hết được trần của một form không có challenge.

### P4 (A) — R5.3 / R6.5: trên Workers, limiter không bao giờ "không khả dụng"

`CacheBackedRateLimiter.consume` (`packages/runtime/src/adapters/cache-rate-limiter.ts`) bắt mọi lỗi
và chuyển sang bộ đếm trong bộ nhớ của từng isolate; đó là limiter của adapter Cloudflare
(`adapters/cloudflare/index.ts:130`). Vậy fail closed (SEC-02) chỉ có tác dụng trên Docker, và
Status_Check sẽ báo `rate_limiter: ok` đúng lúc mọi trần chỉ là "gần như không có trần" (chữ trong
chú thích của file đó). Đề xuất: sau lần `consume` thử, so `rateLimiterFallbackStatus()` trước và
sau; tăng thì `fail`, code `RATE_LIMIT_NOT_SHARED`. Docs nêu yêu cầu counter dùng chung. Không đổi
limiter (dùng chung toàn CMS, ngoài phạm vi). Đường ghi giữ nguyên R5.3.

### P5 (B) — §4.3: tạm dừng routing không cần ghi `route_after`

Cách của spec chạy một `UPDATE` trên **mọi** row đến hạn của site bị tắt, mỗi 15 phút, mãi mãi: site
có 100 000 row tồn thì ghi 100 000 row mỗi lần. Đề xuất: đầu tick, `SELECT DISTINCT site_id` của các
row đến hạn (index một phần `form_submissions_route_idx`), hỏi cờ cho từng site, rồi thêm các site
tắt vào `notInArray` sẵn có của truy vấn batch. Không ghi gì, không chiếm batch, và bật lại thì
routing trong một phút (thoả R4.3). Tôi đã xét bọc `batchForOpenSites` bằng một gate thứ hai: không
đủ, vì nó chỉ đọc 4 vòng (`platform/tenant-state.ts:302`), bốn site tắt có từ 100 row là site khác đói.
Đột biến (b) đổi thành "bỏ danh sách loại trừ → test batch của B đỏ".

### P6 (B) — thiếu một đường lộ: đổi phân loại field không che submission cũ

`maskAnswers` chỉ che các field ghi trong `sensitive_fields` **lúc lưu** (`forms/crypto.ts`). Docs của
spec khuyên phân loại ô văn bản tự do là `pii`; admin làm theo sau khi đã có submission thì các row
cũ vẫn hiện rõ trong inbox, export không `reveal`, email và `listFormSubmissions`. Đề xuất: khi đọc,
che hợp của `row.sensitiveFields` và các field nhạy cảm của định nghĩa hiện tại, ở inbox, routing và
skill. `reveal` vẫn mở được cả hai. Không mã hoá hồi tố (docs nói rõ). Test 🔒 trong S6.

### P7 (B) — SEC-04: ba ca của câu trả lời provider

- `action` rỗng (`""`) là widget không đặt action: coi như không có, nếu không thì mọi tích hợp
  Turnstile tự viết bị từ chối.
- `allowedOrigins` không rỗng mà provider **không** trả `hostname`: từ chối (R5.5 chưa nói). Cùng
  quy tắc với `packages/runtime/src/adapters/captcha/turnstile.ts:121`.
- So `hostname` không kèm cổng, chữ thường: `new URL(origin).hostname`, không phải `.host`.

### P8 (B) — R5.4: lần thử lại không được trừ trần

`notify()` chạy lại tới 5 lần cho một submission. Nếu mỗi lần đều trừ thì mail server chập chờn ăn hết
trần của form và một email thật chuyển thành `suppressed` vĩnh viễn. Đề xuất: chỉ trừ khi
`notify_attempts = 0`.

### P9 (B) — R7.6: harness không có "bản tóm tắt approval"

`parkForApproval` lưu `arguments` nguyên văn và `context` do agent viết; không có chỗ cho skill sinh
tóm tắt, và file đó thuộc E02. Người duyệt đã thấy đủ `status` và `settings.notifyEmails` trong
`arguments`. Cái họ **không** thấy là form đang ở trạng thái nào, và trạng thái đó có thể đổi giữa
lúc park và lúc duyệt. Đề xuất: `updateForm` bắt buộc `expectedUpdatedAt` (giá trị `listForms` trả
về); lệch lúc thực thi thì `FORM_CHANGED`, không ghi gì. Cùng mẫu với `draftRevision` và plan binding
của backend templates. R7.6 đọc lại thành: tham số là toàn bộ thay đổi, không khoá nào bị bỏ khỏi
approval. Kiểm phải nằm trong transaction của `FormService.update`, sau khoá row.

### P10 (B) — §7.1: tên field nằm ngoài khối, và nội dung ra khỏi hệ thống

- Quy tắc 2 nói tên field nằm trong khối, nhưng ví dụ để `sensitiveFields` và `truncatedFields` ở
  ngoài. Tên bị giới hạn `^[a-z][a-z0-9_]{0,62}$` nên không chở được chỉ thị: giữ ví dụ, sửa quy tắc.
- Câu trả lời không phân loại được gửi tới nhà cung cấp model của site. Đây là một bên nhận mới của
  dữ liệu khách; R9.3 và `docs/*/compliance/data-map.md` phải nói.

### P11 (B) — R6: hai ca làm status báo sai

- Site tắt: row đến hạn nằm yên là chủ ý, nên check `routing` phải là `ok` khi `enabled = false`,
  nếu không preflight luôn cảnh báo `FORMS_ROUTING_BACKLOG`.
- Thiếu bảng: `counts` và các check đọc bảng sẽ ném lỗi `500` trước khi trả `FORMS_MIGRATION_MISSING`.
  Khi `migration` là `fail`: bỏ các check đó và `counts = null`.

### P12 (C) — câu chữ

- R5.6 "trước khi chạm database" không đạt được theo nghĩa đen: `withTenantExists`, tenant state và
  phép kiểm cờ đều đọc trước handler. Đề xuất: "trước khi đọc bảng `lumibase_form_*` và cache công khai".
- SEC-01 được **giảm**, không đóng: 5 000 × 64 KiB ≈ 312 MiB một site một ngày. Docs ghi con số này
  để operator tự chọn trần.
- §9: `release.flags` của site được chép khi fork môi trường (`services/environments/fork.ts:319-322`),
  nên tắt cờ ở site gốc không tắt ở môi trường đã fork. Định nghĩa form không được chép. Chỉ cần một dòng docs.

### Tôi đã thử và không phản đối

SSE không lọc không phát `form:*` (test đi qua store thật); map ngôn ngữ bị từ chối cho `string` và
`text`; O1–O5 giữ nguyên theo quyết định điều phối.

## Bổ sung sau khi làm S2

### P13 (C) — cú pháp của `LUMIBASE_RELEASE_FLAGS`

Spec §8.2 và portfolio viết `LUMIBASE_RELEASE_FLAGS=forms`. `parseReleaseFlagOverrides`
(`modules/release-flags/resolver.ts`) bỏ qua mục không có `=`: phải là `forms=on`. Docs của tôi dùng `forms=on`.

### P14 (B) — chỗ đặt cờ, và R2.4

- `platform-seams.wiring.test.ts` ghim nguyên văn hai dòng mount công khai. Để không sửa test đó, cờ
  nằm trong chính hai handler được export (`released(...)`, dùng `requireReleaseFlag('forms')`), tức
  vẫn sau `withPublicTenantState` và trước cache. Lợi thêm: không thể mount handler mà quên cờ.
- R2.4 (purge khi tắt): không có hook, và không cần. Cờ được kiểm trước khi đọc cache của origin nên
  bản cache đó không bao giờ được phục vụ khi tắt. Bản ở CDN phía trước hoặc trình duyệt sống tối đa
  300 giây; purge theo tag của ta không chạm tới. Docs ghi giới hạn này.
- `organization-defaults.db.integration.test.ts` liệt kê mọi cờ organization đặt mặc định được, nên
  tôi thêm `forms` vào danh sách và đổi số đếm 2 → 3. Đây là test có sẵn duy nhất phải sửa ở S2.

### Lỗi có sẵn trên nhánh epic, đã sửa

`route_after` lấy mặc định từ đồng hồ database (micro giây) còn lần claim ngay sau đó so với
`new Date()` của tiến trình (mili giây). Submission lưu và claim trong cùng mili giây, hoặc khi đồng hồ
database chạy trước, thì không được routing ngay mà chờ lượt quét mỗi phút. `acceptSubmission` nay tự
đặt `route_after`. Đây cũng là nguyên nhân test "routes from the request itself" lúc xanh lúc đỏ.

| Đột biến S2 | Kết quả |
|---|---|
| bỏ cờ ở `getPublicForm` | đỏ (5) |
| bỏ cờ ở `postSubmission` | đỏ (2) |
| bỏ `formsRouter.use` | đỏ (3) |

## Bổ sung sau khi làm S3

- **Gửi lại cùng `idempotencyKey`** (không có trong spec): design đặt trần ngày ngay trước mã hoá, nhưng
  một lần gửi lại không lưu gì, trái câu "request không dẫn tới lưu SHALL không trừ" của R5.1. Nay tìm
  row đã lưu trước khi trừ trần. Hai request trùng khoá chạy **đồng thời** vẫn có thể trừ hai lần.
- `verifyChallenge` nhận `allowedOrigins` ở tham số thứ tư thay vì object như design §5: test có sẵn gọi
  `fetchImpl` ở vị trí thứ ba, và tôi không muốn sửa test đó.
- `RoutingDeps.rateLimiter` là tuỳ chọn. Test "is wired on both runtimes" khẳng định cả ba nơi gọi truyền nó.
- **Khẳng định có sẵn phải đổi**: `forms-submit.db.integration.test.ts` › "limits per address, then per
  form" đòi `201` khi limiter hỏng; R5.3 đòi `503`. Harness của test nay mặc định có limiter
  (`rateLimiter: null` = không có).
- IP `unknown` (proxy chưa khai) dồn mọi visitor vào một khoá, nên cả site dừng ở 1/10 trần ngày.
  Cố ý giữ (chặt hơn, không lỏng hơn); check `client_ip` cảnh báo, docs nói rõ.

| Đột biến S3 | Kết quả |
|---|---|
| fail closed chỉ khi env bật | đỏ (2) |
| bỏ trần ngày của site | đỏ (3) |
| bỏ phần chia theo IP | đỏ (3) |
| trần body luôn 256 KiB | đỏ (1) |
| không truyền `allowedOrigins` cho challenge | đỏ (1) |
| bỏ so hostname / chấp nhận thiếu hostname | đỏ (1) / đỏ (1) |
| bỏ so action | đỏ (1) |
| bỏ trần email | đỏ (1) |
| trừ trần email ở mọi lần thử | đỏ (1) |
| bỏ trần `GET` | đỏ (1) |
| bỏ tìm `idempotencyKey` trước khi trừ | đỏ (1) |

## Bổ sung sau khi làm S4

- Cả hai truy vấn của một tick dùng chung một mốc thời gian: row đến hạn giữa hai truy vấn có thể thuộc
  site tắt mà chưa được hỏi cờ. Giới hạn còn lại: cờ tắt **trong lúc** một tick đang chạy thì các row đã
  đọc của tick đó (≤ 100, ≤ 50 giây) vẫn đi.
- `systemDb` phải truyền riêng (câu **[Giả định]** của design §4.3): `perDatabase` thay `db` bằng database
  của site, còn manifest và mặc định của organization nằm ở control plane. `perDatabase` của Worker nay đặt
  `systemDb`.
- **Test có sẵn phải đổi**: `cloudflare-cron-parity.test.ts` ghim nguyên bộ deps của `sweepFormRouting`;
  tôi thêm `systemDb`, `rateLimiter`, `notifyHourlyLimit` vào khẳng định (chặt hơn trước).

| Đột biến S4 | Kết quả |
|---|---|
| (a) retention hỏi cờ | đỏ (3) |
| (b) site tắt chỉ bị bỏ sau truy vấn | đỏ (1) |
| (c) sweep không hỏi cờ | đỏ (1) |
| (d) không đọc được cờ thì coi là bật | đỏ (1) |

## Bổ sung sau khi làm S5

- Route status đăng ký trước cổng cờ trong cùng router; wiring test ghim nó là route **duy nhất** đứng
  trước cổng. Thứ tự: chưa Released → `404` cho mọi người, rồi mới tới kiểm admin.
- Descriptor chỉ biết biến môi trường có hay không, không biết giá trị: `LUMIBASE_MAIL_ENABLED=false`
  hoặc tên provider sai thì `verifyFeature` không thấy, còn `GET /api/v1/forms/status` thấy.
- Khi thiếu bảng, `checks` không có `challenge`, `email`, `routing` (R6.4 "bỏ qua").

| Đột biến S5 | Kết quả |
|---|---|
| không báo limiter không trả lời | đỏ |
| không báo limiter đếm trong bộ nhớ | đỏ |
| bỏ kiểm admin / trả lời khi chưa Released | đỏ / đỏ |
| `routing` đếm cả site khác / cảnh báo khi site tắt | đỏ / đỏ |

## Bổ sung sau khi làm S6

- Schema input nằm ở file riêng `packages/contracts/src/agent-tools/forms.ts` (mẫu `backend-templates/tools.ts`),
  gộp vào `AgentToolSchemas`. `updateForm.patch` kiểm ở contract rồi `FormPatchSchema` của service đọc lại.
- **Test có sẵn phải đổi**, đều là danh sách đóng: `human-only-gate.db.integration.test.ts` › "exactly
  these core skills are human-only by declaration alone" (thêm `createForm`, `updateForm`; test của E02),
  `g2-mcp-contract-repro.test.ts` › R19 (thêm `updateForm`). Hai golden của `packages/mcp-server`
  sinh lại bằng lệnh ghi trong chính chúng, chỉ có dòng thêm.
- Chuỗi trong `rules[].options` nay tối đa 1 000 ký tự. Trước đó không có trần ở contract (regex quá
  200 ký tự vẫn bị từ chối sau đó), và `tools/list` ra một kiểu gộp mà client MCP chế độ strict không nhận.
- MCP chỉ quảng bá bốn skill cho site admin, như backend templates. Khi cờ tắt chúng vẫn hiện, vì
  `listForms` là chỗ agent biết còn thiếu gì.
- Trong `answers` dấu `<` được viết `\u003c`, nên không câu trả lời nào tạo được thẻ, kể cả thẻ mà
  `untrustedBlock` không nhận ra.
- Audit khi duyệt: `actorId` là người duyệt, `requestedBy` là người yêu cầu, `via: 'agent'`.
- **P15 (cần reviewer xem)**: harness lưu output của mọi tool call vào `agent_tool_calls`. Output của
  `listFormSubmissions` đã che dữ liệu cá nhân, nhưng câu trả lời **không phân loại** nằm lại đó sau khi
  submission bị xoá theo yêu cầu của chủ thể, như với `listItems` hiện nay. Sửa ở harness là phạm vi E02,
  nên tôi ghi vào docs và data map, không đổi harness.

| Đột biến S6 | Kết quả |
|---|---|
| bỏ kiểm admin | đỏ |
| kiểm người duyệt thay vì người yêu cầu | đỏ (lần đầu xanh: harness đã chặn trước; thêm test gọi thẳng handler) |
| bỏ kiểm cờ | đỏ |
| bỏ `humanOnly` ở `createForm` / `updateForm` | đỏ / đỏ |
| skill hiện dữ liệu cá nhân | đỏ |
| bỏ phần hợp với định nghĩa hiện tại | đỏ |
| bỏ kiểm `expectedUpdatedAt` | đỏ |
| bỏ `untrustedBlock` | đỏ |
| bỏ trần 20 submission | đỏ |
| trả địa chỉ `notifyEmails` | đỏ |
| không xoá cache khi `updateForm` | đỏ (lần đầu xanh: test không dùng edge cache; đã sửa test) |

## Bổ sung sau khi làm S7

- Khi cờ tắt, ô chọn form trong trình sửa Flow vẫn hiện nếu flow **đã có** trigger form: ẩn hẳn thì
  không ai thấy hay gỡ được trigger đó, và bộ lọc nội dung cũng bị nó ẩn theo.
- Trong lúc danh sách cờ đang tải, URL Forms hiện vòng chờ, không phải "Not Found".

| Đột biến S7 | Kết quả |
|---|---|
| bỏ cổng ở menu | đỏ (6) |
| bỏ cổng ở `/settings/forms` / ở cây admin-path | đỏ (4) / đỏ (4) |
| bỏ cổng ở trigger của Flow | đỏ (1) |

## Bổ sung sau khi làm S10–S12

- **S10**: `ConfigExportService` / `ConfigImportService` nhận `forms?: boolean`, mặc định tắt. Route đọc cờ;
  CLI đi qua route nên theo cùng cờ; gitops và backend template chỉ dùng scope `schema`. Test cấu hình của
  epic (11 chỗ trong `forms-admin`, `forms-merge`) nay truyền `forms: true`, khẳng định giữ nguyên.
  Export ở route đọc form rồi bỏ khoá: `config-export.test.ts` có sẵn đếm thứ tự truy vấn, nên cờ được hỏi sau.
- **Quan sát ngoài phạm vi** (E01): `release.flags` là một setting của site, nên có trong manifest xuất ra và
  import ghi lại nó. Import manifest xuất lúc Forms bật sẽ bật lại Forms. Chỉ site admin import được và cờ
  chưa Released vẫn tắt; tôi báo điều phối, không sửa.
- Config CLI trước đây bỏ qua `warnings`, nên `config apply` báo thành công mà không nói Forms bị bỏ lại; nay
  CLI in cảnh báo ở cả `diff` và `apply`. Đã chạy thử với server giả; CLI không có test tự động.
- **S11**: collection `form_embed` được coi là của Forms khi còn nguyên `note` lúc cài, hoặc có field `form`
  kiểu `string` (field mà block cần). Còn lại → `409 COLLECTION_EXISTS`. Hai `JOIN` thêm `site_id` không có
  đột biến riêng (spec cho phép): FK cùng form khiến kết quả không đổi.
- **S12**: chỉ hộp thoại thêm quyền ẩn hai dòng; quyền Forms đã cấp trong policy vẫn hiện để còn gỡ được.

| Đột biến S10–S11 | Kết quả |
|---|---|
| import bỏ qua cờ | đỏ |
| export bỏ qua cờ | đỏ |
| bỏ audit đổi trạng thái | đỏ |
| trả lỗi mail cho mọi người | đỏ |
| nhận mọi collection `form_embed` | đỏ |

## Báo cáo bàn giao (S9)

Commit đầu của implementer trên nhánh: `97f1ed68f` (merge S1). Diff để review: `0cdb5556d..HEAD`, trong đó có
hai slice của epic khác được merge vào: E01 slice 0 (`df04169e7`) và E02 slice 1 (`ddb23af17`).
Commit `df04169e7` mang author sai do cấu hình git của container bị đổi; sửa cần force-push nên tôi để nguyên và đã báo điều phối.

### DoD §2b — multi-tenant

| Mục | Kết quả | Chứng minh |
|---|---|---|
| Dùng chung / cô lập | Dùng chung: khoá mã hoá, cấu hình challenge, SMTP, trần theo env, bucket IP `rl:forms:ip:*` và `rl:forms:read:*` (cố ý, SEC-12). Theo site: ba bảng, cờ, quyền, trần ngày, trần theo form, trần email | `docs/en/features/forms.md` §8, §12 |
| Query mang `site_id`, có trong `rls-policies.sql` | Có; S11 thêm `site_id` vào ba `JOIN` còn thiếu | `rls-policies.db.integration.test.ts`, `rls-scope.wiring.test.ts` |
| Hai site | Form, submission, đếm và cache không lẫn | `forms-admin`, `forms-submit`, `forms-cache`, `forms-status` ("counts this site only"), `forms-agent-tools` |
| Cache purge sau ghi | Có, cả ở đường skill và config import | `forms-cache`, `forms-agent-tools` |
| Cron / queue đủ provider, parity Workers | Sweep nhận limiter và bộ đọc cờ trên cả hai runtime | `cloudflare-cron-parity.test.ts`, `forms-flag-data-rights` |
| DB routing | Không thêm nơi dựng db | `database-routing.wiring.test.ts` |

### DoD §2c — route guard

| Mục | Kết quả | Chứng minh |
|---|---|---|
| Phân loại surface | `/api/v1/forms` thuộc Studio plane, có trong `ADMIN_CHANGE_AUDIT_PREFIXES`; hai route công khai mount riêng | `security-guards.wiring.test.ts`, `admin-change-audit.test.ts`, `platform-seams.wiring.test.ts` |
| Cờ trước mọi route, trừ `/status` | Có; `/status` đòi Released rồi site admin | `security-guards.wiring.test.ts` (khối "forms release flag"), `forms-flag`, `forms-status` |
| Skill mang quyền của người yêu cầu | Site admin, kiểm lại người yêu cầu khi thực thi approval | `forms-agent-tools` |
| Client credential, AI trả phí, external action, preview | Không áp dụng | — |

### DoD §2d — native host

C1, C2: Forms gọi qua `getApiClient()`, tải tệp qua `rawFetch`, không đụng token store. C6: endpoint nằm dưới
`/api/v1`, cùng CORS với phần còn lại. C3, C4, C5, C7, C8, C10: không đổi. Trạng thái cờ đọc bằng hook sẵn có.
Chưa thử trong một native host thật.

### Lệnh đã chạy và kết quả

Máy 4 lõi, Postgres 16 và Redis dùng tạm. Bộ CMS chạy theo hai chế độ của CI, chia 4 database.
`pnpm typecheck` và bộ CMS chạy trên `8a2e2bb78` (commit mã cuối); các dòng khác chạy trước bản sửa F1, vốn chỉ
đụng `apps/cms/src/modules/forms`.

| Lệnh | Kết quả |
|---|---|
| `pnpm typecheck` | 26/26 task đạt |
| `pnpm check:all` | đạt |
| `pnpm build` | 16/16 task đạt |
| CMS, 266 file `integration`, env như job DB của CI | 3748 đạt, 0 đỏ, 18 bỏ qua |
| CMS, 692 file còn lại, chỉ có `DATABASE_URL` | 8437 đạt, 3 đỏ, 14 bỏ qua; ba ca đỏ ở dưới |
| `packages/`: contracts, sdk, vue, svelte, astro, cli, mcp-server, database | 433, 329, 30, 13, 14, 181 (1 bỏ qua), 394, 55: đạt |
| `apps/studio` / `apps/docs` | 1694 đạt / 166 đạt |
| Ngân sách bundle Studio, `pnpm verify:worker-startup` | đạt, còn sát: JS ban đầu 201,4 / 202,1 kB gzip; Worker khởi động, `/health` trả 200 |
| `pnpm docs:i18n:detect`, `pnpm registry:check` | 243/243 up-to-date; id không trùng |

Ba ca đỏ, không ca nào do nhánh này:

- `eval/jev-benchmark/.../guards.test.ts`: bản sao để chạy test không có `.git`; trong checkout thật đạt 26/26.
- `golden-path.e2e.test.ts`: cần env của job e2e trong CI; có env đó thì đạt (10/10 cùng hai bộ e2e khác).
- `config/__tests__/production.test.ts` ("path traversal"): đỏ y hệt trên merge-base của `main` trong container này.

Một lượt trước đó cho cả bộ dùng thêm env của CI ra 46 ca đỏ. 45 ca do env đó (test đơn vị với database giả;
chỉ có `DATABASE_URL` thì đạt, 43 ca cũng đỏ trên merge-base). Ca còn lại là lỗi thật của tôi từ S4: lượt quét
Workers đưa `tenantGate` qua một biến nên guard của #1106 không thấy. Đã sửa ở mã, không sửa guard đó. Khẳng
định cùng dòng trong khối test "forms release flag" (tôi viết ở S4) được đổi theo cú pháp mới, cùng độ chặt.

### Trả lời review Phase 3

- **F1 (đã sửa, `8a2e2bb78`)**: validator từ chối chuỗi có U+0000 hoặc nửa cặp surrogate bằng `422`, trước khi trừ
  trần ngày. Test 🔒 trong `forms-limits` gửi ba chuỗi hỏng trên cả ba field: `422`, không có row, không khoá
  `site-day` nào bị trừ. Bỏ phép kiểm → đỏ.
- Cùng loại lỗi, tôi tìm thêm: `%00` trong `:formId` ở hai route công khai trả `500`. Nay là `404`; bỏ phép kiểm → đỏ.
- Ba điểm Low không chặn, để nguyên theo reviewer: (a) người ẩn danh phân biệt được site đang bật hay tắt Forms qua
  thân `404`/`401`, không lộ việc một form có tồn tại; (b) khoá `__proto__` trong `data` bị bỏ im lặng thay vì `422`,
  không gây pollution; (c) field đã lưu dạng rõ, sau đó phân loại `pii` rồi bị gỡ khỏi form, thì câu trả lời cũ hiện lại.

### Bổ sung sau verdict: check `sharedLimits`

Điều phối yêu cầu preflight chặn việc bật Forms khi bộ đếm không dùng chung. Descriptor có check `sharedLimits`
(`preflight`, `verify`) trả `fail` / `RATE_LIMIT_NOT_SHARED`; tắt Forms không bao giờ bị chặn. Catalog không đưa rate
limiter cho check, nên check đọc `rateLimiterFallbackStatus()` trong 60 giây gần nhất: mọi request `/api/v1` đi qua
limiter trước khi tới route, nên chính request đang hỏi đã để lại dấu. Với `LUMIBASE_API_RATE_LIMIT=0` dấu này có thể
không có; `GET /api/v1/forms/status` vẫn thử trực tiếp.

Giới hạn: đọc code E01 tại `2e21bd864`, `fail` chặn ở feature API và đề xuất của agent, còn `PUT /release-flags/site`
và `/settings` chủ ý không chạy preflight (B307). Chưa chạy hai nhánh gộp lại.

### Bổ sung: submission trả `503` khi bộ đếm không dùng chung

Điều phối chốt làm trong v2.7.0. `RateLimitConsumeResult` có thêm trường tuỳ chọn `perInstance`, limiter của Workers
đặt nó khi tự đếm trong bộ nhớ cho chính lần gọi đó. `sharedOnly` (`forms/limits.ts`) coi kết quả ấy là limiter hỏng,
nên mọi giới hạn của lần ghi trả `503 RATE_LIMIT_UNAVAILABLE` trước khi lưu. Đọc form và email vẫn fail open.
Docker luôn dùng Redis và ném lỗi khi mất Redis, kể cả một instance, nên không đổi. Đặt mọi giới hạn gửi về `0` thì
không còn lần đếm nào, và submission được nhận: đó là lựa chọn của operator, docs đã nêu.
SEC-02 trên Workers đóng bằng code; vẫn chưa thử trên Workers thật.

### Chưa làm, và để lại có chủ ý

- B300 (hợp nhất captcha), B301 (đo usage email từ sweep), B302 (quyền `form:<key>` trên feed), B303 (bản sao ngoài tầm erasure, O4), B304–B306 (ba điểm Low của reviewer), B307 (đường bật cờ không có preflight).
- Chưa thử trên Workers thật, với Turnstile/hCaptcha thật hay mail server thật: chỉ fake.
- P13, P14, P15 là điểm phát sinh sau vòng 1, reviewer chưa trả lời.
