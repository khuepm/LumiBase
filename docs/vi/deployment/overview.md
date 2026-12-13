---
version: 6
lastUpdated: 2026-12-12T11:11:27.271Z
sourceLang: en
translatedFrom: en
sourceHash: 03a35e280fb220f1
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-12T11:11:27.271Z
codeVerifiedHash: 03a35e280fb220f1
codeVerifiedClaims: 10
---

# Deployment Overview

LumiBase hỗ trợ hai chế độ triển khai từ cùng một codebase CMS:

- **Cloudflare Workers** cho runtime API tại edge.
- **Docker tự vận hành (self-hosting)** cho các nhóm muốn vận hành toàn bộ stack trong các container.

Để tự vận hành trên cloud quản lý, xem [Google Cloud (single VM)](./google-cloud-vm.md) — cách rẻ nhất để chạy toàn bộ stack Docker trên Google Cloud với Gemini làm nhà cung cấp LLM, trong khi vẫn giữ cho các background job dài hạn của CMS hoạt động.

Để có CMS và Studio chạy trên Render, Railway hoặc Fly.io cùng PostgreSQL, Redis
và secret được sinh sẵn, xem [Deploy một cú nhấp](./one-click.md); trang đó cũng
giải thích vì sao Cloudflare chưa có nút deploy.

Để chạy cùng image đó trên Kubernetes, xem [Kubernetes (Helm chart)](./kubernetes-helm.md):
chart chính thức với PostgreSQL và Redis kèm sẵn hoặc bên ngoài, Meilisearch tuỳ
chọn, ingress, autoscaling và secret sinh sẵn được giữ nguyên qua các lần upgrade.

Trang web tài liệu công khai là một ứng dụng Vite tĩnh được triển khai riêng biệt trên **Cloudflare Pages**.
Trang web Marketplace công khai cũng được triển khai trên **Cloudflare Pages** và đọc danh mục marketplace của CMS tại thời điểm build/revalidation runtime.
**Studio** admin SPA cũng là một ứng dụng Vite tĩnh được triển khai trên **Cloudflare Pages** — xem [Kết nối Studio API](#studio-api-connectivity).

## Studio API connectivity

Studio SPA giao tiếp với CMS qua một URL cơ sở duy nhất được giải quyết bởi `apps/studio/src/lib/api-base.ts` (`getApiBaseUrl()`):

- **Dev / Docker cùng origin (single-origin):** để trống `VITE_API_URL`. Studio sử dụng các request cùng origin — Vite dev server proxy `/api` tới CMS local, và ảnh Docker phục vụ Studio từ cùng origin với CMS.

  Ảnh chứa sẵn bản build của SPA tại `/app/studio` và CMS mount nó, nên có admin UI mà không cần triển khai thứ hai. Nó trả lời ở đâu:

  | Path | Được phục vụ |
  |------|--------------|
  | `/setup` | shell của SPA, cho lần chạy đầu |
  | `/<adminPath>` và các path con | shell của SPA, sau khi setup đã chọn admin path |
  | `/assets/*`, `/sw.js` | output của bản build |
  | `/`, `/admin`, `/studio`, mọi path khác | vẫn là `404` không phân biệt được — bảo đảm Hide-Login không đổi |

  Hai biến môi trường điều khiển việc này. `LUMIBASE_STUDIO_DIST` đổi vị trí bundle (mặc định: `./studio` tương đối với thư mục làm việc), còn `LUMIBASE_SERVE_STUDIO=false` tắt hẳn. Hãy tắt khi Studio cũng được deploy lên Pages đứng trước CMS này — hai bản sao có thể trôi lệch phiên bản, và lúc đó người dùng gặp bản nào phụ thuộc vào hostname họ gõ.

  Điều này áp dụng cho **ảnh** (`docker/Dockerfile`). Ảnh development hot-reload mount source thay vì build, nên không có bundle và chạy API-only; dùng kèm `pnpm studio:dev`.
- **Cloudflare Pages (ví dụ `studio.lumibase.dev`):** SPA tĩnh **không có backend đi kèm**, do đó nó phải gọi CMS cross-origin. Đặt `VITE_API_URL` tại thời điểm build thành origin của CMS (ví dụ `https://api.lumibase.dev`). Workflow release kết nối giá trị này từ biến repository `LUMIBASE_CMS_PRODUCTION_URL`.

Vì Studio sau đó gọi CMS từ một origin khác, CMS phải cho phép origin đó qua `CORS_ALLOWED_ORIGINS` (xem `apps/cms/wrangler.toml`). Môi trường production từ chối `*`, vì vậy hãy liệt kê chính xác origin của Studio. Nếu thiếu `VITE_API_URL` trên một triển khai độc lập, Studio sẽ quay về cùng origin và cổng setup hiển thị **"Couldn't reach the server."**

> Các môi trường **dev / staging / demo** thay vào đó phục vụ Studio và CMS từ **một hostname duy nhất** (`<env>.lumibase.dev`), vì vậy `VITE_API_URL` để trống (cùng origin) và không cần CORS. Xem [Shared-domain environments](./shared-domain-environments.md).

## Cloudflare Targets

| Target | Package | Output | Deploy command |
| --- | --- | --- | --- |
| CMS API Worker | `@lumibase/cms` | Worker bundle | `pnpm --filter @lumibase/cms run deploy` |
| Documentation site | `@lumibase/docs` | `apps/docs/dist` | `pnpm docs:deploy` |
| Landing site | `@lumibase/landing` | `apps/landing/out` | `pnpm landing:deploy` |
| Marketplace site | `@lumibase/marketplace` | `apps/marketplace/out` | `pnpm marketplace:deploy` |

Chạy lệnh build hoặc dry-run trước khi triển khai:

```bash
pnpm --filter @lumibase/docs build
NEXT_PUBLIC_USE_REAL_API=true NEXT_PUBLIC_CMS_API_URL=https://<cms-production-host> pnpm marketplace:build
pnpm --filter @lumibase/cms build
```

Các URL smoke test Marketplace sau khi triển khai: `/`, `/extensions/`, `/categories/seo/`, và `/extensions/<slug>/`.

## Required Cloudflare Services

CMS Worker có thể chạy chỉ với các biến môi trường cho môi trường phát triển local, nhưng môi trường production yêu cầu các binding Cloudflare được mô tả trong `apps/cms/wrangler.toml`:

- `HYPERDRIVE` cho việc truy cập PostgreSQL có connection pooling.
- `CONFIG_CACHE` cho cache schema, quyền và cài đặt dựa trên KV.
- `MEDIA` cho lưu trữ media R2.
- `SITE_ROOM` Durable Object cho việc phát tán (fan-out) WebSocket realtime theo từng site.
- Cron Triggers cho việc dọn dẹp lưu giữ audit/lần thử đăng nhập theo lịch.

Các secret như `JWT_SECRET`, các giá trị Cloudflare Access và chứng thư database phải được đặt bằng Wrangler secrets hoặc các biến secret quản lý qua dashboard, không commit vào repository.

## Recommended Release Flow

1. Cài đặt các phụ thuộc với `pnpm install`.
2. Chạy `pnpm --filter @lumibase/docs build` cho trang tài liệu.
3. Chạy `pnpm --filter @lumibase/cms build` để dry-run gói Worker.
4. Triển khai tài liệu với `pnpm docs:deploy`.
5. Triển khai CMS Worker với `pnpm --filter @lumibase/cms run deploy` sau khi các binding và secret production được cấu hình.

Xem [Cloudflare deployment](./cloudflare.md) để biết các lệnh Worker và Pages chi tiết.
Xem [Private admin path](./private-admin-path.md) để biết chính sách không chuyển hướng ở production giúp giữ bí mật điểm truy cập Studio.
Xem [Multi-tenant deployment topologies](./multi-tenant-topologies.md) để biết cách sắp xếp các cell, database và domain khi một bản triển khai phục vụ nhiều tenant.
Xem [Environments](./environments.md) để biết local, development, staging và production mỗi môi trường dùng để làm gì, và một phiên bản đi qua chúng như thế nào.
