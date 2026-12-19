import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  redactSettingValueForEvent,
  settingEventPayload,
  SETTINGS_EVENT_COLLECTION,
} from '../modules/cdc/change-feed/settings-events';
import { REDACTED } from '../services/settings-redaction';

/**
 * `settings.*` Change Feed events (#355): what is stored in the outbox for a
 * settings write. The outbox row is kept for the retention window and sent to
 * webhooks and extensions, so no secret may be in it.
 */

describe('settingEventPayload', () => {
  it('carries key, scope and the value with secret fields redacted at any depth', () => {
    const payload = settingEventPayload({
      key: 'media.signedTransform',
      operation: 'update',
      scope: 'site',
      value: {
        enabled: true,
        secret: 'hmac-AAAA',
        providers: [{ name: 's3', accessKey: 'AKIA-BBBB', region: 'eu' }],
        nested: { api_key: 'k-CCCC', label: 'ok', deeper: { password: 'p-DDDD', ttl: 60 } },
      },
    });
    expect(payload).toEqual({
      key: 'media.signedTransform',
      scope: 'site',
      value: {
        enabled: true,
        secret: REDACTED,
        providers: [{ name: 's3', accessKey: REDACTED, region: 'eu' }],
        nested: { api_key: REDACTED, label: 'ok', deeper: { password: REDACTED, ttl: 60 } },
      },
    });
  });

  it('redacts key material the read API does not name: wrapped keys, hashes, salts, signatures, certificates', () => {
    const value = redactSettingValueForEvent({
      wrappedKey: 'w',
      signingKeys: ['a', 'b'],
      dek: 'd',
      passwordHash: 'h',
      salt: 's',
      signature: 'sig',
      certificate: 'c',
      dsn: 'x',
      siteKey: 'public-but-redacted',
      retentionDays: 7,
    }) as Record<string, unknown>;
    for (const name of ['wrappedKey', 'signingKeys', 'dek', 'passwordHash', 'salt', 'signature', 'certificate', 'dsn', 'siteKey']) {
      expect(value[name], name).toBe(REDACTED);
    }
    expect(value['retentionDays']).toBe(7);
  });

  it('redacts secret-shaped strings under harmless names', () => {
    const value = redactSettingValueForEvent({
      endpoint: 'postgres://app:hunter2@db.internal:5432/app',
      hook: 'https://user:pw@example.test/hook',
      pemText: 'x',
      material: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----',
      plain: 'https://example.test/path?x=1',
      list: ['redis://:pw@cache:6379', 'fine'],
    }) as Record<string, unknown>;
    expect(value['endpoint']).toBe(REDACTED);
    expect(value['hook']).toBe(REDACTED);
    expect(value['material']).toBe(REDACTED);
    expect(value['plain']).toBe('https://example.test/path?x=1');
    expect(value['list']).toEqual([REDACTED, 'fine']);
  });

  it('never includes a value for a platform-owned key or for a delete', () => {
    expect(settingEventPayload({ key: 'environment.origin', operation: 'update', value: { originSiteId: 's1' } })).toEqual({
      key: 'environment.origin',
      scope: 'site',
    });
    expect(settingEventPayload({ key: 'theme', operation: 'delete', value: { secret: 'x' }, scope: 'module' })).toEqual({
      key: 'theme',
      scope: 'module',
    });
  });

  it('does not mutate its input', () => {
    const value = { secret: 's', nested: { token: 't' } };
    settingEventPayload({ key: 'k', operation: 'update', value });
    expect(value).toEqual({ secret: 's', nested: { token: 't' } });
  });

  it('uses a collection name no content collection can have', () => {
    expect(SETTINGS_EVENT_COLLECTION).toContain(':');
  });

  it('property: a value stored under a secret-named field never appears in the payload', () => {
    const secretName = fc.constantFrom(
      'secret', 'clientSecret', 'client_secret', 'token', 'accessToken', 'refresh_token', 'password', 'apiKey',
      'api_key', 'privateKey', 'signingKey', 'wrappedKey', 'credentials', 'passphrase', 'webhookSecret', 'salt',
      'passwordHash', 'authorization', 'SECRET', 'Api-Key',
    );
    const plainName = fc.constantFrom('enabled', 'label', 'ttl', 'mode', 'region', 'items', 'config');
    // Marked so a leak is detectable anywhere in the serialized payload.
    const secretValue = fc.string({ minLength: 1, maxLength: 12 }).map((s) => `LEAK<${s}>`);
    const plainValue = fc.oneof(fc.boolean(), fc.integer(), fc.constantFrom('a', 'b', 'on'));
    const tree = fc.letrec((tie) => ({
      node: fc.dictionary(
        fc.oneof(secretName, plainName),
        fc.oneof({ depthSize: 'small' }, plainValue, tie('node'), fc.array(tie('node'), { maxLength: 2 })),
        { maxKeys: 5 },
      ),
    })).node;

    fc.assert(
      fc.property(tree, secretName, secretValue, fc.array(plainName, { maxLength: 3 }), (base, name, secret, path) => {
        // Plant the secret under a secret-named field at an arbitrary depth:
        // as a string, inside an object and inside an array.
        let holder: Record<string, unknown> = base as Record<string, unknown>;
        for (const step of path) {
          const next: Record<string, unknown> = {};
          holder[step] = next;
          holder = next;
        }
        holder[name] = secret;
        holder[`${name}Object`] = { inner: secret };
        holder[`${name}List`] = [secret];

        const payload = settingEventPayload({ key: 'any.key', operation: 'update', value: base });
        expect(JSON.stringify(payload)).not.toContain('LEAK<');
      }),
      { numRuns: 500 },
    );
  });
});
