import type { RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { SESSION_COOKIE, verifySession } from "./session.js";

export type AuthUser = { id: string; email: string };

declare global {
  namespace Express {
    interface Request {
      // Set by requireAuth.
      user?: AuthUser;
    }
  }
}

// 401 unless the request carries a valid session cookie for a user that still
// exists. Sets req.user.
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  const userId = typeof token === "string" ? verifySession(token) : null;
  if (!userId) throw new HttpError(401, "Not authenticated");

  const [user] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new HttpError(401, "Not authenticated");

  req.user = user;
  next();
};
