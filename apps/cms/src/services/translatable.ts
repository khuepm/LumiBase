/**
 * Server entry point for "does this field hold a per-language map?"
 * (`data[field][languageCode]`, ADR-1164 §2). The rule itself lives in
 * `@lumibase/contracts` so Studio, the SDK and the CLI answer the same way.
 * Nothing compares the interface id.
 */
export {
  TRANSLATABLE_TEXT_INTERFACE,
  isTranslatableField,
  type TranslatableFieldLike,
} from '@lumibase/contracts/schemas';
