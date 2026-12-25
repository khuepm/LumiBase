import { getUser } from "@lumibase/sdk/next";
import { lumibase } from "../../lumibase";
import { signOut } from "../sign-in/actions";

export default async function Account() {
  const user = await getUser(lumibase); // the middleware already refreshed the session
  return (
    <form action={signOut}>
      <p>Signed in as {user?.email}</p>
      <button type="submit">Sign out</button>
    </form>
  );
}
