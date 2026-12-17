# Issue Tracker Template — Testcase thủ công

Bộ testcase để kiểm thủ công template `issue-tracker` trên Studio. Cột **Trạng thái** cho biết testcase chạy được ngay trên bản hiện tại (v2.5.0, Backend Templates v1) hay phải chờ một work item trong [tasks.md](tasks.md).

Ký hiệu: **Sẵn sàng** = chạy được hôm nay · **Tự động** = đã có bước tương ứng trong `ui-test/` (mã `UI-xx`, kết quả ở [ui-test-run.md](ui-test-run.md)) · **Chờ ITxx** = tính năng chưa có.

## Chuẩn bị

1. Một bản LumiBase mới (PostgreSQL + Redis), đã chạy xong bước setup, đăng nhập bằng tài khoản admin của site.
2. File `examples/issue-tracker.template.json` trong thư mục spec này.
3. Một site đích chưa có collection nào trùng tên (xem danh sách 14 collection trong requirements.md).
4. Để kiểm phân quyền: thêm một tài khoản thành viên thường (không phải admin).

Lưu ý: kết quả mong đợi của các testcase xóa (B06, D12, H03, H05) viết theo `onDelete` khai báo trong template và chưa được chạy thử; các số đếm theo sprint, epic, phiên bản và cột bảng tính từ gói dữ liệu mẫu `demo`.

## A. Nhập và cài template

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| A01 | Data model → Backend templates → dán nội dung file JSON vào ô Template JSON → **Import as draft** | Báo "Imported as a draft."; danh mục có dòng `issue-tracker`, nguồn là site này | Sẵn sàng · Tự động UI-02 |
| A02 | Bấm **Publish draft** trên dòng `issue-tracker` | Cột Published versions hiện `0.1.0` | Sẵn sàng · Tự động UI-03 |
| A03 | Mục Install: chọn template, chọn site đích, **không** bật dữ liệu mẫu → **Preview** | 14 collection, 73 field, 23 relation, 0 bản ghi mẫu, không có xung đột | Sẵn sàng · Tự động UI-04 |
| A04 | Sau khi Preview, bật ô "Also install demo content" | Bản xem trước bị đánh dấu cũ, nút **Install** bị khóa cho tới khi Preview lại | Sẵn sàng · Tự động UI-05 |
| A05 | Preview lại với gói `demo` → **Install** | Báo "Installed in <site>", 14 collection, 42 bản ghi mẫu; có nút "Open <collection>" cho từng collection | Sẵn sàng · Tự động UI-06 |
| A06 | Cài lại đúng template đó vào cùng site, không đặt tiền tố → Preview | Báo các collection đã tồn tại, gợi ý chọn tiền tố; không ghi gì vào site | Sẵn sàng · Tự động UI-07 |
| A07 | Cài lại với tiền tố `t2_`, không dữ liệu mẫu | Cài thành công 14 collection tên `t2_...`, 0 bản ghi; 14 collection cũ không đổi | Sẵn sàng · Tự động (03-prefix) |
| A08 | Sau A07, mở form tạo mới của `t2_issues`, bấm ô chọn Project | Danh sách phải lấy từ `t2_projects` | **Lỗi đã biết D3**: ô chọn trỏ về `projects` |
| A09 | Bấm **Install** hai lần liên tiếp thật nhanh | Chỉ có một lần cài; không có collection trùng | Sẵn sàng |
| A10 | Tải lại trang giữa lúc đang cài, rồi bấm **Resume** | Tiếp tục đúng lần cài cũ, không tạo lần cài thứ hai | Sẵn sàng |
| A11 | Chờ quá 15 phút sau Preview rồi mới bấm Install | Bị từ chối vì bản xem trước hết hạn; phải Preview lại | Sẵn sàng |
| A12 | Đăng nhập bằng tài khoản thành viên thường, mở Backend templates | Không cài được, không thấy danh mục riêng của site | Sẵn sàng |
| A13 | Sửa file JSON cho sai (xóa collection `statuses`) rồi Import | Bị từ chối, thông báo chỉ ra relation trỏ tới collection không tồn tại | Sẵn sàng |
| A14 | Export bản 0.1.0 ra file, so với file gốc | Cùng nội dung; không chứa id, site id hay bí mật | Sẵn sàng |

## B. Trang 1 — Dự án

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| B01 | Content → projects | Có 1 dự án "Demo project", mã `DEMO`, cột lead hiện "Ana Example" | Sẵn sàng · Tự động UI-08 |
| B02 | Tạo dự án mới: tên, mã `OPS`, chọn lead | Lưu được; xuất hiện trong danh sách | Sẵn sàng |
| B03 | Tạo dự án thứ hai cũng mã `OPS` | Bị từ chối: mã phải duy nhất | Sẵn sàng |
| B04 | Tạo dự án không nhập tên | Bị từ chối: thiếu trường bắt buộc | Sẵn sàng |
| B05 | Đổi state sang Archived, lưu, tải lại | Giá trị được giữ | Sẵn sàng |
| B06 | Xóa dự án đang có issue | Bị từ chối (issue giữ quan hệ kiểu restrict); dự án và issue còn nguyên | Sẵn sàng |

## C. Trang 2 — Backlog

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| C01 | Content → issues | 8 issue `DEMO-1`…`DEMO-8`; cột project và issue_type hiện tên, không hiện id | Sẵn sàng · Tự động UI-08, UI-09 |
| C02 | Bấm tiêu đề cột `key` | Danh sách sắp theo mã; bấm lần nữa thì đảo chiều | Sẵn sàng · Tự động UI-10 |
| C03 | Filters → lọc `summary` chứa "Search" | Chỉ còn các issue có "Search" trong tóm tắt | Sẵn sàng |
| C04 | Lọc theo sprint = "Sprint 2" | Còn 4 issue (DEMO-3, 4, 5, 8) | Sẵn sàng |
| C05 | Lọc issue chưa gán sprint | Còn DEMO-6, DEMO-7 | Sẵn sàng |
| C06 | Mở DEMO-6, chọn sprint "Sprint 2", lưu | Issue vào sprint; C04 giờ cho 5 issue | Sẵn sàng |
| C07 | Kéo thả một dòng để đổi thứ tự ưu tiên | Thứ tự mới được lưu vào `rank` và giữ sau khi tải lại | Chờ IT04 |
| C08 | Cột trạng thái của issue trong danh sách | Hiện trạng thái công việc (To do, Done…) | **Lỗi đã biết D4** nếu đặt tên field là `status`; template dùng `workflow_status` để tránh |

## D. Trang 3 — Chi tiết issue

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| D01 | Mở DEMO-4 | Form hiện đủ trường; các ô quan hệ hiện tên ("In review", "Ana Example") | **Lỗi đã biết D1** · Tự động UI-11 (đang lỗi): ô chỉ hiện 8 ký tự đầu của id cho tới khi bấm mở |
| D02 | Sửa summary, lưu, tải lại | Giữ giá trị mới | Sẵn sàng · Tự động UI-12 |
| D03 | Đổi trạng thái In review → Done bằng ô chọn, lưu, tải lại | Giữ trạng thái mới | Sẵn sàng · Tự động UI-13 |
| D04 | Tab Revisions | Liệt kê các lần sửa ở D02, D03 | Sẵn sàng · Tự động UI-14 |
| D05 | Tạo issue mới `DEMO-9`: nhập key, summary, chọn project, loại, trạng thái | Tạo được; danh sách có 9 issue | Sẵn sàng · Tự động UI-15 |
| D06 | Tạo issue thứ hai cũng key `DEMO-9` | Bị từ chối, báo key phải duy nhất; vẫn ở form | Sẵn sàng · Tự động UI-16 |
| D07 | Tạo issue chỉ nhập key | Bị từ chối vì thiếu trường bắt buộc | Sẵn sàng · Tự động UI-17 |
| D08 | Tạo issue con: loại Sub-task, parent = DEMO-4 | Lưu được; DEMO-8 mẫu cũng có parent DEMO-4 | Sẵn sàng |
| D09 | Content → comments → tạo bình luận cho DEMO-4 | Lưu được; lọc comments theo issue thấy bình luận mới | Sẵn sàng |
| D10 | Content → issue_links → tạo liên kết "blocks" giữa hai issue | Lưu được | Sẵn sàng |
| D11 | Trên form của DEMO-4 thấy ngay danh sách issue con, bình luận, liên kết | Có ba danh sách liên quan ngay trên form | Chờ IT05 |
| D12 | Xóa DEMO-4 | Bình luận, nhãn và liên kết của nó bị xóa theo (cascade); DEMO-8 mất parent | Sẵn sàng |
| D13 | Tên trường trên form | Hiện nhãn dễ đọc ("Status") | **Lỗi đã biết D5**: form hiện tên kỹ thuật `workflow_status` |
| D14 | Mã issue tự tăng theo dự án khi tạo mới | Không phải gõ tay | Chờ IT06 |

## E. Trang 4 — Bảng Kanban

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| E01 | Mở issues ở dạng bảng | 4 cột theo `statuses` đúng thứ tự `sort`: To do, In progress, In review, Done | Chờ IT03 |
| E02 | Đếm thẻ từng cột với dữ liệu mẫu | To do 4, In progress 1, In review 1, Done 2 | Chờ IT03 |
| E03 | Kéo DEMO-5 từ To do sang In progress | Thẻ đổi cột; mở issue thấy `workflow_status` = In progress | Chờ IT03 |
| E04 | Tài khoản không có quyền sửa kéo một thẻ | Thẻ quay về cột cũ, có thông báo lý do | Chờ IT03 |
| E05 | Lọc bảng theo sprint, theo người nhận | Chỉ còn thẻ phù hợp | Chờ IT03 |
| E06 | Thêm một trạng thái mới trong `statuses` | Bảng có thêm cột, không cần cấu hình lại | Chờ IT03 |
| E07 | Bật quy tắc chuyển trạng thái, kéo To do → Done khi không được phép | Bị từ chối ở máy chủ, thẻ quay về | Chờ IT06 |

## F. Trang 5–7 — Sprint, Epic, Phiên bản

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| F01 | Content → sprints | 2 sprint: "Sprint 1" (closed), "Sprint 2" (active) | Sẵn sàng · Tự động UI-08 |
| F02 | Tạo "Sprint 3" state Future, có ngày bắt đầu/kết thúc | Lưu được | Sẵn sàng |
| F03 | Bấm **Start sprint** / **Complete sprint** | State đổi, ghi `completed_at`; issue chưa xong được hỏi chuyển đi đâu | Chờ IT06 |
| F04 | Content → epics | 2 epic: Onboarding (in progress), Search (to do) | Sẵn sàng · Tự động UI-08 |
| F05 | Lọc issues theo epic = Search | Còn DEMO-3, 4, 5, 6 | Sẵn sàng |
| F06 | Tiến độ epic (số issue xong / tổng) | Onboarding 2/2, Search 0/4 | Chờ IT06 |
| F07 | Content → versions | "1.0" released, "1.1" unreleased | Sẵn sàng · Tự động UI-08 |
| F08 | Lọc issues theo fix_version = 1.0 | Còn DEMO-1, DEMO-2 | Sẵn sàng |
| F09 | Đổi "1.1" sang Released và nhập ngày phát hành | Lưu được | Sẵn sàng |

## G. Trang 8–9 — Bộ lọc đã lưu, Bảng điều khiển

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| G01 | Ở issues, đặt bộ lọc rồi lưu thành bookmark "Sprint hiện tại" | Bookmark xuất hiện trong bộ chọn view và áp lại đúng bộ lọc | Sẵn sàng |
| G02 | Ngay sau khi cài template đã có sẵn "My issues", "Open", "Current sprint" | Ba bộ lọc có sẵn, không phải tạo tay | Chờ IT02 |
| G03 | Insights → tạo panel đếm issue theo trạng thái | Panel hiện đúng số | Sẵn sàng (tạo tay) |
| G04 | Ngay sau khi cài đã có bảng điều khiển: theo trạng thái, theo người, tiến độ sprint | Có sẵn, số khớp dữ liệu mẫu | Chờ IT02 |

## H. Trang 10 — Quản trị

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| H01 | Mở issue_types, statuses, priorities, labels, components | Lần lượt 4, 4, 4, 2, 2 bản ghi | Sẵn sàng · Tự động UI-08 |
| H02 | Thêm trạng thái "Blocked" (category In progress) | Chọn được trong ô trạng thái của issue | Sẵn sàng |
| H03 | Xóa trạng thái đang được issue dùng | Bị từ chối (restrict) | Sẵn sàng |
| H04 | Thêm loại issue trùng `key` | Bị từ chối: key duy nhất | Sẵn sàng |
| H05 | Xóa một nhãn đang gắn vào issue | Nhãn bị xóa, dòng `issue_labels` tương ứng bị xóa theo; issue còn nguyên | Sẵn sàng |

## I. Marketplace

| ID | Bước | Kết quả mong đợi | Trạng thái |
|---|---|---|---|
| I01 | Mở marketplace, lọc theo loại "Template" | Chỉ hiện template, tách khỏi plugin | Chờ IT07 |
| I02 | Mở trang chi tiết `issue-tracker` | Hiện số collection/field/relation, gói dữ liệu mẫu, dải phiên bản CMS tương thích, digest | Chờ IT07 |
| I03 | Bộ lọc loại không có mục nào | Có trạng thái rỗng được thiết kế, không hiện dropdown trống (quy tắc UI số 10) | Chờ IT07 |
| I04 | Bấm "Add to workspace" | Template vào danh mục của site, Studio mở màn cài đặt đúng phiên bản và digest | Chờ IT08 |
| I05 | Tệp tải về bị sửa nội dung | Bị từ chối vì sai digest | Chờ IT08 |
| I06 | Template trả phí, chưa mua → tải | Bị chặn, dẫn tới bước mua | Chờ IT09 |
| I07 | Sau khi mua | Tải và cài được; site khác không có quyền thì không tải được | Chờ IT09 |

## Tổng hợp

| Nhóm | Số testcase | Sẵn sàng | Có lỗi đã biết | Chờ tính năng |
|---|---|---|---|---|
| A Cài template | 14 | 13 | 1 | 0 |
| B Dự án | 6 | 6 | 0 | 0 |
| C Backlog | 8 | 6 | 1 | 1 |
| D Chi tiết issue | 14 | 10 | 2 | 2 |
| E Bảng Kanban | 7 | 0 | 0 | 7 |
| F Sprint/Epic/Phiên bản | 9 | 7 | 0 | 2 |
| G Bộ lọc/Bảng điều khiển | 4 | 2 | 0 | 2 |
| H Quản trị | 5 | 5 | 0 | 0 |
| I Marketplace | 7 | 0 | 0 | 7 |
| **Tổng** | **74** | **49** | **4** | **21** |
