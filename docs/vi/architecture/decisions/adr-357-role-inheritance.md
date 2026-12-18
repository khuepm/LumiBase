---
version: 1
lastUpdated: 2026-12-18T22:01:17.643Z
sourceLang: en
translatedFrom: en
sourceHash: b0a113172a053e2b
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-18T22:01:17.643Z
codeVerifiedHash: b0a113172a053e2b
codeVerifiedClaims: 8
---

# ADR-357: Kế thừa role qua `roles.parentId`

**Date:** 2026-12-19
**Status:** Accepted

## Bối cảnh

`roles.parentId` có trong schema từ migration RBAC đầu tiên. Permission evaluator chưa từng đọc cột này, còn `PresetService.roleChain()` thì có: view preset được kế thừa theo cây role, quyền thì không. Tài liệu có ghi rõ điều đó, nhưng một cột trông như kế thừa mà chỉ hoạt động một nửa là một cái bẫy. Operator dựng cây role rồi mặc định rằng nó chạy (#357).

Có hai kết cục chấp nhận được: hiện thực kế thừa trong evaluator, hoặc bỏ cột. Bỏ cột thì mất luôn kế thừa preset, một tính năng đã phát hành và đang được dùng. Vì vậy cột được giữ lại, và evaluator nay gán cho nó đúng một ý nghĩa.

## Quyết định

Một role kế thừa từ các role tổ tiên của nó. `PermissionService` phân giải chuỗi tổ tiên khi compile bundle.

### Cái gì được kế thừa

- **Permission row.** Thành viên của một role nhận permission row của mọi policy gắn vào các tổ tiên của role đó, cộng với của chính role. Kế thừa mang tính **cộng thêm**: role con không bao giờ mất một quyền vì role cha, và role con không gỡ được quyền của role cha. Mô hình quyền không có luật deny nên không có gì để ghi đè; các rule trên cùng `(collection, action)` được gộp bằng OR và danh sách field được hợp lại, giống hệt hai policy trên cùng một role.
- **Ràng buộc.** Policy được kế thừa giữ nguyên danh sách IP allow/deny và khoảng thời gian hiệu lực của nó: ngoài phạm vi đó nó không đóng góp gì. `enforceTfa` trên policy được kế thừa vẫn đòi phiên đã xác minh TFA. Kế thừa có thể siết chặt một principal, không bao giờ nới lỏng.
- **Thứ tự.** Policy được gộp từ tổ tiên xa nhất trước, tới tổ tiên gần hơn, rồi tới policy của chính principal theo `priority`. Với `presets` và `validation`, nơi policy sau ghi đè policy trước, policy của chính role vì thế thắng mọi tổ tiên. `priority` chỉ được so trong phạm vi một role, không so xuyên cây.

### Cái gì không được kế thừa

- **`adminAccess` và `appAccess`**, dù đến từ cột của role tổ tiên hay từ policy gắn vào tổ tiên. Admin bypass được kế thừa là một dạng leo thang đặc quyền: đặt một `parentId` là trao bypass cho mọi thành viên của role con. Quyền nâng cấp được gắn trực tiếp vào role, user hoặc API key. Không có cờ opt-in cho việc kế thừa quyền nâng cấp; gắn policy trực tiếp chính là opt-in.
- **Bất cứ thứ gì vào role `public`.** Request ẩn danh được phân giải về role này và mọi quyền trên nó được sàng lọc lúc gắn (chỉ đọc, không có cờ nâng cấp). Một role cha sẽ thêm những quyền chưa qua bước sàng lọc đó, nên role public không bao giờ kế thừa. Role public vẫn có thể làm cha.
- **Chiều xuống.** Role cha không nhận gì từ role con.
- **`$CURRENT_ROLES`.** Biến magic và `bundle.roles` liệt kê các role mà principal nắm trực tiếp. Tổ tiên được báo riêng trong `bundle.inheritedRoles`.

Mọi bước sàng lọc đọc cờ nâng cấp (publishable API key, role public, share link, role của end user thuộc pool, quyền vào Studio) tiếp tục hoạt động không đổi, vì các cờ mà chúng sàng lọc là những cờ duy nhất có hiệu lực.

### Các trường hợp lỗi đều fail-closed

| Điều kiện | Kết quả |
|---|---|
| Có chu trình ở bất kỳ đâu trong chuỗi | Role không kế thừa gì |
| Chuỗi sâu hơn 8 cấp (`ROLE_INHERITANCE_MAX_DEPTH`) | Role không kế thừa gì |
| `parentId` không trỏ tới role nào của site (role đã xoá, hoặc id của site khác; cột không có khoá ngoại) | Chuỗi dừng ở đó |
| Role public có `parentId` | Role không kế thừa gì |

Trong mỗi trường hợp, policy của chính role vẫn áp dụng, và chuỗi bị từ chối được ghi log. Đồ thị role được nạp theo từng site, nên `parentId` trỏ sang role của site khác không bao giờ được đi theo.

Chính các điều kiện này cũng bị từ chối khi ghi role: `POST /api/v1/roles` và `PATCH /api/v1/roles/:id` trả `400` với `ROLE_PARENT_SELF`, `ROLE_PARENT_NOT_FOUND`, `ROLE_PARENT_CYCLE`, `ROLE_PARENT_TOO_DEEP` hoặc `ROLE_PARENT_PUBLIC`, và manifest access import có cây như vậy sẽ không qua bước validate. Xoá một role sẽ xoá `parentId` trên các role con của nó.

### Cache

Bundle đã compile được đánh khoá theo một con trỏ version toàn site, và mọi thao tác ghi role, policy, binding đều đã bump con trỏ đó. Vì vậy thay đổi ở role cha, ở policy của role cha hoặc ở một `parentId` sẽ vô hiệu mọi bundle của site trong một lần ghi, kể cả bundle của principal chỉ nắm một role hậu duệ. Cache key không cần mang theo chuỗi đã phân giải.

### Studio và API

`GET /api/v1/roles/:id` trả về `inherited` (từng tổ tiên kèm các policy nó đóng góp) và `inheritance.status` (`ok`, `cycle`, `too_deep` hoặc `public_role`). Trang role hiển thị chúng ở mục "Inherits from", kèm ô chọn role cha, và nói rõ Admin access cùng App access không được kế thừa. `GET /api/v1/permissions/me` báo `inheritedRoles`, và mỗi policy cùng nguồn quyền được kế thừa mang `inheritedFrom`.

## Hệ quả

- Deployment hiện có từng đặt `parentId` làm metadata phân nhóm nay sẽ cấp permission row của tổ tiên cho thành viên role con. Trước khi nâng cấp, hãy liệt kê các role có cha và xác nhận cây đúng ý định:

  ```sql
  SELECT site_id, id, name, parent_id FROM lumibase_roles WHERE parent_id IS NOT NULL;
  ```

  Không cờ nâng cấp nào bị ảnh hưởng, và bản cài mới không có role nào có cha.
- Site mà các role không có cha không tốn thêm truy vấn nào. Principal nắm một role có cha tốn thêm hai truy vấn mỗi lần compile bundle (đồ thị role của site và các policy binding của tổ tiên); bundle đã compile được cache.
- Kế thừa preset vẫn dùng phép duyệt riêng trong `PresetService.roleChain()`. Nó không bị giới hạn 8 cấp và đi theo chuỗi cho tới chu trình thay vì từ chối, điều chấp nhận được với một tuỳ chọn hiển thị và nằm ngoài phạm vi ADR này.
- Các ca lạm dụng được phủ trong `apps/cms/src/services/__tests__/role-inheritance.db.integration.test.ts` (PostgreSQL thật) và `role-inheritance.test.ts`.
