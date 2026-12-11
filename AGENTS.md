# AGENTS.md

## Project Conventions

- The Next.js App Router lives in `frontend/src/app/`. There's no `pages/` router.
- Use TypeScript (`.ts` / `.tsx`) for new files in both `frontend/` and `backend/`.
- Backend code is ESM with `NodeNext` resolution, so write relative imports with a `.js` extension (`import { db } from "./db/index.js"`).
- `backend/` and `frontend/` are separate packages. Install dependencies in the package that uses them (`npm --prefix backend install <pkg>`), never at the root.
- Keep changes minimal and focused on the task.
- Don't reformat unrelated files.
- Leave the managed blocks in `frontend/AGENTS.md` alone, because `next dev` regenerates them.
