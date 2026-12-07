import { describe, expect, it } from 'vitest'
import { APP_NAME, buildApp } from '../src/app.js'

describe('GET /api/health', () => {
  it('reports ok and that no database is configured', async () => {
    const res = await buildApp().inject({ url: '/api/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, app: APP_NAME, db: 'not configured' })
  })

  it('reports the database as down when a query fails', async () => {
    const pool = { query: async () => Promise.reject(new Error('no db')) } as never
    const res = await buildApp({ pool }).inject({ url: '/api/health' })
    expect(res.json()).toMatchObject({ db: 'down' })
  })
})
