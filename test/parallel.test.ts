import { describe, expect, it } from 'vitest'
import { parseProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { claimNext, enqueue } from '../src/queue/events.js'
import { startWorker, type WorkerDeps } from '../src/queue/worker.js'
import { Registry } from '../src/router/registry.js'
import { areasOverlap } from '../src/story/index.js'
import { heldLocks, repoKey, withLock } from '../src/util/locks.js'
import { fakeAdo, silentLog, story } from './helpers.js'

const YAML = (name: string) => `name: ${name}
slug: ${name.toLowerCase()}
ado: { project: ${name} }
repo: https://github.com/x/${name.toLowerCase()}
tiers:
  - { id: backend, agent: backend, paths: ["server/**"] }
`

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('keyed locks', () => {
  it('runs one holder per key at a time, in order, but different keys together', async () => {
    const log: string[] = []
    const gate = deferred()
    const a = withLock('k', async () => {
      log.push('a start')
      await gate.promise
      log.push('a end')
    })
    const b = withLock('k', async () => void log.push('b'))
    const c = withLock('other', async () => void log.push('c'))
    await c
    expect(log).toEqual(['a start', 'c'])
    gate.resolve()
    await Promise.all([a, b])
    expect(log).toEqual(['a start', 'c', 'a end', 'b'])
    expect(heldLocks()).toEqual([])
  })

  it('releases the lock when the holder throws', async () => {
    await expect(withLock('t', async () => Promise.reject(new Error('x')))).rejects.toThrow('x')
    expect(await withLock('t', async () => 'ok')).toBe('ok')
  })

  it('locks a story worktree with its main clone', () => {
    expect(repoKey('/work/projects/ugitfit2.worktrees/story-12')).toBe('git:/work/projects/ugitfit2')
    expect(repoKey('/work/projects/ugitfit2')).toBe('git:/work/projects/ugitfit2')
  })
})

describe('area overlap', () => {
  it('compares folders and files', () => {
    expect(areasOverlap(['server/src/auth/**'], ['server/src/auth/login.ts'])).toBe('server/src/auth/login.ts')
    expect(areasOverlap(['web/src/pages/Login.tsx'], ['server/src/**'])).toBeNull()
    expect(areasOverlap(['web/src/a.ts'], ['web/src/ab.ts'])).toBeNull()
    expect(areasOverlap(['**'], ['anything/x.ts'])).not.toBeNull()
  })
})

describe('parallel workers', () => {
  function setup(slots: number) {
    const db = openDb(':memory:')
    const registry = new Registry(db, '/tmp/projects')
    const items = [
      story(1, { 'System.TeamProject': 'Alpha', 'System.Tags': 'autobuild' }),
      story(2, { 'System.TeamProject': 'Beta', 'System.Tags': 'autobuild' }),
      story(3, { 'System.TeamProject': 'Alpha', 'System.Tags': 'autobuild' }),
    ]
    const ado = fakeAdo(items, [
      { id: 'p-a', name: 'Alpha' },
      { id: 'p-b', name: 'Beta' },
    ])
    for (const [id, name] of [['p-a', 'Alpha'], ['p-b', 'Beta']] as const) {
      registry.claimForBootstrap({ adoProjectId: id, name, storyId: null, repoUrl: `https://github.com/x/${name}` })
      registry.setStatus(id, 'active')
    }
    const gates = new Map<number, ReturnType<typeof deferred>>()
    const running = new Set<number>()
    let maxConcurrent = 0
    const runs: number[] = []
    const deps: WorkerDeps = {
      db,
      log: silentLog,
      maxAttempts: 3,
      idleMs: 10,
      slots,
      router: { ado: ado.client, registry, autobuildTag: 'autobuild', loadProjectConfig: async (folder) => parseProjectConfig(YAML(folder.includes('beta') ? 'Beta' : 'Alpha')) },
      executor: {
        db,
        log: silentLog,
        runsDir: '/tmp/runs-parallel-test',
        dryRun: false,
        live: {
          isLive: () => true,
          bootstrap: async () => 'n/a',
          reportMisconfigured: async () => 'n/a',
          runStory: async (r) => {
            runs.push(r.workItemId)
            running.add(r.workItemId)
            maxConcurrent = Math.max(maxConcurrent, running.size)
            const g = deferred()
            gates.set(r.workItemId, g)
            await g.promise
            running.delete(r.workItemId)
            return 'ok'
          },
        },
      },
    }
    return { db, deps, gates, running, runs, max: () => maxConcurrent }
  }

  it('works on stories of different projects at the same time', async () => {
    const t = setup(3)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 1, rev: 1 })
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 2, rev: 1 })
    const w = startWorker(t.deps)
    await until(() => t.running.size === 2)
    expect(w.status()).toMatchObject({ slots: 3, busy: 2, draining: false })
    t.gates.get(1)!.resolve()
    t.gates.get(2)!.resolve()
    await until(() => t.running.size === 0)
    await w.stop()
    expect(t.max()).toBe(2)
  })

  it('never runs two events of the same story at once', async () => {
    const t = setup(3)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 1, rev: 1 })
    enqueue(t.db, { eventType: 'workitem.updated', workItemId: 1, rev: 2 })
    const first = claimNext(t.db)!
    expect(first.rev).toBe(1)
    expect(claimNext(t.db)).toBeUndefined() // rev 2 waits while rev 1 is processing
    t.db.prepare("UPDATE events SET status = 'done' WHERE id = ?").run(first.id)
    expect(claimNext(t.db)?.rev).toBe(2)
  })

  it('with one slot, works one story at a time as before', async () => {
    const t = setup(1)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 1, rev: 1 })
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 2, rev: 1 })
    const w = startWorker(t.deps)
    await until(() => t.running.size === 1)
    await new Promise((r) => setTimeout(r, 50))
    expect(t.running.size).toBe(1)
    t.gates.get(1)!.resolve()
    await until(() => t.gates.has(2))
    t.gates.get(2)!.resolve()
    await until(() => t.running.size === 0)
    await w.stop()
    expect(t.max()).toBe(1)
  })

  it('drain lets running stories finish and starts nothing new until it is turned off', async () => {
    const t = setup(3)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 1, rev: 1 })
    const w = startWorker(t.deps)
    await until(() => t.running.size === 1)
    w.setDraining(true)
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 2, rev: 1 })
    w.kick()
    await new Promise((r) => setTimeout(r, 60))
    expect(t.runs).toEqual([1])
    t.gates.get(1)!.resolve()
    await until(() => t.running.size === 0)
    expect(w.status()).toMatchObject({ busy: 0, draining: true })
    w.setDraining(false)
    await until(() => t.runs.includes(2))
    t.gates.get(2)!.resolve()
    await until(() => t.running.size === 0)
    await w.stop()
  })
})
