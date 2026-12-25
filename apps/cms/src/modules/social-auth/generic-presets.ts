/**
 * Starting points for common generic providers. A preset is plain data —
 * exactly what an admin could type — merged under the admin's own values, so
 * every field stays overridable and nothing here is special-cased at runtime.
 *
 * Email trust follows the site-wide rule: a preset never sets `trustEmail`.
 * Microsoft, Facebook and LINE do not send an OIDC `email_verified` claim, so
 * their addresses are unverified (no automatic linking, no sign-up on the
 * address) until an admin who has checked the provider's guarantee turns
 * `trustEmail` on. Zalo releases no address at all, so its preset allows
 * accounts without one (`emailOptional`).
 */

import type { GenericConfigInput } from './generic';

export interface GenericPreset {
  id: string;
  displayName: string;
  /** What the admin must still supply, shown by the admin API. */
  notes: string;
  config: GenericConfigInput;
}

export const GENERIC_PRESETS: Record<string, GenericPreset> = {
  microsoft: {
    id: 'microsoft',
    displayName: 'Microsoft',
    notes:
      'Microsoft Entra ID / personal accounts. Uses the multi-tenant "common" endpoint; for one organization replace "common" ' +
      'in discoveryUrl and "{tenantid}" in issuer with your tenant id. Register the callback URI as a Web redirect URI.',
    config: {
      kind: 'oidc',
      issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
      discoveryUrl: 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration',
      scopes: ['openid', 'email', 'profile'],
      claims: { subject: 'sub', email: 'email', emailVerified: null, name: 'name', givenName: 'given_name', familyName: 'family_name', picture: null },
      pkce: true,
      tokenAuthMethod: 'client_secret_post',
      idTokenAlgs: ['RS256'],
    },
  },
  facebook: {
    id: 'facebook',
    displayName: 'Facebook',
    notes:
      'Facebook Login as OAuth 2.0 + the Graph API /me endpoint. Graph sends no email_verified flag, so addresses are ' +
      'unverified unless you turn on trustEmail.',
    config: {
      kind: 'oauth2',
      issuer: 'https://www.facebook.com',
      authorizationEndpoint: 'https://www.facebook.com/v19.0/dialog/oauth',
      tokenEndpoint: 'https://graph.facebook.com/v19.0/oauth/access_token',
      userinfoEndpoint: 'https://graph.facebook.com/v19.0/me?fields=id,name,first_name,last_name,email,picture.type(large)',
      scopes: ['email', 'public_profile'],
      claims: {
        subject: 'id',
        email: 'email',
        emailVerified: null,
        name: 'name',
        givenName: 'first_name',
        familyName: 'last_name',
        picture: 'picture.data.url',
      },
      pkce: true,
      tokenAuthMethod: 'client_secret_post',
      userinfoAuth: 'bearer',
    },
  },
  line: {
    id: 'line',
    displayName: 'LINE',
    notes:
      'LINE Login v2.1 (OpenID Connect). clientId is the channel ID, the client secret is the channel secret. The email ' +
      'scope needs LINE approval; LINE sends no email_verified flag.',
    config: {
      kind: 'oidc',
      issuer: 'https://access.line.me',
      discoveryUrl: 'https://access.line.me/.well-known/openid-configuration',
      scopes: ['openid', 'profile', 'email'],
      claims: { subject: 'sub', email: 'email', emailVerified: null, name: 'name', givenName: null, familyName: null, picture: 'picture' },
      pkce: true,
      tokenAuthMethod: 'client_secret_post',
      // LINE signs web-login ID tokens with the channel secret (HS256) or ES256.
      idTokenAlgs: ['ES256', 'HS256'],
    },
  },
  zalo: {
    id: 'zalo',
    displayName: 'Zalo',
    notes:
      'Zalo Social API v4 (OAuth 2.0 + PKCE). clientId is the Zalo app id, the client secret is the app secret key. Zalo ' +
      'releases no email address, so accounts are created without one (emailOptional) and are never linked by email.',
    config: {
      kind: 'oauth2',
      issuer: 'https://oauth.zaloapp.com',
      authorizationEndpoint: 'https://oauth.zaloapp.com/v4/permission',
      tokenEndpoint: 'https://oauth.zaloapp.com/v4/access_token',
      userinfoEndpoint: 'https://graph.zalo.me/v2.0/me?fields=id,name,picture',
      scopes: [],
      claims: { subject: 'id', email: null, emailVerified: null, name: 'name', givenName: null, familyName: null, picture: 'picture.data.url' },
      pkce: true,
      clientIdParam: 'app_id',
      tokenAuthMethod: 'client_secret_header',
      tokenSecretHeader: 'secret_key',
      userinfoAuth: 'header',
      userinfoTokenParam: 'access_token',
      emailOptional: true,
    },
  },
};

export function genericPreset(id: unknown): GenericPreset | null {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(GENERIC_PRESETS, id) ? GENERIC_PRESETS[id]! : null;
}
