---
version: 10
sourceLang: en
lastUpdated: 2026-11-29T10:10:27.642Z
contentHash: 391f03fa0f3fe5c7
codeVerified: 2026-11-29T10:10:27.642Z
codeVerifiedHash: 391f03fa0f3fe5c7
codeVerifiedClaims: 58
---

# Digital Asset Management

The files module (`/api/v1/files`, **Studio → Files & Media**) is a digital
asset library: folders you can rearrange, bulk upload, replace-in-place with
undo, duplicate detection, "where used" with a safe delete, embedded metadata
(EXIF / IPTC / XMP) that is searchable, optional GPS stripping, optional
malware scanning, and one media picker shared by fields and extensions.

Tracking: epic #670 (D01–D08). Code: `apps/cms/src/routes/files.ts`,
`apps/cms/src/services/files/`, `apps/cms/src/modules/malware-scan/`,
`apps/studio/src/modules/files/`.

## Folders and folder permissions (D01)

- `GET /api/v1/files/folders/tree` returns the nested tree. Every node has an
  id `path` (`/root/child/`), a `namePath` (`Marketing/2026`) and its `depth`.
- `PATCH /api/v1/files/folders/:id` renames (`name`) and/or moves (`parent`) a
  folder. A move into the folder itself or one of its sub-folders is refused
  with `409 FOLDER_CYCLE`.
- `DELETE /api/v1/files/folders/:id` deletes only an **empty** folder.
  Otherwise it answers `409 FOLDER_NOT_EMPTY` with the counts.
- Moving or renaming a file (`PATCH /api/v1/files/:id` with `folder` or
  `filenameDownload`) never changes its id or storage key. URLs and references
  keep working, so no redirect map is needed.
- In Studio, drag files (or a selection) onto a folder in the sidebar to move
  them, and drag a folder onto another folder to re-parent it.

**Folder-scoped access.** Site admins have full access. Other members need a
policy permission on the `files` collection (`read`, `create`, `update`,
`delete`). The permission's rule is evaluated against each file, using these
fields:

| Field | Value |
|---|---|
| `folder` | folder id, or `null` at the root |
| `folder_path` | `/a/b/c/` (the folder's id chain), or `/` at the root |
| `uploaded_by` | uploader user id |
| `mime` | MIME type |
| `id` | file id |

```json
{ "folder_path": { "_starts_with": "/<folderId>/" } }
```

That rule grants a whole subtree. The trailing slash makes `/ab/` never match
`/a/`. Files outside the rule answer `404` (not `403`), and moving a file
out of the granted subtree is refused. Folder management and the DAM
settings stay site-admin only. A principal without any `files` grant is
refused exactly as before.

## Bulk upload (D02)

Drop many files (or pick them) anywhere on the library page. The queue
uploads **three at a time** and shows progress per file. Network and server
errors are retried twice with backoff. A file the upload guard rejects
(4xx) fails at once and is reported on its own row with the reason. The
whole batch lands in the folder that was open when you dropped it. The
panel offers **Retry failed** and **Clear finished**. Progress updates are
coalesced, so 100 files do not freeze the UI.

After the upload, select files and use **Edit metadata** to set alt text,
caption, credit and tags in one go. The API call is
`POST /api/v1/files/bulk { ids, folder?, metadata? }`. Files the caller may
not touch are listed in `meta.skipped`, and the rest are applied.

## Replace in place (D03)

```
PUT /api/v1/files/:id/content?filename=new-name.jpg
Content-Type: image/jpeg
If-Match: "v3"            # optional — 409 VERSION_CONFLICT when stale
<raw bytes>
```

- The id, **storage key**, folder and every reference stay the same, and
  `version` goes up by one. The Studio `file` field stores the storage key,
  so the key is deliberately kept.
- The previous bytes are copied to `sites/<site>/file-versions/<id>/v<n>` and
  recorded in `lumibase_file_versions` for `versionRetentionDays` (default
  30). `GET /api/v1/files/:id/versions` lists them, and
  `POST /api/v1/files/:id/versions/:versionId/restore` brings one back.
  A restore is itself a replace, so history is never rewritten. Expired
  versions are pruned with their objects.
- After a replace, the edge copies of the file are purged (cache tag
  `file:<site>:<id>`). Every collection whose items reference the file has its
  cache tag invalidated and its ISR revalidation targets notified. Pages that
  embed the file invalidate the deliver tag. Image transforms are computed on
  request from the current bytes and keyed by its version, so they regenerate
  lazily.
- The replace body passes the same upload guard as every other upload surface
  (size, MIME allowlist, magic bytes, polyglot scan). See
  [upload security](../security/upload-security.md).

**Delivery by id.** `GET /api/v1/files/:id/content` serves the current bytes,
using the same `files:read` permission. The bytes are authorization-bound, so
every response is `private` (a browser may cache it, a shared cache or CDN may
not). The default response is revalidating
(`private, max-age=300, must-revalidate`). A URL pinned with `?v=<version>` is
`immutable` for a year: a replace bumps the version, so a pinned URL can
never serve stale bytes. Responses carry `ETag`, `Cache-Tag` and
`X-Lumi-File-Version`.

## Duplicates, where used, and safe delete (D06)

- On registration (`POST /api/v1/files`) the CMS reads the stored object back
  (objects up to 64 MiB), records its SHA-256 in `content_hash`, and returns
  same-content files in `meta.duplicates`. Studio hashes each file in the
  browser **before** uploading it (`GET /api/v1/files/duplicates?hash=`). On
  a match the queue pauses that file and asks: **Skip** or **Upload anyway**.
- `GET /api/v1/files/:id/usage` lists the items (collection, id, status and
  the top-level fields) and pages that contain the file id or storage key.
- `DELETE /api/v1/files/:id` on a referenced file answers
  `409 FILE_IN_USE`, with the references in `errors[0].details.usage`. The
  site's `deletePolicy` decides what happens next. `confirm` (the default)
  deletes when the request is repeated with `?confirm=true`. `block` never
  deletes a referenced file. A delete removes the row, the stored object and
  every archived version.

References are found by a literal substring match on the JSON. This can
over-report (a text field that merely mentions the key) but never misses a
verbatim reference, which is the safe bias in front of a delete.

## Embedded metadata (D05)

EXIF (camera, lens, exposure, orientation, artist, copyright), GPS, IPTC-IIM
(headline, caption, keywords, by-line, credit, source, copyright, city,
country) and XMP (`dc:title`, `dc:description`, `dc:creator`, `dc:subject`,
`dc:rights`, `photoshop:Credit`) are extracted from JPEG, PNG, WebP and TIFF
on registration and on every replace. The results go to
`files.metadata.embedded`. A merged `summary` (IPTC wins over XMP, which wins
over EXIF) and a lowercase `searchText` feed the library search:
`GET /api/v1/files?search=sunrise` matches IPTC keywords, credit and copyright.
Editorial keys you set yourself (`alt`, `caption`, `tags`, …) are never
overwritten. The parser is pure TypeScript with bounded reads, so it runs on
both runtimes.

**Strip GPS on public delivery.** With `stripGpsOnPublic: true`, the bytes
served by `GET /api/v1/files/:id/content` have their GPS removed. The GPS IFD
is emptied and the XMP `exif:GPS*` properties are blanked. The file keeps its
length and structure, and orientation and copyright survive. The stored
original is untouched, so editors still see the position in the details
panel. Image transforms already drop GPS: Sharp strips metadata by default,
and Cloudflare Image Resizing keeps only copyright by default.

## Media picker (D08)

One picker serves the media library, the built-in `file` / `files` fields
("Choose from library"), the rich-text (`wysiwyg`) and `markdown` editors
("Insert from library") and UI extensions:

```ts
import { getStudioHost } from '@lumibase/extension-sdk';

const assets = await getStudioHost()?.openMediaPicker({
  multiple: true,
  max: 5,
  initiallySelected: ['<fileId or storage key>'],
  allowedMimeTypes: ['image/*'],
  folder: '<folderId>',        // scope; includeSubfolders defaults to true
  kind: 'image',               // initial type chip: image | video | audio | document
  search: 'logo',              // pre-filled search
});
// → PickedAsset[] | null (cancelled)
```

Each `PickedAsset` carries the file row plus `url`, the version-pinned
delivery URL (`…/api/v1/files/<id>/content?v=<version>`), and `alt` when
the file has alt text. Embed `url` in content: it is immutable for that
version, and "where used" finds the reference by the file id. Readers need
`files:read` (grant it to the `public` role for a public site).

The type chips (All types / Images / Video / Audio / Documents) only show
kinds that `allowedMimeTypes` permits, and a chip never widens it. Picking
`Images` under `allowedMimeTypes: ['image/png', 'application/pdf']` filters by
`image/png`. The rich-text editor inserts images as `<img src alt width
height>` and other files as links, at the caret. The markdown editor inserts
`![alt](url)` / `[name](url)` at the caret, and its preview renders images.

Filtering is server-side. `GET /api/v1/files` takes `folder` (`root` for
files outside any folder), `subfolders=true`, `search`, `mime`
(comma-separated, exact or `type/*`), `ids`, `limit` (≤ 1000) and `offset`.
It returns `meta.total`. Inside Studio code, use the `useMediaPicker()` hook.

## Malware scanning (D07)

Off by default. When a site enables `scan.enabled`, every new or replaced
binary starts as `scanStatus: pending`. A background scan (`waitUntil` on
Workers, a detached task on Node) sends the bytes to the deployment's scanner
and records `clean`, `infected` or `error`. `GET /api/v1/files/:id/content`
serves only `skipped` and `clean` files. Anything else answers
`423 FILE_SCAN_PENDING` / `423 FILE_QUARANTINED`. Verdicts are written to the
audit log (`file_quarantined`, `file_scan_clean`, `file_scan_error`).
`scan.onError` decides the outcome when the scanner is down. The default,
`quarantine`, fails closed; `allow` marks the file clean. A site admin can
re-run a scan with `POST /api/v1/files/:id/scan`.

The scanner is a **deployment** setting, never a tenant one:

| Variable | Meaning |
|---|---|
| `CLAMD_HOST` | clamd host for the native adapter (Docker only) |
| `CLAMD_PORT` | clamd port (default `3310`) |
| `MALWARE_SCAN_URL` | HTTP endpoint that accepts a multipart upload |
| `MALWARE_SCAN_TOKEN` | optional bearer token |
| `MALWARE_SCAN_FIELD` | multipart field name (default `file`) |

There are two adapters. When both are configured, clamd wins.

- **clamd (Docker).** The native ClamAV daemon is reached over TCP with
  `zINSTREAM`. The Docker runtime provides the socket client
  (`runtime.clamd`) when `CLAMD_HOST` is set, so business logic never imports
  `node:net`. `stream: OK` is clean, `stream: <signature> FOUND` is infected,
  and an `ERROR` reply or an unreachable daemon follows `scan.onError`.
- **HTTP (both runtimes).** Any REST scanner. The adapter parses the common
  ClamAV REST response shapes as well as a generic `{ infected, viruses }`.
  This is the adapter on Cloudflare, which has no clamd TCP: point it at any
  HTTPS scanning service.

Docker: `docker compose -f docker/docker-compose.yml --profile malware-scan up -d`
starts clamd (`clamav`) and a REST front (`clamav-rest`). Set either
`CLAMD_HOST=clamav` (native, preferred) or
`MALWARE_SCAN_URL=http://clamav-rest:3000/api/v1/scan` with
`MALWARE_SCAN_FIELD=FILES`.

**Pending-scan sweeper.** A scan that never finished leaves its file
`pending`, which is never served. This happens when the process dies
mid-scan, or when the scan saw the file replaced and dropped its stale
verdict. Every five minutes, a sweep re-scans files that have been `pending`
for more than ten minutes, at most 50 per pass, oldest first. It runs as a
leader-locked cron on Docker and from the five-minute Cron Trigger on
Workers. Each verdict is written under the file's version, so overlapping
passes settle a file once. Verdicts are audited on the file's site with
`sweep: true`. A site that has since switched scanning off is left alone:
its pending files stay unserved until an admin re-scans them or turns
scanning back on. The lookup uses the partial index `files_pending_scan_idx`.

## Resumable uploads (TUS, D04)

Large files can be uploaded with the [TUS 1.0](https://tus.io/protocols/resumable-upload)
protocol (core, `creation`, `termination`, `expiration`) at
`/api/v1/files/tus`. A dropped connection or a page reload no longer
restarts the upload from zero: the client asks the server how many bytes
it holds (`HEAD`) and continues from there. Any TUS client works; the
Studio media library switches to it automatically for files of 32 MiB and
more (`apps/studio/src/modules/files/tus-client.ts`, 16 MiB chunks, the
upload URL kept in `localStorage` so a reload resumes).

1. `POST /api/v1/files/tus` with `Upload-Length` and `Upload-Metadata`
   (`filename`, `filetype`, optional `folder`, `alt`). The upload guard checks
   the declaration exactly like a direct upload: public roles are refused,
   the size cap, MIME allowlist, filename hygiene and extension ↔ MIME
   apply. `files:create` and the folder placement rule are checked too.
   The answer is `201` with `Location` and `Upload-Expires`.
2. `PATCH <Location>` with `Upload-Offset` and an
   `application/offset+octet-stream` body. A chunk is committed **all or
   nothing**: if storage fails the answer is `503` and the offset does not
   move. A wrong offset answers `409 OFFSET_MISMATCH` with the stored
   offset. The first chunk is sniffed against the declared type.
3. The chunk that reaches `Upload-Length` completes the upload. Permission
   and placement are **checked again** (a revoked user's upload is
   discarded), the assembled file gets the polyglot scan, the file row is
   created, metadata is extracted and the malware scan is scheduled exactly
   as for a direct upload. The response carries `X-Lumi-File-Id`.
4. `DELETE <Location>` terminates an upload and drops its stored parts.

**How it runs on both runtimes.** Bytes go straight into a multipart upload
on R2 (Workers) or S3/MinIO (Docker) through the runtime's `MultipartStorage`
port (`packages/runtime/src/interfaces/storage.ts`), so no runtime holds the
whole file in memory. Multipart parts must be the same size, so the server
cuts the stream into 8 MiB parts and keeps the remainder in a small tail
object until the next chunk arrives. Progress lives in the
`lumibase_upload_sessions` table. Each `PATCH` takes a short lease with a
conditional update, so two concurrent writers cannot both append; a lease
left by a crashed request expires after five minutes.

**Ownership and expiry.** Only the creator (or a site admin) can see or write
an upload; anyone else gets `404`. An upload expires 24 hours after its last
committed chunk (`410` afterwards). An hourly sweep, `upload-expiry`, aborts
expired multipart uploads and deletes their tail objects (Docker leader-locked
cron and the Workers hourly cron).
## Video pipeline (#871)

Videos cannot be transcoded in a Worker, so the CMS hands them to an
external **video provider** behind a port
(`apps/cms/src/modules/video/provider.ts`). Two adapters ship:
**Cloudflare Stream** and **Mux**. Both speak plain HTTP, so the pipeline
runs the same on Workers and Docker. Business logic never names a provider.

Off by default. When a site enables `video.enabled` and the deployment has a
provider, every new or replaced `video/*` file gets a row in
`lumibase_video_assets` and moves through these states:

| State | Meaning |
|---|---|
| `uploaded` | queued; waits for the malware scan (#707) to mark the file servable |
| `processing` | submitted; the provider is building the renditions, HLS manifest and poster |
| `ready` | playable; duration and dimensions are copied onto the file (`duration` in seconds, `width`, `height`) |
| `failed` | the provider rejected it, five submissions failed, or it took longer than 24 hours |

1. **Submit.** After the upload response (`waitUntil` on Workers, a detached
   task on Node), the CMS sends the provider a short-lived signed URL,
   `GET /api/v1/video/source/<token>`. The token names the site, file and
   version and expires after six hours, and its key is derived from
   `JWT_SECRET`. The provider pulls the original from it. A file that is
   still being scanned is submitted once the scan comes back clean.
2. **Webhook.** The provider calls `POST /api/v1/video/webhook/<provider>`.
   The signature is checked against the deployment's webhook secret, with a
   five-minute replay window. The site, file and version come from the
   passthrough the CMS attached at submit time. An event for an older version
   or another asset is ignored.
3. **Sweep.** Every five minutes (Docker leader-locked cron, Workers
   five-minute trigger), `video-sweep`:
   - submits queued rows, including retryable failures (up to five attempts);
   - polls processing rows whose webhook never came;
   - re-queues a submit interrupted mid-flight;
   - fails anything processing for more than 24 hours.

A replace re-queues the file and deletes the previous provider asset.
Deleting the file deletes its provider asset too.

**Endpoints.**

- `GET /api/v1/files/:id/video` returns the state (`meta.enabled`,
  `meta.providerConfigured`).
- `POST /api/v1/files/:id/video/retry` (files `update`) re-submits a failed or
  queued video.
- `GET /api/v1/files/:id/video/playback` returns `{ hls, poster, expiresAt }`
  for a ready video. With `video.signedPlayback` (the default) both URLs are
  signed by the provider and expire after `video.playbackTtlSeconds`: the same
  short-lived-URL model as signed transforms. The response is
  `Cache-Control: private, no-store`. It answers `409 VIDEO_NOT_READY` until
  the current version is ready.

The provider is a **deployment** setting:

| Variable | Meaning |
|---|---|
| `VIDEO_PROVIDER` | `cloudflare-stream` or `mux`; unset = no transcoding |
| `LUMIBASE_PUBLIC_URL` | public origin the provider pulls sources from; the sweep cannot submit without it |
| `CF_STREAM_ACCOUNT_ID`, `CF_STREAM_API_TOKEN` | Stream API access |
| `CF_STREAM_WEBHOOK_SECRET` | secret returned when the account webhook was registered |
| `CF_STREAM_CUSTOMER_DOMAIN` | playback host, e.g. `customer-<code>.cloudflarestream.com` |
| `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` | Mux API access token |
| `MUX_WEBHOOK_SECRET` | Mux webhook signing secret |
| `MUX_SIGNING_KEY_ID`, `MUX_SIGNING_KEY_PRIVATE` | signing key for signed playback (the base64 key Mux hands out, or a PEM) |

Point the provider's webhook at
`<LUMIBASE_PUBLIC_URL>/api/v1/video/webhook/cloudflare-stream` or
`…/webhook/mux`.

**In Studio.** The asset drawer of a video file shows:

- the processing state, polled while the provider works;
- the error and a **Retry processing** button when processing failed;
- a preview player once the video is ready.

The player runs HLS through hls.js, loaded lazily. Studio's CSP allows only
`'self'` and `blob:` for media and images, so the poster and the WebVTT tracks
are fetched first and played from `blob:` URLs. The tracks go through the SDK,
which carries the session. Where Media Source is missing (older iOS webviews
in the desktop/mobile shell) the player falls back to native HLS.

## Captions and subtitles (#871)

A caption or subtitle track is a WebVTT file in the library, linked to a
video for one locale. The track stays an ordinary asset: its own folder
permissions, versions and replace in place, so fixing a typo in a subtitle
keeps every link. Upload it like any file. `text/vtt` (`.vtt`) is in the
upload catalogue but off by default, so enable it under
**Settings → Uploads**. The upload guard requires the `WEBVTT` signature, so
an HTML or SVG document cannot pass as captions.

- `GET /api/v1/files/:id/captions` lists the tracks of a video (files `read`).
  Each track carries what an HTML `<track>` element needs: `kind`, `locale`
  (`srclang`), `label`, `isDefault` and `src`, a version-pinned, immutable
  `GET /api/v1/files/<caption>/content?v=<n>` URL. A track whose caption file
  the caller cannot see is listed with `src: null`.
- `POST /api/v1/files/:id/captions` attaches a track (files `update` on the
  video), with body `{ captionFileId, locale, kind?, label?, isDefault? }`:
  - `kind` is `subtitles` (default), `captions`, `descriptions` or `chapters`;
  - the video must be `video/*` (`422 NOT_A_VIDEO`);
  - the track must be a `text/vtt` file the caller can see
    (`415 CAPTION_NOT_VTT`, `404 CAPTION_FILE_NOT_FOUND`);
  - the locale must be one of the site's locales
    (`422 LOCALE_NOT_ENABLED`);
  - there is one track per video, locale and kind (`409 CAPTION_EXISTS`).
- `PATCH /api/v1/files/:id/captions/:captionId` changes `captionFileId`,
  `locale`, `kind`, `label` or `isDefault`. There is at most one default per
  video and kind, so setting one clears the others.
- `DELETE /api/v1/files/:id/captions/:captionId` detaches the track. The
  WebVTT file stays in the library. Deleting either file removes the link.

In Studio, the **Captions & subtitles** section of a video's drawer lists the
tracks, toggles the default, removes a track, and adds one from a WebVTT file
picked in the media library with a language (the site's locales), a kind and
an optional label.

## Settings

`GET /api/v1/files/settings` returns the settings, and
`PUT /api/v1/files/settings` updates them (site admin, partial). They are
stored in `settings` under the key `files.dam`:

| Key | Default | |
|---|---|---|
| `deletePolicy` | `confirm` | `confirm` or `block` for referenced files |
| `versionRetentionDays` | `30` | `0` keeps no history |
| `stripGpsOnPublic` | `false` | strip GPS from delivered bytes |
| `extractMetadata` | `true` | EXIF/IPTC/XMP extraction |
| `scan.enabled` | `false` | malware scanning |
| `scan.onError` | `quarantine` | `quarantine` or `allow` |
| `video.enabled` | `false` | video pipeline |
| `video.signedPlayback` | `true` | provider-signed, expiring playback URLs |
| `video.playbackTtlSeconds` | `3600` | playback URL lifetime (60–86400) |

## Multi-tenancy

- **Isolated per site:** `lumibase_files`, `lumibase_folders`,
  `lumibase_file_versions`, `lumibase_upload_sessions`,
  `lumibase_file_captions` and `lumibase_video_assets` all carry `site_id`
  and are in the RLS
  `site_isolation` list. Every repository query is filtered by `site_id`
  (`DrizzleFileRepository`). Archived binaries live under `sites/<site>/…`.
  Cache tags (`file:<site>:<id>`) and the `files.dam` setting are per site.
  Duplicate lookups and "where used" only search the caller's site.
- **Shared across the deployment:** the scanner endpoint (`MALWARE_SCAN_*`)
  and the video provider account (`VIDEO_PROVIDER`, `CF_STREAM_*`, `MUX_*`).
  They are operator-controlled service identities, not tenant data, and a
  tenant can only switch scanning or video on for its own site. Provider
  webhooks carry the site in a signed passthrough; the webhook and source
  routes query only that site's rows.
- **How it is verified:** `apps/cms/src/routes/__tests__/files-dam.test.ts`
  runs two sites side by side. Site A cannot read, replace or delete site B's
  file (404, nothing written), and duplicate lookups never return the other
  site's file with the same hash.

## Not done yet

- TUS `Upload-Defer-Length` (size unknown at creation) answers `501`, and the
  `concatenation` extension is not offered.
