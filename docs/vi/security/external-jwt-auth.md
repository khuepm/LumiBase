---
version: 4
lastUpdated: 2026-12-24T21:19:22.537Z
sourceLang: en
translatedFrom: en
sourceHash: bf36450f9af0cde0
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-24T21:19:22.537Z
codeVerifiedHash: bf36450f9af0cde0
codeVerifiedClaims: 6
---

# Xác thực JWT ngoài (External JWT)

LumiBase có thể xác thực người dùng và dịch vụ qua các JWT do một nhà cung cấp
danh tính bên ngoài phát hành (Okta, Microsoft Entra, Auth0, Logto, Keycloak, Cloudflare
Access, …). Token được trình dưới dạng `Authorization: Bearer <jwt>` và được xác minh
dựa trên **JWKS công khai** của issuer — LumiBase không lưu bí mật nào cho issuer.

Đây là một khả năng **nhạy cảm về bảo mật** vì nó bỏ qua đăng nhập nội bộ.
Thiết kế theo hướng fail-closed và default-deny.

## Cách hoạt động

Với mỗi site, một admin đăng ký một hoặc nhiều **issuer đáng tin cậy** tại
`/api/v1/admin/auth/issuers`. Trên mỗi request mang một bearer token, chuỗi
xác thực (nằm giữa nhánh API-key và nhánh JWT nội bộ):

1. Giải mã token **không xác minh** chỉ để đọc `iss` và `alg`.
2. Khớp `iss` với một issuer đáng tin cậy **cho site của request**. Không khớp → token
   bị bỏ qua và chuỗi rơi xuống xác thực nội bộ (`skip`).
3. Từ chối token nếu `alg` của nó không nằm trong allowlist của issuer (chỉ có thể
   chứa các thuật toán bất đối xứng — `RS*`/`ES*`).
4. Xác minh chữ ký và `iss`/`aud`/`exp`/`nbf` (với độ lệch đồng hồ đã cấu hình)
   dựa trên JWKS của issuer.
   Trên endpoint MCP (`/api/v1/mcp`, `/api/v1/mcp/sites/<siteId>`) token còn phải
   mang resource URI của endpoint đó trong `aud`. Ở mọi nơi khác, token chỉ có
   audience là một MCP resource bị từ chối. Cả hai kiểm tra chạy trước bước ánh xạ
   role và JIT. Xem [Remote MCP connector (OAuth 2.1)](../agent-setup/oauth-connector.md).
5. Thực thi cổng đa tenant: nếu issuer ánh xạ một claim `siteId`, nó phải
   bằng site của request.
6. Ánh xạ (các) claim role của token sang các role LumiBase qua `roleMapping`
   (default-deny — không ánh xạ → 403, không bao giờ ngầm định admin), tùy chọn
   lùi về `defaultRoleId`.
7. Giải quyết người dùng theo `externalId`; với JIT bật, tạo người dùng và một
   thành viên site để phân quyền giải quyết bình thường. JIT chỉ tạo membership
   khi nó chưa tồn tại, với role đã ánh xạ; một khi đã tồn tại, membership thuộc
   quyền admin của site:
   - các lần đăng nhập sau không bao giờ đổi role của nó — việc admin nâng hay hạ
     role được giữ nguyên, bất kể token ánh xạ sang role nào;
   - xóa thành viên (`DELETE /users/:id`, skill `removeUser` hoặc tool MCP
     `remove_user`, hoặc SCIM vô hiệu hóa một thành viên có tài khoản thuộc site khác) ghi lại việc xóa vào
     `lumibase_user_site_removals`, và lần đăng nhập kế tiếp bị từ chối với
     `403 MEMBERSHIP_REMOVED` thay vì tạo lại membership. Thêm lại thành viên là
     hành động của admin (mời, import quyền truy cập, SCIM, gán role);
   - một tài khoản đã có nhưng chưa là thành viên site này chỉ được thêm khi
     issuer bật `jitProvisioning`; nếu không thì `403 USER_NOT_PROVISIONED`.

Một khi một issuer khớp (bước 2), **mọi** thất bại tiếp theo là một lần từ chối
fail-closed — request không bao giờ âm thầm lùi về xác thực nội bộ.

Các claim đã xác minh trở thành principal, trừ các marker mà chỉ chính LumiBase
đặt: `dev`, `isBootstrap`, `tfaVerified`, `anonymous`, `apiKey` và `mcpOAuth` bị
bỏ (`apps/cms/src/modules/external-auth/principal-raw.ts`). Để qua cổng 2FA của
Studio, IdP khẳng định MFA bằng claim OIDC chuẩn `amr` (`mfa`, `otp`, `totp`,
`webauthn`) hoặc `acr` (chứa `mfa`), hoặc bằng `mfa` / `mfaVerified`. Claim
`tfaVerified` từ IdP bị bỏ qua.

## Mô hình đe dọa & giảm thiểu

| Đe dọa | Giảm thiểu |
|--------|------------|
| Token giả mạo / sai chữ ký | Chữ ký được xác minh dựa trên JWKS công khai của issuer; fail-closed nếu không lấy được JWKS |
| Leo thang đặc quyền (mọi token → admin) | Ánh xạ role **default-deny**; admin chỉ qua một mục `roleMapping` trỏ đến một role có `adminAccess`; bộ xác minh không bao giờ suy ra admin |
| Tái dùng token xuyên tenant (token site A trên site B) | Issuer được chọn từ tập đáng tin cậy của site của request; mọi claim `siteId` phải bằng site của request; cùng `iss` trên hai site là hai config độc lập |
| Nhầm lẫn thuật toán (RS256 → HS256) | Allowlist chỉ bất đối xứng; `HS*` và `none` bị từ chối; xác minh HS256 nội bộ nằm ở một nhánh riêng, không liên quan |
| Token bị thu hồi / issuer bị gỡ | Tắt/xóa một issuer có hiệu lực trong vòng TTL cache issuer-config; các bearer JWT vẫn hợp lệ đến `exp` (dùng vòng đời token IdP ngắn) |
| Rò rỉ thông tin | Token thô không bao giờ được ghi log; lỗi trả ra ngoài dùng mã tổng quát (`UNAUTHENTICATED`/`FORBIDDEN`); lý do cụ thể chỉ đi vào log máy chủ |
| Issuer khẳng định các marker nội bộ của LumiBase (`dev`, `isBootstrap`, `tfaVerified`) | Các claim đó bị bỏ khỏi principal; MFA lấy từ `amr`/`acr`/`mfa` |
| Token pass-through tới MCP / token MCP bị replay vào REST | MCP yêu cầu resource URI của chính nó trong `aud`; token chỉ dành cho MCP bị từ chối ở mọi path khác |
| Token máy của issuer được coi là người | Phiên SSO tương tác và token máy trông giống nhau, nên các phiên này không duyệt được [kỹ năng chỉ người duyệt](../ai-skills.md) hay quyết định thăng cấp tự trị (`403 HUMAN_APPROVAL_REQUIRED`); hãy đăng nhập vào LumiBase để làm việc đó |

## Cấu hình một issuer

```jsonc
POST /api/v1/admin/auth/issuers
{
  "issuer": "https://your-tenant.okta.com/",
  "jwksUri": "https://your-tenant.okta.com/oauth2/v1/keys",   // or discoveryUrl
  "audience": "lumibase-api",
  "algorithms": ["RS256"],
  "claimMapping": { "email": "email", "roles": "groups", "externalId": "sub" },
  "roleMapping": { "Editors": { "systemKey": "member" }, "Admins": { "systemKey": "administrator" } },
  "jitProvisioning": true,
  "clockSkewSeconds": 60
}
```

Các URL phải là `https://` (chỉ `http://localhost` được phép trong môi trường phát triển).
`algorithms` không được chứa `HS256`/`HS384`/`HS512`/`none`.

## Quan hệ với đường dẫn Cloudflare Access

Nhánh Cloudflare Access hiện có (tin cậy header `cf-access-jwt-assertion`)
được giữ nguyên để tránh hồi quy. Lưu ý nó hiện cấp admin cho
bất kỳ token Access hợp lệ nào — nên ưu tiên đường dẫn external-JWT này với ánh xạ role
tường minh cho các IdP không phải CF; gộp CF Access vào một issuer có thể cấu hình là một cải tiến
trong tương lai.
