# Tasks — `approval-integrity` (v2.7.0 · E02)

> Đi kèm `requirements.md`, `design.md`. Mỗi task là **một commit**. Đường dẫn tính từ gốc repo.
> Lệnh test: `pnpm -F @lumibase/cms test -- <file>`; test `*.db.integration.test.ts` cần Postgres
> (`docker compose -f docker/docker-compose.yml up -d`). Cuối mỗi slice: `pnpm typecheck`.
>
> **Kiểm đột biến** (bắt buộc cho mọi task có nhãn 🔒): sau khi test xanh, tạm bỏ đúng phép kiểm
> nêu ở cột "Đột biến", chạy lại, test nêu tên phải **đỏ**, rồi hoàn nguyên. Ghi vào báo cáo
> từng dòng: đột biến nào, test nào đỏ. Đột biến không làm test nào đỏ nghĩa là task chưa xong.
>
> Không sửa, bỏ qua hay nới test có sẵn để xanh. Test có sẵn mã hoá đúng hành vi mà epic này cố ý
> đổi thì được sửa, và phải liệt kê trong báo cáo (đã biết trước: ghi ở từng task).

## Thứ tự và phụ thuộc

```
Slice 1 (humanOnly)  ──►  PR hợp đồng, merge trước, E01 rebase lên
Slice 2 (expiry)     ──►  cần Slice 1 (dùng DECIDE_REFUSAL_STATUS, approval-human-only.ts)
Slice 3 (báo trước + Studio) ─► cần Slice 2
Slice 4 (B183), Slice 5 (B186), Slice 6 (B207, B197) ─► độc lập, làm sau Slice 2
Slice 7 (docs, runbook, DoD) ─► phần của slice nào merge cùng slice đó; mục còn lại làm cuối
```

Slice 1 nằm trên nhánh `claude/v270-approval-integrity`, **tách commit** khỏi phần còn lại để
điều phối cắt được thành PR riêng.

---

## Slice 1 — Hợp đồng `humanOnly` (Req 1)

### S1-T1 · Hàm phân loại và trường `humanOnly`

- **File:** mới `apps/cms/src/services/approval-human-only.ts`; sửa
  `apps/cms/src/services/ai-harness.ts` (`SkillDefinition` `:107-130`; xoá hai tập ở `:403-411`,
  `:423-438` và import + re-export `NEVER_AUTONOMOUS_SKILLS`; `cappedAtApproval` `:441-443`).
- **Làm:** design §4.1. Chưa đổi hành vi nào: mọi nơi gọi `cappedAtApproval(skillName)` truyền
  thêm khai báo, kết quả như cũ vì chưa skill nào khai `humanOnly`.
- **Test:** mới `apps/cms/src/services/__tests__/approval-human-only.test.ts`
  - mỗi tên trong hai tập ⇒ `true`, kể cả khi truyền `{ humanOnly: false }`;
  - `{ humanOnly: true }` với tên lạ ⇒ `true`; `{}`/`null`/`undefined` với tên lạ ⇒ `false`;
  - mọi tên trong hai tập là skill core có thật (mở rộng ý của
    `never-autonomous-skills.test.ts:12` sang `IRREVERSIBLE_SKILLS`);
  - snapshot nội dung hai tập (7 + 14 tên) để việc thêm/bớt tên là thay đổi phải nhìn thấy.
- **Xong khi:** `never-autonomous-skills.test.ts` xanh không sửa; `pnpm typecheck` xanh.

### S1-T2 · 🔒 Gate: human-only luôn dangerous, trần L2, không tự chạy

- **File:** `apps/cms/src/services/ai-harness.ts` (`:3646-3651`, `:3665`, `:3688-3694`, `:3848`,
  `:4152-4154`, `:5388-5394`).
- **Làm:** design §4.2.
- **Test:** mới `apps/cms/src/services/__tests__/human-only-gate.db.integration.test.ts`, dùng
  một skill thử đăng ký vào harness: `{ name: 'probeHumanOnly', requiredCapabilities:
  ['config:read'], humanOnly: true }` — cố ý **không** `dangerous`, capability không phải write,
  tên không bắt đầu bằng `delete`, để không quy tắc cũ nào cứu nó.
  1. Không grant: `execute` ⇒ `pending_approval`; handler **không** được gọi (spy).
  2. Grant L4 cho `(role, 'config:read')` và cho tên skill: vẫn `pending_approval`, handler
     không được gọi, không có dòng `kind='veto'`.
  3. Grant L3 + `contentOs.vetoWindow` bật: vẫn `pending_approval`, không có dòng `kind='veto'`.
  4. `autonomyCap: 0` ⇒ `denied` `AUTONOMY_SHADOW`, không có approval nào.
  5. Override `agent_tools` của site đặt `riskPolicy.level = 'safe'` cho skill đó: vẫn
     `pending_approval`.
  6. Harness dựng với `enableAgentHarnessAudit: false` (chế độ legacy): `pending_approval`,
     handler không được gọi.
  7. External tool thử (`risk: low`, reversible, `minAutonomousLevel` đạt được) khai thêm
     `humanOnly: true`, grant đủ mức: `pending_approval`. Cùng tool **không** `humanOnly`: tự chạy
     như hôm nay (đối chứng, để biết ca 7 đỏ vì đúng lý do).
  8. Đối chứng: cùng skill thử bỏ `humanOnly` ⇒ `executed` ở mọi ca 1–3 (chứng minh test đang đo
     `humanOnly`, không phải thứ khác).
- **Đột biến:** (a) bỏ `humanOnly` khỏi `isDangerous` ⇒ ca 1 đỏ; (b) để `irreversible: false` ⇒
  ca 2 đỏ; (c) bỏ nhánh `executeLegacy` ⇒ ca 6 đỏ; (d) bỏ `&& !humanOnly` ở external ⇒ ca 7 đỏ.
  Đột biến "bỏ `!humanOnly &&` ở nhánh L3" **không** làm test nào đỏ (trần L2 đã chặn): ghi rõ
  trong báo cáo là phòng thủ thừa có chủ ý, không tính là thiếu test.
- **Xong khi:** 8 ca xanh; `autonomy-resolver.property.test.ts`,
  `external-action-tools.db.integration.test.ts`, `ai-harness-item-impact.db.integration.test.ts`
  xanh không sửa.

### S1-T3 · 🔒 Đóng dấu `human_required` lúc park

- **File:** `apps/cms/src/services/ai-harness.ts` (`parkForApproval`, `:3953-3968`).
- **Làm:** design §4.3.
- **Test:** thêm vào `human-only-gate.db.integration.test.ts`
  1. park `createApiKey`, `deleteCollection` và `probeHumanOnly` ⇒ dòng `agent_approvals` có
     `approval_policy = 'human_required'`;
  2. park `updateItem` trên item đã publish (dangerous, không human-only) ⇒ `before_execute`
     như hôm nay;
  3. bảng tham số trên **mọi** tên của hai tập: `isHumanOnlySkill` đúng và, với những skill
     dựng được args hợp lệ từ `test-utils/agent-tool-args.ts`, dòng park ra mang
     `human_required`. Skill nào không dựng được args thì liệt kê tên trong test (không âm thầm
     bỏ qua).
- **Đột biến:** bỏ nhánh đóng dấu ⇒ ca 1 đỏ.
- **Xong khi:** xanh; không test nào đang so `approvalPolicy === 'before_execute'` cho skill
  thuộc hai tập bị vỡ (nếu có: sửa và liệt kê).

### S1-T4 · 🔒 Reviewer agent bị chặn (D3)

- **File:** `apps/cms/src/services/reviewer-service.ts` (`:143-162`).
- **Làm:** design §4.4 (đưa `toolNameOf` lên trước, thêm nhánh tên).
- **Test:** mới `apps/cms/src/services/__tests__/human-only-reviewer.db.integration.test.ts`,
  `contentOs.agentReview` bật, reviewer có `review:items`, `review:schema` và `admin`, run của
  reviewer ở goal tree khác, `confidence: 1`:
  1. approval của `createApiKey` park sau slice 1 ⇒ `ReviewerError` `HUMAN_ONLY` 403; `execute`
     (spy) **không** được gọi; dòng vẫn `pending`; không có dòng `activity` `review.escalated`.
  2. cùng approval, `decision: 'rejected'` ⇒ cũng `HUMAN_ONLY`.
  3. approval kiểu cũ: sửa tay `approval_policy = 'before_execute'` cho dòng của `upsertSetting`
     (giả lập dòng trước nâng cấp) ⇒ vẫn `HUMAN_ONLY` (nhánh tên).
  4. approval của `probeHumanOnly` park sau slice 1 ⇒ `HUMAN_ONLY` (nhánh policy đã lưu).
  5. đối chứng: approval `updateItem` (không human-only) ⇒ `decided` và action chạy, như
     `g1-reviewer-execution.test.ts` đang khẳng định.
  6. qua route thật `POST /api/v1/agent/approvals/:id/agent-decide` ⇒ `403` body
     `{ errors: [{ code: 'HUMAN_ONLY' }] }`.
- **Đột biến:** (a) bỏ nhánh tên ⇒ ca 3 đỏ; (b) bỏ nhánh policy ⇒ ca 4 đỏ; (c) bỏ cả khối ⇒
  ca 1 **phải vẫn** không chạy action (lớp `executeApproved`), nhưng ca 1 đỏ ở khẳng định "không
  có `review.escalated`" — ghi lại để thấy hai lớp độc lập.
- **Xong khi:** xanh; `agent-reviewer.property.test.ts`,
  `g2-reviewer-admin-contract.db.integration.test.ts` xanh. Test có sẵn nào đang cho reviewer
  duyệt một skill thuộc hai tập thì mã hoá đúng hành vi D3 đảo ⇒ sửa và liệt kê.

### S1-T5 · 🔒 `executeApproved` và hai route decide

- **File:** `apps/cms/src/services/ai-harness.ts` (`:4367-4368`);
  `apps/cms/src/routes/agent.ts` (chỉ trong handler `/approvals/:id/decide`, `:1221-1229`, và một
  hằng `DECIDE_REFUSAL_STATUS` đặt ngay trên handler); `apps/cms/src/routes/ai.ts` (`:850-862`).
- **Làm:** design §4.4.
- **Test:** mới `apps/cms/src/routes/__tests__/human-only-decide.db.integration.test.ts`. Với
  approval của `createApiKey` và của `probeHumanOnly`, mỗi decider × mỗi route
  (`/agent/approvals/:id/decide`, `/ai/approvals/:id/decide`):
  - a. phiên user admin ⇒ `200`, action chạy đúng một lần;
  - b. API key scope site có quyền admin ⇒ `403 HUMAN_APPROVAL_REQUIRED`;
  - c. API key scope organization ⇒ `403 HUMAN_APPROVAL_REQUIRED`;
  - d. gọi `executeApproved` trực tiếp với `decider` bỏ trống và với `{ kind: 'agent' }` ⇒
    `denied` `HUMAN_APPROVAL_REQUIRED`;
  - e. sau b/c/d: dòng `agent_approvals` vẫn `pending`, `decided_by`/`decided_at` null, run vẫn
    `awaiting_approval`, không có tool call mới; rồi (a) vẫn duyệt được;
  - f. dòng kiểu cũ (`approval_policy = 'before_execute'`, skill `createApiKey`) + API key ⇒
    vẫn 403 (khai báo hiện tại);
  - g. dòng `human_required` của một skill mà khai báo hiện tại **không** human-only (đăng ký
    lại `probeHumanOnly` không có cờ) + API key ⇒ vẫn 403 (policy đã lưu);
  - h. `decision: 'rejected'` bằng API key trên approval human-only ⇒ `200` (K6), action không
    chạy;
  - i. cô lập hai site: id approval của site B gọi dưới site A ⇒ `404`, bất kể decider;
  - j. đối chứng: approval `updateItem` + API key có `approvals:decide` ⇒ `200` như hôm nay.
- **Đột biến:** (a) bỏ `isHumanOnlySkill(...)` khỏi biểu thức ⇒ ca f đỏ; (b) bỏ vế policy đã
  lưu ⇒ ca g đỏ; (c) đổi `decider?.kind !== 'human'` thành `decider?.kind === 'agent'` ⇒ ca b,
  c, d (bỏ trống) đỏ; (d) bỏ ánh xạ mã ở route ⇒ ca b đỏ ở status code.
- **Xong khi:** xanh; `g1-approval-execution.test.ts`, `ai-approvals-authorization.test.ts`,
  `g2-approval-requester*.db.integration.test.ts`, `g1-approval-concurrency.db.integration.test.ts`
  xanh. Test có sẵn dùng API key để duyệt skill thuộc hai tập (nếu có) ⇒ sửa và liệt kê.

### S1-T6 · 🔒 Kênh chat: webhook chung không phải người

- **File:** `apps/cms/src/env.ts` (`AuthPrincipal`, `:505-545`);
  `apps/cms/src/modules/chat-agent/dispatch.ts` (`:36-38`);
  `apps/cms/src/services/governed-capabilities.ts` (`:231-244`).
- **Làm:** design §4.4 "Kênh chat".
- **Test:** thêm vào `apps/cms/src/modules/chat-agent/__tests__/chat-agent.db.integration.test.ts`
  (hoặc file mới cạnh nó nếu file đó quá dài):
  1. webhook chung, user đã link là admin, approval `createApiKey` ⇒ `403`
     `HUMAN_APPROVAL_REQUIRED`, approval vẫn `pending`;
  2. cùng request trên approval `updateItem` ⇒ `200` như hôm nay;
  3. Slack interaction, cùng user, approval `createApiKey` ⇒ được duyệt (K5);
  4. đơn vị: `approvalDeciderFromAuth({ type: 'user', userId, delegatedBy: 'x', raw: {} })` ⇒
     `{ kind: 'api_key' }`; không có `delegatedBy` ⇒ `human`;
  5. đơn vị: `chatPrincipal({ userId, channel: 'slack' })` không có `delegatedBy`;
     `channel: 'webhook'` và một tên kênh lạ đều có.
- **Đột biến:** bỏ `&& !auth?.delegatedBy` ⇒ ca 1 và 4 đỏ.
- **Xong khi:** xanh; `g2-governed-capabilities.test.ts`, `signatures.test.ts` xanh. Nếu owner
  chọn OD-1 phương án (a), ca 3 đảo thành 403 và `chatPrincipal` luôn đặt `delegatedBy`.

### S1-T7 · Promotion dùng chung Human decider

- **File:** `apps/cms/src/routes/agent.ts` (handler `:394-420`). **Vùng dòng này thuộc E03 theo
  `portfolio.md` §3.4** — báo điều phối trước khi sửa; nếu E03 từ chối, bỏ task (không chặn hợp
  đồng, Req 1.10 ghi "không có khai thác đã biết").
- **Test:** thêm một ca vào test route promotion hiện có (tìm bằng
  `grep -rl "promotions" apps/cms/src/routes/__tests__`): principal `delegatedBy` ⇒
  `403 HUMAN_APPROVAL_REQUIRED`; phiên admin ⇒ như cũ.
- **Xong khi:** xanh.

### S1-T8 · Khám phá: `humanOnly` ở `GET /agent/tools` + kiểu SDK

- **File:** `apps/cms/src/services/tool-registry-service.ts` (`:143-157`, và sau vòng trộn
  override `:238-260`); `packages/sdk/src/types.ts` (`:106` vùng `AgentToolDefinition`).
- **Làm:** design §4.5.
- **Test:** thêm vào test của tool registry (tìm bằng `grep -rl "ToolRegistryService"
  apps/cms/src --include=*.test.ts`):
  1. `createApiKey` ⇒ `humanOnly: true`, `riskPolicy.approvalPolicy: 'human_required'`;
  2. `listItems` ⇒ `humanOnly: false`;
  3. override của site đặt `riskPolicy.approvalPolicy: 'none'` cho `createApiKey` ⇒ response
     vẫn `humanOnly: true`, `human_required`;
  4. mọi tool trong response có `humanOnly` kiểu boolean.
- **Xong khi:** xanh; `pnpm -F @lumibase/sdk build` (hoặc typecheck) xanh.

### S1-T9 · Docs + CHANGELOG của slice 1 (cùng PR hợp đồng)

- **File:** `CHANGELOG.md` (mục Unreleased: 6 dòng ở design §4.7, đánh dấu **Changed/Security**);
  `docs/en/ai-skills.md` + `docs/vi/ai-skills.md` (mục "Human-only skills": định nghĩa, cách khai
  `humanOnly: true`, bảng bảo đảm ở requirements §"Hợp đồng cho epic khác", danh sách tên sinh từ
  `GET /agent/tools`); `docs/en/features/agent-harness-layer.md` + bản `vi` (ai duyệt được gì);
  `docs/{en,vi}/api/hono-api-spec.md` (mã `HUMAN_APPROVAL_REQUIRED` ở hai route decide, trường
  `humanOnly` ở `/agent/tools`); `docs/en/mcp/governed-tool-contract.md` + bản `vi` nếu nó mô tả
  ai duyệt.
- **Làm:** theo quy trình i18n trong `CLAUDE.md` (kiểm `sourceLang` từng file trước khi sửa;
  `parity` → `verify` → `stamp-pair --verified` → `detect` → bỏ artefact).
- **Xong khi:** `pnpm docs:i18n:detect` báo các cặp đã sửa up-to-date; upgrade note nêu rõ mục
  2 của §4.7 (API key không còn duyệt được).

**Điều kiện xong của Slice 1:** S1-T1…T6, T8, T9 xanh (T7 tuỳ E03); bảng đột biến đầy đủ trong
báo cáo; `pnpm -F @lumibase/cms test` và `pnpm typecheck` xanh toàn bộ; E01 khai được
`humanOnly: true` trên một skill ở file module của mình và nhận đủ bảng bảo đảm mà không sửa
`ai-harness.ts`.
