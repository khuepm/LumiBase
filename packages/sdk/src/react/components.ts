/**
 * Prebuilt auth components: `<SignIn/>`, `<SignUp/>`, `<UserButton/>`,
 * `<OrganizationSwitcher/>`.
 *
 * - Default behaviour is the hosted login: with an OIDC client (prop or
 *   `<OidcProvider>`) the components redirect to the provider. Embedded
 *   forms (`mode="embedded"`) use the `createAuthClient` methods instead.
 * - Unstyled: semantic HTML with `lb-auth-*` class names and no inline
 *   styles. `authThemeCss` is a small optional theme driven by CSS variables.
 * - Accessible: every field has a label, errors are announced (`role=alert`),
 *   focus moves to the next step, and the user menu follows the WAI-ARIA menu
 *   button pattern (Enter/Space/arrows/Home/End/Escape).
 * - No dependency besides React.
 */

import {
  createElement as h,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import type { AuthClient, AuthState, SignInChallenge } from "../auth/client";
import { tryDecodeClaims } from "../auth/encoding";
import type { OidcClient, OidcSignInOptions, OidcState } from "../auth/oidc";
import { AuthContext, OidcContext } from "./context";

// ── labels & theme ───────────────────────────────────────────────────────

export interface AuthLabels {
  signIn: string;
  signUp: string;
  signOut: string;
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  code: string;
  verify: string;
  continueWith: string;
  account: string;
  organization: string;
  checkEmail: string;
  codeSent: string;
  codeRejected: string;
  unsupportedFactor: string;
  working: string;
}

const DEFAULT_LABELS: AuthLabels = {
  signIn: "Sign in",
  signUp: "Create account",
  signOut: "Sign out",
  email: "Email",
  password: "Password",
  firstName: "First name",
  lastName: "Last name",
  code: "Authentication code",
  verify: "Verify",
  continueWith: "Continue",
  account: "Account",
  organization: "Organization",
  checkEmail: "Check your email for a link to activate your account, then sign in.",
  codeSent: "We sent a code to your email.",
  codeRejected: "That code was not accepted. Sign in again to get a new challenge.",
  unsupportedFactor: "This account needs a second factor this form does not offer. Use the hosted sign-in.",
  working: "Working…",
};

/**
 * An optional theme. Inject it once (`<style>{authThemeCss}</style>` or your
 * CSS pipeline) and tune it with the variables; without it the components are
 * unstyled.
 */
export const authThemeCss = `
[data-lb-auth] {
  --lb-auth-font: inherit;
  --lb-auth-text: #111827;
  --lb-auth-muted: #4b5563;
  --lb-auth-bg: #ffffff;
  --lb-auth-border: #d1d5db;
  --lb-auth-primary: #1d4ed8;
  --lb-auth-primary-text: #ffffff;
  --lb-auth-danger: #b91c1c;
  --lb-auth-radius: 8px;
  --lb-auth-gap: 12px;
  --lb-auth-focus: 0 0 0 3px rgba(29, 78, 216, 0.35);
  font-family: var(--lb-auth-font);
  color: var(--lb-auth-text);
}
@media (prefers-color-scheme: dark) {
  [data-lb-auth] {
    --lb-auth-text: #f3f4f6; --lb-auth-muted: #9ca3af; --lb-auth-bg: #111827;
    --lb-auth-border: #374151; --lb-auth-primary: #60a5fa; --lb-auth-primary-text: #111827; --lb-auth-danger: #f87171;
  }
}
[data-lb-auth] form, [data-lb-auth].lb-auth-panel { display: grid; gap: var(--lb-auth-gap); max-width: 24rem; }
[data-lb-auth] label { display: grid; gap: 4px; font-size: 0.875rem; color: var(--lb-auth-muted); }
[data-lb-auth] input, [data-lb-auth] select {
  font: inherit; color: var(--lb-auth-text); background: var(--lb-auth-bg);
  border: 1px solid var(--lb-auth-border); border-radius: var(--lb-auth-radius); padding: 8px 10px;
}
[data-lb-auth] .lb-auth-button {
  font: inherit; cursor: pointer; border: 1px solid transparent; border-radius: var(--lb-auth-radius);
  padding: 8px 14px; background: var(--lb-auth-primary); color: var(--lb-auth-primary-text);
}
[data-lb-auth] .lb-auth-button[disabled] { opacity: 0.6; cursor: progress; }
[data-lb-auth] :focus-visible { outline: none; box-shadow: var(--lb-auth-focus); }
[data-lb-auth] .lb-auth-error { color: var(--lb-auth-danger); margin: 0; }
[data-lb-auth] .lb-auth-status { color: var(--lb-auth-muted); margin: 0; }
.lb-auth-userbutton { position: relative; display: inline-block; }
.lb-auth-userbutton-trigger {
  display: inline-flex; align-items: center; gap: 8px; font: inherit; color: inherit; cursor: pointer;
  background: transparent; border: 1px solid var(--lb-auth-border); border-radius: 999px; padding: 4px 10px 4px 4px;
}
.lb-auth-avatar {
  inline-size: 28px; block-size: 28px; border-radius: 50%; object-fit: cover; display: inline-grid; place-items: center;
  background: var(--lb-auth-primary); color: var(--lb-auth-primary-text); font-size: 0.75rem; font-weight: 600;
}
.lb-auth-userbutton-popover {
  position: absolute; inset-inline-end: 0; margin-top: 6px; min-inline-size: 14rem; z-index: 50;
  background: var(--lb-auth-bg); border: 1px solid var(--lb-auth-border); border-radius: var(--lb-auth-radius);
  padding: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}
.lb-auth-userbutton-identity { padding: 6px 8px; font-size: 0.875rem; }
.lb-auth-userbutton-identity span { display: block; color: var(--lb-auth-muted); }
.lb-auth-menu { display: grid; }
.lb-auth-menuitem {
  font: inherit; color: inherit; text-align: start; background: transparent; border: 0;
  border-radius: calc(var(--lb-auth-radius) - 2px); padding: 8px; cursor: pointer;
}
.lb-auth-menuitem:hover, .lb-auth-menuitem:focus-visible { background: color-mix(in srgb, var(--lb-auth-primary) 12%, transparent); }
`;

function useLabels(overrides?: Partial<AuthLabels>): AuthLabels {
  return overrides ? { ...DEFAULT_LABELS, ...overrides } : DEFAULT_LABELS;
}

function cx(...names: Array<string | undefined | false>): string {
  return names.filter(Boolean).join(" ");
}

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Something went wrong.";
}

// ── clients & identity ───────────────────────────────────────────────────

interface ClientProps {
  /** Hosted login client. Default: `<OidcProvider>`. */
  oidc?: OidcClient;
  /** `createAuthClient` instance for embedded forms. Default: `<AuthProvider>`. */
  auth?: AuthClient;
}

type StateSource = { subscribe(fn: () => void): () => void; getState(): AuthState | OidcState };

const LOADING: AuthState = { status: "loading", session: null };
const noopSubscribe = () => () => {};
const loadingState = () => LOADING;

function useClients(props: ClientProps) {
  const oidcFromContext = useContext(OidcContext);
  const authFromContext = useContext(AuthContext);
  const oidc = props.oidc ?? oidcFromContext;
  const auth = props.auth ?? authFromContext;
  const source: StateSource | null = oidc ?? auth;
  const state = useSyncExternalStore(source?.subscribe ?? noopSubscribe, source?.getState ?? loadingState, loadingState);
  return { oidc, auth, state };
}

interface Identity {
  name: string;
  email: string | null;
  picture: string | null;
  /** Claims to read organizations from (ID token, or the LumiBase access token). */
  claims: Record<string, unknown>;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function identityOf(state: AuthState | OidcState): Identity | null {
  const session = state.session;
  if (!session) return null;
  if ("claims" in session) {
    const c = session.claims;
    const full = [str(c.given_name), str(c.family_name)].filter(Boolean).join(" ");
    const email = str(c.email);
    return {
      name: str(c.name) ?? (full || null) ?? str(c.preferred_username) ?? email ?? c.sub,
      email,
      picture: str(c.picture),
      claims: c,
    };
  }
  const u = session.user;
  const full = [str(u?.firstName), str(u?.lastName)].filter(Boolean).join(" ");
  const claims = (tryDecodeClaims(session.accessToken) ?? {}) as Record<string, unknown>;
  const email = str(u?.email) ?? str(claims.email);
  return { name: full || email || "Account", email, picture: str(u?.avatar), claims };
}

function initialsOf(name: string): string {
  const parts = name.split(/[\s@._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : (parts[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

// ── <SignIn/> ────────────────────────────────────────────────────────────

export interface SignInProps extends ClientProps {
  /**
   * `redirect` (default when an OIDC client is available): a button to the
   * hosted login page. `embedded`: an email + password form on this page
   * (with a TOTP or email-code second step), using the auth client.
   */
  mode?: "redirect" | "embedded";
  /** Redirect mode: go to the provider as soon as the component mounts. */
  autoRedirect?: boolean;
  /** Redirect mode: where to land after the callback. */
  returnTo?: string;
  /** Redirect mode: extra sign-in options (`loginHint`, `prompt`, `params`). */
  signInOptions?: OidcSignInOptions;
  /** Embedded mode: called after a successful sign-in. */
  onSignedIn?: () => void;
  onError?: (error: unknown) => void;
  labels?: Partial<AuthLabels>;
  className?: string;
  /** Rendered instead when already signed in. Default: nothing. */
  signedIn?: ReactNode;
}

function RedirectButton(props: {
  oidc: OidcClient;
  label: string;
  working: string;
  start: (oidc: OidcClient) => Promise<unknown>;
  auto?: boolean;
  onError?: (error: unknown) => void;
  className: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const go = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await props.start(props.oidc);
    } catch (err) {
      setError(messageOf(err));
      props.onError?.(err);
    } finally {
      setBusy(false);
    }
  }, [props.oidc, props.start, props.onError]);
  useEffect(() => {
    if (props.auto && !started.current) {
      started.current = true;
      void go();
    }
  }, [props.auto, go]);
  return h(
    "div",
    { className: props.className, "data-lb-auth": "" },
    h(
      "button",
      { type: "button", className: "lb-auth-button", onClick: () => void go(), disabled: busy, "aria-busy": busy || undefined },
      busy ? props.working : props.label,
    ),
    error ? h("p", { role: "alert", className: "lb-auth-error" }, error) : null,
  );
}

function missingClient(component: string, needs: string): never {
  throw new Error(`<${component}>: ${needs}`);
}

export function SignIn(props: SignInProps) {
  const { oidc, auth, state } = useClients(props);
  const labels = useLabels(props.labels);
  const mode = props.mode ?? (oidc ? "redirect" : "embedded");
  if (state.status === "signed_in") return (props.signedIn ?? null) as ReturnType<typeof h> | null;
  if (mode === "redirect") {
    if (!oidc) missingClient("SignIn", "redirect mode needs an OIDC client (`oidc` prop or <OidcProvider>).");
    return h(RedirectButton, {
      oidc,
      label: labels.signIn,
      working: labels.working,
      auto: props.autoRedirect,
      onError: props.onError,
      className: cx("lb-auth lb-auth-signin", props.className),
      start: (client) => client.signIn({ ...props.signInOptions, ...(props.returnTo ? { returnTo: props.returnTo } : {}) }),
    });
  }
  if (!auth) missingClient("SignIn", "embedded mode needs an auth client (`auth` prop or <AuthProvider>).");
  return h(EmbeddedSignIn, { auth, labels, props });
}

function EmbeddedSignIn({ auth, labels, props }: { auth: AuthClient; labels: AuthLabels; props: SignInProps }) {
  const id = useId();
  const [challenge, setChallenge] = useState<SignInChallenge | null>(null);
  const [factor, setFactor] = useState<"totp" | "email_otp" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const firstField = useRef<HTMLInputElement | null>(null);
  const codeField = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    (challenge ? codeField : firstField).current?.focus();
  }, [challenge]);

  const fail = (err: unknown) => {
    setError(messageOf(err));
    props.onError?.(err);
  };

  async function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const result = await auth.signIn.password({ email: String(form.get("email") ?? ""), password: String(form.get("password") ?? "") });
      if (result.status === "signed_in") return props.onSignedIn?.();
      const methods = result.challenge.methods;
      if (methods.includes("totp")) setFactor("totp");
      else if (methods.includes("email_otp")) {
        await auth.mfa.sendEmailCode({ challengeToken: result.challenge.challengeToken });
        setNotice(labels.codeSent);
        setFactor("email_otp");
      } else {
        setError(labels.unsupportedFactor);
        return;
      }
      setChallenge(result.challenge);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge) return;
    const code = String(new FormData(event.currentTarget).get("code") ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      if (factor === "email_otp") await auth.mfa.verifyEmailCode({ challengeToken: challenge.challengeToken, code });
      else await auth.mfa.verifyTotp({ challengeToken: challenge.challengeToken, code });
      props.onSignedIn?.();
    } catch (err) {
      // A challenge is single-use: any attempt spends it. Back to step one.
      setChallenge(null);
      setFactor(null);
      setNotice(null);
      setError(labels.codeRejected);
      props.onError?.(err);
    } finally {
      setBusy(false);
    }
  }

  const headingId = `${id}-title`;
  const errorId = `${id}-error`;
  const described = error ? errorId : undefined;
  const field = (name: string, label: string, input: Record<string, unknown>) =>
    h("label", { htmlFor: `${id}-${name}` }, label, h("input", { id: `${id}-${name}`, name, "aria-describedby": described, ...input }));

  return h(
    "div",
    { className: cx("lb-auth lb-auth-signin lb-auth-panel", props.className), "data-lb-auth": "" },
    h("h2", { id: headingId, className: "lb-auth-title" }, labels.signIn),
    !challenge
      ? h(
          "form",
          { "aria-labelledby": headingId, onSubmit: submitPassword, noValidate: false },
          field("email", labels.email, { type: "email", autoComplete: "username", required: true, ref: firstField }),
          field("password", labels.password, { type: "password", autoComplete: "current-password", required: true }),
          h("button", { type: "submit", className: "lb-auth-button", disabled: busy, "aria-busy": busy || undefined }, busy ? labels.working : labels.signIn),
        )
      : h(
          "form",
          { "aria-labelledby": headingId, onSubmit: submitCode },
          notice ? h("p", { role: "status", className: "lb-auth-status" }, notice) : null,
          field("code", labels.code, {
            type: "text",
            inputMode: "numeric",
            autoComplete: "one-time-code",
            required: true,
            ref: codeField,
          }),
          h("button", { type: "submit", className: "lb-auth-button", disabled: busy, "aria-busy": busy || undefined }, busy ? labels.working : labels.verify),
        ),
    error ? h("p", { id: errorId, role: "alert", className: "lb-auth-error" }, error) : null,
  );
}

// ── <SignUp/> ────────────────────────────────────────────────────────────

export interface SignUpProps extends ClientProps {
  /** `redirect` (default with an OIDC client): the provider's sign-up page. `embedded`: a form. */
  mode?: "redirect" | "embedded";
  autoRedirect?: boolean;
  returnTo?: string;
  signInOptions?: OidcSignInOptions;
  /** Embedded mode: ask for first and last name. Default `true`. */
  collectName?: boolean;
  /** Embedded mode: called once the account exists (verification email sent). */
  onSignedUp?: (email: string) => void;
  onError?: (error: unknown) => void;
  labels?: Partial<AuthLabels>;
  className?: string;
  signedIn?: ReactNode;
}

export function SignUp(props: SignUpProps) {
  const { oidc, auth, state } = useClients(props);
  const labels = useLabels(props.labels);
  const mode = props.mode ?? (oidc ? "redirect" : "embedded");
  if (state.status === "signed_in") return (props.signedIn ?? null) as ReturnType<typeof h> | null;
  if (mode === "redirect") {
    if (!oidc) missingClient("SignUp", "redirect mode needs an OIDC client (`oidc` prop or <OidcProvider>).");
    return h(RedirectButton, {
      oidc,
      label: labels.signUp,
      working: labels.working,
      auto: props.autoRedirect,
      onError: props.onError,
      className: cx("lb-auth lb-auth-signup", props.className),
      start: (client) => client.signUp({ ...props.signInOptions, ...(props.returnTo ? { returnTo: props.returnTo } : {}) }),
    });
  }
  if (!auth) missingClient("SignUp", "embedded mode needs an auth client (`auth` prop or <AuthProvider>).");
  return h(EmbeddedSignUp, { auth, labels, props });
}

function EmbeddedSignUp({ auth, labels, props }: { auth: AuthClient; labels: AuthLabels; props: SignUpProps }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const doneRef = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "");
    const firstName = String(form.get("firstName") ?? "").trim();
    const lastName = String(form.get("lastName") ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      await auth.signUp({
        email,
        password: String(form.get("password") ?? ""),
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
      });
      setDone(true);
      props.onSignedUp?.(email);
    } catch (err) {
      setError(messageOf(err));
      props.onError?.(err);
    } finally {
      setBusy(false);
    }
  }

  const headingId = `${id}-title`;
  const errorId = `${id}-error`;
  const described = error ? errorId : undefined;
  const field = (name: string, label: string, input: Record<string, unknown>) =>
    h("label", { htmlFor: `${id}-${name}` }, label, h("input", { id: `${id}-${name}`, name, "aria-describedby": described, ...input }));
  const collectName = props.collectName !== false;

  return h(
    "div",
    { className: cx("lb-auth lb-auth-signup lb-auth-panel", props.className), "data-lb-auth": "" },
    h("h2", { id: headingId, className: "lb-auth-title" }, labels.signUp),
    done
      ? h("p", { role: "status", className: "lb-auth-status", tabIndex: -1, ref: doneRef }, labels.checkEmail)
      : h(
          "form",
          { "aria-labelledby": headingId, onSubmit: submit },
          collectName ? field("firstName", labels.firstName, { type: "text", autoComplete: "given-name" }) : null,
          collectName ? field("lastName", labels.lastName, { type: "text", autoComplete: "family-name" }) : null,
          field("email", labels.email, { type: "email", autoComplete: "email", required: true }),
          field("password", labels.password, { type: "password", autoComplete: "new-password", required: true }),
          h("button", { type: "submit", className: "lb-auth-button", disabled: busy, "aria-busy": busy || undefined }, busy ? labels.working : labels.signUp),
        ),
    error ? h("p", { id: errorId, role: "alert", className: "lb-auth-error" }, error) : null,
  );
}

// ── <UserButton/> ────────────────────────────────────────────────────────

export interface UserButtonMenuItem {
  label: string;
  onSelect: () => void;
}

export interface UserButtonProps extends ClientProps {
  /** Items above "Sign out" (profile, settings, …). */
  menuItems?: UserButtonMenuItem[];
  /** Show the name next to the avatar. Default `true`. */
  showName?: boolean;
  /** Called after signing out (the OIDC client may already be navigating to the provider). */
  onSignedOut?: () => void;
  labels?: Partial<AuthLabels>;
  className?: string;
}

/** The signed-in user's avatar and a menu with "Sign out". Renders nothing when signed out. */
export function UserButton(props: UserButtonProps) {
  const { oidc, auth, state } = useClients(props);
  const labels = useLabels(props.labels);
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const items = useRef<Array<HTMLButtonElement | null>>([]);
  const focusOnOpen = useRef<"first" | "last">("first");

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) trigger.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const list = items.current.filter(Boolean) as HTMLButtonElement[];
    (focusOnOpen.current === "last" ? list[list.length - 1] : list[0])?.focus();
    const onPointer = (event: Event) => {
      if (root.current && !root.current.contains(event.target as Node)) close(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("touchstart", onPointer);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("touchstart", onPointer);
    };
  }, [open, close]);

  const identity = identityOf(state);
  if (state.status !== "signed_in" || !identity) return null;

  const signOut = async () => {
    close(false);
    try {
      if (oidc) await oidc.signOut();
      else await auth?.signOut();
    } finally {
      props.onSignedOut?.();
    }
  };
  const menu: UserButtonMenuItem[] = [...(props.menuItems ?? []), { label: labels.signOut, onSelect: () => void signOut() }];
  items.current = items.current.slice(0, menu.length);

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusOnOpen.current = event.key === "ArrowUp" ? "last" : "first";
      setOpen(true);
    }
  };
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items.current.filter(Boolean) as HTMLButtonElement[];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => {
      event.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Tab") close(false);
  };

  const menuId = `${id}-menu`;
  const triggerId = `${id}-trigger`;
  const avatar = identity.picture
    ? h("img", { className: "lb-auth-avatar", src: identity.picture, alt: "", width: 28, height: 28 })
    : h("span", { className: "lb-auth-avatar", "aria-hidden": true }, initialsOf(identity.name));

  return h(
    "div",
    { className: cx("lb-auth lb-auth-userbutton", props.className), "data-lb-auth": "", ref: root },
    h(
      "button",
      {
        type: "button",
        id: triggerId,
        ref: trigger,
        className: "lb-auth-userbutton-trigger",
        "aria-haspopup": "menu",
        "aria-expanded": open,
        "aria-controls": open ? menuId : undefined,
        "aria-label": `${labels.account}: ${identity.name}`,
        onClick: () => {
          focusOnOpen.current = "first";
          setOpen((v) => !v);
        },
        onKeyDown: onTriggerKey,
      },
      avatar,
      props.showName === false ? null : h("span", { className: "lb-auth-userbutton-name" }, identity.name),
    ),
    open
      ? h(
          "div",
          { className: "lb-auth-userbutton-popover" },
          h(
            "div",
            { className: "lb-auth-userbutton-identity" },
            h("strong", null, identity.name),
            identity.email && identity.email !== identity.name ? h("span", null, identity.email) : null,
          ),
          h(
            "div",
            { id: menuId, role: "menu", "aria-labelledby": triggerId, className: "lb-auth-menu", onKeyDown: onMenuKey },
            ...menu.map((item, i) =>
              h(
                "button",
                {
                  key: `${i}:${item.label}`,
                  type: "button",
                  role: "menuitem",
                  tabIndex: -1,
                  className: "lb-auth-menuitem",
                  ref: (el: HTMLButtonElement | null) => {
                    items.current[i] = el;
                  },
                  onClick: () => {
                    if (i < menu.length - 1) close(true);
                    item.onSelect();
                  },
                },
                item.label,
              ),
            ),
          ),
        )
      : null,
  );
}

// ── <OrganizationSwitcher/> ──────────────────────────────────────────────

export interface Organization {
  id: string;
  name: string;
}

export interface OrganizationClaims {
  current: Organization | null;
  organizations: Organization[];
}

function toOrg(value: unknown, fallbackName?: unknown): Organization | null {
  if (typeof value === "string" && value) return { id: value, name: str(fallbackName) ?? value };
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const id = str(o.id) ?? str(o.org_id) ?? str(o.organization_id);
    if (id) return { id, name: str(o.name) ?? str(o.display_name) ?? id };
  }
  return null;
}

/**
 * Organizations from token claims, by common conventions: a list in
 * `organizations` / `orgs` (ids, `{ id, name }` objects, or an id → name map)
 * and the active one in `org_id` / `organization_id` / `org` (+ `org_name` /
 * `organization_name`). Returns empty values when the claims carry none.
 */
export function readOrganizations(claims: Record<string, unknown> | null | undefined): OrganizationClaims {
  if (!claims) return { current: null, organizations: [] };
  const list: Organization[] = [];
  const raw = claims.organizations ?? claims.orgs;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const org = toOrg(item);
      if (org) list.push(org);
    }
  } else if (raw && typeof raw === "object") {
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const name = typeof value === "string" ? value : (value as { name?: unknown } | null)?.name;
      list.push({ id, name: str(name) ?? id });
    }
  }
  const current =
    toOrg(claims.org_id ?? claims.organization_id, claims.org_name ?? claims.organization_name) ?? toOrg(claims.org) ?? null;
  const seen = new Set<string>();
  const organizations = list.filter((o) => !seen.has(o.id) && seen.add(o.id));
  const resolved = current ? (organizations.find((o) => o.id === current.id) ?? current) : null;
  if (resolved && !seen.has(resolved.id)) organizations.unshift(resolved);
  return { current: resolved, organizations: organizations.slice(0, 100) };
}

export interface OrganizationSwitcherProps extends ClientProps {
  /** Switch to an organization. Default with an OIDC client: sign in again with `organizationParam`. */
  onSwitch?: (organizationId: string) => void | Promise<void>;
  /** Authorization parameter the provider reads the organization from. Default `organization`. */
  organizationParam?: string;
  /** Map your provider's claims (default: {@link readOrganizations}). */
  getOrganizations?: (claims: Record<string, unknown>) => OrganizationClaims;
  /** Rendered when the token carries no organization at all. Default: nothing. */
  fallback?: ReactNode;
  labels?: Partial<AuthLabels>;
  className?: string;
}

/**
 * The active organization and, when the token lists several, a native select
 * to switch. Degrades gracefully: one organization (or no way to switch) is
 * plain text, none renders `fallback` (nothing by default) — never an empty list.
 */
export function OrganizationSwitcher(props: OrganizationSwitcherProps) {
  const { oidc, state } = useClients(props);
  const labels = useLabels(props.labels);
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const identity = identityOf(state);
  if (state.status !== "signed_in" || !identity) return null;
  const { current, organizations } = (props.getOrganizations ?? readOrganizations)(identity.claims);
  const className = cx("lb-auth lb-auth-orgswitcher", props.className);
  if (!current && organizations.length === 0) return (props.fallback ?? null) as ReturnType<typeof h> | null;

  const switchTo =
    props.onSwitch ??
    (oidc
      ? (orgId: string) =>
          oidc
            .signIn({
              params: { [props.organizationParam ?? "organization"]: orgId },
              ...(typeof window !== "undefined" ? { returnTo: window.location.pathname + window.location.search } : {}),
            })
            .then(() => undefined)
      : null);

  if (organizations.length < 2 || !switchTo) {
    const shown = current ?? organizations[0]!;
    return h(
      "div",
      { className, "data-lb-auth": "" },
      h("span", { className: "lb-auth-orgswitcher-label" }, `${labels.organization}: `),
      h("span", { className: "lb-auth-orgswitcher-current" }, shown.name),
    );
  }

  const selectId = `${id}-org`;
  return h(
    "div",
    { className, "data-lb-auth": "" },
    h(
      "label",
      { htmlFor: selectId },
      labels.organization,
      h(
        "select",
        {
          id: selectId,
          value: current?.id ?? "",
          disabled: busy,
          "aria-busy": busy || undefined,
          onChange: async (event: { target: { value: string } }) => {
            const next = event.target.value;
            if (!next || next === current?.id) return;
            setBusy(true);
            setError(null);
            try {
              await switchTo(next);
            } catch (err) {
              setError(messageOf(err));
            } finally {
              setBusy(false);
            }
          },
        },
        current ? null : h("option", { value: "", disabled: true }, "—"),
        ...organizations.map((org) => h("option", { key: org.id, value: org.id }, org.name)),
      ),
    ),
    error ? h("p", { role: "alert", className: "lb-auth-error" }, error) : null,
  );
}
