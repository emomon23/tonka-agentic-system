import { createHash, randomBytes } from 'node:crypto'
import type { SqlDb } from './sql.js'

// Team mode's shared state, kept by the team server: workers (laptops and machines that
// run stories), one-time join codes, story leases (which worker owns a story in flight)
// and named locks (the merge lane: one merge at a time per repo).

export interface WorkerRow {
  id: string
  name: string
  tracker_user: string // whose stories it works (tracker login, email or display name)
  version: string
  created_at: number
  last_seen: number
  busy: number
  slots: number
  removed: number
}

export interface LeaseRow {
  story: string // '<projectId>:<workItemId>'
  worker_id: string
  title: string | null
  branch: string | null
  status: string | null // running | blocked | needs-info | waiting
  step: string | null
  cost_usd: number
  expires_at: number
  updated_at: number
}

export interface StoryReport {
  story: string
  title?: string
  branch?: string
  status?: string
  step?: string
  costUsd?: number
}

const SCHEMA = (serial: string) => `
CREATE TABLE IF NOT EXISTS team_workers (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  tracker_user TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  version      TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  last_seen    BIGINT NOT NULL,
  busy         INTEGER NOT NULL DEFAULT 0,
  slots        INTEGER NOT NULL DEFAULT 0,
  removed      INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS team_join_codes (
  code_hash  TEXT PRIMARY KEY,
  note       TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_by    TEXT
);
CREATE TABLE IF NOT EXISTS team_leases (
  story      TEXT PRIMARY KEY,
  worker_id  TEXT NOT NULL,
  title      TEXT,
  branch     TEXT,
  status     TEXT,
  step       TEXT,
  cost_usd   DOUBLE PRECISION NOT NULL DEFAULT 0,
  expires_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS team_locks (
  name       TEXT PRIMARY KEY,
  holder     TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS team_events (
  id        ${serial},
  at        BIGINT NOT NULL,
  worker_id TEXT,
  story     TEXT,
  kind      TEXT NOT NULL,
  detail    TEXT
);
`

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex')
export const LEASE_MS = 15 * 60_000

// "0.10.2" >= "0.9.0"
export function versionAtLeast(v: string, min: string): boolean {
  const p = (s: string) => s.replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0)
  const a = p(v)
  const b = p(min)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return true
}

export class TeamStore {
  constructor(readonly sql: SqlDb) {}

  async init(): Promise<this> {
    await this.sql.exec(SCHEMA(this.sql.dialect === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'))
    return this
  }

  private event(kind: string, workerId: string | null, story: string | null, detail = '', now = Date.now()) {
    return this.sql.run('INSERT INTO team_events (at, worker_id, story, kind, detail) VALUES ($1, $2, $3, $4, $5)', [now, workerId, story, kind, detail.slice(0, 1000)])
  }

  // ---- join codes and workers ----------------------------------------------------------

  async createJoinCode(note = '', ttlMs = 24 * 3600_000, now = Date.now()): Promise<string> {
    const code = `join-${randomBytes(12).toString('base64url')}`
    await this.sql.run('INSERT INTO team_join_codes (code_hash, note, created_at, expires_at) VALUES ($1, $2, $3, $4)', [hashToken(code), note, now, now + ttlMs])
    await this.event('join-code', null, null, note, now)
    return code
  }

  // Uses a join code once: a new worker and its token (shown only now).
  async registerWorker(code: string, w: { name: string; trackerUser: string; version: string }, now = Date.now()): Promise<{ workerId: string; token: string } | null> {
    const used = await this.sql.run('UPDATE team_join_codes SET used_by = $1 WHERE code_hash = $2 AND used_by IS NULL AND expires_at > $3', [w.name, hashToken(code), now])
    if (!used) return null
    const workerId = `w-${randomBytes(6).toString('hex')}`
    const token = `tw_${randomBytes(24).toString('base64url')}`
    await this.sql.run(
      'INSERT INTO team_workers (id, name, tracker_user, token_hash, version, created_at, last_seen) VALUES ($1, $2, $3, $4, $5, $6, $6)',
      [workerId, w.name.slice(0, 100), w.trackerUser.slice(0, 200), hashToken(token), w.version, now],
    )
    await this.event('registered', workerId, null, `${w.name} for ${w.trackerUser} (v${w.version})`, now)
    return { workerId, token }
  }

  async workerByToken(token: string): Promise<WorkerRow | null> {
    const [w] = await this.sql.all<WorkerRow>('SELECT * FROM team_workers WHERE token_hash = $1 AND removed = 0', [hashToken(token)])
    return w ?? null
  }

  async workers(): Promise<WorkerRow[]> {
    return this.sql.all<WorkerRow>('SELECT id, name, tracker_user, version, created_at, last_seen, busy, slots, removed FROM team_workers WHERE removed = 0 ORDER BY name')
  }

  async removeWorker(id: string, now = Date.now()): Promise<boolean> {
    const n = await this.sql.run('UPDATE team_workers SET removed = 1 WHERE id = $1 AND removed = 0', [id])
    if (n) {
      await this.sql.run('DELETE FROM team_leases WHERE worker_id = $1', [id])
      await this.event('removed', id, null, '', now)
    }
    return n > 0
  }

  // The worker whose tracker user matches a story's assignee (any of the names given).
  async workerForAssignee(names: (string | undefined)[]): Promise<WorkerRow | null> {
    const want = names.filter((n): n is string => !!n).map((n) => n.trim().toLowerCase())
    if (!want.length) return null
    return (await this.workers()).find((w) => w.tracker_user && want.includes(w.tracker_user.trim().toLowerCase())) ?? null
  }

  // A heartbeat: the worker is alive, here is what it is doing. Renews the leases of the
  // stories it reports and drops its leases on stories it no longer has. Returns the
  // stories it reported that now belong to another worker (reassigned while it slept).
  async heartbeat(workerId: string, h: { version: string; busy: number; slots: number; stories: StoryReport[] }, now = Date.now()): Promise<{ reassigned: string[] }> {
    await this.sql.run('UPDATE team_workers SET last_seen = $1, version = $2, busy = $3, slots = $4 WHERE id = $5', [now, h.version, h.busy, h.slots, workerId])
    const reassigned: string[] = []
    const mine = new Set<string>()
    for (const s of h.stories.slice(0, 500)) {
      const r = await this.claim(workerId, s, now)
      if (r.granted) mine.add(s.story)
      else reassigned.push(s.story)
    }
    for (const l of await this.sql.all<{ story: string }>('SELECT story FROM team_leases WHERE worker_id = $1', [workerId])) {
      if (!mine.has(l.story)) await this.sql.run('DELETE FROM team_leases WHERE story = $1 AND worker_id = $2', [l.story, workerId])
    }
    return { reassigned }
  }

  // ---- leases -------------------------------------------------------------------------

  // A worker takes (or keeps) a story. An expired lease is NOT taken over automatically:
  // its worker may be asleep and will resume on the same branch. An admin reassigns.
  async claim(workerId: string, s: StoryReport, now = Date.now()): Promise<{ granted: boolean; holder?: string }> {
    const [cur] = await this.sql.all<LeaseRow>('SELECT * FROM team_leases WHERE story = $1', [s.story])
    if (cur && cur.worker_id !== workerId) {
      const [holder] = await this.sql.all<WorkerRow>('SELECT * FROM team_workers WHERE id = $1 AND removed = 0', [cur.worker_id])
      if (holder) return { granted: false, holder: holder.name }
      await this.sql.run('DELETE FROM team_leases WHERE story = $1', [s.story]) // its worker was removed
    }
    const fields = [s.title ?? null, s.branch ?? null, s.status ?? null, s.step ?? null, s.costUsd ?? 0, now + LEASE_MS, now]
    if (cur && cur.worker_id === workerId) {
      await this.sql.run(
        'UPDATE team_leases SET title = COALESCE($1, title), branch = COALESCE($2, branch), status = COALESCE($3, status), step = COALESCE($4, step), cost_usd = $5, expires_at = $6, updated_at = $7 WHERE story = $8',
        [...fields, s.story],
      )
      return { granted: true }
    }
    const n = await this.sql.run(
      'INSERT INTO team_leases (title, branch, status, step, cost_usd, expires_at, updated_at, story, worker_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (story) DO NOTHING',
      [...fields, s.story, workerId],
    )
    if (!n) return this.claim(workerId, s, now) // lost a race: report who has it
    await this.event('claimed', workerId, s.story, s.title ?? '', now)
    return { granted: true }
  }

  async release(workerId: string, story: string, now = Date.now()): Promise<void> {
    if (await this.sql.run('DELETE FROM team_leases WHERE story = $1 AND worker_id = $2', [story, workerId])) await this.event('released', workerId, story, '', now)
  }

  // Admin: give a story to another worker. Its old worker is told on its next heartbeat
  // and stops; the new one works it even if the story is still assigned to someone else.
  async reassign(story: string, toWorkerId: string, now = Date.now()): Promise<boolean> {
    const [to] = await this.sql.all<WorkerRow>('SELECT * FROM team_workers WHERE id = $1 AND removed = 0', [toWorkerId])
    if (!to) return false
    await this.sql.run('DELETE FROM team_leases WHERE story = $1', [story])
    await this.sql.run('INSERT INTO team_leases (story, worker_id, cost_usd, expires_at, updated_at) VALUES ($1, $2, 0, $3, $4)', [story, toWorkerId, now + LEASE_MS, now])
    await this.event('reassigned', toWorkerId, story, `to ${to.name}`, now)
    return true
  }

  async holderOf(story: string): Promise<string | null> {
    const [l] = await this.sql.all<{ worker_id: string }>('SELECT worker_id FROM team_leases WHERE story = $1', [story])
    return l?.worker_id ?? null
  }

  // The team server works stories too (those assigned to nobody with a worker); it holds
  // leases as the worker 'server', which has no token.
  async ensureServerWorker(version: string, now = Date.now()): Promise<void> {
    await this.sql.run(
      "INSERT INTO team_workers (id, name, tracker_user, token_hash, version, created_at, last_seen) VALUES ('server', 'team server', '', $1, $2, $3, $3) ON CONFLICT (id) DO UPDATE SET version = $2, last_seen = $3, removed = 0",
      [`none-${randomBytes(16).toString('hex')}`, version, now],
    )
  }

  async leases(): Promise<LeaseRow[]> {
    return this.sql.all<LeaseRow>('SELECT * FROM team_leases ORDER BY updated_at DESC')
  }

  // ---- locks --------------------------------------------------------------------------

  async acquire(name: string, holder: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    await this.sql.run('DELETE FROM team_locks WHERE name = $1 AND expires_at <= $2', [name, now])
    const n = await this.sql.run('INSERT INTO team_locks (name, holder, expires_at) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING', [name, holder, now + ttlMs])
    if (n) return true
    // Re-entrant for the same holder (renews it).
    return (await this.sql.run('UPDATE team_locks SET expires_at = $1 WHERE name = $2 AND holder = $3', [now + ttlMs, name, holder])) > 0
  }

  async releaseLock(name: string, holder: string): Promise<void> {
    await this.sql.run('DELETE FROM team_locks WHERE name = $1 AND holder = $2', [name, holder])
  }

  async locks(now = Date.now()): Promise<{ name: string; holder: string; expires_at: number }[]> {
    return this.sql.all('SELECT name, holder, expires_at FROM team_locks WHERE expires_at > $1 ORDER BY name', [now])
  }

  async recentEvents(limit = 50): Promise<{ at: number; worker_id: string | null; story: string | null; kind: string; detail: string | null }[]> {
    return this.sql.all('SELECT at, worker_id, story, kind, detail FROM team_events ORDER BY id DESC LIMIT $1', [limit])
  }
}
