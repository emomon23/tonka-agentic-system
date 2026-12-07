import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from '../src/http/server.js'
import { loadProjectConfig } from '../src/project/config.js'
import { openDb, setProjectPaused } from '../src/queue/db.js'
import { enqueue, fail, claimNext, releaseHeld, releaseWaiting, waitFor, PAUSED_OUTCOME, WAITING_PREFIX } from '../src/queue/events.js'
import { processOne, type WorkerDeps } from '../src/queue/worker.js'
import { pruneDeleted, reconcileOnce } from '../src/reconcile.js'
import { Registry } from '../src/router/registry.js'
import { fakeAdo, silentLog, story } from './helpers.js'

const SECRET = 'test-only-webhook-secret-not-real'
const ADMIN = 'admin-token-admin-token'
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agents-e2e-'))
  const db = openDb(':memory:')
  const registry = new Registry(db, join(dir, 'projects'))
  const items = [
    story(42, {
      'System.TeamProject': 'Anchor ERP',
      'System.Tags': 'autobuild',
      'System.Description': 'Initialize. Repo https://github.com/acme-dev/anchor-erp',
    }, 3),
    story(43, { 'System.TeamProject': 'Anchor ERP', 'System.WorkItemType': 'Task', 'System.Tags': 'autobuild' }, 1),
  ]
  const ado = fakeAdo(items, [{ id: 'p-anchor', name: 'Anchor ERP' }])
  const app = buildServer({ db, registry, log: silentLog, webhookSecret: SECRET, adminToken: ADMIN, dryRun: true })
  const workerDeps: WorkerDeps = {
    db,
    log: silentLog,
    maxAttempts: 3,
    router: { ado: ado.client, registry, loadProjectConfig, autobuildTag: 'autobuild' },
    executor: { db, log: silentLog, runsDir: join(dir, 'runs'), dryRun: true },
  }
  const post = (body: unknown, secret = SECRET) =>
    app.inject({ method: 'POST', url: '/webhook', headers: { 'x-webhook-secret': secret }, payload: body as object })
  return { dir, db, registry, app, ado, items, workerDeps, post }
}

let t: ReturnType<typeof setup>
beforeEach(() => {
  t = setup()
})

describe('webhook endpoint', () => {
  it('rejects a bad or missing secret with 401 and queues nothing', async () => {
    expect((await t.post(fixture('workitem-updated.json'), 'wrong-secret-wrong-secret')).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'POST', url: '/webhook', payload: fixture('workitem-updated.json') })).statusCode).toBe(401)
    expect(claimNext(t.db)).toBeUndefined()
  })

  it('returns 202, queues once, and dedupes the same (id, rev)', async () => {
    const a = await t.post(fixture('workitem-updated.json'))
    const b = await t.post(fixture('workitem-updated.json'))
    expect(a.statusCode).toBe(202)
    expect(a.json()).toHaveProperty('queued')
    expect(b.statusCode).toBe(202)
    expect(b.json()).toEqual({ duplicate: true })
  })

  it('400s on junk, 202-ignores other event types', async () => {
    expect((await t.post({ nope: true })).statusCode).toBe(400)
    const del = await t.post({ ...fixture('workitem-created.json'), eventType: 'workitem.deleted' })
    expect(del.statusCode).toBe(202)
    expect(del.json()).toHaveProperty('ignored')
  })

  it('serves /health openly and guards /status and /pause', async () => {
    expect((await t.app.inject({ url: '/health' })).statusCode).toBe(200)
    expect((await t.app.inject({ url: '/status' })).statusCode).toBe(401)
    const auth = { authorization: `Bearer ${ADMIN}` }
    expect((await t.app.inject({ method: 'POST', url: '/pause', headers: auth })).json()).toEqual({ paused: true })
    expect((await t.app.inject({ url: '/status', headers: auth })).json()).toMatchObject({ paused: true, dryRun: true })
  })
})

describe('end to end in dry run', () => {
  it('webhook → worker → bootstrap decision, run file written, registry row created', async () => {
    await t.post(fixture('workitem-updated.json'))
    expect(await processOne(t.workerDeps)).toBe(true)

    expect(t.registry.get('p-anchor')).toMatchObject({ status: 'bootstrapping', slug: 'anchor-erp' })
    const runDir = join(t.dir, 'runs', 'anchor-erp', '42')
    const files = readdirSync(runDir)
    expect(files).toHaveLength(1)
    const rec = JSON.parse(readFileSync(join(runDir, files[0]!), 'utf8'))
    expect(rec).toMatchObject({ kind: 'bootstrap', dryRun: true })
    expect(rec.summary).toContain('would start bootstrap')
    expect(t.ado.writes).toEqual([]) // dry run: nothing written to ADO
  })

  it('a Task in an unregistered project is skipped and registers nothing', async () => {
    await t.post({ ...fixture('workitem-created.json'), resource: { ...fixture('workitem-created.json').resource, id: 43, rev: 1 } })
    await processOne(t.workerDeps)
    expect(t.registry.list()).toEqual([])
    const row = t.db.prepare('SELECT status, outcome FROM events').get() as { status: string; outcome: string }
    expect(row.status).toBe('skipped')
    expect(row.outcome).toContain('not a story')
  })

  it('the loop guard skips agent-only tag updates without calling ADO', async () => {
    const p = fixture('workitem-updated.json')
    p.resource.fields = { 'System.Rev': {}, 'System.Tags': { oldValue: 'autobuild', newValue: 'autobuild; agent:architected' } }
    await t.post(p)
    await processOne(t.workerDeps)
    const row = t.db.prepare('SELECT status, outcome FROM events').get() as { status: string; outcome: string }
    expect(row).toEqual({ status: 'skipped', outcome: 'only agent:* tags changed' })
    expect(t.registry.list()).toEqual([])
  })

  it('reconcile polls only registered projects and dedupes on rev', async () => {
    const log = silentLog
    expect(await reconcileOnce({ db: t.db, ado: t.ado.client, registry: t.registry, autobuildTag: 'autobuild', log })).toEqual({ checked: 0, enqueued: 0 })
    expect(t.ado.queries).toEqual([]) // nothing registered → no org-wide poll

    await t.post(fixture('workitem-updated.json')) // rev 3 of #42
    await processOne(t.workerDeps) // registers Anchor ERP as bootstrapping
    const r = await reconcileOnce({ db: t.db, ado: t.ado.client, registry: t.registry, autobuildTag: 'autobuild', log })
    expect(r).toEqual({ checked: 1, enqueued: 0 }) // bootstrap story #42 at rev 3 already seen

    t.items[0]!.rev = 4
    expect((await reconcileOnce({ db: t.db, ado: t.ado.client, registry: t.registry, autobuildTag: 'autobuild', log })).enqueued).toBe(1)
  })
})

describe('per-project pause', () => {
  it('holds a paused project\'s events without using attempts, and resume releases them', async () => {
    setProjectPaused(t.db, 'p-anchor', true)
    await t.post(fixture('workitem-updated.json'))
    expect(await processOne(t.workerDeps)).toBe(true)
    const held = t.db.prepare('SELECT status, outcome, attempts FROM events').get() as { status: string; outcome: string; attempts: number }
    expect(held).toEqual({ status: 'pending', outcome: PAUSED_OUTCOME, attempts: 0 })
    expect(await processOne(t.workerDeps)).toBe(false) // not due again yet
    expect(readdirSync(t.dir)).not.toContain('runs')

    setProjectPaused(t.db, 'p-anchor', false)
    expect(releaseHeld(t.db)).toBe(1)
    expect(await processOne(t.workerDeps)).toBe(true)
    const row = t.db.prepare('SELECT status FROM events').get() as { status: string }
    expect(row.status).toBe('done')
    expect(readdirSync(join(t.dir, 'runs', 'anchor-erp', '42'))).toHaveLength(1)
  })
})

describe('queue retries', () => {
  it('backs off, then marks failed after max attempts', () => {
    const db = openDb(':memory:')
    enqueue(db, { eventType: 'workitem.created', workItemId: 1, rev: 1 })
    let now = 0
    for (let i = 1; i <= 3; i++) {
      const ev = claimNext(db, now)!
      expect(ev.attempts).toBe(i)
      expect(claimNext(db, now)).toBeUndefined() // in flight
      const res = fail(db, ev, 'boom', 3, now)
      expect(res).toBe(i < 3 ? 'retry' : 'failed')
      expect(claimNext(db, now)).toBeUndefined() // backing off (or failed)
      now += 10 * 60_000
    }
    expect((db.prepare('SELECT status FROM events').get() as { status: string }).status).toBe('failed')
  })
})

describe('deleted stories and waiting stories', () => {
  const insertStory = (id: number) =>
    t.db.prepare("INSERT INTO stories (ado_project_id, work_item_id, status, state, updated_at) VALUES ('p-anchor', ?, 'needs-info', '{}', 0)").run(id)
  const storyIds = () => (t.db.prepare('SELECT work_item_id AS id FROM stories ORDER BY id').all() as { id: number }[]).map((r) => Number(r.id))

  it('forgets a story when its event finds it deleted in ADO', async () => {
    insertStory(253)
    enqueue(t.db, { eventType: 'workitem.updated', workItemId: 253, rev: 9 })
    expect(await processOne(t.workerDeps)).toBe(true)
    expect(storyIds()).toEqual([])
    expect(t.db.prepare('SELECT status, outcome FROM events WHERE work_item_id = 253').get()).toEqual({ status: 'skipped', outcome: 'deleted in Azure DevOps' })
  })

  it('prunes stories (and queued events) deleted in ADO, keeping the rest', async () => {
    insertStory(42)
    insertStory(253)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 254, rev: 1 })
    const removed = await pruneDeleted({ db: t.db, ado: t.ado.client, log: silentLog })
    expect(removed.sort()).toEqual([253, 254])
    expect(storyIds()).toEqual([42])
    expect(claimNext(t.db)).toBeUndefined()
  })

  it('keeps a waiting event queued without using attempts, and releases it on demand', () => {
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 42, rev: 3 })
    const ev = claimNext(t.db)!
    waitFor(t.db, ev, 'waiting on #41')
    const row = t.db.prepare('SELECT status, attempts, outcome, next_attempt_at FROM events WHERE id = ?').get(ev.id) as { status: string; attempts: number; outcome: string; next_attempt_at: number }
    expect(row).toMatchObject({ status: 'pending', attempts: 0, outcome: WAITING_PREFIX + 'waiting on #41' })
    expect(claimNext(t.db)).toBeUndefined()
    expect(releaseWaiting(t.db, [42])).toBe(1)
    expect(claimNext(t.db)?.id).toBe(ev.id)
  })
})
