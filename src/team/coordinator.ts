import { randomBytes } from 'node:crypto'
import type { StoryReport, TeamStore } from './store.js'
import type { TeamClient } from './client.js'

// What the engine asks in team mode, whichever side it runs on:
//  - accept: should this engine work this story at all?
//      worker: stories assigned to its tracker user, or reassigned to it
//      server: stories no worker owns (assigned to nobody with a worker)
//  - claim/release: the story's lease, so one worker works a story at a time and a
//    sleeping laptop keeps its story until it wakes (or an admin reassigns it)
//  - withLock: one holder at a time across the team (the merge lane per repo)

export interface Assignee {
  displayName?: string
  uniqueName?: string
}

export interface TeamCoordinator {
  role: 'server' | 'worker'
  selfId: string
  accept(story: string, assignee: Assignee): Promise<string | null> // null = work it, else why not
  claim(r: StoryReport): Promise<{ granted: boolean; holder?: string }>
  release(story: string): Promise<void>
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T>
}

export const storyKey = (projectId: string, workItemId: number) => `${projectId}:${workItemId}`

const sameUser = (user: string, a: Assignee) => {
  const u = user.trim().toLowerCase()
  return !!u && [a.uniqueName, a.displayName].some((n) => n?.trim().toLowerCase() === u)
}

export const LOCK_TTL_MS = 30 * 60_000

async function lockLoop<T>(acquire: () => Promise<boolean>, release: () => Promise<void>, fn: () => Promise<T>, o: { pollMs: number; timeoutMs: number; name: string; renewMs?: number }): Promise<T> {
  const deadline = Date.now() + o.timeoutMs
  while (!(await acquire())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for the team lock "${o.name}"`)
    await new Promise((r) => setTimeout(r, o.pollMs))
  }
  // Keep the lock while fn runs (a ship lane can outlast the lock's TTL).
  const renew = setInterval(() => void acquire().catch(() => undefined), o.renewMs ?? LOCK_TTL_MS / 3)
  try {
    return await fn()
  } finally {
    clearInterval(renew)
    await release().catch(() => undefined)
  }
}

export function serverCoordinator(store: TeamStore, o: { pollMs?: number; timeoutMs?: number } = {}): TeamCoordinator {
  return {
    role: 'server',
    selfId: 'server',
    async accept(story, assignee) {
      const holder = await store.holderOf(story)
      if (holder === 'server') return null
      const workers = await store.workers()
      if (holder) return `worked by ${workers.find((w) => w.id === holder)?.name ?? holder} (team worker)`
      const w = await store.workerForAssignee([assignee.uniqueName, assignee.displayName])
      return w ? `assigned to ${w.tracker_user}, whose worker ${w.name} works it` : null
    },
    claim: (r) => store.claim('server', r),
    release: (story) => store.release('server', story),
    withLock(name, fn) {
      const holder = `server:${randomBytes(4).toString('hex')}`
      return lockLoop(() => store.acquire(name, holder, LOCK_TTL_MS), () => store.releaseLock(name, holder), fn, { pollMs: o.pollMs ?? 3000, timeoutMs: o.timeoutMs ?? 45 * 60_000, name })
    },
  }
}

export function workerCoordinator(client: TeamClient, me: { workerId: string; trackerUser: string }, o: { pollMs?: number; timeoutMs?: number } = {}): TeamCoordinator {
  return {
    role: 'worker',
    selfId: me.workerId,
    async accept(story, assignee) {
      if (sameUser(me.trackerUser, assignee)) return null
      if ((await client.holder(story)) === me.workerId) return null // reassigned to this worker
      const who = assignee.displayName || assignee.uniqueName
      return who ? `assigned to ${who}, not to this worker's user (${me.trackerUser})` : `not assigned to anyone; this worker works ${me.trackerUser}'s stories`
    },
    claim: (r) => client.claim(r),
    release: (story) => client.release(story),
    withLock(name, fn) {
      const holder = randomBytes(4).toString('hex')
      return lockLoop(() => client.acquire(name, holder, LOCK_TTL_MS), () => client.releaseLock(name, holder), fn, { pollMs: o.pollMs ?? 5000, timeoutMs: o.timeoutMs ?? 45 * 60_000, name })
    },
  }
}
