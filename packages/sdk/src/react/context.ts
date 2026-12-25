import { createContext } from "react";

import type { AuthClient } from "../auth/client";
import type { OidcClient } from "../auth/oidc";

/** The `createAuthClient` instance from `<AuthProvider>`. */
export const AuthContext = createContext<AuthClient | null>(null);

/** The `createOidcClient` instance from `<OidcProvider>`. */
export const OidcContext = createContext<OidcClient | null>(null);
