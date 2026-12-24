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
