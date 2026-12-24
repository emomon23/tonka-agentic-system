import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { brand } from '../brand.js'

// Users, roles, per-project grants, OAuth clients/codes/tokens and the audit log for
// the Claude connector. Tokens and codes are stored only as SHA-256 hashes.

// owner: the global owner (OWNER_EMAIL). admin / member: staff.
// client: a customer; sees only the projects granted to them and can't create projects.
export type Role = 'owner' | 'admin' | 'member' | 'client'
// Per-project role: the project's client owner (one per project) or a teammate.
export type ProjectRole = 'owner' | 'member'

export interface User {
  email: string
  role: Role
  status: 'active' | 'removed'
  // Granted from the dashboard's Access page. allProjects: every project, present and
  // future, at `access`. A project grant can carry its own level. Null = granted before
  // levels existed: the role's rules alone apply (as before).
  access?: Access | null
  allProjects?: boolean
}

// What a person may do on a project. read: see it. write: everything but deleting.
// full: deleting too.
export type Access = 'read' | 'write' | 'full'
export const ACCESS_LEVELS: readonly Access[] = ['read', 'write', 'full']
const RANK: Record<Access, number> = { read: 0, write: 1, full: 2 }
export const atLeast = (have: Access | null | undefined, need: Access) => !!have && RANK[have] >= RANK[need]
export const ACCESS_LABEL: Record<Access, string> = { read: 'Read-only', write: 'Read & write (no delete)', full: 'Full access' }

// A function: the product name is set at startup, after this module loads.
export const noAccess = () => `You don't have access to ${brand.product}.`
export const NO_PROJECT_ACCESS = "You don't have access to this project."

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  email      TEXT PRIMARY KEY,
  role       TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_access (
  email          TEXT NOT NULL,
  ado_project_id TEXT NOT NULL,
  granted_by     TEXT,
  granted_at     INTEGER NOT NULL,
  PRIMARY KEY (email, ado_project_id)
);
CREATE TABLE IF NOT EXISTS mcp_projects (
  ado_project_id TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  creator_email  TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  redirect_uris TEXT NOT NULL,
  client_name   TEXT,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_pending (
  id             TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  state          TEXT,
  code_challenge TEXT NOT NULL,
  provider_nonce TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  email          TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,          -- access | refresh
  client_id  TEXT NOT NULL,
  email      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_email ON oauth_tokens (email);
CREATE TABLE IF NOT EXISTS confirmations (
  token_hash     TEXT PRIMARY KEY,
  email          TEXT NOT NULL,
  action         TEXT NOT NULL,
  ado_project_id TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS portal_sessions (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  email   TEXT,
  tool    TEXT NOT NULL,
  project TEXT,
  result  TEXT NOT NULL
);
`

export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const normEmail = (e: string) => e.trim().toLowerCase()

export const ACCESS_TTL_MS = 60 * 60_000
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000
// oauth_pending rows for a portal (web) sign-in use this client id instead of an OAuth client's.
export const PORTAL_CLIENT_ID = 'portal'
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000

export interface ProjectMeta {
  demo: boolean
  stack: string | null
  pendingTriggers: string | null
  createdRepoUrl: string | null
}

export interface Creation {
  email: string
  at: number
  repoUrl?: string | null // set once the repo step ran (null = no repo wanted)
  projectId?: string
  storyId?: number
  // Jira: create_project asked for this space to be made in the browser (NEEDS_JIRA_SPACE),
  // so the space that then appears with this name is adopted without asking to convert it.
  awaitingSpace?: boolean
}
const CREATION_TTL_MS = 7 * 24 * 3_600_000
const creationKey = (name: string) => `creating:${name.trim().toLowerCase()}`

export class ConnectorStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(SCHEMA)
    const cols = (db.prepare('PRAGMA table_info(project_access)').all() as { name: string }[]).map((c) => c.name)
    if (!cols.includes('role')) db.exec("ALTER TABLE project_access ADD COLUMN role TEXT NOT NULL DEFAULT 'member'")
    if (!cols.includes('access')) db.exec('ALTER TABLE project_access ADD COLUMN access TEXT')
    // Access levels (additive; existing rows keep NULL = as before).
    const ucols = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name)
    if (!ucols.includes('access')) db.exec('ALTER TABLE users ADD COLUMN access TEXT')
    if (!ucols.includes('all_projects')) db.exec('ALTER TABLE users ADD COLUMN all_projects INTEGER NOT NULL DEFAULT 0')
    // Schema 3: demo projects and the settings create_project chose (additive only).
    const mcols = (db.prepare('PRAGMA table_info(mcp_projects)').all() as { name: string }[]).map((c) => c.name)
    for (const [c, ddl] of [
      ['demo', 'INTEGER NOT NULL DEFAULT 0'],
      ['stack', 'TEXT'],
      ['pending_triggers', 'TEXT'],
      ['created_repo_url', 'TEXT'],
    ] as const) {
      if (!mcols.includes(c)) db.exec(`ALTER TABLE mcp_projects ADD COLUMN ${c} ${ddl}`)
    }
  }

  // ---- users ----------------------------------------------------------------------
  getUser(email: string): User | undefined {
    const r = this.db.prepare('SELECT email, role, status, access, all_projects FROM users WHERE email = ?').get(normEmail(email)) as
      | { email: string; role: Role; status: User['status']; access: Access | null; all_projects: number }
      | undefined
    return r && { email: r.email, role: r.role, status: r.status, access: r.access, allProjects: r.all_projects === 1 }
  }
  activeUser(email: string): User | undefined {
    const u = this.getUser(email)
    return u && u.status === 'active' ? u : undefined
  }
  listUsers(): (User & { projects: string[] })[] {
    const users = this.db.prepare("SELECT email, role, status FROM users WHERE status = 'active' ORDER BY role, email").all() as unknown as User[]
    return users.map((u) => ({ ...u, projects: this.grantedProjectIds(u.email) }))
  }
  upsertUser(email: string, role: Role, by: string | null, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO users (email, role, status, created_by, created_at) VALUES (?, ?, 'active', ?, ?)
         ON CONFLICT(email) DO UPDATE SET role = excluded.role, status = 'active'`,
      )
      .run(normEmail(email), role, by, now)
  }
  removeUser(email: string): void {
    const e = normEmail(email)
    this.db.prepare("UPDATE users SET status = 'removed', access = NULL, all_projects = 0 WHERE email = ?").run(e)
    this.db.prepare('DELETE FROM project_access WHERE email = ?').run(e)
    // Tokens are kept on purpose: their next tool call returns NO_ACCESS (a clear message)
    // instead of a re-login prompt. Refresh and login both refuse removed users.
  }
  // The owner from config always exists and can't be removed.
  ensureOwner(email: string): void {
    const u = this.getUser(email)
    if (!u || u.role !== 'owner' || u.status !== 'active') this.upsertUser(email, 'owner', 'config')
  }

  // ---- project grants ----------------------------------------------------------------
  grant(email: string, adoProjectId: string, by: string | null, now = Date.now()): void {
    this.db
      .prepare('INSERT OR IGNORE INTO project_access (email, ado_project_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
      .run(normEmail(email), adoProjectId, by, now)
  }
  // One owner per project; the previous owner stays on as a member.
  setProjectOwner(adoProjectId: string, email: string, by: string | null, now = Date.now()): void {
    this.grant(email, adoProjectId, by, now)
    this.db.prepare("UPDATE project_access SET role = 'member' WHERE ado_project_id = ? AND role = 'owner'").run(adoProjectId)
    this.db.prepare("UPDATE project_access SET role = 'owner' WHERE ado_project_id = ? AND email = ?").run(adoProjectId, normEmail(email))
  }
  projectOwner(adoProjectId: string): string | undefined {
    return (this.db.prepare("SELECT email FROM project_access WHERE ado_project_id = ? AND role = 'owner'").get(adoProjectId) as { email: string } | undefined)
      ?.email
  }
  projectRole(email: string, adoProjectId: string): ProjectRole | undefined {
    return (this.db.prepare('SELECT role FROM project_access WHERE email = ? AND ado_project_id = ?').get(normEmail(email), adoProjectId) as
      | { role: ProjectRole }
      | undefined)?.role
  }
  // Active people on a project (owner first).
  projectMembers(adoProjectId: string): { email: string; role: ProjectRole; userRole: Role }[] {
    return this.db
      .prepare(
        `SELECT pa.email AS email, pa.role AS role, u.role AS userRole FROM project_access pa JOIN users u ON u.email = pa.email
         WHERE pa.ado_project_id = ? AND u.status = 'active' ORDER BY CASE pa.role WHEN 'owner' THEN 0 ELSE 1 END, pa.email`,
      )
      .all(adoProjectId) as unknown as { email: string; role: ProjectRole; userRole: Role }[]
  }
  revoke(email: string, adoProjectId: string): boolean {
    return this.db.prepare('DELETE FROM project_access WHERE email = ? AND ado_project_id = ?').run(normEmail(email), adoProjectId).changes > 0
  }
  grantedProjectIds(email: string): string[] {
    return (this.db.prepare('SELECT ado_project_id FROM project_access WHERE email = ?').all(normEmail(email)) as { ado_project_id: string }[]).map(
      (r) => r.ado_project_id,
    )
  }
  // ---- access levels ----------------------------------------------------------------
  // The person's level on a project: null when they have no access to it. Grants made
  // before levels existed count as full here; the role's own rules still apply on top.
  projectAccess(email: string, adoProjectId: string): Access | null {
    const u = this.activeUser(email)
    if (!u) return null
    if (u.role === 'owner') return 'full'
    const row = this.db.prepare('SELECT access FROM project_access WHERE email = ? AND ado_project_id = ?').get(u.email, adoProjectId) as
      | { access: Access | null }
      | undefined
    const own = row ? (row.access ?? (u.allProjects ? null : u.access) ?? 'full') : null
    const all = u.allProjects ? (u.access ?? 'full') : null
    return [own, all].filter((x): x is Access => !!x).sort((a, b) => RANK[b] - RANK[a])[0] ?? null
  }
  // The level stored on a project grant (null: none stored, or no grant).
  projectAccessRow(email: string, adoProjectId: string): Access | null {
    return (this.db.prepare('SELECT access FROM project_access WHERE email = ? AND ado_project_id = ?').get(normEmail(email), adoProjectId) as { access: Access | null } | undefined)?.access ?? null
  }
  seesAllProjects(u: User): boolean {
    return u.role === 'owner' || !!u.allProjects
  }
  // Access to the whole dashboard (every project), or null to take it away.
  setDashboardAccess(email: string, access: Access | null, by: string, now = Date.now()): void {
    const e = normEmail(email)
    if (!this.activeUser(e)) {
      if (!access) return
      this.upsertUser(e, 'member', by, now)
    }
    this.db.prepare('UPDATE users SET access = ?, all_projects = ? WHERE email = ?').run(access, access ? 1 : 0, e)
  }
  // One project at a level (adds the person if new).
  grantAccess(email: string, adoProjectId: string, access: Access, by: string, now = Date.now()): void {
    const e = normEmail(email)
    if (!this.activeUser(e)) {
      this.upsertUser(e, 'member', by, now)
      this.db.prepare('UPDATE users SET access = ? WHERE email = ? AND access IS NULL').run(access, e)
    }
    this.grant(e, adoProjectId, by, now)
    this.db.prepare('UPDATE project_access SET access = ? WHERE email = ? AND ado_project_id = ?').run(access, e, adoProjectId)
  }
  // Everyone with access, for the Access page.
  accessList(): { email: string; role: Role; access: Access | null; allProjects: boolean; projects: { id: string; access: Access | null; projectRole: ProjectRole }[] }[] {
    const users = this.db.prepare("SELECT email, role, access, all_projects FROM users WHERE status = 'active' ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, email").all() as unknown as {
      email: string
      role: Role
      access: Access | null
      all_projects: number
    }[]
    const grants = this.db.prepare('SELECT email, ado_project_id, access, role FROM project_access').all() as unknown as { email: string; ado_project_id: string; access: Access | null; role: ProjectRole }[]
    return users.map((u) => ({
      email: u.email,
      role: u.role,
      access: u.access,
      allProjects: u.all_projects === 1,
      projects: grants.filter((g) => g.email === u.email).map((g) => ({ id: g.ado_project_id, access: g.access, projectRole: g.role })),
    }))
  }

  hasProject(email: string, adoProjectId: string): boolean {
    const u = this.activeUser(email)
    if (!u) return false
    if (u.role === 'owner' || u.allProjects) return true
    return !!this.db.prepare('SELECT 1 FROM project_access WHERE email = ? AND ado_project_id = ?').get(normEmail(email), adoProjectId)
  }
  forgetProject(adoProjectId: string): void {
    this.db.prepare('DELETE FROM project_access WHERE ado_project_id = ?').run(adoProjectId)
    this.db.prepare('DELETE FROM mcp_projects WHERE ado_project_id = ?').run(adoProjectId)
  }
  recordCreator(adoProjectId: string, name: string, email: string, now = Date.now()): void {
    this.db
      .prepare('INSERT OR REPLACE INTO mcp_projects (ado_project_id, name, creator_email, created_at) VALUES (?, ?, ?, ?)')
      .run(adoProjectId, name, normEmail(email), now)
  }
  // What create_project chose for a project: demo flag, stack, triggers to apply when the
  // agents register it, and the GitHub repo the engine created for it (the only repo a
  // demo delete may remove).
  setProjectMeta(adoProjectId: string, m: { demo?: boolean; stack?: string | null; pendingTriggers?: string | null; createdRepoUrl?: string | null }): void {
    this.db
      .prepare('UPDATE mcp_projects SET demo = ?, stack = ?, pending_triggers = ?, created_repo_url = ? WHERE ado_project_id = ?')
      .run(m.demo ? 1 : 0, m.stack ?? null, m.pendingTriggers ?? null, m.createdRepoUrl ?? null, adoProjectId)
  }
  projectMeta(adoProjectId: string): ProjectMeta | undefined {
    const r = this.db
      .prepare('SELECT demo, stack, pending_triggers, created_repo_url FROM mcp_projects WHERE ado_project_id = ?')
      .get(adoProjectId) as { demo: number; stack: string | null; pending_triggers: string | null; created_repo_url: string | null } | undefined
    return r ? { demo: r.demo === 1, stack: r.stack, pendingTriggers: r.pending_triggers, createdRepoUrl: r.created_repo_url } : undefined
  }
  demoProjectIds(): string[] {
    return (this.db.prepare('SELECT ado_project_id FROM mcp_projects WHERE demo = 1').all() as { ado_project_id: string }[]).map((r) => r.ado_project_id)
  }
  creatorOf(adoProjectId: string): string | undefined {
    return (this.db.prepare('SELECT creator_email FROM mcp_projects WHERE ado_project_id = ?').get(adoProjectId) as { creator_email: string } | undefined)
      ?.creator_email
  }

  // ---- confirmations (two-step destructive actions) -----------------------------------
  createConfirmation(email: string, action: string, adoProjectId: string, now = Date.now()): string {
    const token = newToken(9)
    this.db
      .prepare('INSERT INTO confirmations (token_hash, email, action, ado_project_id, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hash(token), normEmail(email), action, adoProjectId, now + 10 * 60_000)
    return token
  }
  useConfirmation(token: string, email: string, action: string, adoProjectId: string, now = Date.now()): boolean {
    const r = this.db
      .prepare('DELETE FROM confirmations WHERE token_hash = ? AND email = ? AND action = ? AND ado_project_id = ? AND expires_at > ?')
      .run(hash(token), normEmail(email), action, adoProjectId, now)
    return r.changes === 1
  }

  // ---- OAuth -------------------------------------------------------------------------------
  registerClient(redirectUris: string[], name: string | undefined, now = Date.now()): string {
    const id = `tsa_${newToken(16)}`
    this.db.prepare('INSERT INTO oauth_clients (client_id, redirect_uris, client_name, created_at) VALUES (?, ?, ?, ?)').run(id, JSON.stringify(redirectUris), name ?? null, now)
    return id
  }
  client(clientId: string): { client_id: string; redirect_uris: string[]; client_name: string | null } | undefined {
    const r = this.db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | { client_id: string; redirect_uris: string; client_name: string | null }
      | undefined
    return r ? { ...r, redirect_uris: JSON.parse(r.redirect_uris) as string[] } : undefined
  }
  createPending(p: { clientId: string; redirectUri: string; state: string | null; codeChallenge: string }, now = Date.now()): { id: string; nonce: string } {
    const id = newToken(18)
    const nonce = newToken(18)
    this.db
      .prepare('INSERT INTO oauth_pending (id, client_id, redirect_uri, state, code_challenge, provider_nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, p.clientId, p.redirectUri, p.state, p.codeChallenge, nonce, now + 15 * 60_000)
    return { id, nonce }
  }
  takePending(id: string, now = Date.now()) {
    const r = this.db.prepare('SELECT * FROM oauth_pending WHERE id = ? AND expires_at > ?').get(id, now) as
      | { id: string; client_id: string; redirect_uri: string; state: string | null; code_challenge: string; provider_nonce: string }
      | undefined
    this.db.prepare('DELETE FROM oauth_pending WHERE id = ? OR expires_at <= ?').run(id, now)
    return r
  }
  peekPending(id: string, now = Date.now()) {
    return this.db.prepare('SELECT id, provider_nonce FROM oauth_pending WHERE id = ? AND expires_at > ?').get(id, now) as
      | { id: string; provider_nonce: string }
      | undefined
  }
  createCode(p: { clientId: string; redirectUri: string; codeChallenge: string; email: string }, now = Date.now()): string {
    const code = newToken(24)
    this.db
      .prepare('INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, email, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash(code), p.clientId, p.redirectUri, p.codeChallenge, normEmail(p.email), now + 5 * 60_000)
    return code
  }
  takeCode(code: string, now = Date.now()) {
    const h = hash(code)
    const r = this.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ? AND expires_at > ?').get(h, now) as
      | { client_id: string; redirect_uri: string; code_challenge: string; email: string }
      | undefined
    this.db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(h)
    return r
  }
  issueTokens(clientId: string, email: string, now = Date.now()) {
    const access = newToken()
    const refresh = newToken()
    const ins = this.db.prepare('INSERT INTO oauth_tokens (token_hash, kind, client_id, email, expires_at) VALUES (?, ?, ?, ?, ?)')
    ins.run(hash(access), 'access', clientId, normEmail(email), now + ACCESS_TTL_MS)
    ins.run(hash(refresh), 'refresh', clientId, normEmail(email), now + REFRESH_TTL_MS)
    this.db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(now)
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: Math.floor(ACCESS_TTL_MS / 1000) }
  }
  // Refresh tokens rotate: the old one is consumed.
  takeRefresh(token: string, now = Date.now()) {
    const h = hash(token)
    const r = this.db.prepare("SELECT client_id, email FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' AND expires_at > ?").get(h, now) as
      | { client_id: string; email: string }
      | undefined
    this.db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(h)
    return r
  }
  emailForAccessToken(token: string, now = Date.now()): string | undefined {
    const r = this.db.prepare("SELECT email FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?").get(hash(token), now) as
      | { email: string }
      | undefined
    return r?.email
  }
  revokeToken(token: string): void {
    this.db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(hash(token))
  }

  // ---- portal sessions (cookie; stored hashed) ------------------------------------------
  createSession(email: string, now = Date.now()): string {
    const token = newToken()
    this.db.prepare('DELETE FROM portal_sessions WHERE expires_at <= ?').run(now)
    this.db.prepare('INSERT INTO portal_sessions (token_hash, email, expires_at) VALUES (?, ?, ?)').run(hash(token), normEmail(email), now + SESSION_TTL_MS)
    return token
  }
  sessionEmail(token: string, now = Date.now()): string | undefined {
    return (this.db.prepare('SELECT email FROM portal_sessions WHERE token_hash = ? AND expires_at > ?').get(hash(token), now) as { email: string } | undefined)
      ?.email
  }
  endSession(token: string): void {
    this.db.prepare('DELETE FROM portal_sessions WHERE token_hash = ?').run(hash(token))
  }

  // A create_project in progress, by lower-case name: what it has made so far, so a call
  // that failed half way (an Azure DevOps error) can be finished by calling it again.
  creation(name: string, now = Date.now()): Creation | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(creationKey(name)) as { value: string } | undefined
    if (!row) return undefined
    const c = JSON.parse(row.value) as Creation
    return now - c.at < CREATION_TTL_MS ? c : undefined
  }

  saveCreation(name: string, c: Creation): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(creationKey(name), JSON.stringify(c))
  }

  endCreation(name: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(creationKey(name))
  }

  audit(email: string | null, tool: string, project: string | null, result: string, now = Date.now()): void {
    this.db.prepare('INSERT INTO audit (at, email, tool, project, result) VALUES (?, ?, ?, ?, ?)').run(now, email, tool, project, result.slice(0, 500))
  }
}
