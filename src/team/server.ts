import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import { bearerToken, secretMatches } from '../http/webhookAuth.js'
import type { SyncedProject } from './client.js'
import { LEASE_MS, versionAtLeast, type TeamStore, type WorkerRow } from './store.js'

// The team server's API for workers (/api/team/*). Workers authenticate with the token
// they got when they joined with a one-time join code; admin calls use ADMIN_TOKEN.
//   POST /api/team/join-codes        admin: a one-time join code (24 h)
//   POST /api/team/register          {code, name, trackerUser, version} -> {workerId, token}
//   POST /api/team/heartbeat         {version, busy, slots, stories[]} -> {reassigned[]}
//   POST /api/team/claim | /release  a story's lease
//   GET  /api/team/holder?story=     which worker holds a story
//   POST /api/team/locks/acquire | /locks/release   named locks (merge lane)
//   GET  /api/team/projects          projects workers should have
//   GET  /api/team/status            admin: workers, leases, locks, recent events
//   POST /api/team/reassign          admin: {story, workerId}
//   POST /api/team/workers/:id/remove  admin

export interface TeamApiDeps {
  store: TeamStore
  version: string
  minWorkerVersion: string
  adminToken?: string
  projects: () => SyncedProject[]
  heartbeatSec: number
  log: Logger
}

export interface TeamStatus {
  version: string
  minWorkerVersion: string
  workers: (Omit<WorkerRow, 'removed'> & { online: boolean })[]
  leases: { story: string; workerId: string; worker: string; title: string | null; branch: string | null; status: string | null; step: string | null; costUsd: number; updatedAt: number; paused: boolean }[]
  locks: { name: string; holder: string; expires_at: number }[]
  events: { at: number; worker_id: string | null; story: string | null; kind: string; detail: string | null }[]
}

// Offline after missing three heartbeats; a story whose worker is offline is paused.
export async function teamStatus(store: TeamStore, o: { version: string; minWorkerVersion: string; heartbeatSec: number }, now = Date.now()): Promise<TeamStatus> {
  const offlineAfter = Math.max(3 * o.heartbeatSec * 1000, 90_000)
  const workers = (await store.workers()).map(({ removed: _r, ...w }) => ({ ...w, online: w.id === 'server' || now - w.last_seen < offlineAfter }))
  const byId = new Map(workers.map((w) => [w.id, w]))
  const leases = (await store.leases()).map((l) => ({
    story: l.story,
    workerId: l.worker_id,
    worker: byId.get(l.worker_id)?.name ?? l.worker_id,
    title: l.title,
    branch: l.branch,
    status: l.status,
    step: l.step,
    costUsd: Number(l.cost_usd) || 0,
    updatedAt: l.updated_at,
    paused: !byId.get(l.worker_id)?.online,
  }))
  return { version: o.version, minWorkerVersion: o.minWorkerVersion, workers, leases, locks: await store.locks(now), events: await store.recentEvents(30) }
}

const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

export function registerTeamApi(app: FastifyInstance, d: TeamApiDeps): void {
  const tooOld = (reply: FastifyReply, v: unknown) => {
    if (typeof v === 'string' && versionAtLeast(v, d.minWorkerVersion)) return false
    void reply.code(426).send({ error: `this team server needs engine version ${d.minWorkerVersion} or newer`, minVersion: d.minWorkerVersion })
    return true
  }
  const worker = async (req: FastifyRequest, reply: FastifyReply): Promise<WorkerRow | undefined> => {
    const t = bearerToken(req.headers.authorization)
    const w = t ? await d.store.workerByToken(t) : null
    if (!w) {
      void reply.code(401).send({ error: 'unknown worker token; join again with a new join code' })
      return undefined
    }
    return w
  }
  const admin = (req: FastifyRequest, reply: FastifyReply) => {
    if (d.adminToken && secretMatches(bearerToken(req.headers.authorization), d.adminToken)) return true
    void reply.code(d.adminToken ? 401 : 404).send({ error: d.adminToken ? 'unauthorized' : 'not found' })
    return false
  }
  const story = (b: Record<string, unknown>) => ({
    story: str(b.story, 300)!,
    title: str(b.title, 300),
    branch: str(b.branch, 300),
    status: str(b.status, 40),
    step: str(b.step, 200),
    costUsd: typeof b.costUsd === 'number' && Number.isFinite(b.costUsd) ? b.costUsd : undefined,
  })

  app.post('/api/team/join-codes', async (req, reply) => {
    if (!admin(req, reply)) return
    const note = str((req.body as Record<string, unknown> | undefined)?.note, 200) ?? ''
    return { code: await d.store.createJoinCode(note), expiresInHours: 24 }
  })

  app.post('/api/team/register', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const code = str(b.code, 200)
    const name = str(b.name, 100)
    const trackerUser = str(b.trackerUser, 200)
    if (!code || !name || !trackerUser) return reply.code(400).send({ error: 'code, name and trackerUser are required' })
    if (tooOld(reply, b.version)) return
    const r = await d.store.registerWorker(code, { name, trackerUser, version: String(b.version) })
    if (!r) return reply.code(403).send({ error: 'that join code is unknown, used or expired; ask the team admin for a new one' })
    d.log.info({ worker: name, trackerUser }, 'team worker joined')
    return r
  })

  app.post('/api/team/heartbeat', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const b = (req.body ?? {}) as Record<string, unknown>
    if (tooOld(reply, b.version)) return
    const stories = (Array.isArray(b.stories) ? b.stories : []).filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && !!str((s as Record<string, unknown>).story, 300)).map(story)
    const r = await d.store.heartbeat(w.id, { version: String(b.version), busy: Number(b.busy) || 0, slots: Number(b.slots) || 0, stories })
    return { ok: true, reassigned: r.reassigned, minVersion: d.minWorkerVersion, leaseSec: LEASE_MS / 1000, heartbeatSec: d.heartbeatSec }
  })

  app.post('/api/team/claim', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const b = (req.body ?? {}) as Record<string, unknown>
    if (!str(b.story, 300)) return reply.code(400).send({ error: 'story is required' })
    return d.store.claim(w.id, story(b))
  })

  app.post('/api/team/release', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const s = str((req.body as Record<string, unknown> | undefined)?.story, 300)
    if (!s) return reply.code(400).send({ error: 'story is required' })
    await d.store.release(w.id, s)
    return { ok: true }
  })

  app.get('/api/team/holder', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const s = str((req.query as Record<string, unknown>).story, 300)
    if (!s) return reply.code(400).send({ error: 'story is required' })
    return { workerId: await d.store.holderOf(s) }
  })

  app.post('/api/team/locks/acquire', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const b = (req.body ?? {}) as Record<string, unknown>
    const name = str(b.name, 300)
    const holder = str(b.holder, 100)
    if (!name || !holder) return reply.code(400).send({ error: 'name and holder are required' })
    const ttl = Math.min(Math.max(Number(b.ttlSec) || 1800, 30), 3 * 3600) * 1000
    return { granted: await d.store.acquire(name, `${w.id}:${holder}`, ttl) }
  })

  app.post('/api/team/locks/release', async (req, reply) => {
    const w = await worker(req, reply)
    if (!w) return
    const b = (req.body ?? {}) as Record<string, unknown>
    const name = str(b.name, 300)
    const holder = str(b.holder, 100)
    if (!name || !holder) return reply.code(400).send({ error: 'name and holder are required' })
    await d.store.releaseLock(name, `${w.id}:${holder}`)
    return { ok: true }
  })

  app.get('/api/team/projects', async (req, reply) => {
    if (!(await worker(req, reply))) return
    return { projects: d.projects() }
  })

  app.get('/api/team/status', async (req, reply) => {
    if (!admin(req, reply)) return
    return teamStatus(d.store, d)
  })

  app.post('/api/team/reassign', async (req, reply) => {
    if (!admin(req, reply)) return
    const b = (req.body ?? {}) as Record<string, unknown>
    const s = str(b.story, 300)
    const to = str(b.workerId, 100)
    if (!s || !to) return reply.code(400).send({ error: 'story and workerId are required' })
    if (!(await d.store.reassign(s, to))) return reply.code(404).send({ error: `no worker ${to}` })
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>('/api/team/workers/:id/remove', async (req, reply) => {
    if (!admin(req, reply)) return
    if (req.params.id === 'server') return reply.code(400).send({ error: 'the team server is not a removable worker' })
    return { removed: await d.store.removeWorker(req.params.id) }
  })
}
