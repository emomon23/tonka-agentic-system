# __APP_NAME__

Built and maintained by Tonka Source Agents. Live at https://__APP_HOST__

## Develop
```bash
npm ci --prefix web && npm ci --prefix server
npm run dev --prefix server   # API on :3000 (set DATABASE_URL to use a database)
npm run dev --prefix web      # web on :5173, proxies /api to :3000
npm test --prefix web && npm test --prefix server
```

See `CONVENTIONS.md`, and `docs/history/` for what each story changed.
