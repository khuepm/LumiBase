"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createServerAuthClient } from "@lumibase/sdk/next";
import { lumibase } from "../../lumibase";

export async function signIn(form: FormData) {
  const auth = createServerAuthClient({ ...lumibase, cookies: await cookies() });
  const result = await auth.signIn
    .password({ email: String(form.get("email")), password: String(form.get("password")) })
    .catch(() => null);
  if (!result) redirect("/sign-in?error=credentials");
  if (result.status === "mfa_required") redirect(`/sign-in/mfa?challenge=${result.challenge.challengeToken}`);
  redirect(String(form.get("next") || "/account"));
}

export async function signOut() {
  await createServerAuthClient({ ...lumibase, cookies: await cookies() }).signOut();
  redirect("/");
}
