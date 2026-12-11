import { Router } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { env } from "../env.js";
import { users } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { type GoogleVerifier, verifyGoogleIdToken } from "./google.js";
import { requireAuth } from "./require-auth.js";
import { clearSessionCookie, setSessionCookie, signSession } from "./session.js";

const googleBody = z.object({ credential: z.string().min(1) });

export function createAuthRouter({ verifyGoogle = verifyGoogleIdToken }: { verifyGoogle?: GoogleVerifier } = {}) {
  const router = Router();

  // Body: { credential }, the ID token from Google Identity Services. Creates
  // the user on first sign-in; later sign-ins match on google_sub and pick up
  // a changed email.
  router.post("/google", async (req, res) => {
    const { credential } = googleBody.parse(req.body);
    const identity = await verifyGoogle(credential);
    const email = identity.email.trim().toLowerCase();

    let user;
    try {
      [user] = await db
        .insert(users)
        .values({ email, googleSub: identity.sub })
        .onConflictDoUpdate({ target: users.googleSub, set: { email: sql`excluded.email` } })
        .returning({ id: users.id, email: users.email });
    } catch (e) {
      const cause = (e as { cause?: { code?: string; constraint?: string } }).cause;
      if (cause?.code === "23505" && cause.constraint === "users_email_unique") {
        throw new HttpError(409, "This email belongs to another account");
      }
      throw e;
    }

    setSessionCookie(res, signSession(user!.id));
    res.json({ user });
  });

  // Public settings the sign-in page needs. The client ID isn't a secret: Google
  // puts it in every ID token it issues for this app.
  router.get("/config", (_req, res) => {
    res.json({ googleClientId: env.GOOGLE_CLIENT_ID || null });
  });

  router.post("/logout", (_req, res) => {
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.get("/me", requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  return router;
}
