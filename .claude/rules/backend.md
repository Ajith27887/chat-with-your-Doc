---
paths:
  - "backend/**"
---

# Backend rules

- The backend is ESM with `NodeNext` resolution, so relative imports need a `.js` extension: `import { db } from "./db/index.js"`.
- It uses Express 5, where async handlers that throw or reject send the error to the error middleware. Don't wrap them in `try/catch` only to call `next(err)`.
- Read configuration through `env` from `src/env.ts`, not from `process.env` directly. `env.ts` loads `.env` and checks the values with zod at startup. To add a variable, add it to the schema in `env.ts` and to `.env.example`.
- To return an error, throw `new HttpError(status, message)` from `src/errors.ts`, or let a `ZodError` from `.parse()` propagate. The central `errorHandler` turns either into `{ error: { message, details? } }`.
- `drizzle.config.ts` expects the schema at `src/db/schema.ts`. Keep it there.
