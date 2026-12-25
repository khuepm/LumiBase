// Server side (Node ≥ 18, Workers, Edge): verify a session token without calling the CMS.
// Needs ES256 signing on the CMS (TOKEN_SIGNING_ACTIVE_KEY_ID), which publishes /.well-known/jwks.json.
import { TokenVerificationError, verifyAccessToken } from "@lumibase/sdk/server";

export async function userIdFrom(request: Request): Promise<string | null> {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
  if (!token) return null;
  try {
    const claims = await verifyAccessToken(token, {
      issuer: "https://cms.example.com",
      audience: "frontend",
      jwksUrl: "https://cms.example.com/.well-known/jwks.json",
    });
    return claims.userId ?? null;
  } catch (err) {
    if (err instanceof TokenVerificationError) return null; // err.code says why
    throw err;
  }
}
