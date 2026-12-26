'use client';

import type { CSSProperties } from 'react';
import { LumiPortal } from '@lumibase/portal/react';

/**
 * The member Portal (`@lumibase/portal`): a signup / sign-in form for visitors,
 * and for a signed-in member their account — newsletter toggles, tier switch,
 * sign out. It talks to the public `/api/v1/portal/*` endpoints straight from
 * the browser and needs no API key, so its two settings are `NEXT_PUBLIC_*`.
 *
 * The widget mounts in an effect: the server render is an empty host `<div>`.
 * With a missing or malformed URL / site id it renders nothing and warns once
 * in the console — it never throws into the page.
 */
export function Portal() {
  const url = process.env.NEXT_PUBLIC_LUMIBASE_URL ?? '';
  const siteId = process.env.NEXT_PUBLIC_LUMIBASE_SITE_ID ?? '';
  // Where the magic link lands. Must be registered (exact match) in the
  // site's member settings; this page reads the token and signs the member in.
  const redirectUri = process.env.NEXT_PUBLIC_LUMIBASE_PORTAL_REDIRECT_URI || undefined;

  return (
    <LumiPortal
      url={url}
      siteId={siteId}
      redirectUri={redirectUri}
      collectName
      // Theme tokens are plain CSS custom properties on the host element.
      style={{ '--lumi-portal-accent': '#0070f3', '--lumi-portal-radius': '12px' } as CSSProperties}
    />
  );
}
