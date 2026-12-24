# Review log — `approval-integrity` (v2.7.0 · E02)

Implementer phản biện spec; research trả lời `accepted` (sửa spec) hoặc `rejected` (lý do). Tối đa hai
vòng, còn lại điều phối quyết. `file:line` tính từ `apps/cms/src/`, cây nguồn `137eed7a`.

## Quyết định điều phối đã có

- **OD-1:** nút Approve trong Slack vẫn là Human decider.
- **OD-2:** API key và OAuth token không duyệt được skill human-only; ghi CHANGELOG và upgrade note.

## Vòng 1 — Slice 1

Đã đối chiếu và đồng ý: danh sách nơi ghi `agent_approvals`/`ai_approvals` ở design §3 (grep lại
`insert|update|delete` trên `apps/`, `packages/`: không thêm nơi nào), `parkForApproval` là nơi duy nhất
tạo approval thực thi được, `runSkill` không có caller production ngoài harness, K1–K6.

| # | Điểm | Bằng chứng | Đề xuất | Chặn build? | Trả lời |
|---|---|---|---|---|---|
| C1 | **External tool `read_only` + `humanOnly: true` vẫn tự chạy** nếu làm đúng design §4.2, trái Req 1.2/1.4 | `services/ai-harness.ts:5386`: cả khối park nằm trong `if (governance.effectful \|\| policyNeedsHuman)`. `read_only` có `effectful: false` (`services/external-action-tools.ts:107-109`), nên thêm `&& !humanOnly` vào `autonomous` không bao giờ được xét tới | Đưa `humanOnly` vào điều kiện vào khối, và vào điều kiện resolve mức autonomy (`:5332`) để L0 vẫn từ chối | Không, làm luôn | |
| C2 | External tool **không có chỗ khai** `humanOnly` | `externalSkillDefinitions` (`services/ai-harness.ts:2826-2858`) dựng `SkillDefinition` từng trường; `ExternalActionToolDefinition` (`packages/contracts/src/platform/external-actions.ts:126-144`) không có trường này. Ca 7 của S1-T2 không viết được | Thêm `humanOnly?: boolean` vào contract đó, kiểm kiểu lúc đăng ký, chuyển tiếp sang skill | Không, làm luôn | |
| C3 | Định nghĩa Human decider chưa nói gì về phiên impersonation | `approvalDeciderFromAuth` (`services/governed-capabilities.ts:231-244`); `isImpersonated` đã có sẵn. Chi tiết gửi điều phối và reviewer bằng tin nhắn | Phiên impersonation không phải Human decider: người đứng sau phiên không phải người mà phiên nêu tên. Áp cho mọi store dùng chung hàm này (deploy, GitOps, tool secret) | Không, làm luôn | |
| C4 | **Đột biến (a) của S1-T2 sẽ không đỏ** khi đã có S1-T8 | Design §4.5 cho `coreTool` trả `riskPolicy.level = 'dangerous'` khi human-only; `getTool` dùng `coreTool`, `evaluatePolicy` trả `risk: 'dangerous'`, và `isDangerous` (`services/ai-harness.ts:3649`) đọc nó. Hai nguồn che nhau | Đặt toàn bộ phần khám phá vào bước cuối của `listTools`; `coreTool`/`getTool` không đổi. Gate là nơi quyết định duy nhất và đột biến (a) có nghĩa | Không, làm luôn | |
| C5 | Ép `level: 'dangerous'` ở `listTools` không được che `blocked` | Override của site có thể đặt `level: 'blocked'` cho tool core không dangerous (`services/tool-registry-service.ts:232`), và gate từ chối nó | Giữ `blocked`, còn lại ép `dangerous` | Không, làm luôn | |
| C6 | JWT của external issuer trên REST: Glossary và OD-2 cần nói rõ | `middleware/auth.ts:470-509`. Đây cũng có thể là đường SSO của nhân viên thật, và code không phân biệt được phiên tương tác với token máy. Chi tiết gửi bằng tin nhắn | Điều phối chọn: (a) từ chối mọi JWT external issuer, đúng chữ OD-2, site chỉ dùng SSO kiểu này phải đăng nhập LumiBase để duyệt; (b) giữ là người và sửa Glossary. Tôi nghiêng về (a): fail closed, và đăng nhập trực tiếp vẫn còn | Không; chờ quyết định | |
| C7 | Hai skill cùng loại với tập never-autonomous nhưng không nằm trong đó | `createCdcSubscription` (`services/ai-harness.ts:2696`) mở kênh đẩy dữ liệu ra webhook/extension, như `createWebhook`. `createIntent` (`:2007`) đặt được `budget.maxPublishesPerHour`, tức nới ngân sách publish của chính agent (`:3274`) — trái tinh thần D4 | Khai `humanOnly: true` trên hai skill này (không thêm tên vào tập). Là đổi hành vi ngoài D3 nên cần điều phối đồng ý | Không; chưa làm | |
| C8 | S1-T7 (promotion) nằm ở vùng của E03 | `portfolio.md` §3.4; tasks.md đã ghi phải báo trước | Xin phép điều phối: sửa đúng một phép kiểm trong handler `routes/agent.ts:394` | Không; chờ trả lời | |
| C9 | Lỗi tham chiếu | Req 1.7 ghi webhook chat là "P7"; ở design §3.2 nó là P6 | Sửa thành P6 | Không | |
| C10 | **API key hôm nay không quyết định được approval nào, kể cả từ chối**, nên Req 1.9 và K6 mô tả một hành vi không tồn tại | `decided_by` là khoá ngoại tới `users`, còn route truyền `auth.userId ?? auth.externalId ?? 'unknown'` (`routes/agent.ts:1216`, `routes/ai.ts:792`). Chạy trên mã gốc `137eed7a`, cả hai route, approve và reject: 500, `Key (decided_by)=(unknown) is not present in table "lumibase_users"` | Không sửa ở slice 1: sửa là **mở** cho key duyệt approval thường, cần quyết định. Test K6 và đối chứng dùng principal `delegatedBy` (không phải người, có user id). Đề xuất: ghi `null` khi không có user, hoặc trả 403 rõ ràng nếu không muốn key quyết định | Không; chờ quyết định | |
| C11 | Từ chối qua `/ai/approvals/:id/decide` (cả nút Slack và webhook) **để lại dòng `agent_approvals` ở `pending`** | `routes/ai.ts:805` dựng harness không có service nên `agentHarnessEnabled = false`, và `rejectApproval` bỏ qua `agent_approvals`. Action không chạy được nữa vì dòng legacy đã `rejected`, nhưng inbox còn một mục ma | Sửa ở slice 2 (cùng chỗ với expiry): dùng `buildAuthorizedHarness` cho cả nhánh reject | Không | |

### Ghi nhận, không yêu cầu đổi

- Route legacy đổi sang `result.code ?? 'FORBIDDEN'` (design §4.4) làm lộ cả các mã khác
  (`APPROVAL_PROVENANCE_MISSING`, `VALIDATION`…) ở nơi trước đây luôn là `FORBIDDEN`. Status vẫn 403.
  Làm theo spec và ghi vào CHANGELOG.
- `addTeamMember`: đã kiểm, team không cấp role hay policy, nên không thuộc loại tự nới quyền.
- `instantiateBackendTemplate`: cần `schema:create` nên luôn dangerous; chỉ cài schema và seed.

### Slice 1 — kiểm đột biến

Mỗi dòng: bỏ đúng một phép kiểm, chạy các file test liên quan, hoàn nguyên. "Đỏ" là số ca thất bại.

| Phép kiểm bị bỏ | Kết quả |
|---|---|
| `humanOnly` trong `isDangerous` | đỏ 8 |
| trần L2 (`irreversible: humanOnly`) | đỏ 23 |
| nhánh `executeLegacy` | đỏ 1 |
| `!humanOnly &&` ở nhánh L3 | **không đỏ**, đúng như tasks.md: trần L2 đã chặn, giữ làm phòng thủ thừa |
| external: vế trong `autonomous` | đỏ 1 |
| external: điều kiện vào khối (C1) | đỏ 1 |
| external: resolve mức cho `read_only` (C1) | đỏ 1 |
| đóng dấu `human_required` khi park | đỏ 26 |
| `executeApproved`: khai báo hiện tại | đỏ 3 |
| `executeApproved`: policy đã lưu | đỏ 1 |
| `executeApproved`: chỉ từ chối `agent` | đỏ 13 |
| ánh xạ mã ở `/agent/approvals/:id/decide` | đỏ 5 |
| mã riêng ở `/ai/approvals/:id/decide` | đỏ 5 |
| reviewer: nhánh tên / nhánh policy / cả khối | đỏ 1 / 1 / 4 |
| decider: `delegatedBy` | đỏ 5 |
| decider: phiên đóng vai người khác | đỏ 3 |
| danh sách tool: bước `withHumanOnly` | đỏ 2 |

Khác tasks.md: ca g của S1-T5 (đăng ký lại skill không có cờ) chạy ở mức `executeApproved`, không qua
route, vì harness của route luôn dựng registry mới nên skill thử không có ở đó.
