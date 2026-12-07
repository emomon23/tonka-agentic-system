# __APP_NAME__ conventions

- `web/`: React (Vite, TypeScript). `server/`: Node API (Fastify, TypeScript). `db/migrations/`: SQL migrations.
- The web app calls the API at `/api/...`.
- Tests sit with each part and must pass before anything merges: `npm test --prefix web`, `npm test --prefix server`.
- Agent configuration lives in `.agents/` (`project.yaml`, `skills/`). Story history lives in `docs/history/`.
- Never commit secrets. Database credentials come from `DATABASE_URL` at runtime.
