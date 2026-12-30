## UX Psychology

- [UX Psychology Principles for LumiBase](./UX%20Psychology%20Principles%20for%20LumiBase.pdf)
Cuốn sách này là cẩm nang toàn diện tổng hợp các nguyên lý tâm lý học hành vi cốt lõi và cách ứng dụng trực tiếp chúng vào việc tối ưu hóa giao diện trong hệ sinh thái LumiBase. Tài liệu giúp làm rõ cách người dùng tư duy, tiếp nhận thông tin và đưa ra quyết định, từ đó xây dựng các trải nghiệm mượt mà, tự nhiên và hiệu quả nhất.

> 📌 **Lưu ý:** Để đảm bảo tính thời sự và chiều sâu kiến thức, tài liệu này sẽ **được mình liên tục cập nhật, bổ sung và hoàn thiện một cách đầy đủ nhất** dựa trên các nghiên cứu thực tế và sự phát triển của hệ thống.

<img width="1130" height="620" alt="image" src="https://github.com/user-attachments/assets/dcbf048c-4107-48db-9223-7a4574fd0f42" />


# LumiBase Documentation Index

LumiBase is an Edge-native Headless CMS built on Hono.js + PostgreSQL + Cloudflare Workers / Docker.

> **For AI agents:** Fetch `docs/en/agent-setup/prompt.md` for machine-readable setup instructions.
> Quick context load: `Read docs/en/README.md and docs/en/data-model.md`

---

## Agent Setup (Start Here for AI Agents)
- [Agent Setup Overview](./en/agent-setup/index.md) — quick setup, agent picker, agent-friendly docs
- [Agent Setup Prompt](./en/agent-setup/prompt.md) — **machine-readable instructions (fetch & execute)**
- [Claude Code](./en/agent-setup/claude-code.md) — CLAUDE.md, MCP config, example prompts
- [Cursor](./en/agent-setup/cursor.md) — .cursorrules, Composer usage, MCP config
- [GitHub Copilot](./en/agent-setup/github-copilot.md) — copilot-instructions.md, agent mode
- [Codex](./en/agent-setup/codex.md) — AGENTS.md, MCP setup, example sessions
- [Windsurf](./en/agent-setup/windsurf.md) — MCP config, Cascade Flows examples
- [Agent Setup llms.txt](./en/agent-setup/llms.txt) — agent-setup page index for LLMs

## Getting Started
- [Documentation Overview](./en/README.md) — full docs map and monorepo structure
- [Vision & Positioning](./en/vision-and-positioning.md)

## Data Model
- [Data Model](./en/data-model.md) — complete DB schema reference

## API
- [REST / WebSocket API Spec](./en/api/hono-api-spec.md) — full endpoint reference with examples

## SDK
- [SDK Overview](./en/sdk/index.md)
- [JavaScript SDK](./en/sdk/javascript.md) — items, auth, files, realtime, AI, flows
- [TypeGen](./en/sdk/typegen.md) — TypeScript type generation from live schema

## Architecture
- [Architecture Overview](./en/architecture/overview.md) — tech stack, layers, runtime abstraction
- [Architecture Decision Records](./en/architecture/decisions/index.md)
  - [ADR-001: NanoID over auto-increment](./en/architecture/decisions/adr-001-nanoid-over-uuid.md)
  - [ADR-002: Runtime Abstraction Layer](./en/architecture/decisions/adr-002-runtime-abstraction.md)
  - [ADR-003: HITL for dangerous AI skills](./en/architecture/decisions/adr-003-hitl-for-dangerous-ai-skills.md)
  - [ADR-004: Tag-based cache invalidation](./en/architecture/decisions/adr-004-tag-based-cache-invalidation.md)
  - [ADR-005: Hono.js over Express](./en/architecture/decisions/adr-005-hono-over-express.md)
  - [ADR-006: Drizzle ORM over Prisma](./en/architecture/decisions/adr-006-drizzle-over-prisma.md)
  - [ADR-007: Logto for authentication (superseded)](./en/architecture/decisions/adr-007-logto-for-auth.md)
  - [ADR-008: JSON Policy DSL](./en/architecture/decisions/adr-008-policy-dsl-json.md)

## Core Features
- [Collections Builder](./en/features/collections-builder.md)
- [Field Types & Config](./en/features/field-types-and-config.md)
- [Permissions / RBAC](./en/features/permissions-rbac.md)
- [User Management](./en/features/user-management.md)
- [Raw Data Editing](./en/features/raw-data-editing.md)
- [Extensions System](./en/features/extensions-system.md)
- [System Config](./en/features/system-config.md)
- [Display Templates](./en/features/display-templates.md)
- [Bookmarks & Presets](./en/features/bookmarks-presets.md)
- [Translations / i18n](./en/features/translations-i18n.md)
- [TypeGen](./en/features/typegen.md)
- [WebSockets / Realtime](./en/features/websockets-realtime.md)
- [Cloudflare Auth](./en/features/cloudflare-auth.md)

## Advanced Features
- [AI Copilot (HITL)](./en/features/ai-copilot.md)
- [AI Skills](./en/ai-skills.md)
- [Runtime Abstraction](./en/features/runtime-abstraction.md)
- [Flows / Automation](./en/features/flows-automation.md)
- [Marketplace](./en/features/marketplace.md)
- [SCIM Provisioning](./en/features/scim-provisioning.md)
- [Search](./en/features/search.md)
- [Translation Memory](./en/features/translation-memory.md)
- [Materialized Collections](./en/features/materialized-collections.md)
- [Observability](./en/features/observability.md)

## Deployment
- [Deployment Overview](./en/deployment/overview.md)
- [Environment Variables](./en/deployment/environment-variables.md) — all vars + CF bindings
- [Local Development](./en/deployment/local-development.md) — quick start + troubleshooting
- [Cloudflare Workers](./en/deployment/cloudflare.md)
- [Docker / Self-hosted](./en/deployment/docker.md)

## Operations
- [Upgrade Operations](./en/operations/upgrades.md) — fixed-version policy, release channels, Cloudflare/Docker upgrade flows, backup, migrations, rollback limits

## Contributing
- [Contributing Guide](./en/contributing/index.md) — setup, branch conventions, PR checklist
- [Code Style](./en/contributing/code-style.md) — TypeScript, naming, patterns
- [Testing Guide](./en/contributing/testing.md) — Vitest, property tests, coverage
- [Extension Development](./en/contributing/extension-dev.md) — build custom extensions

## ClickHouse CDC
- [CDC Overview](./en/cdc/README.md)

## Roadmap
- [Task List](./en/roadmap/tasks.md)
