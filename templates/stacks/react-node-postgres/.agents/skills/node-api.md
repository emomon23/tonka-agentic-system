# Skill: Node API (server/)

- Fastify + TypeScript (ES modules). Routes live under `/api/...`; register them in `server/src/app.ts` or a module it imports.
- `buildApp({ pool })` takes its dependencies, so tests can pass fakes. Never open a database connection in a test.
- Validate input and return `400 { "error": "...", "field": "..." }` for bad input.
- SQL only through the `pg` pool; parameterized queries (`$1`), never string concatenation.
- Tests: Vitest in `server/tests/*.test.ts`, using `app.inject(...)`.
- Must pass: `npm run build --prefix server` and `npm test --prefix server`.
