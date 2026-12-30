/**
 * Field-type coverage of the live OpenAPI document (G3, follow-up of #676 /
 * PR #831): every known field type has a typed schema — none silently falls
 * back to the untyped `{}` — and the shapes of `geopoint`, `blocks`,
 * `richtext` and timezone-aware datetimes match the SDK typegen and the
 * `@lumibase/contracts` validators.
 */
import { describe, expect, it } from 'vitest';
import type { FieldType } from '@lumibase/contracts/field';
import { GeoPointSchema } from '@lumibase/contracts/schemas';
import { TEMPLATE_FIELD_TYPES } from '@lumibase/contracts/backend-templates';
import { emptyRichTextDocument, validateRichTextDocument } from '@lumibase/contracts/richtext';
import { resolveAccessView } from '../openapi-access';
import { generateOpenApiDocument } from '../openapi-generator';
import { FIELD_TYPE_JSON_SCHEMA, VALUE_SCHEMAS, fieldSchema, type FieldSchemaContext, type JsonSchema } from '../field-schema';
import type { TypegenManifest } from '../../typegen-service';
import { ADMIN_BUNDLE, bundleOf, collection, field, perm, validateOpenApi } from './fixtures';
import type { PermissionBundle } from '../../permission-service';

/**
 * Every `FieldType`. Typed as a `Record` over the union, so adding a field
 * type to `@lumibase/contracts` fails `pnpm typecheck` here until it is listed
 * (and then the tests below fail until it has an OpenAPI schema).
 */
const ALL_FIELD_TYPES: Record<FieldType, true> = {
  string: true,
  text: true,
  integer: true,
  bigInteger: true,
  decimal: true,
  boolean: true,
  json: true,
  uuid: true,
  date: true,
  datetime: true,
  time: true,
  timestamp: true,
  csv: true,
  hash: true,
  geometry: true,
  alias: true,
  blocks: true,
  geopoint: true,
  richtext: true,
};

/** `alias` has no wire value; `json` is deliberately untyped (SDK: `unknown`). */
const NO_SCHEMA = new Set<string>(['alias']);
const UNTYPED_BY_DESIGN = new Set<string>(['json']);

function build(manifest: TypegenManifest, bundle: PermissionBundle = ADMIN_BUNDLE) {
  return generateOpenApiDocument({
    manifest,
    access: resolveAccessView(bundle, manifest, 'studio'),
    realm: 'studio',
    siteId: 'site-a',
    schemaVersion: 1,
  });
}

type Doc = ReturnType<typeof build>;
const schemasOf = (doc: Doc) => (doc['components'] as { schemas: Record<string, JsonSchema> }).schemas;
const propsOf = (doc: Doc, component: string) =>
  (schemasOf(doc)[component] as { properties: Record<string, JsonSchema> }).properties;

function refsIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === '$ref' && typeof v === 'string') out.add(v);
      else refsIn(v, out);
    }
  }
  return out;
}

const ctx: FieldSchemaContext = {
  collection: collection('probe', []),
  readDecrypted: true,
  projectionRef: () => null,
  fieldsRef: () => null,
  primaryKeySchema: () => ({ type: 'string' }),
};

describe('FIELD_TYPE_JSON_SCHEMA covers every field type', () => {
  it('the hand-written list matches the CMS field vocabulary', () => {
    expect(Object.keys(ALL_FIELD_TYPES).sort()).toEqual([...TEMPLATE_FIELD_TYPES].sort());
  });

  it.each(Object.keys(ALL_FIELD_TYPES).filter((type) => !NO_SCHEMA.has(type)))('%s has a typed schema', (type) => {
    expect(FIELD_TYPE_JSON_SCHEMA).toHaveProperty(type);
    const schema = fieldSchema(field('f', type, { required: true, nullable: false }), ctx, 'item');
    if (UNTYPED_BY_DESIGN.has(type)) expect(schema).toEqual({});
    else expect(schema).not.toEqual({});
  });

  it('no field type of a generated document falls back to `{}`', async () => {
    const types = Object.keys(ALL_FIELD_TYPES).filter((type) => !NO_SCHEMA.has(type) && !UNTYPED_BY_DESIGN.has(type));
    const manifest: TypegenManifest = {
      version: 2,
      site: 'site-a',
      collections: [collection('probe', types.map((type) => field(`f_${type}`, type, { required: true, nullable: false })))],
    };
    const doc = build(manifest);
    expect((await validateOpenApi(doc)).valid).toBe(true);
    for (const shape of ['probe.Fields', 'probe.Projection'] as const) {
      const props = propsOf(doc, shape);
      for (const type of types) expect(props[`f_${type}`], `${shape}.f_${type}`).not.toEqual({});
    }
  });
});

describe('geopoint (#746)', () => {
  it('is `{ lat, lng }` with WGS 84 bounds, nothing else', () => {
    expect(fieldSchema(field('pos', 'geopoint', { required: true, nullable: false }), ctx, 'item')).toEqual({
      type: 'object',
      description: 'WGS 84 point.',
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 },
      },
      required: ['lat', 'lng'],
      additionalProperties: false,
    });
  });

  it('agrees with `GeoPointSchema` on the edge cases', () => {
    const schema = FIELD_TYPE_JSON_SCHEMA['geopoint'] as { properties: Record<string, { minimum: number; maximum: number }> };
    for (const [key, bound] of [['lat', 90], ['lng', 180]] as const) {
      const range = schema.properties[key]!;
      expect([range.minimum, range.maximum]).toEqual([-bound, bound]);
      const point = { lat: 0, lng: 0, [key]: bound };
      expect(GeoPointSchema.safeParse(point).success).toBe(true);
      expect(GeoPointSchema.safeParse({ ...point, [key]: bound + 1 }).success).toBe(false);
    }
    expect(GeoPointSchema.safeParse({ lat: 0, lng: 0, alt: 1 }).success).toBe(false); // additionalProperties: false
  });

  it('is nullable like every optional field', () => {
    expect(fieldSchema(field('pos', 'geopoint'), ctx, 'item')).toEqual({
      ...FIELD_TYPE_JSON_SCHEMA['geopoint'],
      type: ['object', 'null'],
    });
  });
});

describe('richtext (#695)', () => {
  it('references the shared RichTextDocument component', () => {
    expect(fieldSchema(field('body', 'richtext', { required: true, nullable: false }), ctx, 'item')).toEqual({
      $ref: '#/components/schemas/RichTextDocument',
    });
  });

  it('a translatable richtext field maps each locale to a document', () => {
    const schema = fieldSchema(field('body', 'richtext', { translatable: true, required: true, nullable: false }), ctx, 'item');
    expect(schema).toMatchObject({ type: 'object', additionalProperties: { $ref: '#/components/schemas/RichTextDocument' } });
  });

  it('the document envelope matches the contracts model', () => {
    const doc = VALUE_SCHEMAS.RichTextDocument;
    const empty = emptyRichTextDocument();
    expect(doc.required).toEqual(Object.keys(empty));
    expect(doc.properties.type.const).toBe(empty.type);
    expect(doc.properties.version.const).toBe(empty.version);
  });

  /**
   * The smallest node of each type the contracts validator accepts. Each
   * node schema must require exactly these keys: every one is needed (the
   * validator rejects the node without it) and nothing else is.
   */
  const fileRef = { kind: 'file', id: 'f1' };
  const MINIMAL_INLINES: Record<string, Record<string, unknown>> = {
    text: { type: 'text', text: 'x' },
    link: { type: 'link', href: 'https://example.com', content: [] },
    ref: { type: 'ref', ref: fileRef, content: [] },
    embed: { type: 'embed', ref: fileRef },
    break: { type: 'break' },
    footnote: { type: 'footnote', label: 'n1' },
  };
  const MINIMAL_BLOCKS: Record<string, Record<string, unknown>> = {
    paragraph: { type: 'paragraph', content: [] },
    heading: { type: 'heading', level: 2, content: [] },
    quote: { type: 'quote', content: [] },
    list: { type: 'list', ordered: false, items: [] },
    code: { type: 'code', text: 'x' },
    rule: { type: 'rule' },
    embed: { type: 'embed', ref: fileRef },
    table: { type: 'table', rows: [] },
    footnote: { type: 'footnote', label: 'n1', content: [] },
    custom: { type: 'custom', name: 'cta', data: {} },
  };
  const membersOf = (union: { oneOf: readonly JsonSchema[] }) =>
    Object.fromEntries(
      union.oneOf.map((member) => [
        ((member['properties'] as Record<string, JsonSchema>)['type'] as { const: string }).const,
        member['required'] as string[],
      ]),
    );
  const docWith = (kind: 'block' | 'inline', node: Record<string, unknown>) => ({
    type: 'doc',
    version: 1,
    content: [kind === 'block' ? node : { type: 'paragraph', content: [node] }],
  });

  it.each([
    ['block', MINIMAL_BLOCKS, VALUE_SCHEMAS.RichTextBlock],
    ['inline', MINIMAL_INLINES, VALUE_SCHEMAS.RichTextInline],
  ] as const)('every %s node requires exactly what the contracts validator requires', (kind, minimal, union) => {
    const required = membersOf(union);
    expect(Object.keys(required).sort()).toEqual(Object.keys(minimal).sort());
    for (const [type, node] of Object.entries(minimal)) {
      expect(validateRichTextDocument(docWith(kind, node)), type).toBeNull();
      expect([...(required[type] ?? [])].sort(), type).toEqual(Object.keys(node).sort());
      for (const key of Object.keys(node).filter((k) => k !== 'type')) {
        const { [key]: _dropped, ...without } = node;
        expect(validateRichTextDocument(docWith(kind, without)), `${type} without ${key}`).not.toBeNull();
      }
    }
  });

  it('table rows and refs require what the validator requires', () => {
    expect(VALUE_SCHEMAS.RichTextTableRow.required).toEqual(['cells']);
    expect(validateRichTextDocument(docWith('block', { type: 'table', rows: [{}] }))).not.toBeNull();
    expect(validateRichTextDocument(docWith('block', { type: 'table', rows: [{ cells: [] }] }))).toBeNull();
    expect(VALUE_SCHEMAS.RichTextRef.required).toEqual(['kind', 'id']);
    expect(validateRichTextDocument(docWith('block', { type: 'embed', ref: { kind: 'file' } }))).not.toBeNull();
  });

  it('emits the rich-text components only for sites that use them, all refs resolving', async () => {
    const without = build({ version: 2, site: 'site-a', collections: [collection('posts', [field('t', 'string')])] });
    expect(Object.keys(schemasOf(without)).filter((name) => name.startsWith('RichText'))).toEqual([]);

    const withRichText = build({ version: 2, site: 'site-a', collections: [collection('posts', [field('body', 'richtext')])] });
    expect((await validateOpenApi(withRichText)).valid).toBe(true);
    const names = Object.keys(schemasOf(withRichText));
    expect(names).toEqual(
      expect.arrayContaining(['RichTextDocument', 'RichTextBlock', 'RichTextInline', 'RichTextRef', 'RichTextTableRow', 'RichTextMark']),
    );
    expect(names).not.toContain('ZonedDateTime');
    for (const ref of [...refsIn(withRichText)].filter((r) => r.startsWith('#/components/schemas/'))) {
      expect(names, ref).toContain(ref.replace('#/components/schemas/', ''));
    }
  });
});

describe('timezone-aware datetime (#747)', () => {
  const zoned = (type: string) => field('starts_at', type, { timezone: true, required: true, nullable: false });

  it.each(['datetime', 'timestamp'])('%s with `options.timezone` reads as ZonedDateTime', (type) => {
    expect(fieldSchema(zoned(type), ctx, 'item')).toEqual({ $ref: '#/components/schemas/ZonedDateTime' });
    expect(fieldSchema(zoned(type), ctx, 'projection')).toEqual({ $ref: '#/components/schemas/ZonedDateTime' });
  });

  it('accepts every `normalizeZonedDateTime` input form on write', () => {
    expect(fieldSchema(zoned('datetime'), ctx, 'input')).toEqual({ $ref: '#/components/schemas/ZonedDateTimeInput' });
    const forms = VALUE_SCHEMAS.ZonedDateTimeInput.anyOf.map((form) => ('required' in form ? form.required : form.type));
    expect(forms).toEqual([['instant'], ['local'], 'string']);
  });

  it('stores `{ instant, tz, offset }` (SDK `ZonedDateTime`)', () => {
    expect(VALUE_SCHEMAS.ZonedDateTime.required).toEqual(['instant', 'tz', 'offset']);
    const offset = new RegExp(VALUE_SCHEMAS.ZonedDateTime.properties.offset.pattern);
    expect(['-04:00', '+05:30', '+00:00', '-00:01:15'].every((value) => offset.test(value))).toBe(true);
    expect(offset.test('Z')).toBe(false);
  });

  it('a datetime without the flag keeps the bare ISO string', () => {
    expect(fieldSchema(field('d', 'datetime', { required: true, nullable: false }), ctx, 'item')).toEqual({
      type: 'string',
      format: 'date-time',
    });
  });

  it('nullable zoned field allows null', () => {
    expect(fieldSchema(field('d', 'datetime', { timezone: true }), ctx, 'item')).toEqual({
      anyOf: [{ $ref: '#/components/schemas/ZonedDateTime' }, { type: 'null' }],
    });
  });
});

describe('blocks (#748)', () => {
  const page = (allowedBlocks?: string[]) =>
    collection('pages', [field('body', 'blocks', { allowedBlocks, required: true, nullable: false })]);
  const hero = collection('hero', [field('title', 'string', { required: true, nullable: false })]);
  const quote = collection('quote', [field('text', 'text')]);

  it('without `allowedBlocks`: an array of `{ id, type, data }`', () => {
    const props = propsOf(build({ version: 2, site: 'site-a', collections: [page()] }), 'pages.Fields');
    expect(props['body']).toEqual({
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Block id (nanoid); generated when omitted on write.' },
          type: { type: 'string', description: 'Block template (collection) name.' },
          data: { type: 'object', additionalProperties: {} },
        },
        required: ['id', 'type', 'data'],
      },
    });
  });

  it('narrows to one member per allowed template, data referencing the template fields', async () => {
    const doc = build({ version: 2, site: 'site-a', collections: [page(['hero', 'quote']), hero, quote] });
    expect((await validateOpenApi(doc)).valid).toBe(true);
    const items = (propsOf(doc, 'pages.Fields')['body'] as { items: { oneOf: JsonSchema[] } }).items.oneOf;
    expect(items).toHaveLength(2);
    expect(items.map((member) => (member['properties'] as Record<string, JsonSchema>)['type'])).toEqual([
      { type: 'string', const: 'hero' },
      { type: 'string', const: 'quote' },
    ]);
    expect(items.map((member) => (member['properties'] as Record<string, JsonSchema>)['data'])).toEqual([
      { $ref: '#/components/schemas/hero.Fields' },
      { $ref: '#/components/schemas/quote.Fields' },
    ]);
  });

  it('a single allowed template is the item schema itself (no one-member oneOf)', () => {
    const doc = build({ version: 2, site: 'site-a', collections: [page(['hero']), hero] });
    const body = propsOf(doc, 'pages.Fields')['body'] as { items: JsonSchema };
    expect(body.items['oneOf']).toBeUndefined();
    expect((body.items['properties'] as Record<string, JsonSchema>)['type']).toEqual({ type: 'string', const: 'hero' });
  });

  it('a template the caller cannot read is not named: its data stays an open object', () => {
    const manifest: TypegenManifest = { version: 2, site: 'site-a', collections: [page(['hero']), hero] };
    const doc = build(manifest, bundleOf([perm('pages', 'read')]));
    expect(Object.keys(schemasOf(doc))).not.toContain('hero.Fields');
    const body = propsOf(doc, 'pages.Fields')['body'] as { items: { properties: Record<string, JsonSchema> } };
    expect(body.items.properties['data']).toEqual({ type: 'object', additionalProperties: {} });
    expect(JSON.stringify(doc)).not.toContain('hero.Fields');
  });

  it('on write, `id` is optional (the server generates it)', () => {
    const doc = build({ version: 2, site: 'site-a', collections: [page(['hero']), hero] });
    const input = schemasOf(doc)['pages.CreateInput'] as {
      properties: { data: { properties: Record<string, { items: { required: string[] } }> } };
    };
    expect(input.properties.data.properties['body']!.items.required).toEqual(['type', 'data']);
  });
});
