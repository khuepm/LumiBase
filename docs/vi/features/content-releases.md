---
version: 3
lastUpdated: 2026-12-25T07:52:26.045Z
sourceLang: en
translatedFrom: en
sourceHash: 7522a98f3c07fcf1
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T08:02:24.495Z
codeVerifiedHash: 7522a98f3c07fcf1
codeVerifiedClaims: 4
---

# Content Releases

Một **Release** tập hợp các revision item cụ thể trên nhiều collection vào một
bundle có tên, để xuất bản tất cả cùng một lúc — thủ công, hoặc theo lịch cho một ngày/giờ. Điều này
phản chiếu Directus Releases, được xây trên mô hình items/revisions hiện có của LumiBase
và queue content-scheduler.

## Vòng đời

1. **Tạo** một release (`POST /api/v1/releases`). Không có `publishAt` thì nó bắt đầu ở
   `draft`; với một `publishAt` trong tương lai thì nó bắt đầu ở `scheduled`.
2. **Thêm item trên nhiều collection** (`PATCH …` với `addItems`). Mỗi mục là
   `{ collection, itemId, targetStatus?, revisionId? }`. Ghim `revisionId` để
   nắm bắt một phiên bản *cụ thể* của item; bỏ qua nó để xuất bản trạng thái live
   của item tại thời điểm xuất bản.
3. **Xuất bản** — hoặc ngay bây giờ (`POST /api/v1/releases/:id/publish`) hoặc
   tự động khi một release theo lịch đến hạn (được xử lý bởi tick
   `content-scheduler` dùng chung).
4. Mỗi item nhận một **kết quả theo từng item** (`published` | `skipped` | `failed`),
   và release kết thúc ở `published`, `partially_failed`, hoặc `failed`.

## Ai dùng được release

Release là một lần ghi vào mọi item trong nó, nên quyền trên item quyết định:

- **Thêm một item** cần quyền `update` trên item đó, gồm cả trường `status`, và
  trên các trường của revision được ghim khi có `revisionId`.
- **Sửa, lên lịch, xuất bản hoặc xóa** một release cần quyền đó trên mọi item
  trong release. Xuất bản còn cần `read`.
- **Đọc và kiểm tra** bỏ qua các item bạn không được đọc. Release không có item
  nào bạn được đọc sẽ trả `404`, trừ khi nó rỗng và do bạn tạo.
- **Site admin** thấy và xóa được mọi release.

Người dùng cần có quyền truy cập Studio. API key hoạt động theo quyền của chính
nó. Phiên của người dùng cuối của site bị từ chối.

## Tính nguyên tử (Atomicity)

- **`all_or_nothing`** (mặc định): một lượt pre-flight kiểm tra mọi item đều
  xuất bản được (tồn tại, chưa bị xóa, cổng biên tập có thể thỏa mãn). Nếu bất kỳ item nào bị
  chặn, **không có gì** được xuất bản và release được đánh dấu `failed` kèm một
  lý do.
- **`best_effort`**: mỗi item xuất bản độc lập; release ghi lại một
  kết quả theo từng item và kết thúc ở `partially_failed` nếu một số item thất bại.

> **Phạm vi của "nguyên tử".** Tính nguyên tử được đảm bảo ở mức quyết định
> ứng dụng/xuất bản — việc xuất bản ủy quyền cho cùng đường dẫn cập nhật item được dùng bởi một
> chỉnh sửa bình thường (cổng biên tập, validate, phân quyền, hook, lập chỉ mục search).
> Việc revalidate cache/CDN diễn ra theo kiểu best-effort sau khi xuất bản và không được
> rollback.

## Lập lịch

Một release `scheduled` với `publishAt` đến hạn được xuất bản bởi `sweepDueReleases`
trên tick scheduler dùng chung. Lượt sweep là **idempotent** (một release đã xuất bản
không bao giờ bị xuất bản lại) và tôn trọng một `maintenanceWindow` tùy chọn
(`{ windows: [{ dow, start, end }] }`, UTC) — một release đến hạn nằm ngoài cửa sổ của nó
sẽ chờ tick trong-cửa-sổ tiếp theo.

Release đã lên lịch được xuất bản với quyền mà người hoặc API key đã lên lịch
đang có **tại thời điểm xuất bản**. Đặt `publishAt`, hoặc đổi các item của một
release đã lên lịch, sẽ ghi nhận bạn là người lên lịch. Nếu người hoặc key đó đã
rời site, bị vô hiệu hóa hay thu hồi, hoặc mất quyền truy cập Studio, release
chuyển sang `failed` và không item nào được xuất bản; `statusReason` cho biết lý
do, và Studio hiển thị nó trên release. Nếu chỉ thiếu quyền trên một item, item
đó thất bại với `FORBIDDEN`. Đặt `publishAt` mới để lên lịch lại một release đã
thất bại. Release được lên lịch qua một ứng dụng mà một người đã kết nối bằng OAuth
được ghi nhận cho người đó và xuất bản với toàn bộ quyền của họ.

Các release lên lịch trước phiên bản 2.7.0 không có người lên lịch được ghi nhận.
Khi đến hạn, chúng chuyển sang `failed` với `SCHEDULER_UNKNOWN`: hãy lên lịch lại.

## Cổng biên tập

Xuất bản một item lên `published` trên một collection có `editorialWorkflow` vẫn
đòi hỏi item đó được phê duyệt. Một release không bỏ qua khâu review — nó
xuất bản nội dung đã được phê duyệt cùng nhau. Các item chưa sẵn sàng hiện ra dưới dạng
`EDITORIAL_GATE_REQUIRED`.

## Giới hạn (v1)

- **Không có rollback cấp release.** Xóa một release loại bỏ bundle, không phải
  nội dung đã xuất bản. Lịch sử revision theo từng item vẫn còn, nên việc revert thủ công theo từng item
  vẫn khả dụng.
- **Race late-binding.** Một `release_item` không có `revisionId` xuất bản
  trạng thái live của item *tại thời điểm xuất bản* — nếu item bị chỉnh sửa giữa lúc thêm nó
  và một lần xuất bản theo lịch, chỉnh sửa sau sẽ được đưa lên. Ghim một `revisionId` trên các
  release theo lịch khi bạn cần một snapshot chính xác.
- **Chỉ con người/theo lịch.** Việc xuất bản được khởi tạo bởi một người hoặc một lịch mà một
  người đã đặt — không phải một agent skill — nên nó không đi qua `ai_approvals`.
