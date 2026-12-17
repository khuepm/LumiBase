import { createAuthMiddleware } from "@lumibase/sdk/next";
import { lumibase } from "./lumibase";

// Keeps the session cookie fresh and sends signed-out visitors of /account to /sign-in.
export default createAuthMiddleware({ ...lumibase, isProtected: (req) => req.nextUrl.pathname.startsWith("/account") });
export const config = { matcher: ["/((?!_next/|favicon.ico).*)"] };
