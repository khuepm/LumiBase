---
version: 3
lastUpdated: 2026-12-27T17:33:48.919Z
sourceLang: vi
contentHash: 6605246548bd6f24
codeVerified: 2026-12-27T17:33:48.919Z
codeVerifiedHash: 6605246548bd6f24
codeVerifiedClaims: 12
---

# User Management

## 1. Mô hình

- Danh tính: bảng `users` của chính LumiBase; không cần IdP bên ngoài. `users.externalId` giữ subject khi tài khoản đến từ issuer OIDC bên ngoài hoặc SCIM.
- Membership: `user_sites` (role per site) + `user_policies` (override).
- Team/Group: `teams` + `team_members` để dễ gán policy theo nhóm (policy có thể `appliesToTeams: [...]`).

## 2. Tính năng

- **Invite user** qua email (Resend), token 1 lần, chọn role mặc định + policy.
- **SSO**: Cloudflare Access cho Studio, hoặc issuer OIDC bên ngoài mà site tin cậy ([Xác thực JWT bên ngoài](../security/external-jwt-auth.md)); khi bật JIT provisioning, token hợp lệ đầu tiên tạo `users` row và membership với role đã map.
- **Bulk import**: CSV / SCIM (Phase 2).
- **Impersonate**: core không có. Host tự phát hành token mang claim `act` (RFC 8693); token đó bị từ chối các thao tác tự phục vụ chỉ dành cho chủ tài khoản (`403 IMPERSONATION_FORBIDDEN`, #1250).
- **Session manager**: list session active (session refresh token của chính CMS), revoke từng cái.
- **Device list**: theo `userAgent` + IP + lastSeen.
- **TFA**: có sẵn (TOTP kèm recovery code, passkey/WebAuthn).
- **Password reset**: có sẵn, qua link dùng một lần gửi email.
- **Suspend / reactivate**: set `users.status`.

## 3. Profile

- Avatar (upload R2), tên, ngôn ngữ, theme (light/dark/system), preferred timezone, default presets per collection.

## 4. Activity & Audit

- Tab "Activity" trong user detail: filter theo action, collection.
- Tab "Permissions": preview matrix permission của user (computed) — gọi `/permissions/me?as=<userId>` (admin).

## 5. API

- `GET /users` (filter, paginate)
- `POST /users/invite`
- `PATCH /users/:id`
- `POST /users/:id/suspend` / `/activate`
- `GET /users/:id/sessions` / `DELETE /sessions/:id`

## 6. UI

- Module **Users**:
  - List: search, filter status/role, bulk actions (assign role, suspend).
  - Detail: tabs *Profile*, *Roles & Policies*, *Sessions & Devices*, *Activity*, *Notifications*.
- Module **Teams**: list + drag-drop user vào team.

## 7. Tasks: Phase MVP-D.

## 8. Compliance & quyền của người dùng

Account người dùng chứa dữ liệu cá nhân thuộc phạm vi GDPR / CCPA / PDPD và
chính sách app-store. Về các quyền pháp lý mà người dùng được hưởng (xoá, truy
cập, tính khả chuyển, đồng thuận, xoá account) và cách chúng map vào các tính
năng user-management hiện tại, xem [Compliance & User Rights](../compliance/README.md)
— đặc biệt là [gap-analysis](../compliance/gap-analysis.md).
