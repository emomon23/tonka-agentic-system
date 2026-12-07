import { existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseProjectConfig } from '../src/project/config.js'
import { openDb, setFlag } from '../src/queue/db.js'
import { enqueue } from '../src/queue/events.js'
import { processOne, type WorkerDeps } from '../src/queue/worker.js'
import { route } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { TeamClient, TeamVersionError, registerWithServer } from '../src/team/client.js'
import { serverCoordinator, storyKey, workerCoordinator } from '../src/team/coordinator.js'
import { registerTeamApi, teamStatus } from '../src/team/server.js'
import { postgresDb, sqliteDb, type SqlDb } from '../src/team/sql.js'
import { LEASE_MS, TeamStore, versionAtLeast } from '../src/team/store.js'
import { activeStories, handedOff, loadOrJoin, startTeamWorker, syncProjects } from '../src/team/worker.js'
import { fakeAdo, silentLog, story } from './helpers.js'

// Store tests run on SQLite always, and on Postgres too when TEAM_TEST_DATABASE_URL is set
// (a throwaway database: the tests drop the team tables first).
const DRIVERS: [string, () => Promise<SqlDb>][] = [['sqlite', async () => sqliteDb(openDb(':memory:'))]]
if (process.env.TEAM_TEST_DATABASE_URL) {
  DRIVERS.push([
    'postgres',
    async () => {
      const db = await postgresDb(process.env.TEAM_TEST_DATABASE_URL!)
      await db.exec('DROP TABLE IF EXISTS team_workers, team_join_codes, team_leases, team_locks, team_events')
      return db
    },
  ])
}

describe.each(DRIVERS)('team store (%s)', (_name, open) => {
  let store: TeamStore
  let sql: SqlDb
  beforeEach(async () => {
    sql = await open()
    store = await new TeamStore(sql).init()
  })
  afterEach(async () => void (await sql.close?.()))

  const join = async (name: string, user: string) => (await store.registerWorker(await store.createJoinCode(), { name, trackerUser: user, version: '0.4.0' }))!

  it('join codes work once and expire', async () => {
    const code = await store.createJoinCode('for Alex', 1000, 1_000)
    expect(await store.registerWorker(code, { name: 'late', trackerUser: 'x', version: '1' }, 5_000)).toBeNull()
    const code2 = await store.createJoinCode()
    const a = (await store.registerWorker(code2, { name: 'alex-laptop', trackerUser: 'alex@acme.com', version: '0.4.0' }))!
    expect(a.token).toMatch(/^tw_/)
    expect(await store.registerWorker(code2, { name: 'again', trackerUser: 'x', version: '1' })).toBeNull()
    expect((await store.workerByToken(a.token))!).toMatchObject({ id: a.workerId, name: 'alex-laptop', tracker_user: 'alex@acme.com' })
    expect(await store.workerByToken('tw_nope')).toBeNull()
    expect((await store.workerForAssignee([undefined, 'ALEX@acme.com']))!.id).toBe(a.workerId)
  })

  it('leases: one worker per story; kept while its worker sleeps; freed when it is removed', async () => {
    const a = await join('a', 'alex')
    const b = await join('b', 'bea')
    expect(await store.claim(a.workerId, { story: 'p:1', title: 'Login', branch: 'story/1-login' }, 1_000)).toEqual({ granted: true })
    expect(await store.claim(b.workerId, { story: 'p:1' }, 2_000)).toEqual({ granted: false, holder: 'a' })
    // Long after the lease expired (a slept), b still can't take it: only an admin moves it.
    expect(await store.claim(b.workerId, { story: 'p:1' }, 1_000 + 10 * LEASE_MS)).toMatchObject({ granted: false })
    expect(await store.claim(a.workerId, { story: 'p:1', step: 'backend' }, 1_000 + 10 * LEASE_MS)).toEqual({ granted: true })
    expect((await store.leases())[0]).toMatchObject({ story: 'p:1', worker_id: a.workerId, title: 'Login', branch: 'story/1-login', step: 'backend' })
    await store.removeWorker(a.workerId)
    expect(await store.workerByToken(a.token)).toBeNull()
    expect(await store.claim(b.workerId, { story: 'p:1' })).toEqual({ granted: true })
  })

  it('heartbeats renew the stories reported, drop the rest, and report stories reassigned away', async () => {
    const a = await join('a', 'alex')
    const b = await join('b', 'bea')
    await store.claim(a.workerId, { story: 'p:1' })
    await store.claim(a.workerId, { story: 'p:2' })
    expect(await store.heartbeat(a.workerId, { version: '0.4.1', busy: 1, slots: 3, stories: [{ story: 'p:1', status: 'running', costUsd: 1.25 }] })).toEqual({ reassigned: [] })
    expect((await store.leases()).map((l) => l.story)).toEqual(['p:1'])
    expect((await store.workers()).find((w) => w.id === a.workerId)).toMatchObject({ version: '0.4.1', busy: 1, slots: 3 })
    expect(await store.reassign('p:1', b.workerId)).toBe(true)
    expect(await store.reassign('p:1', 'w-nobody')).toBe(false)
    expect(await store.heartbeat(a.workerId, { version: '0.4.1', busy: 0, slots: 3, stories: [{ story: 'p:1' }] })).toEqual({ reassigned: ['p:1'] })
    expect(await store.holderOf('p:1')).toBe(b.workerId)
    expect(await store.claim(b.workerId, { story: 'p:1', status: 'running' })).toEqual({ granted: true })
  })

  it('locks: one holder, re-entrant renew, expiry, release', async () => {
    expect(await store.acquire('ship:p', 'a:1', 1000, 0)).toBe(true)
    expect(await store.acquire('ship:p', 'b:1', 1000, 10)).toBe(false)
    expect(await store.acquire('ship:p', 'a:1', 1000, 500)).toBe(true) // renews to 1500
    expect(await store.acquire('ship:p', 'b:1', 1000, 1200)).toBe(false)
    expect(await store.acquire('ship:p', 'b:1', 1000, 1600)).toBe(true) // expired
    await store.releaseLock('ship:p', 'a:1') // not the holder: no effect
    expect(await store.locks(1700)).toEqual([{ name: 'ship:p', holder: 'b:1', expires_at: 2600 }])
    await store.releaseLock('ship:p', 'b:1')
    expect(await store.locks(1700)).toEqual([])
  })

  it('status: online/offline workers and paused stories', async () => {
    await store.ensureServerWorker('0.4.0', 0)
    const a = await join('a', 'alex')
    await store.heartbeat(a.workerId, { version: '0.4.0', busy: 1, slots: 2, stories: [{ story: 'p:1', title: 'Login' }] }, 1_000)
    const live = await teamStatus(store, { version: '0.4.0', minWorkerVersion: '0.4.0', heartbeatSec: 60 }, 2_000)
    expect(live.workers.map((w) => [w.name, w.online])).toEqual([['a', true], ['team server', true]])
    expect(live.leases[0]).toMatchObject({ story: 'p:1', worker: 'a', paused: false, title: 'Login' })
    const later = await teamStatus(store, { version: '0.4.0', minWorkerVersion: '0.4.0', heartbeatSec: 60 }, 1_000 + 10 * 60_000)
    expect(later.leases[0]!.paused).toBe(true)
    expect(later.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['registered', 'claimed']))
  })
})

describe('versions', () => {
  it('compares x.y.z', () => {
    expect(versionAtLeast('0.10.0', '0.9.9')).toBe(true)
    expect(versionAtLeast('0.4.0', '0.4.0')).toBe(true)
    expect(versionAtLeast('v1.2', '1.2.0')).toBe(true)
    expect(versionAtLeast('0.3.9', '0.4.0')).toBe(false)
  })
})

// ---- the API, the client and the coordinators over real HTTP ---------------------------

async function teamServer(o: { minWorkerVersion?: string } = {}) {
  const store = await new TeamStore(sqliteDb(openDb(':memory:'))).init()
  await store.ensureServerWorker('0.4.0')
  const app: FastifyInstance = Fastify()
  registerTeamApi(app, {
    store,
    version: '0.4.0',
    minWorkerVersion: o.minWorkerVersion ?? '0.4.0',
    adminToken: 'admin-token-123456',
    heartbeatSec: 60,
    log: silentLog,
    projects: () => [{ adoProjectId: 'p-a', name: 'Alpha', slug: 'alpha', repoUrl: 'https://github.com/x/alpha', repoMode: 'github', triggers: null }],
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  const adminPost = async (path: string, body: unknown = {}) =>
    (await fetch(`${url}${path}`, { method: 'POST', headers: { Authorization: 'Bearer admin-token-123456', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<Record<string, unknown>>
  const joinWorker = async (name: string, trackerUser: string) => {
    const { code } = (await adminPost('/api/team/join-codes', { note: name })) as { code: string }
    const r = await registerWithServer(url, { code, name, trackerUser, version: '0.4.0' })
    return { ...r, client: new TeamClient(url, r.token) }
  }
  return { store, app, url, adminPost, joinWorker }
}

describe('team API', () => {
  let t: Awaited<ReturnType<typeof teamServer>>
  beforeEach(async () => (t = await teamServer()))
  afterEach(async () => void (await t.app.close()))

  it('joins with a code, refuses old versions, unknown tokens and non-admins', async () => {
    const res = await fetch(`${t.url}/api/team/join-codes`, { method: 'POST' })
    expect(res.status).toBe(401)
    const { code } = (await t.adminPost('/api/team/join-codes')) as { code: string }
    await expect(registerWithServer(t.url, { code, name: 'old', trackerUser: 'x', version: '0.3.0' })).rejects.toBeInstanceOf(TeamVersionError)
    const a = await registerWithServer(t.url, { code, name: 'alex', trackerUser: 'alex', version: '0.4.0' })
    await expect(registerWithServer(t.url, { code, name: 'again', trackerUser: 'x', version: '0.4.0' })).rejects.toThrow(/unknown, used or expired/)
    const c = new TeamClient(t.url, a.token)
    await expect(c.heartbeat({ version: '0.3.9', busy: 0, slots: 1, stories: [] })).rejects.toBeInstanceOf(TeamVersionError)
    await expect(new TeamClient(t.url, 'tw_bad').projects()).rejects.toThrow(/401/)
    expect(await c.projects()).toEqual([expect.objectContaining({ adoProjectId: 'p-a', slug: 'alpha' })])
  })

  it('leases, holders, namespaced locks, status, reassign and remove', async () => {
    const a = await t.joinWorker('alex-laptop', 'alex@acme.com')
    const b = await t.joinWorker('bea-laptop', 'bea@acme.com')
    expect(await a.client.claim({ story: 'p-a:7', title: 'Login' })).toEqual({ granted: true })
    expect(await b.client.claim({ story: 'p-a:7' })).toEqual({ granted: false, holder: 'alex-laptop' })
    expect(await b.client.holder('p-a:7')).toBe(a.workerId)
    expect(await a.client.acquire('ship:p-a', 'h1', 60_000)).toBe(true)
    expect(await b.client.acquire('ship:p-a', 'h1', 60_000)).toBe(false) // same holder name, other worker
    const status = (await (await fetch(`${t.url}/api/team/status`, { headers: { Authorization: 'Bearer admin-token-123456' } })).json()) as { workers: { name: string }[]; locks: { holder: string }[]; leases: unknown[] }
    expect(status.workers.map((w) => w.name)).toEqual(['alex-laptop', 'bea-laptop', 'team server'])
    expect(status.locks[0]!.holder).toBe(`${a.workerId}:h1`)
    expect(await t.adminPost('/api/team/reassign', { story: 'p-a:7', workerId: b.workerId })).toEqual({ ok: true })
    expect((await a.client.heartbeat({ version: '0.4.0', busy: 1, slots: 2, stories: [{ story: 'p-a:7' }] })).reassigned).toEqual(['p-a:7'])
    expect(await t.adminPost(`/api/team/workers/${a.workerId}/remove`)).toEqual({ removed: true })
    await expect(a.client.claim({ story: 'p-a:8' })).rejects.toThrow(/401/)
    expect(await t.adminPost('/api/team/workers/server/remove')).toMatchObject({ error: expect.any(String) })
  })

  it('coordinators: who works what, and one merge at a time across machines', async () => {
    const a = await t.joinWorker('alex-laptop', 'alex@acme.com')
    const b = await t.joinWorker('bea-laptop', 'bea@acme.com')
    const ca = workerCoordinator(a.client, { workerId: a.workerId, trackerUser: 'alex@acme.com' }, { pollMs: 10 })
    const cb = workerCoordinator(b.client, { workerId: b.workerId, trackerUser: 'bea@acme.com' }, { pollMs: 10 })
    const server = serverCoordinator(t.store, { pollMs: 10 })

    expect(await ca.accept('p-a:1', { displayName: 'Alex', uniqueName: 'ALEX@acme.com' })).toBeNull()
    expect(await cb.accept('p-a:1', { displayName: 'Alex', uniqueName: 'alex@acme.com' })).toMatch(/assigned to Alex, not to this worker's user/)
    expect(await cb.accept('p-a:9', {})).toMatch(/not assigned to anyone/)
    // The server works stories no worker owns, not those of a worker's user.
    expect(await server.accept('p-a:1', { uniqueName: 'alex@acme.com' })).toMatch(/alex-laptop works it/)
    expect(await server.accept('p-a:2', { uniqueName: 'carol@acme.com' })).toBeNull()
    // Reassigned to Bea's worker: Bea works it although it is still assigned to Alex.
    await t.store.reassign('p-a:1', b.workerId)
    expect(await cb.accept('p-a:1', { uniqueName: 'alex@acme.com' })).toBeNull()
    expect(await server.accept('p-a:1', {})).toMatch(/worked by bea-laptop/)

    const log: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const first = ca.withLock('ship:p-a', async () => {
      log.push('alex merging')
      await gate
      log.push('alex done')
    })
    await new Promise((r) => setTimeout(r, 30))
    const second = cb.withLock('ship:p-a', async () => void log.push('bea merging'))
    const third = server.withLock('ship:p-a', async () => void log.push('server merging'))
    await new Promise((r) => setTimeout(r, 60))
    expect(log).toEqual(['alex merging'])
    release()
    await Promise.all([first, second, third])
    expect(log.slice(0, 2)).toEqual(['alex merging', 'alex done'])
    expect(log.slice(2).sort()).toEqual(['bea merging', 'server merging'])
    expect(await t.store.locks()).toEqual([])
  })
})

// ---- the worker side ---------------------------------------------------------------------

describe('team worker', () => {
  let t: Awaited<ReturnType<typeof teamServer>>
  beforeEach(async () => (t = await teamServer()))
  afterEach(async () => {
    vi.useRealTimers()
    await t.app.close()
  })

  it('joins once (identity file is private) and reuses it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tw-'))
    const file = join(dir, 'data/team-worker.json')
    await expect(loadOrJoin(file, { serverUrl: t.url, name: 'x', trackerUser: 'x', version: '0.4.0' })).rejects.toThrow(/TEAM_JOIN_CODE/)
    const { code } = (await t.adminPost('/api/team/join-codes')) as { code: string }
    const id = await loadOrJoin(file, { serverUrl: t.url, joinCode: code, name: 'alex-laptop', trackerUser: 'alex', version: '0.4.0' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // The code is used up; the saved identity is enough from now on.
    expect(await loadOrJoin(file, { serverUrl: t.url, joinCode: code, name: 'alex-laptop', trackerUser: 'alex', version: '0.4.0' })).toEqual(id)
  })

  it('syncs projects (cloning repos), heartbeats in-flight stories, drops reassigned ones, and resumes after sleep', async () => {
    const a = await t.joinWorker('alex-laptop', 'alex')
    const b = await t.joinWorker('bea-laptop', 'bea')
    const db = openDb(':memory:')
    const registry = new Registry(db, mkdtempSync(join(tmpdir(), 'tw-projects-')))
    const clones: string[] = []
    const clone = async (url: string, dir: string) => void (clones.push(url), mkdirSync(dir, { recursive: true }))
    expect(await syncProjects(a.client, registry, clone, silentLog)).toEqual({ added: ['Alpha'], cloned: ['Alpha'] })
    expect(registry.get('p-a')).toMatchObject({ status: 'active', slug: 'alpha', repo_url: 'https://github.com/x/alpha' })
    expect(await syncProjects(a.client, registry, clone, silentLog)).toEqual({ added: [], cloned: [] })
    expect(clones).toEqual(['https://github.com/x/alpha'])

    const now = Date.now()
    const put = (id: number, status: string, state: object) =>
      db.prepare('INSERT INTO stories (ado_project_id, work_item_id, status, state, updated_at) VALUES (?, ?, ?, ?, ?)').run('p-a', id, status, JSON.stringify(state), now)
    put(1, 'running', { branch: 'story/1-login', costUsd: 2.5, title: 'Login', steps: [{ name: 'backend', startedAt: '', status: 'running' }] })
    put(2, 'blocked', { branch: 'story/2-x', costUsd: 1 })
    put(3, 'shipped', {})
    expect(activeStories(db, now)).toEqual([
      { story: 'p-a:1', status: 'running', branch: 'story/1-login', costUsd: 2.5, title: 'Login', step: 'backend' },
      { story: 'p-a:2', status: 'blocked', branch: 'story/2-x', costUsd: 1, title: undefined, step: undefined },
    ])

    await t.store.claim(b.workerId, { story: 'p-a:2' }) // story 2 now belongs to Bea's worker
    vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const wakes: number[] = []
    const w = startTeamWorker({ client: a.client, db, registry, clone, version: '0.4.0', heartbeatSec: 60, queue: { status: () => ({ slots: 2, busy: 1 }) }, onWake: () => wakes.push(Date.now()), log: silentLog })
    await vi.waitFor(async () => expect(handedOff(db)).toEqual(new Set(['p-a:2'])))
    expect((await t.store.leases()).find((l) => l.story === 'p-a:1')).toMatchObject({ worker_id: a.workerId, title: 'Login', step: 'backend' })
    expect(activeStories(db, now).map((s) => s.story)).toEqual(['p-a:1'])
    expect(wakes).toEqual([])
    // The laptop sleeps for an hour: the next tick notices and polls the tracker.
    vi.setSystemTime(now + 3600_000)
    await w.tick()
    expect(wakes).toHaveLength(1)
    w.stop()
  })

  it('a worker ignores projects the server has not set up, stories not assigned to it, and create-repo stories', async () => {
    const a = await t.joinWorker('alex-laptop', 'alex@acme.com')
    const team = workerCoordinator(a.client, { workerId: a.workerId, trackerUser: 'alex@acme.com' })
    const projectsDir = mkdtempSync(join(tmpdir(), 'tw-router-'))
    const registry = new Registry(openDb(':memory:'), projectsDir)
    const yaml = 'name: Alpha\nslug: alpha\nado: { project: Alpha }\nrepo: https://github.com/x/alpha\ntiers:\n  - { id: backend, agent: backend, paths: ["server/**"] }\n'
    const items = [
      story(1, { 'System.TeamProject': 'Alpha', 'System.Tags': 'autobuild', 'System.State': 'Active', 'System.AssignedTo': { displayName: 'Alex', uniqueName: 'alex@acme.com' } }),
      story(2, { 'System.TeamProject': 'Alpha', 'System.Tags': 'autobuild', 'System.State': 'Active', 'System.AssignedTo': { displayName: 'Bea', uniqueName: 'bea@acme.com' } }),
    ]
    const deps = { ado: fakeAdo(items, [{ id: 'p-a', name: 'Alpha' }]).client, registry, loadProjectConfig: async () => parseProjectConfig(yaml), autobuildTag: 'autobuild', team: { bootstrap: false, accept: team.accept } }
    expect(await route(1, deps)).toMatchObject({ kind: 'ignore', reason: expect.stringMatching(/not set up on the team server/) })
    expect(registry.get('p-a')).toBeUndefined()
    registry.adopt({ adoProjectId: 'p-a', name: 'Alpha', slug: 'alpha', repoUrl: 'https://github.com/x/alpha', repoMode: 'github', triggers: null })
    expect(await route(1, deps)).toMatchObject({ kind: 'orchestrate' })
    expect(await route(2, deps)).toMatchObject({ kind: 'ignore', reason: expect.stringMatching(/assigned to Bea/) })
  })

  it('the queue takes the lease before running a story, skips it when another worker holds it, and gives it back once shipped', async () => {
    const a = await t.joinWorker('alex-laptop', 'alex')
    const b = await t.joinWorker('bea-laptop', 'bea')
    const db = openDb(':memory:')
    const registry = new Registry(db, mkdtempSync(join(tmpdir(), 'tw-q-')))
    registry.adopt({ adoProjectId: 'p-a', name: 'Alpha', slug: 'alpha', repoUrl: 'https://github.com/x/alpha', repoMode: 'github', triggers: null })
    const yaml = 'name: Alpha\nslug: alpha\nado: { project: Alpha }\nrepo: https://github.com/x/alpha\ntiers:\n  - { id: backend, agent: backend, paths: ["server/**"] }\n'
    const items = [1, 2].map((id) => story(id, { 'System.TeamProject': 'Alpha', 'System.Tags': 'autobuild', 'System.State': 'Active', 'System.AssignedTo': { displayName: 'Alex', uniqueName: 'alex' } }))
    const team = workerCoordinator(a.client, { workerId: a.workerId, trackerUser: 'alex' })
    const runs: number[] = []
    const deps: WorkerDeps = {
      db,
      log: silentLog,
      maxAttempts: 3,
      team,
      router: { ado: fakeAdo(items, [{ id: 'p-a', name: 'Alpha' }]).client, registry, autobuildTag: 'autobuild', loadProjectConfig: async () => parseProjectConfig(yaml), team: { bootstrap: false, accept: team.accept } },
      executor: {
        db,
        log: silentLog,
        runsDir: mkdtempSync(join(tmpdir(), 'tw-runs-')),
        dryRun: false,
        live: {
          isLive: () => true,
          bootstrap: async () => 'n/a',
          reportMisconfigured: async () => 'n/a',
          runStory: async (r) => {
            runs.push(r.workItemId)
            db.prepare("INSERT OR REPLACE INTO stories (ado_project_id, work_item_id, status, state, updated_at) VALUES ('p-a', ?, 'shipped', '{}', ?)").run(r.workItemId, Date.now())
            return 'shipped'
          },
        },
      },
    }
    await t.store.claim(b.workerId, { story: storyKey('p-a', 2) }) // Bea's worker has story 2
    enqueue(db, { eventType: 'workitem.updated', workItemId: 1, rev: 1 })
    enqueue(db, { eventType: 'workitem.updated', workItemId: 2, rev: 1 })
    expect(await processOne(deps)).toBe(true)
    expect(await processOne(deps)).toBe(true)
    expect(runs).toEqual([1])
    const outcomes = db.prepare('SELECT work_item_id AS id, status, outcome FROM events ORDER BY id').all() as { id: number; status: string; outcome: string }[]
    expect(outcomes[1]).toMatchObject({ id: 2, status: 'skipped', outcome: 'team: worked by bea-laptop' })
    expect(await t.store.holderOf('p-a:1')).toBeNull() // shipped: lease given back
    void setFlag
    void existsSync
  })
})
