---
paths:
  - "frontend/**"
---

# Frontend rules

- This Next.js version (16.x) has breaking changes compared with what you may know. Before writing frontend code, read the relevant guide in `frontend/node_modules/next/dist/docs/` and follow its deprecation notices. This comes from `frontend/AGENTS.md`.
- `cacheComponents` and `partialPrefetching` are turned on in `next.config.ts`. Check the bundled docs for how they affect data fetching and caching before you write server components.
- Read the API base URL from `process.env.NEXT_PUBLIC_API_URL`, never hardcode it. Send API requests with `credentials: "include"`, because the backend authenticates with cookies.
- `next dev` regenerates `frontend/AGENTS.md`, so leave its managed blocks alone.
