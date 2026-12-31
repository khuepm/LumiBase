# Release hardening (E21) — requirements

> v2.7.0 · epic E21 `release-hardening` · phiên research/reviewer · 2026-12-25
> Cây đã kiểm: ứng viên 2.7.0 tại `74cc5ce` (PR 1348), so với `origin/main`.
> Phạm vi: làm cho những gì 2.7.0 **đã chứa** an toàn để phát hành. Không có tính năng mới. Một migration (`0098`, H3).
> Search và indexing thuộc E16; sửa migration runner (database đi trước code) thuộc E11. Cả hai không nằm ở đây.

## 0. Cách đọc

- **Đã chứng minh** nghĩa là có một test đỏ hoặc một lần chạy cụ thể trên Postgres 16 và Redis thật. Phần chỉ đọc code
  được ghi rõ là "đọc".
- Chủ repo đã quyết: không backport; mọi bản vá bảo mật chỉ đi trong 2.7.0. Vì repo công khai và các bản trước đã phát
  hành, **chi tiết về điểm yếu của code đã phát hành không nằm trong file này**: các yêu cầu R1–R7 chỉ nêu hành vi đúng
  sau khi sửa; bằng chứng, test đỏ và cách tái hiện đã gửi điều phối bằng tin nhắn (2026-12-25, hai tin "result (1)" và
  "result (2)").
- Xếp hạng: **blocker** (không ship khi chưa sửa) · **should** (sửa trong 2.7.0 nếu bản sửa giữ được nhỏ) ·
  **can wait** (backlog 2.8.0).

## 1. Kết quả tổng quát

Năm epic ghép lại không phá nhau ở các điểm đã thử, trừ ba chỗ nhỏ (R8, R9 và các mục can wait). Phần phải sửa trước
khi ship chủ yếu nằm ở code có từ trước 2.7.0, tìm thấy khi rà mọi mount trong `apps/cms/src/index.ts`.

Đã thử và **giữ được** (không cần việc gì):

| Chỗ giao | Cách thử | Kết quả |
|---|---|---|
| Scoped key × mọi route mới | 809 cặp method × path của app thật, so scoped key với site key thường, cờ bật và tắt; 119 MCP tool; 28 skill gửi làm goal | Allow-list; không route hay tool nào của epic khác mở thêm cho scoped key. D12 đúng trên mọi route |
| Approval hết hạn × run đang chờ | sweep rồi đọc `GET /agent/runs/:id/result` bằng admin và scoped key; huỷ rồi duyệt; TTL `null` rồi đặt lại | Kết quả parse đúng `runResultV1Schema`, `stopReason: approval_expired`; không chạy hai lần; approval cũ không hết hạn |
| Catalog × settings/import/restore | sáu đường ghi, API key, rollback sau import | Cờ `humanOnly` không bật được nếu không có người; rollback sau import trả `409 ROLLBACK_CONFLICT`; thay đổi có hiệu lực ngay |
| Mail của flow × mail của form | đọc và chạy | Hai ngân sách tách nhau; một submission tối đa một thông báo cộng một lần gửi mỗi node `mail` |
| PII của form vào flow | đọc `flow_runs.input` sau khi chạy | Đã che (`[masked]`) |
| Xoá, SAR, RLS trên bảng mới | xoá user và site có dòng ở mọi bảng mới; kết nối `NOBYPASSRLS` hai site | Cascade đủ bảy bảng; cô lập hai site giữ; `flow_mail_sends` chỉ giữ số đếm và hash |
| Migration `0094`–`0097` | database 2.6 đã có 300 000 goal và run, 501 API key, flow, approval đang chờ | 2,6 giây; chạy lại không làm gì; `rls-policies.sql` áp hai lần sạch |
| Mọi cờ mới tắt | 11 feature trong catalog, route forms, MCP tool | Không đổi hành vi ngoài những gì CHANGELOG đã ghi |
| Bản vá quyền của extension tool (E02) | đọc mọi nơi dựng harness | Đủ ở mọi harness có thể thả một approval; còn lại đúng ca của B354 |

Chưa kiểm: runtime Cloudflare Workers thật, Studio trong trình duyệt, transport mail thật, GraphQL trong phép quét route.

## 2. Yêu cầu

### Blocker

**R1 — Editorial theo quyền của người gọi.** Mọi route dưới `/api/v1/editorial` chỉ làm việc trên item mà người gọi có
quyền tương ứng theo collection, row rule và field rule mà `ItemService` đang dùng.
1. Gửi review cần quyền `update` trên item đó.
2. Duyệt hoặc từ chối cần quyền `update` trên item đó và một user đăng nhập LumiBase; API key và phiên impersonation
   nhận `403`.
3. Hàng đợi review chỉ trả review của item mà người gọi đọc được.
4. Principal của realm `frontend` và user không có Studio access bị từ chối tường minh (`403 APP_ACCESS_DENIED`); không
   dùng path prefix, để API key có `update` vẫn gửi review được.
5. Chuyển trạng thái nào đổi `items.status` còn cần quyền ghi field `status`, như một lần cập nhật item thường.

**R2 — Releases theo quyền trên từng item.** Một release là một lần ghi vào mọi item trong nó.
1. Thêm item vào release cần quyền `update` trên item đó.
2. Tạo, sửa, đặt lịch, xoá release cần quyền `update` trên mọi item đang có trong release.
3. Đọc release chỉ liệt kê item người gọi đọc được; release không có item nào đọc được và không do người gọi tạo trả `404`.
   Release rỗng chỉ người tạo và site admin thấy. Là người tạo release không cho thêm quyền nào trên item.
4. Publish theo lịch chạy với quyền hiện tại của principal đã đặt lịch (user hoặc API key), kiểm tại lúc publish. Không
   có principal hoặc không còn quyền: không publish, release thành `failed` kèm lý do. Release đặt lịch từ trước khi nâng
   cấp không ghi principal nên thành `failed` kèm lý do và đặt lịch lại được.
5. Token của realm `frontend` nhận `403`; API key vẫn dùng được theo đúng quyền của nó.
6. Vì release đặt `targetStatus`, quyền trên item ở các mục trên gồm cả quyền ghi field `status`.

**R3 — Health probe chỉ đọc.** `GET /health` và `/health/ready` vẫn phát hiện queue chết nhưng không ghi job nào.
Dữ liệu probe cũ được dọn một lần.

### Should

**R4 — Thống kê pageview.** `GET /api/v1/pageviews/stats` chỉ cho site admin; khoảng ngày tối đa 366 ngày (`400
INVALID_QUERY` nếu hơn). Không thêm endpoint.

**R5 — Push.** `/api/v1/push/*` chỉ cho user có Studio access; `POST /push/test` chỉ cho site admin.

**R6 — Translations.** Các route ghi của `/api/v1/translations` (tạo, sửa, xoá, bulk, import) chỉ cho site admin. Đọc
giữ nguyên.

**R7 — Utils.** `/api/v1/utils/render-template` và `/utils/revalidate` chạy sau chuỗi middleware xác thực của `api`;
`revalidate` chỉ cho site admin và phải chạy được (hiện trả `500` trong phép thử của tôi).

**R8 — Flow do form kích hoạt chạy một lần.** Một job `flow:event` của form submission được giao lại không chạy flow lần
hai và không gửi mail lần hai, như CHANGELOG 2.7.0 đã hứa cho mọi job. Code mới của 2.7.0.

**R9 — Hạn duyệt không đổi qua import/restore bởi phiên không phải người của LumiBase.** `agentApprovals` trong
`POST /config/import` và `POST /admin/restore` theo cùng luật với `PUT /agent/approvals/policy` và `POST /settings`
(`isLocalHumanDecider`); nếu không thì giữ giá trị của site và trả cảnh báo `SETTING_HUMAN_ONLY_FIELD`. Code mới của 2.7.0.

**R10 — Email khôi phục admin path (#1346).** Khi có kênh email, `POST /api/v1/admin/security/forgot-path` gửi thật;
phản hồi vẫn là `200` chung. Nếu bản sửa vượt cỡ nêu ở `tasks.md` thì chuyển backlog B409.

**R11 — Docs và CHANGELOG nói đúng.** Mục Security của CHANGELOG bảo người vận hành nâng cấp, nêu rằng không có
backport, và **không** mô tả cách khai thác bản cũ. Upgrade note cho R1–R7. Ba câu docs cho các mục can wait có ảnh
hưởng tới người vận hành (§3: B400, B401, B402, B403).

**R12 — Ba skill thành human-only (B352).** `triggerDeployment`, `deleteFlow`, `deleteWebhook`.
1. Không chạy khi chưa có approval, ở mọi mức autonomy.
2. Chỉ user đăng nhập LumiBase duyệt được; API key, OAuth token, agent reviewer, webhook chat chung và phiên
   impersonation nhận `403 HUMAN_APPROVAL_REQUIRED`. Approval đang chờ từ trước khi nâng cấp theo cùng luật.
3. `GET /agent/tools` và `tools/list` trả `humanOnly: true` cho cả ba.
4. `runFlow`, `promoteExperimentWinner`, `applyThemeOverrides` không đổi.

**R13 — Key đã thu hồi không xoay được (B353).**
1. `POST /api-keys/:id/rotate` và skill `rotateApiKey` trên key đã thu hồi trả `409 API_KEY_REVOKED`.
2. Sau lần gọi bị từ chối: `revoked_at`, token hash và prefix không đổi; không có dòng audit `api_key_rotated`.
3. Đúng cho key thường, publishable, scoped và key tổ chức.
4. Thu hồi và xoay cùng một key chạy song song: kết quả cuối luôn là key đã thu hồi, không có token mới nào dùng được.
5. Xoay key chưa thu hồi, kể cả key đã hết hạn, chạy như trước.
6. Scoped key đã xoay rồi bị thu hồi không đọc lại được lịch sử run của scope bằng bất kỳ token nào của nó.

**R14 — Extension tool đã duyệt khi bên yêu cầu không có principal (B354).**
1. Lời gọi chạy không có quyền đọc hay ghi item nào; handler thử truy cập item thì bị từ chối.
2. Không còn đường nào lấy quyền của request duyệt làm giá trị dự phòng.
3. Bên yêu cầu có principal: handler chạy với quyền của bên yêu cầu, như hôm nay.
4. Tool không chạm item vẫn chạy được trong ca không có principal.

**R15 — Mọi cửa đổi trạng thái hay lịch theo cùng luật (quality H1).** Luật của R1 và R2 (quyền trên item, quyền ghi
field `status`, cổng editorial) đúng trên mọi đường đổi `items.status`, trạng thái editorial hoặc lịch publish, không chỉ
các route REST của editorial và releases:
1. mutation GraphQL trên item;
2. ghi hàng loạt (`bulk`) và `PUT` thay thế;
3. promote một content version;
4. restore và revert một revision;
5. `publishAt`/`unpublishAt` của item và sweep của chúng;
6. skill của agent dựng trên các đường trên.
Mỗi cửa có một test với principal có `update` nhưng không ghi được `status`, và một test với item chưa được duyệt trong
collection bật editorial workflow.

**R16 — Release không đi vòng qua duyệt editorial (quality H2).** Trong collection bật editorial workflow, release
không publish item chưa ở trạng thái được duyệt: publish thủ công và theo lịch, `all_or_nothing` (không publish item nào)
và `best_effort` (publish phần còn lại, nêu tên item bị chặn và lý do).

**R17 — Hai loại principal đặt lịch (quality H3).** Có ca đã chạy cho: API key bị thu hồi sau khi đặt lịch (không
publish, lý do ghi trên release); user mất quyền trên một trong ba item (`all_or_nothing`: không item nào;
`best_effort`: hai item, item thứ ba được nêu tên); user bị xoá khỏi site.

### Can wait (backlog 2.8.0, không chặn)

Xem `tasks.md` §C. Không mục nào làm lộ dữ liệu hay cho ghi trái quyền.

## 3. Issue đang mở

| Issue | Kết luận | Bằng chứng |
|---|---|---|
| #1252 (1) anomaly lock | **đã sửa** với end user của pool riêng của site: trả `401 INVALID_CREDENTIALS` như sai mật khẩu | đọc `routes/auth.ts` (nhánh `pool.poolId !== DEFAULT_IDENTITY_POOL_ID`); chưa đo thời gian phản hồi |
| #1252 (2) Redis lúc đang kết nối | **đã sửa một phần**: `RedisCacheProvider` xếp hàng đúng (4 test xanh); `RedisRateLimiter` dùng chung client thì 19/20 lời gọi đầu tiên đồng thời bị từ chối | test tạm trên Redis thật. Cửa sổ là lúc process vừa khởi động. Can wait → B405 |
| #1252 (3) test nhạy `LUMIBASE_ENV` | **thật**, chỉ là test: `mcp-oauth-hosted-client.e2e` đỏ 4/5 khi `LUMIBASE_ENV=development`, còn `golden-path.e2e` lại cần đúng giá trị đó | chạy hai lần với hai env. CI đặt env theo job nên xanh. Can wait → B406 |
| #1317 thứ tự Change Feed | **đã sửa** cho một người gọi: route `/settings` và `ConfigService` chờ publish xong | 4 lượt × 8 lần ghi liên tiếp qua REST và qua skill: đúng thứ tự. Hai request đồng thời vẫn có thể xen nhau (giới hạn đã nêu trong issue, phương án 1) |
| #1346 email khôi phục | **thật** | test tạm: sender cấu hình rồi vẫn ghi log "skipping delivery". R10 |

## 4. Quyết định của chủ repo

> **Đã quyết 2026-12-25:** chủ repo chọn đề xuất ở cả ba mục; cả ba vào 2.7.0 và là yêu cầu R12–R14 ở §2 (T14–T16). Phần phương án dưới
> đây giữ lại làm hồ sơ.
>
> - **R12 (B352):** `triggerDeployment`, `deleteFlow`, `deleteWebhook` thành human-only.
> - **R13 (B353):** xoay một API key đã thu hồi trả `409 API_KEY_REVOKED`, ở REST và ở skill.
> - **R14 (B354):** lời gọi extension tool đã duyệt mà bên yêu cầu không có principal chạy **không có quyền truy cập
>   item nào**. Từ chối hẳn và việc nạp lại bundle để 2.8.0.

**B352 — có thêm skill nào vào nhóm chỉ-người-duyệt không** (`runFlow`, `triggerDeployment`,
`promoteExperimentWinner`, `applyThemeOverrides`, `deleteWebhook`, `deleteFlow`).
- Phương án: (a) giữ nguyên; (b) thêm cả sáu; (c) chỉ thêm những skill có tác động ra ngoài hoặc không đảo được:
  `triggerDeployment`, `deleteFlow`, `deleteWebhook`.
- Hỏng gì: automation đang duyệt các skill này bằng API key, OAuth token hoặc agent reviewer sẽ nhận
  `403 HUMAN_APPROVAL_REQUIRED`; agent có grant L3/L4 không còn tự chạy `runFlow`, tức mọi lịch tự động dựa vào agent
  chạy flow phải có người bấm.
- Đề xuất: (c). `runFlow` đã bị chặn bởi cờ `flows.mail`, danh sách người nhận và ngân sách; hai skill còn lại đảo được.

**B353 — xoay một API key đã thu hồi làm key hoạt động lại.**
- Phương án: (a) giữ; (b) `409 API_KEY_REVOKED` ở cả REST và skill; muốn dùng lại thì tạo key mới.
- Hỏng gì với (b): quy trình nào dùng "rotate" như nút mở lại key sẽ phải tạo key mới và gắn lại role, policy.
- Đề xuất: (b). Thu hồi nên là điểm cuối; hiện một dòng audit `api_key_revoked` không còn đúng sau một lần rotate, và
  với scoped key thì key lấy lại cả lịch sử run của scope.

**B354 — ngữ cảnh quyền của lời gọi đã duyệt khi bên yêu cầu không có principal; loader của extension dùng giá trị dự phòng.**
- Phương án: (a) giữ: job không principal chạy với quyền hệ thống, extension nhận quyền của request duyệt; (b) từ chối
  thực thi (`APPROVAL_PROVENANCE_MISSING`) khi không dựng được ngữ cảnh của bên yêu cầu; (c) chạy extension không có
  quyền đọc/ghi item nào trong ca đó.
- Hỏng gì với (b): approval do reconciler và job nền không có user tạo ra cho extension tool sẽ không duyệt được nữa
  cho tới khi job mang principal; (c) chỉ làm hỏng extension tool cần đọc item trong đúng ca đó.
- Đề xuất: (c) cho 2.7.0 vì nhỏ và đóng kín mặc định; (b) cùng việc nạp lại bundle ở mỗi lời gọi để 2.8.0. Rủi ro
  hiện tại thấp: bên yêu cầu trong ca này vốn chạy với quyền hệ thống, và người duyệt phải là admin đăng nhập.

## 5. Quyết định của điều phối sau khi có kết quả (2026-12-25)

| # | Quyết định |
|---|---|
| H1 | R1–R7 và R3 đều vào 2.7.0. Các route đọc cấu hình trả `200` cho end user là dòng backlog B407 cho 2.8.0 |
| H2 | Chuyển trạng thái đổi `items.status` cần thêm quyền ghi field `status` (R1.5, R2.6) |
| H3 | Publish theo lịch dùng quyền hiện tại của principal đã đặt lịch, kiểm lúc publish (R2.4). Migration `0098` trên `lumibase_releases`: `created_by_principal`, `scheduled_by_principal`, jsonb nullable, không backfill. Release đặt lịch từ trước khi nâng cấp thành `failed` kèm lý do, đặt lịch lại được |
| H4 | Editorial và releases: không path prefix; từ chối tường minh principal `frontend` và user không có Studio access; API key giữ đường theo quyền (key có `update` gửi review được; chỉ người đăng nhập duyệt hoặc từ chối). `pageviews/stats`: site admin |
| H7 | `submit-review` chỉ cần `update`. Quyền ghi `status` cần cho mọi chuyển trạng thái đổi `items.status`, cho release, và cho `publishAt`/`unpublishAt` của item nếu implementer tái hiện được chỗ thiếu. Nếu một lần duyệt dẫn tới publish mà không qua phép kiểm nào nữa thì duyệt cũng cần quyền `status` |
| H8 | Release rỗng: người tạo và site admin thấy; là người tạo không cho quyền trên item |
| H5 | Push: subscription đã lưu của user không có Studio access bị lọc lúc gửi |
| H6 | Phép quét route thành test CI thường trực có allow-list kèm lý do |

`/test-auth`: đã kiểm, route trả `404` khi `LUMIBASE_ENV` hoặc `NODE_ENV` là `production` (`routes/test-auth.ts`). Bản
triển khai không đặt biến nào trong hai biến đó vẫn phục vụ trang này; ghi vào B407.

## 6. Từ phiên quality (2026-12-25)

`.kiro/specs/v2.7.0-portfolio/quality-review.md` (nhánh `claude/v270-quality-catalog`), các mục của E21 đã được điều phối
nhận vào 2.7.0: H1 → R15, H2 → R16, H3 → R17, H4 → T12 (thêm principal và request thứ hai), H8 → R12–R14 viết thành yêu
cầu. H5, H6 là ca test bổ sung trong `tasks.md` (T3, T4, T8, T15). H7 (trạng thái Studio) chờ 2.8.0.
