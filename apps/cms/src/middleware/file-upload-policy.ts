import type { MiddlewareHandler } from 'hono';
import {
  extensionMatchesMime,
  isMimeAllowed,
  normalizeMimeType,
  resolveMaxBytes,
  resolveMimeAllowlist,
  storageKeyBasename,
  validateUploadFilename,
  validateUploadStorageKey,
  type UploadFilenameIssue,
} from '@lumibase/contracts/schemas';
import type { AppEnv, AuthPrincipal } from '../env';
import { resolveUploadPolicy } from '../services/upload-policy-service';
import { siteIdFromUploadToken } from '../services/files/upload-token';
import {
  compareDeclaredMime,
  detectPolyglot,
  imageHasEmbeddedActivePayload,
} from '../services/upload-security/content-sniff';
import { svgSanitizerFindsActiveContent } from '../services/upload-security/svg-sanitizer';
import { declarationFrom, parseNonNegativeInt, parseUploadMetadata } from '../services/files/tus/protocol';
import { auditSecurityGuardDenied } from './security-audit';

/**
 * Enforce storage safety at the upload boundary. Every path that can create
 * file metadata or push raw object bytes into storage is checked here BEFORE
 * the route handler runs, so the guarantee holds no matter what the route
 * handler does. Four surfaces are covered:
 *
 *   - `POST /api/v1/files`            — metadata creation (JSON body)
 *   - `PUT  /api/v1/files/upload/:key`— signed raw-byte upload (JWT-authorized)
 *   - `PUT  /api/v1/files/:id/content`— in-place replace of a file's bytes (#703)
 *   - `POST /api/v1/files/tus`        — resumable upload creation (TUS, #704): the
 *                                       declaration (Upload-Length, filename, type)
 *   - `PATCH /api/v1/files/tus/:id`   — resumable upload chunk: public block here;
 *                                       the route sniffs the bytes against the
 *                                       session's declared type (first chunk and
 *                                       the assembled file)
 *   - `POST /api/v1/media/:key`       — raw-byte media upload (RBAC-authorized)
 *
 * Adding a new byte-accepting upload route without wiring it in here is caught
 * by the `upload-surface-coverage` regression test, which asserts this guard
 * matches every known upload path.
 */
export const withFileUploadPolicy = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const path = c.req.path;
  const method = c.req.method.toUpperCase();
  const surface = classifyUploadSurface(path, method);
  if (!surface) return next();

  const { isMetadataCreate, isSignedUpload, isMediaUpload, isReplaceUpload, isResumableCreate, isResumablePatch } = surface;
  if (isResumableCreate || isResumablePatch) return guardResumable(c, next, isResumableCreate);
  // Raw-byte surfaces carry the file itself in the request body.
  const isRawUpload = isSignedUpload || isMediaUpload || isReplaceUpload;

  const auth = safeGetAuth(c);
  // Public callers may never create upload metadata nor push raw media bytes.
  // Signed uploads are deliberately excluded: `withAuth` skips
  // `/api/v1/files/upload/*`, so `auth` is undefined by design there and
  // authorization is proven by the signed JWT the route handler verifies —
  // applying the public block would reject every legitimate signed upload.
  if ((isMetadataCreate || isMediaUpload || isReplaceUpload) && isPublicUploadPrincipal(auth)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
      path,
      method,
      reason: isMediaUpload ? 'public_media_upload' : isReplaceUpload ? 'public_replace_upload' : 'public_metadata_create',
      roles: auth?.roles ?? [],
      principalType: auth?.type ?? 'user',
    });
    return c.json(
      { errors: [{ code: 'PUBLIC_UPLOAD_FORBIDDEN', message: 'Public role is not allowed to upload files.' }] },
      403,
    );
  }

  // Effective policy: per-site DB config → env override → default. Resolution
  // is fail-safe (falls back to env/default if the DB/cache are unavailable),
  // so the guard keeps working even when mounted without a DB context.
  // The signed upload path carries no tenant context (it is exempt from
  // `withTenant`); the site is the one its token was issued for (#993), so the
  // issuing site's own policy applies instead of the env default.
  const policySiteId = isSignedUpload
    ? await siteIdFromUploadToken(c.req.query('token'), c.env as Partial<AppEnv['Bindings']> | undefined)
    : safeGet(c, 'siteId');
  const policy = await resolveUploadPolicy({
    db: safeGet(c, 'db'),
    cache: safeGet(c, 'runtime')?.cache,
    siteId: policySiteId ?? undefined,
    env: c.env as Partial<AppEnv['Bindings']> | undefined,
  });
  const maxBytes = policy.maxBytes;
  const allowedMimes = policy.allowedMimeTypes;

  const contentLength = parseContentLength(c.req.header('content-length'));
  if (contentLength !== null && contentLength > maxBytes) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
      path,
      method,
      reason: 'content_length_exceeded',
      contentLength,
      maxBytes,
    });
    return c.json(
      {
        errors: [
          {
            code: 'UPLOAD_TOO_LARGE',
            message: `Upload exceeds the configured ${maxBytes} byte limit.`,
          },
        ],
      },
      413,
    );
  }

  const metadata = isMetadataCreate
    ? await peekMetadata(c.req.raw.clone() as Parameters<typeof peekMetadata>[0])
    : null;
  const mime = metadata?.mime ?? c.req.header('content-type') ?? 'application/octet-stream';
  if (!isFileUploadMimeAllowed(mime, allowedMimes)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
      path,
      method,
      reason: 'mime_forbidden',
      mime,
      allowedMimes,
    });
    return c.json(
      { errors: [{ code: 'UPLOAD_MIME_FORBIDDEN', message: `MIME type "${mime}" is not allowed.` }] },
      415,
    );
  }

  const normalizedMime = normalizeMime(mime);

  // Filename hygiene (#740): NUL / control bytes, RTL-override spoofing, path
  // traversal and dangerous inner extensions (`shell.php.png`) are refused
  // before the extension ↔ MIME comparison, which only sees the last suffix.
  // The replace surface's last path segment is the literal `content`, so its
  // name comes from the optional `?filename=` (the new download name). Without
  // one there is no name to check; the content sniffing below still runs.
  // A storage key (the signed upload's `:key`, `filenameDisk`) is a path
  // (`sites/<id>/files/…`, #993): its `/` separators are expected, so it is
  // checked as a key — no `..`, `\`, control or bidi character anywhere — and
  // its basename as the filename.
  const replaceName = isReplaceUpload ? c.req.query('filename') : undefined;
  const signedKey = isSignedUpload ? decodePathSegment(path.split('/').pop() ?? '') : undefined;
  const candidates: Array<{ value: string; check: (value: string) => UploadFilenameIssue | null }> = [];
  const asName = (value: string | undefined) => {
    if (typeof value === 'string') candidates.push({ value, check: validateUploadFilename });
  };
  const asKey = (value: string | undefined) => {
    if (typeof value === 'string') candidates.push({ value, check: validateUploadStorageKey });
  };
  if (isMetadataCreate) {
    asName(metadata?.filenameDownload);
    asKey(metadata?.filenameDisk);
  } else if (isReplaceUpload) {
    asName(replaceName);
  } else if (isSignedUpload) {
    asKey(signedKey);
  } else if (isMediaUpload) {
    asName(decodePathSegment(path.split('/').pop() ?? ''));
  }
  for (const { value, check } of candidates) {
    const issue = check(value);
    if (issue) {
      await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
        path,
        method,
        reason: 'unsafe_filename',
        issue,
      });
      return c.json(
        { errors: [{ code: 'UPLOAD_UNSAFE_FILENAME', message: `File name is not allowed (${issue}).` }] },
        400,
      );
    }
  }

  const diskName = metadata?.filenameDisk !== undefined ? storageKeyBasename(metadata.filenameDisk) : undefined;
  const rawName = signedKey !== undefined ? storageKeyBasename(signedKey) : isRawUpload ? candidates[0]?.value : undefined;
  const fileName = metadata?.filenameDownload ?? diskName ?? rawName;
  if (fileName && !isFileExtensionCompatibleWithMime(fileName, normalizedMime)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
      path,
      method,
      reason: 'extension_mime_mismatch',
      fileName,
      mime: normalizedMime,
    });
    return c.json(
      { errors: [{ code: 'UPLOAD_EXTENSION_MISMATCH', message: `File extension does not match MIME type "${normalizedMime}".` }] },
      415,
    );
  }

  // Raw-byte surfaces are the only place the actual file is present, so the
  // deepest checks (true size + content sniffing + polyglot scan) live here.
  // The signed `PUT /files/upload/:key` path is the presigned upload: its bytes
  // still stream through the CMS, so it is validated here too — nothing
  // reaches storage without passing this block.
  if (isRawUpload) {
    const bytes = new Uint8Array(
      await (c.req.raw.clone() as Request).arrayBuffer(),
    );

    // Enforce the REAL body size, not the client-declared Content-Length. A
    // request that omits or understates Content-Length cannot slip past the cap.
    if (bytes.length > maxBytes) {
      await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
        path,
        method,
        reason: 'body_bytes_exceeded',
        byteLength: bytes.length,
        maxBytes,
      });
      return c.json(
        {
          errors: [
            { code: 'UPLOAD_TOO_LARGE', message: `Upload exceeds the configured ${maxBytes} byte limit.` },
          ],
        },
        413,
      );
    }

    if (!isFileContentCompatibleWithBytes(bytes, normalizedMime)) {
      // Give unsafe SVGs (script / event-handler / external-entity payloads) a
      // distinct code so operators can tell "image with a shell in it" apart
      // from a plain type mismatch.
      const verdict = compareDeclaredMime(bytes, normalizedMime);
      const unsafeSvg = normalizedMime === 'image/svg+xml' && verdict.kind === 'svg';
      await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
        path,
        method,
        reason: unsafeSvg ? 'unsafe_svg' : verdict.ok ? 'content_mime_mismatch' : verdict.reason,
        mime: normalizedMime,
        sniffed: verdict.kind,
      });
      return c.json(
        {
          errors: [
            unsafeSvg
              ? { code: 'UPLOAD_UNSAFE_SVG', message: 'SVG contains script or active content and is not allowed.' }
              : { code: 'UPLOAD_CONTENT_MISMATCH', message: `File content does not match MIME type "${normalizedMime}".` },
          ],
        },
        415,
      );
    }

    // Polyglot defense: a file can have valid magic bytes AND carry a second
    // format — an appended JAR/ZIP (GIFAR), an HTML/PHP opening, a PDF header,
    // trailing data after PNG IEND, or a PDF with JavaScript/launch actions.
    // The prefix magic-byte check above cannot see that. Runs before the
    // storage write on both runtimes.
    const polyglot = normalizedMime ? await detectPolyglot(bytes, normalizedMime) : null;
    if (polyglot) {
      await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
        path,
        method,
        reason: polyglot === 'embedded_payload' ? 'embedded_payload' : `polyglot_${polyglot}`,
        mime: normalizedMime,
      });
      return c.json(
        {
          errors: [
            polyglot === 'pdf_active_content'
              ? { code: 'UPLOAD_ACTIVE_PDF', message: 'PDF contains JavaScript or launch actions and is not allowed.' }
              : {
                  code: 'UPLOAD_EMBEDDED_PAYLOAD',
                  message: 'File contains an embedded script, archive or second file format and is not allowed.',
                },
          ],
        },
        415,
      );
    }
  }

  return next();
};

/** Decode one percent-encoded path segment; on malformed escapes keep it raw. */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Single source of truth for which requests are upload surfaces. Kept as a pure
 * function so the coverage regression test can enumerate the exact set the
 * guard protects (and fail if a new byte-accepting route is added without being
 * classified here).
 */
export function classifyUploadSurface(
  path: string,
  method: string,
): UploadSurface | null {
  const upper = method.toUpperCase();
  const isMetadataCreate = path === '/api/v1/files' && upper === 'POST';
  const isSignedUpload = path.startsWith('/api/v1/files/upload/') && upper === 'PUT';
  const isMediaUpload = path.startsWith('/api/v1/media/') && upper === 'POST';
  // `upload` is the signed-upload prefix, never a file id.
  const isReplaceUpload =
    !isSignedUpload && /^\/api\/v1\/files\/[^/]+\/content\/?$/.test(path) && upper === 'PUT';
  const isResumableCreate = /^\/api\/v1\/files\/tus\/?$/.test(path) && upper === 'POST';
  const isResumablePatch = /^\/api\/v1\/files\/tus\/[^/]+\/?$/.test(path) && upper === 'PATCH';
  if (!isMetadataCreate && !isSignedUpload && !isMediaUpload && !isReplaceUpload && !isResumableCreate && !isResumablePatch) {
    return null;
  }
  return { isMetadataCreate, isSignedUpload, isMediaUpload, isReplaceUpload, isResumableCreate, isResumablePatch };
}

export interface UploadSurface {
  isMetadataCreate: boolean;
  isSignedUpload: boolean;
  isMediaUpload: boolean;
  isReplaceUpload: boolean;
  isResumableCreate: boolean;
  isResumablePatch: boolean;
}

/**
 * TUS surfaces (#704). Creation carries no bytes, so the policy is applied to
 * the declaration: total size (`Upload-Length`) against the cap, the declared
 * type against the allowlist, the file name, and extension ↔ MIME. A chunk
 * (PATCH) only gets the public block here: its bytes are checked by the route
 * against the declared type, which lives on the session.
 */
async function guardResumable(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  next: () => Promise<void>,
  isCreate: boolean,
): Promise<Response | void> {
  const path = c.req.path;
  const method = c.req.method.toUpperCase();
  const auth = safeGetAuth(c);
  if (isPublicUploadPrincipal(auth)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', {
      path,
      method,
      reason: 'public_resumable_upload',
      roles: auth?.roles ?? [],
      principalType: auth?.type ?? 'user',
    });
    return c.json({ errors: [{ code: 'PUBLIC_UPLOAD_FORBIDDEN', message: 'Public role is not allowed to upload files.' }] }, 403);
  }
  if (!isCreate) return next();

  const policy = await resolveUploadPolicy({
    db: safeGet(c, 'db'),
    cache: safeGet(c, 'runtime')?.cache,
    siteId: safeGet(c, 'siteId'),
    env: c.env as Partial<AppEnv['Bindings']> | undefined,
  });
  const length = parseNonNegativeInt(c.req.header('upload-length'));
  if (length !== null && length > policy.maxBytes) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', { path, method, reason: 'content_length_exceeded', contentLength: length, maxBytes: policy.maxBytes });
    return c.json(
      { errors: [{ code: 'UPLOAD_TOO_LARGE', message: `Upload exceeds the configured ${policy.maxBytes} byte limit.` }] },
      413,
    );
  }
  const meta = parseUploadMetadata(c.req.header('upload-metadata'));
  const decl = meta ? declarationFrom(meta) : null;
  // A missing/garbled declaration is the route's 400; nothing to check here.
  if (!decl) return next();
  if (!isFileUploadMimeAllowed(decl.mime, policy.allowedMimeTypes)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', { path, method, reason: 'mime_forbidden', mime: decl.mime, allowedMimes: policy.allowedMimeTypes });
    return c.json({ errors: [{ code: 'UPLOAD_MIME_FORBIDDEN', message: `MIME type "${decl.mime}" is not allowed.` }] }, 415);
  }
  const issue = validateUploadFilename(decl.filename);
  if (issue) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', { path, method, reason: 'unsafe_filename', issue });
    return c.json({ errors: [{ code: 'UPLOAD_UNSAFE_FILENAME', message: `File name is not allowed (${issue}).` }] }, 400);
  }
  const mime = normalizeMime(decl.mime);
  if (!isFileExtensionCompatibleWithMime(decl.filename, mime)) {
    await auditSecurityGuardDenied(c, 'file_upload_policy_denied', { path, method, reason: 'extension_mime_mismatch', fileName: decl.filename, mime });
    return c.json(
      { errors: [{ code: 'UPLOAD_EXTENSION_MISMATCH', message: `File extension does not match MIME type "${mime}".` }] },
      415,
    );
  }
  return next();
}

export function isPublicUploadPrincipal(auth: AuthPrincipal | undefined): boolean {
  if (!auth) return true;
  if (auth.type === 'api_key') return false;
  const roles = auth.roles ?? [];
  return roles.length === 0 || roles.some((role) => role === 'public' || role === '$public');
}

// These thin wrappers preserve the middleware's historical helper API while
// delegating to the shared upload-policy module — the single source of truth
// shared with the Studio client so the server allowlist and the client file
// picker cannot drift.
export function resolveFileUploadMaxBytes(raw: string | undefined): number {
  return resolveMaxBytes(raw);
}

/**
 * Parses an allowlist string only. The allowlist the guard enforces comes from
 * `resolveUploadPolicy`, which also holds an env override to the upload type
 * catalogue (`catalogueBoundMimeAllowlist`, #993).
 */
export function resolveFileUploadMimeAllowlist(raw: string | undefined): string[] {
  return resolveMimeAllowlist(raw);
}

export function isFileUploadMimeAllowed(
  mime: string | undefined,
  allowlist = resolveMimeAllowlist(undefined),
): boolean {
  return isMimeAllowed(mime, allowlist);
}

export function isFileExtensionCompatibleWithMime(fileName: string, mime: string | undefined): boolean {
  return extensionMatchesMime(fileName, mime);
}

export async function isFileContentCompatibleWithMime(request: Request, mime: string | undefined): Promise<boolean> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  return isFileContentCompatibleWithBytes(bytes, mime);
}

/**
 * Synchronous content sniffing over already-read bytes. Verifies that the
 * payload's magic bytes match the declared MIME type, rejects anything carrying
 * an executable signature, and rejects SVGs that embed script / active content
 * (the classic "image that is really a shell/XSS payload"). This is a
 * best-effort structural check at the edge — it is NOT a malware scanner and
 * does not re-encode the file; see `services/upload-security/serve-policy.ts`
 * (inline allow-list, `nosniff`, sandbox CSP) and `routes/media.ts` (SVG
 * re-sanitised on the way out) for the layers that contain anything this
 * misses. Polyglot checks (`detectPolyglot`) run separately in the guard.
 */
export function isFileContentCompatibleWithBytes(bytes: Uint8Array, mime: string | undefined): boolean {
  const verdict = compareDeclaredMime(bytes, mime);
  if (!verdict.ok) return false;
  // An SVG must look like an SVG AND carry no active content. This is the
  // check that stops an "image" from smuggling a script payload.
  if (mime === 'image/svg+xml') return !svgHasActiveContent(bytes);
  return true;
}

function safeGetAuth(c: Parameters<MiddlewareHandler<AppEnv>>[0]): AuthPrincipal | undefined {
  return safeGet(c, 'auth');
}

// `c.get` can throw in some test harnesses when a variable was never set;
// callers here treat "unset" as "unavailable", not an error.
function safeGet<K extends keyof AppEnv['Variables']>(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  key: K,
): AppEnv['Variables'][K] | undefined {
  try {
    return c.get(key);
  } catch {
    return undefined;
  }
}

function parseContentLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function peekMetadata(request: Request): Promise<{ mime: string; filenameDisk?: string; filenameDownload?: string }> {
  try {
    const body = (await request.json()) as { filenameDisk?: unknown; filenameDownload?: unknown; mime?: unknown };
    return {
      mime: typeof body.mime === 'string' ? body.mime : 'application/octet-stream',
      filenameDisk: typeof body.filenameDisk === 'string' ? body.filenameDisk : undefined,
      filenameDownload: typeof body.filenameDownload === 'string' ? body.filenameDownload : undefined,
    };
  } catch {
    return { mime: 'application/octet-stream' };
  }
}

function normalizeMime(mime: string | undefined): string | undefined {
  return normalizeMimeType(mime);
}

/**
 * Detect script / active content in an SVG. SVG is XML and browsers will
 * execute `<script>`, inline `on*=` event handlers, `javascript:` URLs, and
 * nested browsing contexts when an SVG is rendered as a top-level document —
 * so an attacker can dress a script payload up as an "image". Two layers, OR'd:
 * the clear-danger token scan below, and the structural sanitiser
 * (`services/upload-security/svg-sanitizer.ts`), which also catches
 * entity-obfuscated `javascript:` values, XHTML-namespace content, `<set>`
 * retargeting `href`, and `<?xml-stylesheet?>`. The full (already size-capped)
 * document is scanned so a payload cannot hide past a fixed prefix.
 * Intentionally conservative: a false positive rejects an unusual-but-benign
 * SVG rather than let an executable one through.
 */
export function svgHasActiveContent(bytes: Uint8Array): boolean {
  const source = decodeUtf8(bytes);
  const text = source.toLowerCase();
  return (
    text.includes('<script') ||
    text.includes('javascript:') ||
    text.includes('<foreignobject') || // hosts arbitrary HTML (incl. scripts)
    text.includes('<iframe') ||
    text.includes('<embed') ||
    text.includes('<!entity') || // XXE via entity declarations
    text.includes('<!doctype') || // DOCTYPE is what enables entity declarations
    /\son[a-z]+\s*=/.test(text) || // inline event handlers: onload=, onclick=, ...
    svgSanitizerFindsActiveContent(source)
  );
}

function decodeUtf8(bytes: Uint8Array): string {
  // `TextDecoder` is available on both the Workers and Node runtimes.
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export { imageHasEmbeddedActivePayload };
