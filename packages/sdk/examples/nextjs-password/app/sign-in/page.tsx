import { signIn } from "./actions";

export default async function SignIn({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  return (
    <form action={signIn}>
      {error && <p role="alert">Wrong email or password.</p>}
      <input name="email" type="email" autoComplete="username" required />
      <input name="password" type="password" autoComplete="current-password" required />
      <input name="next" type="hidden" value={next ?? "/account"} />
      <button type="submit">Sign in</button>
    </form>
  );
}
