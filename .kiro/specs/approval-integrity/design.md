# Design — `approval-integrity` (v2.7.0 · E02)

> Đi kèm `requirements.md`. Mọi `file:line` là của `main` tại `0185dc0b`; đường dẫn tính từ
> `apps/cms/src/` trừ khi ghi đủ. **[Giả định]** đánh dấu điều tôi chưa kiểm bằng cách đọc code;
> không lượt nào chạy test hay app (phase 1 chỉ đọc).

## 1. Quyết định chính

| # | Quyết định | Vì sao | Đã cân nhắc và bỏ |
|---|---|---|---|
| K1 | Human-only là một **hàm thuần** `isHumanOnlySkill(def, name)` trong file mới `services/approval-human-only.ts`; hai tập tên chuyển sang đó, `ai-harness.ts` re-export `NEVER_AUTONOMOUS_SKILLS` | `reviewer-service.ts` và `tool-registry-service.ts` cần cùng phép phân loại mà không import file 5452 dòng; một nguồn sự thật (Req 1.3) | Để nguyên trong `ai-harness.ts` và cho reviewer import harness: kéo cả đồ thị service vào một service đang chỉ phụ thuộc DB |
| K2 | Lưu tính human-only của một approval bằng cột **đã có** `approval_policy = 'human_required'` | Cơ chế này đã chạy cho external tool và đã được cả hai phía kiểm (`ai-harness.ts:4367-4368`, `reviewer-service.ts:147`); không cần migration | Cột mới `human_only boolean`: thêm migration + một nguồn sự thật thứ hai cho cùng một ý. Mất giá trị gốc (`before_execute`) là chấp nhận được: chỉ `agent-receipts-service.ts:592` và một ô hiển thị ở Studio (`agent-harness-page.tsx:301`) đọc nó |
| K3 | Kiểm ở **quyết định** bằng khai báo hiện tại **hoặc** policy đã lưu | Chống cả hai hướng hạ cấp (sửa dòng, đăng ký lại skill); đồng thời phủ luôn approval pending có từ trước nâng cấp | Chỉ tin policy đã lưu: approval cũ của `createApiKey` vẫn để agent duyệt được sau nâng cấp |
| K4 | Human-only ⇒ dangerous + trần L2, đặt trong **gate** (`execute`), không dựa vào `dangerous: true` của từng skill | Skill module khai `humanOnly: true` mà quên `dangerous` sẽ rơi vào "Step 4: execute directly" (`ai-harness.ts:3876-3890`) hoặc chạy autopilot khi có grant L4 (`:3759-3803`) | Bắt buộc mọi skill human-only khai `dangerous: true` + test đồng bộ: một phép kiểm lúc test, không phải lúc chạy |
| K7 | Hai mức "người". **Human decider** (hàm dùng chung): loại thêm phiên impersonation (`act`) và principal `delegatedBy` — áp ở mọi nơi. **Local human decider**: thêm điều kiện không đến từ JWT external issuer — chỉ áp cho duyệt approval human-only và promotion | Điều phối chốt (review-log C3, C6, rồi thu hẹp C6). Người đứng sau phiên impersonation không phải người phiên nêu tên ⇒ từ chối ở mọi nơi. External JWT: code không phân biệt được SSO tương tác với token máy (`middleware/auth.ts:470-509` không đặt `auth.oauth` ngoài MCP resource) ⇒ fail closed ở hai cổng tự nới quyền; deploy/GitOps/tool secret giữ nguyên để site chỉ dùng SSO không mất việc đang làm | (a) Từ chối external JWT ở mọi nơi dùng chung hàm: phá deploy/GitOps của site SSO. (b) Giữ external JWT là người ở mọi nơi: token máy của issuer duyệt được `createApiKey` |
| K5 | Kênh chat **webhook chung** không phải Human decider; Slack interactions thì có (OD-1 đã chốt) | Slack ký payload và tự nêu người bấm nút; webhook chung chỉ chứng minh bên gọi giữ shared secret rồi **tự khai** `userId` (`modules/chat-agent/routes.ts:453-466`) — đúng thứ một agent/automation nắm được | (a) Chặn cả Slack: an toàn hơn nhưng làm nút Approve trong Slack vô dụng với nhóm skill này — để ngỏ cho owner (§17 OD-1). (b) Giữ nguyên cả hai: một bot giữ webhook secret duyệt được `createApiKey` dưới tên admin đã link |
| K6 | Từ chối (`rejected`) không đòi Human decider, nhưng mọi quyết định đòi decider có `userId` (C10a) | Từ chối không chạy gì. Phần "API key đang dọn inbox" tôi viết ban đầu là **sai**: key chưa bao giờ quyết định được gì (`decided_by` FK ⇒ 500, implementer đo trên `137eed7a`); điều phối chốt nói thẳng thành 403 thay vì mở | Đòi người cho cả reject: không đóng rủi ro nào ngoài "agent từ chối đề xuất của agent khác" (từ chối dịch vụ, fail-safe) |

## 2. Chỗ portfolio nói chưa đúng về code

1. **"bulk decide"** cho approval **không tồn tại**. Endpoint bulk duy nhất là
   `POST /locale-generation/suggestions/decide-bulk` (`routes/locale-generation.ts:227`), làm việc
   trên bảng suggestion, không đụng `agent_approvals`/`ai_approvals`. Không có gì để siết ở đó.
2. **"`parkForApproval` gán `human_required`" là chưa đủ.** Chỉ đóng dấu lúc park thì: (a) skill
   human-only không có `dangerous` không bao giờ tới `parkForApproval`; (b) với grant L4 nó chạy
   thẳng. Phải sửa cả gate (K4) — xem §4.2.
3. **Chỗ gán policy không chỉ là `:5401`.** `parkForApproval` nhận `approvalPolicy` từ bốn nơi
   gọi (`ai-harness.ts:3773`, `:3814`, `:3869`, `:5401`); đóng dấu phải nằm **trong**
   `parkForApproval` để cả bốn cùng được.
4. **Thiếu đường quyết định trong chứng cứ của portfolio:** kênh chat (Slack + webhook chung) đi
   vào `/ai/approvals/:id/decide` dưới danh nghĩa user đã link (`modules/chat-agent/dispatch.ts:36-38`),
   và route promotion (`routes/agent.ts:394`). Cả hai ở §3.
5. **Expiry không cần migration.** Cột `expires_at` đã có (`packages/database/src/schema/ai.ts:470`),
   trạng thái `expired` đã nằm trong `APPROVAL_LIST_STATUSES` (`routes/agent.ts:892`), ba chỗ kiểm
   hạn đã có (`ai-harness.ts:4350`, `:4649`, `routes/agent.ts:1175`). Thiếu đúng hai thứ: người
   ghi `expires_at` và sweeper. D2 (không hồi tố) ⇒ không backfill ⇒ số `0097` bỏ trống.
6. **B183 có hai chỗ, không phải một.** `autonomousPublishHold` cũng dựng `ConstitutionService`
   không có `llm` (`ai-harness.ts:3268`). Epic này chỉ sửa chỗ portfolio nêu
   (`agent-artifact-service.ts:137`); chỗ thứ hai để nguyên có chủ ý (§7).
7. **Một rejection không kết thúc run.** `rejectApproval` (`ai-harness.ts:5068-5163`) không gọi
   run service, nên run ở lại `awaiting_approval` và tiếp tục tính vào quota `agent.runs`
   (`services/agent-run-service.ts:229-237`). Không thuộc phạm vi, nhưng expiry **không** được
   lặp lại lỗi đó (§5.4); ghi backlog `B330`.

## 3. Kiểm kê mọi đường tạo, quyết định và thực thi approval

Đây là danh sách epic này tồn tại để đóng. Cột "Sau E02" là hành vi bắt buộc; "Test" là tên ca
trong `tasks.md`.

### 3.1 Nơi tạo

| # | Nơi | Bảng | Ghi chú |
|---|---|---|---|
| C1 | `parkForApproval` `services/ai-harness.ts:3915-4010` — gọi từ `:3767` (L4 bị giữ), `:3808` (≤L2), `:3863` (write ở L1), `:5395` (external) | `ai_approvals` + `agent_approvals` (`kind='approval'`) | **Nơi duy nhất** tạo approval thực thi được. Slice 1 đóng dấu policy ở đây; slice 2 ghi `expires_at` ở đây |
| C2 | `executeLegacy` `:4155-4165` | chỉ `ai_approvals` | Không có dòng `agent_approvals` ⇒ `executeApproved` từ chối `APPROVAL_PROVENANCE_MISSING` (`:4573-4586`). Chỉ từ chối được. Slice 1: human-only phải rơi vào nhánh này thay vì chạy thẳng (`:4168`) |
| C3 | `VetoService.stageItemPatch` `services/veto-service.ts:181-195` | `agent_approvals` (`kind='veto'`) | Chỉ tới được từ `ai-harness.ts:3694` khi `isStageableItemPatch` (`:521-535`, chỉ `updateItem`) |
| C4 | `AgentQuestionService` `services/agent-question-service.ts:300-314` | `kind='question'` | Vòng đời riêng, đã có hạn |
| C5 | `TrustLedgerService` `services/trust-ledger-service.ts:279-291` | `kind='promotion'` | Đề xuất nâng autonomy |
| C6 | `deploy-approvals.ts:136`, `modules/git-integration/gitops-schema.ts:400`, `organization-harness.ts:90` | chỉ `ai_approvals`, `agentName`/`skillName` riêng | Store riêng, decider riêng, đã đòi người (`deployment/release-service.ts:384`, `gitops-schema.ts` `HUMAN_APPROVER_REQUIRED`, `routes/organization-approvals.ts:11-17`). `executeApproved` không chạy được chúng vì `validateSkill` thất bại (`ai-harness.ts:4336-4339`). **Không đổi** |

### 3.2 Nơi quyết định hoặc thực thi

| # | Đường | Code | Hôm nay với skill never-autonomous | Sau E02 | Test |
|---|---|---|---|---|---|
| P1 | Người/API key duyệt: `POST /agent/approvals/:id/decide` `approved` | `routes/agent.ts:1143-1232` → `executeApproved` `ai-harness.ts:4306` | API key scope organization qua được guard và `canDecideApprovals`, nhưng route ghi `'unknown'` vào `decided_by` (FK tới `users`, `routes/agent.ts:1216`) ⇒ **500**, không duyệt được (review-log C10; bản đầu của bảng này ghi "duyệt được" là sai) | Chỉ Human decider; còn lại `403 HUMAN_APPROVAL_REQUIRED` | S1-T5a |
| P2 | Từ chối qua cùng route | `routes/agent.ts:1253-1311` → `rejectApproval` `ai-harness.ts:5068`; không có legacy: ghi thẳng `:1291` | Ai có `approvals:decide` | Không đổi (K6); slice 2 thêm guard hạn | S2-T3, S2-T6 |
| P3 | Agent reviewer: `POST /agent/approvals/:id/agent-decide` | `routes/agent.ts:1064-1112` → `ReviewerService.decide` `services/reviewer-service.ts:122-246` → `executeApproved` với `{kind:'agent'}` | Chỉ chặn `veto`, `human_required`, `question` (`:143-156`) ⇒ **duyệt được** `createApiKey`… (D3) | `403 HUMAN_ONLY` trước mọi ghi, cho cả `approved` lẫn `rejected`; `executeApproved` là lớp chặn thứ hai | S1-T4 |
| P4 | Route legacy: `POST /ai/approvals/:id/decide` | `routes/ai.ts:776-882` → `executeApproved` / `rejectApproval` | Admin (`requireAdmin`), gồm API key admin | Như P1 | S1-T5b |
| P5 | Slack: nút Approve/Reject | `modules/chat-agent/routes.ts:323-370` → `decideAsLinkedUser` `:224-237` → `dispatchAsUser` → P4, principal `{type:'user', userId}` (`dispatch.ts:36-38`) | Tính là người | **Vẫn là người** (K5, OD-1) | S1-T6 |
| P6 | Webhook chat chung | `modules/chat-agent/routes.ts:453-466` → như P5 | Tính là người dù `userId` do bên gọi tự khai | Không phải Human decider ⇒ `403 HUMAN_APPROVAL_REQUIRED` cho approval human-only; approval thường không đổi | S1-T6 |
| P7 | Veto window tự commit khi hết giờ | `VetoService.commit` `services/veto-service.ts:337-380`, do queue job và sweep gọi | Thực thi **không cần quyết định của ai** — nhưng chỉ cho dòng C3 | Human-only không bao giờ tạo được dòng C3: trần L2 (K4) + điều kiện tường minh ở nhánh L3 | S1-T3 |
| P8 | Người veto: `POST /agent/staged/:id/veto` | `routes/agent.ts:622-641` → `VetoService.veto` `:297-339` | Chỉ thu hẹp | Không đổi | — |
| P9 | Mở lại: `POST /agent/approvals/:id/reopen` (`failed → pending`) | `routes/agent.ts:1325-1440` | Cho phép chạy lần hai; cần `approvals:decide` | Không tự chạy gì: lần duyệt sau vẫn qua P1. Slice 2: đóng dấu lại `expires_at` (§5.4) | S2-T6 |
| P10 | Sweeper claim bị bỏ rơi (`deciding → failed`) | `services/approval-claim-sweeper.ts:83-178` | Không thực thi | Không đổi; slice 2 thêm sweeper hạn trong cùng file | S2-T4 |
| P11 | Promotion: `POST /agent/autonomy/promotions/:id/decide` | `routes/agent.ts:394-420` → `decidePromotion` `services/trust-ledger-service.ts:329-…`; "người" = `userId` khác rỗng (`:110`) | API key bị chặn vì không có `userId`; không có khai thác đã biết, nhưng đây là định nghĩa "người" thứ hai | Dùng chung Human decider (Req 1.10) | S1-T7 |
| P12 | Câu hỏi: trả lời / hết hạn / huỷ | `routes/agent.ts:1012-1051`, `agent-question-service.ts:591-…` | Đã chỉ người, đã có hạn | Slice 6 mở route cho requester không phải admin (B207) | S6 |
| P13 | Autopilot L4 chạy thẳng | `ai-harness.ts:3759-3803` | Không tới được với hai tập tên (trần L2 `:3665`, `:442`) | Cũng không tới được với `humanOnly: true` | S1-T2 |
| P14 | "Step 4" chạy thẳng skill không dangerous | `ai-harness.ts:3876-3890` | Hai tập tên luôn dangerous (`:3648`) | `humanOnly: true` cũng luôn dangerous | S1-T2 |
| P15 | External tool tự chạy | `ai-harness.ts:5388-5417` | Theo khai báo `external` | Thêm `&& !humanOnly` vào điều kiện `autonomous` (`:5388-5394`) | S1-T2 |
| P16 | Chế độ legacy chạy thẳng | `ai-harness.ts:4152-4171` | `evaluateRisk` không xét hai tập tên, nhưng mọi tên trong đó đều có `dangerous: true` hoặc bắt đầu bằng `delete` | Human-only ⇒ dangerous ở đây nữa ⇒ rơi vào C2 (không duyệt được) | S1-T2 |
| P17 | Client: Studio (`apps/studio/src/modules/mission-control/api.ts:371`, `settings/ai-approvals.tsx:35`), SDK (`packages/sdk/src/rest/index.ts:452`), MCP server (chỉ trả gợi ý endpoint, `packages/mcp-server/src/tools/_shared.ts:70-124`; không có tool decide) | — | Gọi P1/P4 | Không có logic riêng để siết | — |
| P18 | Gọi `runSkill` trực tiếp | `ai-harness.ts:4183` | Không có caller production ngoài harness (grep `\.runSkill(` trên `apps/cms/src` trừ test: 0 kết quả ngoài `ai-harness.ts`) | Không đổi. Chú thích "flow steps" ở `:4193-4194` mô tả thứ không còn tồn tại | — |

Không đường nào khác ghi `status` của hai bảng: tôi đã grep mọi `insert|update(agentApprovals|aiApprovals)`
trên `apps/` và `packages/` (ngoài test còn `packages/database/scripts/seed-content-os-demo.ts:281,302`,
script seed cho dev).

## 4. Slice 1 — hợp đồng `humanOnly`

### 4.1 Kiểu và hàm phân loại

File mới `services/approval-human-only.ts` (không import gì ngoài kiểu):

```ts
/** Chuyển nguyên từ ai-harness.ts:403-411 và :423-438; nội dung hai tập KHÔNG đổi. */
export const IRREVERSIBLE_SKILLS: ReadonlySet<string> = new Set([/* 7 tên hiện có */]);
export const NEVER_AUTONOMOUS_SKILLS: ReadonlySet<string> = new Set([/* 14 tên hiện có */]);

/** Tên đủ để kết luận (không cần khai báo): dùng khi chỉ có tool name, ví dụ ở reviewer. */
export function isHumanOnlySkillName(name: string): boolean {
  return IRREVERSIBLE_SKILLS.has(name) || NEVER_AUTONOMOUS_SKILLS.has(name);
}

/** Nguồn sự thật duy nhất (Req 1.2, 1.3). `humanOnly: false` không gỡ được tập tên. */
export function isHumanOnlySkill(
  skill: { humanOnly?: boolean | undefined } | null | undefined,
  name: string,
): boolean {
  return skill?.humanOnly === true || isHumanOnlySkillName(name);
}
```

`SkillDefinition` (`ai-harness.ts:107-130`) thêm:

```ts
  /**
   * Only a signed-in person may approve this skill, and it never runs without
   * an approval: it is always dangerous, capped at L2, never staged into the
   * veto window. Skills in NEVER_AUTONOMOUS_SKILLS / IRREVERSIBLE_SKILLS are
   * human-only whatever this says. See `approval-human-only.ts`.
   */
  humanOnly?: boolean;
```

`ai-harness.ts` giữ `export { NEVER_AUTONOMOUS_SKILLS }` (test hiện có
`services/__tests__/never-autonomous-skills.test.ts:2` import từ đó) và `cappedAtApproval`
(`:441-443`) đổi thành nhận cả khai báo: `cappedAtApproval(skill, name) = isHumanOnlySkill(skill, name)`.

`HUMAN_REQUIRED_APPROVAL_POLICY` ở nguyên `services/external-action-tools.ts:68`.

**External tool (review-log C2).** `ExternalActionToolDefinition`
(`packages/contracts/src/platform/external-actions.ts:126-144`) thêm `humanOnly?: boolean`, kiểm
kiểu lúc đăng ký (không phải boolean ⇒ từ chối đăng ký), và `externalSkillDefinitions`
(`ai-harness.ts:2829-2857`) chuyển tiếp sang `SkillDefinition.humanOnly`. Không có nó thì external
tool không có chỗ khai và ca 7 của S1-T2 không viết được.

**Hai skill core khai thêm (review-log C7).** `createCdcSubscription` (`ai-harness.ts:2696`) và
`createIntent` (`:2007`) thêm `humanOnly: true` ngay trên định nghĩa skill. Hai tập tên không đổi
(snapshot ở S1-T1 giữ 7 + 14).

### 4.2 Gate (`AISecureHarness.execute`)

Khai báo dùng để phân loại là `this.skills[skillName]` (bản đăng ký của instance); `tool` từ
`toolRegistry.getTool` (`:3501`) là bản đã trộn override của site và không được tin cho quyết
định này. Gọi `const humanOnly = isHumanOnlySkill(this.skills[skillName], skillName)` một lần sau
bước capability.

| Chỗ | Hiện tại | Đổi thành |
|---|---|---|
| `isDangerous` `:3646-3651` | `evaluateRisk ‖ NEVER_AUTONOMOUS.has ‖ policy.risk… ‖ itemImpact` | thay `NEVER_AUTONOMOUS_SKILLS.has(skillName)` bằng `humanOnly` (tập là tập con của nó) |
| trần autonomy `:3665`, `:3848` | `irreversible: cappedAtApproval(skillName)` | `irreversible: humanOnly` |
| nhánh L3 `:3688-3694` | `vetoWindowEnabled && isStageableItemPatch(...)` | thêm `!humanOnly &&` — thừa về logic (trần L2), có chủ ý: đây là chỗ duy nhất tạo dòng C3 |
| nhánh L4 `:3760` | `level >= AUTOPILOT` | không sửa; không tới được vì trần. Test S1-T2 khoá điều đó |
| external `:5332-5345`, `:5386-5394` | mức autonomy chỉ resolve khi `governance.effectful`; cả khối park nằm trong `if (effectful ‖ policyNeedsHuman)` nên tool `read_only` không bao giờ tới đó | (review-log C1) `humanOnly` vào **cả ba** điều kiện: resolve mức (`effectful ‖ humanOnly`, để L0 vẫn từ chối), vào khối (`effectful ‖ policyNeedsHuman ‖ humanOnly`), và `autonomous = … && !humanOnly` |
| `executeLegacy` `:4152-4154` | `evaluateRisk ‖ itemImpact` | thêm `‖ isHumanOnlySkill(skill, skillName)` |

### 4.3 Đóng dấu lúc park (`parkForApproval`, `:3953-3968`)

```ts
approvalPolicy: isHumanOnlySkill(this.skills[skillName], skillName)
  ? HUMAN_REQUIRED_APPROVAL_POLICY
  : input.approvalPolicy,
```

Trong cùng transaction hiện có (`:3938-3970`). Không tham số mới cho caller: cả bốn nơi gọi
được đóng dấu như nhau. Nơi gọi external (`:5401`) đã truyền `human_required`; không đổi.

### 4.4 Quyết định

**`executeApproved` (`:4367-4368`).**

```ts
const humanOnly =
  Boolean(skill.external) ||
  isHumanOnlySkill(skill, record.skillName) ||
  agentApproval?.approvalPolicy === HUMAN_REQUIRED_APPROVAL_POLICY;
```

Phần còn lại của khối (`:4369-4389`) giữ nguyên: thông điệp, mã `HUMAN_APPROVAL_REQUIRED`, và nó
đứng **trước** claim (`:4667`) nên không ghi gì. `decider` là tham số tuỳ chọn; `undefined` đã
bị từ chối bởi `decider?.kind !== 'human'` — giữ nguyên, test khoá.

**`ReviewerService.decide` (`reviewer-service.ts:143-156`).** Hiện `toolNameOf` được gọi **sau**
khối human-only (`:159-162`). Chuyển lên trước và thêm một nhánh:

```ts
const toolName = approval.subjectType === 'tool_call' ? await this.toolNameOf(approval.subjectId) : undefined;
if (
  approval.approvalPolicy === HUMAN_REQUIRED_APPROVAL_POLICY ||
  (toolName !== undefined && isHumanOnlySkillName(toolName))
) {
  throw new ReviewerError('HUMAN_ONLY', 'This approval can only be decided by a signed-in user.', 403);
}
```

Reviewer chỉ có tên tool, không có khai báo. Đủ, vì: approval park **sau** slice 1 của mọi skill
human-only (kể cả `humanOnly: true` của module) đã mang policy đã lưu; approval park **trước**
slice 1 chỉ có thể thuộc hai tập tên (lúc đó chưa có trường `humanOnly`). Trường hợp còn lại —
một skill được đổi thành `humanOnly: true` trong khi có approval cũ đang pending — do
`executeApproved` chặn (khai báo hiện tại), reviewer nhận `escalated` (`:216-219`) thay vì 403.
Chấp nhận: không có gì chạy.

**Route `POST /agent/approvals/:id/decide` (`routes/agent.ts:1221-1229`).** Hiện mọi
`result.status !== 'executed'` thành `409 EXECUTION_FAILED`. Đổi thành: nếu
`result.code === 'HUMAN_APPROVAL_REQUIRED'` → `403` với đúng mã và thông điệp đó; các trường hợp
khác giữ `409 EXECUTION_FAILED`. Bảng ánh xạ là một hằng `DECIDE_REFUSAL_STATUS` để slice 2 thêm
`APPROVAL_EXPIRED` vào cùng chỗ.

**Route legacy `POST /ai/approvals/:id/decide` (`routes/ai.ts:850-862`).** Đã trả 403; chỉ đổi
`code` thành `result.code ?? 'FORBIDDEN'` để client phân biệt được. Thông điệp giữ nguyên.

**Kênh chat (K5).** `chatPrincipal` (`modules/chat-agent/dispatch.ts:36-38`) hiện tạo cùng một
principal cho mọi kênh. Thêm vào `AuthPrincipal` (`env.ts:505-545`) một trường tuỳ chọn:

```ts
  /**
   * Set when another system asserted this identity on the user's behalf and
   * the user did not authenticate to LumiBase for this request (chat webhook).
   * Such a principal acts with the user's capabilities but is not a human
   * decider: see `approvalDeciderFromAuth`.
   */
  delegatedBy?: string;   // ví dụ 'chat-agent:webhook'
```

`chatPrincipal` đặt `delegatedBy` khi `channel !== 'slack'` (mặc định là **đặt**: kênh mới thêm
sau này không phải người cho tới khi có người quyết định khác đi). `approvalDeciderFromAuth`
(`governed-capabilities.ts:231-244`) thêm `&& !auth?.delegatedBy && !isImpersonated(auth)`
(`middleware/impersonation-guard.ts:84-87`) vào điều kiện `human`. Không đổi capability, quyền
chat, hay khả năng duyệt approval **thường** của các principal đó.

**External JWT (K7, đã thu hẹp).** Principal của JWT external issuer (`middleware/auth.ts:474-483`)
hôm nay không mang dấu nào phân biệt với phiên LumiBase. Thêm trường riêng, **không** dùng
`delegatedBy`:

```ts
// AuthPrincipal
  /** Set when the session comes from a trusted external issuer's JWT, not a LumiBase login. */
  externalIssuer?: string;
// ApprovalDecider (services/external-action-audit.ts:33-40)
  /** True when `kind` is `human` but the session is an external issuer's JWT. */
  viaExternalIssuer?: boolean;

/** Human, and signed in to LumiBase itself. Required for human-only approvals and promotions. */
export function isLocalHumanDecider(decider: ApprovalDecider | null | undefined): boolean {
  return decider?.kind === 'human' && decider.viaExternalIssuer !== true;
}
```

`approvalDeciderFromAuth` vẫn trả `kind: 'human'` cho phiên đó, kèm `viaExternalIssuer: true`.
Phép kiểm human-only trong `executeApproved` (`:4372`) và phép kiểm promotion đổi từ
`decider?.kind !== 'human'` sang `!isLocalHumanDecider(decider)`. Riêng external-action tool
**không** human-only theo §4.1 (chỉ có `skill.external`) giữ phép kiểm cũ `kind !== 'human'`, để
hành vi hiện có của chúng không đổi. Vì external tool và skill human-only dùng chung giá trị
`approval_policy = 'human_required'`, policy đã lưu một mình không phân biệt được hai loại; quy
tắc là:

```ts
const strict = isHumanOnlySkill(skill, record.skillName)
  || (agentApproval?.approvalPolicy === HUMAN_REQUIRED_APPROVAL_POLICY && !skill.external);
const lenient = Boolean(skill.external);                    // hành vi hiện có
const refused = strict ? !isLocalHumanDecider(decider) : lenient ? decider?.kind !== 'human' : false;
``` Deploy (`deployment/release-service.ts:384`), GitOps
(`modules/git-integration/routes.ts:560`) và `toolSecretAdmin` (`routes/agent.ts:805-808`) đọc
`.kind` nên tiếp tục nhận phiên external JWT.

Hệ quả phụ, có chủ ý và **là đổi hành vi**: `toolSecretAdmin`, store deploy và GitOps dùng chung
`approvalDeciderFromAuth`, nên **phiên impersonation** cũng không còn quản lý tool secret hay
duyệt deploy/GitOps được (điều phối: impersonation bị từ chối ở mọi nơi). Phiên external JWT
**không** mất các việc đó. Kênh chat không tới được các route đó (dispatch chỉ mount `aiRouter`,
`dispatch.ts:57`). Ghi CHANGELOG + upgrade note: site chỉ dùng SSO qua external issuer phải đăng
nhập LumiBase trực tiếp để duyệt approval human-only và promotion.

**Promotion (P11).** Trong handler `routes/agent.ts:394-420`, sau phép kiểm capability:

```ts
if (approvalDeciderFromAuth(c.get('auth')).kind !== 'human') {
  return c.json({ errors: [{ code: 'HUMAN_APPROVAL_REQUIRED', message: '…' }] }, 403);
}
```

`validatePromotionApplication` (`trust-ledger-service.ts:103-112`) giữ nguyên làm lớp thứ hai.

**Decider không có `userId` (C10a).** Ở cả hai route decide, ngay sau phép kiểm tồn tại và
capability, trước mọi lời gọi harness, cho cả `approved` lẫn `rejected`:

```ts
if (!auth.userId) return c.json({ errors: [{ code: 'HUMAN_APPROVAL_REQUIRED', message: '…' }] }, 403);
```

Bỏ fallback `auth.userId ?? auth.externalId ?? 'unknown'` ở `routes/agent.ts:1216`, `:1264` và
`routes/ai.ts:792`. Route reviewer (`routes/agent.ts:1088`) truyền `auth.userId ?? null` thay cho
`'agent-reviewer'`; `executeApproved`/`rejectApproval` nhận `userId: string | null` và ghi
`decided_by = null` khi không có; `ReviewerService` vẫn ghi `approver_type = 'agent'` và
`approver_run_id` (`reviewer-service.ts:233-241`), đó là bản ghi người quyết định.

### 4.5 Khám phá (`GET /agent/tools`)

Toàn bộ phần khám phá nằm ở **bước cuối của `listTools`** (`services/tool-registry-service.ts:230-265`),
sau khi trộn override của site. `coreTool` (`:143-157`) và `getTool` (`:182`) **không đổi**
(review-log C4): gate lấy `tool` từ `getTool`, `evaluatePolicy` trả `risk = tool.riskPolicy.level`
(`:273`), và `isDangerous` đọc `policy.risk` (`ai-harness.ts:3649`); nếu `coreTool` tự nâng
`level` lên `dangerous` thì nó che phép kiểm `humanOnly` trong gate và đột biến (a) của S1-T2
không còn đỏ. Gate là nơi quyết định duy nhất; `listTools` chỉ hiển thị.

```ts
// cuối listTools, cho mỗi tool sau khi trộn:
const humanOnly = isHumanOnlySkill(this.coreSkills[tool.name], tool.name);
tool.humanOnly = humanOnly;
if (humanOnly && tool.riskPolicy.level !== 'blocked') {      // review-log C5: giữ `blocked` của site
  tool.riskPolicy = { level: 'dangerous', approvalPolicy: 'human_required' };
}
```

Site đặt `level: 'blocked'` thì gate từ chối tool đó (`:272-275`); danh sách phải nói đúng như
vậy, nên `blocked` không bị ép thành `dangerous`.

Ví dụ một phần tử của `GET /api/v1/agent/tools`:

```json
{ "name": "createApiKey", "requiredCapabilities": ["api-keys:create"], "dangerous": true,
  "humanOnly": true, "riskPolicy": { "level": "dangerous", "approvalPolicy": "human_required" } }
```

Kiểu `AgentToolDefinition` của SDK (`packages/sdk/src/types.ts:106`) thêm `humanOnly?: boolean`
(tuỳ chọn ⇒ không phá client cũ).

### 4.6 Mã lỗi của slice 1

| Mã | HTTP | Ở đâu | Mới? |
|---|---|---|---|
| `HUMAN_APPROVAL_REQUIRED` | 403 | P1, P4, P6, P11 | mã đã có (`ai-harness.ts:4388`); mới ở chỗ P1 không còn nuốt nó, và P11 dùng nó |
| `HUMAN_ONLY` | 403 | P3 | đã có (`reviewer-service.ts:145,150,155`) |
| `AUTONOMY_SHADOW` | (kết quả harness `denied`) | gate ở L0 | đã có |

Không mã mới. Kết quả harness khi park không đổi hình dạng (`status: 'pending_approval'`,
`approvalId`, `agentApprovalId`).

### 4.7 Thay đổi hành vi phải ghi CHANGELOG + upgrade note

0. Human-only gồm 23 skill core: 21 tên của hai tập + `createCdcSubscription`, `createIntent`
   (C7). Hai skill sau trước đây chạy được ở L4 khi có grant; giờ luôn park cho người.
1. Site bật `contentOs.agentReview`: reviewer agent không còn duyệt được các skill đó (D3). Chúng xuất hiện ở inbox của người như approval thường.
2. API key (kể cả scope organization) và OAuth token không còn duyệt được các skill đó qua
   `/agent/approvals/:id/decide` hay `/ai/approvals/:id/decide`. Automation nào đang tự duyệt
   bằng key sẽ nhận `403 HUMAN_APPROVAL_REQUIRED` (OD-2, điều phối đã chốt).
3. Webhook chat chung không còn duyệt được các skill đó (K5).
4. Approval pending có từ trước nâng cấp của các skill đó cũng chịu (1)–(3) (K3).
5. Promotion dùng chung định nghĩa Human decider; không đổi hành vi với caller hiện có (API key vốn đã bị chặn), chỉ đổi mã lỗi cho principal không phải người thành `HUMAN_APPROVAL_REQUIRED`.
6. `POST /agent/approvals/:id/decide` trả `403 HUMAN_APPROVAL_REQUIRED` thay vì
   `409 EXECUTION_FAILED` cho trường hợp này.
7. K7: phiên **impersonation** không còn là Human decider ở bất kỳ đâu (approval human-only,
   promotion, tool secret, deploy, GitOps, và approval của external tool). Phiên **JWT external
   issuer** chỉ bị từ chối ở approval human-only và promotion.
8. `POST /ai/approvals/:id/decide` trả `code` thật của harness (`APPROVAL_PROVENANCE_MISSING`,
   `VALIDATION`…) ở nơi trước đây luôn là `FORBIDDEN`; status vẫn 403.

## 5. Slice 2 — hết hạn (B171, D2)

### 5.1 Cái đã có và cái thiếu

Đã có: cột `expires_at` (`packages/database/src/schema/ai.ts:470`); kiểm hạn khi duyệt ở
`ai-harness.ts:4350-4352` và `:4649-4651`, ở route `routes/agent.ts:1175-1177` (`409 EXPIRED`);
trạng thái `expired` trong bộ lọc (`routes/agent.ts:892`); mẫu sweeper + transaction của câu hỏi
(`agent-question-service.ts:591-646`, `:696-737`) và lịch chạy trên hai runtime
(`serve.ts:686-693`, `cloudflare.ts:283-296`).

Thiếu: (1) không ai ghi `expires_at` cho approval (`ai-harness.ts:3953-3968` không có trường
đó); (2) không sweeper nào chuyển approval sang `expired`; (3) câu UPDATE claim
(`ai-harness.ts:4667-4688`) và câu reject (`:5087-5101`) không có điều kiện hạn — phép kiểm hạn
là một lần **đọc** trước đó; (4) reviewer không kiểm hạn (`reviewer-service.ts:140-142` chỉ kiểm
`status`); (5) không có cấu hình TTL.

### 5.2 Cấu hình TTL

Setting theo site, key **`agentApprovals`** (bảng `settings`, đã có `site_id`):

```ts
// apps/cms/src/services/approval-policy-service.ts (mới)
export const APPROVAL_SETTINGS_KEY = 'agentApprovals';
export const APPROVAL_TTL_DEFAULT_HOURS = 168;
export const APPROVAL_TTL_MIN_HOURS = 1;
export const APPROVAL_TTL_MAX_HOURS = 2160;

export interface ApprovalTtl { ttlHours: number | null; source: 'default' | 'site'; storedInvalid: boolean }

/** `null` khi hợp lệ, ngược lại là mô tả lỗi. Dùng cho cả PUT policy lẫn assertSettingWritable. */
export function validateApprovalSettings(value: unknown): string | null;
export function parseApprovalTtl(value: unknown): ApprovalTtl;          // thuần, cho property test
export function approvalDeadline(ttl: ApprovalTtl, now: Date): Date | null;

export class ApprovalPolicyService {
  constructor(deps: { db: Database; siteId: string });
  getTtl(): Promise<ApprovalTtl>;
  describe(input: { humanOnlySkills: string[]; now?: Date }): Promise<ApprovalPolicyView>;
  setTtl(input: { ttlHours: number | null; actorUserId: string; approvalId?: string | null; reason?: string | null }): Promise<ApprovalPolicyView>;
}
```

Bảng đọc của `parseApprovalTtl`:

| Giá trị đã lưu | Kết quả |
|---|---|
| không có dòng, hoặc không có field `ttlHours` | `{ 168, 'default', false }` |
| `ttlHours: null` | `{ null, 'site', false }` — không hạn, có chủ ý |
| số nguyên trong `[1, 2160]` | `{ n, 'site', false }` |
| bất kỳ thứ gì khác (`"24"`, `0`, `-1`, `1.5`, `99999`, mảng…) | `{ 168, 'default', true }` |

Sai thì về **mặc định**, không về "không hạn" (nới) và không về 1 giờ (làm mất việc đang chờ).

`setTtl` đọc-sửa-ghi dòng setting trong một transaction, chỉ thay field `ttlHours` (không dùng
`ConfigService.upsertSetting`, vốn thay cả object — `services/config-service.ts:49-69`), rồi ghi
`activity`:

```json
{ "action": "approval.policy_updated",
  "payload": { "before": { "ttlHours": 168, "source": "default" }, "after": { "ttlHours": 72 },
               "actorUserId": "usr_…", "approvalId": null, "reason": null } }
```

Đường settings chung: thêm `[APPROVAL_SETTINGS_KEY]: validateApprovalSettings` vào map validator
của `services/settings-write-guard.ts:28-32`. Map đó đang tên `AI_QUOTA_SETTING_VALIDATORS`; đổi
tên thành `SETTING_VALIDATORS` trong cùng commit. Mọi đường ghi setting đã gọi
`assertSettingWritable` (`routes/settings.ts:93`, `routes/admin.ts:212`,
`services/config-service.ts:51`, `services/config-import-service.ts:353`), nên `upsertSetting`
ghi `{ ttlHours: 999999 }` nhận `400 SETTING_INVALID`. Không cần danh sách từ chối riêng; khi
E01 chặn key này ở `upsertSetting` thì phép kiểm này vẫn đứng sau làm lớp hai.

**Đã bỏ:** biến môi trường `AGENT_APPROVAL_TTL_HOURS` cho mặc định cấp instance (thêm một tầng
resolve cho một con số owner đã chốt); đặt trong key `contentOs` (key đó đang bị
`upsertSetting` thay nguyên khối và E01 sẽ khoá nó); TTL theo từng skill (không ai yêu cầu).

### 5.3 Ghi hạn lúc park

Trong `parkForApproval`, **trước** `db.transaction` (`ai-harness.ts:3938`):

```ts
const ttl = await new ApprovalPolicyService({ db: this.db, siteId: this.siteId }).getTtl();
const expiresAt = approvalDeadline(ttl, new Date());       // null khi site không hạn
// … trong insert agent_approvals:  expiresAt,
```

Đọc ngoài transaction là đủ: TTL đổi giữa lúc đọc và lúc ghi chỉ làm một approval mang hạn cũ.
Đọc TTL lỗi (DB) ⇒ ném ⇒ không park gì, tool call kết thúc theo đường lỗi sẵn có; **không** rơi
về "không hạn".

`executeLegacy` (`:4156-4165`) không ghi hạn: dòng đó không có `agent_approvals` và không thực
thi được.

### 5.4 Máy trạng thái (`kind = 'approval'`)

```
                 claim: status='pending' AND (expires_at IS NULL OR expires_at > now)
   ┌─────────┐ ───────────────────────────────────────────────► ┌──────────┐ ──► approved
   │ pending │ ◄─────────────────── release (chưa chạm service)  │ deciding │ ──► failed ──┐
   └─────────┘                                                   └──────────┘              │
     │   │  reject: status='pending' AND (chưa quá hạn)  ──► rejected          reopen (người,│
     │   │                                                                     đặt lại hạn)  │
     │   └─ sweep: status='pending' AND kind='approval' AND expires_at <= now ──► expired    │
     └◄─────────────────────────────────────────────────────────────────────────────────────┘
   deciding quá 15 phút ──► failed  (approval-claim-sweeper, không đổi)
   approved | rejected | expired : cuối
```

Sửa ba câu UPDATE có sẵn và thêm một:

| Chuyển | Câu UPDATE | Thêm vào `WHERE` |
|---|---|---|
| claim | `ai-harness.ts:4667-4688` | `or(isNull(expiresAt), gt(expiresAt, now))` |
| reject | `ai-harness.ts:5087-5101`; `routes/agent.ts:1291-1304` | cùng điều kiện |
| expire | mới, `sweepExpiredApprovals` | `kind='approval' AND status='pending' AND expires_at <= now` |
| reopen | `routes/agent.ts:1393-1407` | `SET expires_at = <now + TTL \| null>` **chỉ khi `kind = 'approval'`** (review-log C12: dòng `veto` dùng `auto_commit_at`, không sweeper nào dọn hạn của nó) |

Nhánh reject của `POST /ai/approvals/:id/decide` (`routes/ai.ts:805`, `:868`) phải dùng `buildAuthorizedHarness`: harness dựng không có service ở đó bỏ qua `agent_approvals`, nên không thấy hạn và để lại dòng `pending` mà sweeper sau đó ghi `expired` cho một đề xuất đã bị từ chối (review-log C11, C13).

Phép **đọc** hạn ở `:4350` và `:4649` giữ lại để trả lý do đúng (`code: 'EXPIRED'`, thêm vào kết
quả harness hiện chỉ có `message`). Khi câu claim trả 0 dòng, harness đọc lại dòng để phân biệt
`EXPIRED` với "already processed".

**Cuộc đua duyệt ↔ hết hạn.** Cả hai là UPDATE có điều kiện trên cùng một dòng, cùng xuất phát
từ `status = 'pending'`. PostgreSQL khoá dòng cho câu tới trước; câu tới sau đánh giá lại `WHERE`
trên bản đã commit, thấy `status` không còn `pending`, khớp 0 dòng. Tính loại trừ **không** phụ
thuộc đồng hồ: hai tiến trình lệch giờ chỉ làm xê dịch thời điểm, không cho cả hai cùng thắng.

| Tình huống | Kết quả |
|---|---|
| Claim thắng lúc `T < expires_at`, skill chạy qua `expires_at` | chạy tới cùng → `approved`. Sweeper bỏ qua `deciding` |
| Sweep thắng | `expired`; người duyệt nhận `409 EXPIRED`; không có gì chạy |
| Claim thắng rồi release (kill switch, chưa chạm service) sau `expires_at` | về `pending` đã quá hạn → sweep kế tiếp chuyển `expired`; mọi decide ở giữa nhận `EXPIRED` |
| Claim thắng rồi tiến trình chết | `deciding` → sau 15 phút `failed` (sweeper có sẵn) → người reopen ⇒ hạn mới |
| Hai sweep chồng nhau (Workers không có leader lock) | một câu UPDATE khớp; bên kia 0 dòng, bỏ qua; side effect nằm sau `RETURNING` trong cùng transaction nên không lặp |
| Sweep lỗi giữa transaction | rollback toàn bộ; dòng vẫn `pending` quá hạn; lần sau làm lại. Trong lúc đó decide vẫn bị từ chối bởi điều kiện trong claim |
| Run bị cancel, approval còn `pending` | sweep chuyển approval `expired`; UPDATE run có guard `awaiting_approval` nên không đụng run đã `cancelled` |
| Reject ↔ sweep | loại trừ như duyệt ↔ sweep |

### 5.5 Sweeper

Thêm vào `services/approval-claim-sweeper.ts` (file E02 sở hữu), cùng dạng với
`sweepExpiredQuestions`:

```ts
export interface ExpiredApproval { approvalId: string; siteId: string; runId: string; runFailed: boolean }

export async function sweepExpiredApprovals(deps: {
  db: Database; now?: () => Date; limit?: number; scope?: SiteScope;
  notify?: (siteId: string, input: AgentNotificationInput) => void;   // slice 3
}): Promise<ExpiredApproval[]>;
```

Mỗi dòng, trong một transaction (duck-type `transaction` như `:114-116` để suite fake-DB vẫn chạy):

1. `UPDATE agent_approvals SET status='expired', decided_at=now, decision_reason='Not decided before the deadline.' WHERE id AND site_id AND kind='approval' AND status='pending' AND expires_at <= now RETURNING …` — 0 dòng ⇒ dừng, không làm gì nữa.
2. `UPDATE ai_approvals SET status='expired', decided_at=now WHERE id = legacy_approval_id AND site_id AND status='pending'`.
3. `UPDATE agent_tool_calls SET status='denied', error='Approval expired before a decision.', finished_at=now WHERE id = subject_id AND site_id AND status='pending_approval'`.
4. Nếu không còn dòng `agent_approvals` nào của run có `kind='approval'` và `status IN ('pending','deciding')`:
   `UPDATE agent_runs SET status='failed', error=…, finished_at=now, metrics = metrics || {stopReason:'approval_expired', approvalId} WHERE id AND site_id AND status='awaiting_approval'`.
5. `INSERT activity { action: 'approval.expired', payload: { approvalId, legacyApprovalId, runId, toolName, expiresAt, runFailed } }`.

Sau transaction: `observeApprovalDecision({ subjectType, status: 'expired', createdAt })`
(`services/agent-metrics.ts:237`) và `agentRunsTotal` như sweeper câu hỏi.

Lịch: thêm một lời gọi cạnh `agent-question-sweep` ở `serve.ts:686-693` (trong
`leaderLockedCallback`, tên `approval-expiry-sweep`) và `cloudflare.ts:283-296`. Hai file này
thuộc E07 theo `portfolio.md` §3.4 — mỗi file thêm đúng một khối, báo điều phối.

**Đã kiểm bởi implementer (review-log vòng 2):** dispatcher chặn goal có run cuối `failed` (`goal-dispatch-service.ts:322`). Thêm `approval_expired` vào danh sách nhãn `stop_reason` của metric (`agent-metrics.ts:229`, C14). Approval hết hạn làm đứt chuỗi thành công của agent như câu hỏi hết hạn (C17) — nêu trong docs. Nguyên văn giả định: Run `failed` với `stopReason: 'approval_expired'` không bị
dispatcher tự phát lại vô hạn. Tôi chọn `failed` để giống hệt `question_timeout`
(`agent-question-service.ts:606-622`) nhưng chưa đọc hết `goal-dispatch-service.ts`. Test S2-T4
ca 9 đo điều này; nếu dispatcher phát lại, đổi sang `cancelled` + `stopReason` và báo trong
review-log.

**Đã bỏ:** hết hạn "lười" (chỉ tính lúc đọc, không sweeper) — run kẹt `awaiting_approval` mãi
và tiếp tục ăn quota `agent.runs`, inbox vẫn hiện; cho reopen approval `expired` — biến hạn
thành thứ một cú bấm gỡ được, trong khi đề xuất lại thì đi qua gate với trạng thái hiện tại.

### 5.6 Reviewer

`ReviewerService.decide`, ngay sau phép kiểm `status` (`reviewer-service.ts:140-142`):
`expiresAt <= now` ⇒ `ReviewerError('EXPIRED', …, 409)`.

### 5.7 API

```
GET /api/v1/agent/approvals/policy            (control-plane admin; chỉ đọc)
200 { "data": {
  "ttlHours": 168, "source": "default",
  "bounds": { "minHours": 1, "maxHours": 2160, "defaultHours": 168 },
  "counts": { "pending": 3, "pendingWithoutExpiry": 1, "expiringWithin24h": 0, "expiredLast30d": 2 },
  "nextExpiryAt": "2027-01-03T09:12:00.000Z",
  "humanOnlySkills": ["createApiKey", "createFlow", "…"],
  "findings": []
} }

PUT /api/v1/agent/approvals/policy            (Human decider + control-plane admin)
{ "ttlHours": 72 }        → 200, cùng hình dạng với GET
{ "ttlHours": null }      → 200  (không hạn)
{ "ttlHours": 0 }         → 400 { "errors": [{ "code": "APPROVAL_TTL_INVALID", "message": "ttlHours must be an integer between 1 and 2160, or null." }] }
API key                   → 403 HUMAN_APPROVAL_REQUIRED
```

`findings`: `{ code: 'APPROVAL_TTL_STORED_INVALID' }` khi `storedInvalid`;
`{ code: 'APPROVAL_SWEEP_OVERDUE', count }` khi có approval `pending`, `expires_at < now - 15 phút`.

Hai route đăng ký **trước** các route `/approvals/:id/*` trong `routes/agent.ts` (cạnh
`GET /approvals` `:894`). Không va chạm: không có `GET`/`PUT /approvals/:id` trần. `humanOnlySkills`
lấy từ `ToolRegistryService.listTools()` (đã có `humanOnly` từ slice 1), không chép tay.

Bảng mã của `POST /agent/approvals/:id/decide` sau slice 2 (`DECIDE_REFUSAL_STATUS`):

| `result.code` | HTTP |
|---|---|
| `HUMAN_APPROVAL_REQUIRED` | 403 |
| `EXPIRED` | 409 (mã `EXPIRED`, như phép kiểm ở route `:1175`) |
| khác / không có | 409 `EXECUTION_FAILED` (như hôm nay) |

### 5.8 Skill

File mới `apps/cms/src/modules/approvals/skills.ts`, ghép vào harness bằng **một dòng**
`Object.assign(skills, approvalPolicySkills(...))` theo mẫu `backendTemplateSkills`
(`ai-harness.ts:2781-2784`):

| Skill | Capability | Cờ | Input | Output |
|---|---|---|---|---|
| `getApprovalPolicy` | `config:read` | — | `{}` | như `GET …/policy` |
| `setApprovalTtl` | `config:write` | `dangerous: true`, `humanOnly: true` | `{ ttlHours: integer 1…2160 \| null, reason: string 1…500 }` | như `GET …/policy` |

`setApprovalTtl` luôn park (slice 1), chỉ người duyệt, và khi chạy gọi
`ApprovalPolicyService.setTtl` với `actorUserId` = người duyệt (harness có `activeDecider`,
`ai-harness.ts:3069-3075`) và `approvalId`. Không yếu hơn REST: cùng service, cùng validator.
Schema Zod ở `packages/contracts/src/agent-tools/` (khối của E02 ở cuối file, theo §3.4) và
metadata ở `packages/ai-skills/src/skills.ts`; test đồng bộ registry sẵn có sẽ bắt thiếu.

Khi E01 có `proposeFeatureChange`, descriptor `approvals` của catalog gọi lại đúng service này;
`setApprovalTtl` vẫn giữ làm đường trực tiếp.

## 6. Slice 3 — báo trước và Studio

**Báo trước.** Trong cùng lượt sweep, trước bước expire: chọn approval `kind='approval'`,
`status='pending'`, `expires_at > now`, `expires_at - now <= min(24h, (expires_at - created_at)/2)`,
và chưa có dòng `activity` `approval.expiring` cho cặp (`approvalId`, `expiresAt`) đó (review-log C15: reopen giữ id nhưng đặt hạn mới). Với mỗi dòng: ghi `activity`
rồi gọi `deps.notify?.(siteId, { kind: 'approval', severity: 'warning', title: 'Approval expires soon', body, deepLink: '/mission-control/inbox?entry=approval:<id>', entityId })`.
`notify` do nơi lên lịch dựng từ `emitAgentNotification({ db, siteId, env })`
(`modules/notifications/agent-notifications.ts:86-100`) — hàm này không cần request context, khác
`buildAgentNotifier` (`notify-context.ts:22`). Không cột mới; khử trùng bằng `activity`. Trên
Workers không có leader lock nên hai sweep có thể cùng báo (Req 3.3 cho phép).

**Studio** (chỉ trong `apps/studio/src/modules/mission-control/` và
`settings/agent-harness-page.tsx`, không route mới):

- `use-inbox.ts:88-95`: urgency của approval có `expiresAt` tính theo hạn, như question (`:103-104`).
- `inbox.tsx` / `inbox-page.tsx`: dùng lại `<Countdown>` (đang dùng cho question, `inbox.tsx:183`);
  nhãn "Human approval only" khi `approvalPolicy === 'human_required'`.
- `settings/agent-harness-page.tsx:301`: cột hạn + trạng thái `expired` kèm `decisionReason`.
- `rollout-flags.tsx`: khối "Approval expiry" — ô số (giờ) + checkbox "No expiry" + Save gọi
  `PUT …/policy`; hiện `findings`. Không dùng dropdown (quy tắc 10 không phát sinh).
- Chuỗi ở `mission-control-i18n.ts` (module này có file i18n riêng; không đụng `locales/*` của E07).
- `api.ts`: `approvalPolicy()`, `setApprovalTtl()`; kiểu `AgentApproval` thêm `expiresAt`,
  `approvalPolicy` nếu chưa có.
- DoD §2d: chỉ thêm lời gọi tới endpoint cùng origin, qua `agentFetch` sẵn có ⇒ không đổi
  contract native host; ghi kết quả rà soát vào báo cáo.

## 7. Slice 4 — publish gate có LLM (B183)

`AgentArtifactService` (`services/agent-artifact-service.ts:37-40`) nhận tham số thứ ba tuỳ chọn
`deps?: { llm?: ConfiguredLLM | null }` và truyền vào `new ConstitutionService({ db, siteId, llm })`
ở `:137`. Route publish (`routes/agent.ts:1466-1477`) resolve LLM đúng như hai route constitution
đang làm (`:465-471`, `:493-499`): `resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c))`,
và bắt `GenerationQuotaError` bằng `generationQuotaResponse` (`:476-477`). Các nơi dựng khác
(`:1444`, `:1453`, `:1484`, `:1516`) không publish, không đổi.

`runLlmJudge` (`services/constitution-service.ts:481-…`): thay `JSON.stringify(content).slice(0, 6000)`
(`:510`) bằng: nếu dài hơn `LLM_JUDGE_MAX_CONTENT_CHARS` ⇒ trả `{ status: 'error', message: 'LLM_JUDGE_CONTENT_TOO_LARGE: …' }`
mà không gọi model. Hằng đặt `48_000` (≈ 12k token). Áp cho mọi nơi gọi `runLlmJudge` (dry-run,
policy của external action): ở đó trước đây nội dung dài được chấm trên 6000 ký tự đầu; giờ là
`error`, tức fail closed ở các caller coi `error` là thất bại (`:403-405`). Đây là đổi hành vi,
ghi CHANGELOG.

**Không làm:** nối `llm` vào `autonomousPublishHold` (`ai-harness.ts:3268`). Hôm nay một site có
`llm_judge` blocking thì mọi publish tự động ở L4 đều bị giữ cho người; nối LLM sẽ cho chúng tự
qua — **nới** một đường tự động, không ai yêu cầu, và không thuộc B183. Ghi backlog `B331` cho
owner quyết.

**Đã bỏ:** phương án (b) của backlog (từ chối kích hoạt constitution có `llm_judge` blocking) —
hai route constitution đã dùng LLM thật, nên "chưa hỗ trợ" chỉ đúng riêng ở publish.

## 8. Slice 5 — provider lạ không còn rơi về echo (B186)

`createRawLLMProvider` (`services/llm-provider.ts:1134-1212`):

```ts
export class LLMNotConfiguredError extends Error {
  readonly code = 'LLM_NOT_CONFIGURED';
}
/** chat() luôn reject; dựng không ném (route dựng provider sớm, xem :1120-1122). */
class UnconfiguredLLMProvider implements LLMProvider { constructor(readonly reason: string) {} … }
```

| `LLM_PROVIDER` | Hôm nay | Sau |
|---|---|---|
| không đặt, `''`, toàn khoảng trắng | echo | echo |
| `echo` | echo (`default:`) | echo (nhánh tường minh) |
| tên hợp lệ, đủ credential | provider thật | không đổi |
| tên hợp lệ, thiếu credential | echo + `console.warn` | `UnconfiguredLLMProvider("LLM_PROVIDER=openai requires OPENAI_API_KEY; set it, or set LLM_PROVIDER=echo for the offline stub")` |
| tên lạ (`opnai`) | echo, **không** cảnh báo | `UnconfiguredLLMProvider("LLM_PROVIDER=opnai is not a known provider (openai, anthropic, claude, gemini, nvidia, vertex, workers-ai, echo)")` |

Thông điệp chỉ chứa **tên** biến và giá trị của `LLM_PROVIDER` (không phải bí mật), không bao giờ
giá trị key. `console.warn` lúc dựng giữ lại (một dòng, cùng thông điệp). Provider chưa cấu hình được trả ra **trước** bước cửa sổ ngữ cảnh (`createWindowedLLMProvider`, `:1117-1132`), nếu không một `LLM_MODEL` lạ sẽ che nguyên nhân bằng lỗi giới hạn ngữ cảnh (review-log C16).

Local dev: `docker/docker-compose.yml:138` mặc định `echo`, `docker/.env.example:55` đặt `echo`,
`.env.example:87` để comment ⇒ `pnpm dev` và compose local không đổi.
`docker/docker-compose.gcp.yml:101` mặc định `gemini`: thiếu `GEMINI_API_KEY` thì Copilot giờ báo
`LLM_NOT_CONFIGURED` thay vì trả lời bằng stub — đúng ý B186, ghi upgrade note.

`resolveLLMProvider` / `resolveBudgetedLLMProvider` ép `LLM_PROVIDER: 'echo'` khi resolver không
trả gì (`services/ai-provider-resolution.ts:259`, `:292`) ⇒ vẫn echo. `hasConfiguredLLMProvider`
(`llm-provider.ts:1243-1255`) không đổi, nên provider "unconfigured" không bị tính quota (`:293`).
`withModelUsageReporting` (`:1090-…`) chỉ ghi khi có `usage` ⇒ không ảnh hưởng.

**[Giả định]** `POST /ai/chat` và `ai-chat-run-worker` hiện để lỗi provider nổi lên thành 500 /
run `failed` chung; implementer tìm chỗ bắt lỗi và ánh xạ `LLMNotConfiguredError` → `503
LLM_NOT_CONFIGURED` (Req 5.3). Test có sẵn `services/__tests__/llm-provider.test.ts` đang khẳng
định fallback echo cho trường hợp thiếu key — đó là hành vi bị đổi có chủ ý: sửa và liệt kê.

**Đã bỏ:** ném ngay lúc dựng (làm hỏng mọi request dựng provider mà không gọi model, chú thích
`:1120-1122`); chỉ báo tên lạ còn thiếu key vẫn echo (đúng trường hợp production dễ gặp nhất:
deploy quên secret, Copilot trả lời bằng stub mà không ai biết).

## 9. Slice 6 — B207 và B197

**B207.** Guard control-plane chặn mọi `/api/v1/agent/*` với non-admin
(`middleware/control-plane-access-guard.ts:9-13`, `:51-56`). Thêm một ngoại lệ hẹp, cùng kiểu với
`isSelfIntrospection` (`:96-98`):

```ts
/** Hai route mà người hỏi được tự phục vụ; handler tự kiểm requester (questionAnswerer). */
export function isRequesterQuestionRoute(method: string, path: string): boolean {
  return (method === 'GET' && /^\/api\/v1\/agent\/questions\/[^/]+\/?$/.test(path))
      || (method === 'POST' && /^\/api\/v1\/agent\/questions\/[^/]+\/answer\/?$/.test(path));
}
```

Trong guard: `if (isStaffUserSession(auth) && isRequesterQuestionRoute(...)) return next();` với
`isStaffUserSession` = có `userId`, không `apiKeyId`, không `anonymous`, không frontend audience,
không `delegatedBy`, không impersonation (phiên external JWT của một editor **được** tính) — cùng các điều kiện của `hasSiteAdminAccess` (`:117-124`) trừ `access.admin`.

Handler phải tự đứng được vì guard không còn che:

- `POST …/answer` (`routes/agent.ts:1012-1051`): đã gọi `questionAnswerer` (`:957-979`), nhánh
  `'requester'` viết sẵn cho đúng việc này (chú thích `:944-949`). Không đổi logic; sửa chú thích.
- `GET /questions/:id` (`:999-1005`): hôm nay **không** kiểm gì ngoài guard. Thêm: tải dòng, gọi
  `questionAnswerer`; `null` ⇒ `404` (không phải 403, để không dò được id).
- `GET /questions` (danh sách) vẫn sau guard — không mở.

`agentRouter` không có middleware cấp router (`grep "agentRouter.use"`: 0), mount trần ở
`index.ts:584`. **[Giả định]** không middleware nào khác trên `api` chặn non-admin ở prefix này;
test S6-T1 đo bằng request thật qua app đầy đủ.

Không có UI cho non-admin trong epic này (E02 không được thêm route Studio): requester dùng API,
hoặc deep link trong notification vẫn dẫn tới Mission Control (admin). Ghi backlog `B332`.

**Vùng dòng trong `routes/agent.ts` thuộc E03**; §3.4 đã dành `/questions/:id/answer` cho E02.
`GET /questions/:id` (7 dòng liền trên) cần báo điều phối.

**B197.** `parkForApproval` truyền `id: uuidv7()` cho cả hai insert (`ai-harness.ts:3941`,
`:3953`), dùng đúng generator mà `organization-harness.ts:62` đang dùng. Không migration: cột là
`text`, default nanoid vẫn ở đó cho các nơi khác. `executeLegacy` (`:4157`) cũng truyền. Id cũ
giữ nguyên. **[Giả định]** không consumer nào kiểm định dạng id approval (Slack để id trong
`value` của nút, `modules/chat-agent/routes.ts:341`; route dùng `:id` thô) — test S6-T2 chạy một
vòng park → decide với id mới qua cả hai route.

## 10. Ma trận quyền (sau E02)

`approvals:decide` = có capability đó hoặc control-plane admin. "Người" = Human decider.

| Hành động | Admin (phiên) | User có `approvals:decide` (phiên) | Requester không admin (phiên) | API key site | API key org | Reviewer agent | Slack (user link) | Webhook chat |
|---|---|---|---|---|---|---|---|---|
| Duyệt approval thường | ✔ | ✔ | ✘ guard | ✘ guard | **✘** `HUMAN_APPROVAL_REQUIRED` (C10a) | ✔ nếu `agentReview` + `review:*` + khác goal tree + đủ confidence | ✔ nếu user là admin | ✔ nếu user là admin |
| Duyệt approval **human-only** | ✔ | ✔ | ✘ | ✘ | **✘** `HUMAN_APPROVAL_REQUIRED` | **✘** `HUMAN_ONLY` | ✔ (OD-1) | **✘** `HUMAN_APPROVAL_REQUIRED` |
| Từ chối (mọi approval) | ✔ | ✔ | ✘ | ✘ | **✘** (C10a) | ✘ (reject của reviewer luôn escalate; human-only: `HUMAN_ONLY`) | ✔ | ✔ |
| Reopen `failed` | ✔ | ✔ | ✘ | ✘ | ✔ (không đổi) | ✘ | ✘ (không có route) | ✘ |
| Duyệt/từ chối/reopen `expired` | ✘ 409 | ✘ | ✘ | ✘ | ✘ | ✘ | ✘ | ✘ |
| Quyết định promotion | ✔ | theo `agents:freeze` | ✘ | ✘ | ✘ | ✘ | ✘ | ✘ |
| Đọc policy | ✔ | ✘ guard | ✘ | ✘ | ✔ | qua skill, cần `config:read` | — | — |
| Đổi TTL (REST) | ✔ | ✘ | ✘ | ✘ | **✘** | ✘ | — | — |
| Đề xuất đổi TTL (`setApprovalTtl`) | — | — | — | park | park | park | park | park |
| Trả lời câu hỏi | ✔ | ✔ | **✔ câu của mình** (slice 6) | ✘ | ✘ | ✘ | ✘ | ✘ |

"✘ guard" = bị `withControlPlaneAccessGuard` chặn trước khi tới handler. Hàng "API key site"
ở cột duyệt: key scope site không qua guard (`control-plane-access-guard.ts:55` chỉ nhận key
scope `organization`) **[đọc từ guard; chưa thử bằng request]**.

## 11. Lỗi và đồng thời (tóm tắt theo slice)

| Lỗi | Hành vi |
|---|---|
| DB lỗi khi đọc TTL lúc park | ném; không park; không rơi về "không hạn" |
| DB lỗi trong sweep một dòng | rollback dòng đó; log `[approval-expiry-sweep]`; dòng khác chạy tiếp; lần sau làm lại |
| Sweep không chạy (cron chết) | approval quá hạn vẫn `pending` trong inbox nhưng **không duyệt được** (điều kiện trong claim); `findings` báo `APPROVAL_SWEEP_OVERDUE` |
| Notify lỗi | nuốt (như mọi notify khác); `activity` đã ghi |
| Reviewer + người cùng duyệt | claim có sẵn quyết định (`ai-harness.ts:4667-4692`); không đổi |
| Người duyệt đúng lúc policy đổi | approval giữ hạn lúc park |
| `setTtl` hai request cùng lúc | đọc-sửa-ghi trong transaction với `SELECT … FOR UPDATE` trên dòng setting; cái sau thấy giá trị của cái trước ở `before` |
| LLM lỗi ở publish gate | evaluator `error` ⇒ blocking chặn (fail closed, `constitution-service.ts:403-405`) |
| `LLM_PROVIDER` sai | request gọi model lỗi `LLM_NOT_CONFIGURED`; request không gọi model không ảnh hưởng |

## 12. Nâng cấp và rollback

**Migration: không.** Không cột, bảng hay index mới. Số `0097` bỏ trống. Không bảng mới ⇒ không
dòng `rls-policies.sql`. (Index một phần trên `expires_at` đã được cân nhắc và bỏ: sweeper câu
hỏi quét cùng bảng không có index tương ứng, và số dòng `pending` nhỏ; thêm sau nếu đo thấy chậm.)

**Nâng cấp N-1 → N.**

- Không approval nào hết hạn ngay sau nâng cấp: dòng cũ có `expires_at = NULL` (D2). Preflight
  vì vậy không có gì để đếm; `GET …/policy` báo `pendingWithoutExpiry` để người biết còn bao
  nhiêu dòng không hạn và tự xử lý.
- Hành vi đổi ngay khi deploy, không cần bật gì: sáu mục ở §4.7, cộng B186 (§8) và giới hạn judge
  (§7). Tất cả vào CHANGELOG mục **Changed** + "Upgrade notes" của docs.
- Code N-1 chạy cạnh code N (rolling): N-1 đã hiểu `expired` và đã kiểm `expires_at` khi duyệt;
  nó park approval không hạn (như cũ) và cho reviewer duyệt skill never-autonomous cho tới khi bị
  thay hết. Chấp nhận trong cửa sổ rolling; nêu trong upgrade note.

**Rollback N → N-1.** Không có gì để gỡ ở schema. Approval park bởi N giữ `expires_at` và
`human_required`; N-1 tôn trọng cả hai ở chỗ nó đã kiểm (`ai-harness.ts:4350`, `:4367-4368`,
`reviewer-service.ts:147`) nhưng không sweep ⇒ approval quá hạn nằm lại `pending`, không duyệt
được qua route (`routes/agent.ts:1175`). Dòng `expired`: N-1 coi là đã xử lý. Setting
`agentApprovals` bị N-1 bỏ qua.

**Rollback bằng cấu hình (không đổi code).** TTL: `PUT …/policy { ttlHours: null }` tắt hạn cho
approval mới; giá trị cũ nằm trong `activity` `approval.policy_updated`. Human-only: không có,
có chủ ý (Req 1.12).

**Không có release flag** — lệch có chủ ý so với hàng "Discover" của
`agent-operability-contract.md` §1. Lý do: human-only là bất biến an toàn (một cờ tắt được nó
chính là lỗ hổng epic này đóng); hết hạn bật mặc định theo D2 và công tắc của nó là TTL `null`.
Vì vậy "OFF ⇒ route 404" không áp dụng; thay vào đó test chạy cả TTL đặt lẫn TTL `null`. Điều phối đã xác nhận (OD-4).

## 13. Mô hình đe doạ

Tài sản: quyền quyết định thay cho con người. Kẻ tấn công: một agent bị prompt-injection (qua
nội dung site, câu trả lời, tài liệu), có thể đang giữ API key, đang chạy như reviewer, hoặc điều
khiển một automation có webhook secret.

| # | Đe doạ | Trước E02 | Kiểm soát | Còn lại |
|---|---|---|---|---|
| T1 | Agent A đề xuất `createApiKey`; agent B (reviewer, goal tree khác) duyệt | Được (`reviewer-service.ts:143-156`) | Req 1.6, 1.7; hai lớp (reviewer + `executeApproved`) | — |
| T2 | Agent giữ API key scope organization tự duyệt đề xuất của mình | Thực tế 500 (FK), không phải thiết kế | Req 1.7, 1.9: 403 tường minh cho mọi approval | — (`B333` không còn cần) |
| T3 | Bot giữ webhook secret duyệt dưới tên admin đã link | Được (P6) | K5 | Slack: ai chiếm được tài khoản Slack của admin thì duyệt được (OD-1) |
| T3b | Token máy do external issuer tin cậy cấp, hoặc phiên impersonation, duyệt dưới tên một admin | Được: cả hai là `human` | K7 | — |
| T3c | Agent tự nới ngân sách publish (`createIntent`) hoặc mở kênh đẩy dữ liệu ra ngoài (`createCdcSubscription`) khi có grant L4 | Được | Req 1.13 | Sửa/xoá intent và subscription có sẵn không thuộc phạm vi |
| T4 | Skill module mới quên `dangerous`, chạy thẳng | Có thể | K4: human-only ⇒ dangerous trong gate | Skill nguy hiểm mà tác giả **không** khai `humanOnly` — review code, ngoài tầm runtime |
| T5 | Site override `agent_tools` hạ risk của skill human-only | `policy.risk` hạ được, nhưng tập tên vẫn giữ | Gate đọc khai báo của instance, không đọc override | — |
| T6 | Sửa `approval_policy` trong DB về `before_execute` | Hạ được với skill ngoài external | Kiểm khai báo hiện tại (K3) | Người có quyền ghi DB làm được mọi thứ; ngoài mô hình |
| T7 | Đăng ký lại skill bỏ `humanOnly` khi approval đang pending | — | Policy đã lưu (K3) | — |
| T8 | Duyệt một đề xuất rất cũ khi nội dung/cấu hình đã đổi | Được, vô hạn | TTL + điều kiện trong claim | Trong TTL nội dung vẫn có thể đổi; `expect` (B119) là kiểm soát cho việc đó, không thuộc epic |
| T9 | Agent kéo dài cửa sổ: đề xuất `setApprovalTtl { null }` | — | `humanOnly: true` | Người duyệt nhầm — hiển thị rõ trước/sau ở inbox |
| T10 | Agent ghi thẳng `agentApprovals` bằng `upsertSetting` | — | `upsertSetting` thuộc tập tên ⇒ human-only; validator chặn giá trị sai | Giá trị hợp lệ mà người duyệt — như T9 |
| T11 | Agent tự nới chính cổng: bật `contentOs.agentReview` qua `upsertSetting` | Reviewer agent duyệt được đề xuất đó | Human-only (hệ quả của Req 1) | E01 slice 6 khoá hẳn key |
| T12 | Đua duyệt ↔ hết hạn để chạy action đã hết hạn | Chỉ có phép đọc trước | Điều kiện trong câu UPDATE (Req 2.6) | Claim lấy trước hạn chạy quá hạn vài giây — chấp nhận |
| T13 | Reopen để hồi sinh approval hết hạn | — | `expired` không reopen được (Req 2.8) | — |
| T14 | Dùng mã lỗi để dò id approval site khác | 404 trước 403 (`routes/agent.ts:1162-1173`) | Giữ thứ tự; test cô lập hai site | — |
| T15 | Non-admin dùng ngoại lệ guard của B207 để đọc câu hỏi người khác | — | Handler kiểm requester, `404` | — |
| T16 | Nội dung artifact chứa chỉ thị cho judge | `untrustedBlock` + luật (`constitution-service.ts:494-511`) | Không đổi | Judge là model; fail closed khi `error` |
| T17 | Vi phạm đặt ở cuối artifact dài để lọt judge | Sẽ lọt khi nối LLM (cắt 6000) | `LLM_JUDGE_CONTENT_TOO_LARGE` ⇒ error | — |
| T18 | Deploy thiếu key, Copilot trả lời bằng stub, người tưởng là model | Có | B186 | — |
| T19 | Từ chối dịch vụ: agent có key từ chối mọi đề xuất | Thực tế 500 | Req 1.9: key không từ chối được | Webhook chat (có `userId`) vẫn từ chối được: fail-safe, audit có `decidedBy` |

Nội dung do người dùng/site cung cấp (lý do park, `contextMessage`, `reason` của
`setApprovalTtl`) là dữ liệu: hiển thị, không bao giờ được diễn giải thành quyết định.

## 14. Agent runbook (hợp đồng §1) — nội dung cho docs

Trang docs: `docs/{en,vi}/features/agent-harness-layer.md`, mục mới "Approvals: human-only and
expiry" + "Agent runbook".

| Năng lực | Agent làm gì | Bằng chứng |
|---|---|---|
| Discover | `getApprovalPolicy` → TTL, số pending/expired, `humanOnlySkills`; `GET /agent/tools` → `humanOnly` từng tool | S2-T8, S1-T8 |
| Preflight | `setApprovalTtl` validate trước khi park (`VALIDATION` nếu ngoài `1…2160`/`null`); `findings` của policy nêu điều kiện hỏng (`APPROVAL_SWEEP_OVERDUE`) | S2-T8 ca 3, S2-T2 |
| Enable / disable | Hết hạn: bật sẵn; tắt = đề xuất `setApprovalTtl { ttlHours: null }` → người duyệt. Human-only: không tắt được | S2-T9, Req 1.12 |
| Modify | `setApprovalTtl { ttlHours, reason }` → park → người duyệt trong Mission Control | S2-T8 |
| Upgrade | Không migration; approval cũ không hết hạn; đọc "Upgrade notes" + `pendingWithoutExpiry` | §12 |
| Verify | `getApprovalPolicy`: `findings` rỗng, `ttlHours` đúng giá trị vừa duyệt | S2-T8 ca 5 |
| Roll back | `setApprovalTtl` với giá trị `before` lấy từ `activity` `approval.policy_updated`; approval đã park không bị đụng | S2-T9 |

## 15. Setup impact, multi-tenant, native host (DoD)

- **Setup impact** (dòng `590–599`): không bước setup mới, không biến môi trường mới, không
  migration. Ghi một dòng `590` kết quả `n/a` kèm lý do, và một dòng `591` cho đổi hành vi
  `LLM_PROVIDER` (wizard nào kiểm provider phải coi "tên lạ" là lỗi) — implementer xác nhận bằng
  `pnpm registry:check` ngay trước khi merge.
- **Multi-tenant (§2b):** không bảng mới. Mọi câu lệnh mới có `site_id`: sweeper xử lý từng dòng
  trong site của dòng đó (như `approval-claim-sweeper.ts:140-141`), policy service lọc theo
  `siteId`. Test cô lập hai site ở S1-T5 (i), S2-T4 (ca 7), S2-T8 (ca 6).
- **Route guard (§2c):** hai route mới dưới `/api/v1/agent` (đã trong `CONTROL_PLANE_PATHS`);
  một ngoại lệ guard (slice 6) có test ở `security-guards.wiring.test.ts` (file của E03 — thêm
  assertion, báo điều phối).
- **Native host (§2d):** Studio chỉ gọi thêm endpoint cùng origin qua `agentFetch`; không đổi
  auth/token/base URL/build.

## 16. Giả định chưa kiểm (gom lại)

1. Override `agent_tools` ghi đè được `riskPolicy` của tool core (§4.5).
2. Run `failed`/`approval_expired` không bị dispatcher phát lại vô hạn (§5.5).
3. `POST /ai/chat` và worker chưa ánh xạ lỗi provider thành mã riêng (§8).
4. Không middleware nào khác chặn non-admin ở `/api/v1/agent/questions/*` (§9).
5. Không consumer nào kiểm định dạng id approval (§9).
6. API key scope site không qua được control-plane guard (§10).
7. `test-utils/agent-tool-args.ts` dựng được args hợp lệ cho phần lớn 21 skill (S1-T3).
8. Không bước nào ở đây đã được **chạy**; mọi số dòng là của `0185dc0b` và sẽ lệch sau khi các
   epic khác merge vào `ai-harness.ts` / `routes/agent.ts`.

## 17. Quyết định còn mở cho owner / điều phối

| # | Câu hỏi | Mặc định trong spec | Phương án khác |
|---|---|---|---|
| OD-1 | **Đã chốt: Slack là người.** Nút Approve trong Slack có tính là người với approval human-only không? | Có (Slack xác thực người bấm) | Không: mọi kênh chat đều `delegatedBy`; duyệt nhóm skill này chỉ trong Studio. An toàn hơn nếu coi tài khoản Slack là ranh giới yếu |
| OD-2 | **Đã chốt: chặn**, gồm cả OAuth token và phiên impersonation; JWT external issuer chỉ bị chặn ở approval human-only và promotion (K7). API key (kể cả scope organization) mất quyền duyệt skill human-only — vượt chữ của D3 | Chặn | Chỉ chặn reviewer agent: khi đó "human-only" không còn đúng nghĩa và T2 mở |
| OD-3 | **Đã chốt: làm.** Publish gate gọi model trả tiền cho mỗi `llm_judge` (B183 phương án a), giới hạn 48 000 ký tự | Làm | Phương án (b) của backlog: từ chối kích hoạt constitution có `llm_judge` blocking |
| OD-4 | **Đã chốt: không flag.** Epic không khai release flag (lệch hợp đồng §1 "Discover") | Không flag | Khai flag `approvals.expiry` chỉ cho phần hết hạn; human-only vẫn không flag |
| OD-5 | **Đã chốt: như mặc định.** Giới hạn TTL `1…2160` giờ và cho phép `null` (không hạn) | Như vậy | Cấm `null` (luôn có hạn) — khi đó rollback bằng cấu hình chỉ còn "đặt 90 ngày" |
