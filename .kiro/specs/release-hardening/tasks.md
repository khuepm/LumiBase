# Release hardening (E21) — tasks

> Xếp theo hạng. Mỗi task: file, test phải đỏ hôm nay, điều kiện xong. Số đặt chỗ: Setup Impact 650–659, backlog
> B400–B409. Một migration: `0098` (T2).
> Với T1–T7 (code đã phát hành): test nêu **luật phải đúng**; lần chạy cho thấy luật đó hôm nay chưa đúng đã gửi điều
> phối bằng tin nhắn, không ghi ở đây. Implementer viết test trước, thấy nó đỏ, rồi mới sửa.
> Mọi test route đi qua app thật (`apps/cms/src/index.ts`) với năm principal ở `design.md` §1, và có một ca đối chứng
> (admin vẫn làm được). Test bảo mật kiểm bằng đột biến: bỏ phép kiểm thì test phải đỏ.

## A. Blocker

### T1 — Editorial theo quyền người gọi (R1)
- **File:** `apps/cms/src/routes/editorial.ts`,
  test mới `apps/cms/src/routes/__tests__/editorial-authz.db.integration.test.ts`.
- **Test:** (a) member không có policy, end user, API key không policy, scoped key: `submit-review`, `approve`, `reject`
  đều bị từ chối và `items.editorial_state` không đổi; (b) member chỉ có `read`: bị từ chối; (c) member có `update` nhưng
  row rule không khớp item: `404`; (d) API key có `update`: gửi review được, duyệt thì `403`; (e) `GET /reviews` chỉ
  trả review của item đọc được; (f) admin: cả ba thao tác chạy như trước; (g) `requireSeparateReviewer` vẫn chặn người
  tự duyệt; (h) role có `update` nhưng không ghi được field `status` bị từ chối ở chuyển trạng thái đổi `items.status` (H2).
- **Xong khi:** bảy ca xanh; ba đột biến (bỏ `assertItemAccess`, bỏ phép kiểm người, bỏ phép từ chối realm) đều làm đỏ; upgrade note có.

### T2 — Releases theo quyền trên từng item (R2)
- **File:** `packages/database/drizzle/0098_*.sql` + journal + `packages/database/src/schema/`,
  `apps/cms/src/services/release-service.ts`, `apps/cms/src/routes/releases.ts`,
  test mới `apps/cms/src/routes/__tests__/releases-authz.db.integration.test.ts`.
- **Test:** (a) bốn principal không quyền: tạo release rỗng theo `design.md` §3, nhưng `addItems` với item không có
  `update` bị từ chối và release không đổi; (b) đặt `publishAt` trên release có item không `update` được: từ chối;
  (c) **theo lịch (H3):** sweep publish bằng quyền của người đặt lịch tại lúc publish; người đặt lịch mất quyền, bị
  xoá, hoặc release không ghi principal: không publish, `statusReason` nêu lý do; release đặt lịch từ trước khi nâng cấp
  thành `failed` kèm lý do và đặt lịch lại thì publish; release do API key đặt lịch publish bằng quyền hiện tại của key, key
  bị thu hồi thì không; (c3) release rỗng: người tạo và admin thấy, người khác `404` (H8); (c2) role có `update` nhưng không ghi được field `status` bị từ chối (H2); (d) `get`/`list`/`validate` không nêu item không đọc được; release của người khác không có item đọc
  được: `404`; (e) xoá release của người khác có item không `update` được: từ chối; (f) end user: `403` trên mọi route;
  (g) admin và API key có `update`: tạo, thêm, đặt lịch, publish thủ công và theo lịch chạy như trước.
- **Xong khi:** bảy ca xanh; đột biến bỏ phép kiểm ở `addOneItem` và ở `patch` đều làm đỏ; upgrade note có câu về
  release đã đặt lịch từ trước và câu SQL rà soát; migration `0098` chạy hai lần sạch trên database 2.6 đã có release,
  code 2.6 chạy được trên schema mới; CHANGELOG mục Migrations có `0098`.

### T3 — Health probe chỉ đọc (R3)
- **File:** `packages/runtime/src/interfaces/` (QueueProvider), `packages/runtime/src/adapters/docker/queue.ts`,
  `packages/runtime/src/adapters/cloudflare/queue.ts`, `apps/cms/src/routes/health.ts`, `apps/cms/src/serve.ts` (dọn một
  lần), test `apps/cms/src/routes/__tests__/health-queue-probe.test.ts` và một test Redis thật trong `packages/runtime`.
- **Test:** (a) 50 lần `GET /health` với một `QueueProvider` giả đếm lời gọi: `enqueue` được gọi 0 lần; (b) trên Redis
  thật, `dbsize` trước và sau 200 lần `ping()` bằng nhau; (c) Redis tắt: `/health` báo `queue: unhealthy`;
  (d) provider không có `ping`: không enqueue; (e) adapter queue của Workers: `ping` không gửi message; (f) dọn queue
  probe cũ chạy hai lần không lỗi và không chặn khởi động (quality H6).
- **Xong khi:** bốn ca xanh; `/health/ready` vẫn `503` khi queue chết; dọn queue probe cũ chạy một lần và lỗi của nó
  không chặn khởi động.

## B. Should

### T4 — Pageview stats (R4)
- **File:** `apps/cms/src/modules/pageviews/routes.ts`, test cạnh module.
- **Test:** bốn principal không quyền nhận `403`; admin `200`; khoảng 366 ngày `200`, 367 ngày và `to < from` nhận `400 INVALID_QUERY`; không trả dòng của site khác.
- **Xong khi:** xanh; Studio vẫn hiện thống kê cho admin.

### T5 — Push (R5)
- **File:** `apps/cms/src/middleware/studio-access.ts`, `apps/cms/src/routes/push.ts`, test route.
- **Test:** end user và API key: `403` trên `subscriptions`, `test`, `status`; member có Studio access: đăng ký được,
  `test` thì `403`; admin: cả hai được.
- **Xong khi:** xanh; kiểm `NATIVE_HOST_CONTRACT.md` (desktop/mobile có gọi `/push` không) và ghi kết quả vào PR.

### T6 — Translations (R6)
- **File:** `apps/cms/src/routes/translations.ts`, test route.
- **Test:** member có Studio access không policy: năm route ghi `403`, đọc và export `200`; admin ghi được.
- **Xong khi:** xanh; trang Translations của Studio không vỡ với người chỉ đọc (nút ghi ẩn hoặc báo lỗi rõ).

### T7 — Utils sau xác thực (R7)
- **File:** `apps/cms/src/index.ts`, `apps/cms/src/routes/utils.ts`, `apps/cms/src/platform/routing-coverage.ts`, test route.
- **Test:** không token: `render-template` và `revalidate` nhận `401`; member: `revalidate` `403`; admin: `revalidate`
  trả `200` với `dispatched` (hôm nay `500`).
- **Xong khi:** xanh; `GET /utils/health` và `/utils/version` giữ nguyên cách truy cập hiện có.

### T8 — Flow do form kích hoạt chạy một lần (R8)
- **File:** `apps/cms/src/services/flow-dispatch.ts` (`dispatchFormEvent`), test trong
  `apps/cms/src/modules/forms/__tests__/` hoặc `flow-dispatch` test có sẵn; docs `features/forms.md` en + vi.
- **Test (đỏ hôm nay, đã chạy):** một form, một flow có trigger form và một node `mail`, cờ `forms` và `flows.mail` bật;
  giao **cùng một job** hai lần cho `processFlowEventJob`. Mong `{ runs: 1, ledger: 1, mails: 1 }`, hôm nay
  `{ runs: 2, ledger: 2, mails: 2 }`. Ca hai: hai flow cùng nghe, enqueue thứ hai lỗi một lần rồi định tuyến lại: mong
  2 job có hiệu lực và 2 mail, hôm nay 3 và 3.
- **Thêm (quality H5):** hai consumer xử lý cùng một job song song: vẫn một run, một mail.
- **Xong khi:** hai ca xanh; hai submission khác nhau vẫn cho hai run; bỏ câu "may start twice" khỏi docs hai ngôn ngữ.

### T9 — `agentApprovals` qua import và restore (R9)
- **File:** `apps/cms/src/routes/config.ts`, `apps/cms/src/routes/admin.ts`,
  `apps/cms/src/services/config-import-service.ts`, test trong `config-import`/`admin` integration có sẵn.
- **Test (đỏ hôm nay, đã chạy):** phiên admin từ JWT của external issuer; site có `agentApprovals = { ttlHours: 24 }`;
  `POST /config/import` và `POST /admin/restore` mang `{ ttlHours: null }`. Mong giá trị giữ `24` và cảnh báo
  `SETTING_HUMAN_ONLY_FIELD`; hôm nay thành `null`. Đối chứng đang xanh: cùng phiên nhận `403` ở `POST /settings` và
  `DELETE /settings/agentApprovals`.
- **Xong khi:** hai ca xanh; admin đăng nhập LumiBase vẫn import được hạn duyệt; phiên impersonation bị coi như không
  phải người.

### T10 — Email khôi phục admin path (#1346, R10)
- **File:** `apps/cms/src/modules/recovery/service.ts`, `routes.ts`, test cạnh module.
- **Test (đỏ hôm nay, đã chạy):** có transport email giả; `POST /api/v1/admin/security/forgot-path` với email của
  bootstrap admin: mong transport nhận một thư, hôm nay 0 thư và log "skipping delivery". Email lạ: `200` y hệt, 0 thư.
- **Xong khi:** hai ca xanh; không có template nào site admin sửa được; **giới hạn cỡ:** nếu quá khoảng 150 dòng code sản
  phẩm hoặc cần đổi Studio thì dừng, ghi B409, giữ workaround backup code trong docs.

### T11 — CHANGELOG, upgrade note, docs (R11)
- **File:** `CHANGELOG.md`, `docs/{en,vi}/security/route-guards.md`, `docs/{en,vi}/features/{forms,agent-run-contract,
  feature-lifecycle,flows-automation}.md`, `.kiro/specs/admin-setup-wizard/setup-impact.md` (dòng 650: `n/a`, không đổi
  setup), `.kiro/steering/out-of-scope-backlog.md`.
- **Nội dung:** mục `### Security` theo `design.md` §9; upgrade note cho T1–T7; ba câu docs: (1) tắt cờ
  `agent-runs.scoped-credentials` không dừng run đã nhận hay approval đang chờ, muốn dừng thì thu hồi key (B402);
  (2) lịch sử feature giữ giá trị trước và sau của mọi thay đổi, kể cả địa chỉ trong `flowsMail.allowedRecipients`, và
  chưa có đường xoá (B403); (3) consumer của Change Feed có thể nhận `form.submission.created` hai lần sau một lỗi định
  tuyến và nên khử trùng theo id submission (B401).
- **Xong khi:** `pnpm docs:i18n:parity`, `verify`, `stamp-pair --verified`, `detect` sạch cho từng cặp; CHANGELOG không
  có câu nào mô tả cách dùng sai một bản cũ.

### T14 — Thêm ba skill vào nhóm chỉ-người-duyệt (R12, B352)
- **File:** `apps/cms/src/services/approval-human-only.ts`, `packages/ai-skills/src/skills.ts` (nếu khai báo `humanOnly`
  ở đó), golden `tools/list` của `packages/mcp-server`, docs `ai-skills.md` en + vi, CHANGELOG (Changed + upgrade note).
- **Test (đỏ hôm nay):** với mỗi skill `triggerDeployment`, `deleteFlow`, `deleteWebhook`: agent ở L4 gọi thì approval
  được tạo, skill không chạy; API key, OAuth token, agent reviewer và webhook chat chung duyệt thì
  `403 HUMAN_APPROVAL_REQUIRED`; user đăng nhập duyệt thì chạy. `GET /agent/tools` trả `humanOnly: true` cho cả ba.
- **Xong khi:** xanh; `runFlow`, `promoteExperimentWinner`, `applyThemeOverrides` không đổi (có test khẳng định).

### T15 — Xoay key đã thu hồi (R13, B353)
- **File:** `apps/cms/src/services/access-service.ts` (`rotateApiKey`), `apps/cms/src/routes/api-keys.ts`, test có sẵn
  của hai đường; docs API en + vi, CHANGELOG.
- **Test (đỏ hôm nay):** thu hồi một key rồi `POST /api-keys/:id/rotate` và skill `rotateApiKey`: mong
  `409 API_KEY_REVOKED`, `revoked_at` giữ nguyên, token hash không đổi, không có dòng audit `api_key_rotated`. Cả key
  thường, publishable, scoped và key tổ chức. Thu hồi và xoay song song trên một key: kết quả cuối là đã thu hồi, không
  token mới nào xác thực được (R13.4).
- **Xong khi:** xanh; xoay key chưa thu hồi và key đã hết hạn chạy như trước.

### T16 — Extension tool đã duyệt khi bên yêu cầu không có principal (R14, B354)
- **File:** `apps/cms/src/extensions/mcp-extension-tools.ts` (loader), `apps/cms/src/services/ai-harness.ts` (chỗ gắn
  item access cho lời gọi), `apps/cms/src/extensions/__tests__/extension-tool-approval-scope.db.integration.test.ts`.
- **Test (đỏ hôm nay):** một approval cho extension tool do job không có user hay API key tạo ra; admin duyệt; handler
  thử đọc và ghi một item: mong cả hai bị từ chối (không có item access), hôm nay handler nhận quyền của request duyệt.
  Đối chứng đang xanh: bên yêu cầu có principal thì handler chạy với quyền của bên yêu cầu.
- **Xong khi:** xanh; không còn nhánh nào trong loader lấy giá trị dự phòng từ request; backlog B354 ghi phần còn lại
  (từ chối hẳn, nạp lại bundle) cho 2.8.0.

### T17 — Mọi cửa đổi trạng thái hay lịch (R15, R16, R17)
- **File:** nơi đặt phép kiểm dùng chung của T1/T2 (service, không phải route), `apps/cms/src/services/item-service.ts`,
  `content-version-service.ts`, resolver GraphQL của item, `scheduler-worker.ts`; test integration cho từng cửa.
- **Test:** bảng cửa × ca. Cửa: REST item `PATCH`/`PUT`/`bulk`, GraphQL mutation, version promote, revision
  restore/revert, `publishAt`/`unpublishAt` và sweep của chúng, release thủ công, release theo lịch, skill agent tương
  ứng. Ca: (1) principal có `update` nhưng không ghi được `status` → từ chối, `items.status` không đổi; (2) collection bật
  editorial workflow, item chưa được duyệt → không publish; (3) id của site khác → `404`. Thêm cho release: hai mode
  publish theo R16, và ba ca principal của R17.
- **Xong khi:** mọi ô của bảng có một test đã chạy (hoặc ghi rõ "cửa này không đổi được status", kèm lý do); đột biến bỏ
  phép kiểm dùng chung làm đỏ ít nhất một test ở **mỗi** cửa.

## C. Can wait — backlog 2.8.0

| Id | Việc | Vì sao chờ được |
|---|---|---|
| B400 | Job `flow:event` của form đã xếp hàng vẫn chạy sau khi site tắt cờ `forms` (đã chứng minh) | Cửa sổ thường vài giây; dữ liệu đã che; D18 chỉ hứa dừng định tuyến |
| B401 | Định tuyến lại sau lỗi ghi thêm một event `form.submission.created` (đã chứng minh) | Consumer khử trùng theo id; một câu docs trong T11 |
| B402 | Tắt cờ scoped credentials không dừng run đã nhận (đã chứng minh) | Run chỉ dùng policy của chính key; thu hồi key thì dừng; docs trong T11 |
| B403 | Lịch sử feature giữ địa chỉ email của `allowedRecipients`, không có xoá hay hạn lưu (đã chứng minh) | Dữ liệu do admin nhập, chỉ admin đọc; che thì hỏng rollback; docs trong T11 |
| B404 | API key hạ được `contentOs.agentReviewMinConfidence` qua `POST /settings` và import (đã chứng minh) | Cùng gốc với B311 đang mở; skill human-only nằm ngoài tầm reviewer (D3). Gộp vào B311 |
| B405 | `RedisRateLimiter` từ chối các lời gọi đồng thời đầu tiên trên client chưa kết nối (#1252.2, đã chứng minh) | Chỉ ở lúc process khởi động; cache provider đã sửa |
| B406 | Test e2e cần `LUMIBASE_ENV` khác nhau (#1252.3, đã chứng minh) | Chỉ là test; CI đặt env theo job |
| B407 | Các route đọc cấu hình trả `200` cho end user (`/release-flags`, `/system/features`, `/site`, `/languages`, `/uploads/config`); `/test-auth` | Các route đọc không trả bí mật trong phép thử; `/test-auth` đã `404` khi env là production |
| B408 | Import và restore đổi hạn duyệt không ghi `approval.policy_updated` | Thiếu dấu vết, không thiếu kiểm soát; làm cùng T9 nếu vừa |
| B409 | Phần còn lại của #1346 nếu T10 bị cắt (câu chữ Studio khi không có kênh email) | Có workaround backup code |

## D. Thứ tự và cỡ

T1, T2, T3 trước (blocker), mỗi cái một commit có test. Rồi T5, T4, T6, T7 (một dòng cổng mỗi cái), T8, T9, T10, cuối
cùng T11. Ước lượng code sản phẩm: T2 khoảng 80 dòng, T1 và T3 khoảng 30–40 dòng mỗi cái, còn lại dưới 15 dòng mỗi cái
trừ T10. Việc nào phình quá cỡ đó thì dừng và báo điều phối.

### T13 — `publishAt`/`unpublishAt` của item (H7)
- **File:** `apps/cms/src/services/item-service.ts`, test item có sẵn.
- **Test:** role có `update` trên field dữ liệu nhưng không ghi được `status` đặt `publishAt`/`unpublishAt`: mong bị từ
  chối. Implementer chạy trước; **nếu hôm nay đã bị từ chối thì đóng task, ghi kết quả, không sửa gì**.
- **Xong khi:** test xanh và đột biến làm nó đỏ, hoặc ghi "không tái hiện" kèm lệnh đã chạy.

### T12 — Phép quét route thành test thường trực (H6)
- **File:** test mới `apps/cms/src/__tests__/route-authz-sweep.db.integration.test.ts` và một file allow-list cạnh nó.
- **Test:** liệt kê `app.routes` của app thật, gọi mỗi route bằng admin, member không policy, end user và API key không
  policy; route nào trả khác `401/403/405` cho một principal không quyền phải có trong allow-list kèm lý do (công khai
  có chủ ý / dữ liệu của chính người gọi / kiểm quyền sau validate, nêu hàm). Đỏ khi có route mở **mới**, và khi một dòng
  allow-list không còn khớp route nào.
- **Thêm (quality H4):** principal gồm cả API key phạm vi tổ chức và OAuth connector token; với route validate trước
  khi kiểm quyền, gửi request thứ hai có thân đúng hình dạng để allow-list là bằng chứng chứ không phải suy đoán.
- **Xong khi:** xanh trên cây sau T1–T7 với allow-list không chứa editorial, releases, `pageviews/stats`, push,
  translations ghi, utils; thời gian chạy ghi trong PR (phép quét thử của tôi: 834 route, khoảng 4 phút).
