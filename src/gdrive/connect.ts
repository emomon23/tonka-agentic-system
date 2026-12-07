import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import { page, SESSION_COOKIE } from '../connector/http.js'
import type { ConnectorStore } from '../connector/store.js'
import { getFlag, setFlag } from '../queue/db.js'
import { TOKEN_URL } from './api.js'
import { brand } from '../brand.js'

// One-time "Connect Google Drive" for the owner: GET /admin/google-drive/connect (signed in
// to the portal as the owner) -> Google consent (Drive scope, offline access) -> callback
// stores the refresh token in sqlite (kv). GOOGLE_DRIVE_REFRESH_TOKEN in .env overrides it.
// The token is never shown on a page or written to logs.

export const GDRIVE_TOKEN_KEY = 'gdrive_refresh_token'
export const DEFAULT_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

export function driveRefreshToken(db: DatabaseSync, fromEnv?: string): string | undefined {
  return fromEnv || getFlag(db, GDRIVE_TOKEN_KEY)
}

export function registerDriveConnect(
  app: FastifyInstance,
  d: { db: DatabaseSync; store: ConnectorStore; log: Logger; baseUrl: string; clientId: string; clientSecret: string; scope: string; fetchImpl?: typeof fetch },
): void {
  const base = d.baseUrl.replace(/\/$/, '')
  const redirectUri = `${base}/admin/google-drive/callback`
  const pending = new Map<string, { email: string; until: number }>()
  const f = d.fetchImpl ?? fetch

  const owner = (req: FastifyRequest): string | undefined => {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const i = part.indexOf('=')
      if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) {
        const email = d.store.sessionEmail(part.slice(i + 1).trim())
        const u = email ? d.store.activeUser(email) : undefined
        return u?.role === 'owner' ? u.email : undefined
      }
    }
    return undefined
  }
  const html = (body: string) => page('Google Drive', body)

  app.get('/admin/google-drive/connect', async (req, reply) => {
    const email = owner(req)
    if (!email) return reply.code(403).type('text/html; charset=utf-8').send(html('<p>Sign in to the portal as the ' + brand.operator + ' owner first, then open this page again.</p><p><a href="/">Sign in</a></p>'))
    const state = randomBytes(24).toString('base64url')
    for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k)
    pending.set(state, { email, until: Date.now() + 10 * 60_000 })
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    u.searchParams.set('client_id', d.clientId)
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('scope', `openid email ${d.scope}`)
    u.searchParams.set('access_type', 'offline')
    u.searchParams.set('prompt', 'consent')
    u.searchParams.set('login_hint', email)
    u.searchParams.set('state', state)
    return reply.redirect(u.toString())
  })

  app.get('/admin/google-drive/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string }
    const p = q.state ? pending.get(q.state) : undefined
    if (q.state) pending.delete(q.state)
    const send = (code: number, body: string) => reply.code(code).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(html(body))
    if (!p || p.until < Date.now() || owner(req) !== p.email) return send(400, '<p>This sign-in link expired or is not yours. Open <a href="/admin/google-drive/connect">Connect Google Drive</a> again.</p>')
    if (q.error || !q.code) return send(400, '<p>Google did not grant access to Drive. Nothing was changed.</p>')
    const res = await f(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: redirectUri, client_id: d.clientId, client_secret: d.clientSecret }),
    })
    const body = (await res.json().catch(() => ({}))) as { refresh_token?: string; scope?: string; error?: string }
    if (!res.ok || !body.refresh_token) {
      d.log.warn({ status: res.status, error: body.error }, 'Google Drive connect: no refresh token')
      return send(400, '<p>Google did not return offline access. Open <a href="/admin/google-drive/connect">Connect Google Drive</a> again and approve all requested access.</p>')
    }
    if (!String(body.scope ?? '').includes(d.scope)) return send(400, '<p>The Drive permission was not granted. Open <a href="/admin/google-drive/connect">Connect Google Drive</a> again and tick the Drive box.</p>')
    setFlag(d.db, GDRIVE_TOKEN_KEY, body.refresh_token)
    d.log.info({ by: p.email }, 'Google Drive connected')
    return send(200, '<p>Google Drive is connected. Projects created with <code>tracker: gdrive</code> now get a Drive folder, and their stories are Google Docs.</p>')
  })

  // Is Drive connected? (no secret shown)
  app.get('/admin/google-drive/status', async (req, reply) => {
    if (!owner(req)) return reply.code(403).send({ error: 'owner only' })
    return { connected: !!getFlag(d.db, GDRIVE_TOKEN_KEY) }
  })
}
