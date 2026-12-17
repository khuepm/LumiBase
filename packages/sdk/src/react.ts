/**
 * `@lumibase/sdk/react` — thin React bindings over the auth client.
 *
 * ```tsx
 * const auth = createAuthClient({ url, siteId });
 * <AuthProvider client={auth}><App /></AuthProvider>
 * const { status, session, user, auth } = useAuth();
 * ```
 *
 * The hooks only read client state (`useSyncExternalStore`), so the same
 * session is shared by every component and every tab. They hold no auth logic.
 */

import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from "react";

import type { AuthClient, AuthState, Session, SessionUser } from "./auth/client";

const AuthContext = createContext<AuthClient | null>(null);

const SERVER_STATE: AuthState = { status: "loading", session: null };

export function AuthProvider(props: { client: AuthClient; children?: ReactNode }) {
  return createElement(AuthContext.Provider, { value: props.client }, props.children);
}

function useClient(client?: AuthClient): AuthClient {
  const fromContext = useContext(AuthContext);
  const resolved = client ?? fromContext;
  if (!resolved) throw new Error("useAuth: wrap the tree in <AuthProvider client={…}> or pass a client.");
  return resolved;
}

export interface UseAuthResult extends AuthState {
  user: SessionUser | null;
  /** The client, for `auth.signIn.*`, `auth.signOut()`, … */
  auth: AuthClient;
}

/** Status, session and the client. Re-renders on sign-in, refresh and sign-out (any tab). */
export function useAuth(client?: AuthClient): UseAuthResult {
  const auth = useClient(client);
  const state = useSyncExternalStore(auth.subscribe, auth.getState, () => SERVER_STATE);
  return { ...state, user: state.session?.user ?? null, auth };
}

/** The session, or `null` (also while loading — check `useAuth().status`). */
export function useSession(client?: AuthClient): Session | null {
  return useAuth(client).session;
}

/** The signed-in user as of sign-in, or `null`. For the server's view call `auth.getUser()`. */
export function useUser(client?: AuthClient): SessionUser | null {
  return useAuth(client).user;
}
