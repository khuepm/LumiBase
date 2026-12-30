---
version: 20
lastUpdated: 2026-12-30T22:18:13.299Z
sourceLang: vi
contentHash: 4d784c9628d336b8
codeVerified: 2026-12-30T22:18:13.299Z
codeVerifiedHash: 4d784c9628d336b8
codeVerifiedClaims: 4
translatedFrom: en
sourceHash: 1dda158264c365b3
mtEngine: manual
syncStatus: human-translated
---

# LumiBase Documentation

Tài liệu kỹ thuật cho LumiBase — **Content Operating System (Content OS)** Edge-native: nơi AI agent *vận hành* nội dung còn con người đặt ý định, định gu và chịu trách nhiệm cuối. **Chạy được trên cả Cloudflare Workers và Docker self-hosted** thông qua một runtime abstraction layer chung.

> Từ **v0.5.0**, LumiBase chuyển từ *hệ quản lý nội dung* (Content Management System) sang *hệ điều hành nội dung* (Content Operating System). Cụ thể:
>
> - **Đơn vị công việc là ý định (intent/SLO):** bạn khai báo trạng thái mong muốn, ví dụ "mọi sản phẩm đã xuất bản phải có ảnh và mô tả".
> - **Hệ thống tự đối chiếu liên tục** nội dung với trạng thái đó (reconcile) và tự sửa khi lệch.
> - **Agent có quyền tự chủ theo cấp (L0–L4)**, được mở rộng dần khi đã đáng tin cậy.
> - **Mọi nội dung đều có lai lịch (provenance):** biết rõ thứ gì đã tạo ra nó và dựa trên nguồn nào.
>
> Xem [ai-native-vision.md](./ai-native-vision.md).

> Mục tiêu: vượt Directus ở các mảng **No-code Collection Builder**, **Permissions theo field/JSON policy**, **Raw editor cho mọi field**, **Extension SDK an toàn (kèm Marketplace ký số)**, **Display Templates**, **Realtime WebSocket** và **AI-First Copilot (HITL)** — đồng thời giữ DNA Edge-native, Multi-tenant của LumiBase nhưng cho phép tự host trên Docker khi cần.

## Bắt đầu nhanh

- [getting-started.md](./getting-started.md) — Khởi tạo dự án LumiBase mới bằng `npm create lumibase@next` (CLI `create-lumibase`): template `nextjs` được chọn sẵn dựng website Next.js kèm CMS + Studio và nội dung mẫu, còn `default`/`cloudflare` dựng starter Hono + Drizzle. Trang này cũng chỉ rõ khi nào bạn **không** cần khung nào cả — chỉ cần `npm install lumibase`.
- [cli/](./cli/) — CLI `lumibase`: `init` (tạo project), `types` (sinh type từ CMS đang chạy), `doctor` (kiểm tra cấu hình và kết nối).

## Tutorials (hướng dẫn thực hành)

- [tutorials/](./tutorials/) — Danh mục các tutorial end-to-end cho người mới.
- [tutorials/nextjs-quickstart.md](./tutorials/nextjs-quickstart.md) — **Hiển thị nội dung LumiBase trên app Next.js**: chạy CMS local, tạo collection `posts`, rồi fetch & render bằng package chính thức `lumibase` (`fetch` thuần được nêu sau như một lựa chọn thay thế). Đây là bản làm bằng tay của thứ mà template `nextjs` dựng sẵn cho bạn.

## Agent Setup (cho AI agent)

- [agent-setup/](./agent-setup/) — Trang tổng hợp thiết lập AI agent cho LumiBase.
- [agent-setup/prompt.md](./agent-setup/prompt.md) — Hướng dẫn máy đọc được (machine-readable), agent fetch và execute trực tiếp.
- [agent-setup/claude-code.md](./agent-setup/claude-code.md) · [cursor.md](./agent-setup/cursor.md) · [github-copilot.md](./agent-setup/github-copilot.md) · [codex.md](./agent-setup/codex.md) · [windsurf.md](./agent-setup/windsurf.md) — Hướng dẫn từng agent.
- [llms.txt](https://docs.lumibase.dev/llms.txt) — Index toàn bộ docs cho LLM. [en/llms.txt](https://docs.lumibase.dev/en/llms.txt) — Index English docs.

## Cấu trúc tài liệu

- **Vision & Định vị**
  - [vision-and-positioning.md](./vision-and-positioning.md) — So sánh Directus, định vị USP của LumiBase.
  - [ai-native-vision.md](./ai-native-vision.md) — Tầm nhìn Content OS: tái định nghĩa CMS cho kỷ nguyên AI (intent-driven, reconciliation, trust gradient, multi-agent, mission control).
- **Kiến trúc**
  - [architecture/overview.md](./architecture/overview.md) — Tổng thể tech stack, các lớp, module, runtime abstraction.
  - [architecture/page-hydration.md](./architecture/page-hydration.md) — Hợp đồng API hydrate trang.
  - [architecture/decisions/](./architecture/decisions/) — Architecture Decision Records (ADR-001 đến ADR-008).
- **Mô hình dữ liệu**
  - [data-model.md](./data-model.md) — Schema lõi (sites, collections, fields, relations, permissions, presets, translations, files, revisions, activity, webhooks, extensions, **flows, ai_approvals, materialized_collections, translation_memory, glossary**).
- **Tính năng cốt lõi** (`features/`)
  - [collections-builder.md](./features/collections-builder.md) — No-code Collection Builder.
  - [field-types-and-config.md](./features/field-types-and-config.md) — Hệ thống field types & interface/display config.
  - [dynamic-zones.md](./features/dynamic-zones.md) — Dynamic zones: field `blocks` (danh sách block có kiểu, có thứ tự, schema theo từng block).
  - [permissions-rbac.md](./features/permissions-rbac.md) — Roles, Policies, Permissions tới field (JSON rule engine).
  - [access-manifest-v1.md](./features/access-manifest-v1.md) — JSON schema contract `lumibase.access@v1` cho access import/export.
  - [system-collections-access.md](./features/system-collections-access.md) — Gom nhóm system/sensitive collection cho seed và Permission Builder.
  - [raw-data-editing.md](./features/raw-data-editing.md) — Raw editor cho mọi field.
  - [user-management.md](./features/user-management.md) — Quản lý user, invitation, đăng nhập có sẵn, SSO.
  - [extensions-system.md](./features/extensions-system.md) — SDK extension + phân quyền sandbox.
  - [system-config.md](./features/system-config.md) — Hệ thống config (settings, env, theming, modules).
  - [bookmarks-presets.md](./features/bookmarks-presets.md) — Bookmark/Preset cho list view.
  - [translations-i18n.md](./features/translations-i18n.md) — Đa ngôn ngữ field/UI/content.
  - [display-templates.md](./features/display-templates.md) — Template hiển thị (listing + detail).
  - [websockets-realtime.md](./features/websockets-realtime.md) — Realtime subscribe/publish + presence + collaborative cursors.
  - [typegen.md](./features/typegen.md) — Sinh `lumibase-types.ts` (schema → TypeScript) như Directus.
  - [cloudflare-auth.md](./features/cloudflare-auth.md) — Cloudflare Access cho Studio, đăng nhập JWT có sẵn cho frontend.
- **Content OS (v0.5 — AI-native)** (`ai-native-vision.md` + `.kiro/specs/content-os/`)
  - [ai-native-vision.md](./ai-native-vision.md) — Tầm nhìn & 7 nguyên lý: intent-driven, reconciliation loop, trust gradient (L0–L4), tenant constitution, provenance-first, multi-agent newsroom, Studio as Mission Control.
  - [.kiro/specs/content-os/requirements.md](https://github.com/khuepm/lumibase/blob/main/.kiro/specs/content-os/requirements.md) — 17 EARS requirements (provenance, real skills, queued runs, MCP server, content intents/SLO, trust ledger, veto window, kill switch, constitution, agent org).
  - [.kiro/specs/content-os/design.md](https://github.com/khuepm/lumibase/blob/main/.kiro/specs/content-os/design.md) — Kiến trúc, bảng/cột mới (migrations `0019`–`0027`), control loop, evaluator pinning.
  - [.kiro/specs/content-os/tasks.md](https://github.com/khuepm/lumibase/blob/main/.kiro/specs/content-os/tasks.md) — 20 nhóm task theo module A–E.
- **Tính năng nâng cao (POST-GA / Dual-runtime)** (`features/`)
  - [ai-copilot.md](./features/ai-copilot.md) — AI Chat + Human-in-the-Loop approvals (Studio Copilot).
  - [agent-harness-layer.md](./features/agent-harness-layer.md) — Agent goals, runs, tools, memory, approvals, artifacts, evaluations, và quản trị sinh ứng dụng.
  - [site-skills.md](./features/site-skills.md) — Site Skills: playbook có phiên bản được chèn vào agent run, CLI skills-as-code, MCP prompts.
  - [agent-run-contract.md](./features/agent-run-contract.md) — Hợp đồng agent run: gửi goal không trùng lặp, poll run, đọc kết quả có phiên bản, và API key theo agent cho orchestrator bên ngoài.
  - [agent-receipts.md](./features/agent-receipts.md) — Agent receipts: run, approval, lần bác bỏ, chi phí, drift và autonomy trong một cửa sổ; ngưỡng cảnh báo và xuất CSV.
  - [chat-agent.md](./features/chat-agent.md) — Chat agent: Content Agent từ Slack (mention, slash command, nút Approve / Reject) hoặc một webhook chung có chữ ký, chạy với tư cách user LumiBase đã liên kết.
  - [backend-templates.md](./features/backend-templates.md) — Backend templates: định dạng JSON `lumibase.template@v1` cho một content model hoàn chỉnh kèm seed pack tuỳ chọn; validation, giới hạn và digest canonical.
  - [locale-generator.md](./features/locale-generator.md) — Locale generator: thêm locale trong một bước; bản dịch máy chờ trong hàng đợi review.
  - [memberships.md](./features/memberships.md) — Memberships & newsletters: member theo tier, Portal magic link, segment tự cập nhật, newsletter, email sequence, sending domain có DKIM.
  - [forms.md](./features/forms.md) — Biểu mẫu: trình dựng, endpoint công khai, chống spam, câu trả lời mã hoá, hộp thư, thành phần cho website.
  - [external-action-tools.md](./features/external-action-tools.md) — Tool của agent có tác động ngoài CMS, được quản trị: rủi ro khai báo, approval chỉ dành cho người, bí mật theo site.
  - [runtime-abstraction.md](./features/runtime-abstraction.md) — Lớp `@lumibase/runtime` cho phép chạy trên Cloudflare và Docker.
  - [flows-automation.md](./features/flows-automation.md) — Flows / Operations engine (workflow automation).
  - [marketplace.md](./features/marketplace.md) — Marketplace extensions có ký số (signed bundles).
  - [scim-provisioning.md](./features/scim-provisioning.md) — SCIM 2.0 user/group provisioning.
  - [search.md](./features/search.md) — Full-text search (MeiliSearch self-host hoặc CF managed).
  - [translation-memory.md](./features/translation-memory.md) — Translation Memory + glossary + MT providers.
  - [materialized-collections.md](./features/materialized-collections.md) — Materialized read tables cho hot path.
  - [firebase-sync.md](./features/firebase-sync.md) — Sync content (`items`) sang Firebase Firestore/RTDB theo thời gian thực.
  - [deployment-integrations.md](./features/deployment-integrations.md) — Kích hoạt, giám sát và debug các bản triển khai Vercel/Netlify/HTTP từ Studio.
  - [observability.md](./features/observability.md) — Metrics, logs, dashboards (Prometheus/Grafana/Loki).
  - [ai-first-specification.md](./features/ai-first-specification.md) — Đặc tả gốc cho AI agent triển khai (lịch sử).
- **ClickHouse CDC** (`cdc/`)
  - [cdc/README.md](./cdc/README.md) — Tổng quan CDC + bảng tiêu chí chọn approach (Debezium+Kafka / Materialized Engine / Airbyte).
  - [cdc/architecture.md](./cdc/architecture.md) — Kiến trúc, sơ đồ hệ thống, deployment topology.
  - [cdc/environment-variables.md](./cdc/environment-variables.md) — Tham chiếu biến môi trường theo từng approach.
  - [cdc/troubleshooting.md](./cdc/troubleshooting.md) — Xử lý lỗi replication slot, kết nối, sync, schema drift.
  - Setup: [Debezium+Kafka](./cdc/setup-debezium-kafka.md) · [Materialized Engine](./cdc/setup-materialized-engine.md) · [Airbyte](./cdc/setup-airbyte.md).
  - Deployment: [Docker Compose / managed services](./cdc/deployment-docker-compose.md) · [Cloudflare Workers (edge only)](./cdc/deployment-cloudflare-workers.md).
- **SDK** (`sdk/`)
  - [sdk/](./sdk/) — SDK overview.
  - [sdk/javascript.md](./sdk/javascript.md) — JS/TS SDK đầy đủ (auth, items, files, realtime, AI Copilot, Flows).
  - [sdk/typegen.md](./sdk/typegen.md) — Sinh TypeScript types từ schema live.
- **API**
  - [api/hono-api-spec.md](./api/hono-api-spec.md) — REST/WS endpoints chuẩn hoá với đầy đủ request/response examples.
- **UI Studio**
  - [ui/README.md](https://github.com/khuepm/lumibase/blob/main/docs/ui/README.md) — Spec cho LumiBase Studio tái thiết kế và đặc tả màn hình chi tiết.
  - [en/ui/studio-ui-spec.md](./ui/studio-ui-spec.md) — Cấu trúc trang ban đầu, module, layout, component và state.
- **Triển khai** (`deployment/`)
  - [deployment/overview.md](./deployment/overview.md) — Tổng quan các target Cloudflare Workers, Cloudflare Pages và Docker.
  - [deployment/cloudflare.md](./deployment/cloudflare.md) — Lệnh build/deploy CMS Worker và docs Pages.
  - [deployment/docker.md](./deployment/docker.md) — Chạy CMS API ở Docker/self-hosted mode.
  - [deployment/google-cloud-vm.md](./deployment/google-cloud-vm.md) — Một VM Compute Engine chạy toàn bộ stack Docker với Gemini làm LLM provider.
  - [deployment/private-admin-path.md](./deployment/private-admin-path.md) — Quy tắc bảo mật cho private admin path và production no-redirect.
  - [deployment/environment-variables.md](./deployment/environment-variables.md) — Biến môi trường và bindings.
  - [deployment/local-development.md](./deployment/local-development.md) — Quy trình local dev và kiểm tra trước deploy.
- **Operations** (`operations/`)
  - [operations/upgrades.md](./operations/upgrades.md) — Chính sách nâng cấp phiên bản cố định, Cloudflare/Docker flow, backup, migration và giới hạn rollback.
  - [operations/encryption-keys.md](./operations/encryption-keys.md) — `ENCRYPTION_KEY` bảo vệ những gì, rotate re-wrap được gì và không được gì, xử lý khi mất hoặc lộ khoá.
  - [operations/token-signing-keys.md](./operations/token-signing-keys.md) — Ký token phiên bằng cặp khoá, công bố khoá công khai, xoay khoá, và kiểm phiên từ dịch vụ khác.
- **Security** (`security/`)
  - [security/anti-abuse.md](./security/anti-abuse.md) — Cơ chế chống lạm dụng & thực hành tốt nhất: danh mục phòng thủ nhiều lớp + các khoảng trống đã biết.
  - [security/secure-defaults.md](./security/secure-defaults.md) — Template `create-lumibase` an toàn mặc định (secret được sinh tự động, không có admin mặc định) và danh sách quy tắc của `lumibase doctor --security`.
  - [security/route-guards.md](./security/route-guards.md) — Danh mục guard cho route / control-plane.
  - [security/runtime-security-guards-plan.md](./security/runtime-security-guards-plan.md) — Nền tảng bảo mật runtime: trách nhiệm guard và điểm gắn pipeline.
  - [security/cwe-top-100-audit.md](./security/cwe-top-100-audit.md) — Audit bảo mật theo ánh xạ CWE.
  - [security/idor-testing.md](./security/idor-testing.md) — Hướng dẫn kiểm thử xuyên tenant (IDOR).
  - [security/external-jwt-auth.md](./security/external-jwt-auth.md) — Xác thực nhà phát hành JWT bên ngoài.
  - [security/social-login.md](./security/social-login.md) — Đăng nhập mạng xã hội cho thành viên (Google, Apple, GitHub) và liên kết tài khoản.
  - [security/captcha.md](./security/captcha.md) — Chống bot (captcha Cloudflare Turnstile) cho đăng ký, đăng nhập, quên mật khẩu và đăng nhập không mật khẩu của người dùng cuối.
  - [security/user-management.md](./security/user-management.md) — Quản lý người dùng & auth realms (ADR-010).
  - [security/passkeys.md](./security/passkeys.md) — Passkey (WebAuthn): đăng nhập staff không mật khẩu và yếu tố thứ hai, cấu hình RP ID / origin.
  - [security/dependency-overrides.md](./security/dependency-overrides.md) — Thắt chặt chuỗi cung ứng / ghi đè dependency.
  - [security/vulnerability-disclosure.md](./security/vulnerability-disclosure.md) — Chính sách công bố lỗ hổng: cách báo cáo, phiên bản được hỗ trợ, SLA theo mức CVSS, GHSA/CVE, embargo, safe harbour, chính sách triage báo cáo do AI tạo.
  - [security/advisories.md](./security/advisories.md) — Security advisory: nơi công bố, cách theo dõi, feed API máy đọc được, bảng chỉ mục.
  - [security/advisory-template.md](./security/advisory-template.md) — Mẫu bài advisory/CVE, dòng CHANGELOG và tin trả lời người báo cáo.
  - [security/advisory-runbook.md](./security/advisory-runbook.md) — Runbook cho maintainer từ báo cáo tới advisory đã công bố, kèm buổi chạy thử advisory đầu tiên.
- **Compliance & Quyền của người dùng** (`compliance/`)
  - [compliance/README.md](./compliance/README.md) — Tổng quan + ma trận quyền × thị trường (EU/US/VN, Google/Apple) ánh xạ vào LumiBase. **Không phải tư vấn pháp lý.**
  - [compliance/user-rights-catalog.md](./compliance/user-rights-catalog.md) — Danh mục dễ hiểu của từng quyền (quyền được lãng quên, truy cập, di chuyển, đồng ý, huỷ đăng ký, xoá tài khoản…).
  - Theo thị trường: [EU GDPR/ePrivacy](./compliance/market-eu-gdpr.md) · [US CCPA/CPRA & CAN-SPAM](./compliance/market-us.md) · [Việt Nam PDPD & giấy phép nội dung](./compliance/market-vietnam.md) · [Chính sách store Google & Apple](./compliance/provider-google-apple.md).
  - [compliance/gap-analysis.md](./compliance/gap-analysis.md) — Ánh xạ Quyền ↔ tính năng LumiBase (✅/⚠️/❌) + [implementation-checklist.md](./compliance/implementation-checklist.md).
- **Đóng góp** (`contributing/`)
  - [contributing/](./contributing/) — Setup, branching, commit conventions, PR checklist.
  - [contributing/code-style.md](./contributing/code-style.md) — TypeScript, naming, service patterns.
  - [contributing/testing.md](./contributing/testing.md) — Vitest unit, property-based, integration tests.
  - [contributing/extension-dev.md](./contributing/extension-dev.md) — Build custom extensions (interface, display, operation, hook, endpoint).
- **Lộ trình**
  - [roadmap/tasks.md](./roadmap/tasks.md) — Task list chi tiết theo phase (Phase 0 → POST-GA + Dual-deployment + AI Copilot).
  - [roadmap/consumer-sdk.md](./roadmap/consumer-sdk.md), [roadmap/phase-d1-users.md](./roadmap/phase-d1-users.md), [roadmap/studio-content-slices.md](./roadmap/studio-content-slices.md).

## Apps & packages của monorepo

- **`apps/cms`** — Hono API, build cho cả Cloudflare Workers (Wrangler) và Node.js (Docker container).
- **`apps/studio`** — Admin SPA (React + Vite + TanStack Router). AI Copilot panel + module Access Control + Content + Files + Settings + Translations + Users.
- **`apps/docs`** — Vite docs viewer phục vụ `docs/` này lên web (port 5174 dev).
- **`apps/landing`** — Next.js landing page (`lumibase.dev`).
- **`apps/consumer`** — Next.js demo consumer (delivery API + SDK usage example), thay thế cho `apps/web` cũ.
- **`packages/database`** — Drizzle ORM schema + migrations (Postgres).
- **`packages/runtime`** — Abstraction layer (CacheProvider, StorageProvider, DatabaseProvider, SearchProvider, QueueProvider, MediaProcessor) với hai bộ adapter (Cloudflare và Docker).
- **`packages/ai-skills`** — Registry skill cho AI Copilot (CORE_SKILLS) + tool definitions OpenAI-compatible.
- **`packages/contracts`** — Types, zod schemas, policy DSL, field DSL.
- **`packages/sdk`** — JS SDK (REST + WS + typegen).
- **`packages/ui`** — shadcn components + CVA tokens.
- **`packages/extension-sdk`** — Types và helpers cho dev viết extension.
- **`packages/create-lumibase`** — CLI bootstrap (`npm create lumibase@next`) sinh dự án LumiBase mới từ một trong ba template: `nextjs` (website Next.js + CMS và Studio chạy trong Docker, chọn sẵn), `default` (Docker) hoặc `cloudflare` (Workers). Xem [getting-started.md](./getting-started.md).
- **`packages/mcp-server`** — MCP stdio server (`@lumibase/mcp-server`) expose tool cho AI assistant tạo/quản lý collections, fields, items.

## Nguyên tắc khi đọc tài liệu

1. **Config-as-Code first**: tất cả collection/field/permission đều export/import được dưới dạng JSON/YAML (xem `apps/cms/scripts/config-cli.ts`).
2. **Multi-tenant**: mọi entity domain đều có `site_id`, mọi query/cache key bao gồm `site_id`.
3. **Edge-friendly nhưng không khoá Cloudflare**: code business logic không phụ thuộc trực tiếp KV/R2/Hyperdrive — đi qua `@lumibase/runtime` nên chạy được cả Docker.
4. **1-roundtrip**: Studio và Delivery API ưu tiên trả payload aggregated.
5. **Backward-compat**: Mọi thay đổi schema phải đi qua revision/migration system.
6. **HITL cho AI**: hành động AI nguy hiểm (`schema:write`, `delete*`) luôn phải qua approval workflow trong bảng `ai_approvals`.
