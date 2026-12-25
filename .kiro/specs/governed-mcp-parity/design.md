# Design Document — `governed-mcp-parity` (v2.8.0 · E04)

> Đọc cùng `requirements.md`. Mọi `file:line` là theo `74cc5ce`. **[Giả định]** = chưa mở code để
> kiểm; implementer kiểm lại trước khi dựa vào.
> Đường dẫn rút gọn: `mcp/` = `packages/mcp-server/src/`, `cms/` = `apps/cms/src/`.

## 1. Tóm tắt thiết kế

Ba việc, theo thứ tự giao:

1. **Một bảng khai báo operation** (`@lumibase/contracts`) + **một factory** (`cms/modules/governed-operations/`)
   biến mỗi dòng của bảng thành một `SkillDefinition` có gate bắt buộc. Phần viết tay cho mỗi tool
   chỉ còn một hàm `run` vài dòng gọi đúng hàm service của route REST. Binding stdio, schema chuẩn,
   cờ `humanOnly` / `dangerous`, bảng trong docs và các test đều suy ra từ bảng.
2. **Ba cụm tool** giao độc lập, rủi ro cao trước: A phân quyền (18) → B schema, dữ liệu, hệ thống
   (19) → C biên tập và nội dung (16).
3. **Bỏ fallback im lặng**: tool đã có binding không bao giờ rơi về REST (F1); tool chưa có binding
   vẫn chạy REST ở `auto` nhưng nói rõ trong kết quả (F2), và nhánh đó biến mất khi cụm cuối xong.

Không migration, không bảng mới, không release flag mới (O-3). Một dòng thêm vào `ai-harness.ts`.

## 2. Kiểm kê lại (Requirement 1)

Số đo tại `74cc5ce`, đếm tĩnh từ `mcp/tools/*.ts` và hai bảng trong `mcp/governed.ts`; khớp với số
`S16` chốt (`mcp/__tests__/g2-transport-contract-repro.test.ts:369-392`): **93 mutation tool = 40
governed + 53 gọi REST thẳng** (48 `no-skill`, 5 `contract-narrower-than-tool`). `GOVERNED_TOOLS` có
41 dòng vì `get_user_answer` chỉ đọc. Tool tổ chức `org:*` và tool của extension không nằm trong số
này: chúng luôn đi qua endpoint governed (`mcp/governed.ts:447-456`, `mcp/index.ts:22-24`).

Cột **Class hôm nay** của bảng 2.1 là class hiệu lực tính từ code: `human-only` nếu tên thuộc
`IRREVERSIBLE_SKILLS` ∪ `NEVER_AUTONOMOUS_SKILLS` (`cms/services/approval-human-only.ts:18-53`) hoặc
khai `humanOnly: true`; `approval` nếu `isControlPlaneSkill` đúng (`cms/services/ai-harness.ts:432-445`);
còn lại `autonomous-capable`.

### 2.1 Đã governed (40 mutation + 1 đọc) — không đổi trong epic này

| Tool stdio | Skill | Class hôm nay | Ghi chú |
|---|---|---|---|
| `create_item`, `update_item` | `createItem`, `updateItem` | autonomous-capable | Leo thang theo trạng thái nội dung (#578, `ai-harness.ts:511-526`) |
| `delete_item` | `deleteItem` | approval | theo tên `delete*` |
| `delete_collection`, `delete_field`, `delete_relation` | cùng tên camelCase | human-only | `IRREVERSIBLE_SKILLS` |
| `create_relation` | `createRelation` | approval | capability `schema:create` |
| `delete_role`, `delete_policy` | `deleteRole`, `deletePolicy` | human-only | `IRREVERSIBLE_SKILLS` |
| `create_flow` | `createFlow` | human-only | `NEVER_AUTONOMOUS_SKILLS` |
| `delete_flow`, `run_flow` | `deleteFlow`, `runFlow` | approval | **B352** (owner quyết) |
| `ask_user` | `askUser` | autonomous-capable | harness-only (#710) |
| `get_user_answer` | `getUserAnswer` | (đọc) | harness-only |
| `create_intent` | `createIntent` | human-only | D9 |
| `delete_intent` | `deleteIntent` | approval | |
| `upsert_setting`, `delete_setting` | `upsertSetting`, `deleteSetting` | human-only | `NEVER_AUTONOMOUS_SKILLS` |
| `create_translation`, `update_translation`, `delete_translation` | cùng tên | approval | `dangerous: true` |
| `create_webhook`, `update_webhook` | cùng tên | human-only | `NEVER_AUTONOMOUS_SKILLS` |
| `delete_webhook` | `deleteWebhook` | approval | **B352** |
| `propose_feature_change`, `rollback_feature_change` | cùng tên | human-only | harness-only; `cms/modules/feature-catalog/agent-tools.ts:153-156` **[Giả định]** cho tool thứ hai |
| `create_api_key`, `rotate_api_key`, `revoke_api_key` | cùng tên | human-only | |
| `invite_user`, `update_user`, `remove_user` | cùng tên | human-only | |
| `create_team`, `delete_team`, `add_team_member`, `remove_team_member` | cùng tên | approval | `dangerous: true` |
| `install_extension`, `update_extension`, `uninstall_extension` | cùng tên | human-only | |
| `create_cdc_subscription` | `createCdcSubscription` | human-only | D9 |
| `delete_cdc_subscription` | `deleteCdcSubscription` | approval | theo tên; capability `cdc:manage` không có hậu tố ghi (ghi nhận, không sửa ở đây) |

"Reversible" của nhóm này không khai báo ở đâu ngoài `IRREVERSIBLE_SKILLS`; epic không đổi. Phép
đối chiếu "skill có yếu hơn REST không" mới làm cho 6 trong 40 tool (`mcp/governed.ts:50-55` tự nói
vậy); đối chiếu 34 tool còn lại là **B370**, ngoài phạm vi.

### 2.2 Cụm A — mặt phẳng phân quyền (18 tool, rủi ro cao nhất)

Gate REST của cả cụm: guard control-plane (`cms/middleware/control-plane-access-guard.ts:11-46,53-64`)
— admin người của site, org key được admin site, hoặc dev admin. Route API key còn đòi user principal
(`cms/routes/api-keys.ts:298-299`). Logic nghiệp vụ của role/policy **nằm ngay trong route**, không
có hàm service: đó là phần việc thật của cụm này (§5.3).

| Tool | Route REST | Code phía sau hôm nay | Reversible | Skill | Class đề xuất |
|---|---|---|---|---|---|
| `create_role` ⁿ | `POST /roles` | route `cms/routes/roles.ts:119`; skill cũ gọi `AccessService.createRole` (`ai-harness.ts:1930-1949`) | có (xoá) | `createRole` (mở rộng `systemKey`) | human-only (đã) |
| `update_role` | `PATCH /roles/:id` | route `roles.ts:210` (sàng role public, #1202) | có (patch ngược) | `updateRole` | human-only |
| `attach_role_policy` | `POST /roles/:id/policies` | route `roles.ts:304` (policy managed, role public, xung đột) | có | `attachRolePolicy` | human-only |
| `detach_role_policy` | `DELETE /roles/:id/policies/:pid` | route `roles.ts:366` | có | `detachRolePolicy` | human-only (O-6) |
| `assign_role_user` | `POST /roles/:id/users` | route `roles.ts:386` (quy tắc uỷ quyền #1067) | có | `assignRoleUser` | human-only |
| `remove_role_user` | `DELETE /roles/:id/users/:uid` | route `roles.ts:423` | có | `removeRoleUser` | human-only (O-6) |
| `create_policy` ⁿ | `POST /policies` | route `cms/routes/policies.ts:117`; skill cũ gọi `AccessService.createPolicy` (`ai-harness.ts:1974`) | có | `createPolicy` (mở rộng 5 thuộc tính) | human-only (đã) |
| `update_policy` | `PATCH /policies/:id` | route `policies.ts:152` | có | `updatePolicy` | human-only |
| `add_policy_permission` | `POST /policies/:id/permissions` | route `policies.ts:209` (managed, sàng public) | có | `addPolicyPermission` | human-only |
| `update_policy_permission` | `PATCH /policies/:id/permissions/:permId` | route `policies.ts:239` | có | `updatePolicyPermission` | human-only |
| `delete_policy_permission` | `DELETE /policies/:id/permissions/:permId` | route `policies.ts:267` | có (thêm lại) | `deletePolicyPermission` | human-only (O-6) |
| `attach_policy_user` | `POST /policies/:id/users` | route `policies.ts:284` (managed, xung đột) | có | `attachPolicyUser` | human-only |
| `detach_policy_user` | `DELETE /policies/:id/users/:userId` | route `policies.ts:339` | có | `detachPolicyUser` | human-only (O-6) |
| `attach_api_key_role` | `POST /api-keys/:id/roles` | route `cms/routes/api-keys.ts:568` **[Giả định]** logic trong route | có | `attachApiKeyRole` | human-only |
| `detach_api_key_role` | `DELETE /api-keys/:id/roles/:roleId` | route `api-keys.ts:636` | có | `detachApiKeyRole` | human-only (O-6) |
| `attach_api_key_policy` | `POST /api-keys/:id/policies` | route `api-keys.ts:651` | có | `attachApiKeyPolicy` | human-only |
| `detach_api_key_policy` | `DELETE /api-keys/:id/policies/:policyId` | route `api-keys.ts:720` | có | `detachApiKeyPolicy` | human-only (O-6) |
| `apply_access_import` | `POST /access/import[?mode=]` | `AccessImportService.apply` (`cms/routes/access.ts:30-64`) | **không** (ghi đè hàng loạt) | `applyAccessImport` | human-only |

ⁿ = `contract-narrower-than-tool` hôm nay (`mcp/governed.ts:143-145`).

Vì sao cả cụm là `human-only`: mỗi thao tác đổi **ai được làm gì**. Đó đúng là lý do
`createRole` / `createPolicy` đã nằm trong `NEVER_AUTONOMOUS_SKILLS` (`approval-human-only.ts:28-37`);
để `attachRolePolicy` ở mức thấp hơn `createPolicy` sẽ vô hiệu chính quy tắc đó (tạo policy cần
người, gắn một policy admin có sẵn thì không).

### 2.3 Cụm B — schema, dữ liệu và hệ thống (19 tool)

| Tool | Route REST | Gate REST | Service | Reversible | Skill | Class đề xuất |
|---|---|---|---|---|---|---|
| `create_collection` ⁿ | `POST /collections` | `schema:create` (`cms/routes/collections.ts:187-188`) | `SchemaService.createCollection` | có | `createCollection` (mở rộng) | approval (đã, theo capability) |
| `update_collection` | `PATCH /collections/:name` | `schema:update` (`collections.ts:216-217`) | `SchemaService` **[Giả định]** | có | `updateCollection` | approval |
| `upsert_field` | `PUT /collections/:name/fields/:field` | `schema:update` (`collections.ts:261-262`) | `SchemaService` **[Giả định]** | có điều kiện (đổi kiểu có thể mất dữ liệu) | `upsertField` | approval |
| `apply_schema` | `PUT /collections/:name/schema` | `schema:migrate` (`collections.ts:462-463`) | `SchemaService` + guard thay đổi rủi ro **[Giả định]** | **không** (xoá field) | `applySchema` | human-only |
| `restore_backup` | `POST /admin/restore` | site admin (`cms/routes/admin.ts:58`) + guard control-plane | trong route `admin.ts:156` **[Giả định]** | **không** | `restoreBackup` | human-only |
| `register_materialization` | `POST /materialize` | guard control-plane | trong route `cms/routes/materialize.ts:60` | có (drop) | `registerMaterialization` | approval |
| `refresh_materialization` | `POST /materialize/:id/refresh` | guard control-plane | trong route `materialize.ts:141` | có (dữ liệu dẫn xuất) | `refreshMaterialization` | approval |
| `drop_materialization` | `DELETE /materialize/:id` | guard control-plane | trong route `materialize.ts:247` | có (đăng ký lại; dữ liệu dẫn xuất) | `dropMaterialization` | approval |
| `delete_media` | `DELETE /media/:key` | `media:delete` (`cms/routes/media.ts:559-560,240-251`) | trong route **[Giả định]** | **không** **[Giả định]** không có thùng rác | `deleteMedia` | human-only |
| `install_marketplace_extension` | `POST /marketplace/extensions/:slug/install` | `extensions:install` (`cms/routes/marketplace.ts:543-544,50-62`) | trong route | có (gỡ) | `installMarketplaceExtension` | human-only (code mới, như `installExtension`) |
| `publish_extension` | `POST /marketplace/publish` | `extensions:configure` (`marketplace.ts:638-644,832-839`) | trong route | **không** (ghi catalog **toàn cục**, `site_id` null) | `publishExtension` | human-only |
| `update_cdc_subscription` | `PATCH /cdc/subscriptions/:id` | site admin (`cms/modules/cdc/routes.ts:600-623` **[Giả định]** router change-feed dùng cùng guard) + guard control-plane | `SubscriptionService` | có | `updateCdcSubscription` | human-only (đổi đích gửi = kênh ra ngoài mới, cùng lý do D9) |
| `cdc_subscription_replay` ⁿ | `POST /cdc/subscriptions/:id/replay` | như trên | `SubscriptionService` (`ai-harness.ts:2655`) | **không** (đã gửi ra ngoài) | `replayCdcSubscription` (mở rộng `cursor`) | approval (đã) |
| `update_flow` ⁿ | `PATCH /flows/:id` | `requireFlowAdmin` (`cms/routes/flows.ts:55-66,147`) | skill `updateFlow` sẵn có (`cms/services/flow-agent-tools.ts:219-225`) | có (revision, E06) | `updateFlow` (tool thêm `base_updated_at`) | human-only (đã) |
| `update_intent` | `PATCH /agent/intents/:id` | guard control-plane + `canWriteIntents` (`cms/routes/intents.ts:41-44,99-100`) | `IntentService.update` | có | `updateIntent` | human-only (đổi ngân sách và trần autonomy của agent: agent tự nới cổng) |
| `pause_intent` | `POST /agent/intents/:id/pause` | như trên (`intents.ts:121-122`) | `IntentService.pause` | có | `pauseIntent` | approval |
| `resume_intent` | `POST /agent/intents/:id/resume` | như trên (`intents.ts:131-132`) | `IntentService.resume` | có | `resumeIntent` | approval |
| `scan_intent` | `POST /agent/intents/:id/scan` | như trên (`intents.ts:161`) | `IntentService` **[Giả định]** | có | `scanIntent` | approval |
| `update_team` | `PATCH /teams/:id` | `requireSiteAdmin` (`cms/routes/teams.ts:10,71`) | trong route / `AccessService` **[Giả định]** | có | `updateTeam` | approval (như `createTeam`) |

Ghi chú: `canWriteIntents` so `auth.roles` với chuỗi `'admin'`, nên chỉ bootstrap/dev admin qua được
(`intents.ts:41-44`; cùng họ lỗi mà #472 đã mô tả ở `cms/services/governed-capabilities.ts:20-30`).
Skill dùng gate `site-admin` thật; đây là một điểm skill **đúng hơn** REST, không yếu hơn. Sửa route
là **B371**, ngoài phạm vi.

### 2.4 Cụm C — biên tập và vận hành nội dung (16 tool)

| Tool | Route REST | Gate REST | Service | Reversible | Skill | Gate của skill | Class đề xuất |
|---|---|---|---|---|---|---|---|
| `create_release` | `POST /releases` | **[Giả định]** trong service, chưa đọc hết | `ReleaseService.create` (`cms/services/release-service.ts:129`) | có | `createRelease` | `site-admin` (tạm, O-5) | approval (`publishAt` đặt lịch công bố) |
| `update_release` | `PATCH /releases/:id` | **[Giả định]** trong service, chưa đọc hết | `ReleaseService.patch` (`:178`) | có | `updateRelease` | `site-admin` (tạm) | approval |
| `publish_release` | `POST /releases/:id/publish` | **[Giả định]** trong service; `publish` dùng item service của người gọi (`cms/routes/releases.ts:49-60`) | `ReleaseService.publish` (`:284`) | có điều kiện | `publishRelease` | `site-admin` (tạm) + item service gắn Requester | approval |
| `delete_release` | `DELETE /releases/:id` | **[Giả định]** trong service, chưa đọc hết | `ReleaseService.delete` (`:275`) | **không** | `deleteRelease` | `site-admin` (tạm) | approval (theo tên) |
| `submit_review` | `POST /editorial/:collection/:id/submit-review` | **[Giả định]** trong service, chưa đọc hết | `EditorialService.submitReview` (`cms/services/editorial-service.ts:237`) | có | `submitReview` | `collection-permission(update)` | autonomous-capable |
| `approve_content` | `POST /editorial/:collection/:id/approve` | **[Giả định]** trong service, chưa đọc hết | `EditorialService.approve` (`:256`) | có (unpublish) | `approveContent` | `site-admin` (tạm) | approval (đưa nội dung ra công khai) |
| `reject_content` | `POST /editorial/:collection/:id/reject` | **[Giả định]** trong service, chưa đọc hết | `EditorialService.reject` (`:261`) | có | `rejectContent` | `site-admin` (tạm) | autonomous-capable |
| `create_preset` | `POST /presets` | chủ preset hoặc admin (`cms/routes/presets.ts:156-180,199`) | trong route `presets.ts:183` | có | `createPreset` | `owner-or-admin` | autonomous-capable |
| `update_preset` | `PATCH /presets/:id` | như trên, theo chủ **hiện tại** (`presets.ts:227-245`) | trong route | có | `updatePreset` | `owner-or-admin` | autonomous-capable |
| `delete_preset` | `DELETE /presets/:id` | như trên (`presets.ts:271-286`) | trong route | **không** | `deletePreset` | `owner-or-admin` | approval (theo tên) |
| `create_share` | `POST /shares` | chỉ user principal (`cms/routes/shares.ts:104-107`) + quy tắc của `ShareService` **[Giả định]** | `ShareService.create` | có (revoke) | `createShare` | `user-principal` | approval (tạo liên kết công khai tới nội dung) |
| `revoke_share` | `POST /shares/:id/revoke` | chỉ user principal (`shares.ts:144-147`) | `ShareService.revoke` | **không** | `revokeShare` | `user-principal` | autonomous-capable (hướng siết) |
| `upsert_tm` | `POST /tm` | `lumibase_translation_memory:create` (`cms/routes/translation-memory.ts:94-104,156`; `cms/services/translation-access.ts:45-60`) | service TM **[Giả định]** | có | `upsertTm` | `permission` | autonomous-capable |
| `update_tm` | `PATCH /tm/:id` | `…:update` (`translation-memory.ts:196`) | như trên | có | `updateTm` | `permission` | autonomous-capable |
| `delete_tm` | `DELETE /tm/:id` | `…:delete` (`translation-memory.ts:225`) | như trên | **không** | `deleteTm` | `permission` | approval (theo tên) |
| `translate_text` | `POST /tm/translate` | `lumibase_machine_translation:create` + `…memory:read` (`translation-memory.ts:287`) | như trên; tốn quota trả tiền | **không** (đã tiêu) | `translateText` | `permission` | autonomous-capable (trong ngân sách) |

"`site-admin` (tạm)" nghĩa là: research chưa đọc hết phép kiểm của hai service này, nên skill chọn gate
chặt nhất hợp lý; implementer đọc service, đối chiếu với điều phối (O-5), rồi gate đổi ở **một dòng**
nếu cần. Chặt hơn REST là hướng được phép; yếu hơn thì không.

### 2.5 Tổng

| | Tool | Skill mới | Skill sẵn có cần mở rộng schema | Route phải tách logic ra service |
|---|---|---|---|---|
| A | 18 | 16 | 2 (`createRole`, `createPolicy`) | roles (6), policies (7), api-keys (4) |
| B | 19 | 16 | 3 (`createCollection`, `replayCdcSubscription`, `updateFlow` chỉ sửa tool) | materialize (3), admin restore (1), media (1), marketplace (2) |
| C | 16 | 16 | 0 | presets (3) |
| **Tổng** | **53** | **48** | **5** | |

## 3. Ba cụm và thứ tự

| Thứ tự | Cụm | Vì sao ở vị trí này | Giao độc lập được không |
|---|---|---|---|
| 0 | Nền: bảng, factory, registry test, bỏ F1 | Mọi cụm dùng; bỏ F1 không phụ thuộc cụm nào | Có: sau slice 0 chưa có skill mới nhưng 40 tool cũ hết rơi im lặng |
| 1 | **A** phân quyền | Hậu quả nặng nhất nếu agent bị nhiễm prompt: tự cấp quyền. Cũng là cụm nhiều logic trong route nhất, nên cần review kỹ nhất | Có |
| 2 | **B** schema, dữ liệu, hệ thống | Mất dữ liệu không đảo ngược (`apply_schema`, `restore_backup`, `delete_media`), code mới, kênh ra ngoài | Có |
| 3 | **C** nội dung | Đảo ngược được, gần với item CRUD đã governed | Có |
| 4 | Dọn: xoá `UNGOVERNED_MUTATIONS` và F2 | Chỉ làm được khi cả ba cụm xong | Chỉ sau 1–3 |

Mỗi cụm là một bộ ba file (`contracts/…/operations/<cụm>.ts`, `cms/…/handlers/<cụm>.ts`,
test của cụm) cộng các commit tách logic route. Cắt một cụm không làm hỏng cụm khác: tool của cụm bị
cắt ở lại `UNGOVERNED_MUTATIONS` với lý do cũ, và Requirement 7.5 nói rõ trong kết quả là chúng chưa
được quản trị.

## 4. Hợp đồng khai báo

### 4.1 Bảng operation (`packages/contracts/src/agent-tools/operations/`)

```ts
// types.ts — chỉ dữ liệu, không import gì của server (gói stdio cũng dùng file này)
export type OperationClass = 'autonomous-capable' | 'approval' | 'human-only';

export interface GovernedOperation<S extends z.ZodType = z.ZodType> {
  skill: string;                  // 'attachRolePolicy'
  tool: string;                   // 'attach_role_policy'
  cluster: 'access' | 'system' | 'content';
  rest: `${'POST' | 'PATCH' | 'PUT' | 'DELETE'} /${string}`;  // 'POST /roles/:id/policies'
  input: S;                       // z.object({...}).strict()
  rename?: Record<string, string>;// tham số stdio → tham số skill, khi camelCase không đủ
  gate: OperationGate;            // BẮT BUỘC
  class: OperationClass;          // BẮT BUỘC
  reversible: boolean;            // BẮT BUỘC
  description: string;
}

// access.ts
export const ACCESS_OPERATIONS = [
  {
    skill: 'attachRolePolicy',
    tool: 'attach_role_policy',
    cluster: 'access',
    rest: 'POST /roles/:id/policies',
    input: z.object({ id, policyId: id, mergeConflicts: z.boolean().optional() }).strict(),
    gate: { kind: 'site-admin' },
    class: 'human-only',
    reversible: true,
    description: 'Attach a policy to a role. Always needs the approval of a person.',
  },
  // …
] as const satisfies readonly GovernedOperation[];
```

`index.ts` gộp ba mảng thành `GOVERNED_OPERATIONS`, xuất `OPERATION_SKILL_NAMES`,
`operationByTool`, `operationBySkill`, và nối schema của chúng vào `AgentToolSchemas`
(`packages/contracts/src/agent-tools/schemas.ts`) để `validateAgentToolInput` và `jsonSchemaFor`
(`ai-harness.ts:2752-2757`) thấy chúng như mọi skill khác.

Thân `input` là hình dạng **body của route** cộng tham số đường dẫn, lấy từ đúng đối tượng Zod mà
route parse (đã được ghim ở `mcp/__tests__/fidelity/golden/rest-body-schemas.json`, sinh bởi
`cms/services/__tests__/mcp-rest-body-golden.test.ts`). Bảng `REST_BODIES`
(`mcp/__tests__/fidelity/rest-bindings.ts:24-…`) đã có sẵn ánh xạ tool → route cho mọi tool
ungoverned: dùng nó làm đầu vào, rồi xoá dòng tương ứng khi tool chuyển sang bảng operation.

### 4.2 Gate

```ts
export type OperationGate =
  | { kind: 'site-admin' }                                   // admin của site
  | { kind: 'permission'; all: ReadonlyArray<readonly [collection: string, action: string]> }
  | { kind: 'collection-permission'; collectionArg: string; action: 'create' | 'update' | 'delete' }
  | { kind: 'owner-or-admin' }                               // presets: chủ là Requester, hoặc admin
  | { kind: 'user-principal' };                              // shares: không nhận API key
// Có thể kết hợp: gate: [{ kind: 'site-admin' }, { kind: 'user-principal' }]  (mọi phần tử phải qua)
```

| Gate | Tương ứng REST | Cách kiểm trong CMS (cho một `MagicContext`) |
|---|---|---|
| `site-admin` | guard control-plane; `requireSiteAdmin`; `requireFlowAdmin` | `new PermissionService({ db, ctx }).bundle()).admin === true` — đúng phép `formToolsFor` dùng (`cms/modules/forms/routes.ts:110-112`) |
| `permission` | `requireSchemaPermission`, `requireMediaPermission`, `requireInstallPermission`, `translationPermissionRefusal` — tất cả là `PermissionService.canAccess(collection, action)` (`cms/routes/schema-permissions.ts:29-45`, `media.ts:240-251`, `marketplace.ts:50-62`, `translation-access.ts:54-60`) | cùng lời gọi `canAccess`, admin đi qua như REST |
| `collection-permission` | quyền item trên collection đích | `canAccess(args[collectionArg], action)` |
| `owner-or-admin` | `assertScopeAllowed` (`presets.ts:156-180`) | hàm service dùng chung sau khi tách (§5.3) |
| `user-principal` | `shares.ts:104-107` | `ctx.userId` có và principal không phải API key |

Không có `kind: 'none'` và không có `custom`: một operation cần phép kiểm chưa có trong danh sách thì
thêm một `kind` mới có test riêng, không nhét hàm tuỳ ý vào bảng.

### 4.3 Factory (`cms/modules/governed-operations/factory.ts`)

```ts
export function operationSkills(
  context: OperationContext | undefined,      // dựng theo request: governedOperationsFor(c)
  requester: () => MagicContext | null,       // Requester khi approval thực thi; null khi gọi thẳng
  touched: () => void,
): Record<string, OperationSkill>
```

Với mỗi operation, factory dựng:

| Trường của `SkillDefinition` | Suy ra từ |
|---|---|
| `name`, `description` | bảng |
| `requiredCapabilities` | `site-admin` → `['<cluster>:<verb>']` (không bundle nào phát ra, chỉ marker `admin` thoả — `cms/services/effective-capability-service.ts:195-229`); `permission` trên `schema` → chính capability đó; các gate còn lại → `['items:write']` làm sàn thô (xem K-2). Luôn có hậu tố ghi (Requirement 1.5) |
| `humanOnly` | `class === 'human-only'` |
| `dangerous` | `class !== 'autonomous-capable'` |
| `precheck` | `authorize(gate, principal)` + kiểm đích tồn tại (đọc, không ghi) — nên không approval nào được tạo cho lời gọi chắc chắn bị từ chối (`SkillDefinition.precheck`, `ai-harness.ts:142-148`) |
| `handler` | chuỗi cố định dưới đây |

Chuỗi của `handler`, giống hệt mẫu forms (`cms/modules/forms/agent-tools.ts:128-141`), không
operation nào bỏ được bước nào vì chỉ factory viết nó:

1. `context` vắng → `SkillError('NOT_CONFIGURED')`.
2. `principal = requester() ?? context.caller()`; vắng cả hai → `SkillError('FORBIDDEN')` (B354:
   fail closed, không dùng giá trị dự phòng).
3. `authorize(operation.gate, principal)`; sai → `SkillError('FORBIDDEN')`.
4. `touched()` (an toàn retry, #453).
5. `HANDLERS[operation.skill](args, context.for(principal))` — phần viết tay.

`HANDLERS` được khai `satisfies { [K in OperationSkillName]: OperationHandler<K> }`: thêm một dòng
vào bảng mà thiếu handler thì **không biên dịch được**; thừa handler cũng vậy.

`context.for(principal)` trả các service đã gắn với principal đó (`db`, `siteId`, `systemDb`,
`cache`, actor để audit, `itemService` gắn Requester qua đúng cơ chế
`reboundItemService` — `ai-harness.ts:4481-4521`). Handler **không** nhận `c`, nên không lấy nhầm
quyền của Decider.

### 4.4 Đổi class (B352, O-6)

- Operation trong bảng: sửa trường `class` — một dòng. Test Requirement 1.4 tự xác nhận class hiệu
  lực khớp.
- File golden `packages/contracts/src/agent-tools/operations/__golden__/classes.json`
  (`{ "attachRolePolicy": "human-only", … }`) được test so với bảng, để việc đổi class **hiện ra
  thành một diff riêng** trong review và bảng trong docs sinh từ nó.
- Sáu skill của B352 (`runFlow`, `triggerDeployment`, `promoteExperimentWinner`,
  `applyThemeOverrides`, `deleteWebhook`, `deleteFlow`) là skill **sẵn có**, không thuộc bảng: đổi
  chúng vẫn là thêm tên vào `NEVER_AUTONOMOUS_SKILLS` như hôm nay (một dòng mỗi skill). Epic không
  chuyển chúng vào bảng, để không đụng hành vi đang chạy.
- Hạ class xuống dưới `human-only` chỉ có tác dụng với operation trong bảng: tên nằm trong
  `approval-human-only.ts` luôn thắng (`:65-70`).

### 4.5 Phía stdio (`mcp/governed.ts`)

`GOVERNED_TOOLS` = các dòng viết tay hôm nay **cộng** các dòng sinh từ bảng:

```ts
export const GOVERNED_TOOLS = {
  ...HAND_WRITTEN_BINDINGS,                                   // 41 dòng hiện có, không đổi
  ...Object.fromEntries(GOVERNED_OPERATIONS.map((op) => [op.tool, { skill: op.skill, rename: op.rename }])),
};
```

Handler REST của tool được giữ nguyên trong `mcp/tools/*.ts` cho chế độ `off`. Tham số tool stdio
không đổi tên; `toSkillArgs` (`mcp/governed.ts:243-256`) làm phép snake → camel, `rename` lo chỗ lệch.

### 4.6 Ví dụ đầu–cuối

Agent (stdio, token của một admin người, site bật `content-os.mcp`) gọi:

```json
{ "name": "attach_role_policy", "arguments": { "id": "role_editors", "policyId": "pol_publish" } }
```

stdio gửi `tools/call { name: "attachRolePolicy", arguments: { id, policyId } }` tới
`POST /api/v1/mcp`. Kết quả:

```json
{ "status": "pending_approval", "approvalSpace": "agent", "agentApprovalId": "apv_…", "runId": "run_…" }
```

và tool trả văn bản `Not executed — pending approval. / Approval id: apv_… / Decide at: POST
/api/v1/agent/approvals/{approvalId}/decide` (`mcp/tools/_shared.ts:114-151`). Một người đăng nhập
trực tiếp duyệt → handler chạy với quyền hiện tại của Requester → `{ status: "executed", data }`.
Cùng lời gọi bằng API key: HTTP 403 `CONTROL_PLANE_FORBIDDEN` (§8.3). Cùng lời gọi khi site tắt
`content-os.mcp`: `Refused: [GOVERNANCE_UNAVAILABLE] …` (§7).

## 5. Phía CMS

### 5.1 Đăng ký

- `cms/services/ai-harness.ts`: **một dòng** trong `buildCoreSkills`, cạnh dòng forms (`:2740-2741`):
  `Object.assign(skills, operationSkills(services.governedOperations, services.requester ?? (() => null), () => services.markTouched?.()));`
  cộng một trường `governedOperations?` trong `SkillServices` và dòng chuyển tiếp ở constructor
  (cạnh `forms: config.forms`, `:3105`). Đăng ký **bên trong** `buildCoreSkills` là bắt buộc: backstop
  admin của MCP tra `CORE_SKILLS` tĩnh (`cms/routes/mcp.ts:411-420`).
- `cms/routes/mcp.ts`: `governedOperations: governedOperationsFor(c)` (cạnh `forms`, `:226`), và tên
  operation có gate `site-admin` thêm vào `adminToolNames` (`:176`) để không quảng bá cho người không
  dùng được.
- Đường thực thi approval: harness dựng ở `cms/routes/ai.ts:203-245` nhận cùng trường. **[Giả định]**
  đây là harness phục vụ cả hai endpoint decide; slice 0 phải liệt kê đủ 8 nơi `new AISecureHarness(`
  (`agent-run-worker.ts:390`, `ai-chat-run-worker.ts:140`, `ai-automation-ops.ts:292`,
  `routes/ai.ts:203,498,762,817`, `routes/mcp.ts:178`) và ghi rõ nơi nào có context, nơi nào cố ý
  không (worker → `NOT_CONFIGURED`).
- **Không** thêm metadata vào `packages/ai-skills/src/skills.ts` (O-4). **[Giả định]** không có test
  đòi mọi core skill có mặt ở đó; nếu có, sinh metadata từ bảng thay vì viết tay.

### 5.2 Requester và approval

Harness đã làm phần khó: lưu `requestedByPrincipal` lúc park (`routes/mcp.ts:254-262`), giải lại
Requester lúc thực thi và giao nhau với Decider (`ai-harness.ts:4424-4445`), từ chối approval không
có Requester (`:4622-4637`), và cung cấp `requester()` cho skill module (`:3032,3107`). Factory chỉ
dùng các cổng đó; nó không thêm logic approval.

Hệ quả cho B354: operation skill không bao giờ chạy với "principal dự phòng". Requester vắng →
`FORBIDDEN`. Quyết định rộng hơn của B354 vẫn là của owner.

### 5.3 Tách logic route ra service

Hợp đồng nói "gọi chung một service, cùng các phép kiểm". Ở role, policy, preset, materialize,
restore, media và marketplace, phép kiểm nghiệp vụ nằm trong handler của route. Mỗi slice vì vậy có
hai commit tách bạch:

1. **Chuyển nguyên vẹn** thân handler vào `cms/services/<miền>-operations.ts` thành hàm
   `(deps, input) => Result`, ném lỗi có mã (`SkillError`-tương thích, giữ mã và HTTP status cũ);
   route chỉ còn parse → gọi → map lỗi. Không đổi hành vi; test REST sẵn có phải xanh không sửa.
2. Thêm dòng vào bảng + handler gọi hàm đó.

Ví dụ `POST /roles/:id/policies` (`roles.ts:304-365`) → `attachRolePolicy(deps, { roleId, policyId,
mergeConflicts })`, giữ ba phép từ chối theo đúng thứ tự: policy managed (409), sàng role public,
báo cáo xung đột; rồi `bumpPermissionVersion`.

Cái được tách là **thao tác**, không phải middleware: guard control-plane vẫn ở chuỗi `api.use`
(`cms/index.ts:367`), còn skill kiểm gate qua `authorize`. Hai đường kiểm quyền khác nhau cho cùng
một thao tác là điểm có thể lệch — đó là lý do có parity test (§6).

### 5.4 Điều đã cân nhắc và loại

| Phương án | Vì sao loại |
|---|---|
| **Skill gọi lại route REST trong tiến trình** (`app.request`) — generic nhất: 53 tool, một handler, quyền trùng khít theo cấu trúc | (1) Approval phải chạy dưới quyền **Requester**; request thật duy nhất có lúc duyệt là của Decider. Muốn chạy như Requester phải có một kênh nội bộ "đúc" principal — đúng loại bề mặt epic này không nên thêm. (2) Chạy bằng header của Decider thì `withAdminChangeAudit` ghi Decider là tác giả và RBAC theo hàng dùng quyền Decider: agent được nhiều hơn principal của nó. (3) Middleware chạy lần hai (rate limit, idempotency, entitlement). (4) Trái dòng "gọi chung một service" của hợp đồng |
| **Viết tay 48 `SkillDefinition`** như 80 skill cũ trong `ai-harness.ts` | 48 chỗ có thể quên gate; gate trở thành quy ước chứ không phải cấu trúc; đụng file 5.5k dòng mà E05/E10 cũng thêm dòng |
| **Sinh skill tự động từ OpenAPI / router Hono** | Route không khai gate dưới dạng dữ liệu; class và reversible không suy ra được; sinh tự động sẽ mặc định cho qua |
| **Gate là hàm tuỳ ý trong bảng** | Không so sánh được, không vẽ được ma trận, bảng contracts phải import code server |
| **Chuyển sáu skill B352 vào bảng ngay** | Đổi hành vi đang chạy không cần thiết; owner chưa quyết |
| **Thêm `fallback` làm giá trị thứ tư của `LUMIBASE_MCP_GOVERNED`** | §7.4 |

## 6. Ma trận quyền và parity test

Ma trận cho một operation (✓ = chạy hoặc park; ✗ = từ chối, không side effect):

| Principal (Requester) | REST | Skill, gate `site-admin` | Skill, gate `permission` / `owner-or-admin`, class `autonomous-capable` | Skill, gate bất kỳ, class `approval` / `human-only` |
|---|---|---|---|---|
| Admin người của site | ✓ | ✓ (park nếu class đòi) | ✓ | ✓ park |
| Thành viên có đúng quyền của route, không admin | theo route | ✗ `CONTROL_PLANE_FORBIDDEN` / `FORBIDDEN` | ✓ | ✗ `CONTROL_PLANE_FORBIDDEN` (backstop, §8.3) |
| Thành viên không có quyền đó | ✗ | ✗ | ✗ `FORBIDDEN` | ✗ |
| API key của site có quyền của route | theo route (✗ trên đường control-plane) | ✗ | ✓ trừ gate `user-principal` | ✗ `CONTROL_PLANE_FORBIDDEN` |
| API key phạm vi agent (E03) | ✗ trên control-plane | ✗ | theo quyền | ✗ |
| Principal của site khác | ✗ | ✗ | ✗ | ✗ |
| Phiên frontend / anonymous / publishable key | ✗ | ✗ | ✗ | ✗ |

Bất biến mà parity test khẳng định cho **từng** operation, trên Postgres thật, hai site:

- **P1 (không yếu hơn):** với mỗi principal trong bộ, `REST từ chối ⇒ skill từ chối`.
- **P2 (không chéo tenant):** principal site B gọi với id của site A → từ chối / `NOT_FOUND`, dữ liệu
  site A không đổi.
- **P3 (Requester, không phải Decider):** Requester park → bị hạ quyền → admin duyệt → `denied`
  `FORBIDDEN`, không side effect.
- **P4 (không replay):** một approval đã thực thi không thực thi lần hai; args của approval không đổi
  được sau khi park (dựa trên cơ chế E02; test khẳng định cho ít nhất một operation mỗi cụm).
- **P5 (class):** operation `human-only` không được API key, agent reviewer hay phiên impersonation
  duyệt (dùng lại bộ principal của `cms/services/__tests__/tool-registry-human-only.db.integration.test.ts`).

Test viết **theo bảng**: một file helper `parity-harness.ts` nhận `(operation, fixture)`; mỗi cụm
chỉ cung cấp fixture (tạo đích, args hợp lệ, cách quan sát side effect). Thêm operation mà không có
fixture → test "mọi operation có fixture" đỏ.

Đột biến bắt buộc (bỏ phép kiểm → test phải đỏ; ghi kết quả vào báo cáo):

| Đột biến | Test phải đỏ |
|---|---|
| Bỏ bước 3 (`authorize`) trong factory | P1 của mọi operation |
| `principal = context.caller()` thay vì `requester() ?? …` | P3 |
| Bỏ `where site_id` trong một hàm service vừa tách | P2 của operation đó |
| Đặt `humanOnly: false` cho một operation `human-only` | P5 + Requirement 1.4 |
| Bỏ một phép từ chối nghiệp vụ khi tách route (ví dụ policy managed) | test mã lỗi của operation đó |
| Cho `dispatch` trả `undefined` khi probe thất bại | test F1 (§7) |
| Xoá một dòng khỏi `MUTATION_EXCEPTIONS` | registry test (§9) |

## 7. Bỏ fallback im lặng (Requirement 7)

### 7.1 Hôm nay

`governedModeFromEnv` (`mcp/governed.ts:274-279`): mặc định `auto`. Ở `auto`, `dispatch` trả
`undefined` khi probe thất bại (`:403-424`) và wrapper chạy handler REST (`mcp/tools/index.ts:99-101`).
Cảnh báo đi ra stderr một lần mỗi site (`mcp/governed.ts:366-381`). `content-os.mcp` mặc định tắt
(`cms/modules/release-flags/registry.ts:169-176`), nên **cài đặt mặc định là không governed**.

### 7.2 Sau epic

| Chế độ | Tool có binding, governance khả dụng | Tool có binding, governance **không** khả dụng | Mutation tool chưa có binding |
|---|---|---|---|
| `auto` (mặc định) | qua harness | **từ chối `GOVERNANCE_UNAVAILABLE`** (trước: REST im lặng) | REST + dòng "ungoverned" trong kết quả (F2, tạm thời) |
| `on` | qua harness | từ chối `GOVERNANCE_UNAVAILABLE` | từ chối `UNGOVERNED_TOOL` |
| `off` | REST | REST | REST |

Sau slice dọn (cột cuối không còn tool nào) `auto` ≡ `on`; cả hai tên được giữ để cấu hình cũ không vỡ.

Kết quả từ chối:

```text
Refused: [GOVERNANCE_UNAVAILABLE] "delete_item" must run through the agent harness, but it is not
available for site "acme" (MCP_DISABLED: the content-os.mcp switch is off).
Nothing was changed.
To fix: turn on content-os.mcp for this site (a site admin, in Studio → Settings → Features), or
start this server with LUMIBASE_MCP_GOVERNED=off to accept writes without agent governance.
```

kèm `isError: true` và `structuredContent: { status: 'denied', code: 'GOVERNANCE_UNAVAILABLE', reason }`.

Thay đổi code nhỏ: `dispatch` không còn trả `undefined` ở chế độ khác `off`; wrapper bỏ
`?? (await handler(args))` cho nhánh đó; `harnessOnly` (`mcp/tools/_shared.ts:35-42`) dùng cùng mã.
Dòng F2 được thêm ở wrapper cho tool `isMutationTool && !binding` khi chế độ là `auto`.

### 7.3 Đường nâng cấp

1. **Trước khi nâng:** CHANGELOG + docs "Upgrade" nói: từ `@lumibase/mcp-server` 2.8.0, tool ghi cần
   `content-os.mcp` bật **hoặc** `LUMIBASE_MCP_GOVERNED=off`.
2. **Lúc khởi động:** server probe site cấu hình sẵn; nếu không khả dụng, in một dòng stderr (không
   chặn khởi động; tool đọc vẫn chạy).
3. **Lúc gọi:** thông báo trên, nằm trong kết quả tool nên model và người dùng đều thấy.
4. **Lối ra:** `LUMIBASE_MCP_GOVERNED=off` — một biến môi trường, không cần đổi gì ở server.
5. **Quay lại:** hạ gói stdio về 2.7.x; server không đổi hành vi nào phụ thuộc.

Bật `content-os.mcp` là việc của người: agent đề xuất được qua `proposeFeatureChange` nhưng tool đó
là harness-only, nên một site đang tắt MCP không tự bật được bằng agent — đúng hướng D4.

### 7.4 Cân nhắc và loại

| Phương án | Vì sao loại |
|---|---|
| Giữ `auto` như cũ, chỉ đưa cảnh báo vào kết quả tool | Lời gọi vẫn ghi mà không qua quản trị; "nói rõ" không phải "quản trị". Chỉ chấp nhận cho F2 vì ở đó chưa có skill để chuyển sang |
| Giá trị mới `fallback` = `auto` cũ | Giữ nguyên chế độ lỗi dưới tên khác; người vận hành nhiều site có thể chạy hai tiến trình (một `off`, một mặc định). Thêm sau được nếu có nhu cầu thật (B375) |
| Bỏ luôn `off` | Không bảo vệ được gì: token vẫn gọi REST (Requirement 9). `off` là lối ra trung thực |
| Mặc định `on` ngay ở slice 0 | 53 tool chưa có binding sẽ bị từ chối với mọi người dùng mặc định trước khi có skill thay thế |

## 8. Hành vi khi hỏng

### 8.1 Bảng

| Tình huống | Hành vi | Side effect |
|---|---|---|
| Site tắt `content-os.mcp` | `GOVERNANCE_UNAVAILABLE` (reason `MCP_DISABLED`) | không |
| Probe lỗi mạng / 5xx | `GOVERNANCE_UNAVAILABLE` (reason = thông điệp lỗi); lần gọi sau probe lại (`governed.ts:388`) | không |
| Lỗi mạng **sau khi** `tools/call` đã gửi | Lỗi trả nguyên văn; **không** thử lại và không rơi về REST (thao tác có thể đã park hoặc đã chạy) | không rõ — thông báo nói vậy |
| Tool bị tắt trong tool registry của site | `denied` theo mã sẵn có của harness; không rơi về REST | không |
| Kill switch bật | từ chối bởi harness, như mọi skill | không |
| Gate từ chối | `FORBIDDEN`, không approval | không |
| Đích không tồn tại | `NOT_FOUND` từ `precheck`, không approval | không |
| Approval được duyệt nhưng Requester mất quyền | `denied` `FORBIDDEN`; approval kết thúc | không |
| Approval được duyệt, đích đã đổi/xoá trong lúc chờ | mã của service (`NOT_FOUND`, `CONFLICT`, `FORM_CHANGED`-kiểu với `update_flow`) | không |
| Handler ném giữa chừng | như mọi skill: `touched()` đã gọi nên không tự retry (#453) | theo service (giữ transaction như route) |
| Approval của operation skill còn pending sau khi hạ phiên bản CMS | harness từ chối skill không tồn tại; approval hết hạn theo TTL (E02) | không |
| `restore_backup` với payload lớn hơn giới hạn args của approval | `VALIDATION` nêu giới hạn và đường thay thế (REST / Studio). Giới hạn: **[Giả định]** 1 MiB, implementer đo giới hạn thật của cột args trước khi chốt | không |

### 8.2 Khác biệt đã biết so với REST (đều theo hướng chặt hơn)

- **K-1:** skill control-plane (class `approval` / `human-only`, tên `delete*`, capability `schema:*`
  ghi) chỉ admin **người** gọi được qua MCP; API key thì không, kể cả khi REST cho (§8.3).
- **K-2:** operation `autonomous-capable` có gate không phải `site-admin` dùng `items:write` làm sàn
  capability thô. Một principal có đúng quyền của route (ví dụ chỉ `lumibase_translation_memory:create`)
  nhưng không có quyền ghi item nào sẽ bị từ chối. Sửa gốc là cho resolver phát capability cho các
  pseudo-collection đó — file của epic khác; ghi backlog **B376**.
- **K-3:** release và quyết định biên tập đòi `site-admin` cho tới khi gate của chúng được chốt (O-5).
- **K-4:** `delete_preset` theo tên là control-plane, nên người không phải admin không xoá được preset
  của chính mình qua stdio governed (qua Studio/REST thì vẫn được).

### 8.3 Backstop admin của MCP — ràng buộc phải biết trước

`cms/routes/mcp.ts:330-356`: `tools/call` tới skill control-plane đòi `isAdminPrincipal(auth)` hoặc
`grant.controlPlaneAdmin`; `resolveApiKey` cố ý trả `controlPlaneAdmin: false`
(`cms/services/effective-capability-service.ts:429-440`). Vậy **API key của site không gọi được skill
control-plane nào qua governed path** — đúng với 40 tool hôm nay, và sẽ đúng với phần lớn 53 tool
mới. Người dùng stdio bằng API key sẽ thấy `CONTROL_PLANE_FORBIDDEN` ở những tool mà trước đây (F2)
REST cho họ. Đây là thay đổi hành vi lớn nhất của epic với người dùng; nó được chấp nhận ở O-2,
ghi trong upgrade note, và **không** được "sửa" bằng cách nới backstop trong epic này.

## 9. Registry test (Requirement 8)

File: `mcp/__tests__/governed-registry.test.ts` (thay phần đếm của `S16`; `S16` giữ lại và gọi chung
helper để hai nơi không lệch).

1. Đăng ký mọi tool (`registerAllTools`, dispatcher `null`) với client giả: mọi phương thức ghi lại
   `(method, path)` và trả `{}`.
2. Với mỗi tool, tổng hợp args từ `inputSchema` (bộ sinh nhỏ: `string → 'x'`, `literal → giá trị`,
   `number → 1`, `enum → phần tử đầu`, object/array đệ quy; đã có bộ tương tự cho schema chuẩn ở
   `cms/services/__tests__/g2-agent-tool-schemas.test.ts:115` — dùng lại ý, không import chéo gói).
3. `behaviouralMutation(tool)` = có request không phải `GET` ngoài `READ_ONLY_POST_PATHS`
   (`mcp/client.ts:53-63`), hoặc tool là harness-only có skill ghi.
4. Khẳng định: (a) `behaviouralMutation ⇒ isMutationTool`; (b) `isMutationTool ∧ ¬behaviouralMutation`
   chỉ gồm danh sách ngoại lệ có lý do; (c) mọi mutation có binding hoặc (tạm) nằm trong
   `UNGOVERNED_MUTATIONS`; (d) bảng operation ↔ tool đăng ký ↔ `AgentToolSchemas` khớp hai chiều;
   (e) số đếm chốt.
5. Phía CMS, `cms/modules/governed-operations/__tests__/registry.test.ts`: mọi `skill` trong bảng có
   trong `CORE_SKILLS`; class hiệu lực = class khai báo; capability có hậu tố ghi; golden class khớp.

Vì sao không chỉ dựa `isMutationTool`: nó khớp theo động từ đầu tên; một tool tên `mark_done` hay
`send_digest` gọi `POST` sẽ lọt cả tripwire lẫn `LUMIBASE_READ_ONLY`. Bốn tool đã từng lọt đúng kiểu
đó (`mcp/governed.ts:218-228`).

## 10. Mô hình đe doạ

Tài sản: quyền trong site (role/policy/key), schema và dữ liệu, kênh ra ngoài, cổng duyệt.
Kẻ tấn công: (T-a) nội dung do người dùng cung cấp đi vào ngữ cảnh của agent (prompt injection);
(T-b) agent hoặc tích hợp giữ một token hợp lệ nhưng ít quyền; (T-c) người thuê site khác.

| # | Đe doạ | Biện pháp trong thiết kế | Test |
|---|---|---|---|
| 1 | Agent bị nhiễm prompt tự cấp quyền (`attachRolePolicy` policy admin cho key của nó) | Cả cụm A `human-only`; chỉ Local human decider duyệt; approval hiện đúng args | P5 |
| 2 | Agent ít quyền dùng skill để làm điều REST cấm | Gate bắt buộc theo cấu trúc; kiểm ở `precheck` và trong handler | P1 + đột biến |
| 3 | Agent park một thao tác rồi nhờ admin duyệt để chạy bằng quyền admin | Thực thi với quyền **hiện tại của Requester**; giao với Decider | P3 |
| 4 | Duyệt một lần, chạy nhiều lần; đổi args sau khi duyệt | Cơ chế approval của E02; không thêm đường thực thi mới | P4 |
| 5 | Chéo tenant qua id trong args | Hàm service giữ `site_id`; RLS là lớp hai | P2 |
| 6 | Agent tự hạ class của một skill | Class chỉ ở code; `agent_tools` không có tiếng nói (`ai-harness.ts:3630-3632`); `updateIntent` và mọi thao tác cổng là `human-only` | Requirement 1.4, P5 |
| 7 | Agent tắt governance bằng cách ép fallback (làm probe thất bại, hoặc gọi khi site tắt MCP) | Bỏ F1: thất bại = từ chối | test F1 + đột biến |
| 8 | Tool ghi mới lọt qua vì tên không giống động từ ghi | Registry test theo hành vi | §9 |
| 9 | Approval nhiều đến mức người duyệt bấm bừa | Không mở operation skill cho Copilot/agent trong CMS (O-4); `precheck` chặn lời gọi vô ích trước khi park | — (thiết kế) |
| 10 | Payload lớn trong approval (`restoreBackup`, `applyAccessImport`) làm nghẽn hộp duyệt | Giới hạn kích thước ở schema; approval hiện tóm tắt dry-run | test giới hạn |
| 11 | `publish_extension` ghi catalog toàn cục từ một site | Gate `extensions:configure` như REST + `human-only` | P1, P5 |
| 12 | Agent đọc `LUMIBASE_MCP_GOVERNED=off` là "được phép bỏ qua" | Ngoài tầm kiểm soát của server; nói thật ở Requirement 9; B372 | — (tồn dư) |

**Rủi ro tồn dư, nói thẳng:** governance của stdio là hợp tác. Ai giữ token ghi và chạy được lệnh
đều gọi REST được. Epic này bảo đảm rằng **gói chính thức, ở cấu hình mặc định, không bao giờ ghi
ngoài quản trị mà không nói**; nó không biến stdio thành ranh giới bảo mật.

## 11. Nâng cấp và rollback

- **Schema/DB:** không đổi. Chạy được với code N-1: skill mới chỉ thêm tên; approval pending của
  skill mà bản N-1 không biết sẽ bị từ chối khi duyệt và hết hạn theo TTL.
- **Gói stdio N với CMS N-1:** tool của bảng gọi skill chưa tồn tại → harness trả `denied` "unknown
  skill" → kết quả tool là lỗi, không rơi về REST. Thông báo phải nói "CMS cũ hơn gói stdio"
  (kiểm bằng `tools/list` của probe: skill vắng mặt → lý do `SKILL_UNAVAILABLE_ON_SERVER`).
- **Gói stdio N-1 với CMS N:** không đổi gì; skill mới chỉ nằm đó.
- **Rollback một cụm:** revert commit của cụm; tool của nó trở lại `UNGOVERNED_MUTATIONS`. Các commit
  tách route là refactor thuần, có thể giữ.
- **Rollback fallback:** `LUMIBASE_MCP_GOVERNED=off` ngay lập tức; hoặc revert slice 0c.
- **Tắt một operation trên một site:** công tắc tool registry sẵn có (Requirement 10.3).

## 12. Tài liệu và sổ đăng ký

- Docs (en + vi, cùng commit): `ai-skills.md` (bảng operation sinh từ golden class), trang MCP server
  (chế độ, mã lỗi, mục "Upgrade", mục "Agent runbook"), `api/hono-api-spec.md` nếu route đổi chữ ký
  (không dự kiến). Quy trình i18n theo `CLAUDE.md`.
- `CHANGELOG.md`: Changed (hành vi `auto`), Breaking cho tool (`update_flow` thêm `base_updated_at`),
  Added (48 skill).
- Setup Impact `620–629`: dự kiến dùng 620 (bảng + factory), 621 (cụm A), 622 (cụm B), 623 (cụm C),
  624 (chế độ stdio). Kết quả dự kiến `n/a` cho wizard: không seed, không env mới phía server.
- Backlog: B370 (đối chiếu 34 skill cũ với REST), B371 (`canWriteIntents`), B372 (cưỡng chế phía
  server), B373 (operation skill cho Copilot), B374 (approval hiện tên thay vì id), B375 (giá trị
  `fallback` nếu có nhu cầu), B376 (capability cho pseudo-collection). B377–B379 để trống.
- DoD §2d (native host): không đụng auth/token, base URL hay endpoint SPA gọi → `n/a`, ghi vào báo cáo.
