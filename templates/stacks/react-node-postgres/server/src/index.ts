import pg from 'pg'
import { buildApp } from './app.js'
import { migrate } from './migrate.js'

const pool = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL }) : undefined
if (pool) await migrate(pool)

const app = buildApp({ pool })
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' })
