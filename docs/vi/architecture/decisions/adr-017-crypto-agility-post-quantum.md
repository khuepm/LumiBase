---
version: 4
lastUpdated: 2026-12-12T16:15:37.908Z
sourceLang: en
translatedFrom: en
sourceHash: ec858d98b503e3c9
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-13T05:53:28.408Z
codeVerifiedHash: ec858d98b503e3c9
codeVerifiedClaims: 36
---

# ADR-017: Crypto-agility và sẵn sàng cho hậu lượng tử

**Date:** 2026-12-10  
**Status:** Accepted

## Context

Một máy tính lượng tử đủ mạnh về mật mã sẽ phá được các thuật toán khoá công
khai đang dùng hiện nay (RSA, ECDSA, ECDH, Ed25519) bằng thuật toán Shor. Mã
hoá đối xứng và hàm băm chỉ bị thuật toán Grover làm yếu đi: khoá 256-bit còn
khoảng 128 bit an toàn, khoá 128-bit còn khoảng 64. NIST đã ban hành các chuẩn
hậu lượng tử đầu tiên vào tháng 8/2024 — FIPS 203 (ML-KEM, đóng gói khoá),
FIPS 204 (ML-DSA, chữ ký) và FIPS 205 (SLH-DSA, chữ ký dựa trên hàm băm) — và
bản nháp hướng dẫn chuyển đổi (NIST IR 8547) đề xuất ngừng khuyến nghị RSA và
các thuật toán đường cong elliptic sau 2030, cấm hẳn sau 2035.

Từ đó có hai mối đe doạ, với hai hạn chót khác nhau:

- **Thu thập bây giờ, giải mã sau.** Lưu lượng hoặc bản mã được bảo vệ bằng
  trao đổi khoá cổ điển có thể bị ghi lại hôm nay và giải mã khi máy tính lượng
  tử xuất hiện. Điều này quan trọng ngay từ bây giờ với mọi thứ cần giữ bí mật
  trong nhiều năm.
- **Giả mạo chữ ký.** Chỉ làm được khi máy tính đó đã tồn tại, nhưng một gốc
  tin cậy sống nhiều năm (khoá publisher của extension) cần có đường chuyển đổi
  trước ngày đó, không phải sau.

Những gì LumiBase đang dùng:

| Mục đích | Thuật toán | Ở đâu | Mức phơi nhiễm lượng tử |
| --- | --- | --- | --- |
| Mã hoá field và secret khi lưu trữ | AES-GCM; DEK theo từng bản ghi dài 256-bit, được bọc bằng KEK đối xứng | `apps/cms/src/services/crypto-service.ts`, `apps/cms/src/services/crypto/envelope-encryption.ts`, `apps/cms/src/services/crypto/sealed-secret.ts` | Thấp nếu KEK 256-bit. `validateProductionConfig` (`apps/cms/src/config/production.ts`) vẫn chấp nhận cả khoá 128- và 192-bit |
| Token phiên và token một mục đích | HS256 trên `JWT_SECRET` | `apps/cms/src/services/auth/session-token.ts` | Thấp (đối xứng) |
| Token phiên, khi có cấu hình khoá ký | ES256 (xem phần [sửa đổi](#sửa-đổi-2026-12-12-token-phiên-bất-đối-xứng)) | `apps/cms/src/services/auth/session-token.ts` | **Bị Shor phá**; phải tự bật, sống ngắn |
| Chữ ký webhook và request | HMAC-SHA256 | `apps/cms/src/modules/commerce/signature.ts`, `apps/cms/src/modules/chat-agent/signatures.ts` | Thấp (đối xứng) |
| Băm mật khẩu | scrypt trên Node, PBKDF2-SHA256 trên Workers | `apps/cms/src/services/auth/password.ts` | Thấp; giới hạn là dò mật khẩu offline, không phải lượng tử |
| Chữ ký bundle của extension | Ed25519, tách rời, kèm SHA-256 của bundle | `packages/contracts/src/extensions/signature.ts` | **Bị Shor phá** |
| Manifest release-flag | Ed25519 | `apps/cms/src/modules/release-flags/manifest.ts` | **Bị Shor phá** |
| JWT của issuer bên ngoài | RS256/384/512, ES256/384/512 | `EXTERNAL_JWT_ALGORITHMS` trong `packages/contracts/src/schemas/external-issuer.ts` | **Bị Shor phá**; do issuer quyết định |
| Web push | ECDH P-256 + HKDF (RFC 8291) | `apps/cms/src/modules/notifications/web-push.ts` | **Bị Shor phá**; do dịch vụ push của trình duyệt quyết định |
| Đường truyền (TLS) | Tuỳ edge, proxy và kết nối database thương lượng | Ngoài code base | Rủi ro thu-thập-bây-giờ-giải-mã-sau nằm ở đây |

Khi ADR này được viết, chưa có thuật toán hậu lượng tử nào được cài đặt trong
repository; mục 3 của quyết định sau đó đã thêm thuật toán đầu tiên cho bundle
của extension (xem [Follow-up work](#follow-up-work)).

Một phần khả năng linh hoạt cần thiết đã có sẵn:

- Bản mã mang phiên bản khoá: `formatEnvelope` / `parseEnvelope` trong
  `apps/cms/src/services/crypto/envelope-codec.ts` ghi `{keyId}:{body}`, và
  `rewrapBatch` (`apps/cms/src/services/rewrap-worker.ts`) mã hoá lại các dòng
  bằng khoá mới.
- Chữ ký bundle mang tên thuật toán: `SignatureAlg` và cột `signature_alg`.
  `verifyBundle` từ chối mọi thứ nó không cài đặt bằng `unsupported-alg` thay
  vì cho qua.
- Hash mật khẩu mang scheme và chi phí của nó, và được băm lại khi đăng nhập
  nếu chính sách thay đổi.

Và một phần còn thiếu:

- `releaseManifestEnvelopeSchema` có `keyId`, `payload` và `signature`, nhưng
  không có trường thuật toán: bên xác minh mặc định là Ed25519.
- `KeyMeta.algo` trong `packages/runtime/src/interfaces/keys.ts` là literal
  `'AES-GCM'`, và tiền tố envelope định danh một khoá, không phải một thuật
  toán.
- Chưa có chỗ nào quy định kích thước khoá tối thiểu, hay một cách dùng bất
  đối xứng mới phải làm gì.

## Options

| Phương án | Nghĩa là gì | Chi phí |
| --- | --- | --- |
| A. Không làm gì cho tới khi có chuẩn bắt buộc | Giữ các thuật toán hiện tại | Hiện tại không tốn gì; về sau phải chuyển đổi gấp mọi artefact đã ký và mọi gốc tin cậy, không có cách chạy song song cũ và mới |
| B. Thay thuật toán cổ điển bằng thuật toán hậu lượng tử | Chỉ dùng ML-DSA cho chữ ký | Niềm tin đặt vào các thuật toán mới được phân tích công khai vài năm; chưa runtime nào cung cấp chúng qua Web Crypto trên mọi phiên bản được hỗ trợ |
| C. Crypto-agility trước, lai ở những chỗ LumiBase nắm cả hai đầu | Mọi artefact ghi tên thuật toán của nó; chữ ký do LumiBase phát hành và xác minh chuyển sang cổ điển + hậu lượng tử cùng lúc | Chữ ký và khoá lớn hơn; thêm một dependency cho tới khi Web Crypto hỗ trợ trên cả hai runtime |

## Decision

Phương án C. ADR này đặt ra quy tắc; nó không phát hành thuật toán nào. Mỗi
mục đánh số có thay đổi hành vi sẽ được đưa vào bằng một thay đổi riêng.

1. **Mọi bản mã, chữ ký và hash mật khẩu đều ghi rõ nó được tạo ra thế nào.**
   Mọi định dạng mới mang một định danh thuật toán và một định danh khoá bên
   cạnh dữ liệu. Bên xác minh hoặc giải mã giữ một allowlist tường minh và từ
   chối khi gặp định danh nó không cài đặt — hành vi `unsupported-alg` hiện có
   trong `verifyBundle` là hình mẫu. Envelope của manifest release-flag có thêm
   một trường thuật toán tuỳ chọn, mặc định là Ed25519, nên các manifest hiện
   có vẫn hợp lệ.

2. **Sàn 256-bit cho khoá đối xứng mới.** Các khoá `ENCRYPTION_KEY_<id>` mới
   dài 256-bit. Kiểm tra cấu hình production chuyển từ chấp nhận khoá
   128/192/256-bit sang cảnh báo với khoá hiện có dưới 256 và từ chối nếu đó là
   khoá đang active, sau một bản phát hành chỉ cảnh báo. Dữ liệu hiện có không
   cần đổi định dạng: xoay sang khoá 256-bit rồi chạy rewrap worker.

3. **Chữ ký lai ở những chỗ LumiBase nắm cả bên ký lẫn bên xác minh.** Bundle
   của extension và manifest release-flag có thêm một thuật toán lai: Ed25519
   **và** ML-DSA-65 trên cùng dữ liệu, chỉ hợp lệ khi cả hai đều xác minh được.
   Kẻ tấn công khi đó phải phá cả hai, nên một lỗ hổng trong thuật toán mới
   không làm tình hình tệ hơn hiện nay. Chữ ký chỉ có Ed25519 vẫn xác minh
   được; một deployment chọn bắt buộc chữ ký lai qua policy, giống cách
   `LUMIBASE_EXT_SIGNATURE_POLICY` chọn bắt buộc phải có chữ ký.

4. **Không thêm cách dùng bất đối xứng chỉ-cổ-điển nào nữa.** Mã hoá khi lưu
   trữ vẫn là đối xứng. Nếu một tính năng cần bọc khoá bất đối xứng hoặc thoả
   thuận khoá do LumiBase định nghĩa, nó dùng KEM lai (X25519 + ML-KEM-768)
   ngay từ đầu.

5. **Giao thức của bên khác thì theo bên đó.** JWT của issuer bên ngoài, đăng
   nhập mạng xã hội, app token của nhà cung cấp Git và web push dùng thuật toán
   do các bên đó định nghĩa. LumiBase không tự chế biến thể. Các allowlist
   (`EXTERNAL_JWT_ALGORITHMS`) là nơi duy nhất để thêm một thuật toán JOSE hậu
   lượng tử khi các issuer hỗ trợ.

6. **Đường truyền là yêu cầu triển khai, ghi trong tài liệu chứ không nằm
   trong code.** Rủi ro thu-thập-bây-giờ-giải-mã-sau nằm ở TLS. Các hướng dẫn
   triển khai có thêm một checklist: trao đổi khoá lai hậu lượng tử ở các chặng
   client → edge, edge → origin, CMS → PostgreSQL và CMS → Redis, theo từng
   runtime.

7. **Primitive hậu lượng tử lấy từ một thư viện đã được audit cho tới khi Web
   Crypto cung cấp chúng trên cả hai runtime.** Phần cài đặt phải chạy không
   đổi trên Cloudflare Workers và Node (ADR-002), nên không dùng native module.
   Bundle của extension dùng `@noble/post-quantum`, được `verifyBundle` nạp khi
   cần nên một deployment không có khoá lai sẽ không bao giờ chạy tới nó.

ADR này không thay đổi: token phiên HS256 (vẫn là mặc định; xem phần sửa đổi
bên dưới), chữ ký webhook HMAC và băm mật khẩu
là đối xứng hoặc dựa trên hàm băm, giữ nguyên như hiện tại.

## Sửa đổi 2026-12-12: token phiên bất đối xứng

Một deployment có thể ký token phiên bằng ES256, để dịch vụ khác kiểm được token
từ một bộ khoá công bố thay vì phải giữ `JWT_SECRET`.

Đây là một chữ ký chỉ-cổ-điển mới, thứ mà mục 4 không cho phép với các định dạng
do LumiBase định nghĩa. Nó được chấp nhận ở đây vì:

- **Định dạng không phải của chúng ta.** Bên kiểm là các thư viện JOSE của bên
  thứ ba. Chúng hỗ trợ ES256; một thuật toán lai hoặc hậu lượng tử sẽ khiến họ
  không kiểm được token, làm mất mục đích ban đầu (mục 5).
- **Không có gì để thu thập trước.** Muốn giả token phải có máy tính lượng tử
  trong lúc khoá còn được tin. Khoá được xoay và token hết hạn, khác với gốc tin
  cậy của extension.
- **Có thể thay thế.** Mỗi token ghi `alg` và `kid` của nó (mục 1). Bên kiểm gắn
  một `kid` đã cấu hình với đúng một thuật toán và từ chối phần còn lại, nên một
  thuật toán JOSE hậu lượng tử có thể được thêm cạnh ES256 rồi xoay sang.

HS256 vẫn là mặc định, và token một mục đích vẫn dùng HS256.

## Consequences

**Tích cực**

- Có thể thêm và loại bỏ thuật toán theo từng artefact mà không cần một ngày
  chuyển đổi đồng loạt: cũ và mới cùng được xác minh song song, và định danh
  cho biết cái nào là cái nào.
- Gốc tin cậy của extension, khoá bất đối xứng sống lâu nhất mà LumiBase sở
  hữu, có đường chuyển đổi trước khi cần tới.
- Dữ liệu đã lưu được xử lý bằng cơ chế xoay khoá sẵn có; không cần định dạng
  lưu trữ mới.

**Tiêu cực**

- Một chữ ký ML-DSA-65 dài khoảng 3,3 KB và một khoá công khai khoảng 2 KB, so
  với 64 và 32 byte của Ed25519. Với bundle thì vừa các cột text hiện có. Giới hạn 512 ký tự cho chữ ký trong envelope
  của manifest và chỗ lưu khoá publisher phải tăng lên.
- Thêm một dependency trên đường xác minh trong bundle của Worker, tính vào
  ngân sách bundle, cho tới khi Web Crypto hỗ trợ và có thể bỏ nó đi.
- Công cụ ký (`packages/extension-cli`) và các publisher phải giữ hai khoá.

**Chưa giải quyết ở đây**

- Giao thức của bên thứ ba vẫn là cổ điển cho tới khi chủ của chúng chuyển.
- An toàn đường truyền phụ thuộc vào cấu hình của từng deployment; code không
  ép được.
- Mật mã hậu lượng tử không xử lý lỗi cài đặt, khoá bị lộ hay mật khẩu yếu —
  những thứ vẫn là đường xâm nhập dễ xảy ra hơn.

## Follow-up work

Mỗi mục là một thay đổi riêng và đi qua quy trình feature thông thường.

1. Trường thuật toán trên envelope của manifest release-flag (mục 1).
2. Sàn 256-bit trong kiểm tra cấu hình production, cảnh báo trước (mục 2).
3. Thuật toán chữ ký lai cho bundle của extension và manifest, gồm cả CLI ký
   (mục 3 và 7). **Bundle của extension: đã xong** — thuật toán
   `ed25519+ml-dsa-65`, mã hoá bởi `packages/contracts/src/extensions/hybrid.ts`
   và tạo ra bằng `lumibase-ext keygen --hybrid` / `sign`. Một khoá publisher
   có nửa ML-DSA-65 chỉ xác minh chữ ký lai, nên không thể cắt bỏ nửa hậu
   lượng tử; quy tắc theo từng khoá này thay cho policy toàn deployment của
   mục 3, vốn chưa được xây. Manifest release-flag: chưa bắt đầu.
4. Checklist đường truyền trong các hướng dẫn triển khai (mục 6).
