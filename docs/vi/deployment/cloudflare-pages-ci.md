---
version: 5
lastUpdated: 2026-11-29T02:35:47.321Z
sourceLang: en
translatedFrom: en
sourceHash: bbfdba8cfa5eb305
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-11-29T02:35:47.321Z
codeVerifiedHash: bbfdba8cfa5eb305
codeVerifiedClaims: 12
---

# Thiết lập deploy Cloudflare Pages qua CI

Các workflow `pages-deploy.yml` (cùng `deploy-cms.yml`, `release.yml`) deploy lên
Cloudflare ở mỗi tag `vX.Y.Z`. Chúng **bỏ qua bước deploy trong im lặng** khi
thiếu secret cần thiết:

```
##[notice] Skipping Cloudflare Pages deployment because
CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not configured.
```

Job vẫn báo **success** (các bước deploy được bọc bởi `if: can_deploy == true`),
nên một dấu check xanh **không** chứng minh là đã deploy. Đây chính là nguyên
nhân bản release v0.4.7 trông như đã deploy trong khi production vẫn giữ build cũ.

## Các GitHub repository secret cần có

| Secret | Giá trị |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | `<your-cloudflare-account-id>` |
| `CLOUDFLARE_API_TOKEN` | Một API token có scope (tạo ở dưới) |

## 1. Tạo Cloudflare API token

Cloudflare Dashboard → **My Profile → API Tokens → Create Token → Custom token**.

Các permission cần thiết (bao gồm cả Pages + deploy CMS Worker):

| Type | Resource | Access |
|---|---|---|
| Account | Cloudflare Pages | Edit |
| Account | Workers Scripts | Edit |
| Account | Workers KV Storage | Edit |
| User | Memberships | Read |

Account Resources: chọn account sở hữu `lumibase.dev` / `docs.lumibase.dev`.


Copy token vừa sinh ra (chỉ hiện một lần).

## 2. Thêm secret vào GitHub

```bash
gh secret set CLOUDFLARE_ACCOUNT_ID --body "<your-cloudflare-account-id>"
gh secret set CLOUDFLARE_API_TOKEN  # dán token khi được hỏi
```

Hoặc qua GitHub UI: **Settings → Secrets and variables → Actions → New repository secret**.

## 3. Chạy lại một lần deploy

Hoặc push một tag mới, hoặc chạy lại workflow có sẵn với tag đó:

```bash
gh workflow run pages-deploy.yml -f tag=v0.4.7
```

## 4. Verify production (không phải preview URL)

Workflow hiện đang verify URL deployment `*.pages.dev`, URL này luôn phản hồi kể
cả với preview deployment. Hãy luôn xác nhận trên **custom domain**:

```bash
curl -s -o /dev/null -w "%{http_code} %{size_download}\n" \
  "https://docs.lumibase.dev/en/docs/data-model/?cb=$(date +%s)"   # mong đợi 200 ~200000
curl -s -o /dev/null -w "%{http_code}\n" "https://lumibase.dev/llms.txt?cb=$(date +%s)"  # mong đợi 200
```

## Tuỳ chọn: Cloudflare Web Analytics cho docs và landing

`docs.lumibase.dev` và `lumibase.dev` tải beacon Cloudflare Web Analytics khi
bản build có token: `VITE_CF_BEACON_TOKEN` cho build docs
(`apps/docs/vite.config.ts`) và `NEXT_PUBLIC_CF_BEACON_TOKEN` cho build landing
(`apps/landing/src/app/layout.tsx`). `.github/workflows/pages-deploy.yml` đặt
cả hai. Thẻ script do `injectCfBeacon` và `resolveCfBeaconToken` trong
`packages/analytics-consent/src/cf-beacon.ts` tạo ra.

- Giá trị là token công khai của site trong mục "manual JS snippet" của Web
  Analytics (32 ký tự hex thường). Không đặt hoặc sai định dạng thì không có
  beacon.
- Beacon không dùng cookie nên không nằm sau banner đồng ý của GA.
- Studio không có beacon. Hãy tắt chế độ tự chèn của Cloudflare cho
  `studio.lumibase.dev`: `script-src 'self' blob:` của nó chặn script được chèn
  và console sẽ báo lỗi CSP.
- Trên docs và landing chỉ dùng manual snippet, không bật thêm chế độ tự chèn,
  nếu không trang sẽ tải beacon hai lần.

## Phương án thủ công (không dùng CI)

Với `wrangler` cục bộ đã đăng nhập vào account sở hữu:

```bash
# docs (output SSG ở dist/)
pnpm docs:build
npx wrangler pages deploy dist --project-name lumibase-docs --branch main --cwd apps/docs

# landing (static export ở out/)
pnpm landing:build
npx wrangler pages deploy apps/landing/out --project-name lumibase-landing --branch main
```

`--branch main` là bắt buộc — `main` là production branch của cả hai project. Bỏ
nó đi sẽ tạo ra một preview deployment không cập nhật custom domain.

## Đề xuất làm chặt workflow (tương lai)

- Làm cho bước deploy **fail rõ ràng** khi thiếu secret, thay vì bỏ qua trong im
  lặng (bỏ guard `can_deploy`, hoặc cho job fail kèm thông báo rõ).
- Đổi bước verify để curl **custom domain**, không phải URL `pages.dev`.
