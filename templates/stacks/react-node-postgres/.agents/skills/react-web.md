# Skill: React web app (web/)

- Vite + React + TypeScript. One file per screen under `web/src/pages/` once there is more than one screen; shared UI in `web/src/components/`.
- Call the API with relative URLs (`/api/...`); nginx proxies `/api` to the server in production and Vite does it in development.
- Every screen shows loading, error and empty states. Errors say what went wrong and what to do.
- Colors come from CSS variables in `web/src/styles.css` (light and dark). Layout works from phone width up, with a 16px side gutter.
- Use real `button`, `a`, `label` and `input` elements.
- Tests: Vitest + Testing Library next to the component (`*.test.tsx`). Mock `fetch`. Test what a user sees.
- Must pass: `npm run build --prefix web` and `npm test --prefix web`.
