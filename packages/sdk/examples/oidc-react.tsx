// React: hosted login by default, prebuilt components, optional theme.
import { createOidcClient } from "@lumibase/sdk/oidc";
import { authThemeCss, OidcCallback, OidcProvider, OrganizationSwitcher, SignIn, SignUp, UserButton, useOidc } from "@lumibase/sdk/react";

const oidc = createOidcClient({
  issuer: "https://login.example.com",
  clientId: "my-spa",
  redirectUri: `${location.origin}/callback`,
  postLogoutRedirectUri: `${location.origin}/`,
});

function Header() {
  const { status } = useOidc();
  return (
    <header>
      {status === "signed_in" ? (
        <>
          <OrganizationSwitcher />
          <UserButton menuItems={[{ label: "Profile", onSelect: () => location.assign("/profile") }]} />
        </>
      ) : (
        <>
          <SignIn returnTo="/dashboard" />
          <SignUp />
        </>
      )}
    </header>
  );
}

export function App() {
  return (
    <OidcProvider client={oidc}>
      <style>{authThemeCss}</style>
      {location.pathname === "/callback" ? <OidcCallback /> : <Header />}
    </OidcProvider>
  );
}
