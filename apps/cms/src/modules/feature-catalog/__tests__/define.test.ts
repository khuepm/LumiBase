import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineFeature } from '../define';
import type { CmsFeatureDescriptor } from '../types';
import { featureDescriptor as example } from './example-descriptor';

const field = {
  id: 'limit',
  settingsKey: 'thing',
  field: 'limit',
  schema: z.number().int().min(1),
  default: 10,
  description: 'A limit.',
  agentProposable: true,
};
const check = {
  id: 'ready',
  title: 'Ready',
  phases: ['verify'] as const,
  run: async () => ({ status: 'pass' }) as const,
};
const base: CmsFeatureDescriptor = {
  key: 'thing',
  title: 'Thing',
  description: 'A thing.',
  owner: '#1',
  schemaVersion: 1,
  docs: 'features/thing.md',
  config: [field],
  dependsOn: [],
  requires: {},
  checks: [check],
  disable: { effect: 'Nothing happens.', retainsData: true },
};
const define = (patch: Partial<CmsFeatureDescriptor>) => () => defineFeature({ ...base, ...patch });

describe('defineFeature', () => {
  it('accepts a minimal descriptor', () => {
    expect(define({})).not.toThrow();
    expect(define({ config: [], checks: [] })).not.toThrow();
  });

  it.each<[string, Partial<CmsFeatureDescriptor>, RegExp]>([
    ['a dotted key', { key: 'thing.one' }, /must have a key/],
    ['an upper-case key', { key: 'Thing' }, /must have a key/],
    ['an empty title', { title: ' ' }, /non-empty title/],
    ['schemaVersion 0', { schemaVersion: 0 }, /schemaVersion/],
    ['a fractional schemaVersion', { schemaVersion: 1.5 }, /schemaVersion/],
    ['data loss on disable', { disable: { effect: 'Gone.', retainsData: false as never } }, /retainsData/],
    ['a flag that is also a sub-flag', { flag: 'a.b', subFlags: ['a.b'] }, /flag "a\.b" twice/],
    ['a repeated config id', { config: [field, { ...field, field: 'other' }] }, /config field "limit" twice/],
    ['two config fields in one place', { config: [field, { ...field, id: 'other' }] }, /config location/],
    ['a config id that is not camelCase', { config: [{ ...field, id: 'the-limit' }] }, /does not match/],
    ['a default its schema rejects', { config: [{ ...field, default: 0 }] }, /default its own schema rejects/],
    ['a null default without a nullable schema', { config: [{ ...field, default: null }] }, /default its own schema rejects/],
    ['a schema without a JSON Schema', { config: [{ ...field, schema: z.any().and(z.date().or(z.number())) }] }, /JSON Schema/],
    ['a repeated check id', { checks: [check, check] }, /check "ready" twice/],
    ['a check without a phase', { checks: [{ ...check, phases: [] }] }, /at least one phase/],
    ['an unknown phase', { checks: [{ ...check, phases: ['boot' as never] }] }, /at least one phase/],
    ['a dependency on itself', { dependsOn: [{ feature: 'thing', reason: 'x' }] }, /depends on itself/],
    ['an unknown provider', { requires: { providers: ['fax' as never] } }, /unknown provider "fax"/],
  ])('rejects %s', (_name, patch, message) => {
    expect(define(patch)).toThrow(message);
  });

  it.each(['release.flags', 'environment', 'environment.origin'])('rejects a config field stored in %s', (settingsKey) => {
    expect(define({ config: [{ ...field, settingsKey }] })).toThrow(/may not use the settings key/);
  });

  it('allows null as a value when the schema says so', () => {
    expect(define({ config: [{ ...field, schema: z.number().nullable(), default: null }] })).not.toThrow();
  });

  it('freezes the result and leaves the input alone', () => {
    const config = [{ ...field }];
    const defined = defineFeature({ ...base, config, subFlags: ['a.b'], requires: { migrations: ['0001_x'] } });
    for (const part of [
      defined, defined.config, defined.config[0], defined.checks, defined.checks[0], defined.dependsOn,
      defined.requires, defined.requires.migrations, defined.disable, defined.subFlags,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(Object.isFrozen(config)).toBe(false);
    expect(Object.isFrozen(config[0])).toBe(false);
  });
});

describe('README example', () => {
  it('is the compiled example, word for word', () => {
    const readme = readFileSync(resolve(__dirname, '../README.md'), 'utf8');
    const source = readFileSync(resolve(__dirname, 'example-descriptor.ts'), 'utf8');
    expect(readme).toContain(source.replace("'../define'", "'../feature-catalog/define'"));
  });

  it('defines a working feature', async () => {
    const run = example.checks[0]!.run as unknown as (ctx: object) => Promise<{ status: string }>;
    expect(example.key).toBe('greeter');
    expect(await run({ config: { pauseMinutes: 1 } })).toMatchObject({ status: 'warn', code: 'GREETER_PAUSE_SHORT' });
    expect(await run({ config: { pauseMinutes: null } })).toEqual({ status: 'pass' });
  });
});
