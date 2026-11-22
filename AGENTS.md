<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

# Technical decisions

- **Frontend-only demo build.** No backend, auth, or live AI is wired up; all data comes from `src/data/fixtures.ts` via `src/lib/repo.ts` and must be labelled demo/simulated wherever it could be mistaken for real. Why: the brief explicitly forbids fabricating backend integration or exposing API keys.
- **Theme system** lives in `src/lib/theme.tsx` (ThemeProvider, light/dark/system, persisted under the `interview-coach-theme` localStorage key, class on `<html>`, no-flash inline script in `src/app/layout.tsx`). Why: one central provider, no competing implementations.
- **Design tokens** are exact Ocean & Teal hex values in `src/app/globals.css`; components use semantic Tailwind tokens only, never hardcoded colors. Why: canonical palette must stay consistent and themeable.
- **Routes** use Next.js App Router. The signed-in-app shell is the `(app)` route-group layout (`src/app/(app)/layout.tsx`); interview flow routes are standalone full-width pages under `src/app/interview/`.
- Interview configuration and locally created demo sessions persist in `localStorage` (keys prefixed `interview-coach-`); they are demo state, not a backend.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
