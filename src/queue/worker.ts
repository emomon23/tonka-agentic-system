import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import { TrackerError } from '../tracker/types.js'
import type { WorkItemEvent } from '../ado/events.js'
import { execute, type ExecutorDeps } from '../orchestrator/executor.js'
import { skipReason } from '../orchestrator/loopGuard.js'
import { NOT_FOUND, route, type RouterDeps } from '../router/index.js'
import { isPaused, isProjectPaused } from './db.js'
import { storyKey, type TeamCoordinator } from '../team/coordinator.js'
import { claimNext, fail, finish, forgetWorkItem, hold, recoverInterrupted, processingCount, releaseAllWaiting, waitFor, WaitingError, type QueuedEvent } from './events.js'

// The queue workers: `slots` loops (MAX_PARALLEL_STORIES) each take the next due event.
// claimNext never hands out a work item that is already being processed, so one story
// is only ever worked on by one slot. Shared resources inside a story run (git, the
// project's test database, merge + deploy) are guarded by keyed locks (util/locks.ts).

export interface WorkerDeps {
  db: DatabaseSync
  log: Logger
  router: RouterDeps
  executor: ExecutorDeps
  agentIdentity?: string
  maxAttempts: number
  idleMs?: number
  slots?: number
  // Team mode: a story's lease is taken before it runs, and given back once it ships.
  team?: TeamCoordinator
}

export async function processOne(deps: WorkerDeps, now = Date.now()): Promise<boolean> {
  const ev = claimNext(deps.db, now)
  if (!ev) return false
  await handle(ev, deps)
  return true
}

async function handle(ev: QueuedEvent, deps: WorkerDeps): Promise<void> {
  const log = deps.log.child({ eventId: ev.id, workItemId: ev.work_item_id, rev: ev.rev })
  try {
    const payload = JSON.parse(ev.payload) as WorkItemEvent
    const skip = payload.eventType === 'workitem.updated' ? skipReason(payload, deps.agentIdentity) : null
    if (skip) {
      finish(deps.db, ev.id, 'skipped', skip)
      log.debug({ skip }, 'skipped by loop guard')
      return
    }
    const r = await route(ev.work_item_id, deps.router)
    if (r.kind === 'ignore' && r.reason.startsWith(NOT_FOUND)) {
      forgetWorkItem(deps.db, ev.work_item_id)
      log.info('work item deleted in ADO; removed it')
      return
    }
    const projectId = r.kind === 'ignore' ? undefined : r.project.ado_project_id
    if (projectId && isProjectPaused(deps.db, projectId)) {
      hold(deps.db, ev)
      log.info({ project: r.kind === 'ignore' ? undefined : r.project.name }, 'project paused; event held')
      return
    }
    const works = r.kind === 'orchestrate' && r.decision.action !== 'none'
    const key = r.kind === 'ignore' ? '' : storyKey(r.project.ado_project_id, ev.work_item_id)
    if (deps.team && works) {
      const c = await deps.team.claim({ story: key, status: 'running' })
      if (!c.granted) {
        finish(deps.db, ev.id, 'skipped', `team: worked by ${c.holder ?? 'another worker'}`)
        log.info({ holder: c.holder }, 'story is leased to another team worker; skipped')
        return
      }
    }
    const summary = await execute(r, { eventId: ev.id, rev: ev.rev }, deps.executor)
    if (deps.team && works && storyStatus(deps.db, projectId!, ev.work_item_id) === 'shipped') await deps.team.release(key).catch(() => undefined)
    finish(deps.db, ev.id, r.kind === 'ignore' ? 'skipped' : 'done', summary)
    // A story finished a run: stories waiting on it (dependency or overlap) re-check now.
    if (r.kind === 'orchestrate' || r.kind === 'bootstrap') releaseAllWaiting(deps.db)
  } catch (e) {
    if (e instanceof WaitingError) {
      waitFor(deps.db, ev, e.message)
      log.info({ reason: e.message }, 'story waits for the stories it depends on')
      return
    }
    const msg = e instanceof Error ? e.message : String(e)
    // A rejected PAT will not fix itself on retry, but retrying is harmless and the
    // error is loud in the log; keep one code path.
    const result = fail(deps.db, ev, msg, deps.maxAttempts)
    log[e instanceof TrackerError && [401, 403].includes(e.status) ? 'error' : 'warn']({ err: msg, result }, 'event processing failed')
  }
}

function storyStatus(db: DatabaseSync, projectId: string, id: number): string | undefined {
  return (db.prepare('SELECT status FROM stories WHERE ado_project_id = ? AND work_item_id = ?').get(projectId, id) as { status: string } | undefined)?.status
}

export interface Worker {
  kick: () => void
  stop: () => Promise<void>
  // Draining: finish what's running, start nothing new (used before a restart). In
  // memory on purpose, so a restart always comes back undrained.
  setDraining: (on: boolean) => void
  status: () => { slots: number; busy: number; draining: boolean }
}

export function startWorker(deps: WorkerDeps): Worker {
  const recovered = recoverInterrupted(deps.db)
  if (recovered) deps.log.info({ recovered }, 'requeued events interrupted by a restart')

  const slots = Math.max(1, Math.floor(deps.slots ?? 1))
  let stopped = false
  let draining = false
  const sleepers = new Set<() => void>()

  const nap = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t)
        sleepers.delete(done)
        resolve()
      }
      const t = setTimeout(done, deps.idleMs ?? 2000)
      sleepers.add(done)
    })
  const wakeAll = () => [...sleepers].forEach((w) => w())

  const loop = async () => {
    while (!stopped) {
      let didWork = false
      if (!draining && !isPaused(deps.db)) {
        try {
          didWork = await processOne(deps)
        } catch (e) {
          deps.log.error({ err: (e as Error).message }, 'worker loop error')
        }
        // Another slot may have work now that this one is free or finished.
        if (didWork) wakeAll()
      }
      if (!didWork && !stopped) await nap()
    }
  }
  const running = Array.from({ length: slots }, () => loop())
  deps.log.info({ slots }, 'queue workers started')

  return {
    kick: wakeAll,
    stop: async () => {
      stopped = true
      wakeAll()
      await Promise.all(running)
    },
    setDraining: (on) => {
      draining = on
      deps.log.warn({ draining: on }, on ? 'draining: no new work will start' : 'drain off')
      if (!on) wakeAll()
    },
    status: () => ({ slots, busy: processingCount(deps.db), draining }),
  }
}
