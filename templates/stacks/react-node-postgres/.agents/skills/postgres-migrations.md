# Skill: Postgres migrations (db/migrations/)

- One new plain SQL file per change: `db/migrations/NNN_short_name.sql` with the next free number. Never edit an applied migration.
- Each file runs once, in a transaction, when the server starts (`server/src/migrate.ts`).
- Be safe to run on existing data: `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, nullable columns or defaults.
- snake_case names in SQL; the API returns camelCase JSON, mapped in the server.
