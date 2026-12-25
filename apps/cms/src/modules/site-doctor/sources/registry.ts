import { COMMON_CODES } from '../codes';
import { catalogSource } from './catalog';
import { flowsSource } from './flows';
import { formsSource } from './forms';
import { intentsSource } from './intents';
import { platformSource } from './platform';
import type { CoreSourceDefinition, DoctorCodeSpec } from './types';

/**
 * Every source of the site doctor. To add one, write a `DoctorSourceDefinition`
 * in your module, import it here and add it to the list; nothing else changes.
 */

const SOURCE_ID = /^(?:platform|flows|forms|intents|catalog|module:[a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/;

export interface DoctorSourceRegistry {
  readonly sources: readonly CoreSourceDefinition[];
  readonly codes: Readonly<Record<string, DoctorCodeSpec>>;
}

/** Throws on an id that is taken or malformed, and on a code that means two things. */
export function defineDoctorSources(sources: readonly CoreSourceDefinition[]): DoctorSourceRegistry {
  const codes = new Map<string, DoctorCodeSpec>(Object.entries(COMMON_CODES));
  const ids = new Set<string>();
  for (const source of sources) {
    if (!SOURCE_ID.test(source.id)) throw new Error(`Site doctor source "${source.id}" must be named "module:<name>".`);
    if (ids.has(source.id)) throw new Error(`Site doctor source "${source.id}" is registered twice.`);
    ids.add(source.id);
    for (const [code, spec] of Object.entries(source.codes)) {
      const known = codes.get(code);
      if (known && known !== spec) throw new Error(`Site doctor source "${source.id}" gives finding code "${code}" a second meaning.`);
      codes.set(code, spec);
    }
  }
  return { sources: [...sources], codes: Object.fromEntries(codes) };
}

export const DOCTOR_SOURCES: DoctorSourceRegistry = defineDoctorSources([
  // First: where two sources report the same finding, the catalog's stays.
  catalogSource,
  platformSource,
  flowsSource,
  formsSource,
  intentsSource,
]);

/** Every finding code the doctor knows. Renaming one is a breaking change. */
export const SITE_DOCTOR_CODES = DOCTOR_SOURCES.codes;
