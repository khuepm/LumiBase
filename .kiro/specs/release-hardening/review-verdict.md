# Verdict — Release hardening (E21), phase 3

**Verdict: `accepted`** tại `ed3e3028` (nhánh `claude/v270-release-hardening`, 9 commit trên `ffe5799d`).
Người review: phiên research của E21. Ngày: 2026-12-25. Chi tiết về hành vi cũ của code đã phát hành được gửi điều phối
bằng tin nhắn, không ghi ở đây.

## Trình tự

1. Đọc toàn bộ diff code sản phẩm qua tin nhắn (chưa push), verdict vòng 1 `changes required`: M1 (phân loại người gọi
   là khách của site phải gồm cả publishable key), M2 (thiếu cửa GraphQL trong bảng các đường đổi trạng thái), S1 (sweep
   publish mà không kiểm lại release còn được đặt lịch bởi đúng principal). Cả ba đã sửa.
2. Đọc phần còn lại (T3–T16), năm mục bằng chứng, rồi chấp nhận trên cơ sở đọc; implementer push một lần.
3. Tự chạy trên commit đã push (bảng dưới). Verdict cuối dựa trên bước này.

## Đã chạy (Postgres 16 + Redis thật, trong container của tôi, tại `ed3e3028`)

| Việc | Kết quả |
|---|---|
| Ma trận quyền của phase 1 qua app thật, thêm site API key có role Administrator | Member không policy, end user, API key không policy: mọi thao tác ghi của editorial và releases bị từ chối, trạng thái item không đổi; không ai đặt lịch được cho item mình không ghi được; sweep publish 0. Scoped key có `update`: gửi review được, không duyệt được. Key Administrator: gửi review, tạo/thêm/publish release được, duyệt thì `403`. Admin đăng nhập: chạy như trước. `pageviews/stats`: `403` cho bốn principal không phải admin, `400` cho khoảng quá 366 ngày |
| 5 file test mới chính (`editorial-releases-access`, `publish-doors`, `route-authz-sweep`, `upgrade-from-2.6`, `content-workflow-caller`) | 126 pass, 60 giây |
| 21 file test đã đổi của T3–T16 | 355 pass |
| `packages/runtime` | 334 pass, 14 skip (không đặt `REDIS_URL`; đặt thì một test "Redis unavailable" đỏ vì Redis của tôi đang chạy) |
| **18 đột biến của tôi**, mỗi cái bỏ một phép kiểm rồi hoàn lại | **18/18 làm đỏ ít nhất một test**: phân loại end user; quyền `update` ở editorial; người quyết định; quyền khi thêm item; quyền lúc publish; scheduler không rõ; khung giờ publish; cổng editorial của scheduler; prefix `/push`; admin ở pageviews; admin ở `revalidate`; quyền ở translations; key đã thu hồi; quyền item của extension tool; hạn duyệt qua import; `dispatchId` của form; probe queue; lọc subscription lúc gửi |
| Toàn bộ suite CMS với database | 13 571 pass, 2 fail, 36 skip (1 032 file, 41 phút) |
| Hai test đỏ | `golden-path.e2e`: cần env riêng của nó, chạy lại với env đó thì xanh. `imports.db` "concurrent creates and starts": quá hạn 15 giây, **cũng đỏ trên `ffe5799d`** (không có E21), chạy hai lần; không phải của epic này |
| Allow-list của phép quét route | 863 route × 5 principal. Không có dòng nào cho `submit-review`, `approve`, `reject`, `pageviews/stats`, route ghi của translations, `utils/revalidate`, `push/test`. Editorial/releases chỉ có cho member và API key (trả danh sách rỗng, `404` hoặc release rỗng của chính họ) |
| Commit | 9 commit, author và committer `khuepm`, không dòng attribution |

## Yêu cầu → kết quả

R1–R17: đạt. Sai khác so với spec, đều đã được điều phối quyết:

- R6: route ghi của `/translations` dùng quyền `lumibase_translation_memory` thay cho "chỉ site admin"; nhãn Studio,
  docs hai ngôn ngữ và upgrade note nói quyền này gồm cả interface strings.
- R2.4: release đặt lịch từ trước khi nâng cấp thành `failed` (`SCHEDULER_UNKNOWN`) lúc đến hạn và đặt lịch lại được.
- Hàng đợi review vẫn trả id người gửi và người được giao, trên các review của item đọc được.
- Phiên của external issuer được quyết định review (cùng luật D19); phiên impersonation thì không.

## Không chặn, ghi nhận

| # | Điểm |
|---|---|
| N1 | Chưa có test cho: khởi động vẫn tiếp tục khi việc dọn queue probe cũ lỗi; `POST /push/test` từ đầu đến cuối; hai chi tiết Studio (nút Rotate bị khoá, câu từ chối trong hàng đợi review). Implementer đã tự nêu |
| N2 | Hai consumer song song trên cùng một job: có test cho job event, job của form chỉ test tuần tự. Cùng một cơ chế run id |
| N3 | Phiên OAuth uỷ quyền đặt lịch được ghi là user của nó, nên sweep dùng quyền hiện tại của user đó. Có giới hạn: mọi item đã được kiểm với phiên đặt lịch. Đã có câu trong docs; ghi backlog |
| N4 | `coedit-service.limits` (test đầu chạm hạn 180 giây) và `production.test` (path traversal): implementer báo đỏ trên cả `74cc5ce`; trong lượt chạy của tôi cả hai xanh |

## Chưa kiểm

- Runtime Cloudflare Workers thật (queue `ping`, cron sweep, giao lại job).
- Studio trong trình duyệt.
- Transport mail và Web Push thật.
- Typecheck, lint, test của các package khác và docs parity/verify: implementer báo sạch trên `6698b3e`; tôi không chạy lại.
- Nâng cấp cuốn chiếu có replica 2.6 còn chạy song song.
