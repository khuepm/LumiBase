/**
 * MongoDB adapter: turns the documents of one or more MongoDB collections into
 * the source-neutral {@link SourceExport}. Built for MongoDB-backed CMSs
 * (Payload CMS, older Strapi) and custom apps.
 *
 * Pure and driver-free: the input is plain JSON — Extended JSON in relaxed or
 * canonical form, as written by `mongoexport --jsonArray` or by the driver's
 * `EJSON.serialize`. MongoDB has no schema, so the content model is
 * **inferred** from the documents:
 *
 * - string → shortText (longText past a length threshold or with a newline);
 * - int / long → integer, double / decimal → number; bool; date;
 * - ObjectId (or a 24-hex string) that matches an `_id` in another collection →
 *   entryLink (assetLink when it points into an upload collection); arrays of
 *   them → entryLinks / assetLinks; Payload's polymorphic
 *   `{ relationTo, value }` too;
 * - array of strings → shortTextList; GeoJSON Point → location;
 * - anything else (nested objects, mixed types, Lexical/Slate rich text) →
 *   object, with a warning. Nothing is dropped silently.
 *
 * Collections whose documents carry `filename` + `mimeType` (Payload upload
 * collections) become assets rather than content types.
 */
import type {
  SourceAsset,
  SourceAssetFile,
  SourceContentType,
  SourceEntry,
  SourceExport,
  SourceField,
  SourceFieldKind,
  SourceLink,
} from './types';

type Json = Record<string, unknown>;
type Status = SourceEntry['status'];

export class MongoExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MongoExportError';
  }
}

export interface MongoExportInput {
  /** Collection name → its documents (Extended JSON, relaxed or canonical). */
  collections: Record<string, unknown[]>;
}

export interface MongoExportOptions {
  /** Only these collections (wins over the default exclusions). */
  include?: string[];
  /** Skip these collections. */
  exclude?: string[];
  /** Field kind overrides, keyed `collection.field`. `richText` is not accepted. */
  fieldKinds?: Record<string, SourceFieldKind>;
  /** Documents per collection read for schema inference (default 1000). Every document is still imported. */
  sampleSize?: number;
  /** Strings longer than this (or with a newline) are longText (default 255). */
  longTextThreshold?: number;
  /** Locale code the values are stored under (default `en`). */
  locale?: string;
  /** Base URL for relative upload URLs (Payload stores `/api/media/file/x.jpg`). */
  assetBaseUrl?: string;
  /** Database name or export directory, recorded as the export's source id. */
  sourceId?: string;
}

export const MONGODB_DEFAULT_SAMPLE_SIZE = 1000;
export const MONGODB_DEFAULT_LONG_TEXT = 255;

/** Payload / MongoDB housekeeping collections skipped unless `include` names them. */
export function isDefaultExcludedCollection(name: string): boolean {
  return name.startsWith('system.') || name.startsWith('payload-') || /^_.+_versions$/.test(name);
}

/** Never migrated: internal ids and credentials (Payload auth collections keep these on the user document). */
const SKIPPED_FIELDS = new Set(['_id', '__v', '_status']);
const CREDENTIAL_FIELDS = new Set([
  'hash',
  'salt',
  'password',
  'resetPasswordToken',
  'resetPasswordExpiration',
  'apiKey',
  'apiKeyIndex',
  'loginAttempts',
  'lockUntil',
  'sessions',
]);
const STATUSES = new Set<Status>(['draft', 'published', 'archived']);
const DISPLAY_CANDIDATES = ['title', 'name', 'slug', 'label', 'headline'];
const HEX_ID = /^[0-9a-f]{24}$/i;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// ── Extended JSON decoding ───────────────────────────────────────────────────

/** A decoded scalar or container. `wrapper` is any other EJSON type ($binary, $timestamp…). */
type Decoded =
  | { t: 'null' }
  | { t: 'string'; v: string }
  | { t: 'int'; v: number; big: boolean }
  | { t: 'double'; v: number }
  | { t: 'decimal'; v: number }
  | { t: 'bool'; v: boolean }
  | { t: 'date'; v: string }
  | { t: 'oid'; v: string }
  | { t: 'array'; v: unknown[] }
  | { t: 'object'; v: Json }
  | { t: 'wrapper'; v: Json; name: string };

const INT32_MAX = 2147483647;

function dateValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return Number.isNaN(Date.parse(raw)) ? undefined : new Date(raw).toISOString();
  if (typeof raw === 'number') return new Date(raw).toISOString();
  if (isObj(raw) && typeof raw.$numberLong === 'string') return new Date(Number(raw.$numberLong)).toISOString();
  return undefined;
}

function decode(v: unknown): Decoded {
  if (v === null || v === undefined) return { t: 'null' };
  if (typeof v === 'string') return { t: 'string', v };
  if (typeof v === 'boolean') return { t: 'bool', v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { t: 'int', v, big: Math.abs(v) > INT32_MAX } : { t: 'double', v };
  }
  if (Array.isArray(v)) return { t: 'array', v };
  if (!isObj(v)) return { t: 'null' };
  const keys = Object.keys(v);
  const key = keys[0];
  if (key?.startsWith('$') && keys.length <= 2) {
    switch (key) {
      case '$oid':
        if (typeof v.$oid === 'string') return { t: 'oid', v: v.$oid.toLowerCase() };
        break;
      case '$date': {
        const d = dateValue(v.$date);
        if (d) return { t: 'date', v: d };
        break;
      }
      case '$numberInt':
        return { t: 'int', v: Number(v.$numberInt), big: false };
      case '$numberLong': {
        const n = Number(v.$numberLong);
        return { t: 'int', v: n, big: Math.abs(n) > INT32_MAX };
      }
      case '$numberDouble': {
        const n = Number(v.$numberDouble);
        return Number.isFinite(n) ? { t: 'double', v: n } : { t: 'null' };
      }
      case '$numberDecimal':
        return { t: 'decimal', v: Number(v.$numberDecimal) };
      case '$uuid':
        if (typeof v.$uuid === 'string') return { t: 'string', v: v.$uuid };
        break;
      case '$symbol':
        if (typeof v.$symbol === 'string') return { t: 'string', v: v.$symbol };
        break;
    }
    if (['$binary', '$timestamp', '$regularExpression', '$regex', '$code', '$minKey', '$maxKey', '$dbPointer', '$undefined'].includes(key)) {
      return key === '$undefined' ? { t: 'null' } : { t: 'wrapper', v, name: key.slice(1) };
    }
  }
  return { t: 'object', v };
}

/** Extended JSON → plain JSON (ObjectId → hex, date → ISO string, numbers → number). */
export function plainMongoValue(v: unknown): unknown {
  const d = decode(v);
  switch (d.t) {
    case 'null':
      return null;
    case 'array':
      return d.v.map(plainMongoValue);
    case 'object':
      return Object.fromEntries(Object.entries(d.v).map(([k, x]) => [k, plainMongoValue(x)]));
    case 'wrapper':
      return d.v;
    default:
      return d.v;
  }
}

/** `_id` as a string: hex for an ObjectId. */
function idOf(doc: Json): string | undefined {
  const d = decode(doc._id);
  switch (d.t) {
    case 'oid':
    case 'string':
      return d.v || undefined;
    case 'int':
    case 'double':
    case 'decimal':
      return String(d.v);
    case 'null':
      return undefined;
    default:
      return JSON.stringify(plainMongoValue(doc._id));
  }
}

/** A reference id when the value can name a document: ObjectId, or a 24-hex string. */
function refId(v: unknown): string | undefined {
  const d = decode(v);
  if (d.t === 'oid') return d.v;
  if (d.t === 'string' && HEX_ID.test(d.v)) return d.v.toLowerCase();
  return undefined;
}

/** Payload polymorphic relationship: `{ relationTo: 'posts', value: ObjectId }`. */
function polyRef(v: unknown): { relationTo: string; id: string } | undefined {
  if (!isObj(v) || typeof v.relationTo !== 'string') return undefined;
  const keys = Object.keys(v);
  if (keys.length !== 2 || !keys.includes('value')) return undefined;
  const id = refId(v.value);
  return id ? { relationTo: v.relationTo, id } : undefined;
}

const isGeoPoint = (v: Json): boolean =>
  v.type === 'Point' &&
  Array.isArray(v.coordinates) &&
  v.coordinates.length === 2 &&
  v.coordinates.every((c) => decode(c).t === 'int' || decode(c).t === 'double');

function richTextFlavour(v: unknown): string | undefined {
  if (isObj(v) && isObj(v.root) && v.root.type === 'root' && Array.isArray(v.root.children)) return 'Lexical';
  if (Array.isArray(v) && v.length > 0 && v.every((n) => isObj(n) && Array.isArray(n.children))) return 'Slate';
  return undefined;
}

const looksLikeRef = (tag: string, v: unknown): boolean =>
  tag === 'oid' || tag === 'poly' || (tag === 'string' && typeof v === 'string' && HEX_ID.test(v));

// ── Inference ────────────────────────────────────────────────────────────────

interface FieldStats {
  present: number;
  types: Set<string>;
  maxLen: number;
  multiline: boolean;
  bigInt: boolean;
  /** Ids of every referenced document (ObjectId / hex string / polymorphic). */
  refs: string[];
  /** Non-null top-level values that look like references (ObjectId, hex string, polymorphic). */
  refValues: number;
  arrayElems: Set<string>;
  /** Non-null array elements, and how many of them look like references. */
  elemCount: number;
  elemRefs: number;
  richText?: string;
  wrapper?: string;
}

function newStats(): FieldStats {
  return { present: 0, types: new Set(), maxLen: 0, multiline: false, bigInt: false, refs: [], refValues: 0, arrayElems: new Set(), elemCount: 0, elemRefs: 0 };
}

/** Tag a scalar (array element or field value) for inference. */
function tagOf(v: unknown, stats: FieldStats): string {
  const d = decode(v);
  switch (d.t) {
    case 'string':
      stats.maxLen = Math.max(stats.maxLen, d.v.length);
      if (d.v.includes('\n')) stats.multiline = true;
      if (HEX_ID.test(d.v)) stats.refs.push(d.v.toLowerCase());
      return 'string';
    case 'int':
      if (d.big) stats.bigInt = true;
      return 'int';
    case 'oid':
      stats.refs.push(d.v);
      return 'oid';
    case 'object': {
      const poly = polyRef(v);
      if (poly) {
        stats.refs.push(poly.id);
        return 'poly';
      }
      if (isGeoPoint(d.v)) return 'point';
      const rt = richTextFlavour(v);
      if (rt) stats.richText = rt;
      return 'object';
    }
    case 'wrapper':
      stats.wrapper = d.name;
      return 'wrapper';
    case 'array': {
      const rt = richTextFlavour(v);
      if (rt) {
        stats.richText = rt;
        return 'object';
      }
      for (const x of d.v) {
        if (decode(x).t === 'null') continue;
        const tag = tagOf(x, stats);
        stats.arrayElems.add(tag);
        stats.elemCount++;
        if (looksLikeRef(tag, x)) stats.elemRefs++;
      }
      return 'array';
    }
    default:
      return d.t;
  }
}

interface Resolved {
  kind: SourceFieldKind;
  linkContentTypes?: string[];
  warning?: string;
}

interface Index {
  /** Document id → collection, over every document of every included collection. */
  ids: Map<string, string>;
  uploads: Set<string>;
}

/** Where do the references point? `undefined` when none resolve. */
function linkTargets(stats: FieldStats, index: Index): { entries: string[]; assets: boolean; dangling: number } | undefined {
  const entries = new Set<string>();
  let assets = false;
  let dangling = 0;
  for (const id of stats.refs) {
    const target = index.ids.get(id);
    if (!target) dangling++;
    else if (index.uploads.has(target)) assets = true;
    else entries.add(target);
  }
  if (!entries.size && !assets) return undefined;
  return { entries: [...entries].sort(), assets, dangling };
}

function resolveKind(stats: FieldStats, index: Index, longText: number): Resolved {
  const types = new Set(stats.types);
  types.delete('null');
  if (types.size === 0) return { kind: 'shortText', warning: 'is always empty; typed as short text.' };

  // Single references: every value is an ObjectId, a hex id string or a polymorphic ref.
  if (stats.refValues === stats.present) {
    const targets = linkTargets(stats, index);
    if (targets) return linkKind(targets, false);
    if (types.has('oid') || types.has('poly')) {
      return { kind: 'shortText', warning: 'holds ObjectIds that match no migrated document; kept as their hex ids.' };
    }
  }

  if (types.size === 1) {
    const [only] = [...types];
    switch (only) {
      case 'string':
        return { kind: stats.multiline || stats.maxLen > longText ? 'longText' : 'shortText' };
      case 'int':
        return stats.bigInt
          ? { kind: 'number', warning: 'holds 64-bit integers beyond the 32-bit range; typed as number.' }
          : { kind: 'integer' };
      case 'double':
      case 'decimal':
        return { kind: 'number' };
      case 'bool':
        return { kind: 'boolean' };
      case 'date':
        return { kind: 'date' };
      case 'point':
        return { kind: 'location' };
      case 'array':
        return resolveArray(stats, index);
      case 'wrapper':
        return { kind: 'object', warning: `holds BSON ${stats.wrapper ?? 'values'} that LumiBase does not model; stored as JSON.` };
      case 'object':
        return stats.richText
          ? { kind: 'object', warning: `is ${stats.richText} rich text, which is not converted; stored as JSON. Convert it after the import.` }
          : { kind: 'object', warning: 'is a nested object; stored as JSON.' };
    }
  }
  if ([...types].every((t) => t === 'int' || t === 'double' || t === 'decimal')) return { kind: 'number' };
  if (stats.richText) {
    return { kind: 'object', warning: `is ${stats.richText} rich text, which is not converted; stored as JSON. Convert it after the import.` };
  }
  return { kind: 'object', warning: `has mixed types (${[...types].sort().join(', ')}); stored as JSON.` };
}

function linkKind(targets: { entries: string[]; assets: boolean; dangling: number }, many: boolean): Resolved {
  const notes: string[] = [];
  if (targets.dangling) notes.push(`has ${targets.dangling} reference(s) that match no migrated document; they are dropped.`);
  if (targets.assets && !targets.entries.length) {
    return { kind: many ? 'assetLinks' : 'assetLink', ...(notes.length ? { warning: notes[0] } : {}) };
  }
  if (targets.assets) notes.push(`${notes.length ? 'It also mixes' : 'mixes'} files and entries; references into upload collections are dropped.`);
  return { kind: many ? 'entryLinks' : 'entryLink', linkContentTypes: targets.entries, ...(notes.length ? { warning: notes.join(' ') } : {}) };
}

function resolveArray(stats: FieldStats, index: Index): Resolved {
  const elems = stats.arrayElems;
  if (elems.size === 0) return { kind: 'shortTextList', warning: 'is always an empty array; typed as a text list.' };
  if (stats.elemRefs === stats.elemCount) {
    const targets = linkTargets(stats, index);
    if (targets) return linkKind(targets, true);
    if (elems.has('oid') || elems.has('poly')) {
      return { kind: 'shortTextList', warning: 'holds ObjectIds that match no migrated document; kept as their hex ids.' };
    }
  }
  if (elems.size === 1 && elems.has('string')) return { kind: 'shortTextList' };
  return { kind: 'object', warning: `is an array of ${[...elems].sort().join(' / ')}; stored as JSON.` };
}

// ── Value normalisation ──────────────────────────────────────────────────────

function toLink(v: unknown, kind: 'entry' | 'asset'): SourceLink | null {
  const poly = polyRef(v);
  const id = poly?.id ?? refId(v) ?? (decode(v).t === 'string' ? (v as string) : undefined);
  return id ? { $link: kind, id } : null;
}

function normalise(kind: SourceFieldKind, raw: unknown): unknown {
  const d = decode(raw);
  if (d.t === 'null') return null;
  switch (kind) {
    case 'shortText':
    case 'longText': {
      const plain = plainMongoValue(raw);
      return typeof plain === 'string' ? plain : typeof plain === 'object' ? JSON.stringify(plain) : String(plain);
    }
    case 'integer':
    case 'number': {
      const n = d.t === 'int' || d.t === 'double' || d.t === 'decimal' ? d.v : d.t === 'string' ? Number(d.v) : Number.NaN;
      if (!Number.isFinite(n)) return null;
      return kind === 'integer' ? Math.trunc(n) : n;
    }
    case 'boolean':
      return d.t === 'bool' ? d.v : null;
    case 'date':
      return d.t === 'date' ? d.v : d.t === 'string' ? (dateValue(d.v) ?? null) : null;
    case 'location': {
      if (d.t !== 'object' || !isGeoPoint(d.v)) return null;
      const [lon, lat] = (d.v.coordinates as unknown[]).map((c) => Number(plainMongoValue(c)));
      return { lat, lon };
    }
    case 'shortTextList':
      return d.t === 'array'
        ? d.v.map((x) => plainMongoValue(x)).filter((x) => x !== null).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
        : null;
    case 'entryLink':
    case 'assetLink':
      return toLink(raw, kind === 'entryLink' ? 'entry' : 'asset');
    case 'entryLinks':
    case 'assetLinks':
      return d.t === 'array'
        ? d.v.map((x) => toLink(x, kind === 'entryLinks' ? 'entry' : 'asset')).filter((l): l is SourceLink => l !== null)
        : [];
    default:
      return plainMongoValue(raw);
  }
}

function statusOf(doc: Json, useStatusField: boolean): Status {
  const s = str(doc._status);
  if (s === 'draft' || s === 'published') return s;
  const plain = useStatusField ? str(doc.status) : undefined;
  return plain && STATUSES.has(plain as Status) ? (plain as Status) : 'published';
}

// ── Assets ───────────────────────────────────────────────────────────────────

const isUploadDoc = (doc: Json) => typeof doc.filename === 'string' && typeof doc.mimeType === 'string';

/** Drop trailing slashes without a regex (a `/\/+$/` scan is quadratic on many slashes). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function assetUrl(doc: Json, base: string | undefined): string | undefined {
  const url = str(doc.url);
  const trimmed = base === undefined ? undefined : trimTrailingSlashes(base);
  if (url && /^https?:\/\//i.test(url)) return url;
  if (url && url.startsWith('//')) return `https:${url}`;
  if (url && trimmed) return `${trimmed}${url.startsWith('/') ? '' : '/'}${url}`;
  if (!url && trimmed && typeof doc.filename === 'string') return `${trimmed}/${encodeURIComponent(doc.filename)}`;
  return undefined;
}

function toAsset(doc: Json, id: string, locale: string, base: string | undefined): { asset: SourceAsset; relative?: string } {
  const num = (v: unknown) => {
    const d = decode(v);
    return d.t === 'int' || d.t === 'double' ? d.v : undefined;
  };
  const filename = str(doc.filename) ?? 'file';
  const url = assetUrl(doc, base);
  const size = num(doc.filesize);
  const width = num(doc.width);
  const height = num(doc.height);
  const file: SourceAssetFile | undefined = url
    ? {
        url,
        fileName: filename,
        contentType: str(doc.mimeType) ?? 'application/octet-stream',
        ...(size !== undefined ? { size } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      }
    : undefined;
  const title = str(doc.alt) ?? str(doc.title) ?? filename;
  const description = str(doc.caption) ?? str(doc.description);
  const asset: SourceAsset = {
    id,
    status: statusOf(doc, true),
    title: { [locale]: title },
    description: description ? { [locale]: description } : {},
    file: file ? { [locale]: file } : {},
  };
  return { asset, ...(!url ? { relative: str(doc.url) ?? filename } : {}) };
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Build a {@link SourceExport} from MongoDB documents. Throws
 * {@link MongoExportError} when the input is not `{ collections: { name: [docs] } }`.
 */
export function parseMongoExport(input: MongoExportInput | unknown, options: MongoExportOptions = {}): SourceExport {
  if (!isObj(input) || !isObj(input.collections)) {
    throw new MongoExportError('Not a MongoDB export: expected { collections: { <name>: [documents] } }.');
  }
  const raw = input.collections;
  for (const [name, docs] of Object.entries(raw)) {
    if (!Array.isArray(docs)) throw new MongoExportError(`Collection ${name} is not an array of documents (use mongoexport --jsonArray).`);
  }
  const locale = options.locale ?? 'en';
  const sampleSize = Math.max(1, options.sampleSize ?? MONGODB_DEFAULT_SAMPLE_SIZE);
  const longText = options.longTextThreshold ?? MONGODB_DEFAULT_LONG_TEXT;
  const overrides = options.fieldKinds ?? {};
  const warnings: string[] = [];

  const include = options.include?.length ? new Set(options.include) : undefined;
  const exclude = new Set(options.exclude ?? []);
  for (const name of include ?? []) {
    if (!(name in raw)) warnings.push(`Collection ${name} was requested but is not in the export.`);
  }
  const names = Object.keys(raw)
    .filter((n) => (include ? include.has(n) : !isDefaultExcludedCollection(n)) && !exclude.has(n))
    .sort();
  if (!include) {
    const skipped = Object.keys(raw).filter((n) => isDefaultExcludedCollection(n) && !exclude.has(n));
    if (skipped.length) warnings.push(`Skipped housekeeping collection(s) ${skipped.sort().join(', ')}; name them in include to migrate them.`);
  }

  const docsOf = (name: string) => (raw[name] as unknown[]).filter(isObj);
  const uploads = new Set(names.filter((n) => {
    const sample = docsOf(n).slice(0, sampleSize);
    return sample.length > 0 && sample.every(isUploadDoc);
  }));

  // Every id of every included collection, so links resolve beyond the sample.
  const ids = new Map<string, string>();
  for (const name of names) {
    for (const doc of docsOf(name)) {
      const id = idOf(doc);
      if (!id) continue;
      const key = HEX_ID.test(id) ? id.toLowerCase() : id;
      const prev = ids.get(key);
      if (prev && prev !== name) warnings.push(`Id ${id} exists in both ${prev} and ${name}; links to it resolve to ${prev}.`);
      else if (!prev) ids.set(key, name);
    }
  }
  const index: Index = { ids, uploads };

  // Assets.
  const assets: SourceAsset[] = [];
  for (const name of uploads) {
    let missingUrl = 0;
    let example: string | undefined;
    for (const doc of docsOf(name)) {
      const id = idOf(doc);
      if (!id) continue;
      const { asset, relative } = toAsset(doc, id, locale, options.assetBaseUrl);
      if (relative !== undefined) {
        missingUrl++;
        example ??= relative;
      }
      assets.push(asset);
    }
    if (missingUrl) {
      warnings.push(
        `${name}: ${missingUrl} upload(s) have no absolute URL (e.g. ${example}); pass an asset base URL so they can be downloaded, or they are skipped.`,
      );
    }
    warnings.push(`${name}: upload collection imported as files (filename, mimeType, size, dimensions, alt/caption); its other fields are not migrated.`);
  }

  // Content types.
  const contentTypes: SourceContentType[] = [];
  const statusField = new Map<string, boolean>();
  for (const name of names) {
    if (uploads.has(name)) continue;
    const docs = docsOf(name);
    if (!docs.length) {
      warnings.push(`${name}: collection is empty; nothing to infer, skipped.`);
      continue;
    }
    const sample = docs.slice(0, sampleSize);
    const stats = new Map<string, FieldStats>();
    for (const doc of sample) {
      for (const [key, value] of Object.entries(doc)) {
        if (SKIPPED_FIELDS.has(key) || CREDENTIAL_FIELDS.has(key)) continue;
        let s = stats.get(key);
        if (!s) stats.set(key, (s = newStats()));
        const tag = tagOf(value, s);
        s.types.add(tag);
        if (tag !== 'null') {
          s.present++;
          if (looksLikeRef(tag, value)) s.refValues++;
        }
      }
    }
    const credentials = new Set<string>();
    for (const doc of sample) for (const key of Object.keys(doc)) if (CREDENTIAL_FIELDS.has(key)) credentials.add(key);
    if (credentials.size) warnings.push(`${name}: credential field(s) ${[...credentials].sort().join(', ')} are never migrated.`);

    // A `status` field holding only draft/published/archived is the entry status, not content.
    const st = stats.get('status');
    const useStatus =
      !!st &&
      sample.every((d) => d.status === undefined || d.status === null || (typeof d.status === 'string' && STATUSES.has(d.status as Status)));
    statusField.set(name, useStatus);
    if (useStatus) stats.delete('status');

    const fields: SourceField[] = [];
    for (const [key, s] of stats) {
      const override = overrides[`${name}.${key}`];
      let resolved = resolveKind(s, index, longText);
      if (override === 'richText') {
        warnings.push(`${name}.${key}: richText cannot be inferred from MongoDB values; override ignored.`);
      } else if (override) {
        const targets = linkTargets(s, index);
        resolved = {
          kind: override,
          ...(override === 'entryLink' || override === 'entryLinks' ? { linkContentTypes: targets?.entries ?? [] } : {}),
        };
      } else if (resolved.warning) {
        warnings.push(`${name}.${key} ${resolved.warning}`);
      }
      fields.push({
        id: key,
        name: key,
        kind: resolved.kind,
        localized: false,
        required: s.present === sample.length,
        ...(resolved.linkContentTypes ? { linkContentTypes: resolved.linkContentTypes } : {}),
        sourceType: [...s.types].filter((t) => t !== 'null').sort().join('|') || 'null',
      });
    }
    const display = DISPLAY_CANDIDATES.find((c) => fields.some((f) => f.id === c && f.kind === 'shortText')) ?? fields.find((f) => f.kind === 'shortText')?.id;
    contentTypes.push({ id: name, name, ...(display ? { displayField: display } : {}), fields });
    for (const key of Object.keys(overrides)) {
      const [coll, field] = [key.slice(0, key.indexOf('.')), key.slice(key.indexOf('.') + 1)];
      if (coll === name && !stats.has(field)) warnings.push(`Override ${key} names a field that is not in ${name}; ignored.`);
    }
    if (docs.length > sample.length) {
      warnings.push(`${name}: schema inferred from the first ${sample.length} of ${docs.length} documents.`);
    }
  }

  // Entries.
  const entries: SourceEntry[] = [];
  for (const ct of contentTypes) {
    let missingId = 0;
    for (const doc of docsOf(ct.id)) {
      const id = idOf(doc);
      if (!id) {
        missingId++;
        continue;
      }
      const fields: SourceEntry['fields'] = {};
      for (const f of ct.fields) {
        if (!(f.id in doc)) continue;
        fields[f.id] = { [locale]: normalise(f.kind, doc[f.id]) };
      }
      entries.push({ id: HEX_ID.test(id) ? id.toLowerCase() : id, contentType: ct.id, status: statusOf(doc, statusField.get(ct.id) ?? false), fields });
    }
    if (missingId) warnings.push(`${ct.id}: ${missingId} document(s) without _id skipped.`);
  }

  return {
    source: 'mongodb',
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
    locales: [{ code: locale, default: true }],
    contentTypes,
    entries,
    assets,
    warnings: [...new Set(warnings)],
  };
}
