import Fastify from 'fastify'
import pg from 'pg'

export const APP_NAME = '__APP_NAME__'

export function buildApp(opts: { pool?: pg.Pool } = {}) {
  const app = Fastify({ logger: process.env.NODE_ENV === 'production' })

  app.get('/api/health', async () => {
    let db = 'not configured'
    if (opts.pool) {
      try {
        await opts.pool.query('SELECT 1')
        db = 'up'
      } catch {
        db = 'down'
      }
    }
    return { ok: true, app: APP_NAME, db }
  })

  return app
}
