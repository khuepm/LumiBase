import { describe, expect, it } from 'vitest';
import { FormCreateSchema, FormFieldSchema, FormSettingsSchema, isUnsafeFormPattern, type FormField } from '@lumibase/contracts/schemas';
import { buildSubmissionSchema } from '../submission-schema';

const field = (f: Record<string, unknown>): FormField => FormFieldSchema.parse({ label: String(f.name), interface: 'input', type: 'string', ...f });
const choices = [{ value: 'a', text: 'A' }, { value: 'b', text: 'B' }];

function check(fields: FormField[], data: Record<string, unknown>) {
  const r = buildSubmissionSchema({ fields }).safeParse(data);
  return r.success ? { ok: r.data } : { bad: r.error.issues.map((i) => i.path.join('.')) };
}

describe('form submission schema', () => {
  it('accepts a valid answer of every supported type', () => {
    const fields = [
      field({ name: 'name', required: true }),
      field({ name: 'bio', type: 'text', interface: 'textarea' }),
      field({ name: 'age', type: 'integer' }),
      field({ name: 'score', type: 'decimal' }),
      field({ name: 'ok', type: 'boolean', interface: 'boolean' }),
      field({ name: 'day', type: 'date', interface: 'datetime' }),
      field({ name: 'one', interface: 'select-radio', options: { choices } }),
      field({ name: 'many', type: 'json', interface: 'select-multiple-checkbox', options: { choices } }),
    ];
    const data = { name: 'Ada', bio: 'x', age: 3, score: 1.5, ok: true, day: '2026-02-28', one: 'a', many: ['a', 'b'] };
    expect(check(fields, data)).toEqual({ ok: data });
    expect(check(fields, { name: 'Ada' })).toEqual({ ok: { name: 'Ada' } });
  });

  it('refuses wrong types, unknown keys, undeclared choices and impossible dates', () => {
    expect(check([field({ name: 'age', type: 'integer' })], { age: '3' })).toEqual({ bad: ['age'] });
    expect(check([field({ name: 'day', type: 'date', interface: 'datetime' })], { day: '2026-02-31' })).toEqual({ bad: ['day'] });
    expect(check([field({ name: 'one', interface: 'select-dropdown', options: { choices } })], { one: 'c' })).toEqual({ bad: ['one'] });
    const many = [field({ name: 'many', type: 'json', interface: 'select-multiple-dropdown', options: { choices } })];
    expect(check(many, { many: ['c'] })).toEqual({ bad: ['many.0'] });
    expect(check(many, { many: ['a', 'a'] })).toHaveProperty('bad');
    expect(check([field({ name: 'a' })], { a: 'x', extra: 1 })).toHaveProperty('bad');
    expect(check([field({ name: 'a' })], { a: { nested: true } })).toHaveProperty('bad');
  });

  it('treats a blank answer as missing, and only a required field complains', () => {
    expect(check([field({ name: 'a', required: true })], { a: '  ' })).toEqual({ bad: ['a'] });
    expect(check([field({ name: 'a', required: true })], {})).toEqual({ bad: ['a'] });
    expect(check([field({ name: 'a', required: true, type: 'boolean', interface: 'boolean' })], { a: false })).toEqual({ ok: { a: false } });
    expect(check([field({ name: 'a' })], { a: '' })).toHaveProperty('ok');
  });

  it('applies the collection validation rules and the length ceilings', () => {
    const email = [field({ name: 'e', validation: { rules: [{ rule: 'email' }] } })];
    expect(check(email, { e: 'nope' })).toEqual({ bad: ['e'] });
    expect(check(email, { e: 'a@example.com' })).toHaveProperty('ok');
    const code = [field({ name: 'c', validation: { rules: [{ rule: 'regex', options: '^[A-Z]+$' }] } })];
    expect(check(code, { c: 'abc' })).toEqual({ bad: ['c'] });
    expect(check(code, { c: 'A'.repeat(1_001) })).toEqual({ bad: ['c'] });
    expect(check([field({ name: 't', type: 'text', interface: 'textarea' })], { t: 'x'.repeat(10_001) })).toEqual({ bad: ['t'] });
    const range = [field({ name: 'n', type: 'integer', validation: { rules: [{ rule: 'min', options: 1 }, { rule: 'max', options: 5 }] } })];
    expect(check(range, { n: 6 })).toEqual({ bad: ['n'] });
    expect(check([field({ name: 's', options: { maxLength: 3 } })], { s: 'abcd' })).toEqual({ bad: ['s'] });
  });
});

describe('form definition', () => {
  it('always classifies an email field as personal data', () => {
    expect(field({ name: 'e', validation: { rules: [{ rule: 'email' }] } }).classification).toBe('pii');
    expect(field({ name: 'e', classification: 'phi', validation: { rules: [{ rule: 'email' }] } }).classification).toBe('phi');
  });

  it('refuses patterns that can backtrack without bound', () => {
    for (const p of ['(a+)+$', '(a|a)*', '((a{1,3}))+', '(a)\\1']) expect(isUnsafeFormPattern(p), p).toBe(true);
    for (const p of ['^[A-Z]{2}\\d+$', '^(foo|bar)$', '[(+]+', '\\(a+\\)+']) expect(isUnsafeFormPattern(p), p).toBe(false);
  });

  it('refuses mismatched interfaces, duplicate names and unsafe redirects', () => {
    const base = { key: 'contact', name: 'Contact' };
    expect(FormCreateSchema.safeParse({ ...base, fields: [{ name: 'a', label: 'A', type: 'boolean', interface: 'input' }] }).success).toBe(false);
    const a = { name: 'a', label: 'A', type: 'string', interface: 'input' };
    expect(FormCreateSchema.safeParse({ ...base, fields: [a, a] }).success).toBe(false);
    expect(FormCreateSchema.safeParse({ ...base, fields: [{ ...a, interface: 'select-radio' }] }).success).toBe(false);
    for (const redirectUrl of ['javascript:alert(1)', '//evil.example', '/\\evil.example', 'data:text/html,x']) {
      expect(FormSettingsSchema.safeParse({ redirectUrl }).success, redirectUrl).toBe(false);
    }
    for (const redirectUrl of ['/thanks', 'https://example.com/thanks']) expect(FormSettingsSchema.safeParse({ redirectUrl }).success).toBe(true);
  });
});
