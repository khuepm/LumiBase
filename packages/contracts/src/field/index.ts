/**
 * Field DSL — the canonical shape used by both the API and the Studio
 * inspector. Kept hand-rolled (instead of zod-derived) so consumers can
 * import the types without paying the zod bundle cost.
 *
 * See `docs/features/field-types-and-config.md` for the full reference.
 */
export type FieldType =
  | 'string'
  | 'text'
  | 'integer'
  | 'bigInteger'
  | 'decimal'
  | 'boolean'
  | 'json'
  | 'uuid'
  | 'date'
  | 'datetime'
  | 'time'
  | 'timestamp'
  | 'csv'
  | 'hash'
  | 'geometry'
  | 'alias'
  /** Dynamic zone (#748): ordered `{ id, type, data }` blocks; see `options.allowedBlocks`. */
  | 'blocks'
  /** `{ lat, lng }` point (#746) — see `./geopoint`. */
  | 'geopoint'
  /** Portable rich-text document (#695) — see `@lumibase/contracts/richtext`. */
  | 'richtext';

export type FieldWidth = 'half' | 'full' | 'fill';

/**
 * Data sensitivity classification (Req 5). `pii|phi` require `encrypted=true`,
 * are masked by default unless the caller has `read_decrypted`, and their
 * decrypted reads are audited to `field_access_log`.
 */
export type FieldClassification = 'none' | 'internal' | 'pii' | 'phi';

export interface FieldDefinition<TOptions = unknown> {
  name: string;
  type: FieldType;
  interface: string;
  display?: string;
  options?: TOptions;
  displayOptions?: Record<string, unknown>;
  validation?: { rules: Array<Record<string, unknown>> };
  conditions?: Array<{ rule: string; set: Record<string, unknown> }>;
  translations?: Record<string, { label?: string; help?: string }>;
  required?: boolean;
  readonly?: boolean;
  hidden?: boolean;
  encrypted?: boolean;
  /** The field stores one value per language: `data[field][languageCode]` (ADR-1164 §2). */
  translatable?: boolean;
  /** Data sensitivity classification (defaults to `none`). */
  classification?: FieldClassification;
  versioned?: boolean;
  rawEnabled?: boolean;
  width?: FieldWidth;
  group?: string;
  sortOrder?: number;
}

// Slug charset policy (#751).
export * from './slug';
// Timezone-aware datetime values (#747).
export * from './zoned-datetime';
export * from './geopoint';
// Language tags and the `translatable` flag (#1164): no schema dependency.
export * from './language-code';
export * from '../schemas/translatable';
// What a collection and a field are called per interface language (#1164 LM9).
export * from './metadata-translations';
export * from './translation-status';
