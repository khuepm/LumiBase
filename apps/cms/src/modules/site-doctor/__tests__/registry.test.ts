import { describe, expect, it } from 'vitest';
import { defineDoctorSources, DOCTOR_SOURCES } from '../sources/registry';
import type { DoctorCodeSpec, DoctorSourceDefinition } from '../sources/types';

const spec = (): DoctorCodeSpec => ({ nextStep: { actor: 'operator', hint: 'h' }, dataKeys: [] });
const source = (over: Partial<DoctorSourceDefinition> = {}): DoctorSourceDefinition => ({
  id: 'module:thing', audience: 'site', codes: { THING_BAD: spec() }, collect: async () => [], ...over,
});

describe('defineDoctorSources', () => {
  it('takes a module source next to the built-in ones', () => {
    const registry = defineDoctorSources([...DOCTOR_SOURCES.sources, source()]);
    expect(registry.codes).toHaveProperty('THING_BAD');
    expect(registry.codes).toHaveProperty('CHECK_ERROR');
  });

  it('refuses an id that is taken or not a module name', () => {
    expect(() => defineDoctorSources([source(), source({ codes: {} })])).toThrow(/registered twice/);
    for (const id of ['thing', 'module:', 'module:Thing', 'feature:thing']) expect(() => defineDoctorSources([source({ id })]), id).toThrow(/module:<name>/);
  });

  it('refuses a code with two meanings, and allows one meaning shared by two sources', () => {
    const shared = spec();
    const other = (codes: DoctorSourceDefinition['codes']) => source({ id: 'module:other', codes });
    expect(() => defineDoctorSources([source({ codes: { SAME: shared } }), other({ SAME: shared })])).not.toThrow();
    expect(() => defineDoctorSources([source({ codes: { SAME: shared } }), other({ SAME: spec() })])).toThrow(/second meaning/);
    expect(() => defineDoctorSources([source({ codes: { CHECK_ERROR: spec() } })])).toThrow(/second meaning/);
  });
});
