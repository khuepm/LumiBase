import { createElement, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import type { IdTokenClaims, OidcClient, OidcSession, OidcSignInResult, OidcState } from "../auth/oidc";
import { OidcContext } from "./context";

const SERVER_STATE: OidcState = { status: "loading", session: null };

export function OidcProvider(props: { client: OidcClient; children?: ReactNode }) {
  return createElement(OidcContext.Provider, { value: props.client }, props.children);
}

export interface UseOidcResult extends OidcState {
  claims: IdTokenClaims | null;
  /** The client, for `signIn()`, `signOut()`, `fetch`, … */
  client: OidcClient;
}

/** Status, session and verified ID-token claims. Re-renders on sign-in, refresh and sign-out (any tab). */
export function useOidc(client?: OidcClient): UseOidcResult {
  const fromContext = useContext(OidcContext);
  const resolved = client ?? fromContext;
  if (!resolved) throw new Error("useOidc: wrap the tree in <OidcProvider client={…}> or pass a client.");
  const state = useSyncExternalStore(resolved.subscribe, resolved.getState, () => SERVER_STATE);
  return { ...state, claims: state.session?.claims ?? null, client: resolved };
}

// One redemption per client and URL, even when React runs effects twice (StrictMode).
const redemptions = new WeakMap<OidcClient, Map<string, Promise<Extract<OidcSignInResult, { status: "signed_in" }>>>>();

function redeem(client: OidcClient, href: string) {
  let byUrl = redemptions.get(client);
  if (!byUrl) redemptions.set(client, (byUrl = new Map()));
  let p = byUrl.get(href);
  if (!p) {
    p = client.handleRedirectCallback(href);
    byUrl.set(href, p);
  }
  return p;
}

export interface OidcCallbackProps {
  client?: OidcClient;
  /** The callback URL. Default: the current page. */
  url?: string;
  /** Called once signed in. Default: `location.replace(returnTo ?? "/")`. */
  onSignedIn?: (session: OidcSession, returnTo: string | null) => void;
  onError?: (error: unknown) => void;
  /** Shown while the code is redeemed. */
  children?: ReactNode;
  labels?: { working?: string; failed?: string; retry?: string };
}

/**
 * Put this on the `redirectUri` page. It finishes the sign-in (state, iss,
 * PKCE, ID token) and hands over to `onSignedIn`. On failure it shows the
 * error and a button to start again.
 */
export function OidcCallback(props: OidcCallbackProps) {
  const { client } = useOidc(props.client);
  const [error, setError] = useState<string | null>(null);
  const handlers = useRef(props);
  handlers.current = props;
  useEffect(() => {
    const href = props.url ?? (typeof window !== "undefined" ? window.location.href : undefined);
    if (!href) return;
    let active = true;
    redeem(client, href).then(
      ({ session, returnTo }) => {
        if (!active) return;
        const done = handlers.current.onSignedIn;
        if (done) done(session, returnTo);
        else if (typeof window !== "undefined") window.location.replace(returnTo ?? "/");
      },
      (err: unknown) => {
        if (!active) return;
        handlers.current.onError?.(err);
        setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      active = false;
    };
  }, [client, props.url]);

  const labels = props.labels ?? {};
  if (error) {
    return createElement(
      "div",
      { className: "lb-auth lb-auth-callback", "data-lb-auth": "" },
      createElement("p", { role: "alert", className: "lb-auth-error" }, `${labels.failed ?? "Sign-in failed."} ${error}`),
      createElement(
        "button",
        { type: "button", className: "lb-auth-button", onClick: () => void client.signIn() },
        labels.retry ?? "Try again",
      ),
    );
  }
  return createElement(
    "div",
    { className: "lb-auth lb-auth-callback", "data-lb-auth": "", role: "status", "aria-live": "polite" },
    props.children ?? labels.working ?? "Signing you in…",
  );
}
