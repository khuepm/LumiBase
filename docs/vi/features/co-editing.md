---
sourceLang: en
version: 11
lastUpdated: 2026-12-23T18:49:44.554Z
translatedFrom: en
sourceHash: f63f304d9dbdfa80
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-23T18:49:44.554Z
codeVerifiedHash: f63f304d9dbdfa80
codeVerifiedClaims: 48
---

# Cùng chỉnh sửa field

Hai người có thể sửa cùng một field rich-text của cùng một item cùng lúc, và
thay đổi của cả hai đều được giữ lại. Văn bản được gộp ngay khi gõ, mỗi người
thấy con trỏ của người kia, và người bị mất kết nối vẫn gõ tiếp được; thay đổi
của họ được gộp lại khi kết nối lại. Đây là epic
[#854](https://github.com/khuepm/LumiBase/issues/854); thiết kế được ghi trong
[ADR: Item co-editing](../architecture/decisions/adr-854-item-co-editing.md).

Chỉ field có kiểu `richtext` được cùng chỉnh sửa. Mọi field khác vẫn lưu như
bình thường: `If-Match` theo version của item, và
[gộp bản nháp cũ](./editorial-ux.md) khi hai lần lưu chạy đua nhau.

## Bật tính năng

Cùng chỉnh sửa nằm sau [release flag](./release-flags.md) `co-editing`
(`apps/cms/src/modules/release-flags/registry.ts`). Flag ở stage `dark`, nên
mặc định tắt ở mọi nơi, và cần hai bước để bật:

1. Instance phát hành nó, qua release manifest có chữ ký hoặc, với instance tự
   host, biến môi trường `LUMIBASE_RELEASE_FLAGS=co-editing=on`.
2. Admin của site bật nó cho site (`siteToggle`; mặc định tắt):

```http
PUT /api/v1/release-flags/site
{ "flags": { "co-editing": true } }
```

Khi còn tắt cho một site, mọi route `/api/v1/coedit` trả `404`, như một route
không tồn tại, và Studio sửa field rich-text bằng cách lưu bình thường.
Settings key `coEditing` của các bản build trước của epic này không còn được
đọc.

## Cách hoạt động

Mỗi field được cùng chỉnh sửa là một tài liệu [Yjs](https://yjs.dev) riêng,
định danh theo collection, item, content version, field và locale
(`formatCoEditDocKey` trong `packages/contracts/src/coedit/doc-key.ts`). Một
tài liệu cho mỗi field giữ đơn vị sao chép trùng với đơn vị phân quyền: người
không được đọc một field sẽ không bao giờ nhận được bất kỳ phần lịch sử nào của
nó.

- **CMS là nơi quyết định.** Studio gửi thay đổi qua HTTP
  (`POST /api/v1/coedit/updates`). Một thay đổi được tính là đã lưu khi CMS đã
  ghi nó vào `lumibase_coedit_updates`, nên khởi động lại Durable Object hay
  process Node không bao giờ làm mất thay đổi đã được xác nhận. Hai runtime
  hoạt động giống nhau, vì phòng realtime không lưu gì.
- **Phòng realtime chỉ chuyển tiếp.** Sau khi lưu một update, CMS publish nó tới
  phòng của site, phòng chuyển nó tới những người khác đang sửa field đó. Con
  trỏ và vùng chọn (awareness của Yjs) chỉ đi qua socket
  (`apps/cms/src/realtime/coedit-relay.ts`, dùng chung cho `SiteRoom` và node hub
  của Docker).
- **Checkpoint ghi vào item.** Các update đang chờ được gộp vào
  `items.data[field]` cùng một revision liệt kê mọi người đóng góp trong
  `lumibase_revisions.contributors`. Checkpoint chạy khi có người bấm **Save**,
  khi một người rời item, 20 giây sau lần gõ cuối của một người, và ở server
  cùng với update kế tiếp khi update đang chờ cũ nhất đã quá 10 giây, khi có
  100 update đang chờ, hoặc khi các update đang chờ chiếm 256 KiB. Server không
  có bộ hẹn giờ: checkpoint là một thao tác ghi item chạy dưới danh nghĩa một
  người, qua quyền và các luật validation của họ, nên một tài liệu không ai sửa
  mà có update đang chờ cũ hơn một phút sẽ được checkpoint khi người kế tiếp có
  quyền sửa field mở nó. Validation chạy ở bước này, qua đường ghi item thông
  thường.
- **Kết nối lại là đồng bộ lại.** Client gửi state vector Yjs của mình tới
  `GET /api/v1/coedit/state` và chỉ nhận phần còn thiếu, rồi gửi lại những thay
  đổi CMS chưa xác nhận. Yjs áp dụng cả hai một cách idempotent, và update được
  gửi lại giữ nguyên id nên chỉ được lưu một lần.

Ánh xạ giữa `RichTextDocument` được lưu và tài liệu Yjs dùng đúng cách mã hoá
của extension Collaboration của TipTap (`y-prosemirror`), cài đặt trong
`packages/contracts/src/coedit/yjs-prosemirror.ts` và dùng chung cho CMS và
Studio.

Mọi bản sao, trong Studio và trong CMS, đều được tạo bằng `createCoEditDoc` từ
file đó. Hàm này tắt bước dọn định dạng mà Yjs chạy sau khi áp dụng một update
từ xa: bước đó xoá các dấu định dạng trông có vẻ thừa theo góc nhìn hiện tại
của bản sao, vốn phụ thuộc vào thứ tự các update tới, và các lần xoá đó là thao
tác cục bộ không bản sao nào khác nhận được. Nếu để bật, hai người cùng lúc
định dạng và xoá quanh cùng một đoạn văn bản có thể có các mark khác nhau.
Property test trong `packages/contracts/src/coedit/__tests__/coedit.test.ts`
kiểm tra rằng mọi bản sao hội tụ dù update tới theo thứ tự nào.

## Ai được cùng chỉnh sửa

- Người đã đăng nhập trong Studio. API key, phiên frontend và người gọi ẩn danh
  nhận `403`.
- Tham gia một field cần **quyền đọc field đó**, không bị che, trên item đó; mỗi
  update cần **quyền cập nhật**. Đây là cùng các kiểm tra mà REST API của item
  thực hiện (`PermissionService` và danh sách field được phép).
- Field có phân loại độ nhạy khác `none`, và field được mã hoá, không được cùng
  chỉnh sửa: tài liệu Yjs mang theo lịch sử của nó, thứ không thể che riêng cho
  từng người.
- Khi một field từng được cùng chỉnh sửa về sau được mã hoá hoặc được gán phân
  loại độ nhạy, các tài liệu cùng chỉnh sửa của nó (giá trị và lịch sử, lưu ở
  dạng rõ) bị xoá ngay trong request đó, cho mọi item
  (`apps/cms/src/services/coedit-purge.ts`), và lượt quét hằng giờ xoá những gì
  một đường khác còn để lại. Activity log ghi lại việc này (`coedit.purged`:
  bao nhiêu tài liệu và update chưa lưu, của ai). Người đang mở field nhận
  `NOT_COEDITABLE` và từ đó Studio lưu field cùng với item.
- Một giá trị đã lưu vượt giới hạn cấu trúc (hơn 20.000 phần tử và text node,
  hoặc lồng sâu quá 64 cấp; REST nhận nhiều hơn) cũng không được cùng chỉnh
  sửa: `GET /state` trả `409 NOT_COEDITABLE` và không tạo gì, và Studio sửa
  field đó bằng cách lưu bình thường trong khi các field rich-text khác của item
  vẫn được cùng chỉnh sửa.
- Phòng chỉ chuyển update của một field tới các phiên giữ **doc grant** của field
  đó: một token có chữ ký mà CMS cấp cùng mỗi lần `GET /state`, có hiệu lực 60
  giây và được Studio gia hạn khi field còn mở. Nếu một người mất quyền đọc,
  việc gia hạn bị từ chối và phòng ngừng gửi field cho họ trong vòng một phút
  đó. Thao tác ghi được kiểm tra ở mỗi request.
- Một thay đổi quyền không phải chờ hết phút đó. Mỗi thay đổi về role, policy,
  dòng quyền hay liên kết của chúng (`bumpPermissionVersion`) báo cho phòng;
  phòng yêu cầu mọi field đang mở gia hạn grant ngay (`doc.error` với
  `DOC_GRANT_RENEW`) và loại mọi thành viên không quay lại với grant mới trong
  10 giây (`REGRANT_GRACE_MS`). Người vừa mất quyền bị từ chối grant mới; những
  người khác gia hạn và không bỏ lỡ gì. Nếu tín hiệu bị mất (phòng khởi động
  lại, hoặc một replica Docker mất liên lạc với các replica khác), thời hạn một
  phút ở trên vẫn áp dụng.
- Một thao tác ghi bị từ chối (update, checkpoint hay reset trên field mà người
  đó không được cập nhật) không ảnh hưởng gì tới những người cùng chỉnh sửa
  khác và được ghi vào activity log (`coedit.denied`: ai, field nào, thao tác
  nào, không bao giờ ghi nội dung), tối đa 5 lần mỗi phút cho mỗi người và tài
  liệu.
- Mỗi grant chỉ dùng để tham gia một lần, và cho biết người giữ nó có được sửa
  field hay không. Chỉ khi đó phòng mới chuyển tiếp con trỏ (awareness) của họ.
  Phòng phân tích từng frame awareness và chỉ chuyển tiếp mục của chính người
  gửi, với tên và user id lấy từ grant, nên không ai có thể hiện tên của người
  khác hay di chuyển con trỏ của họ.
- Mở một field không tạo dữ liệu nào cho người chỉ được đọc nó: cho tới khi có
  người được sửa field tham gia, họ nhận giá trị đã lưu dưới dạng generation `0`
  và tải lại khi tài liệu đã tồn tại.

## Những bên ghi khác

| Bên ghi | Điều gì xảy ra |
|---|---|
| API client, import hoặc script | Thao tác ghi theo luật `If-Match` thông thường và không bao giờ được gộp vào tài liệu. Nếu nó thay field đang được cùng chỉnh sửa, tài liệu bắt đầu một **generation** mới, tạo từ giá trị đã lưu. |
| Agent (harness), tự động hoặc sau quyết định trong `ai_approvals` | Giống như trên: agent ghi qua `ItemService` với provenance của chính nó trên revision, không bao giờ qua `/coedit`, nơi từ chối API key và principal của agent. Không có cách nào vượt qua HITL bằng kênh realtime. |
| Release hoặc publish | Publish `items.data` như hiện tại, tức là checkpoint gần nhất. Thay đổi đang chờ không bị áp dụng dở dang, và phiên vẫn tiếp tục. |
| Content version | Một version là tài liệu riêng (key của version nằm trong id của tài liệu). Checkpoint ghi vào version, không ghi vào item. |

Khi tài liệu chuyển sang generation mới, CMS từ chối update của generation cũ
bằng `409 GENERATION_CHANGED`, và phòng gửi `doc.reset` cho mọi người đang sửa
field. Studio tải giá trị mới. Nếu người sửa có thay đổi mà giá trị mới không
chứa, Studio hiện các thay đổi đó và hỏi nên áp dụng lại hay giữ giá trị mới.
Không có gì được gộp vào một giá trị mà người sửa chưa từng thấy.

## Khi item từ chối các thay đổi

Mỗi update chỉ được kiểm tra những gì bảo vệ server: hình dạng, độ lồng, số
node và kích thước. Các luật của chính field (block, mark, cấp heading, tham
chiếu được phép, `maxLength`, `required`) do checkpoint kiểm tra, qua đường ghi
item thông thường. Một chỉnh sửa bên trong đoạn văn bản vốn đã vi phạm một luật
bị siết sau đó, một field bắt buộc bị xoá trống trong chốc lát, một block mà
field không cho phép: tất cả đều được nhận và giữ trong tài liệu dùng chung, và
checkpoint từ chối chúng sẽ nói lý do. Sửa lại nội dung thì checkpoint kế tiếp
lưu được tất cả.

Checkpoint có thể thất bại liên tục: field trống nhưng bắt buộc, bị ghim, một
luật quyền hoặc một hook từ chối thao tác ghi. Điều đó không chặn ai cả:

- Mỗi update có checkpoint thất bại đều báo điều đó (`checkpointError` trong
  response, kèm `contributors` của các thay đổi chưa lưu khi biết), và
  `GET /state` cũng vậy khi checkpoint mà nó thử chạy thất bại. Mỗi update còn
  cho biết item có đang chậm hơn tài liệu dùng chung hay không (`itemBehind`),
  như `GET /state` cho biết qua `pending.updates`; khi đó Studio hiện "Not saved
  to the item" kèm lý do thay cho "Saved", giữ nội dung đó trên màn hình nếu
  field bị thay, và yêu cầu checkpoint khi người sửa ngừng gõ hoặc rời đi.
- Các update đang chờ của một tài liệu bị giới hạn ở 300 và 1 MiB. Khi chạm
  ngưỡng, update kế tiếp được gộp vào bằng một checkpoint; nếu item vẫn từ chối,
  trạng thái cùng chỉnh sửa được **nén** về đúng nội dung hiện tại — trạng thái
  checkpoint, các update đang chờ và update mới trở thành một bản mới của tài
  liệu, dưới dạng generation mới. Item không bị ghi; mỗi người đóng góp còn lại
  một mục chờ rỗng, nên checkpoint thành công kế tiếp sẽ lưu tất cả và ghi tên
  mọi người. Người sửa tải lại, và không mất gì mà ai đó đã gõ.
- **Discard unsaved changes for everyone** (`POST /api/v1/coedit/reset`) bỏ đi
  những gì chưa từng được lưu vào item và bắt đầu một generation mới từ giá trị
  đã lưu. Khi tài liệu bị kẹt, người được sửa field làm được nếu toàn bộ thay
  đổi chưa lưu là của chính họ; bỏ thay đổi của người khác cần admin, và admin
  làm được bất cứ lúc nào. Mỗi lần reset được ghi vào activity log
  (`coedit.reset`: ai, field nào, bao nhiêu update, của ai). Văn bản chưa lưu
  của mỗi người sửa vẫn được giữ trên màn hình của họ, như sau khi field bị
  thay từ bên ngoài.

Tài liệu cũng không thể bị làm đầy rồi khoá lại:

- Một update chỉ được mang item của tối đa 8 client (mỗi người sửa ghi dưới một
  client).
- Trạng thái của tài liệu bị giới hạn ở 2 MiB. Một update làm nó vượt quá được
  gộp vào một lần nén về đúng nội dung (văn bản đã xoá, vẫn nằm trong trạng thái
  dưới dạng lịch sử, bị bỏ ở đó). Chỉ khi bản thân nội dung đã vượt giới hạn và
  update làm nó lớn hơn thì update mới bị từ chối (`413 TOO_LARGE`). Phép so
  sánh là nội dung với nội dung, nên một thao tác xoá vẫn được nhận kể cả trong
  một giá trị đã vượt giới hạn (lưu qua REST). Hai update tranh nhau phần chỗ
  cuối cùng không làm update thứ hai bị từ chối: nó cũng được nén vào, hoặc bị
  từ chối theo cùng quy tắc đó.
- Việc nén để nhận một update mà checkpoint không lưu được (item từ chối nó, khi
  chạm giới hạn kích thước hay số update đang chờ) chạy tối đa một lần mỗi
  60 giây cho mỗi tài liệu (`recoveryCompactEverySeconds`); một update tới sớm
  hơn nhận `429 RATE_LIMITED` kèm `Retry-After`, và Studio gửi lại nó sau khoảng
  chờ đó.
- Một checkpoint có trạng thái phình lớn hơn nhiều so với nội dung (trên 64 KiB
  và gấp 8 lần một bản mới) sẽ nén nó, tối đa một lần mỗi 10 phút cho mỗi tài
  liệu; khi vượt 75 % giới hạn kích thước, nó nén mỗi khi việc đó giải phóng
  được chỗ.
- Một lần ghi từ bên ngoài làm bỏ các update chưa lưu (generation mới) cũng
  được ghi vào activity log (`coedit.reseed`: bao nhiêu update và byte, kích
  thước trạng thái cùng chỉnh sửa bị bỏ, và của ai).

Lượng lịch sử chỉnh sửa mà một update để lại không bị phán xét. Người đang sửa
vốn đã có quyền cập nhật field và có thể thay nó qua API; điều CMS đảm bảo là
dung lượng lưu trữ và bộ nhớ của một tài liệu luôn bị chặn, văn bản đã được xác
nhận hay đã gõ của bất kỳ ai không bị bỏ mà không được giữ trên màn hình của họ,
một tài liệu không bao giờ cần admin để dùng lại được, và thao tác sửa thông
thường không bị từ chối. Việc một người sửa làm chậm những người cùng sửa trên
một tài liệu mà họ vốn được sửa là rủi ro được chấp nhận.

## Studio

- Field được cùng chỉnh sửa có một dòng trạng thái dưới editor: đã lưu, đang
  lưu, đã lưu nhưng cập nhật trực tiếp tạm dừng (socket đang kết nối lại),
  offline (thay đổi được giữ và sẽ đồng bộ), tạm dừng vì server yêu cầu
  chậm lại (gửi lại sau khoảng chờ nó đưa trong `Retry-After`), đã bị thay ở nơi
  khác, chưa lưu được vì item từ chối các thay đổi, quá lớn để cùng chỉnh sửa
  (được lưu cùng item), hoặc chưa lưu được.
- Gõ trong lúc chờ không làm khoảng chờ ngắn lại: thay đổi mới xếp hàng phía
  sau. Mỗi field có tối đa một request tới CMS đang chạy.
- Văn bản chưa lưu được giữ lại sau một lần bị thay hoặc bị từ chối được hiện
  kèm lý do; nếu field lại bị thay trước khi người sửa quyết định, mọi phiên bản
  đều được giữ, cũ nhất trước. Không có gì bị bỏ: khi có 10 phiên bản chưa quyết
  định, field ngừng nhận nhập liệu cho tới khi người sửa áp dụng hoặc bỏ một
  phiên bản.
- Con trỏ và vùng chọn của mỗi người khác hiện kèm tên và một màu. Con trỏ là
  một vạch mảnh và tên treo phía trên nó, ngoài dòng chữ, nên con trỏ của người
  khác không bao giờ đẩy đoạn văn bạn đang đọc. Đó là vị trí tương đối theo văn
  bản, nên nó vẫn ở đúng ký tự khi ai đó chèn chữ phía trước.
- Cùng chỉnh sửa cần kênh realtime, và Studio xử lý việc thiếu nó theo hai cách
  (`apps/studio/src/modules/content/coedit.tsx`):
  - **Kênh không bao giờ mở.** Nếu socket chưa mở sau 8 giây kể từ field cùng
    chỉnh sửa đầu tiên (`REALTIME_GRACE_MS`: proxy hoặc native host chặn
    WebSocket, CMS không có realtime hub), mọi field rich-text quay về cách lưu
    bình thường với optimistic lock (`If-Match` và bước gộp bản nháp cũ). Những
    gì đã gõ trong lúc đó nằm trong form, và một dòng dưới field cho biết cùng
    chỉnh sửa trực tiếp không khả dụng.
  - **Kênh rớt sau khi đã mở.** Field vẫn được cùng chỉnh sửa. Thay đổi của bạn
    vẫn được lưu khi bạn gõ, còn thay đổi của người khác được lấy qua HTTP mỗi
    5 giây cho tới khi socket trở lại; dòng trạng thái cho biết cập nhật trực
    tiếp đang tạm dừng. Khi mất mạng hoàn toàn, trạng thái là offline, và mọi
    thứ được gộp khi kết nối lại.
- Field cùng chỉnh sửa được miễn [soft lock](./editorial-ux.md): huy hiệu focus
  vẫn cho biết ai đang ở trong field, nhưng field không bao giờ thành chỉ-đọc vì
  người khác đang gõ, và gõ vào nó không lấy lock nào. Khi cùng chỉnh sửa đang
  hoạt động, banner "cũng đang làm việc trên item này" nói rằng các field
  rich-text được gộp và chỉ các field khác mới có thể ghi đè lên nhau.
- Trong native host desktop hoặc mobile không có gì khác: các lời gọi HTTP và
  realtime ticket đi qua `getApiClient()`, và địa chỉ socket lấy từ
  `getApiBaseUrl()` (`apps/studio/src/lib/coedit/socket.ts`). Webview không mở
  được socket sẽ dùng cơ chế dự phòng ở trên.
- **Save** lưu các field khác như trước và checkpoint các field cùng chỉnh sửa.
  Một checkpoint chỉ đổi field cùng chỉnh sửa không làm hiện banner "đã bị người
  khác thay đổi" cho các field còn lại.
- Undo và redo chỉ hoàn tác thay đổi của chính bạn.

## API

| Phương thức và đường dẫn | Mục đích |
|---|---|
| `GET /api/v1/coedit/state?doc=&sv=` | Tham gia hoặc đồng bộ lại: trạng thái tài liệu, hoặc chỉ phần mà client có state vector `sv` còn thiếu, kèm doc grant cho phòng. |
| `POST /api/v1/coedit/updates` | Lưu một update: `{ doc, generation, updateId, update }` (update Yjs dạng base64). Gửi lại với cùng `updateId` chỉ được lưu một lần và không được chuyển tiếp lần nữa. Gửi realtime session id trong `X-Lumi-Realtime-Session` để update của bạn không bị gửi ngược lại. |
| `POST /api/v1/coedit/checkpoint` | Gộp ngay các update đang chờ vào item (hoặc version). |
| `POST /api/v1/coedit/reset` | `{ doc }`. Bỏ các update đang chờ của một tài liệu bị kẹt mà toàn bộ thay đổi chưa lưu là của bạn (mọi tài liệu, với admin) và bắt đầu một generation mới từ giá trị đã lưu. Được ghi vào activity log. |

`GET /state` còn trả về `canEdit`, `pending` (`{ updates, bytes, overdue }`) và
`checkpointError` (`null`, hoặc `{ code, message }`). `POST /updates` trả về
`checkpointError` khi checkpoint mà nó kích hoạt thất bại; bản thân update vẫn
được lưu. Khi một update làm checkpoint tới hạn, `generation` nó trả về là
generation sau checkpoint đó, cao hơn khi checkpoint có nén.

`@lumibase/sdk` có một command có kiểu cho mỗi route (`getCoEditState`,
`postCoEditUpdate`, `checkpointCoEdit`, `resetCoEdit` trong
`packages/sdk/src/rest/coedit.ts`), và `coEditErrorCode(err)` đọc mã lỗi có
kiểu của một lời gọi bị từ chối; `LumiError.retryAfter` mang `Retry-After`.
Studio dùng chúng.

Lỗi: `400 NOT_COEDITABLE` (không phải field rich-text, có locale, field nhạy
cảm hoặc được mã hoá), `409 NOT_COEDITABLE` (giá trị đã lưu vượt giới hạn cấu
trúc), `403 FORBIDDEN`, `404 NOT_FOUND`,
`409 GENERATION_CHANGED` (kèm `generation` mới), `409 CHECKPOINT_CONFLICT`
(item thay đổi trong lúc checkpoint; thử lại), `409 CHECKPOINT_REFUSED` (item
từ chối thao tác ghi: bị ghim, một luật quyền, một hook),
`409 RESET_NOT_ALLOWED`, `413 TOO_LARGE` (riêng nội dung đã vượt giới hạn kích
thước), `400 INVALID_UPDATE` (update không giải mã được, thêm bất cứ thứ gì ngoài
nội dung của field, mang item của quá nhiều client, hoặc làm tài liệu lồng sâu
quá giới hạn), `422 VALIDATION` (validation của item ở checkpoint, hoặc tài liệu
không chuyển được thành rich text), `429 RATE_LIMITED` (kèm `Retry-After`: quá
nhiều update, hoặc một lần nén khôi phục chưa tới một phút sau lần trước).

Frame realtime, trên socket studio sẵn có:

| Chiều | Frame |
|---|---|
| Client → phòng | `{ type: 'doc.join', doc, grant }` (gửi lại với grant mới để gia hạn), `{ type: 'doc.leave', doc }`, `{ type: 'doc.awareness', doc, update }` |
| Phòng → client | `doc.joined`, `doc.left`, `doc.update` (`{ doc, generation, update }`), `doc.reset` (`{ doc, generation }`), `doc.awareness`, `doc.error` (`DOC_FORBIDDEN`, `DOC_GRANT_EXPIRED`, `DOC_GRANT_RENEW`, `DOC_NOT_JOINED`, `DOC_LIMIT`, `DOC_INVALID`, `DOC_READ_ONLY`, `DOC_INVALID_AWARENESS`) |

Bản thân socket chỉ mở được bằng realtime ticket (`typ: "realtime"`, từ
`POST /api/v1/realtime/ticket`); doc grant hay bất kỳ token nào khác được ký
bằng cùng secret đều bị từ chối.

## Giới hạn

`COEDIT_LIMITS` trong `packages/contracts/src/coedit/limits.ts`:

| Giới hạn | Giá trị |
|---|---|
| Một update | 256 KiB, item của tối đa 8 client |
| Một tài liệu (trạng thái đã mã hoá) | 2 MiB |
| Độ lồng element / số element và text node | 64 mức / 20.000 |
| Update đang chờ mỗi tài liệu | 300 và 1 MiB (checkpoint đến hạn ở 100 hoặc 256 KiB) |
| Update mỗi người trên mỗi tài liệu | 300 mỗi phút |
| Field mở trên mỗi kết nối | 32 |
| Kết nối mỗi tài liệu / mỗi người trên mỗi tài liệu | 64 / 8 |
| Frame awareness / trạng thái của nó | 4.096 ký tự base64 / 2 KiB |
| Nén | trạng thái trên 64 KiB và gấp 8 lần một bản mới (một lần mỗi 10 phút), trên 75 % giới hạn kích thước, hoặc để nhận một update khi chạm giới hạn kích thước hay số update đang chờ (một lần mỗi 60 giây khi item từ chối checkpoint) |
| Giữ tài liệu không hoạt động | 30 ngày (`COEDIT_IDLE_RETENTION_DAYS`) |

Mỗi request giải mã checkpoint gần nhất của tài liệu cùng các update đang chờ.
Với các ngưỡng này, đó là tối đa khoảng 3 MiB Yjs đã mã hoá, khoảng 60 MB bộ nhớ
trong trường hợp xấu nhất đã đo (nhiều item một ký tự không gộp được), vẫn còn
chỗ trong một isolate Workers 128 MB.

- **Giá trị rich-text đa ngôn ngữ** (field `json` chứa `{ locale: document }`)
  chưa được cùng chỉnh sửa; id của tài liệu đã có sẵn locale cho lúc đó.
- **Nhiều replica Docker**: update đã lưu, việc chuyển sang generation mới và
  tín hiệu đổi quyền tới được người đang sửa trên mọi replica qua transport
  realtime (Redis, hoặc Postgres `LISTEN/NOTIFY`; xem
  [Nhiều replica Docker](./websockets-realtime.md#nhiều-replica-docker)).
  Hai thứ chỉ nằm trong một replica:
  - Con trỏ và vùng chọn chỉ được chuyển giữa những người kết nối tới cùng một
    replica. Người ở hai replica khác nhau thấy văn bản của nhau, nhưng không
    thấy con trỏ của nhau.
  - Giới hạn số kết nối cho mỗi tài liệu trong bảng ở trên được từng replica
    đếm riêng.

  Khi không có transport (`LUMIBASE_REALTIME_TRANSPORT=memory`, hoặc không có
  Redis lẫn URL database), hay khi transport đang ngừng hoạt động, update từ
  replica khác không tới ngay. Chúng vẫn được lưu, và Studio lấy về khi gia hạn
  doc grant, khoảng 45 giây một lần.
- **Phòng Studio chia theo region** nhận sự kiện item và frame cùng chỉnh sửa
  theo cùng một cách: qua phòng của site.

## Dữ liệu

| Bảng | Chứa |
|---|---|
| `lumibase_coedit_documents` | Một dòng cho mỗi field được cùng chỉnh sửa: trạng thái Yjs ở checkpoint gần nhất, `generation` của nó, và hash của giá trị mà checkpoint đó đã lưu. |
| `lumibase_coedit_updates` | Các update đã được xác nhận kể từ checkpoint đó, kèm `update_id` và tác giả. Bị xoá khi một checkpoint gộp chúng vào. |

Cả hai bảng có `site_id` và nằm dưới policy RLS `site_isolation`. Migration
`0074_coedit_documents` cũng thêm `lumibase_revisions.contributors`.

Một lượt quét mỗi giờ (`apps/cms/src/services/coedit-retention.ts`; Docker ở
phút :29 dưới leader lock, Workers từ Cron Trigger mỗi giờ) xử lý các tài liệu
không hoạt động trong 30 ngày (không checkpoint, không nén, không update):

- Tài liệu có content version hoặc field không còn, hoặc có item đang ở thùng
  rác mà không có gì đang chờ, bị xoá. Các update đang chờ bị bỏ theo cách đó
  được ghi vào activity log (`coedit.expired`).
- Tài liệu không có gì đang chờ mà trạng thái trên 64 KiB được seed lại từ giá
  trị đã lưu thành một generation mới, bỏ đi lịch sử Yjs của nó. Dòng vẫn được
  giữ, nên generation của nó không bao giờ lùi lại.

Update đang chờ của một tài liệu còn sống không bao giờ bị bỏ: chúng chờ người
sửa kế tiếp, và checkpoint của người đó lưu chúng.

Kiểm chứng bằng `apps/cms/src/services/__tests__/coedit-service.db.integration.test.ts`,
`apps/cms/src/services/__tests__/coedit-retention.db.integration.test.ts`,
`apps/cms/src/routes/__tests__/coedit.db.integration.test.ts` và, với hai
người tham gia có quyền khác nhau,
`apps/cms/src/routes/__tests__/coedit-permissions.db.integration.test.ts` trên PostgreSQL,
và đầu-cuối, với hai trình duyệt cùng gõ vào một field của một CMS thật (gộp,
vị trí con trỏ của người khác, 10 giây offline, và dự phòng khi không có
WebSocket), bằng `apps/studio/e2e/coedit.e2e.mjs` (`pnpm -F @lumibase/studio test:e2e:coedit`
với một CMS chạy với `LUMIBASE_RELEASE_FLAGS=co-editing=on`; đặt
`COEDIT_E2E_CMS` là URL của nó).
