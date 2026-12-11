import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import type { GoogleVerifier } from "./auth/google.js";
import { createAuthRouter } from "./auth/routes.js";
import { createChatRouter } from "./chat/routes.js";
import type { ChatDeps } from "./chat/service.js";
import { createDocumentsRouter } from "./documents/routes.js";
import { env } from "./env.js";
import { errorHandler, notFound } from "./errors.js";

// verifyGoogle and chat are for tests; the app uses the real Google check,
// search and Gemini model by default.
export function createApp({ verifyGoogle, chat }: { verifyGoogle?: GoogleVerifier; chat?: Partial<ChatDeps> } = {}) {
  const app = express();

  app.use(cors({ origin: env.FRONTEND_URL, credentials: true }));
  app.use(express.json());
  app.use(cookieParser());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/auth", createAuthRouter({ verifyGoogle }));
  // Uploaded files are never served statically; only through checked routes.
  app.use("/documents", createDocumentsRouter());
  app.use("/conversations", createChatRouter(chat));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
