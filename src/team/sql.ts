import type { DatabaseSync } from 'node:sqlite'

// The team store runs on Postgres (TEAM_DATABASE_URL) or, for small teams and tests, on
// the engine's own SQLite. Queries use $1, $2 ... placeholders and SQL both accept.

export interface SqlDb {
  readonly dialect: 'sqlite' | 'postgres'
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  run(sql: string, params?: unknown[]): Promise<number> // rows changed
  exec(sql: string): Promise<void>
  close?(): Promise<void>
}

export function sqliteDb(db: DatabaseSync): SqlDb {
  const conv = (sql: string) => sql.replace(/\$(\d+)/g, '?$1')
  const args = (p: unknown[]) => p.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v)) as (string | number | null)[]
  return {
    dialect: 'sqlite',
    all: async <T>(sql: string, params: unknown[] = []) => db.prepare(conv(sql)).all(...args(params)) as T[],
    run: async (sql, params = []) => Number(db.prepare(conv(sql)).run(...args(params)).changes),
    exec: async (sql) => void db.exec(sql),
  }
}

export async function postgresDb(url: string): Promise<SqlDb> {
  const { default: pg } = await import('pg')
  // BIGINT columns hold epoch milliseconds; read them as numbers.
  pg.types.setTypeParser(20, (v: string) => Number(v))
  const pool = new pg.Pool({ connectionString: url, max: 5 })
  await pool.query('SELECT 1')
  return {
    dialect: 'postgres',
    all: async <T>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[],
    run: async (sql, params = []) => (await pool.query(sql, params)).rowCount ?? 0,
    exec: async (sql) => void (await pool.query(sql)),
    close: () => pool.end(),
  }
}
