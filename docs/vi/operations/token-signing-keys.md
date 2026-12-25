---
version: 4
lastUpdated: 2026-12-17T04:55:08.284Z
sourceLang: en
translatedFrom: en
sourceHash: a9ad35d1cf787993
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-17T04:55:08.284Z
codeVerifiedHash: a9ad35d1cf787993
codeVerifiedClaims: 8
---

# Khoá ký token

Mặc định, token phiên được ký bằng HS256 với `JWT_SECRET`. Chỉ bên giữ secret đó mới kiểm được token, và ai kiểm được thì cũng giả mạo được. Để một dịch vụ khác kiểm được phiên của LumiBase, hãy ký bằng khoá bất đối xứng: LumiBase giữ nửa riêng tư và công bố nửa công khai tại `/.well-known/jwks.json`.

Tính năng này phải tự bật. Nếu không đặt các biến dưới đây thì không có gì thay đổi, và endpoint trả `404`.

## Phạm vi

- **Có áp dụng:** access token của realm `studio` và `frontend`, từ mọi đường đăng nhập (mật khẩu, yếu tố thứ hai, passkey, đăng nhập mạng xã hội, members portal, mã email và magic link của frontend), từ `/api/v1/auth/refresh`, và khi một phiên được nâng cấp sau yếu tố thứ hai đầu tiên. Claim do hook `authHooks.beforeTokenIssue` thêm vào được ký cùng phần còn lại của token.
- **Không áp dụng:** token một mục đích (link email, MFA challenge, mã email, upload, ticket realtime, preview). Chỉ LumiBase đọc chúng, nên chúng vẫn dùng HS256 và `JWT_SECRET` vẫn bắt buộc.

## Các biến

| Biến | Ý nghĩa |
|------|---------|
| `TOKEN_SIGNING_KEY_<id>` | Một khoá EC P-256 dạng chuỗi JSON JWK. `<id>` trở thành `kid`. Khoá chỉ dùng để kiểm có thể bỏ phần riêng tư `d` |
| `TOKEN_SIGNING_KEY_<id>_FILE` | Đọc khoá đó từ file (Docker secrets). Biến trực tiếp thắng |
| `TOKEN_SIGNING_ACTIVE_KEY_ID` | Khoá nào dùng để ký. Không đặt: không khoá nào ký, các khoá đã cấu hình chỉ được công bố |
| `SESSION_TOKEN_HS256` | `accept` (mặc định): token phiên HS256 vẫn được kiểm. `reject`: chỉ phiên ES256 được kiểm. `reject` cần một khoá đang ký |
| `LUMIBASE_PUBLIC_URL` | Origin của nó trở thành claim `iss`. Nên đặt: thiếu nó thì token không có `iss` |

Tạo một khoá rồi lưu như một secret. Không commit và không in ra log:

```bash
node -e "const {privateKey}=require('node:crypto').generateKeyPairSync('ec',{namedCurve:'P-256'});process.stdout.write(JSON.stringify(privateKey.export({format:'jwk'})))"
```

Trên Cloudflare, dùng `wrangler secret put TOKEN_SIGNING_KEY_k1`. Trên Docker Compose, file production chỉ truyền một danh sách biến cố định, nên hãy thêm biến của bạn vào service `cms` trong một file override.

Khi `NODE_ENV=production`, server Node từ chối khởi động nếu một khoá sai định dạng, hai nửa không khớp, hoặc id đang active không có khoá riêng tư. Workers không có bước kiểm khi khởi động: ở đó, khoá active không dùng được sẽ khiến đăng nhập và refresh trả `500 AUTH_NOT_CONFIGURED`. LumiBase không bao giờ tự quay về HS256 trong trường hợp này.

## Bật tính năng

1. Đặt `TOKEN_SIGNING_KEY_k1` và `LUMIBASE_PUBLIC_URL`, rồi deploy. Khoá được công bố nhưng chưa ký gì.
2. Chờ tới khi mọi node chạy cấu hình mới và đã qua năm phút (thời gian cache của bộ khoá).
3. Đặt `TOKEN_SIGNING_ACTIVE_KEY_ID=k1` rồi deploy.

Không ai bị đăng xuất: phiên HS256 cấp trước đó vẫn hợp lệ tới khi hết hạn.

4. Đóng giai đoạn chuyển đổi: khi đã qua TTL phiên dài nhất kể từ bước 3, đặt `SESSION_TOKEN_HS256=reject` rồi deploy.

Trước bước 4, ai có `JWT_SECRET` vẫn tạo được phiên hợp lệ, vì phiên HS256 vẫn được kiểm. `JWT_SECRET` vẫn nằm trên server cho các token một mục đích, nên đừng bỏ bước này. Đổi `JWT_SECRET` kết thúc các phiên HS256 cũ nhưng không đóng giai đoạn chuyển đổi, và cũng làm hỏng các link email đang chờ.

Để tắt, trước hết đặt `SESSION_TOKEN_HS256=accept`, rồi bỏ `TOKEN_SIGNING_ACTIVE_KEY_ID` nhưng giữ khoá cho tới khi token của nó hết hạn.

## Xoay khoá

| Bước | Cấu hình | Tác dụng |
|------|----------|----------|
| 1. Công bố | Thêm `TOKEN_SIGNING_KEY_k2`, vẫn để `k1` active | Mọi bên kiểm token biết `k2` |
| 2. Chuyển | `TOKEN_SIGNING_ACTIVE_KEY_ID=k2`, sau khi chờ như trên | Token mới dùng `k2`; token `k1` vẫn kiểm được |
| 3. Cho nghỉ | Tuỳ chọn: rút `TOKEN_SIGNING_KEY_k1` còn phần công khai | `k1` không còn ký được |
| 4. Gỡ | Xoá `TOKEN_SIGNING_KEY_k1` | Token `k1` bị từ chối |

Giữa bước 2 và bước 4, chờ ít nhất bằng thời hạn access token dài nhất: mặc định `12h` (`STUDIO_SESSION_TTL`; token frontend sống `15m`, `FRONTEND_SESSION_TTL`). Trong 30 ngày sau khi nâng cấp từ v2.5 trở về trước, token frontend phát theo mặc định `30d` cũ có thể vẫn đang được dùng, nên hãy chờ đủ lâu như vậy, hoặc chấp nhận rằng chúng bị từ chối và người giữ chúng gia hạn qua refresh token. Không bao giờ dùng lại một id cho khoá khác.

## Khi lộ khoá

Ai có khoá riêng tư đều tạo được phiên cho bất kỳ user nào trên bất kỳ site nào. Đừng chờ: trong một lần deploy, thêm khoá mới, cho nó active và **xoá** khoá bị lộ. Access token của khoá đó bị từ chối ngay khi từng node khởi động lại; client lấy token mới bằng refresh token, vốn không phụ thuộc khoá này. Dịch vụ khác có thể còn chấp nhận khoá cũ tới khi bộ khoá họ cache hết hạn.

## Kiểm token ở dịch vụ khác

Ghim thuật toán, issuer và audience. Với `jose`:

```ts
import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(new URL('https://cms.example.com/.well-known/jwks.json'));

const { payload } = await jwtVerify(token, jwks, {
  algorithms: ['ES256'],
  issuer: 'https://cms.example.com',
  audience: 'frontend',
});
if (payload.siteId !== EXPECTED_SITE_ID) throw new Error('Token is for another site');
```

> **Luôn kiểm `siteId`.** Khoá thuộc về deployment, không thuộc về một site. Trên deployment nhiều site, chữ ký hợp lệ chỉ chứng minh rằng *một site nào đó* ở đấy đã cấp token.

> **Kiểm offline không thấy việc thu hồi.** LumiBase từ chối token ngay khi phiên bị thu hồi, mật khẩu đổi hoặc user bị khoá. Dịch vụ chỉ kiểm chữ ký sẽ chấp nhận token tới `exp`, mà với token frontend mặc định là `15m` (`FRONTEND_SESSION_TTL`, từ `60` giây tới `30d`); refresh token sẽ gia hạn nó. Token phát trước khi nâng cấp từ v2.5 trở về trước giữ vòng đời `30d` mà chúng được ký.
