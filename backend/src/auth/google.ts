import { OAuth2Client } from "google-auth-library";
import { env } from "../env.js";
import { HttpError } from "../errors.js";

export type GoogleIdentity = { sub: string; email: string };

// Turns the ID token the frontend got from Google Identity Services into a
// verified identity, or throws an HttpError. Injectable so tests can fake it.
export type GoogleVerifier = (idToken: string) => Promise<GoogleIdentity>;

const client = new OAuth2Client();

export const verifyGoogleIdToken: GoogleVerifier = async (idToken) => {
  // Empty string counts as unset.
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError(503, "Google sign-in is not configured");

  let payload;
  try {
    // Checks the signature against Google's public keys, plus aud, iss and exp.
    const ticket = await client.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch {
    throw new HttpError(401, "Invalid Google credential");
  }
  if (!payload?.sub || !payload.email || payload.email_verified !== true) {
    throw new HttpError(401, "Invalid Google credential");
  }
  return { sub: payload.sub, email: payload.email };
};
