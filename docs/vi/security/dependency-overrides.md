---
version: 18
lastUpdated: 2026-12-10T16:45:34.425Z
sourceLang: en
translatedFrom: en
sourceHash: c02589d105f1ac64
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-10T16:45:34.425Z
codeVerifiedHash: c02589d105f1ac64
codeVerifiedClaims: 8
---

# Dependency Overrides & Patches (Ghi đè và vá dependency)

Tài liệu này theo dõi mọi pin `overrides`, patch `patchedDependencies` và loại trừ
`auditConfig.ignoreGhsas`: lý do mỗi mục tồn tại, và điều kiện để có thể gỡ bỏ an toàn.

**Cả ba đều được khai hai lần, có chủ đích.** pnpm 9 — bản đang pin — đọc chúng từ key
`pnpm` trong [`package.json`](https://github.com/khuepm/lumibase/blob/main/package.json) gốc. pnpm 10+ lại đọc từ
[`pnpm-workspace.yaml`](https://github.com/khuepm/lumibase/blob/main/pnpm-workspace.yaml), và chỉ cảnh báo một dòng về key
trong `package.json` trước khi bỏ qua nó. Giữ cả hai nghĩa là một lần nâng pnpm trong
tương lai sẽ không âm thầm làm mất các override bảo mật, patch `gray-matter`, hay audit
ignore (#295). `pnpm settings:check` sẽ fail CI khi hai bản lệch nhau; khi nào bỏ hỗ trợ
pnpm 9 thì xoá key `pnpm` khỏi `package.json` cùng với script đó.

> **Vì sao có file này:** override và patch là những "footgun" vô hình — chúng âm thầm
> thay đổi phiên bản của một transitive dependency mà cả workspace resolve tới. Không có
> ghi chép *lý do*, một maintainer sau này không thể phân biệt đâu là pin bảo mật cố ý với
> tàn dư thừa, và gỡ nhầm một mục có thể âm thầm tái tạo lỗ hổng. Cập nhật bảng này mỗi khi
> bạn thêm, đổi, hoặc gỡ một mục — **ở cả hai file**.

## Cơ chế override ở đây

- **`overrides`** ép một phiên bản resolved duy nhất của một package trên toàn
  workspace, bao gồm cả các transitive dependency vốn yêu cầu một range khác (thường là
  range dính lỗ hổng).
- **`patchedDependencies`** áp một source patch cục bộ vào package đã cài. Patch nằm
  trong [`patches/`](https://github.com/khuepm/lumibase/tree/main/patches) và được tham chiếu theo phiên bản chính xác.
  Tạo lại bằng `pnpm patch <pkg>@<version>` → sửa → `pnpm patch-commit <dir>`.
- **`auditConfig.ignoreGhsas`** loại một advisory cụ thể khỏi cổng
  `pnpm audit --prod --audit-level high` trong
  [`ci.yml`](https://github.com/khuepm/lumibase/blob/main/.github/workflows/ci.yml). **Chỉ** dùng khi advisory đó về mặt cấu
  trúc không áp dụng được vào cách ta tiêu thụ package và không có bản đã vá nào cài
  được — tuyệt đối không dùng để dập một rủi ro thật. Mỗi mục cần một dòng ở bảng dưới.

Sau khi thay đổi một trong hai, chạy `pnpm install` để lockfile (`pnpm-lock.yaml`) ghi lại
resolution / patch hash mới, rồi `pnpm settings:check` để xác nhận hai bản khai vẫn khớp nhau.

## Registry overrides

| Package | Pin tới | Lý do | Gỡ khi |
| --- | --- | --- | --- |
| `js-yaml@<4.3.2` | `^4.3.2` | [CVE-2026-53550](https://github.com/advisories/GHSA-h67p-54hq-rp68) — DoS độ phức tạp bậc hai (quadratic) trong xử lý merge-key của YAML (moderate), [GHSA-mxjm-jjmh-r63x](https://github.com/advisories/GHSA-mxjm-jjmh-r63x) — tiêu thụ CPU bậc hai khi resolve `!!omap`, chưa vá ở dưới `4.3.1` (high), và [GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh) — `maxTotalMergeKeys` không giới hạn CPU cho merge source rỗng, chưa vá ở dưới `4.3.2` (high). Được kéo vào gián tiếp bởi `gray-matter@4.0.3`, vốn hard-pin js-yaml 3.x. Xem ghi chú patch bên dưới. Selector giới hạn theo range (`<4.3.2`) nên chỉ *nâng* các bản dính lỗ hổng: dev dependency js-yaml 5 ở root được giữ nguyên, còn các consumer viết theo API 4.x (`gray-matter`, `@redocly/openapi-core` — đọc `types.merge`) vẫn ở 4.x thay vì bị ép lên 5. | `gray-matter` (hoặc thứ tiêu thụ nó) phụ thuộc js-yaml `>=4.2.0` trực tiếp, **và** không dependency nào khác tái introduce range 3.x. Xác minh bằng `pnpm why js-yaml`. |
| `dompurify` | `^3.5.1` | Advisory bảo mật (đã xử lý qua Dependabot), sau đó nâng thêm vì [GHSA-8v5p-ggcr-6q56](https://github.com/advisories/GHSA-8v5p-ggcr-6q56) — việc gỡ hook `IN_PLACE` để lại một subtree bị tách rời, cho phép bypass sanitizer ở `<=3.4.12` (moderate), nâng tiếp vì [GHSA-p98j-92pf-mc4p](https://github.com/advisories/GHSA-p98j-92pf-mc4p) / [GHSA-6688-9rhm-gjv2](https://github.com/advisories/GHSA-6688-9rhm-gjv2), chưa vá dưới `3.4.16` (low), và nâng tiếp vì [GHSA-cg2g-xh64-v4q7](https://github.com/advisories/GHSA-cg2g-xh64-v4q7) (critical), [GHSA-mrv2-3pqr-j5jr](https://github.com/advisories/GHSA-mrv2-3pqr-j5jr) (high) và [GHSA-c6gr-qvv4-5v3f](https://github.com/advisories/GHSA-c6gr-qvv4-5v3f) (low), chưa vá dưới `3.4.17`. Nâng cùng lúc với manifest của `apps/docs` và `apps/studio`; vẫn cần vì `monaco-editor@0.55.1` (qua `@monaco-editor/react`) pin `3.2.7`. Mức sàn nâng lên `3.5.1` cùng manifest (2026-12-08). | Một consumer trực tiếp/gián tiếp tự yêu cầu `>=3.4.17`. |
| `esbuild` | `^0.28.2` | Advisory RCE qua request tới dev-server của esbuild (`<=0.24.2`). | Mọi consumer (vite, tsx, v.v.) yêu cầu `>=0.28.2`. |
| `form-data` | `^4.0.6` | Advisory bảo mật (random boundary không an toàn). | Mọi consumer yêu cầu `>=4.0.6`. |
| `postcss` | `^8.5.34` | Advisory bảo mật (đã xử lý qua Dependabot). | Mọi consumer yêu cầu `>=8.5.34`. |
| `nanoid@3` | `^3.3.17` | [GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8) — generator tuỳ biến lặp vô hạn khi `size` bằng 0, chưa vá ở dưới `3.3.17` (high). Chỉ tới được gián tiếp: `next` → `postcss` → `nanoid@3`. Giới hạn trong range 3.x để không nâng sàn cho nhánh 6.x mà `apps/cms` và `packages/database` khai trực tiếp. | `postcss` (hoặc thứ tiêu thụ nó) yêu cầu `nanoid >=3.3.17`. Xác minh bằng `pnpm why nanoid`. |
| `undici` | `^7.30.1` | Advisory bảo mật (đã xử lý qua Dependabot), sau đó nâng thêm vì [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c) (high), [GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685) và [GHSA-f72v-6w45-q472](https://github.com/advisories/GHSA-f72v-6w45-q472) (moderate), chưa vá dưới `7.30.1`. Đường prod: `apps/cms > @sentry/cloudflare > wrangler` (peer) `> miniflare`, vốn pin đúng `7.29.1`, nên override là đòn bẩy duy nhất. Key không có scope, nên nó cũng giữ `jsdom@30` (chỉ dev, khai `^8.11.2`) ở 7.x — xem backlog. | `miniflare` tự yêu cầu `>=7.30.1`, và câu hỏi cross-major của jsdom đã được chốt (scope key về `undici@7`). |
| `ws` | `^8.23.1` | Advisory bảo mật (đã xử lý qua Dependabot). Được `apps/cms` khai trực tiếp cho bề mặt realtime. | `apps/cms` tự khai `>=8.23.1`. |
| `uuid` | `^14.0.1` | Hợp nhất phiên bản / advisory (đã xử lý qua Dependabot). Chỉ có **một** chỗ import (`apps/cms/src/modules/audit/worker.ts`, `v7`) nên major này mang rất ít bề mặt — nhưng v12+ đã sắp xếp lại `exports` map của package, nên bump nó cần kiểm tra bundle thật, không chỉ typecheck. | Trôi lệch phiên bản giữa các package không còn là mối lo. |
| `vite` | `^8.4.1` | Hợp nhất về một major Vite và kéo esbuild vượt advisory RCE `0.28.1`. **Chính entry này là lý do `pnpm drift:check` tồn tại:** nó đứng ở `^7.3.5` trong khi `apps/studio` và `apps/docs` đều khai `^8.1.3`, và vì override áp cả cho direct dependency, hai app build bằng Vite 7 suốt thời gian manifest tuyên bố Vite 8. Nâng entry này cùng nhịp với manifest, không thì cú bump chỉ là hình thức: ở `^8.3.8` nó giữ lockfile ở 8.3.8 trong khi manifest khai `^8.4.1` (đã sửa 2026-12-08). | Workspace không còn cần ép một major Vite duy nhất. |
| `brace-expansion@1` | `^1.1.16` | [GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp) — DoS do expansion thời gian mũ với các nhóm `{}` không expand liên tiếp (high), được backport về nhánh 1.x ở `1.1.16`. **Chỉ dev** — đi vào qua `minimatch@3` từ ESLint và các plugin, nên không bao giờ xuất hiện trong `pnpm audit --prod`. Key theo major (cùng dạng với scope `nanoid@3`) vì hai major không tương thích cùng tồn tại; xem [Advisory không vá được](#advisory-không-vá-được) để biết vì sao không gộp 1.x vào 5.x được. | Không còn gì trong cây resolve `minimatch@3` (`pnpm why brace-expansion -r`), lúc đó hai dòng `brace-expansion@*` gộp lại làm một. |
| `brace-expansion@5` | `^5.0.8` | [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg) — DoS do độ dài expansion không giới hạn gây crash OOM tiến trình (high), vá ở `5.0.8`. **Chỉ dev** — đi vào qua `minimatch@10` từ `glob`, `eslint`, `@typescript-eslint/typescript-estree`. Dependency trôi tự nhiên đã kéo phần lớn cây lên `5.0.9`, nhưng `minimatch@10.2.5` vẫn giữ một bản `5.0.7`; sàn này dọn nốt bản sót đó. | Giống dòng `@1`. |
| `cross-spawn@7` | `^7.1.2` | [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) — command injection trên Windows khi spawn file batch (critical), ảnh hưởng `>=7.0.0 <7.1.0`. **Đường prod:** `@modelcontextprotocol/sdk` (stdio transport của `packages/mcp-server`), gói này khai báo `^7.0.5`; ngoài ra còn qua `eslint` (chỉ dev). Giới hạn ở `@7`. | `@modelcontextprotocol/sdk` khai báo `cross-spawn >=7.1.0`. Kiểm tra bằng `pnpm why -r cross-spawn`. |
| `glob@13` | `^14.0.6` | [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) — `AbortSignal` bị huỷ nhưng việc duyệt filesystem vẫn tiếp tục sau timeout (moderate), ảnh hưởng `>=9.0.0 <=14.0.1` và **không có bản vá cho 13.x**. **Chỉ dev** — đi vào qua `apps/storybook > @storybook/react-vite > @joshwooding/vite-plugin-react-docgen-typescript@0.7.0`, gói này khai báo `^13`. Giới hạn ở `@13` để các major glob khác tự resolve. Đã kiểm tra bằng một lần `storybook build` đầy đủ. | `@joshwooding/vite-plugin-react-docgen-typescript` khai báo `glob >=14.0.2`. Kiểm tra bằng `pnpm why -r glob`. |
| `minimatch@10` | `^11.0.9` | [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) — DoS do khuếch đại globparts (moderate), ảnh hưởng `>=7.0.0 <11.0.1` và **không có bản vá cho 10.x**. **Chỉ dev** — đi vào qua `@typescript-eslint/typescript-estree@8.72.2` (ESLint của `apps/consumer` qua `eslint-config-next`). Giới hạn ở `@10`, nên `minimatch@3` (plugin ESLint, nằm dưới khoảng bị ảnh hưởng) và `@5` giữ nguyên. Đã kiểm tra bằng lint của `apps/consumer`. | `@typescript-eslint/typescript-estree` khai báo `minimatch >=11.0.1`. Kiểm tra bằng `pnpm why -r minimatch`. |
| `proxy-addr` | `^2.0.8` | [GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) (critical), chưa vá dưới `2.0.8`. Đi vào qua `packages/mcp-server` → `@modelcontextprotocol/sdk` → `express@5.2.1`, vốn khai `^2.0.7`. | `express` yêu cầu `proxy-addr >=2.0.8`. Kiểm tra bằng `pnpm why -r proxy-addr`. |
| `source-map-js` | `^1.2.2` | [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) (high), chưa vá dưới `1.2.2`. Đi vào qua `postcss` (`next`, `vite`) và `css-tree` (`jsdom`). | `postcss` và `css-tree` yêu cầu `>=1.2.2`. |
| `@graphql-tools/utils@11` | `^12.0.3` | [GHSA-7mx3-vvmw-hjmv](https://github.com/advisories/GHSA-7mx3-vvmw-hjmv) — prototype pollution trong `mergeDeep` (high), ảnh hưởng `<=12.0.0` và **không có bản vá cho nhánh 11.x**. `graphql-yoga@5.24` (dùng trong `apps/cms`) vẫn khai `^11.2.0`, nên override này nâng bản đó qua một major. Giới hạn ở selector `@11` để các consumer 12.x tự resolve. Đã kiểm chứng bằng test GraphQL của CMS và một lượt smoke `createYoga` (biến, lỗi được che, validation, introspection). | `graphql-yoga` khai `@graphql-tools/utils >=12.0.1`. |
| `fast-uri` | `^4.2.3` | [GHSA-qw65-cvwx-89v3](https://github.com/advisories/GHSA-qw65-cvwx-89v3) / [GHSA-58mr-gqgx-xq4g](https://github.com/advisories/GHSA-58mr-gqgx-xq4g) (high, đã vá bằng lần pin `4.1.4` trước đó), sau đó [GHSA-hrr3-gc8f-f4qj](https://github.com/advisories/GHSA-hrr3-gc8f-f4qj) / [GHSA-jvvf-x445-j334](https://github.com/advisories/GHSA-jvvf-x445-j334) (moderate), chưa vá dưới `4.1.5`, sau đó [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg) / [GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr) (moderate) và [GHSA-xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h) / [GHSA-333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp) (low), chưa vá dưới `4.2.3`. Nay là mức sàn thay vì pin chính xác (lockfile vẫn ghim đúng một version). Đi vào qua `ajv`; `ajv@8.20.0` khai `^3.0.1`, nên override này cũng giữ ajv ở nhánh 4.x (`3.1.9` là bản vá tương đương ở 3.x). | `ajv` khai range `fast-uri` `>=4.2.3` (hoặc workspace chủ động quay về 3.x `>=3.1.9`). |
| `qs` | `^6.16.1` | [GHSA-x5fp-wj9c-mxmx](https://github.com/advisories/GHSA-x5fp-wj9c-mxmx) / [GHSA-4mjr-xmp4-gh2g](https://github.com/advisories/GHSA-4mjr-xmp4-gh2g) (moderate), chưa vá dưới `6.16.0`. Nâng lên `6.16.1` vì `body-parser@2.4.0` khai `^6.16.1` và override này thay thế range đó. Đi vào qua `express` trong `packages/mcp-server`. | `express` (hoặc `body-parser`) yêu cầu `qs >=6.16.0`. |
| `body-parser@2` | `^2.4.0` | [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828) — DoS qua byte thừa sau body đã nén (high), chưa vá dưới `2.4.0`. Đi vào qua `packages/mcp-server > @modelcontextprotocol/sdk > express@5.2.1` (khai `^2.2.1`) và `express-rate-limit > express`. Scope về `@2` (cùng dạng với `nanoid@3`) để một bản 1.x sau này không bị nâng vượt major (bản vá 1.x là `1.20.9`). | `express` khai `body-parser >=2.4.0`. Kiểm bằng `pnpm why -r body-parser`. |
| `ip-address` | `^10.7.4` | [GHSA-rpw4-54j3-4h4q](https://github.com/advisories/GHSA-rpw4-54j3-4h4q), [GHSA-2vr4-cq9g-pvrc](https://github.com/advisories/GHSA-2vr4-cq9g-pvrc), [GHSA-j6r3-76f7-8jcv](https://github.com/advisories/GHSA-j6r3-76f7-8jcv), [GHSA-h3mg-xc3c-68pw](https://github.com/advisories/GHSA-h3mg-xc3c-68pw) (moderate), chưa vá dưới `10.7.1`, sau đó [GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5) (moderate), chưa vá dưới `10.7.4`. Đi vào qua `express-rate-limit` trong `packages/mcp-server`. | `express-rate-limit` yêu cầu `ip-address >=10.7.4`. |
| `sharp` | `>=0.35.5` | [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) — lỗ hổng trong dependency librsvg đi kèm (high), chưa vá dưới `0.35.5`. Đi vào qua `next` trong `apps/consumer` và `apps/landing`, và qua `wrangler` → `miniflare` trong `apps/cms`. Nâng sàn override hiện có để cài mới không giữ lại `0.35.4`. | `next` và `miniflare` yêu cầu `sharp >=0.35.5`. Kiểm tra bằng `pnpm why -r sharp`. |
| `seroval` | `^1.6.11` | [GHSA-97r2-qh9m-474h](https://github.com/advisories/GHSA-97r2-qh9m-474h), [GHSA-wp97-x4hv-qvhp](https://github.com/advisories/GHSA-wp97-x4hv-qvhp) và [GHSA-7rv5-mrxv-xcr9](https://github.com/advisories/GHSA-7rv5-mrxv-xcr9) (high), chưa vá dưới `1.6.8`, cùng [GHSA-9wx9-5pv9-3349](https://github.com/advisories/GHSA-9wx9-5pv9-3349) và [GHSA-f86p-h4j2-7qgj](https://github.com/advisories/GHSA-f86p-h4j2-7qgj) (moderate), chưa vá dưới `1.6.11`. Đi vào qua `apps/studio > @tanstack/react-router > @tanstack/router-core`, mà bản mới nhất vẫn khai `^1.6.7`, nên nâng router không giúp được. Resolve ra `1.7.3`; `seroval-plugins` giữ ở `1.6.7` (peer của nó là `seroval ^1.0`, và một lượt round-trip URL/Headers/FormData với các plugin web chạy được trên 1.7.3). | `@tanstack/router-core` khai `seroval >=1.6.11`. Kiểm bằng `pnpm why -r seroval`. |
| `@types/react` | `19.3.0` | **Không phải pin bảo mật** — ép React 19 types toàn workspace để Studio/Docs/Landing/`@lumibase/ui` typecheck cùng major với runtime React 19. | Trôi lệch giữa các app không còn là mối lo, hoặc workspace cố ý tách React major trở lại. |
| `@types/react-dom` | `19.3.0` | Giống `@types/react` — nhất quán type React 19. Vì là pin chính xác, đây cũng là mục thứ hai `pnpm drift:check` bắt được: đợt bump nhóm minor-and-patch nâng `apps/{docs,landing,studio}` lên `^19.2.7` trong khi pin này vẫn ở `19.2.5`, nên importer trong lockfile vẫn ghi `specifier: 19.2.5`. Nâng pin cùng nhịp với manifest. | Giống `@types/react`. |

## Bảng audit ignore

| Advisory | Package | Lý do | Gỡ khi |
| --- | --- | --- | --- |
| [GHSA-qwww-vcr4-c8h2](https://github.com/advisories/GHSA-qwww-vcr4-c8h2) | `react-router` `7.18.1` (qua `apps/docs > react-router-dom@7.18.1`) | **High — bypass CSRF ở RSC Mode cho phép action chạy trước khi trả về 400.** Không áp dụng được vào cách `apps/docs` tiêu thụ router, và không vá tại chỗ được. Xem phân tích bên dưới. | `apps/docs` chuyển được sang `react-router@>=8.3.0`, vốn yêu cầu React `>=19.2.7` (xem phân tích). Khi đó bỏ `react-router-dom`, chuyển import, rồi xoá dòng này. |

### Vì sao GHSA-qwww-vcr4-c8h2 không khai thác được ở đây

**Đường code dính lỗ hổng đòi RSC mode kèm server action.** `apps/docs` không có cái nào:

- **Không có RSC mode.** App là một SPA Vite thuần dùng `createBrowserRouter`, cộng
  `createStaticHandler` / `createStaticRouter` / `StaticRouterProvider` để prerender lúc
  build. Không chỗ nào import các entry point RSC của React Router.
- **Không có action nào để chạy.** Tác động của advisory là *thực thi action*; trình xem
  docs chỉ đọc, không định nghĩa route `action`, `Form`, `useFetcher`, hay `useSubmit`.
- **Không có server lúc chạy.** `pnpm build` render ra HTML tĩnh rồi xoá bundle SSR
  (`&& rm -rf dist-ssr` trong [`apps/docs/package.json`](https://github.com/khuepm/lumibase/blob/main/apps/docs/package.json)),
  nên artifact đã deploy không còn bề mặt xử lý request nào cho CSRF nhắm vào.

**Vì sao không nâng thẳng được.** Range đã vá của advisory là `>=8.3.0`, còn
`react-router-dom` đã ngừng sau `7.18.1` — không có 8.x dưới tên đó, và 7.x không được
backport (`7.18.1` là bản 7.x cuối). Vì vậy cách vá nghĩa là migrate `apps/docs` khỏi
`react-router-dom` sang `react-router@8`, vốn khai peer `react >=19.2.7` /
`react-dom >=19.2.7` và `engines.node >=22.22.0`. Cả hai điều kiện đó nay đều không còn
là rào cản — workspace nhắm React 19 cho Studio/Docs/Landing (`@lumibase/ui` peer
`^18.3.1 || ^19.0.0`) và sàn `engines.node` giờ là
`^22.22.2 || ^24.15.0 || >=26.0.0`, thoả `>=22.22.0`. Việc còn lại là bản thân cuộc
migrate: `react-router@8` là một lần port `apps/docs` cần phối hợp, không phải một lần
bump phiên bản đơn thuần.

**Kiểm tra phạm vi:** `apps/studio` không bị ảnh hưởng — nó dùng `@tanstack/react-router`,
một package không liên quan. `react-router-dom` chỉ xuất hiện ở `apps/docs`.

## Advisory không vá được

Các advisory còn mở trên GitHub nhưng không có bản vá cài được và không ảnh hưởng gate
`pnpm audit --prod --audit-level high`. Chúng không có mục [audit ignore](#bảng-audit-ignore)
— gate đó là `--prod` còn những thứ này nằm ngoài cây production — nên mục này là ghi chép
duy nhất.

### GHSA-mh99-v99m-4gvg vẫn khớp `brace-expansion@1.1.16`

Range bị ảnh hưởng của advisory là `<= 5.0.7`, theo semver thuần thì **bao gồm mọi phiên
bản 1.x** — nên nâng nhánh 1.x lên `1.1.16` đóng được
[GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp) chứ không đóng
được cái này. Phiên bản duy nhất thỏa mãn là `>=5.0.8`.

**Gộp 1.x vào 5.x sẽ làm hỏng ESLint.** `brace-expansion@1` export chính hàm đó
(`module.exports = expandTop`); bản CommonJS của 5.x export một namespace object
(`{ EXPANSION_MAX, EXPANSION_MAX_LENGTH, expand }`). `minimatch@3` — được kéo vào bởi
`eslint`, `@eslint/eslintrc`, `eslint-plugin-import`, `eslint-plugin-react` và
`eslint-plugin-jsx-a11y` — gọi `require('brace-expansion')(...)`, sẽ ném
`TypeError: m is not a function` với 5.x. Kiểm chứng trước khi xem lại:

```bash
node -e "const m=require('brace-expansion'); console.log(typeof m, Object.keys(m))"
```

**Vì sao chấp nhận rủi ro còn lại:** `brace-expansion` ở đây chỉ dùng cho dev (không xuất
hiện trong `pnpm audit --prod`), và đầu vào expansion là chính các glob pattern của ESLint
lấy từ config do repo sở hữu — không do kẻ tấn công điều khiển. Tác động là một lần chạy
lint chậm với pattern cố tình dựng, không phải DoS ở production.

**Xem lại khi** không còn gì resolve `minimatch@3`, hoặc upstream backport giới hạn độ dài
về một bản `1.1.17`.

### `glib` 0.18.5 (Rust / Tauri) — GHSA-wrw7-89jp-8q8g

`apps/shell/src-tauri/Cargo.lock` pin `glib@0.18.5`; advisory (moderate, unsoundness
trong impl `Iterator`/`DoubleEndedIterator` của `glib::VariantStrIter`) yêu cầu
`>=0.20.0`. `glib` không phải dependency trực tiếp — nó vào qua stack GTK (`gtk`, `gdk`,
`gdkx11`, `gdk-pixbuf`, `atk`, `pango`, `cairo-rs`, `gio`, `soup3`, `webkit2gtk`,
`javascriptcore-rs`, `libappindicator`), tất cả đều pin `0.18.x`. Vì vậy `cargo update -p
glib` không vượt được minor, và stack này **chỉ được compile vào bản Linux** — target
macOS (WebKit) và Windows (WebView2) không bao giờ link tới nó. Không chỗ nào trong
`apps/shell` tạo `VariantStrIter`.

**Xem lại khi** backend Linux của Tauri 2 chuyển sang thế hệ `glib` 0.20 / `gtk` 0.19+.
Kiểm bằng `cargo tree -i glib` sau khi bump `tauri`.

## Registry patches

### `gray-matter@4.0.3` → [`patches/gray-matter@4.0.3.patch`](https://github.com/khuepm/lumibase/blob/main/patches/gray-matter@4.0.3.patch)

**Nó làm gì:** viết lại YAML engine của gray-matter
(`lib/engines.js`) từ `yaml.safeLoad` / `yaml.safeDump` (đã bị gỡ) sang
`yaml.load` / `yaml.dump`.

**Vì sao cần:** `gray-matter@4.0.3` là bản phát hành mới nhất và thực chất đã ngừng bảo trì.
Nó hard-pin `js-yaml@^3.13.1` và gọi `safeLoad`/`safeDump`. Các hàm đó đã bị **gỡ bỏ** trong
js-yaml 4.x (nơi `load`/`dump` an toàn mặc định — và `safeLoad` là stub *ném lỗi*). Vì
override `js-yaml@<4.3.2: ^4.3.2` (ở trên) nâng js-yaml toàn cây để vá
[CVE-2026-53550](https://github.com/advisories/GHSA-h67p-54hq-rp68), gray-matter sẽ crash
lúc parse nếu không có patch này. gray-matter chỉ được dùng ở thời điểm build/dev trong
[`apps/docs`](https://github.com/khuepm/lumibase/blob/main/apps/docs/src/plugins/vite-plugin-docs-loader.ts) để parse front
matter Markdown thuộc repo (tin cậy).

**Gỡ khi:** `gray-matter` phát hành bản tương thích js-yaml `>=4.2.0` (khi đó bỏ cả nhu cầu
do override lẫn patch này), **hoặc** `apps/docs` ngừng dùng `gray-matter` (ví dụ thay bằng
một parser front-matter nhỏ trong repo gọi thẳng `load()` của js-yaml 4.x). Sau khi gỡ, xóa
mục này, mục `patchedDependencies` trong **cả** `package.json` **và** `pnpm-workspace.yaml`,
và file patch, rồi chạy lại
`pnpm install`.

## Override drift — vì sao có `pnpm drift:check`

Override áp cho **cả direct dependency**, không riêng transitive. Nghĩa là một
override có thể âm thầm đè lên thứ mà một workspace package khai báo, và không
có cảnh báo nào.

Chuyện này đã xảy ra thật. `overrides.vite` ở `^7.3.5` trong khi cả
`apps/studio` và `apps/docs` đều khai `vite: ^8.1.3`. Override thắng, lockfile
importer ghi `specifier: ^7.3.5 → 7.3.6`, và **hai app build bằng Vite 7 suốt
thời gian manifest của chúng tuyên bố Vite 8**. Mọi phát biểu "đã lên Vite 8"
trong khoảng đó đều sai, và không gate nào nói ra.

`pnpm settings:check` không bắt được class này: hai bản khai override khớp nhau
hoàn hảo — chúng chỉ cùng sai so với manifest. Nên
[`scripts/check-override-drift.mjs`](https://github.com/khuepm/lumibase/blob/main/scripts/check-override-drift.mjs)
fail CI khi range của một override không giao với range mà một workspace package
khai trực tiếp. Override không có khai báo trực tiếp ở đâu cả thì được bỏ qua,
vì đó chính là cách dùng đúng của một override bảo mật.

Guard này dependency-free cùng lý do với script parity: kiểm tra install
settings thì không được phụ thuộc vào một lần install thành công. Phần range
logic được phủ bởi
[`scripts/__tests__/check-override-drift.test.mjs`](https://github.com/khuepm/lumibase/blob/main/scripts/__tests__/check-override-drift.test.mjs)
(`pnpm scripts:test`), gồm chính ca vite, để guard không âm thầm thoái hoá thành
một guard luôn-xanh.

**Khi nó nổ, đừng làm nó im.** Hoặc nâng override cho khớp manifest, hoặc hạ
manifest để nhận override. Để hai bên lệch nhau chính là cái bug.

## Script cài đặt và action của CI (#995)

**Lifecycle script của dependency chỉ chạy với một allowlist.** `onlyBuiltDependencies`
(có ở cả `package.json` → `pnpm` và `pnpm-workspace.yaml`, được
`pnpm settings:check` giữ cho bằng nhau) liệt kê các gói được phép chạy script
`preinstall` / `install` / `postinstall`: `esbuild`, `msgpackr-extract`,
`workerd`. Mọi gói khác được cài mà không chạy script — ví dụ `@scarf/scarf`,
gói gửi dữ liệu ra ngoài lúc cài. Một dependency native mới thật sự cần bước
build sẽ được thêm vào cả hai danh sách qua review.

**Mọi GitHub Action của bên thứ ba được pin theo SHA commit**
(`uses: owner/repo@<sha> # vX.Y.Z`). Tag có thể bị dời bởi bất kỳ ai kiểm soát
repo của action; SHA thì không. Cập nhật `github-actions` của Dependabot giữ cho
SHA và chú thích phiên bản luôn mới, và
`scripts/__tests__/workflow-action-pins.test.mjs` (nằm trong `check:all`) báo lỗi
khi có `uses:` chưa pin. Submodule riêng tư `apps/marketplace` là lần cài duy
nhất trong CI phân giải mà không dùng lockfile cố định; các workflow ghi rõ điều
đó tại chỗ.

## Ghi chú Dependabot

`js-yaml` sẽ tiếp tục hiện lên như một alert transitive *không thể fix* chừng nào
`gray-matter` còn trong cây, vì Dependabot không thể tự nâng `gray-matter` vượt ràng buộc
js-yaml 3.x của nó — chính override + patch ở trên mới thực sự xử lý. Nếu alert lặp lại gây
nhiễu, dismiss nó trên GitHub với lý do **"advisory này đã được xử lý qua pnpm override +
patch"** (kèm link tài liệu này), thay vì bỏ qua toàn bộ package — vì bỏ qua kiểu blanket
cũng sẽ che mất một advisory js-yaml *thật sự chưa được vá trong tương lai*.
