// Checks the auth API end to end over HTTP: `npm run test:auth`.
//
// Starts the real app on a free port with a fake Google verifier (real ID
// tokens can't be minted in a test), then checks that /auth/me returns 401
// without a valid session cookie and works with one, plus sign-in, re-sign-in
// and logout. A last check runs the real verifier on a malformed token.
// Deletes its users at the end. Exits 1 if any check fails.
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import type { GoogleVerifier } from "../auth/google.js";
import { signSession } from "../auth/session.js";
import { db, pool } from "../db/client.js";
import { users } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { env } from "../env.js";

let failed = 0;
function check(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) failed++;
}

const tag = randomUUID().slice(0, 8);
const sub = `sub-${tag}`;
// Credentials the fake verifier accepts, as the identity Google would vouch for.
const identities: Record<string, { sub: string; email: string }> = {
  good: { sub, email: `Auth-${tag}@Test-Auth.local` },
  renamed: { sub, email: `renamed-${tag}@test-auth.local` },
};
const fakeVerifier: GoogleVerifier = async (credential) => {
  const identity = identities[credential];
  if (!identity) throw new HttpError(401, "Invalid Google credential");
  return identity;
};

const server = createApp({ verifyGoogle: fakeVerifier }).listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

const me = (cookie?: string) =>
  fetch(`${base}/auth/me`, { headers: cookie ? { cookie } : {} });
const signIn = (credential?: string) =>
  fetch(`${base}/auth/google`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(credential === undefined ? {} : { credential }),
  });
// "session=<token>" from a Set-Cookie header.
const sessionCookie = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith("session="))?.split(";")[0];

try {
  console.log("Without a valid cookie");
  check("GET /auth/me with no cookie → 401", (await me()).status === 401);
  check("…with a garbage token → 401", (await me("session=not-a-jwt")).status === 401);
  const forged = jwt.sign({}, "wrong-secret", { subject: randomUUID(), expiresIn: 60 });
  check("…with a token signed by another secret → 401", (await me(`session=${forged}`)).status === 401);
  const expired = jwt.sign({ exp: Math.floor(Date.now() / 1000) - 60 }, env.JWT_SECRET, {
    subject: randomUUID(),
  });
  check("…with an expired token → 401", (await me(`session=${expired}`)).status === 401);
  check(
    "…with a valid token for a user that doesn't exist → 401",
    (await me(`session=${signSession(randomUUID())}`)).status === 401,
  );

  console.log("Sign-in");
  check("POST /auth/google without a credential → 400", (await signIn()).status === 400);
  check("…with a credential Google rejects → 401", (await signIn("bad")).status === 401);
  const first = await signIn("good");
  const firstBody = (await first.json()) as { user: { id: string; email: string } };
  check("…with a valid credential → 200", first.status === 200, String(first.status));
  check("…stores the email lowercased", firstBody.user?.email === identities.good!.email.toLowerCase());
  const setCookie = first.headers.getSetCookie().find((c) => c.startsWith("session=")) ?? "";
  check("…sets an HttpOnly cookie", /;\s*HttpOnly/i.test(setCookie));
  check("…with SameSite=Lax", /;\s*SameSite=Lax/i.test(setCookie));
  const cookie = sessionCookie(first)!;

  console.log("With the cookie");
  const meRes = await me(cookie);
  const meBody = (await meRes.json()) as { user: { id: string; email: string } };
  check("GET /auth/me → 200 with the signed-in user", meRes.status === 200 && meBody.user?.id === firstBody.user.id);

  const again = await signIn("renamed");
  const againBody = (await again.json()) as { user: { id: string; email: string } };
  check(
    "signing in again with the same Google account keeps the user id and updates the email",
    again.status === 200 &&
      againBody.user.id === firstBody.user.id &&
      againBody.user.email === identities.renamed!.email,
  );

  console.log("Logout");
  const out = await fetch(`${base}/auth/logout`, { method: "POST", headers: { cookie } });
  const cleared = out.headers.getSetCookie().find((c) => c.startsWith("session=")) ?? "";
  check("POST /auth/logout → 204 and clears the cookie", out.status === 204 && /Expires=Thu, 01 Jan 1970/i.test(cleared));

  console.log("Config");
  const config = (await (await fetch(`${base}/auth/config`)).json()) as { googleClientId: string | null };
  check(
    "GET /auth/config returns the Google client ID (or null when unset), without auth",
    config.googleClientId === (env.GOOGLE_CLIENT_ID || null),
  );

  console.log("Real Google verifier");
  const real = createApp().listen(0);
  await new Promise((resolve) => real.once("listening", resolve));
  const realRes = await fetch(`http://localhost:${(real.address() as AddressInfo).port}/auth/google`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential: "not.a.jwt" }),
  });
  real.close();
  const expected = env.GOOGLE_CLIENT_ID ? 401 : 503;
  check(
    `a malformed ID token is rejected (${expected}: GOOGLE_CLIENT_ID ${env.GOOGLE_CLIENT_ID ? "set" : "unset"})`,
    realRes.status === expected,
    String(realRes.status),
  );
} finally {
  server.close();
  await db.delete(users).where(eq(users.googleSub, sub));
  await pool.end();
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
