---
<!-- check-parity: allow inline-code -->
version: 5
lastUpdated: 2026-12-19T09:55:11.691Z
sourceLang: en
translatedFrom: en
sourceHash: 32f65ab7a14ae773
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-19T09:55:11.691Z
codeVerifiedHash: 32f65ab7a14ae773
codeVerifiedClaims: 14
---

# Chuyển cờ từ role sang policy

> Phạm vi: cách `admin_access` / `app_access` chuyển từ role sang policy (#358), cơ sở dữ liệu giữ đồng bộ những gì, và cách kiểm tra cũng như rollback.

## 1. Hiện trạng

- Từ migration `0088_role_flag_policies`, bộ đánh giá quyền đọc `admin_access` và `app_access` **chỉ từ các policy đang hiệu lực** (`effectiveElevation` trong `apps/cms/src/services/permission-service.ts`). Nó không còn OR thêm các cột của role.
- Mỗi role mang cờ có đúng một **policy được quản lý** (managed policy) chỉ chứa cờ: `lumibase_policies.managed_role_id` trỏ tới role đó, policy giữ đúng hai giá trị cờ của role, không có dòng quyền, không có IP guard, không có khung thời gian hiệu lực và `enforce_tfa=false`.
- Hai cột `roles.admin_access` / `roles.app_access` vẫn ghi được thêm một bản minor. Đó là nơi bạn ĐẶT cờ của role (công tắc trong Studio, `PATCH /api/v1/roles/:id`, seed, import); bộ đánh giá không quyết định quyền bằng cách đọc chúng.
- Các màn hình realm và audience (kiểm tra realm khi đăng nhập, identity pool, xóa tài khoản, marketplace, digest content-integrity) vẫn đọc cột của role. Chúng luôn khớp với managed policy theo cách xây dựng; chuyển chúng là Phase E.

## 2. Mục tiêu

1. Giữ nguyên quyền admin/app hiện tại cho mọi role/user/site: không principal nào được thêm quyền và không ai lặng lẽ mất admin.
2. Chỉ một nơi quyết định quyền nâng cao: policy.
3. Mọi đường ghi đều đúng, kể cả đường không biết đến policy (SQL tay, bản app cũ trong lúc nâng cấp cuốn chiếu).
4. Rollback an toàn.

## 3. Các giai đoạn migration

### Phase A: giai đoạn tương thích (xong)

Bộ đánh giá đọc `cờ của role OR cờ của policy đang hiệu lực`. Áp dụng đến hết `2.5.x`.

### Phase B: vật chất hóa cờ của role (xong, tự động)

Migration `0088` làm việc này, không cần bước tay:

- Trigger `lumibase_roles_flag_policy_sync` (AFTER INSERT OR UPDATE OF `admin_access`, `app_access`, `site_id`, `name` trên `lumibase_roles`) giữ managed policy đồng bộ ở mọi lần ghi role: role có cờ thì có managed policy, gắn qua `role_policies` với priority 5, cùng giá trị và không guard; role không có cờ nào thì không có policy.
- Trigger `lumibase_policies_managed_heal` (AFTER UPDATE OR DELETE trên `lumibase_policies`) khôi phục managed policy bị một đường ghi nào đó xóa hoặc sửa.
- Bước backfill cuối migration chạy trigger đồng bộ cho mọi role hiện có.
- Policy do script backfill tay cũ tạo (`legacy_role_flags_<key>_<role id>`) được nhận làm managed policy nếu còn nguyên vẹn (cùng cờ, không guard, chỉ gắn với đúng role đó, không dòng quyền). Policy đã bị operator sửa hoặc dùng lại thì để nguyên như policy thường.
- Key của managed policy mới: `role_flags_<role id>`; tên `Role flags: <tên role>`. Role public không bao giờ có policy này (`roles_public_least_privilege` ghim cờ của nó về false).

Giá trị cờ được chép nguyên; không suy `admin_access => app_access`, nên role admin chỉ dùng API và role chỉ có app access giữ nguyên hành vi.

### Phase C: API và UI lấy policy làm gốc (xong)

- `PATCH`/`DELETE /api/v1/policies/:id`, thêm dòng quyền hoặc user vào nó, gắn nó vào role khác hoặc API key, và gỡ nó khỏi role của nó đều trả `409 ROLE_FLAG_POLICY_MANAGED`.
- Studio hiển thị managed policy ở chế độ chỉ đọc, kèm liên kết tới role; trang role liệt kê nó là "Managed", không có nút gỡ và không xuất hiện trong "Attach an existing policy".
- Export quyền (`lumibase.access@v1`) bỏ qua managed policy; import ghi cờ của role và để trigger tạo policy. Báo cáo xung đột và fork môi trường bỏ qua chúng.

### Phase D: kiểm tra song song (xong)

Được thay bằng trigger: post-check bên dưới phải trả về không dòng nào, và CI kiểm tra điều đó.

### Phase E: bỏ cột cũ (dự kiến)

Chỉ sau một mốc release rõ ràng:

- các màn hình realm/audience đọc policy thay cho cột của role
- Studio và API đặt cờ trực tiếp trên policy
- bỏ các trigger và `managed_role_id`
- đã qua kiểm tra migration trên production

## 4. Chiến lược SQL idempotent

> **Hiện thực:** `packages/database/drizzle/0088_role_flag_policies.sql`, được kiểm tra bởi `packages/database/src/__tests__/role-flag-policies-migration.integration.test.ts` và `apps/cms/src/__tests__/upgrade-path.e2e.test.ts`. Kiểm tra và sửa: `packages/database/src/backfill/role-policies.ts`.

Migration chạy lại an toàn: guard `IF NOT EXISTS` / `duplicate_object`, `CREATE OR REPLACE`, và bước backfill không đổi dòng nào ở lần chạy thứ hai. Backfill gọi tên cột để kích hoạt trigger mà không đổi role:

```sql
UPDATE lumibase_roles SET admin_access = admin_access
WHERE admin_access OR app_access
   OR EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = lumibase_roles.id);
```

## 5. Checklist kiểm tra

Post-check (do `pnpm --filter @lumibase/database backfill:role-policies verify` chạy):

```sql
SELECT r.id, r.site_id, r.name, r.admin_access, r.app_access
FROM lumibase_roles r
WHERE (
  (r.admin_access OR r.app_access)
  AND NOT EXISTS (
    SELECT 1 FROM lumibase_policies p
    WHERE p.managed_role_id = r.id AND p.site_id = r.site_id
      AND p.admin_access = r.admin_access AND p.app_access = r.app_access
      AND p.enforce_tfa = false AND p.ip_allow = '[]'::jsonb AND p.ip_deny = '[]'::jsonb
      AND p.valid_from IS NULL AND p.valid_until IS NULL
  )
) OR (
  NOT (r.admin_access OR r.app_access)
  AND EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = r.id)
);
```

Kết quả mong đợi: không dòng nào. Có dòng nghĩa là trigger đã bị bỏ qua (bị tắt, hoặc dữ liệu được khôi phục bằng tay); chạy `backfill:role-policies` không kèm `verify` để sửa.

Kiểm thử hành vi (trong CI):

- Role admin cũ vẫn là admin sau migration.
- Role cũ chỉ có app access vẫn vào được Studio; role admin chỉ dùng API vẫn không vào được.
- Role không có app access vẫn không vào được Studio.
- Role không có cờ, hoặc role có key chuẩn hóa giống key của một role admin, không được thêm gì.
- Xóa hoặc sửa managed policy bằng bất kỳ đường nào cũng không lấy mất quyền của role.

## 6. Rollback

Cột của role chưa từng bị đổi, và bản app trước đọc chúng, nên rollback ứng dụng không cần làm gì. Để rollback chính migration, chạy SQL ở phần đầu `0088_role_flag_policies.sql`:

```sql
DROP TRIGGER IF EXISTS lumibase_policies_managed_heal ON lumibase_policies;
DROP FUNCTION IF EXISTS lumibase_policies_managed_heal();
DROP TRIGGER IF EXISTS lumibase_roles_flag_policy_sync ON lumibase_roles;
DROP FUNCTION IF EXISTS lumibase_roles_flag_policy_sync();
DELETE FROM lumibase_policies WHERE managed_role_id IS NOT NULL;
DROP INDEX IF EXISTS policies_managed_role_unique;
ALTER TABLE lumibase_policies DROP COLUMN IF EXISTS managed_role_id;
```

Đừng chạy lệnh `DELETE` khi bản app hiện tại đang phục vụ: nó chỉ đọc policy, và chính trigger heal là thứ ngăn việc xóa managed policy kéo theo mất quyền của role.

## 7. Ảnh hưởng tới các tính năng sắp tới

- Kiểm soát app access: Studio kiểm tra `effective.appAccess=true` từ các policy đang hiệu lực. API key luôn bị chặn khỏi Studio, kể cả khi policy gắn kèm có `appAccess=true`.
- Kiểm soát TFA: managed policy đặt `enforceTfa=false`, vì cờ của role chưa bao giờ mang ý nghĩa đó. Hãy đặt TFA trên một policy thường gắn vào role.
- IP/time guard: managed policy không có guard; thêm guard qua một policy thường.
- Kế thừa role ([ADR-357](../architecture/decisions/adr-357-role-inheritance.md)): `adminAccess`/`appAccess` không bao giờ được kế thừa, nên managed policy của role tổ tiên không nâng quyền role con.
