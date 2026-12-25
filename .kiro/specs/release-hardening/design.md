# Release hardening (E21) — design

> Đi kèm `requirements.md`. Mỗi mục: cách sửa nhỏ nhất dùng lại thứ đã có. Một migration (`0098`, §3), không flag mới,
> không endpoint mới. Chi tiết về hành vi hiện tại của code đã phát hành không ghi ở đây (xem `requirements.md` §0).

## 1. Nguyên tắc chung

- **Dùng lại cổng đã có.** Ba cổng đủ cho mọi mục: `STUDIO_ACCESS_PATH_PREFIXES` (`middleware/studio-access.ts`: chặn
  realm `frontend`, đòi user có `appAccess`), `requireSiteAdmin()` (`middleware/site-admin.ts`), và
  `ItemService.assertItemAccess(collection, id, 'read' | 'update')` (grant theo collection cộng row rule).
- **Không có action `publish` trong mô hình quyền hôm nay.** `update` là quyền mạnh nhất theo item đang có, nên R1 và R2
  dùng `update`. Một action riêng cho publish là việc của epic sau (E04 xây trên luật này).
- **Từ chối giống nhau.** Thiếu quyền trên item trả đúng lỗi của `ItemService` (`403 FORBIDDEN` hoặc `404 NOT_FOUND`),
  để route không thành cách dò item có tồn tại hay không.
- **Mỗi bản sửa có test đi qua middleware thật** (app từ `apps/cms/src/index.ts`), với năm principal: admin, member có
  Studio access nhưng không có policy, end user (`aud=frontend`), site API key không có policy, scoped key. Fixture có
  sẵn: `apps/cms/src/__tests__/helpers/agent-run-contract.ts`.

## 2. R1 — Editorial

`routes/editorial.ts` dựng thêm `itemServiceForRequest(c)` và gọi trước khi vào `EditorialService`:

| Route | Kiểm |
|---|---|
| `POST /:collection/:id/submit-review` | `assertItemAccess(collection, id, 'update')`; thêm quyền ghi field `status` nếu chuyển trạng thái đổi `items.status` (H2) |
| `POST /:collection/:id/approve`, `/reject` | `assertItemAccess(collection, id, 'update')` **và** `isLocalHumanDecider(approvalDeciderFromAuth(auth))` (hàm đang dùng ở `routes/settings.ts`); thiếu thì `403 HUMAN_APPROVAL_REQUIRED` |
| `GET /reviews` | lọc sau truy vấn: giữ review mà `assertItemAccess(collection, itemId, 'read')` qua. `limit` đã ≤ 200 |

Không thêm path prefix (H4): route từ chối tường minh `auth.isFrontendUser` và user session không có `appAccess`
(`403 APP_ACCESS_DENIED`); API key đi tiếp và chịu các phép kiểm trong bảng. `EditorialService` không đổi: nó vẫn là lớp ghi trạng thái,
quyền nằm ở route như các route khác ("route mỏng, uỷ quyền cho service" vẫn đúng vì phép kiểm là của `ItemService`).

Luật reviewer tách biệt (`requireSeparateReviewer`) nhờ đó luôn có `userId` để so.

## 3. R2 — Releases

`ReleaseService` đã nhận `itemServiceFactory` từ route. Thêm phép kiểm vào service để route và mọi caller sau này dùng chung:

- `addOneItem`: thay câu `select` chỉ theo site bằng `itemService().assertItemAccess(collection, itemId, 'update')`.
- `create`, `patch` (kể cả đổi `publishAt`), `delete`: với mọi item đang có trong release,
  `assertItemAccess(…, 'update')`. Release rỗng: chỉ cần qua cổng realm.
- `get`, `list`, `validate`: bỏ khỏi danh sách item những item không qua `assertItemAccess(…, 'read')`; release không còn
  item nào đọc được và `createdBy` khác người gọi → `404`.
- `publish` thủ công: giữ nguyên, nó đã chạy bằng `ItemService` của request.
- **Theo lịch (H3).** Migration `0098` thêm vào `lumibase_releases` hai cột jsonb nullable, không backfill:
  `created_by_principal` và `scheduled_by_principal` (tham chiếu principal: loại, id user hoặc id API key; không chứa
  token, role hay quyền). Route ghi cột thứ hai mỗi lần `publishAt` được đặt hoặc đổi. `sweepDueReleases` dựng
  `ItemService` cho principal đó với quyền **hiện tại** của nó (`itemServiceForPrincipal`, như `agent-run-worker.ts` làm
  cho job có principal) và publish qua đó. Không có principal (kể cả mọi release đặt lịch trước khi nâng cấp), principal
  đã bị xoá hoặc thu hồi, hoặc một item bị từ chối: release thành `failed` với `statusReason`, không thử lại; đặt lịch
  lại thì ghi principal mới và chạy bình thường. Migration chỉ thêm cột, code 2.6 bỏ qua chúng.
- **Release rỗng (H8).** `get`/`list` trả release không có item cho người tạo (`created_by_principal`) và site admin.
- **Field `status` (H2).** Mọi phép kiểm `update` ở mục này đi kèm quyền ghi field `status`
  (`assertWritableData(collection, { status })` hoặc phép kiểm field mà `ItemService.patch` đang dùng cho `status`).
- Realm: route từ chối `auth.isFrontendUser` (`403 APP_ACCESS_DENIED`). Không đưa `/api/v1/releases` vào
  `STUDIO_ACCESS_PATH_PREFIXES`, vì bức tường đó đòi user principal và API key của CI đang publish release sẽ mất đường.
  Implementer xác nhận lại điều này bằng test trước khi chọn; nếu API key có quyền vẫn qua được bức tường thì dùng prefix
  cho đồng nhất.

Upgrade note nói rõ release đã đặt lịch từ trước khi nâng cấp sẽ thành `failed` và cần đặt lịch lại, kèm câu rà
soát `SELECT id, site_id, name, created_by, publish_at FROM lumibase_releases WHERE status = 'scheduled'`.

## 4. R3 — Health

`QueueProvider` (`packages/runtime/src/interfaces`) thêm phương thức tuỳ chọn `ping?(): Promise<boolean>`:

- BullMQ (`adapters/docker/queue.ts`): `PING` trên client Redis của queue.
- Cloudflare (`adapters/cloudflare/queue.ts`): `true` khi có ít nhất một binding queue.
- `routes/health.ts`: probe queue gọi `ping()`; provider không có `ping` thì báo `healthy` mà không enqueue.

Dọn một lần: khi worker Docker khởi động, xoá queue probe cũ (`Queue.obliterate({ force: true })` trên đúng tên queue
probe), bọc `try/catch`, không chặn khởi động. `/health/live` không đổi.

## 5. R4–R7

| Mục | Sửa |
|---|---|
| R4 | `pageviewsRouter.get('/stats', requireSiteAdmin(), …)` (`requireSiteAdmin` đã từ chối principal `frontend`); `statsQuerySchema` thêm `refine`: `to >= from` và `to − from ≤ 366` ngày |
| R5 | thêm `/api/v1/push` vào `STUDIO_ACCESS_PATH_PREFIXES`; `pushRouter.post('/test', requireSiteAdmin(), …)`; lúc gửi, bỏ qua subscription đã lưu của user không có Studio access (H5) |
| R6 | `requireSiteAdmin()` trên `POST /`, `POST /bulk`, `POST /import`, `PATCH /:id`, `DELETE /:id` của `translationsRouter` |
| R7 | bỏ `app.route('/api/v1/utils', utilsRouter)` ở đầu `index.ts`, mount `api.route('/utils', utilsRouter)` cạnh `cacheUtilsRouter`; `GET /utils/health` và `/utils/version` nếu cần công khai thì tách router nhỏ ở lại `app`; `revalidate` thêm `requireSiteAdmin()` |

Sau R5–R7 cập nhật `apps/cms/src/platform/routing-coverage.ts`, `docs/{en,vi}/security/route-guards.md` và
`apps/studio/NATIVE_HOST_CONTRACT.md` nếu bảng contract có nhắc các route này (DoD §2d).

## 6. R8 — Flow do form kích hoạt

`dispatchFormEvent` (`services/flow-dispatch.ts`) enqueue không có `dispatchId`, nên `processFlowEventJob` đi nhánh
"job trước 2.7.0" với run id ngẫu nhiên. Thêm `dispatchId: \`form:${event.submissionId}\``. Run id đã băm cả site và
flow nên không va chạm giữa các flow hay form. Tác dụng phụ tốt: lần định tuyến lại sau lỗi enqueue một phần không khởi
động lại flow đã enqueue, nên câu "may start twice … after a fault" trong `docs/{en,vi}/features/forms.md` bỏ được.

## 7. R9 — `agentApprovals` qua import và restore

`routes/config.ts` và `routes/admin.ts` hiện truyền một boolean `humanPrincipal` (`isHumanPrincipal`). Truyền thêm
`localHuman = isLocalHumanDecider(approvalDeciderFromAuth(auth))` và dùng nó **chỉ** cho `HUMAN_ONLY_SETTINGS_KEYS`; cờ
`humanOnly` giữ `isHumanPrincipal` như review log C8 của feature-lifecycle đã quyết. Khi hạn duyệt đổi qua hai đường này,
ghi cùng dòng activity `approval.policy_updated` mà `ApprovalPolicyService.setTtl` ghi (nếu thêm được trong vài dòng;
không thì B408).

## 8. R10 — Email khôi phục

`modules/recovery/service.ts` chọn sender: `EmailService.fromEnv(env)` có transport thì dùng một sender gửi văn bản cố
định trong code (không phải template sửa được), không thì giữ `NoopRecoveryEmailSender`. Phản hồi không đổi. Trang Studio
đổi câu chữ khi không có kênh email là phần có thể cắt (B409).

## 9. R11 — Chữ

- `CHANGELOG.md` 2.7.0: một mục `### Security` ở đầu: bản này chứa các bản vá bảo mật cho mọi phiên bản trước, không có
  backport, hãy nâng cấp; liệt kê **hành vi mới** (R1–R7) bằng lời của upgrade note, không nêu hành vi cũ.
- Upgrade note (bản nháp, en): "Editorial review, releases and page view statistics now follow the caller's permissions.
  Submitting, approving or rejecting a review and adding an item to a release need update permission on that item;
  approving or rejecting needs a signed-in user. Release lists show only items the caller may read. Page view statistics
  and changes to interface translations need a site admin; push notification routes need Studio access. Give the roles
  and API keys that run these workflows update permission on the collections involved."
- Docs en + vi cùng commit (CLAUDE.md §7), theo quy trình `docs:i18n`.

## 10. Không làm

Action `publish` riêng; kiểm lại quyền lúc sweep; preflight trên các đường ghi cũ (B307); khái niệm "nới" cho trường số
(B311); redaction trong lịch sử feature; thay đổi nào của search/indexing (E16) hay migration runner (E11).
