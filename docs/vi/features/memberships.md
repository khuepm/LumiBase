---
version: 17
lastUpdated: 2026-12-10T17:02:28.101Z
sourceLang: en
translatedFrom: en
sourceHash: 603296b0e7d8e4a9
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-10T17:02:28.101Z
codeVerifiedHash: 603296b0e7d8e4a9
codeVerifiedClaims: 66
---

# Memberships & newsletters

LumiBase có thể vận hành một audience: **member** với quyền truy cập miễn phí, trả phí hoặc tặng (comped) trên một **tier**, **newsletter** mà member tự bật tắt, **segment đã lưu** luôn tự cập nhật, **email sequence** tự động, **sending domain** tuỳ chỉnh có DKIM, một **Portal** nhúng được để đăng ký, đăng nhập và quản lý tài khoản, **bình luận của người đọc**, và đăng lên **Fediverse** (epic #672). Studio: **Settings → Audience → Members & newsletters** (`/settings/audience`).

Thanh toán không được xử lý ở đây: tier trả phí mang giá và id của nhà cung cấp thanh toán, còn một checkout hook được để sẵn cho phần tích hợp thanh toán.

## Member và tier

Một member là bản ghi audience của một người trên một site: email, tên, `status` (`free` | `paid` | `comped`), tier, nhãn, lựa chọn newsletter và hoạt động email (đã gửi, đã mở, lần mở gần nhất). Member do staff tạo hoặc import thì chưa có tài khoản; member đăng nhập qua Portal được liên kết với một tài khoản thuộc **subscriber realm** (session `frontend`, không vào được Studio — xem [user management](../security/user-management.md)).

| Status | Tier | Ai đặt |
|---|---|---|
| `free` | free tier của site (tạo ở lần dùng đầu) | đăng ký, staff, chuyển sang free tier |
| `paid` | một tier trả phí | payment hook (staff cũng đặt được) |
| `comped` | một tier trả phí, không thanh toán | staff |

**Nội dung gắn với tier dùng permission engine.** Mỗi tier sở hữu một policy bình thường (`policies.key = member-tier:<key>`, không có quyền admin hay Studio). Khi một member có tài khoản đang giữ một tier còn hiệu lực, policy đó được gắn vào tài khoản cho site này (`user_policies`); đổi tier, `tierExpiresAt` hết hạn, hoặc xoá member sẽ gỡ nó ra, và permission version được tăng để thay đổi có hiệu lực ngay request tiếp theo. Cấp quyền read trên một collection bằng `PUT /api/v1/members/tiers/:id/access`, hoặc chỉnh policy trong **Access → Policies** như mọi policy khác (ví dụ lọc theo field `visibility`). Nội dung mà mọi member đã đăng nhập đều đọc được thì thuộc về grant của realm `subscriber` (`POST /api/v1/users/subscriber-access`).

Khi một member hạ xuống `free`, các newsletter chỉ dành cho người trả phí của họ bị bỏ.

## Member Portal

Portal tắt cho tới khi bật **Portal → Enable the member Portal**. API công khai của nó là `/api/v1/portal/*`:

1. `POST /api/v1/portal/magic-link` `{ email, name?, newsletters?, redirectUri?, intent }` trả cùng một `202` dù địa chỉ có phải member hay không (đăng nhập cho một địa chỉ lạ thì không gửi gì). Link trỏ tới một landing URL mà site đã đăng ký (**khớp chính xác**, cùng quy tắc với social login), kèm `?lumi_member_token=…`. Chỉ lưu SHA-256 của token; token dùng được một lần và hết hạn sau 24 giờ. Request bị hãm theo IP; số link bị giới hạn 5 mỗi địa chỉ trong 15 phút và `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY` (mặc định 10) mỗi địa chỉ trong một ngày UTC, sau đó thêm một link mỗi giờ đồng hồ, nên ai lấp đầy giới hạn ngày của một địa chỉ chỉ khoá địa chỉ đó tối đa một giờ. `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` (mặc định 500) giới hạn số link mỗi site mỗi giờ, đếm riêng cho lần đăng nhập của member đã có và cho lần đăng ký, nên làn sóng đăng ký không thể chặn member đăng nhập. Link đăng nhập đầu tiên trong ngày UTC của một member không lấy từ ngân sách dùng chung đó mà từ ngân sách riêng, lớn gấp 20 lần (10.000 mỗi giờ với mặc định), nên kẻ nắm nhiều địa chỉ member và đăng nhập lặp đi lặp lại bằng chúng chỉ tiêu hết ngân sách dùng chung: lần đăng nhập trong ngày của các member khác vẫn được gửi. Link thứ hai trong cùng giờ có thể phải chờ khi ngân sách dùng chung đã hết. Ai xin link của một member trước thì link đó vẫn gửi tới chính member ấy, và member dùng được nó. Các giới hạn là bộ đếm nguyên tử (`runtime.cache.increment`; khi không có, token được đếm và token mới được chèn trong cùng một transaction dưới khoá theo site), và request vượt bất kỳ giới hạn nào vẫn nhận cùng `202` nhưng không có thư. Members tick xoá các token đã hết hạn quá một ngày. Body request bị giới hạn 16 KB ngay khi đang stream (`413`).
2. Trang landing gửi token tới `POST /api/v1/portal/magic-link/verify`. Một câu update có điều kiện tiêu thụ nó, nên một link tạo tối đa một session. Đăng ký tạo free member, đăng ký các newsletter đã chọn (hoặc mặc định), cấp một tài khoản subscriber không mật khẩu và trả về session `frontend` — cùng hình dạng với `/auth/login`.
3. Với session đó, `GET/PATCH/DELETE /api/v1/portal/me` đọc hồ sơ, bật tắt newsletter, huỷ đăng ký mọi thứ hoặc rời đi; `POST /api/v1/portal/me/tier` chuyển sang một free tier hoặc xin payment hook một checkout URL (`402 PAYMENT_PROVIDER_NOT_CONFIGURED` khi chưa có).

Magic link không bao giờ trở thành đường vòng qua mật khẩu và yếu tố thứ hai: khi địa chỉ thuộc về một tài khoản hơn mức subscriber (vai trò staff trên bất kỳ site nào, bootstrap admin, hoặc đã đăng ký yếu tố thứ hai), member được xác minh nhưng không có session nào được cấp (`409 PASSWORD_LOGIN_REQUIRED`).

### Portal widget

`@lumibase/portal` render signup card và màn hình tài khoản (bật tắt newsletter, đổi tier, đăng xuất). Có ba cách dùng:

```html
<!-- Plain HTML: the script defines <lumi-portal> and mounts every [data-lumi-portal] -->
<script src="https://unpkg.com/@lumibase/portal/dist/portal.min.js" defer></script>
<lumi-portal api="https://cms.example.com" site="site_1" locale="vi"
             redirect-uri="https://blog.example.com/welcome" newsletters="weekly"></lumi-portal>
```

```tsx
// React / Next.js (client component)
import { LumiPortal } from '@lumibase/portal/react';

<LumiPortal url="https://cms.example.com" siteId="site_1" locale="vi" redirectUri="https://blog.example.com/welcome" />;
```

```ts
import { mountPortal } from '@lumibase/portal';

mountPortal(document.getElementById('portal'), { url: 'https://cms.example.com', siteId: 'site_1' });
```

Trên trang landing, widget đọc `lumi_member_token`, xoá nó khỏi thanh địa chỉ, đổi nó lấy session và lưu session (trong bộ nhớ khi storage bị chặn). Thiếu option, landing URL hỏng hoặc thuộc tính `copy` hỏng thì không render gì hoặc quay về mặc định — widget không bao giờ ném lỗi vào trang chủ, và chuỗi từ server được đặt dưới dạng text, không bao giờ là HTML. Đổi giao diện bằng CSS custom property: `--lumi-portal-accent`, `--lumi-portal-accent-text`, `--lumi-portal-text`, `--lumi-portal-muted`, `--lumi-portal-border`, `--lumi-portal-bg`, `--lumi-portal-radius`, `--lumi-portal-font`. SDK có các lời gọi tương tự dưới dạng command (`requestMemberLink`, `verifyMemberLink`, `getMember`, `updateMember`, `switchMemberTier`, `leaveMembership`).

### Signup card block

**Portal → Install signup card block** (`POST /api/v1/members/signup-card/install`) thêm block template `signup_card`: `heading`, `description`, `placeholder`, `button_label` và `success_message` là field `translatable-text`, cùng `newsletters`, `collect_name` và `layout`. Copy được giải theo từng field: override của chính card cho locale → copy của site cho locale (`pt-BR`, rồi `pt`) → mặc định có sẵn cho locale (có sẵn tiếng Anh và tiếng Việt). Widget và `GET /api/v1/portal/signup-card?locale=` dùng chung một hàm (`resolveSignupCopy` trong `@lumibase/contracts/members`), nên một trang đã bản địa hoá không bao giờ hiện placeholder tiếng Anh viết cứng. Truyền data của card cho widget bằng `signupCardOverrides(data)`.

## Segment đã lưu

Một segment là một bộ lọc có tên; số lượng được tính ở mỗi lần đọc, nên nó thay đổi khi member đăng ký, đổi tier hoặc mở email — không có gì được materialize để có thể cũ đi. Studio làm mới số lượng mỗi 15 giây.

```json
{
  "match": "all",
  "conditions": [
    { "field": "status", "op": "in", "value": ["paid", "comped"] },
    { "field": "last_email_opened_at", "op": "older_than_days", "value": 60 },
    { "field": "newsletter", "op": "subscribed", "value": "weekly" }
  ]
}
```

| Field | Toán tử | Giá trị |
|---|---|---|
| `status` | `in`, `not_in` | danh sách `free` / `paid` / `comped` |
| `tier` | `in`, `not_in` | key của tier |
| `label` | `has`, `not_has` | một nhãn |
| `newsletter` | `subscribed`, `not_subscribed` | key của một newsletter |
| `source` | `in`, `not_in` | `portal` / `admin` / `import` / `api` |
| `email_verified` | `is` | boolean |
| `created_at`, `last_seen_at`, `last_email_opened_at` | `before`, `after` (ngày ISO); `within_days`, `older_than_days` (số ngày); `never` | |
| `email_count`, `email_opened_count` | `gte`, `lte`, `eq` | số nguyên |
| `email_open_rate` | `gte`, `lte` | phần trăm 0–100 (member chưa từng nhận email không khớp bên nào) |

`match: "any"` nối các điều kiện bằng OR. Điều kiện tier và newsletter chỉ được giải trên cùng site. Một segment là audience của newsletter (`segmentId` trên một lần gửi), là trigger của sequence (`trigger: "segment"`) và là bộ lọc danh sách member (`GET /api/v1/members?segmentId=`).

## Newsletter

Một newsletter là một danh sách (`audience: members`, hoặc `paid` chỉ cho paid và comped) với người gửi, layout tuỳ chọn và theo dõi mở / click phải bật mới có. Một **issue** là một item được gửi một lần:

```http
POST /api/v1/members/newsletters/:id/sends
{ "collection": "posts", "itemId": "p1", "segmentId": null, "publish": true,
  "compose": { "subjectField": "title", "bodyField": "content", "locale": "en" } }
```

- `publish: true` là **Publish & send**: item được publish trước, qua chính quyền của bạn, rồi mới được đọc và soạn. Body có thể là HTML (nội dung chủ động bị loại bỏ), text thường, một map translatable, hoặc một tài liệu rich text (render bằng serializer dùng chung).
- Cùng một item không gửi được hai lần với cùng newsletter (`409 ALREADY_SENT`).
- Audience là người đăng ký newsletter, thu hẹp theo segment được đóng băng lúc tạo. Member huỷ đăng ký giữa chừng sẽ bị bỏ qua.
- Gửi theo lô: request trả `202` và chạy những lô đầu; members tick tiếp tục phần còn lại dưới một lease, 100 member mỗi lô. Mỗi người nhận có một dòng `newsletter_deliveries` trước khi email được gửi đi, nên một lần thử lại không bao giờ gửi hai lần cho member đã nhận.
- Mỗi thư mang link huỷ đăng ký riêng của member trong body và các header `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). Mở link (`GET`) chỉ hiện một nút xác nhận, nên trình quét email và tính năng tải trước link không thể huỷ đăng ký ai; thay đổi chỉ xảy ra ở `POST` (nút bấm, hoặc one-click của nhà cung cấp hộp thư). Danh sách suppression của site được tôn trọng. `POST` idempotent: gửi lại một link đã được thực hiện không ghi thêm audit row và không phát event `member.unsubscribed`. Nó không bao giờ bị giới hạn theo IP client, vì nhà cung cấp hộp thư gửi one-click unsubscribe cho nhiều người nhận từ vài IP sau một lần gửi lớn; thay vào đó mỗi token được nhận tối đa 10 lần mỗi phút (vượt thì `429`), và body bị giới hạn 4 KB.
- Khi bật theo dõi, một pixel mở và redirect click có chữ ký ghi lại lần mở và lần click đầu tiên của mỗi member (`GET /api/v1/portal/email/o`, `/c`). Redirect click chỉ đi tới URL mà CMS đã ký — nó không phải open redirect.
- Địa chỉ người gửi phải nằm trên một sending domain đã xác minh (`409 SENDER_DOMAIN_UNVERIFIED`).

Biến template: `{{member.name}}`, `{{member.first_name}}`, `{{member.email}}`, `{{unsubscribe_url}}`, `{{post.title}}`, `{{newsletter.name}}`. Khi cả body lẫn layout đều không dùng `{{unsubscribe_url}}`, một link ở chân thư được thêm vào.

## Email sequence

Một sequence là danh sách bước có thứ tự (`delayMinutes` sau bước trước, tiêu đề, HTML) chạy cho từng member đã ghi danh. Có sẵn ba template ở dạng draft để xem lại trước khi kích hoạt:

| Template | Trigger | Các bước |
|---|---|---|
| `welcome` | `member.created` | ngay, +2 ngày, +5 ngày |
| `onboarding` | `member.tier_changed` sang paid / comped | ngay, +3 ngày |
| `win-back` | `segment` (ví dụ không mở email trong 60 ngày) | ngay, +7 ngày |

Trigger: `member.created` (tuỳ chọn chỉ một số status), `member.tier_changed` (tuỳ chọn một key tier), `segment` (member được ghi danh khi họ vào segment) và `manual`. Một member chỉ được ghi danh một lần mỗi sequence. Ghi danh dừng lại — không bước nào được gửi thêm — khi member huỷ đăng ký mọi thứ (Portal hoặc link một-click), bị suppress, hoặc bị xoá. Một bước gửi thất bại được thử lại có backoff (15 phút, 30 phút, 1 giờ …) và ghi danh dừng với `stopped_reason = 'send_failed'` sau 6 lần thất bại. Khi email hoặc `LUMIBASE_PUBLIC_URL` chưa được cấu hình, bước đến hạn chờ một giờ thay vì bị thử lại mỗi tick, và không tính là một lần thử. Mỗi tick lấy tối đa 50 bước đến hạn mỗi site, nên một site không thể chặn các site khác.

Sequence cũng làm việc với [Flows](./flows-automation.md): sự kiện member tới các flow kích hoạt theo sự kiện trên collection `lumibase_members` (action `create` / `update` / `delete`, payload `event` là `member.created` / `member.tier_changed` / `member.unsubscribed` / `member.deleted`), và operation `members:enroll` (`sequenceKey`, `memberId` mặc định là member của sự kiện) ghi danh sau khi flow đã rẽ nhánh.

## Sending domain tuỳ chỉnh

**Sending domains** (`/api/v1/email/sending-domains`) thiết lập một domain để gửi thư:

| Record | Host | Giá trị |
|---|---|---|
| SPF | `<domain>` | `v=spf1 a mx include:relay.mailchannels.net ~all` (MailChannels) hoặc include của nhà cung cấp SMTP của bạn |
| DKIM | `<selector>._domainkey.<domain>` | `v=DKIM1; k=rsa; p=<2048-bit key>` |
| DMARC | `_dmarc.<domain>` | `v=DMARC1; p=none; adkim=r; aspf=r` để bắt đầu |

Giá trị DKIM 2048-bit dài hơn một chuỗi TXT 255 byte, nên wizard cũng đưa sẵn bản đã tách thành các đoạn có dấu ngoặc kép. **Check DNS** tra cứu các record (DNS over HTTPS, nên chạy được trên cả hai runtime); domain là `verified` khi khoá DKIM và một record SPF đã được publish. Kiểm tra DMARC báo policy và **alignment**: mọi người gửi newsletter trên domain phải align với `d=<domain>` theo chế độ `adkim` của record (strict = đúng domain đó). Thư từ một domain đã xác minh được ký DKIM bằng khoá đang hoạt động của nó trên SMTP và trên MailChannels. Private key được niêm phong bằng key provider của deployment.

**Xoay khoá không gián đoạn.** Việc xoay đến hạn 180 ngày sau khi xác minh (hoặc khi bấm **Rotate DKIM**): một khoá mới được tạo dưới một selector mới và liệt kê cạnh khoá hiện tại; khi một lần kiểm tra đã thấy nó được publish hơn một giờ, việc ký chuyển sang nó, và selector cũ vẫn được liệt kê thêm 7 ngày để thư ký bằng nó vẫn xác minh được. Sau đó wizard đánh dấu record cũ là có thể xoá.

## Bình luận của người đọc

Bình luận trên item, dành cho member hoặc cho bất kỳ ai (#725). Tắt cho tới khi admin của site bật nó
ở **Audience → Comments** (hoặc `PUT /api/v1/comments/settings`) và liệt kê các collection được mở
bình luận.

| Setting | Giá trị |
|---|---|
| `access` | `members` (mọi member, mặc định), `paid` (member trả phí hoặc comped), `open` (bất kỳ ai, kèm tên) |
| `moderation` | `flagged` (mặc định: đăng luôn trừ khi bị sàng lọc gắn cờ), `all` (mọi bình luận chờ duyệt) |
| `collections` | Tên các collection được mở bình luận |
| `blockedTerms`, `maxLinks` | Luật sàng lọc |
| `editWindowMinutes` | Tác giả được sửa trong bao lâu (mặc định 15) |
| `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` | Giới hạn bình luận ẩn danh (mặc định 20, 200, 1.000; `0` = không giới hạn) |

**Ai thấy một luồng bình luận.** Mọi lời gọi của người đọc trước hết hỏi permission engine xem người
gọi có được đọc item không, giống `GET /items/:collection/:id`: member chỉ đọc được bình luận của bài
giới hạn theo tier nếu tier cho phép họ đọc bài đó, và người đọc ẩn danh là role `public` của site
(`404` với mọi thứ khác, `401` khi site không mở truy cập công khai).

**Sàng lọc chỉ giữ lại, không bao giờ quyết định.** Bình luận bị giữ chờ duyệt (`pending`) khi chứa
từ bị chặn, nhiều link hơn `maxLinks`, hoặc lặp lại bình luận của chính tác giả trong 24 giờ qua; ô
honeypot bị điền thì được trả lời như thành công nhưng không được lưu. Bình luận bị giữ chỉ tác giả
thấy cho tới khi staff duyệt. Bình luận ẩn danh lưu hash có salt của IP, không bao giờ lưu IP; bình
luận của member bị xoá cùng member.

**Bình luận ẩn danh bị giới hạn** (`access = 'open'`; member không bị tính). Trong một giờ, quá
`anonymousPerItemHourly` (mặc định 20) bình luận ẩn danh trên một item thì các bình luận tiếp theo
chờ duyệt (flag `burst`); quá `anonymousPerSiteHourly` (mặc định 200) trên site thì bị từ chối với
`429 RATE_LIMITED`; và khi `anonymousPendingCap` (mặc định 1.000) bình luận đang chờ duyệt, bình
luận ẩn danh lẽ ra phải chờ cũng bị từ chối như vậy. Admin của site đặt ba giá trị này trong cài đặt
bình luận (Studio hiện chúng khi ai cũng được bình luận); `0` là tắt giới hạn đó. Việc đếm và insert
một bình luận ẩn danh chạy trong một transaction dưới khoá theo site, nên các request đồng thời không
thể vượt giới hạn. Các giới hạn dùng chung cho mọi người đọc ẩn danh của site, nên một đợt flood có
thể giữ lại hoặc từ chối bình luận ẩn danh của mọi người tới một giờ (member không bị ảnh hưởng). Body bị giới hạn 64 KB ngay khi đang stream.

| Phương thức và đường dẫn | Ai | Mục đích |
|---|---|---|
| `GET /api/v1/portal/comments?collection=&item=` | Người đọc | Bình luận đã duyệt, kèm bình luận đang bị giữ của chính người đọc |
| `POST /api/v1/portal/comments` | Member; bất kỳ ai khi `open` | `{ collection, itemId, body, parentId?, name?, website? }`. Giới hạn tần suất theo IP |
| `PATCH` / `DELETE /api/v1/portal/comments/:id` | Tác giả | Sửa trong khung thời gian (sàng lọc lại), xoá |
| `GET /api/v1/comments?status=` | Admin của site | Hàng chờ kiểm duyệt kèm cờ sàng lọc và số đếm |
| `POST /api/v1/comments/moderate` | Admin của site | `{ ids, status }` |
| `GET` / `PUT /api/v1/comments/settings` | Admin của site | Setting |

`@lumibase/portal` hiển thị một luồng bình luận bằng `<lumi-comments api site collection item>` hoặc
`mountComments()`; nó dùng phiên member mà `<lumi-portal>` đã lưu.

## Fediverse (ActivityPub)

Site có thể đăng lên Mastodon và phần còn lại của Fediverse như một tài khoản, `@handle@host`
(#724). Bật ở **Audience → Fediverse** với:

- **public base URL**, origin https phục vụ site này (custom domain của nó): host đó phải chuyển
  `/.well-known/webfinger` và `/api/ap/*` về CMS;
- một **handle** và tên hiển thị;
- các **collection** cần đăng, mỗi cái có field tiêu đề, tóm tắt và nội dung, một URL template cho
  trang công khai của item (`https://blog.example.com/posts/{slug}`) và một **mode**: `summary`
  (mặc định) gửi tiêu đề, tóm tắt và link; `full` gửi thêm nội dung.

Fediverse không có khái niệm tier: chỉ dùng `full` cho collection công khai. Cặp khoá RSA của actor
được tạo khi bật; private key được niêm phong bằng key provider.

**Điều gì xảy ra.** Một máy chủ Fediverse tra `acct:handle@host` bằng WebFinger, lấy actor
(`/api/ap/actor`) và gửi một `Follow` có chữ ký tới `/api/ap/inbox`. Inbox chỉ xử lý request mà HTTP
Signature xác minh được bằng khoá của actor đã ký, và actor đó phải là `actor` của activity; follower
được lưu và một `Accept` có chữ ký được gửi lại. Mỗi phút (cron có leader lock trên Docker, minute
trigger trên Workers) các item đã publish của site trong những collection được liệt kê được so với
những gì đã gửi: item mới đi ra dưới dạng `Create` kèm một `Article`, item thay đổi là `Update`, item
bị gỡ hoặc xoá là `Delete`. Delivery có chữ ký, gửi một lần cho mỗi shared inbox, thử lại có backoff
tối đa 8 lần, và bỏ khi bị từ chối (4xx ngoài 408/429). Actor từ xa được lấy qua SSRF guard, chỉ https.

**Giới hạn chống lạm dụng.** Lấy khoá của người ký là request đi ra ngoài duy nhất của inbox, nên
nó đến sau cùng. Trước hết là các kiểm tra không cần mạng: cửa sổ `Date` (±5 phút), `Digest` so với
body, các header được ký (`(request-target) host date digest`), và một `keyId` https hợp lệ. Sau
đó inbox kiểm tra activity có làm gì không: một `Follow` tới actor này, một `Undo` hoặc `Delete`
từ một follower đang có. Mọi thứ khác nhận `202` mà không phải fetch, bất kể id trông thế nào.
Với phần còn lại, `keyId` phải cùng origin với `actor` của activity, và cả hai phải ở dạng chuẩn:
host DNS chữ thường, không có port mặc định, không có dấu chấm cuối và không phải IP literal, nên
mỗi actor chỉ có một cách viết. Một `Undo` hoặc `Delete` nêu tên một actor không follow site được
trả `202` ngay: không fetch, không tốn budget. Máy chủ Fediverse broadcast việc xoá tài khoản tới mọi
inbox mà chúng biết, nên đường này phải rẻ; chỉ giới hạn theo IP của inbox chặn nó. Một `Undo` hoặc
`Delete` nêu tên một follower thì được xác minh. Không xác minh được thì bị bỏ qua (`202`). Nếu budget
fetch đã hết, hoặc việc lấy khoá lỗi tạm thời (timeout, 5xx, 429), câu trả lời là `503` kèm
`Retry-After`, để máy chủ gửi thử lại và một lần unfollow thật không bị mất. Đánh đổi được chấp nhận:
vì chỉ nhánh follower mới fetch và có thể bị từ chối, một `Undo` hoặc `Delete` chưa xác minh có thể
tiết lộ một actor công khai nào đó có follow site hay không. Thông tin này ít nhạy cảm so với việc
unfollow chạy đúng.

Bản thân lần fetch có budget theo phút. Một request chưa xác minh được tính trước hết cho IP
client (30, IPv6 tính theo /64, khi biết IP), rồi cho site (120), cho toàn bộ deployment
(`LUMIBASE_AP_FETCH_GLOBAL`, mặc định 1.000) và cho cặp site với host từ xa
(`LUMIBASE_AP_FETCH_PER_HOST`, mặc định 300). Budget đầu tiên bị dùng hết sẽ từ chối (`503` kèm
`Retry-After` với một `Follow`), mà không tiêu các budget còn lại. 20 lần fetch đầu tiên mỗi phút
của một site luôn được nhận kể cả khi các site khác đã dùng hết budget toàn cục, nên lưu lượng của
một site không thể chặn các site khác. Public key của follower được ghim lại khi `Follow` của nó
được xác minh (lưu cùng key id). Một `Undo` hoặc `Delete` ký bằng key id đó được xác minh với khoá
đã ghim trước, không fetch và không tốn budget, nên người biết danh sách follower của một host không
thể tiêu hết budget mà một lần unfollow thật cần. Nếu không xác minh được (giả mạo, hoặc follower đã
đổi khoá), request bị tính như mọi request chưa xác minh, và khoá mới được fetch và kiểm tra theo
cách đó. Chỉ những follower được lưu trước khi có ghim khoá mới còn fetch từ budget "follower đã
biết" riêng (10 mỗi actor, 300 mỗi site và host); `Follow` tiếp theo của chúng sẽ ghim khoá. Một
request chỉ nêu tên một follower với key id khác bị tính như mọi request chưa xác minh.
Budget theo IP bị bỏ qua khi không biết IP client. Trên Node/Docker, IP là TCP socket peer, hoặc client
trong `X-Forwarded-For` khi peer đó có trong `LUMIBASE_TRUSTED_PROXIES`; chỉ không biết IP khi socket
không báo địa chỉ. Khi không biết IP, budget theo site,
cùng với budget toàn cục, giới hạn số lần fetch. Vì mỗi site giữ 20 lần fetch dành riêng, trường hợp xấu nhất trên toàn deployment là
budget toàn cục cộng 20 cho mỗi site đang hoạt động, mỗi phút. Khi rate limiter không khả dụng, fetch vẫn diễn ra trừ khi
`LUMIBASE_RATE_LIMIT_FAIL_CLOSED` là `true`. Lỗi fetch dứt khoát (404/410, tài liệu hỏng) được cache
5 phút, lỗi tạm thời (timeout, 5xx, 429) được cache 30 giây. Body (256 KB) và tài liệu actor (1 MB)
bị giới hạn ngay khi đang stream. `POST /api/ap/inbox` cũng bị giới hạn theo IP client
(`LUMIBASE_AP_INBOX_RATE_LIMIT`, mặc định 300 mỗi phút, bỏ qua khi không biết IP). Trên Docker, IP
client là TCP socket peer; đứng sau reverse proxy thì liệt kê proxy trong `LUMIBASE_TRUSTED_PROXIES`
để dùng client trong `X-Forwarded-For`, nếu không mọi client đều bị tính là IP của proxy.

`inbox` và `sharedInbox` của follower phải cùng origin với `id` của actor, như Mastodon,
GoToSocial, Pleroma và Misskey vẫn phục vụ. Actor có inbox ở nơi khác bị từ chối, shared inbox ở
nơi khác bị bỏ qua, nên không ai có thể trỏ delivery của site sang bên thứ ba. Một request đã xác
minh được ghi nhớ trong cửa sổ `Date`, nên request phát lại không được xử lý hai lần. Lặp lại cùng
id `Follow` không gửi `Accept` thứ hai; `Follow` với id mới của một follower hiện tại được trả lời
tối đa một `Accept` mỗi giờ. `Accept` chỉ nêu `Follow` mà không chép lại body của người gửi.
Follower bị giới hạn theo site (`LUMIBASE_AP_MAX_FOLLOWERS`, mặc định 20.000) và theo domain
(`LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST`, mặc định 1.000). Domain là registrable domain của host của
actor theo Public Suffix List, tính cả phần private (`tldts`): `a.b.farm.example` và
`x.farm.example` được đếm chung là `farm.example`, `x.example.co.uk` là `example.co.uk`, và mỗi
khách hàng của một hậu tố shared hosting có trong danh sách được đếm riêng (`alice.github.io`,
`bob.github.io`). Các hậu tố hosting không có trong danh sách, như `*.masto.host` hay
`*.wordpress.com`, vẫn được đếm là một domain. Giới hạn được kiểm tra và
follower được chèn dưới khoá theo site; domain được lưu trên dòng follower khi thêm, kèm phiên bản
của quy tắc đã tính ra nó. Các dòng theo quy tắc cũ (migration `0063` backfill bằng cả host, `0064`
và `0065` bằng cách lấy gần đúng hai nhãn) được ActivityPub tick tính lại theo quy tắc hiện tại, tối
đa 1.000 dòng mỗi site đang bật mỗi phút, nên chúng lại được đếm vào đúng domain. Vượt giới
hạn thì `Follow` nhận `429 FOLLOWER_LIMIT` kèm `Retry-After` (sáu giờ), mà máy chủ Fediverse sẽ
thử lại, chứ không phải một lời từ chối vĩnh viễn.

Các giá trị env là mặc định của deployment. Admin của site có thể đặt giới hạn theo domain riêng cho
site (`maxFollowersPerDomain`: để trống là dùng mặc định, `0` là không giới hạn) và liệt kê các
domain được miễn giới hạn này (`uncappedFollowerDomains`, ví dụ `mastodon.social` hay `masto.host`;
nhập host nào của domain cũng được và sẽ được lưu theo domain dùng để đếm) ở **Audience → Fediverse**
hoặc `PUT /api/v1/activitypub/settings`. Giới hạn theo site vẫn áp dụng cho domain được miễn. Mỗi
`Follow` bị một giới hạn từ chối được đếm trong cài đặt của site (`followerLimit`: số lần từ chối,
cùng thời điểm, domain của lần gần nhất và giới hạn theo site hay theo domain đã từ chối), và Studio
hiện thông báo khi số này khác 0. Đổi một trong hai cài đặt sẽ đặt lại bộ đếm.
`GET /api/v1/activitypub/settings` cũng trả về `deploymentFollowerCaps`, các mặc định đang áp dụng.

Một follower đã bị xoá thì không khôi phục được, vì máy chủ của nó vẫn tin là đang follow, nên tick
chỉ xoá khi có bằng chứng từ chính máy chủ đó. Mỗi dòng follower giữ lịch sử delivery: lần gửi
thành công gần nhất, và số lần thất bại liên tiếp cùng thời điểm của lần đầu và lần gần nhất. Chỉ
tính các câu trả lời mà remote cho biết inbox không còn (404, 410), hoặc 5xx cho tới khi hết số lần
thử. 429, 408, 3xx, hay 403/401/400 (có thể là WAF hoặc một chính sách tạm thời) không được tính.
Lỗi truyền tải không bao giờ được tính: DNS, đường ra mạng, SSRF guard, timeout, lỗi ký của chính
mình. Nguyên nhân phía local như ActivityPub bị tắt cũng không được tính, và một tick mà nhiều host
được thử (các host của cùng site) nhưng không host nào nhận gì cũng vậy. Một follower chỉ bị xoá khi:

- chưa từng nhận được delivery nào, `Follow` đã được ghi kèm key id, đã hơn một ngày tuổi, và có
  từ 5 lần thất bại liên tiếp trải dài ít nhất 3 ngày. Đây là kẻ giữ chỗ chưa từng nhận delivery.
  Các dòng có từ trước khi có lịch sử này không bao giờ đi theo đường này; migration `0064` đã điền
  lần delivery gần nhất của chúng từ nhật ký delivery.
- hoặc có từ 10 lần thất bại liên tiếp, lần đầu và lần gần nhất cách nhau ít nhất 7 ngày, và lần
  gần nhất nằm trong 2 ngày qua.

Delivery đã xong và activity `Accept` cũ hơn 30 ngày bị xoá. Một `Follow` được gửi lại sau khi lần
đầu lỗi trước khi `Accept` được ghi sẽ được chấp nhận ở lần đó.

Tick delivery trước hết lấy tối đa 10 delivery mỗi (site, host), rồi từ đó lấy tối đa 50 mỗi site,
luân phiên giữa các host, nên tồn đọng của một host không thể chiếm hết suất của site. Tick xử lý 4
host cùng lúc và dừng xử lý một host trong tick đó ngay ở lần timeout, 5xx hoặc 429 đầu tiên. Các
delivery còn lại của host đó chờ tick sau mà không bị tính một lần thử.

| Phương thức và đường dẫn | Mục đích |
|---|---|
| `GET /.well-known/webfinger?resource=acct:handle@host` | Khám phá |
| `GET /api/ap/actor`, `/api/ap/outbox`, `/api/ap/followers`, `/api/ap/objects/:collection/:id` | Actor, outbox, số follower, `Article` của một item |
| `POST /api/ap/inbox` | `Follow`, `Undo` (Follow) và `Delete` (actor) có chữ ký |
| `GET` / `PUT /api/v1/activitypub/settings`, `GET /api/v1/activitypub/followers`, `DELETE /api/v1/activitypub/followers/:id`, `POST /api/v1/activitypub/sync` | Admin của site |

Mọi endpoint công khai trả `404` cho tới khi site bật ActivityPub.

## Multi-tenancy

Mọi bảng mới có `site_id`, nằm trong danh sách RLS `site_isolation` và mọi query đều gắn với site; các sub-select của segment (tier, newsletter) lặp lại điều kiện site. Cô lập theo site: member, tier và policy của chúng, segment, newsletter, lần gửi, delivery, sequence, ghi danh, sending domain và khoá của chúng, token magic link, setting Portal, bình luận và setting của chúng, và actor, follower, object, outbox, delivery của ActivityPub. Dùng chung trong deployment: email transport, `JWT_SECRET` (ký link huỷ đăng ký và link theo dõi; mỗi token nêu site của nó và handler scope database handle về site đó) và key provider (private key DKIM được niêm phong với AAD nêu site, domain và selector). Members tick chạy trên system connection xuyên site và lấy `site_id` của mỗi đơn vị công việc từ dòng mà nó đã claim. Được kiểm bằng `members.db.integration.test.ts` và `members-routes.db.integration.test.ts` (hai site: cùng email và key tier trên cả hai, token magic link của site A bị từ chối ở site B, member site B không bao giờ nhận thư từ lần gửi của site A, link huỷ đăng ký được thực hiện trên đúng site của nó dù tới từ host nào).

## Cấu hình

| Biến | Dùng cho |
|---|---|
| `LUMIBASE_PUBLIC_URL` | Origin công khai của CMS cho link huỷ đăng ký và theo dõi. Lần gửi khởi từ Studio dùng origin của request nếu thiếu; sequence thì cần biến này. |
| `JWT_SECRET` | Ký token link của member (vốn đã bắt buộc). |
| `LUMIBASE_SMTP_URL` / MailChannels | Transport, như mọi email khác. |
| `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY`, `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` | Giới hạn magic link (link đăng nhập đầu tiên trong ngày của member có ngân sách riêng gấp 20 lần giới hạn theo giờ; mặc định 10 mỗi địa chỉ mỗi ngày, 500 mỗi site mỗi giờ; `0` = không giới hạn). |
| `LUMIBASE_AP_INBOX_RATE_LIMIT` | Số request vào inbox ActivityPub mỗi IP client mỗi phút (mặc định 300). |
| `LUMIBASE_AP_FETCH_PER_HOST`, `LUMIBASE_AP_FETCH_GLOBAL` | Số lần lấy actor ra ngoài cho request chưa xác minh mỗi host từ xa (mặc định 300) và cho toàn bộ deployment (mặc định 1.000) mỗi phút; `0` = không giới hạn. |
| `LUMIBASE_AP_MAX_FOLLOWERS`, `LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST` | Giới hạn follower mỗi site (mặc định 20.000) và mỗi domain, tính cả subdomain (mặc định 1.000; site có thể đặt mức riêng hoặc miễn cho một số domain); `0` = không giới hạn. |

Members tick chạy mỗi phút trên Docker (có leader lock) và trên minute trigger của Workers. ActivityPub tick (`runActivityPubTick`) cũng vậy; delivery của nó còn được claim bằng lease. Cả hai tick chia budget giữa các site: tối đa 5 lần gửi đang chạy mỗi site được chọn và tiến luân phiên theo site, mỗi lần một batch (lần gửi có bước bị lỗi chỉ đưa site của nó ra khỏi tick đó, không ảnh hưởng site khác), còn bước sequence và delivery ActivityPub được lấy theo hạn mức mỗi site.
