"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createServerAuthClient, safeNextPath } from "@lumibase/sdk/next";
import { lumibase } from "../../lumibase";

export async function signIn(form: FormData) {
  const jar = await cookies();
  const auth = createServerAuthClient({ ...lumibase, cookies: jar });
  const result = await auth.signIn
    .password({ email: String(form.get("email")), password: String(form.get("password")) })
    .catch(() => null);
  if (!result) redirect("/sign-in?error=credentials");
  if (result.status === "mfa_required") {
    // Keep the challenge out of the URL (history, logs): a short-lived httpOnly cookie for the MFA step.
    jar.set("lumibase-mfa", result.challenge.challengeToken, { httpOnly: true, secure: true, sameSite: "lax", path: "/sign-in", maxAge: result.challenge.expiresIn });
    redirect("/sign-in/mfa");
  }
  redirect(safeNextPath(form.get("next"), "/account")); // never an absolute URL from the query string
}

export async function signOut() {
  await createServerAuthClient({ ...lumibase, cookies: await cookies() }).signOut();
  redirect("/");
}
