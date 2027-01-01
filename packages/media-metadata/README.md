# @lumibase/media-metadata

Read EXIF, IPTC and XMP from image bytes, and remove GPS location without
re-encoding the image. Works without LumiBase.

Pure byte parsing with no dependencies and no native code, so the same code
runs on Node, Cloudflare Workers, Deno and Bun. Every read is bounds-checked:
a truncated or hostile file yields less metadata, never an exception or an
unbounded loop.

```ts
import { extractMediaMetadata, hasGpsMetadata, stripGpsMetadata } from '@lumibase/media-metadata';

const meta = extractMediaMetadata(bytes); // null when the bytes are not a supported image
meta?.exif?.model;        // 'X-T5'
meta?.gps;                // { latitude, longitude, altitude }
meta?.summary.keywords;   // merged from IPTC and XMP

// Before publishing a user's photo:
const safe = hasGpsMetadata(bytes) ? stripGpsMetadata(bytes) : bytes;
```

## Supported containers

| Format | Read from |
|---|---|
| JPEG | APP1 Exif, APP1 XMP, APP13 IPTC-IIM |
| PNG | `eXIf`, `iTXt` XMP |
| WebP | `EXIF`, `XMP ` |
| TIFF | the file's own IFD |

## GPS stripping

`stripGpsMetadata(bytes)` returns a copy with every GPS position removed, or
the input itself (same reference) when there was nothing to strip. The file
keeps its length and structure: the GPS IFD is emptied and GPS properties
inside XMP packets are blanked with spaces. Orientation, copyright and every
other tag survive, so the image renders exactly as before. PNG chunk CRCs are
recomputed.

## API

| Export | Purpose |
|---|---|
| `extractMediaMetadata(bytes)` | `{ width, height, exif, gps, iptc, xmp, summary }` or `null` |
| `hasGpsMetadata(bytes)` | Whether EXIF or XMP carries a position |
| `stripGpsMetadata(bytes)` | Copy without GPS, same length |
| `detectImageFormat(bytes)` | `'jpeg' \| 'png' \| 'webp' \| 'tiff' \| null` |
| `parseXmp(xml)` | Parse an XMP packet on its own |
| `metadataSearchText(meta)` | Title, description, creator, credit, copyright and keywords as one lowercase string |

## License

Apache-2.0
