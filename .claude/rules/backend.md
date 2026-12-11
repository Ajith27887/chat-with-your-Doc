---
paths:
  - "backend/**"
---

# Backend rules

- The backend is ESM with `NodeNext` resolution, so relative imports need a `.js` extension: `import { db } from "./db/index.js"`.
- It uses Express 5, where async handlers that throw or reject send the error to the error middleware. Don't wrap them in `try/catch` only to call `next(err)`.
- Get configuration from `process.env`. `dotenv/config` loads it in `src/index.ts`. Don't load dotenv again in other modules.
- `drizzle.config.ts` expects the schema at `src/db/schema.ts`. Keep it there.
