# Review verdict — `agent-run-contract` (v2.7.0 · E03)

Reviewer: phiên research của E03. Diff đã đọc: `claude/v270-agent-run-contract` tại `7aa41dce` (S1–S9), đối chiếu
với spec tại `692c86e2`. `file:line` tính từ `apps/cms/src/` ở commit đó.

## Verdict vòng 1: `changes required` (đã thay bằng verdict cuối `accepted` ở cuối file)

Phần code và test của S1–S9 đạt: tôi không phá được một bất biến bảo mật nào. Verdict không phải `accepted` vì ba việc
dưới đây, không việc nào đòi đổi thiết kế. Sau khi R1–R3 xong tôi chỉ cần đọc lại phần thêm.

### Bắt buộc

| # | Việc | Bằng chứng | Cần làm |
|---|---|---|---|
| R1 | **Thiếu toàn bộ docs và sổ sách của S9 (task 9.5–9.10).** | Diff `21177e9c..7aa41dce` không có `docs/{en,vi}/features/agent-run-contract.md`, không có mục E03 trong `hono-api-spec.md`, `data-model.md`, `security/route-guards.md`, `apps/cms/openapi.yaml`, `CHANGELOG.md`, Setup Impact, backlog B320+. Thay đổi docs trong diff là của slice 1 E02 | Làm đủ task 9.5–9.10. "Agent runbook" bảy dòng là điều kiện xong của hợp đồng operability §1 và nằm trong danh sách "không bao giờ cắt" của `tasks.md` |
| R2 | **Đường skill không ghi audit cấp key có scope.** Req 6.7 | Đã chạy: `createApiKey { agentScope }` được người duyệt ⇒ `audit_log` chỉ có `admin_change` với `changedFields: ["name","agentScope"]` (tên field, không có giá trị, không có id key). Đường REST ghi `api_key_created` kèm `agentScope` (`routes/api-keys.ts:406`); `AccessService.createApiKey` (`services/access-service.ts:142-168`) không ghi gì | Ghi `api_key_created` trên đường skill với `apiKeyId`, `prefix`, `agentScope`, `via: 'agent'`, và test 🔒. Người điều tra phải trả lời được "scope nào được cấp, cho key nào, ai duyệt" mà không cần join tay |
| R3 | **Runbook phải nói thật về token trên đường skill.** | Đã chạy: sau khi duyệt, `POST /approvals/:id/decide` trả `meta.execution` không có dữ liệu skill, output tool call lưu `"token":"[masked]"`. Token không nằm ở đâu cả ⇒ key tồn tại nhưng không ai dùng được. Hành vi có sẵn của `createApiKey`, không phải của E03, và về bảo mật là đúng hướng | Docs và dòng "Modify" của runbook: agent **đề xuất** key qua skill; người lấy token bằng `POST /api-keys/:id/rotate` (rotate giữ scope, đã có test) hoặc tạo thẳng qua REST. Không viết rằng skill trả token |

### Không chặn (ghi vào log hoặc backlog)

- **N1.** `tools/list` và schema của `createApiKey` nêu `agentScope` cả khi Flag tắt (`packages/contracts/src/agent-tools/schemas.ts:396`), tức một tính năng `dark` tự lộ tên field. Giá trị vẫn bị từ chối khi gọi. Chấp nhận; ghi backlog.
- **N2.** Key tổ chức (`lbo_`) tạo được scoped key qua REST không cần người duyệt (`requireUserPrincipal`, `routes/api-keys.ts:200`). Không phải leo quyền: key đó vốn là admin của site và tạo được key thường. Nhưng câu "không agent nào tự cấp key" chỉ đúng với scoped key và với principal không phải admin. Ghi trong docs; điều phối cân nhắc ở E02.
- **N3.** Hai key cùng scope chia nhau lịch sử (theo thiết kế, design §11.1). Docs phải nói rõ: cấp key với scope đã có là trao lịch sử run của scope đó.
- **N4.** `dispatchFingerprint` đã được gỡ ở các route của E03; các bề mặt admin khác trả dòng goal thô (planner `decompose`/`settle`) chưa được kiểm. Admin-only. Nêu trong log là còn hay đã gỡ.
- **N5.** Run bị từ chối vì thiếu capability trả `stopReason: null` trong summary ở một số đường. Có sẵn; một dòng docs.

## Đã kiểm gì và bằng cách nào

Chạy trên PostgreSQL 16 mới dựng, tại `7aa41dce`:

| Việc | Kết quả |
|---|---|
| `pnpm db:migrate` hai lần liên tiếp | sạch cả hai |
| 12 file test của E03 + toàn bộ `src/routes`, `src/middleware` | 195 file, 2206 test qua, 1 skip |
| Hồi quy rộng tại `87ab56aa` (`routes`, `middleware`, `services/__tests__`, `release-flags`) | 5542 qua, 2 đỏ: cả hai là `organization-defaults` ghim danh sách flag; điều phối sửa lúc tích hợp |
| `tsc --noEmit` cho CMS | sạch |

Test tấn công của riêng tôi (không commit), tất cả đều giữ:

- **Chéo agent / chéo tenant.** Key `a1` đọc, lấy result, huỷ, dùng làm cursor, lọc `goalId` trên run của `a2`, của admin và của cùng scope ở site B: không phân biệt được với id không tồn tại; run bị nhắm tới không đổi. Token site A kèm header site B: `401`.
- **Leo quyền.** Mọi route `agentRouter` ngoài allow-list: `403`. `/api-keys` (tạo, liệt kê, rotate, gắn role), `/release-flags/site`: `403`. `/` cuối, `//`, `%2F`, `..`, chữ hoa, `PUT`/`DELETE`, header override method: đều bị từ chối. `createApiKey` làm task của scoped key: `denied`, không approval, không key. Field `assigneeAgent`, `source`, `ownerAgent`, `agentRole`, `origin` do client gửi: bị bỏ qua. `budget` có `__proto__`, khoá ngoài danh sách, khoá viết hoa khác: không tới được job.
- **Policy bị sửa thành admin sau khi gắn.** Mọi route của key: `403`; run đang xếp hàng: `failed`, `AGENT_SCOPE_ADMIN_FORBIDDEN`, không tool call.
- **Flag tắt.** Phản hồi của scoped key bằng từng byte với một API key site thường trên năm route; admin vẫn đọc; bật lại đọc lại được.
- **Key thu hồi.** `401`; run đang xếp hàng `failed` / `API_KEY_REVOKED`, không tool call. Key hết hạn mặc định 90 ngày được áp trên cả đường skill.
- **Token.** Sau khi cấp qua skill: không có trong response duyệt, `agent_tool_calls`, `ai_approvals`, `agent_runs`, `activity`, `audit_log`, `api_keys.metadata`, hay result payload.
- **Cùng một dispatch key dưới bốn owner** (hai scope, cùng scope ở site khác, admin): bốn goal riêng.

Chưa kiểm: hành vi trên Cloudflare Workers (chỉ chạy Node); tải lớn của index `agent_runs_site_created_idx`; suite đầy đủ `pnpm -F @lumibase/cms test` (điều phối chạy khi tích hợp); S10–S13 chưa xây (dưới vạch cắt).

---

## Vòng 2 — verdict cuối: `accepted`

Diff đã đọc: `7aa41dce..f8300b3c` trên `claude/v270-agent-run-contract` (chỉ phần của E03: `2697ca78`, `96558bb3`,
`7eaf3164`, `77e89ad6`, `f8300b3c`; các merge của nhánh tích hợp, E01 và E02 chỉ đọc ở chỗ chạm E03).

| # | Trạng thái | Bằng chứng |
|---|---|---|
| R1 | đóng | `2697ca78`: `docs/{en,vi}/features/agent-run-contract.md` (cặp đã stamp `codeVerified`, cùng số heading), runbook đủ bảy dòng, mục Multi-tenancy và Upgrade; `hono-api-spec`, `data-model`, `route-guards` hai ngôn ngữ; `openapi.yaml`; CHANGELOG; Setup Impact dòng 580; backlog B320–B328 |
| R2 | đóng | `services/api-key-audit.ts`: một hàm ghi cho REST và cho ba skill `createApiKey` / `rotateApiKey` / `revokeApiKey`; metadata có `apiKeyId`, `prefix`, `agentScope`, `via`; không có token hay hash. `AccessService` tự ghi nên thiếu ngữ cảnh request không làm mất dòng. Test "writes the same audit row as REST…" xanh |
| R3 | đóng | Runbook dòng Modify: "The skill never hands over the token", lấy token bằng `POST /api-keys/:id/rotate` hoặc tạo qua REST |
| N1–N5 | ghi nhận | B328; câu trong docs cho key tổ chức, lịch sử theo scope, `stopReason` null; N4 đã kiểm, không có gì để gỡ |

Phần mới ngoài R1–R3:

- **S10 (`7eaf3164`)**: `getAgentRun`, `listAgentRuns` gọi đúng `AgentRunReadService` của REST với `runAccessForTransport`; vắng ngữ cảnh ⇒ `NOT_CONFIGURED`; `tools/list` ẩn hai tool với người gọi không được xem run. Chạm `ai-harness.ts` đúng một field và một dòng `Object.assign`.
- **`96558bb3`**: descriptor `agent-runs` cho catalog của E01; flag `agent-runs.scoped-credentials` có `humanOnly: true` (D4, threat T16); assertion đã tạm gỡ ở test approved-`updateItem` được khôi phục.
- **`af010d40`**: skill `rotateApiKey` giữ loại của key; không đổi `agent_scope` (test "is never part of an UPDATE" vẫn xanh).

Đã chạy tại `f8300b3c`, PostgreSQL 16, database mới:

| Việc | Kết quả |
|---|---|
| `pnpm db:migrate` hai lần | sạch cả hai (95 migration) |
| 14 file test của E03 + `src/modules/agent-runs` + toàn bộ `src/routes`, `src/middleware` | 198 file: 197 qua; 2220 test qua, 1 đỏ, 1 skip |
| Test đỏ | `routes/__tests__/imports.db.integration.test.ts` "concurrent creates and starts…". E03 không chạm code hay test import. Chạy riêng ca đó hai lần: qua cả hai; chạy cả file: đỏ. Tôi xếp nó là phụ thuộc tải/thứ tự trên máy của tôi, **chưa đối chiếu với base** |
| `tsc --noEmit` cho CMS | sạch |

Không tự chạy lại: suite CMS đầy đủ (implementer báo 12190 qua, 43 đỏ, trong đó 42 đỏ sẵn ở base và 1 là danh sách ghim
`human-only.test.ts` chờ điều phối); `migration-journal.test.ts` đỏ có chủ ý tới khi dồn số (C13). Hai danh sách ghim
(`organization-defaults`, `human-only`) do điều phối sửa lúc tích hợp.

Còn lại cho điều phối, không thuộc verdict: S11–S13 không xây (quyết định của điều phối; B82 phần settle và Studio còn mở);
key tổ chức tạo được scoped key qua REST không cần duyệt (N2); runtime Cloudflare Workers chưa được kiểm.
