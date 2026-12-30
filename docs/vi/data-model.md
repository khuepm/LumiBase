---
version: 61
lastUpdated: 2026-12-30T22:18:30.099Z
sourceLang: en
translatedFrom: en
sourceHash: a352d72338168566
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-30T22:18:30.099Z
codeVerifiedHash: a352d72338168566
codeVerifiedClaims: 22
---

<!-- check-parity: allow inline-code -->
<!-- Recorded by stamp-pair --allow-structure-drift on 2026-10-14T15:33:47.070Z. See commit history for rationale. -->

# Data Model (Drizzle / Postgres)

Tài liệu mô tả các bảng đã được khai báo trong `packages/database/src/schema/`. Row nội bộ mặc định dùng text ID. No-code content collections còn có chiến lược logical item primary key riêng qua `collections.primaryKeyField` và `collections.primaryKeyType`.

Dòng domain thuộc site mang `site_id`; dòng thuộc organization mang `organization_id`.

> **Tên bảng vật lý mang tiền tố `lumibase_`.** Mọi bảng hệ thống của LumiBase có tên
> vật lý `lumibase_<tên>` (vd bảng logic `users` có tên vật lý `lumibase_users`), được
> tạo bởi migration `0000_lumibase_init`. Điều này dành riêng namespace `lumibase_` cho
> platform — bảng nào KHÔNG có tiền tố này chắc chắn do người dùng tạo (hoặc là bảng
> materialization `mat_*`). Xem [ADR-010](./architecture/decisions/adr-010-lumibase-table-prefix.md).
> Các heading bên dưới dùng tên logic ngắn cho dễ đọc; bảng tóm tắt liệt kê tên vật lý.

Các file schema được chia theo domain:

| File | Bảng (vật lý) |
|------|------|
| `core.ts` | `lumibase_identity_pools`, `lumibase_organizations`, `lumibase_organization_members`, `lumibase_sites`, `lumibase_users`, `lumibase_user_sites`, `lumibase_teams`, `lumibase_team_members`, `lumibase_notifications` |
| `access.ts` | `lumibase_roles`, `lumibase_policies`, `lumibase_role_policies`, `lumibase_user_policies`, `lumibase_permissions`, `lumibase_refresh_tokens` |
| `cms.ts` | `lumibase_pages`, `lumibase_collections`, `lumibase_fields`, `lumibase_relations`, `lumibase_items`, `lumibase_revisions`, `lumibase_releases`, `lumibase_release_items`, `lumibase_activity`, `lumibase_flows`, `lumibase_flow_runs`, `lumibase_flow_revisions`, `lumibase_flow_mail_sends`, `lumibase_operations`, `lumibase_materialized_collections` |
| `platform.ts` | `lumibase_folders`, `lumibase_files`, `lumibase_file_versions`, `lumibase_upload_claims`, `lumibase_upload_sessions`, `lumibase_file_captions`, `lumibase_video_assets`, `lumibase_presets`, `lumibase_dashboard_layouts`, `lumibase_translations`, `lumibase_settings`, `lumibase_webhooks`, `lumibase_extensions`, `lumibase_translation_memory`, `lumibase_glossary`, `lumibase_push_subscriptions` |
| `coedit.ts` | `lumibase_coedit_documents`, `lumibase_coedit_updates` |
| `realtime.ts` | `lumibase_realtime_permission_groups`, `lumibase_realtime_relay` |
| `ai.ts` | `lumibase_ai_approvals`, `lumibase_agent_*` |
| `firebase-sync.ts` | `lumibase_firebase_sync_pipelines`, `lumibase_firebase_sync_log` |
| `external-auth.ts` | `lumibase_auth_external_issuers` |
| `social-auth.ts` | `lumibase_user_identities`, `lumibase_social_auth_providers` |
| `imports.ts` | `lumibase_import_jobs` |
| `locale-generation.ts` | `lumibase_locale_generation_jobs`, `lumibase_translation_suggestions` |
| `members.ts` | `lumibase_member_settings`, `lumibase_member_tiers`, `lumibase_members`, `lumibase_member_newsletters`, `lumibase_member_login_tokens`, `lumibase_member_segments`, `lumibase_newsletters`, `lumibase_newsletter_sends`, `lumibase_newsletter_deliveries`, `lumibase_email_sequences`, `lumibase_sequence_enrollments`, `lumibase_sending_domains` |
| `comments.ts` | `lumibase_comment_settings`, `lumibase_comments` |
| `forms.ts` | `lumibase_form_definitions`, `lumibase_form_consent_versions`, `lumibase_form_submissions` |
| `activitypub.ts` | `lumibase_ap_settings`, `lumibase_ap_followers`, `lumibase_ap_objects`, `lumibase_ap_activities`, `lumibase_ap_deliveries` |
| `activation.ts` | `lumibase_activation_milestones`, `lumibase_telemetry_state` |
| `personalisation.ts` | `lumibase_audiences`, `lumibase_content_variants`, `lumibase_variant_exposures` |
| `experiments.ts` | `lumibase_experiments`, `lumibase_experiment_arms`, `lumibase_experiment_participants` |
| `instance.ts` | `lumibase_instance_provisionings` |
| `feature-catalog.ts` | `lumibase_feature_changes` |

Trong `lumibase_form_submissions`, `notify_status` là `none`, `pending`, `sent`, `failed` hoặc `suppressed` (vượt giới hạn email mỗi giờ của biểu mẫu). Xem [Biểu mẫu](./features/forms.md).

Migration nằm ở `packages/database/migrations/` và `packages/database/drizzle/`.

---

## 1. Core tenancy & identity (`core.ts`)

### `identity_pools` (migration `0080`, #1202)
- `id` text PK, `name`, `policy` jsonb mặc định `{}` (ghi đè mật khẩu / khoá tài khoản / phiên, gộp với policy của instance bằng giá trị chặt hơn), `createdAt`, `updatedAt`.
- Pool mặc định `'__default__'` do chính migration insert; mọi tài khoản ghi mà không nêu pool đều vào pool này. Cấp instance giống `users`: không có `site_id`, không nằm trong `rls-policies.sql`. Bootstrap admin quản lý tại `/api/v1/admin/identity-pools`. Xem [Quản lý người dùng §2c](./security/user-management.md).

### `organizations`
- `id` text PK (nanoid), `slug` duy nhất, `name`, `settings` jsonb mặc định `{}`, `createdAt`, `updatedAt`.

### `organization_members`
- `userId`, `organizationId`, `role`, `createdAt`; PK ghép `(userId, organizationId)`. CHECK role: `owner`, `admin`, `billing`, `member`. Role dùng ma trận `canOrg` cố định, không dùng policy site. Bảng organization có RLS theo `lumibase.organization_id`.

### `instance_provisionings` (`instance.ts`, migration `0082`)
- Biên nhận của một lần cấp phát ở instance plane (ADR-013 §6): `id` text PK (nanoid), `idempotencyKey` (duy nhất), `fingerprint` (sha256 của payload đã validate), `organizationId` FK tới `organizations` với delete CASCADE, `siteId`, `ownerUserId`, `credentialFingerprint` (8 ký tự hex, không bao giờ là credential), `responseStatus`, `response` jsonb, `createdAt`. Được ghi trong cùng transaction với các dòng mà nó mô tả. Bảng platform không có site scope: RLS được bật và force mà không có policy, nên chỉ system role đọc hoặc ghi.

### `sites`
- `organizationId` là FK bắt buộc tới `organizations`, xóa RESTRICT. Migration `0024_organizations` backfill các site hiện có vào organization `default` trước khi áp NOT NULL. Setup tạo personal organization và bootstrap owner trước khi tạo site mặc định.
- `id`, `name`, `domain`, `createdAt`, cùng các cột identity/branding/theme và `defaultLanguage`, `defaultAppearance`, `defaultSaveAction` (`stay`|`return`|`create_new`, mặc định `stay` — save action mặc định của Studio ở cấp site; override theo từng user nằm ở `users.preferences.saveAction`).
- `emailIdentityStrict` boolean, mặc định `false` (migration `0027`) — tầng định danh email theo site: khi bật, mỗi hộp thư gốc chỉ có một membership (xem `user_sites.identityKey`).
- `endUserPoolId` text, FK nullable tới `identity_pools` (migration `0080`) — pool người dùng cuối của site; `NULL` nghĩa là pool mặc định (CHECK `sites_end_user_pool_not_default` cấm ghi tên nó). Trigger `sites_end_user_pool_trg` từ chối thay đổi khi còn thành viên là người dùng cuối của pool khác.

### `users`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `poolId` | text NOT NULL | FK `identity_pools`, mặc định `'__default__'` (migration `0080`). Không thể thay đổi (trigger `users_pool_immutable_trg`). |
| `externalId` | text, duy nhất theo pool | Subject từ issuer OIDC bên ngoài hoặc SCIM client; giá trị tạm `shadow_…` cho tài khoản được mời; null với tài khoản chỉ đăng nhập bằng LumiBase |
| `email`, `firstName`, `lastName`, `avatar` | text |
| `status` | text | `active`/`invited`/`suspended` |
| `language`, `theme`, `tfa` | jsonb | preferences |
| `preferences` | jsonb | UI prefs theo user: `{ language, theme, timezone, defaultPresets, saveAction }`. `saveAction` (`stay`/`return`/`create_new`) override `sites.default_save_action`. |
| `lastSeenAt` | timestamp |
| `passwordChangedAt` | timestamp | Được set ở mọi lần reset/change (migration `0006`). Token password-reset có `iat` sớm hơn mốc này sẽ bị từ chối → link reset dùng một lần. |
| `emailCanonical` | text unique | Khoá tài khoản theo mode định danh email của instance: `lower(email)` (`exact`) hoặc hộp thư gốc (`root`). Do trigger ghi (migration `0027`), app không bao giờ ghi. Nullable trong một release; tra cứu fallback về `lower(email)` cho hàng null. |
| `emailRoot` | text | Hộp thư gốc: bỏ `+tag` trên mọi domain; Gmail bỏ dấu chấm và `googlemail.com` → `gmail.com`. Tính bởi `lumibase_email_root()` trong cùng trigger. Index thường. |
| `createdAt`, `updatedAt` | timestamp |

Unique index: `users_external_id_unique`, `users_is_bootstrap_unique` (partial, `is_bootstrap = true`), và `users_email_lower_unique` trên `lower(email)` (migration `0006`) — email là identity toàn cục, một account cho một địa chỉ. ⚠️ Migrate một instance đang chạy sẽ fail nếu instance đó đã có email trùng nhau khi bỏ qua hoa/thường; phải de-duplicate trước. Migration `0027` thêm `users_email_canonical_unique` trên `email_canonical` và `users_email_root_idx` trên `email_root`; dưới mode `root`, index canonical biến "một hộp thư gốc = một tài khoản" thành bảo đảm ở tầng database. Migration `0080` (#1202) chuyển các index email, email chuẩn hoá và external id thành index theo pool nhưng giữ nguyên tên — `users_email_lower_unique (pool_id, lower(email))`, `users_email_canonical_unique (pool_id, email_canonical)`, `users_external_id_unique (pool_id, external_id)` — cùng `users_id_pool_unique (id, pool_id)` cho composite FK của `user_identities`. Tên được giữ để instance của phiên bản trước vẫn nhận ra địa chỉ trùng (409, không phải 500) trong lúc rolling upgrade. Khi chỉ pool mặc định có tài khoản, tính duy nhất giữ nguyên như trước.

### `user_sites` (membership N-N)
- `userId`, `siteId`, `roleId`, `createdAt`. PK composite.
- `identityKey` text (migration `0027`) — bằng `users.email_root` khi site strict, ngược lại là null. Unique index `user_sites_site_identity_unique` trên `(site_id, identity_key)` chỉ cho một membership mỗi hộp thư gốc trên site strict (null không bao giờ xung đột). Được trigger điền khi insert và cập nhật lại khi email của thành viên thay đổi. Ngoài pool mặc định, key là `pool_id|email_root` (migration `0080`), nên tài khoản staff và người dùng cuối cùng một hộp thư là hai key.
- Tương thích pool (migration `0080`): trigger `user_sites_pool_compat_trg` từ chối (`23514`, `user_sites_pool_compatible`) membership có user ngoài pool mặc định và không thuộc `end_user_pool_id` của site.

**Chính sách định danh email (migration `0027`).** Tầng instance nằm ở `system_state.email_identity_mode` (`exact` | `root`, mặc định `exact`; instance hiện có được backfill thành `exact`, nên nâng cấp không đổi hành vi). Mọi writer — route, SCIM, setup, seed, bản app cũ — đều có cùng giá trị cột dẫn xuất vì trigger tính chúng: `lumibase_users_email_identity()` trên `users` (đọc singleton `FOR SHARE`), `lumibase_user_sites_identity_key()` trên `user_sites` (đọc site `FOR SHARE`) và `lumibase_users_rekey_memberships()` sau khi đổi email. Endpoint đổi policy giữ `FOR UPDATE` trên cùng các hàng đó, nên không hàng nào bị gán khoá theo policy cũ. Xem [Quản lý người dùng](./security/user-management.md) và `/api/v1/admin/email-identity` trong API spec.

**Release manifest (migration `0043`).** `release_manifests` là bảng một dòng (`id = 'current'`, ép bằng CHECK) với `issued_at_ms` (bigint) và `manifest` (jsonb: envelope như khi nhận, `flags` đã xác minh, `issuedAt`, `acceptedAt`, `source` `push` | `pull`, `acceptedBy`). Bảng giữ manifest phát hành có chữ ký gần nhất mà deployment đã chấp nhận, chỉ được ghi sau khi xác minh Ed25519 bằng một câu upsert chỉ cập nhật khi `issued_at_ms` lớn hơn hẳn. Bảng không có `site_id`: cổng phát hành thuộc về deployment. Đây là bảng riêng chứ không phải một cột của `system_state` vì Drizzle liệt kê mọi cột đã khai báo trong câu INSERT, nên thêm cột vào `system_state` sẽ làm hỏng câu INSERT lúc khởi động của image chạy trên schema trước đó. Lựa chọn theo site nằm trong `settings` với key `release.flags`. Xem [Release flags](./features/release-flags.md).

**Thay đổi tính năng (migration `0096`).** `lumibase_feature_changes` là lịch sử chỉ thêm của feature catalog, mỗi dòng là một thay đổi của một tính năng: `id` (uuidv7), `site_id`, `feature_key`, `kind` (`change` | `rollback`), `source` (`agent_approval` | `rest_catalog` | `rest_flags` | `settings_api`), `targets` (jsonb: từng công tắc hoặc trường cấu hình với giá trị trước và sau; vắng key nghĩa là không có gì được lưu), `reason`, `actor_type` (`user` | `api_key`) cùng `actor_user_id` / `actor_api_key_id`, `requested_by_agent` / `requested_by_user_id` / `approval_id` cho thay đổi do agent đề xuất, `reverts_change_id`, `descriptor_schema_version`, `cms_version` và `created_at`. Unique index một phần trên `(site_id, reverts_change_id)` chỉ cho một lần hoàn tác mỗi thay đổi. Id của người thực hiện không có khoá ngoại, nên lịch sử còn lại sau khi tài khoản bị xoá. Bảng có trong `rls-policies.sql`. Xem [Vòng đời tính năng](./features/feature-lifecycle.md).

### `teams` / `team_members`
- `teams`: `id`, `siteId`, `name`, `description`.
- `team_members`: `teamId`, `userId`. PK composite.

### `notifications`
- Inbox lưu bền cho mention, lý do bị từ chối và system event. Việc gửi realtime nằm ở tầng trên lớp persistence này.

## 2. Schema (no-code) — `cms.ts`

### `pages`
- Trang page-builder được `/deliver` tiêu thụ.

### `collections`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId` | text FK |
| `name` | text | machine name, unique theo site |
| `label`, `pluralLabel` | text | label hiển thị cho người biên tập |
| `hidden`, `system` | boolean |
| `singleton` | boolean |
| `icon`, `color`, `note` | text |
| `primaryKeyField` | text | field định danh logic của item, mặc định `id` |
| `primaryKeyType` | text | `nanoid`, `uuid`, `integer`, `bigInteger`, `string` |
| `storageMode` | text | `jsonb`, `materialized`, `physical`, `external` |
| `displayTemplate` | text | mustache template mặc định |
| `sortField`, `archiveField`, `archiveValue`, `unarchiveValue` | text |
| `itemDuplicationFields`, `translations` | jsonb |
| `accountability` | text | `all` / `activity` / `none` |
| `versioning` | boolean |
| `meta` | jsonb | UI hint bổ sung, gồm cả override an toàn cho cách hiển thị system field |
| `createdAt`, `updatedAt` |

Chiến lược primary key:

- `nanoid`: định danh chuỗi logic mặc định do LumiBase sinh.
- `uuid`: chuỗi UUID do service sinh.
- `string`: định danh chuỗi do caller cung cấp.

Với mọi chiến lược, id của item là duy nhất **trong mỗi site**, trên tất cả collection của site đó: `items` có primary key `(siteId, id)` (migration `0035`). Hai site có thể dùng cùng một id; trong một site, id bị dùng lại, kể cả ở collection khác, bị từ chối với `409 ITEM_ID_EXISTS`.
- `integer` / `bigInteger`: chiến lược dựa trên sequence, dành riêng cho storage materialized/physical; collection JSONB chặn các tổ hợp này.

Storage mode được khai báo tường minh có chủ đích:

- `jsonb`: collection logic mặc định, dựa trên `items.data`; schema tiến hoá nhanh nhất, không cần DDL runtime, index/unique constraint SQL-native ở mức advisory.
- `materialized`: JSONB là source of truth, kèm projection đọc vật lý được quản lý cho các đường nóng.
- `physical`: chế độ table sở hữu kiểu Directus (tương lai); schema diff đánh dấu đây là thay đổi storage runtime.
- `external`: chế độ introspect table (tương lai); các hành vi DDL/relation phá huỷ bị hạn chế vì LumiBase không sở hữu table.

### `fields`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId`, `collectionId` | text FK |
| `name` | text | machine |
| `type` | text | `string`,`text`,`integer`,`decimal`,`boolean`,`json`,`uuid`,`date`,`datetime`,`time`,`csv`,`hash`,`geometry`,`alias` |
| `interface` | text | key của UI editor |
| `display` | text | key của display formatter |
| `options`, `displayOptions`, `validation`, `conditions`, `translations` | jsonb |
| `required`, `readonly`, `hidden`, `encrypted`, `versioned`, `rawEnabled` | boolean |
| `translatable` | boolean, mặc định `false` | Giá trị được lưu theo từng ngôn ngữ trong `items.data[field][code]` |
| `classification` | text | Mức nhạy cảm dữ liệu (Req 5): `none`/`internal`/`pii`/`phi`. `pii`/`phi` buộc phải `encrypted=true`; chi phối masking mặc định, gating `read_decrypted` và audit `field_access_log`. |
| `sortOrder` | integer |
| `width`, `group` | text |

Compiled schema phơi ra các system field được sinh tự động, bên cạnh các row do người dùng định nghĩa:

| Field | Type | Ghi chú |
|---|---|---|
| `id` | `string` | Định danh item chính, readonly/generated. |
| `status` | `string` | Workflow status; hiển thị khi bật hành vi status/archive. |
| `sort` | `integer` | Giá trị sắp xếp thủ công. |
| `user_created` | `string` | User ID người tạo, readonly/generated. |
| `user_updated` | `string` | User ID người sửa gần nhất, readonly/generated. |
| `created_at` | `datetime` | Timestamp tạo, readonly/generated. |
| `updated_at` | `datetime` | Timestamp sửa gần nhất, readonly/generated. |
| `deleted_at` | `datetime` | Timestamp soft-delete, readonly/generated và hidden. |

### `relations`
- `id`, `siteId`, `manyCollection`, `manyField`, `oneCollection`, `oneField`, `junctionCollection?`, `type`, `aliasField?`, `relatedDisplayTemplate?`, `junctionManyField?`, `junctionOneField?`, `sortField?`, `onDelete`, `meta jsonb`.
- Loại relation gồm `m2o`, `o2m`, `m2m`, còn `m2a` được để dành.
- Schema service validate collection/field được tham chiếu, và chặn xoá collection khi relation vẫn còn trỏ vào một trong hai phía.

### `items`
| Column | Type |
|---|---|
| `id` | text | duy nhất trong mỗi site |
| `siteId`, `collectionId` | text FK |
| `status` | text | `draft`/`published`/`archived` |
| `data` | jsonb | giá trị đánh key theo field.name. Field `translatable` giữ một map theo ngôn ngữ `{ "<code>": value }` |
| `translationStatus` | jsonb, mặc định `{}` | Trạng thái của các giá trị đã dịch, `{ "<field>": { "<code>": "machine"\|"review"\|"approved" } }` (migration `0091`). `missing` và `draft` được suy ra, không được lưu. Xem [Translations & i18n](./features/translations-i18n.md) |
| `version` | integer, default 0 | Bộ đếm optimistic concurrency: tăng sau mỗi lần ghi làm đổi nội dung item (data, status, pin, xoá mềm kể cả cascade trong cây, crypto-shred, di chuyển item trong cây, đổi tên field làm chuyển giá trị sang key mới); rebase path của con cháu, đánh số lại sort của anh em và worker xoay khoá chỉ mã hoá lại thì không tăng. Được trả làm `ETag` của item; `If-Match` so sánh với nó. |
| `sort` | integer |
| `userCreated`, `userUpdated` | text FK users |
| `publishAt`, `unpublishAt` | timestamp nullable | Khung thời gian scheduling (Req 7); worker reconcile đổi status, delivery filter theo khung này. Đặt chúng cần quyền ghi `status`; trong collection có editorial workflow chỉ item đã duyệt mới được xuất bản, và item đến hạn còn chờ duyệt trả `publishBlockedReason`. |
| `editorialState` | text nullable | Trạng thái human review (Req 9): `draft`/`in_review`/`approved`/`published`/`rejected`. Khác với veto-window của AI. |
| `firstPublishedAt` | timestamp nullable | Lần xuất bản đầu tiên (#687, migration 0037). Gán một lần, xuất bản lại không làm đổi. |
| `publishedAt` | timestamp nullable | Lần xuất bản gần nhất (#687). Giữ nguyên khi item bị gỡ xuất bản. |
| `hasUnpublishedChanges` | boolean, default false | Dữ liệu đã bị sửa kể từ lần xuất bản gần nhất (#687); lần xuất bản kế tiếp xoá cờ. Index một phần `items_unpublished_changes_idx (siteId, collectionId) WHERE has_unpublished_changes AND deleted_at IS NULL`. |
| `dekWrapped` | text nullable | Chế độ envelope (Req 4.5): DEK theo từng record, được bọc bởi KEK. Non-null ⇒ các field encrypted của record này dùng DEK riêng; null ⇒ chế độ shared-key. Việc đọc là tự-mô-tả từ cột này. |
| `createdAt`, `updatedAt` | timestamp |
| `deletedAt` | timestamp nullable |

Primary key `(siteId, id)`. Index: `(siteId, collectionId, status)`, GIN trên `data`, `(siteId, status, publishAt)`, `(siteId, status, unpublishAt)`.

### `revisions`
- `id`, `siteId`, `itemId`, `collectionId`, `delta jsonb`, `parentId`, `userId`, `createdAt`.
- `(siteId, itemId) → items (siteId, id)` (cascade): một revision luôn thuộc về một item của chính site đó.
- `contributors jsonb` (migration 0074, #854): các user id mà một checkpoint cùng chỉnh sửa đã gộp vào; `NULL` với lần lưu thông thường.
- `PATCH ?saveRevision=false` không ghi revision (#693); `meta.revisionRetention: { maxRevisions?, maxAgeDays? }` của collection cho phép lượt quét `revision-retention` mỗi giờ xoá dòng cũ (không bao giờ xoá revision mới nhất của một item, revision đang staged, revision được release ghim hay revision của agent).

### `releases` (Content Releases)
- Một bundle publish xuyên collection. `id`, `siteId`, `name`, `description`, `status` (`draft`|`scheduled`|`published`|`failed`|`partially_failed`), `atomicityMode` (`all_or_nothing`|`best_effort`), `publishAt`, `publishedAt`, `maintenanceWindow jsonb`, `statusReason`, `createdBy → users.id (set null)`, `createdByPrincipal jsonb`, `scheduledByPrincipal jsonb` (migration 0099: người dùng hoặc API key đứng sau mỗi thao tác; scheduler xuất bản với quyền hiện tại của principal đó, `NULL` nghĩa là không thể), `createdAt`, `updatedAt`.
- Index: `releases_site_status_idx (siteId, status)`, `releases_publish_due_idx (siteId, status, publishAt)` (đối xứng với `items.publishDueIdx` cho vòng quét của scheduler).

### `release_items` (Content Releases)
- Bảng junction release ↔ item, có thể ghim vào một revision cụ thể. `id`, `siteId`, `releaseId → releases.id (cascade)`, `collection`, `(siteId, itemId) → items (siteId, id)` (cascade), `targetStatus` (mặc định `published`), `revisionId → revisions.id (set null)`, `outcome` (`published`|`skipped`|`failed`), `outcomeReason`, `createdAt`.
- Unique `(releaseId, collection, itemId)` (key cho upsert); index `(siteId, releaseId)`.

### `activity`
- `id`, `siteId`, `action`, `userId`, `collection`, `itemId`, `ip`, `userAgent`, `comment`, `payload jsonb`, `createdAt`.

### `flows` (POST-GA3)
| Column | Type | Note |
|---|---|---|
| `id`, `siteId` | PK + FK |
| `name`, `description` | text |
| `status` | text | `active` / `inactive` / `draft` |
| `triggerType` | text | `webhook` / `event` / `schedule` / `manual` |
| `triggerOptions`, `graph` | jsonb | graph: `{ entry?, nodes: [{ id, key, options, next?, onError?, branches?, position? }] }` |
| `nextRunAt` | timestamp | dùng cho schedule trigger |
| `accountability` | text |

### `flow_runs`
- Mỗi run lưu `status`, `input`, `steps` (per-node output), `output`, `error`, `startedAt`, `finishedAt`.

### `flow_revisions`
- Trạng thái của flow trước mỗi lần sửa; giữ 50 bản mới nhất cho mỗi flow. `snapshot` (tên, mô tả, trạng thái, loại và option của trigger, graph) không bao giờ chứa token webhook.
- `reason` (`update` / `upgrade` / `revert`), `authorType` (`human` / `agent`), `authorId`, `approvalId`, `createdAt`.

### `flow_mail_sends`
- Mỗi node `mail` của mỗi run một dòng, unique theo `(site_id, flow_run_id, node_id)`: đây là thứ chặn việc gửi lần hai. Chỉ có trạng thái, số người nhận và hash của danh sách, không có địa chỉ.

### `operations`
- Khai báo từng operation node trong flow (key + type + options + position).
- Type: `condition` / `transform` / `http` / `mail` / `log` / `sleep` / `run-extension` / `item.create|update|delete` / `notify`.

### `materialized_collections` (POST-GA6)
- Định nghĩa các bảng đọc đã denormalize cho đường nóng.
- `target`, `refreshStrategy` (`auto`/`cron`/`manual`), `refreshCron`, `projection jsonb`, `filter jsonb`, `lastRefreshedAt`, `rowCount`, `status`, `error`.

### `import_jobs` (`imports.ts`, migration `0028`)
- Một lần import chạy nền (#726): `collection`, `format` (`csv`/`json`), `mode` (`create`/`upsert`), `status` (`queued`/`running`/`succeeded`/`failed`/`cancelled`/`timed_out`), `principal` jsonb (được resolve lại ở mỗi bước), `created_by`.
- Tiến độ: `total_rows`, `cursor` (dòng kế tiếp), `created_rows`, `updated_rows`, `failed_rows`, `errors` jsonb (`{ row, id?, message }[]`, có giới hạn) và `errors_truncated`.
- Điều phối worker: `lease_owner`, `lease_until`, `timeout_ms`, `cancel_requested_at`, `started_at`, `finished_at`. `source` giữ file đã upload cho tới khi job kết thúc, sau đó được xoá. Cô lập theo site bằng RLS.

### `activation_milestones` và `telemetry_state` (`activation.ts`, migration `0029`)
- `activation_milestones`: mỗi `site_id` và `milestone` (`site_created`/`item_published`/`delivery_request`/`agent_run`) một dòng, kèm `reached_at` và `source` (`event`/`derived`). Ghi một lần, không bao giờ cập nhật. Cô lập theo site bằng RLS.
- `telemetry_state`: singleton cấp instance (`id = 'singleton'`), không theo phạm vi site. Giữ `install_id` ngẫu nhiên và `sent` jsonb (tên sự kiện → ngày đã gửi). Dòng này chỉ được tạo sau khi người vận hành opt-in telemetry sử dụng.

### Runtime contract cho schema diff/apply

Schema service phơi ra lifecycle ngang bằng Directus:

- `POST /api/v1/collections/diff` so sánh metadata collection, field và relation được đề xuất với schema hiện tại.
- `PUT /api/v1/collections/{name}/schema` validate rồi áp dụng thay đổi metadata, field và relation trong một transaction khi database runtime hỗ trợ transaction.
- Apply invalidate cache key của compiled schema, permission và typegen, đồng thời phát event `schema.changed`.

Output của diff gồm `risk`, `runtimeImpact` ở cấp gốc và entry cho từng collection/field/relation. Giá trị runtime impact gồm `cache_invalidation`, `permission_recompile`, `typegen_rebuild`, `data_migration_required`, `relation_reindex` và `storage_runtime_change`.

### Typegen manifest v2

`GET /api/v1/typegen/schema` trả về manifest có version, gồm:

- `primaryKey`, `primaryKeyField`, `primaryKeyType` của collection;
- user field cộng với system field đã compile;
- các flag `required`, `nullable`, `readonly`, `generated`, `system`, `encrypted`, `primaryKey`;
- relation descriptor cho các response type đã expand.

Quá trình sinh SDK dùng manifest này để phát ra interface collection cơ sở và các response type relation `CollectionExpanded`.

## 3. Permissions (`access.ts`)

### `roles`
- `id`, `siteId`, `name`, `description`, `icon`, `parentId`, `adminAccess` boolean, `appAccess` boolean.
- `parentId` (không có khoá ngoại) khiến role kế thừa permission row từ policy của các role tổ tiên; cờ nâng cấp không bao giờ kế thừa. Xem [ADR-357](./architecture/decisions/adr-357-role-inheritance.md).
- Lưu ý: `adminAccess/appAccess` là nơi đặt cờ của role; bộ đánh giá không đọc chúng. Từ migration `0088`, database sao chúng sang managed policy của role (bên dưới), và chính policy đó cấp quyền. Xem [Role Flag to Policy Flag Migration](./features/role-policy-flag-migration.md).

### `policies`
- `id`, `siteId`, `name`, `description`, `rules jsonb`. Policy độc lập có thể attach vào nhiều roles/users.
- Flag tường minh: `adminAccess`, `appAccess`, `enforceTfa`, `ipAllow`, `ipDeny`, `validFrom`, `validUntil`. Đây là nguồn duy nhất cho các guard admin/app/TFA/IP/thời gian.
- `managedRoleId` (FK `roles`, cascade, unique khi có giá trị): đánh dấu policy chỉ chứa cờ mà database giữ cho `adminAccess/appAccess` của role đó (trigger `lumibase_roles_flag_policy_sync` và `lumibase_policies_managed_heal`, migration `0088`). Chỉ đọc qua API.

### `role_policies` / `user_policies`
- Many-to-many với `priority`. `user_policies` cho phép gán policy trực tiếp user (override role).

### `permissions`
- `id`, `siteId`, `policyId`, `collection`, `action` (`create`/`read`/`update`/`delete`/`share`), `permissions jsonb` (DSL rule ở mức row), `validation jsonb`, `presets jsonb`, `fields text[]` (allow list ở mức field, `*` = tất cả), `locales jsonb` (các ngôn ngữ mà một dòng `create`/`update` được ghi trong field translatable; `null` = mọi ngôn ngữ, migration `0091`).

### `refresh_tokens` (migration `0005`, vật lý `lumibase_refresh_tokens`)
- `id`, `siteId`, `userId`, `audience` (`studio`/`frontend`), `tokenHash` (sha256, unique — không bao giờ lưu plaintext), `familyId` (chuỗi rotation), `replacedBy`, `expiresAt`, `revokedAt`, `lastIp`, `lastUserAgent`, `amr` (jsonb, nullable — migration `0044`), `createdAt`.
- Token gia hạn session, có rotation và thu hồi được. Dùng lại một row đã revoke sẽ revoke toàn bộ `familyId` (phát hiện đánh cắp). Được quét dọn bởi cron mỗi giờ sau khi hết hạn. Xem [`security/user-management.md`](./security/user-management.md) §4d.
- `amr` ghi lại các phương thức xác thực mà lần đăng nhập đã chứng minh (`["pwd","totp"]`, `["webauthn"]`, …) và được chép sang mỗi lần rotation, nên `/auth/refresh` giữ `tfaVerified` cho session có yếu tố thứ hai (#987). NULL với đăng nhập một yếu tố và với family tạo trước `0044`. Xem §4f của cùng tài liệu.

### `user_passkeys` (migration `0032`, vật lý `lumibase_user_passkeys`)
- `id` (nanoid), `userId`, `credentialId` (base64url, unique), `publicKey` (khóa công khai COSE), `counter`, `transports`, `aaguid`, `name`, `deviceType`, `backedUp`, `rpId`, `siteId`, `createdAt`, `lastUsedAt`, `updatedAt`.
- Gắn với định danh như `lumibase_user_totp_credentials`: khóa theo `user_id`, không nằm trong RLS — passkey của staff thuộc về một RP ID (tên miền), không thuộc site. Không lưu gì bí mật. Xem [`security/passkeys.md`](./security/passkeys.md).
- `siteId` (migration `0079`, cho phép null): null với passkey staff/Studio; có giá trị với passkey frontend, được đăng ký trên relying party riêng của site đó và chỉ dùng được cho realm frontend của site đó (`auth.frontendMfa`).

### System collections cần seed permissions

Khi seed local/staging/prod, phải seed permission cho system collection một cách tường minh. Các collection nhạy cảm như `system_state`, `audit_log`, `login_attempts`, `login_baselines`, `admin_backup_codes`, `scim_tokens` và các bảng API key trong tương lai chỉ dành cho admin/security. Xem [System Collections & Sensitive Access](./features/system-collections-access.md).

### `api_keys`
- `scope` là `site` (mặc định) hoặc `organization`. CHECK yêu cầu đúng một đích tương ứng: phạm vi site có `siteId` và không có `organizationId`; phạm vi organization có `organizationId` và không có `siteId`. Cả hai đích là khóa ngoại xóa CASCADE.
- `prefix`, `tokenHash`, metadata tên/hết hạn/thu hồi/xoay; token rõ không được lưu trong bảng này. Site key giữ liên kết role/policy. Organization key có quyền admin cố định tại organization và kế thừa administrator trên các site của nó.
- `agentScope` (migration `0097`, cho phép null): agent bên ngoài mà key thuộc về, `^[a-z][a-z0-9_-]{2,47}$`, chỉ đặt lúc tạo. CHECK `api_keys_agent_scope_shape` chỉ cho phép nó trên site key bí mật. Xem [hợp đồng agent run](./features/agent-run-contract.md).

## 4. Files & Assets (`platform.ts`)

### `files`
- `id`, `siteId`, `storage` (`r2`/`s3`/external), `filenameDisk`, `filenameDownload`, `mime`, `filesize`, `width`, `height`, `duration`, `folder`, `metadata jsonb`, `uploadedBy`, `contentHash`, `version`, `scanStatus`, `createdAt`, `updatedAt`.
- `contentHash` — SHA-256 đầy đủ (hex) của binary hiện tại, dùng để phát hiện trùng lặp; index `(siteId, contentHash)`. `version` — tăng sau mỗi lần thay tại chỗ (cùng id và `filenameDisk`). `scanStatus` — `skipped` (mặc định) / `pending` / `clean` / `infected` / `error`; chỉ `skipped` và `clean` được phân phối. `metadata.embedded` chứa EXIF/IPTC/XMP đã trích và `metadata.searchText` là bản tóm tắt để tìm kiếm. Migration `0038_dam_assets`. Partial index `files_pending_scan_idx` trên `updatedAt` với `scanStatus = 'pending'` phục vụ sweeper quét mã độc (migration `0050_malware_scan_pending_idx`).

### `file_versions`
- `id`, `siteId`, `fileId` (FK cascade), `version`, `filenameDisk` (archive key `sites/<site>/file-versions/<id>/v<n>`), `filenameDownload`, `mime`, `filesize`, `width`, `height`, `contentHash`, `metadata jsonb`, `replacedBy`, `createdAt`, `expiresAt`.
- Trạng thái của file **trước** một lần thay, được giữ tới `expiresAt` để hoàn tác; sau đó bị dọn cùng object của nó. Xem [Quản lý tài sản số](./features/digital-asset-management.md).

### `folders`
- `id`, `siteId`, `name`, `parent`. Path, cây con và kiểm tra vòng lặp được suy ra trong `apps/cms/src/services/files/folder-tree.ts`.

### `upload_claims`
- `siteId`, `storageKey` (cùng làm khoá chính), `principal` (`user:<id>` hoặc `api_key:<id>`), `state` (`issued` → `uploading` → `uploaded` → `registered`), `createdAt`, `expiresAt`. Migration `0045`.
- Một dòng cho mỗi key mà `POST /files/presigned-url` cấp (#993): chỉ principal đó đăng ký được key, một lần, sau khi upload xong, và key đã đăng ký từ chối mọi PUT ký sẵn tiếp theo. Bị dọn sau 24 giờ. Xem [bảo mật upload](./security/upload-security.md).

### `upload_sessions`
- `id`, `siteId`, `createdBy`, `filename`, `mime`, `length`, `offset`, `storageKey`, `multipartId`, `parts jsonb`, `tailSize`, `folder`, `metadata jsonb`, `status` (`active`/`completed`/`aborted`), `lockToken`, `lockedUntil`, `fileId`, `expiresAt`, `createdAt`, `updatedAt`.
- Một upload TUS tiếp tục được đang diễn ra: `offset` đã ghi, các phần multipart đã ghi tới giờ và kích thước object đuôi. `lockToken`/`lockedUntil` là lease một-writer mà mỗi `PATCH` giữ; `fileId` được đặt khi hoàn tất. Index `(siteId, status)` và một partial index trên `expiresAt` cho các upload đang chạy (lượt quét hết hạn). Migration `0051_upload_sessions`. Xem [Quản lý tài sản số](./features/digital-asset-management.md).
### `file_captions`
- `id`, `siteId`, `fileId` (video, FK cascade), `captionFileId` (file WebVTT, FK cascade), `locale`, `kind` (`subtitles`/`captions`/`descriptions`/`chapters`), `label`, `isDefault`, `createdBy`, `createdAt`, `updatedAt`.
- Các track phụ đề/caption của một video (#871); duy nhất theo `(siteId, fileId, locale, kind)`. Migration `0049_file_captions`. Xem [Quản lý tài sản số](./features/digital-asset-management.md).
### `video_assets`
- `id`, `siteId`, `fileId` (FK cascade, duy nhất theo site), `fileVersion`, `provider`, `providerAssetId`, `playbackId`, `status` (`uploaded`/`processing`/`ready`/`failed`), `error`, `attempts`, `durationMs`, `width`, `height`, `renditions jsonb`, `signedPlayback`, `submittedAt`, `readyAt`, `createdAt`, `updatedAt`.
- Trạng thái xử lý video của một file (#871), gắn với `fileVersion` lúc được gửi; thay file sẽ xếp hàng lại dòng này. Mọi lần ghi là compare-and-set trên status + version. Partial index trên `(status, updatedAt)` cho các dòng đang xếp hàng/đang xử lý (lượt quét). Migration `0048_video_assets`. Xem [Quản lý tài sản số](./features/digital-asset-management.md).

## Cá nhân hoá (`personalisation.ts`, #762)

### `audiences`
- `id`, `siteId`, `key` (duy nhất theo site), `name`, `description`, `rules jsonb` (`{ match, conditions[] }`), `priority`, `enabled`, `createdAt`, `updatedAt`.

### `content_variants`
- `id`, `siteId`, `subjectType` (`page`/`item`), `subjectId` (id của page hoặc item), `audienceId` (FK cascade), `overrides jsonb`, `status` (`draft`/`published`), `createdBy`, `createdAt`, `updatedAt`. Duy nhất theo `(siteId, subjectType, subjectId, audienceId)`.

### `variant_exposures`
- `id`, `siteId`, `day`, `subjectType`, `subjectId`, `audienceKey` (`_` = nội dung mặc định), `count`, `updatedAt`. Duy nhất theo `(siteId, day, subjectType, subjectId, audienceKey)`; chỉ tăng khi có consent phân tích, không lưu dữ liệu khách. Migration `0046_personalisation`. Xem [Cá nhân hoá](./features/personalisation.md).

## Thử nghiệm A/B (`experiments.ts`, #763)

### `experiments`
- `id`, `siteId`, `key` (duy nhất theo site), `name`, `hypothesis`, `subjectType` (`page`/`item`), `subjectId`, `goal`, `status` (`draft`/`running`/`stopped`/`completed`), `minSampleSize`, `startedAt`, `endedAt`, `winnerArm`, `createdBy`, `createdAt`, `updatedAt`.

### `experiment_arms`
- `id`, `siteId`, `experimentId` (FK cascade), `key` (`control` hoặc key khác), `name`, `weight`, `overrides jsonb`, `createdAt`, `updatedAt`. Duy nhất theo `(siteId, experimentId, key)`.

### `experiment_participants`
- `id`, `siteId`, `experimentId` (FK cascade), `visitorHash` (SHA-256 của `<experiment id>:<visitor id>`; bản thân id khách không bao giờ được lưu), `armKey`, `exposedAt`, `convertedAt`. Duy nhất theo `(siteId, experimentId, visitorHash)`: một exposure mỗi khách, và tối đa một chuyển đổi, chỉ được ghi trên một exposure có sẵn của cùng arm. Chỉ ghi khi có consent phân tích. Migration `0047_experiments`. Xem [Thử nghiệm A/B](./features/experiments.md).

## 5. UX state (`platform.ts`)

### `presets` (bookmark + view state)
- `id`, `siteId`, `bookmark` text nullable, `collection`, `userId?`, `roleId?`, `layout` (`tabular`/`cards`/`kanban`/`calendar`/`map`), `layoutQuery jsonb`, `layoutOptions jsonb`, `search`, `filter jsonb`, `icon`, `color`, `refreshInterval`.

### `dashboard_layouts` (migration `0056`, bảng vật lý `lumibase_dashboard_layouts`)
- `id`, `siteId`, `userId?` (null = bố cục mặc định của site), `layout jsonb` (`DashboardLayout` từ `@lumibase/contracts`), `updatedBy?`, `createdAt`, `updatedAt`. Một dòng cho mỗi `(siteId, userId)` và một bố cục mặc định cho mỗi site (hai partial unique index). RLS theo `site_id`.

### `translations` (UI strings + content)
- `id`, `siteId`, `language`, `namespace` (`ui`/`field`/`content`), `key`, `value`. Unique `(siteId, language, namespace, key)`.

## 6. Settings & Config (`platform.ts`)

### `settings` (key/value theo site)
- `id`, `siteId`, `key`, `value jsonb`, `scope` (`site`/`module`), `updatedAt`.
- Key `agentApprovals`: `{ ttlHours }`, thời gian chờ của một approval bị giữ lại (1–2160 giờ, `null` là không hạn; không đặt là 168). Được kiểm ở mọi đường ghi. Xem [Approval: chỉ người duyệt và hết hạn](./features/agent-harness-layer.md#55-approval-chỉ-người-duyệt-và-hết-hạn).

### `webhooks`
- `id`, `siteId`, `name`, `url`, `actions text[]`, `collections text[]`, `headers jsonb`, `status`, `secret`, `createdAt`.

## 7. Extensions + Marketplace (`platform.ts`)

### `extensions`
| Column | Type | Note |
|---|---|---|
| `id` | text PK |
| `siteId` | nullable text FK | null = global |
| `name`, `version` | text |
| `type` | text | `hook`/`endpoint`/`module`/`interface`/`display`/`layout`/`panel`/`operation` |
| `enabled` | boolean |
| `bundleUrl` | text | đường dẫn R2/S3 |
| `manifest` | jsonb |
| `capabilities` | jsonb | tập con của manifest đã được cấp |
| `installedBy`, `installedAt` |
| **Marketplace fields (POST-GA5)**: `signature`, `signatureAlg` (`ed25519`/`ed25519+ml-dsa-65`/`rsa-pss-sha256`), `publisherKeyId`, `publisher`, `marketplaceSlug`, `publishedAt`, `bundleSha256` |

Index: `(siteId, name)`, `(publisher, publishedAt)`, `marketplaceSlug`.

## 8. Translation Memory (`platform.ts`, POST-GA1)

### `translation_memory`
- `(sourceLang, targetLang, sourceText, targetText)` + `quality` (0-100), `source` (`human`/`mt`/`imported`), `provider`, `hits`, `context`.

### `glossary`
- Ràng buộc ở mức thuật ngữ: `rule` (`do-not-translate`/`prefer`/`forbidden`), `term`, `translation`, `note`.

## 9. Realtime / Notifications (`core.ts`)

### `notifications`
- `id`, `siteId`, `recipient` (userId), `sender?`, `subject`, `message`, `collection?`, `item?`, `status`, `createdAt`.

### `coedit_documents`, `coedit_updates` (cùng chỉnh sửa field, #854)
- `lumibase_coedit_documents`: một dòng cho mỗi field rich-text được cùng chỉnh sửa. `id`, `siteId`, `collectionId`, `itemId`, `versionKey` (`''` = chính item), `field`, `locale` (`''` = không đa ngôn ngữ), `generation`, `state bytea` (trạng thái Yjs ở checkpoint gần nhất), `projectedHash` (hash của giá trị checkpoint đó đã lưu), `createdAt`, `updatedAt`. Unique `(siteId, itemId, versionKey, field, locale)`; `(siteId, itemId) → items (siteId, id)` (cascade).
- `lumibase_coedit_updates`: các update đã được xác nhận kể từ checkpoint gần nhất. `id`, `siteId`, `documentId` (cascade), `generation`, `updateId` (unique theo tài liệu: request gửi lại chỉ được lưu một lần), `update bytea`, `userId → users (set null)`, `createdAt`.
- Cả hai nằm dưới RLS `site_isolation` (migration 0074). Con trỏ và vùng chọn không được lưu: chúng chỉ được phòng realtime chuyển tiếp. Xem [Cùng chỉnh sửa field](./features/co-editing.md).

### `realtime_permission_groups` (mask khi fan-out realtime, #353)
- `lumibase_realtime_permission_groups`: một dòng cho mỗi permission group và collection. `id`, `siteId`, `groupKey` (dấu vân tay các quyền đọc của một principal, nằm trong ticket realtime của studio), `collection` (tên), `permVersion` (permission version của site lúc group được biên dịch), `rule jsonb` (row rule với các biến gắn với principal đã được giải; `null` = mọi row), `fields jsonb` (danh sách field cho phép), `createdAt`, `lastSeenAt`. Unique `(siteId, groupKey, collection, permVersion)`; index `(siteId, collection, permVersion)`.
- Được ghi khi cấp ticket studio, được đường ghi item đọc để mask từng event realtime theo group. Dòng chậm từ hai permission version trở lên, hoặc không được thấy trong 30 ngày, bị dọn ở lần cấp ticket kế tiếp.
- Nằm dưới RLS `site_isolation` (migration 0086). Xem [Realtime / WebSocket](./features/websockets-realtime.md).

### `realtime_relay` (realtime giữa các replica Docker, #354)
- `lumibase_realtime_relay`: body của các message realtime liên replica quá lớn cho payload `NOTIFY` của Postgres (8000 byte). `id` (UUID ngẫu nhiên do transport sinh), `siteId`, `origin` (node id của hub publish), `body text` (message trên đường truyền), `createdAt`. Index `(siteId, createdAt)`. `UNLOGGED`, không có foreign key; các dòng bị xoá sau khoảng một phút.
- Chỉ được transport Postgres `LISTEN/NOTIFY` của Docker runtime dùng. Nằm dưới RLS `site_isolation` (migration 0087).

## 10. AI Copilot và Agent Harness (`ai.ts`)

Các bảng Copilot hiện có cung cấp lịch sử chat/HITL. Agent Harness mở rộng nền
tảng đó bằng lifecycle, tool, approval, artifact, evaluation và memory ở dạng
first-class. Xem [Agent Harness Layer](./features/agent-harness-layer.md) để nắm
contract phía người dùng và runtime.

### `ai_approvals`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | giữ ID hiện có; UUIDv7 cho approval organization |
| `siteId` | text nullable FK → sites CASCADE | cha approval thuộc site |
| `organizationId` | text nullable FK → organizations CASCADE | cha approval thuộc organization |
| `organizationRequester` | jsonb nullable | danh tính user hoặc API key yêu cầu |
| `result` | jsonb nullable | biên nhận người duyệt đã commit, có thể chứa key mới |
| `agentName` | text | default `'lumibase-copilot'` |
| `skillName` | text | từ `CORE_SKILLS` registry |
| `arguments` | jsonb | đối số skill |
| `status` | text | `pending` / `approved` / `rejected` |
| `context` | text nullable | message gốc của user |
| `createdAt`, `decidedAt` | timestamp |
| `decidedBy` | text FK → users SET NULL |

Index: `(siteId, status)`, `(organizationId, status)`.

Hành vi: Skill nguy hiểm (`schema:write` hoặc tên bắt đầu bằng `delete`) bắt buộc
tạo `ai_approvals` row chờ duyệt thay vì execute trực tiếp. Xem
[AI Copilot](./features/ai-copilot.md). Các hành vi harness nguy hiểm mới cũng ghi
kèm record `agent_approvals` (dạng tổng quát, có liên kết) khi phù hợp.

Migration `0025_organization_approvals` cho phép `siteId` nullable và thêm `organizationId`, `organizationRequester`, `result`. CHECK cho phép một cha site hoặc một cha organization; approval organization còn phải có thông tin bên yêu cầu. Cả hai cha đều xóa CASCADE. Cặp policy RLS restrictive/permissive cô lập biên nhận theo phạm vi site hoặc organization đang hoạt động.

Thao tác ghi MCP organization luôn chờ người duyệt. Kiểm tra lại quyền bên yêu cầu, ghi domain và biên nhận lưu dùng cùng transaction. Chỉ người được phép mới đọc được biên nhận chứa key mới; phản hồi danh sách và kết quả agent không chứa bí mật đó. Request chỉ thuộc organization không mượn site mặc định. ID của approval organization này là UUIDv7; ID approval hiện có vẫn hợp lệ.

### Các bảng harness `agent_*`

| Collection | Mục đích |
|---|---|
| `agent_goals` | Mục tiêu business do user, workflow hoặc generation template tạo ra |
| `agent_runs` | Từng lần thực thi, kèm status, budget, metrics và liên kết retry |
| `agent_plans` | Các step đã lập kế hoạch gắn với một run |
| `agent_tools` | Entry registry tool, kèm schema, owner, trạng thái enabled, capability, risk và rate policy |
| `agent_permissions` | Cấp capability theo agent/role/policy |
| `agent_tool_calls` | Record audit theo tenant cho từng tool call hoặc lần bị chặn |
| `agent_approvals` | Approval tổng quát cho plan, tool call, artifact và schema diff |
| `agent_artifacts` | Output sinh ra có version như schema diff, spec, seed data, prompt và migration |
| `agent_evaluations` | Kết quả evaluation, dùng làm cửa chặn trước approve/publish |
| `agent_memory` | Memory dài hạn theo scope, kèm provenance, confidence, expiry và embedding tuỳ chọn |

Mọi bảng harness đều có `siteId` và bắt buộc truy vấn qua filter theo tenant.

Ghi chú vận hành:

- `POST /api/v1/agent/generate-app` tạo artifact `page_spec`, `component_spec`, `seed_data`, `api_spec` và chạy evaluation cho từng artifact trước khi trả kết quả.
- `agent_runs.metrics.stopReason` ghi lý do hoàn tất hoặc dừng theo budget, ví dụ `completed`, `error`, `max_tool_calls`.
- `agent_tool_calls.cost` lưu token/cost estimate sau khi đã mask secret.
- `agent_runs.status` `waiting_user` (#710): run đã hỏi một người bằng `askUser` và đang đỗ tới khi câu hỏi được trả lời (`succeeded`, `stopReason: answered`), hết hạn (`failed`, `stopReason: question_timeout`) hoặc bị huỷ. Không đổi schema: câu hỏi là một dòng `agent_approvals` (xem bên dưới).
- Nếu cùng một goal fail ít nhất ba run và runtime có `QueueProvider`, run service enqueue `agent-dead-letter` với payload thất bại theo tenant.

### Các bảng kiểm tra bản nháp (Jev)

| Bảng | Mục đích |
|---|---|
| `lumibase_review_profiles` | Rubric kiểm tra có phiên bản; các dòng là bất biến, unique `(site_id, key, version)` |
| `lumibase_review_runs` | Một lần chạy decision của profile trên item hoặc snapshot, kèm provider, model, content hash và câu trả lời; bị xoá sau `DECISION_REVIEW_RETENTION_DAYS` |
| `lumibase_review_feedback` | Accept/edit/reject theo run, câu hỏi và principal; bị xoá cùng run |
| `lumibase_review_sessions` | Đo thời gian pilot (#516): một phiên biên tập từ lúc mở trình soạn thảo tới lần lưu đầu tiên, `mode` `baseline`/`assisted`, `duration_ms`, `locale`, `run_id` đã xem và `viewed_questions`. Không lưu nội dung. `run_id` được set null khi run bị xoá |
| `lumibase_ai_automation_actions` | Tự động hoá Jev (#518): một hành động metadata (`tag` / `route`) cho mỗi flow run, node và item, unique `(site_id, flow_run_id, node_id, item_id)`. `mode` `shadow`/`live`, `status`, `reason`, `proposed`, `previous`, `applied`, `approval_id`, `reverted_at`, cùng các id của chuỗi `revision_id`, `review_run_id` và `content_hash`. `review_run_id` được set null khi run bị xoá |

Cả năm bảng đều có `site_id` (FK cascade) và mọi truy vấn đều theo site. Cả năm bảng cũng nằm trong danh sách RLS `site_isolation` của `packages/database/migrations/rls-policies.sql`. Việc xoá theo thời hạn lưu trữ của `lumibase_review_runs` chạy lần lượt theo từng site, mỗi site một transaction có set `app.site_id` (`apps/cms/src/services/review-run-retention.ts`), nên vẫn xoá được trên database đã áp các policy đó.
Tắt pilot kiểm tra bản nháp không xoá dòng nào trong các bảng này.

### Các bảng Content OS (`content-os.ts`)

| Collection | Mục đích |
|---|---|
| `content_intents` | Trạng thái mong muốn được khai báo (SLO) theo collection: rule, cron schedule, budget, mức autonomy tối đa, maintenance window. `scan_cursor` để tiếp tục scan xác định; `semantic_scan_cursor` (migration 0022, J12) để tiếp tục [pass ngữ nghĩa](./features/jev-semantic-drift.md) có budget riêng |
| `content_drifts` | Vi phạm rule đã phát hiện; unique `(siteId, fingerprint)` dedupe việc phát hiện giữa các lần scan. `status` là `open`/`assigned`/`resolved`/`stale`, hoặc `unevaluated` cho một rule ngữ nghĩa không đánh giá được (cột text thường, không có CHECK constraint). Hàng ngữ nghĩa dùng `rule_type = 'semantic'` và `rule_key = <key>@v<version>:<profileVersion>:<contentHash>` |
| `agent_autonomy_grants` | Mức tin cậy đã đạt được theo (site, agentRole, capability): level 0–4, evidence, expiry |
| `agent_incidents` | Bằng chứng để hạ cấp và nguồn cho exception inbox (`veto`, `eval_fail`, `load_guard`, …) |
| `agent_freezes` | Kill-switch freeze (scope `site`/`role`); `liftedAt IS NULL` = đang active; đồng thời là audit trail |
| `agent_roles` | Thư viện role multi-agent với tập capability tối thiểu; harness enforce role ∩ grant |
| `constitutions` | Tập evaluator cho publish-gate, có version; định danh bằng hash sha256; mỗi site tối đa một bản `active` |
| `site_skills` | Site Skills (`site-skills.ts`, migration 0026): playbook được chèn vào các agent run khớp. Unique `(siteId, slug)`; `status` `draft`/`active`/`archived`; `riskClass`; các cột phạm vi `surfaces`, `tools`, `collections`, `triggers`, `requiredCapabilities`; `body`, `version`, `hash` hiện tại |
| `site_skill_versions` | Vết phiên bản bất biến của một site skill: unique `(skillId, version)`, `snapshot` nội dung, `hash` sha256, `source`/`sourceRef`, `changeNote`, tác giả. Cả hai bảng nằm trong danh sách RLS `site_isolation` |
| `agent_tool_secrets` | Bí mật của external-action tool (`ai.ts`, migration 0030). Unique `(siteId, name)`; `ciphertext` là envelope của `KeyProvider` gắn với site và tên, `keyId` là phiên bản khoá, `updatedBy` là quản trị viên. Không API nào trả về. Nằm trong tập RLS `site_isolation`. Xem [external-action tools](features/external-action-tools.md) |

Các cột Content OS thêm vào bảng có sẵn:

- `revisions`: `authorType`, `createdByRunId`, `model`, `constitutionHash`, `sources`, `confidence`, `staged`, `autoCommitAt` (provenance + staging cho veto).
- `items`: `pinnedFields` (Law Zero — các field mà một lần sửa của con người đã khoá lại, chặn agent ghi).
- `agent_goals`: `parentGoalId` (cây goal), `origin` (`user/reconciler/planner/flow`), `intentId`, `driftFingerprint`, `agentRole`.
- `agent_goals` (migration `0097`): `ownerAgent` (scope của key theo agent đã gửi goal; null với mọi bên khác) và `dispatchKey` (khoá chống trùng, duy nhất theo `(siteId, ownerAgent)`, các goal không có owner dùng chung một không gian tên).
- `agent_runs` (migration `0097`): `principalAgentScope`, agent scope mà run đã thực thi dưới quyền; nó quyết định key theo agent được đọc output nào. Index `(siteId, createdAt, id)`.
- `agent_approvals`: `kind` (`approval`/`veto`/`promotion`/`question`), `autoCommitAt`, `approverType` (`human`/`agent`), `approverRunId`. Dòng `question` (`askUser`, #710) dùng các cột sẵn có: `subject_id` là tool call `askUser` (`input` của nó chứa câu hỏi, options và context), `status` là `pending`/`answered`/`expired`/`cancelled`, `expires_at` là hạn chót, còn `decision_reason`/`decided_by`/`decided_at` ghi câu trả lời và người trả lời. Dòng `approval` nhận `expires_at` khi được giữ lại (null là không hạn, cũng là giá trị của dòng có từ trước v2.7.0) và kết thúc ở `expired` khi không ai quyết định kịp, hoặc ở `cancelled` khi run của nó bị huỷ trước (index `agent_approvals_expiry_due_idx` trên `site_id, expires_at` cho approval đang chờ, migration 0100); `approval_policy = 'human_required'` đánh dấu approval chỉ người mới duyệt được; `decided_by` tham chiếu `users` và là null khi agent reviewer không có user đã quyết định. Id approval mới là UUIDv7; id cũ giữ nguyên.

### Các bảng lấy cảm hứng từ Directus (`cms.ts`)

| Collection | Mục đích |
|---|---|
| `content_versions` | Nhánh draft song song có tên của một item, khác với `revisions` tuyến tính. Snapshot `data` của item + một `hash` của main tại thời điểm snapshot (phát hiện phân kỳ). Promote áp version lên main qua ItemService (ghi một revision). Unique `(siteId, collectionId, itemId, key)`. Xem `.kiro/specs/content-versioning`. |
| `dashboards` | Container dashboard Insights theo site (name/icon/color/note). |
| `panels` | Một visualization trên dashboard: `type` (metric/timeSeries/bar/pie/list/table), `position` (`{x,y,w,h}`), `query` (một `PanelQuery`), `options`. Aggregate chạy an toàn (whitelist field + scope siteId). Xem `.kiro/specs/insights-dashboard`. |
| `transform_presets` | Preset biến đổi ảnh có tên: `key` an toàn cho URL → một `TransformDsl` (`{ width?, height?, format?, quality?, fit?, focal? }`). Được resolve bởi `GET /media/:key?preset=<key>`. Unique `(siteId, key)`. Migration `0004_transform_presets`. Xem `.kiro/specs/image-transform-dsl`. |

## 11. Firebase Sync (`firebase-sync.ts`)

Xem [features/firebase-sync.md](./features/firebase-sync.md). Migration: `0000_lumibase_init` (đã hợp nhất).

## 11d. Change Feed (`cdc.ts` — spec cdc-extension-integration)

| Bảng | Mục đích |
|---|---|
| `lumibase_cdc_change_events` | Outbox transactional chỉ-ghi-thêm: một row cho mỗi mutation đã commit (`resource` `item`/`collection`/`field`/`setting` — mặc định `item`, migration `0008`; `collection`, `item_id`, `operation`, `payload` đã mask, `changed_fields`, actor/source, `occurred_at` — độ chính xác mili giây, cùng đơn vị với cursor của feed, migration `0092`; mặc định `lumibase_cdc_event_time()`, giờ UTC lúc ghi, migration `0094`). `type` của envelope là `<plural-resource>.<operation>`. Thứ tự feed = keyset `(occurred_at, id)`; `id` có `COLLATE "C"`. Index `(site_id, occurred_at, id)` và `(site_id, collection, occurred_at, id)`. |
| `lumibase_cdc_subscriptions` | Registry consumer + checkpoint (`cursor_occurred_at` + `cursor_id`), kind `pull`/`webhook`/`extension`, status `active`/`paused`/`dead`/`stale`, filters, `consecutive_failures`. Unique `(site_id, name)`. |
| `lumibase_cdc_deliveries` | Log chỉ-ghi-thêm cho từng lần thử gửi theo batch (attempt, status, http status, error message có giới hạn độ dài, duration). Được prune theo cùng cửa sổ retention với outbox. |
| `lumibase_cdc_pruned` | Event mới nhất mà retention đã xoá, một row cho mỗi site (`site_id` PK, `occurred_at`, `event_id`). Quyết định một cursor cũ có bỏ lỡ gì không (410). Migration `0094`. |

Cả bốn đều scope theo `site_id` với RLS `site_isolation`. Xem `docs/vi/features/cdc-change-feed.md`.

## 11c. External JWT auth (`external-auth.ts`)

### `auth_external_issuers`
- Issuer JWT ngoài được tin cậy, theo từng site. **Chỉ config public — không có secret** (chữ ký được verify dựa trên JWKS của issuer). `id`, `siteId` (FK sites, cascade), `issuer` (khớp claim `iss`), `jwksUri`/`discoveryUrl` (bắt buộc một trong hai), `audience` (jsonb: string|string[]), `algorithms` (jsonb: allowlist thuật toán bất đối xứng), `claimMapping` (jsonb: `{ email, roles, siteId?, externalId? }`), `roleMapping` (jsonb: `{ "<claim role>": { roleId|systemKey } }`), `defaultRoleId`, `jitProvisioning`, `clockSkewSeconds`, `enabled`, `createdAt`, `updatedAt`.
- Unique `(siteId, issuer)`; index `(siteId, enabled)`. Migration: `0000_lumibase_init` (đã hợp nhất). Xem [security/external-jwt-auth.md](./security/external-jwt-auth.md).

### `user_identities` (`social-auth.ts`, migration `0033`)
- Danh tính đăng nhập ngoài liên kết với một tài khoản: `id`, `userId` (FK users, cascade), `issuer`, `subject`, `emailAtLink`, `createdAt`. Unique `(issuer, subject)`; index trên `user_id`.
- `poolId` (migration `0080`): identity pool của tài khoản, do trigger `user_identities_pool_trg` điền và được composite FK `lumibase_user_identities_user_pool_fk` → `users (id, pool_id)` giữ khớp với tài khoản. Unique index giữ tên `user_identities_issuer_subject_unique`, nay trên `(pool_id, issuer, subject)`.
- **Identity-global** giống `users` — không có `site_id`, không chịu RLS; quyền truy cập site vẫn nằm ở `user_sites`. Migration `0033` backfill mọi `users.external_id` với issuer `urn:lumibase:external-id`. Xem [security/social-login.md](./security/social-login.md).

### `social_auth_providers` (`social-auth.ts`, migration `0033`)
- Cấu hình Google / Apple / GitHub theo site: `id`, `siteId` (FK sites, cascade), `provider`, `enabled`, `clientId`, `clientSecretCiphertext`, `appleTeamId`, `appleKeyId`, `applePrivateKeyCiphertext`, `allowedRedirectUris` (jsonb), `createdAt`, `updatedAt`. Unique `(siteId, provider)`; RLS `site_isolation`.
- Secret là envelope AES-GCM của KeyProvider, ràng buộc theo site + provider, không bao giờ lưu plaintext và không bao giờ được API trả về.

### `lumibase_firebase_sync_pipelines`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text | FK `sites.id` (cascade) |
| `name` | text | unique theo `(siteId, name)` |
| `target` | text | `firestore` / `rtdb` |
| `status` | text | `active` / `paused` / `error` |
| `statusMessage` | text | lỗi gần nhất (nullable) |
| `projectId` | text | Firebase project id |
| `credentialsEncrypted` | text | credential blob mã hoá AES-GCM (write-only) |
| `collections` | jsonb | machine-names; `[]` = mọi collection |
| `targetPath` | text | template, mặc định `{collection}` |
| `syncOnCreate` / `syncOnUpdate` / `syncOnDelete` | integer | 1/0 bật từng action |
| `lastSyncAt` | timestamp | lần sync thành công gần nhất |
| `lastSyncItemCount` | integer | nullable |
| `createdAt` / `updatedAt` | timestamp | |

### `lumibase_firebase_sync_log`
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `pipelineId` | text | FK `lumibase_firebase_sync_pipelines.id` (cascade) |
| `siteId` | text | FK `sites.id` (cascade) |
| `collection` / `itemId` | text | nguồn của thay đổi |
| `action` | text | `create` / `update` / `delete` |
| `result` | text | `success` / `error` |
| `errorMessage` | text | nullable |
| `durationMs` | integer | round-trip gọi Firebase REST |
| `recordedAt` | timestamp | index `(pipelineId, recordedAt)` |

---

## 11b. Nội dung có kiểm soát / nhạy cảm (`regulated.ts`)

Các bảng opt-in, chỉ thêm vào, phục vụ nhóm capability regulated-content-readiness. Cài đặt Tier 1 mặc định không bao giờ ghi vào chúng. Quy ước ID: `nanoid` cho tất cả (cả domain lẫn audit-grade), khớp với PK `audit_log` hiện có.

### `encryption_keys`
**Chỉ** metadata cho versioning/rotation key (Req 3.3) — không bao giờ lưu key material; bytes nằm trong `KeyProvider` của runtime (Workers Secrets / env).
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK nullable | null ⇒ key toàn cục |
| `keyId` | text | id version được nhúng trong envelope ciphertext (vd `v1`) |
| `status` | text | `active` (mã hoá dữ liệu mới) / `retired` (chỉ giải mã) |
| `algo` | text | mặc định `AES-GCM` |
| `createdAt`, `retiredAt` | timestamp |
Unique: `(siteId, keyId)`.

### `field_access_log`
Audit mọi lần đọc đã giải mã của field `pii`/`phi` (Req 6). Không bao giờ lưu giá trị đã giải mã; ghi theo batch, cách ly theo site bằng RLS.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `collection` | text |
| `recordIds` | jsonb | id các record bị ảnh hưởng (gộp lại với read dạng list) |
| `fields` | jsonb | tên các field đã giải mã |
| `actor`, `action`, `requestId` | text |
| `timestamp` | timestamp |
Index: `(siteId, timestamp)`, `(actor, timestamp)`.

### `content_reviews`
Record ký duyệt biên tập của con người (Req 9). `(siteId, itemId) → items (siteId, id)` với `ON DELETE SET NULL (item_id)`: xoá item sẽ xoá `itemId` và giữ `siteId`, để lịch sử review vẫn tồn tại sau khi xoá dữ liệu (Req 11.3). Dạng có danh sách cột cần PostgreSQL 15+.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `itemId` | text FK nullable | set null khi xoá item |
| `revisionId` | text |
| `requestedBy`, `decidedBy` | text FK users (set null) |
| `assignedTo` | text | user id hoặc role token |
| `status` | text | `pending`/`approved`/`rejected` |
| `reason` | text |
| `decidedAt`, `createdAt` | timestamp |
Index: `(siteId, status)`, `(siteId, assignedTo)`.

### `erasure_requests`
Lifecycle quyền được xoá theo GDPR (Req 11). Lưu **hash** của định danh chủ thể, không bao giờ plaintext; hỗ trợ dual-control.
| Column | Type | Note |
|---|---|---|
| `id` | text PK | nanoid |
| `siteId` | text FK |
| `scope` | jsonb | `{ collection, filter }` |
| `subjectHash` | text | hash của subject id (không bao giờ plaintext) |
| `reason` | text |
| `requestedBy`, `confirmedBy` | text FK users (set null) | `confirmedBy` = admin thứ hai (dual-control, Req 11.4) |
| `status` | text | `pending`/`confirmed`/`executing`/`completed`/`failed` |
| `recordCount` | integer |
| `createdAt`, `completedAt` | timestamp |
Index: `(siteId, status)`.

---

## 11d. Git Integration (`git-integration.ts`)

Kết nối GitHub/GitLab theo từng tenant + state PR/CI được cache, log webhook thô,
môi trường preview tạm thời và provenance commit↔content. Mọi bảng đều có
`site_id` (cascade) và được đăng ký cho RLS. Tên vật lý mang tiền tố `lumibase_`
(ADR-010). Migration `0009_git_integration`.

| Bảng (vật lý) | Mục đích | Cột chính |
|-------|---------|-------------|
| `lumibase_git_integrations` | Một kết nối repo cho mỗi `(site, provider, repo)` | `provider`, `repo_full_name`, `auth_method` (app\|pat), `installation_id`, `encrypted_token`, `webhook_secret_enc`, `status`, `scopes`, `sync_config` |
| `lumibase_git_pull_requests` | State PR/MR được cache | unique `(integration_id, number)`; `state`, `ci_status`, `mergeable`, `head_sha`, `preview_url`, `raw` |
| `lumibase_git_ci_runs` | CI run + jobs + ref tới log đã lưu | unique `(integration_id, provider_run_id)`; `status`, `jobs`, `duration_ms`, `log_ref` (blob của runtime) |
| `lumibase_git_webhook_events` | Event vào ở dạng thô (replay được) | unique `(provider, delivery_id)`; `event`, `payload`, `processed`, `error` |
| `lumibase_git_preview_envs` | Site preview tạm thời cho mỗi PR | unique `(pr_id)`; `ephemeral_site_id`, `status`, `url`, `expires_at` |
| `lumibase_git_provenance` | Liên kết commit/PR → content/schema/intent | `commit_sha`, `pr_number`, `collection`, `item_id`, `change_type` |

Token + webhook secret được mã hoá at rest qua `CryptoService` (AES-GCM, AAD ràng
buộc vào `{ siteId, integrationId, field }`); plaintext không bao giờ được lưu.

## 11e. Backend templates (`backend-templates.ts`)

Catalog template riêng của mỗi site (#902, epic #900) và plan cài đặt (#903).
Mọi bảng đều có `site_id` (cascade) và được đăng ký cho RLS. Migration
`0052_backend_templates`, `0053_backend_template_plans`,
`0054_backend_template_installations`, `0055_backend_template_review_hardening`.

| Bảng (vật lý) | Mục đích | Cột chính |
|-------|---------|-------------|
| `lumibase_backend_templates` | Mỗi `(site, slug)` một draft có thể sửa | `slug`, `display_name`, `draft` (jsonb), `draft_revision` (bộ đếm optimistic), `created_by` |
| `lumibase_backend_template_revisions` | Revision đã publish, bất biến | unique `(site_id, template_id, template_version)`; `digest` (`sha256:`), `document` (jsonb canonical), `published_by` |
| `lumibase_backend_template_plans` | Plan cài đặt có hạn dùng (#903); `site_id` = site đích | `source_kind`, `source_site_id`, `slug`, `template_version`, `digest`, `snapshot` (jsonb), `snapshot_digest`, `namespace_map`, `seed_pack`, `target_fingerprint`, `inventory`, `status`, `expires_at` |
| `lumibase_backend_template_installations` | Bản cài đã commit (#904), ghi trong transaction cài đặt | unique `(site_id, idempotency_key)` và `(site_id, plan_id)`; `payload_digest`, `digest`, `namespace_map`, `seed_pack`, `baseline`, `resources`, `effects_completed_at` |

## 11f. Chat agent (`chat-agent.ts`)

Content Agent truy cập từ Slack hoặc từ một webhook chung có chữ ký (#711). Cả ba
bảng đều có `site_id` (cascade) và được đăng ký cho RLS. Migration
`0057_chat_agent`.

| Bảng (vật lý) | Mục đích | Cột chính |
|-------|---------|-------------|
| `lumibase_chat_integrations` | Mỗi dòng là một Slack app hoặc webhook đã cài | `provider` (slack\|webhook), `name`, `external_id` (`team_id` của workspace Slack), `signing_secret_enc`, `bot_token_enc`, `enabled` |
| `lumibase_chat_user_links` | User chat → user LumiBase của cùng site | unique `(integration_id, external_user_id)`; `user_id` |
| `lumibase_chat_events` | Event đã nhận: chống xử lý trùng và thread → conversation | unique `(integration_id, event_key)`; `thread_key`, `external_user_id`, `conversation_id`, `status` |

Signing secret và bot token được mã hoá at rest qua `CryptoService`
(AES-GCM, AAD ràng buộc vào `{ siteId, collection: 'chat_integrations', field, recordId }`).
Một liên kết chỉ có hiệu lực khi user của nó vẫn là thành viên của site.
## 11e. Memberships & newsletters (`members.ts`, epic #672)

Migration `0059_members`, chỉ thêm mới. Mọi bảng có `site_id` và nằm trong danh sách RLS. Hướng dẫn: [features/memberships.md](./features/memberships.md).

| Bảng | Mục đích |
|---|---|
| `lumibase_member_settings` | Một dòng mỗi site: công tắc Portal, tự đăng ký, `redirect_uris` của magic link, newsletter mặc định, `signup_copy` theo locale |
| `lumibase_member_tiers` | Tier (`kind` `free`/`paid`, giá, `external_ids` cho nhà cung cấp thanh toán); `policy_id` → policy `member-tier:<key>` của tier |
| `lumibase_members` | Hồ sơ member: `email_lower` duy nhất theo site, `status` `free`/`paid`/`comped`, `tier_id`, `tier_expires_at`, `labels`, `user_id` (tài khoản subscriber, đặt ở lần đăng nhập Portal đầu tiên), bộ đếm email |
| `lumibase_member_newsletters` | Bật tắt newsletter theo từng member, PK `(member_id, newsletter_id)` |
| `lumibase_member_login_tokens` | Magic link: chỉ lưu `token_hash` SHA-256, `expires_at`, `consumed_at` dùng một lần |
| `lumibase_member_segments` | Bộ lọc segment đã lưu (tính trực tiếp, không bao giờ materialize) |
| `lumibase_newsletters` | Newsletter: người gửi, `audience`, theo dõi phải bật, layout |
| `lumibase_newsletter_sends` | Một issue mỗi (newsletter, collection, item): `segment_filter` đóng băng, body đã render, `link_base`, keyset `cursor`, lease, `counters` |
| `lumibase_newsletter_deliveries` | Một dòng mỗi người nhận, PK `(send_id, member_id)`: claim đúng một lần, `opened_at` / `clicked_at` |
| `lumibase_email_sequences` | Định nghĩa sequence: `trigger`, `trigger_options`, `steps` |
| `lumibase_sequence_enrollments` | Vị trí theo từng member: `step_index`, `next_run_at`, lease, `attempts` (số lần gửi thất bại của bước hiện tại; migration `0062_sequence_attempts`), `status` / `stopped_reason`; duy nhất `(sequence_id, member_id)` |
| `lumibase_sending_domains` | Domain, DKIM selector + public key + private key đã niêm phong, khoá next/previous cho việc xoay, `checks`, `status` |

Bình luận của người đọc (#725, migration `0060_comments`) và ActivityPub (#724, migration `0061_activitypub`), đều chỉ thêm mới, mọi bảng có `site_id` và nằm trong danh sách RLS:

| Bảng | Chứa |
|---|---|
| `lumibase_comment_settings` | Một dòng cho mỗi site: `enabled`, `access`, `moderation`, `collections`, `blockedTerms`, `maxLinks`, `editWindowMinutes`, `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` |
| `lumibase_comments` | `collectionId`, `itemId` (FK ghép tới item), `parentId`, `memberId` (cascade: bình luận của member bị xoá cùng member), `authorName`, `body`, `status`, `flags`, `ipHash` (có salt, cho bình luận ẩn danh), dấu kiểm duyệt |
| `lumibase_ap_settings` | Một dòng cho mỗi site: `enabled`, `baseUrl`, `handle`, hồ sơ, `collections`, public key của actor + private key đã niêm phong; `max_followers_per_domain`, `uncapped_follower_domains`, `follower_limit_*` (số lần giới hạn follower từ chối, cho admin) |
| `lumibase_ap_followers` | Actor từ xa, inbox, shared inbox, handle; `actor_domain` (được đếm cho giới hạn theo domain) kèm `actor_domain_rule` (phiên bản quy tắc; dòng cũ được tick tính lại), `key_id` (khoá đã ký Follow) và `public_key_pem` (khoá đó, được ghim cho Undo / Delete của follower), `last_delivered_at`, `failure_streak`, `first_failure_at`, `last_failure_at` (lịch sử delivery để prune; migration `0063_ap_follower_state`, `0064_ap_follower_history`, `0065_ap_drop_inbox_pending`). Unique `(siteId, actorUri)`, index `(site_id, actor_domain)`, `(site_id, inbox_url)`, `(site_id, shared_inbox_url)` |
| `lumibase_ap_objects` | Item → object id, hash của nội dung đã gửi, `deletedAt` (dẫn tới `Update` / `Delete`) |
| `lumibase_ap_activities` | Outbox, chỉ ghi thêm; `public = false` với `Accept` |
| `lumibase_ap_deliveries` | Một POST có chữ ký cho mỗi inbox: `status`, `attempts`, `nextAttemptAt`, `lastError`. Unique `(activityId, inboxUrl)` |

## 11g. Content Environments (`environments.ts`, migration `0071`)

Một environment là một site con (một dòng `sites` bình thường trong
organization của origin). Ba bảng ghép nó với origin. Xem
[Content Environments](./features/content-environments.md).

### `lumibase_environments`
- `id` (nanoid), `siteId` = **origin** (FK cascade), `environmentSiteId` = site con (unique, FK cascade), `key` (unique trong mỗi origin), `name`.
- `status` (`forking` | `ready` | `merging` | `failed` | `archived`, CHECK), `statusReason`, `contentScope` (jsonb `{ mode: 'none' | 'all' | 'collections', collections? }`).
- `forkCursor` (jsonb: phase, chỉ số collection, id cuối, số đếm), `leaseOwner`, `leaseUntil` — các bước resumable của fork.
- `forkedBy` (FK users, set null), `forkedAt`, `mergedAt` (lần content promote gần nhất), `createdAt`, `updatedAt`.
- `site_id` là origin, không phải site con, để một kết nối scoped theo origin dưới `LUMIBASE_DB_RLS=enforce` liệt kê và khoá được các environment của nó.

### `lumibase_environment_lineage`
- `id`, `siteId` = site con, `environmentId` (FK cascade), `kind` (`collection` | `field` | `relation` | `item` | `file` | `folder`, CHECK), `collection`.
- `envRowId`, `originRowId` (null cho dòng tạo trong environment và chưa được promote). Item giữ nguyên id khi fork, nên với `item` thì `envRowId = originRowId`.
- `baseHash` (SHA-256 của `baseSnapshot`), `baseSnapshot` (trạng thái của origin lúc fork hoặc lúc promote gần nhất; giá trị mã hoá lưu dạng `{ "$enc": "<sha256>" }`, không bao giờ lưu rõ), `baseRevisionId` (chỉ để truy vết), `external` (tham chiếu chỉ đọc: item ở origin nằm ngoài phạm vi nội dung).
- Unique `(environmentId, kind, envRowId)` và, khi `originRowId` khác null, `(environmentId, kind, originRowId)`.

### `lumibase_environment_merge_runs`
- `id`, `siteId` = origin, `environmentId`, `kind` (`schema` | `content` | `merge` | `revert`), `status` (`running` | `succeeded` | `failed` | `reverted`; migration `0072`).
- `plan` (jsonb, không kèm nội dung item), `outcomes` (jsonb `[{ collection, itemId, action, outcome, reason?, revisionId?, revert? }]`; ở merge run, `revert` giữ những gì cần cho hoàn tác: `versionAfter`, các giá trị origin bị thay — field mã hoá được niêm phong bằng key provider — và base trước đó. API không bao giờ trả nó), `counts`, `error`, `startedBy`, `startedAt`, `finishedAt`.
- Áp dụng ở nền (migration `0073`): `job` (jsonb: các bước theo thứ tự, principal đã bắt đầu run và các giá trị merge tuỳ chỉnh được niêm phong bằng key provider; bị xoá khi run kết thúc), `cursor` (số bước đã xong), `lockToken` (khoá environment mà run đang giữ), `leaseOwner` / `leaseUntil` (worker đang chạy nó), `inFlight` (một chunk đã bắt đầu mà chưa lưu: worker kế tiếp đối chiếu từng bước với revision của chính run trước khi ghi). Partial index `environment_merge_runs_job_idx` trên `(status, leaseUntil)` khi `job` có giá trị.

Cả ba bảng nằm trong danh sách RLS `site_isolation`. Site con còn mang setting
dành riêng `environment.origin` (`{ originSiteId, key }`).

## 11h. Lịch sử thay đổi tính năng (`feature-catalog.ts`, migration `0096`)

### `lumibase_feature_changes`
- `id` (uuidv7, nên cũng là thứ tự thời gian và con trỏ phân trang), `siteId` (FK cascade), `featureKey`, `kind` (`change` | `rollback`, CHECK), `source` (`agent_approval` | `rest_catalog` | `rest_flags` | `settings_api`, CHECK).
- `targets` (jsonb): từng công tắc hoặc trường config mà thay đổi chạm tới, kèm giá trị trước và sau. Với flag, `null` nghĩa là site chưa từng chọn. Với trường config, `null` là một giá trị; trường chưa được đặt thì không có thuộc tính `before` / `after`.
- `actorType` (`user` | `api_key`, CHECK), `actorUserId`, `actorApiKeyId`: principal có thẩm quyền đã ghi thay đổi. `requestedByAgent`, `requestedByUserId`, `approvalId`: ai đã yêu cầu, khi bên yêu cầu là agent. Không có khoá ngoại, nên xoá một user không xoá bằng chứng.
- `reason`, `revertsChangeId` (có giá trị đúng khi `kind = 'rollback'`, CHECK), `descriptorSchemaVersion`, `cmsVersion`, `createdAt`.
- Unique `(siteId, revertsChangeId)` khi có giá trị: một thay đổi chỉ được rollback nhiều nhất một lần. Index `(siteId, id)` và `(siteId, featureKey, id)`.

Chỉ ghi thêm: không code nào sửa hay xoá một dòng, và rollback là một dòng mới. Lịch sử bắt đầu từ thay đổi đầu tiên trên phiên bản này; không backfill gì. Bảng nằm trong danh sách RLS `site_isolation`, nên hãy áp lại `rls-policies.sql` sau khi migrate nếu bạn dùng file đó.

## 12. Indexing & RLS

- Bắt buộc index `(siteId, …)` ở mọi bảng domain.
- Áp dụng Drizzle helper `scopeSite(siteId)` ở tầng repo.
- Defence-in-depth: với `LUMIBASE_DB_RLS=enforce`, `withDb()` (`apps/cms/src/middleware/db.ts`) chạy mỗi câu của request trong transaction riêng có set `app.site_id`, và `withRls()` (`apps/cms/src/middleware/rls.ts`) fail closed nếu db của request chưa được scope. Mặc định tắt (B130).
- Các policy nằm ở `packages/database/migrations/rls-policies.sql`. Operator tự áp file này; `pnpm db:migrate` không áp. Mỗi bảng trong danh sách có hai policy cùng predicate: `site_isolation` (RESTRICTIVE) và `site_isolation_permit` (PERMISSIVE). Ngoại lệ là `lumibase_extensions`, các dòng global (`site_id IS NULL`) của bảng này vẫn hiện. Khi `app.site_id` chưa set thì không dòng nào của bảng có scope hiện ra.
