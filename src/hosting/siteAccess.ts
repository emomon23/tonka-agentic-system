import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Registry, ProjectRow } from '../router/registry.js'
import type { Visibility } from './client.js'

// Private sites: who may see a site hosted on this machine.
//
// Traefik asks the engine (/_site/auth, forwardAuth) on every request to a private site.
// A visitor without a session goes to the dashboard sign-in; once signed in (and allowed
// to see the project), the dashboard hands the site a one-time ticket, which the site's
// host swaps for its own session cookie. The dashboard's session cookie never goes to the
// apps (they are agent-written code); a site cookie only opens that one site.

export const SITE_COOKIE = 'tsa_site'
export const TICKET_PATH = '/_tonka/auth'
const TICKET_TTL_MS = 2 * 60_000
export const SITE_SESSION_TTL_MS = 12 * 3600_000

const hash = (t: string) => createHash('sha256').update(t).digest('hex')
const token = () => randomBytes(32).toString('base64url')

export const visibilityOfRow = (p: Pick<ProjectRow, 'visibility'> | undefined): Visibility =>
  p?.visibility === 'private' || p?.visibility === 'unpublished' ? p.visibility : 'public'

// <slug>.<appsDomain> or <slug>-staging.<appsDomain> -> the project.
export function projectForHost(registry: Registry, host: string, appsDomain: string | undefined): ProjectRow | undefined {
  if (!appsDomain) return undefined
  const h = host.toLowerCase().replace(/:\d+$/, '')
  const suffix = `.${appsDomain.toLowerCase()}`
  if (!h.endsWith(suffix)) return undefined
  const name = h.slice(0, -suffix.length)
  if (!/^[a-z0-9-]+$/.test(name)) return undefined
  return registry.getBySlug(name) ?? (name.endsWith('-staging') ? registry.getBySlug(name.slice(0, -'-staging'.length)) : undefined)
}

// Only a path on the same site (never another host).
export const safeNext = (next: unknown): string => {
  const n = typeof next === 'string' ? next : '/'
  return n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') && n.length <= 2000 ? n : '/'
}

export class SiteAccess {
  constructor(private readonly db: DatabaseSync) {}

  issueTicket(host: string, email: string, next: string, now = Date.now()): string {
    const t = token()
    this.db.prepare('DELETE FROM site_tickets WHERE expires_at < ?').run(now)
    this.db.prepare('INSERT INTO site_tickets (ticket_hash, host, email, next, expires_at) VALUES (?, ?, ?, ?, ?)').run(hash(t), host, email, safeNext(next), now + TICKET_TTL_MS)
    return t
  }

  // One use only, only on the host it was issued for.
  redeemTicket(ticket: string, host: string, now = Date.now()): { email: string; next: string } | null {
    const row = this.db.prepare('SELECT host, email, next, expires_at FROM site_tickets WHERE ticket_hash = ?').get(hash(ticket)) as
      | { host: string; email: string; next: string; expires_at: number }
      | undefined
    if (!row) return null
    this.db.prepare('DELETE FROM site_tickets WHERE ticket_hash = ?').run(hash(ticket))
    if (row.host !== host || Number(row.expires_at) < now) return null
    return { email: row.email, next: row.next }
  }

  createSession(host: string, email: string, now = Date.now()): string {
    const t = token()
    this.db.prepare('DELETE FROM site_sessions WHERE expires_at < ?').run(now)
    this.db.prepare('INSERT INTO site_sessions (token_hash, host, email, expires_at) VALUES (?, ?, ?, ?)').run(hash(t), host, email, now + SITE_SESSION_TTL_MS)
    return t
  }

  sessionEmail(t: string, host: string, now = Date.now()): string | null {
    const row = this.db.prepare('SELECT host, email, expires_at FROM site_sessions WHERE token_hash = ?').get(hash(t)) as
      | { host: string; email: string; expires_at: number }
      | undefined
    return row && row.host === host && Number(row.expires_at) >= now ? row.email : null
  }
}
