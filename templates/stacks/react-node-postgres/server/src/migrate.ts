import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import pg from 'pg'

// Applies db/migrations/NNN_name.sql in order, once each, tracked in schema_migrations.
export async function migrate(pool: pg.Pool, dir = process.env.MIGRATIONS_DIR ?? resolve(process.cwd(), '../db/migrations')) {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())')
  const done = new Set((await pool.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name))
  const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort()
  for (const f of files) {
    if (done.has(f)) continue
    const sql = await readFile(join(dir, f), 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f])
      await client.query('COMMIT')
    } catch (e) {
      await client.query('ROLLBACK')
      throw new Error(`migration ${f} failed: ${(e as Error).message}`)
    } finally {
      client.release()
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  migrate(pool)
    .then(() => pool.end())
    .catch((e) => {
      console.error(e.message)
      process.exit(1)
    })
}
