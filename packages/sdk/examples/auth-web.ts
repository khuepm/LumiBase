// Browser quickstart: sign in, react to auth changes, call the API as the user.
import { createAuthClient, createLumiClient } from "@lumibase/sdk";

export const auth = createAuthClient({ url: "https://cms.example.com", siteId: "my-site" });

// The REST client sends the session's token and refreshes it when needed.
export const lumi = createLumiClient({ url: "https://cms.example.com", siteId: "my-site", token: "", fetcher: auth.fetch });

auth.onAuthStateChange((event, session) => {
  console.log(event, session?.user?.email ?? "signed out");
});

export async function signIn(email: string, password: string, askForCode: () => Promise<string>) {
  const result = await auth.signIn.password({ email, password });
  if (result.status === "mfa_required" && result.challenge.methods.includes("totp")) {
    await auth.mfa.verifyTotp({ challengeToken: result.challenge.challengeToken, code: await askForCode() });
  }
}

export const signInWithGoogle = () =>
  auth.signIn.social.start({ provider: "google", redirectUri: `${location.origin}/auth/callback` });

// On /auth/callback:
export const finishSocialSignIn = () => auth.signIn.social.callback();

export const signInWithPasskey = () => auth.signIn.passkey();
