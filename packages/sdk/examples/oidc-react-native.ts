// React Native / Expo: OIDC + PKCE through the system auth session.
// Needs `expo-web-browser`, `expo-secure-store`, and WebCrypto: `react-native-quick-crypto`
// (install() puts `crypto.getRandomValues` and `crypto.subtle` on globalThis).
import { createOidcClient, type AuthStorage, type OidcOpenUrl } from "@lumibase/sdk/oidc";

// Structural stand-ins for the Expo modules, so this file compiles without them.
declare const WebBrowser: {
  openAuthSessionAsync(url: string, redirectUrl?: string): Promise<{ type: string; url?: string }>;
  openBrowserAsync(url: string): Promise<unknown>;
};
declare const SecureStore: {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
};

const secureStorage: AuthStorage = {
  // SecureStore keys allow only [A-Za-z0-9._-].
  getItem: (key) => SecureStore.getItemAsync(key),
  setItem: (key, value) => SecureStore.setItemAsync(key, value),
  removeItem: (key) => SecureStore.deleteItemAsync(key),
};

const openUrl: OidcOpenUrl = async (url, { kind, returnUrl }) => {
  const result = await WebBrowser.openAuthSessionAsync(url, returnUrl);
  if (kind === "sign_out") return undefined;
  // The redirect URL comes back here; the client finishes the sign-in itself.
  return result.type === "success" && result.url ? result.url : null;
};

export const oidc = createOidcClient({
  issuer: "https://login.example.com",
  clientId: "my-app",
  redirectUri: "myapp://callback",
  postLogoutRedirectUri: "myapp://signed-out",
  storage: secureStorage,
  openUrl,
});

export async function signIn() {
  const result = await oidc.signIn();
  if (result.status === "signed_in") console.log("Hello", result.session.claims.name);
}
