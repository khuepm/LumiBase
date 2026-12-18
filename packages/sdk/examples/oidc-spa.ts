// Web SPA quickstart: hosted login with OIDC + PKCE.
import { createOidcClient } from "@lumibase/sdk/oidc";

export const oidc = createOidcClient({
  issuer: "https://login.example.com",
  clientId: "my-spa",
  redirectUri: `${location.origin}/callback`,
  postLogoutRedirectUri: `${location.origin}/`,
  // Your API gets the access token from oidc.fetch; no other origin does.
  resourceOrigins: ["https://api.example.com"],
});

// Sign-in button: to the hosted login page.
export const signIn = () => oidc.signIn({ returnTo: location.pathname });

// On /callback: finish (state, iss, PKCE, ID token), then go back.
export async function onCallbackPage() {
  if (!oidc.isRedirectCallback()) return;
  const { returnTo } = await oidc.handleRedirectCallback();
  history.replaceState(null, "", returnTo ?? "/");
}

oidc.onAuthStateChange((event, session) => {
  console.log(event, session?.claims.email ?? "signed out");
});

export const loadItems = () => oidc.fetch("https://api.example.com/items").then((r) => r.json());

export const signOut = () => oidc.signOut();
