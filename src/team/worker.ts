import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import { getFlag, setFlag } from '../queue/db.js'
import type { Registry } from '../router/registry.js'
import type { StepLog } from '../steps.js'
import { registerWithServer, TeamClient, TeamVersionError } from './client.js'
import { storyKey } from './coordinator.js'
import type { StoryReport } from './store.js'

// A team worker (TEAM_ROLE=worker): a laptop or machine that works its user's stories.
// It joins the team server once with a join code, then, over outbound HTTPS only:
//  - syncs the projects the server set up (and clones their repos here)
//  - sends a heartbeat every TEAM_HEARTBEAT_SEC with the stories it has in flight, which
//    keeps their leases; stories reassigned to another worker while it slept are dropped
//  - notices when it wakes from sleep and polls the tracker right away, so stories
//    continue from their last finished step, on the same branch

export interface WorkerIdentity {
  serverUrl: string
  workerId: string
  token: string
  name: string
}

export async function loadOrJoin(
  file: string,
  o: { serverUrl: string; joinCode?: string; name: string; trackerUser: string; version: string },
  f: typeof fetch = fetch,
): Promise<WorkerIdentity> {
  if (existsSync(file)) {
    const id = JSON.parse(await readFile(file, 'utf8')) as WorkerIdentity
    if (id.serverUrl === o.serverUrl && id.token) return id
  }
  if (!o.joinCode) throw new Error(`this worker has not joined ${o.serverUrl} yet: set TEAM_JOIN_CODE (ask the team admin for one)`)
  const r = await registerWithServer(o.serverUrl, { code: o.joinCode, name: o.name, trackerUser: o.trackerUser, version: o.version }, f)
  const id: WorkerIdentity = { serverUrl: o.serverUrl, workerId: r.workerId, token: r.token, name: o.name }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(id, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
  return id
}

const HANDED_OFF = 'team:handed-off'
export const handedOff = (db: DatabaseSync): Set<string> => new Set(JSON.parse(getFlag(db, HANDED_OFF) ?? '[]') as string[])
export function markHandedOff(db: DatabaseSync, stories: string[]) {
  const s = handedOff(db)
  for (const x of stories) s.add(x)
  setFlag(db, HANDED_OFF, JSON.stringify([...s].slice(-1000)))
}

// Stories this worker has in flight (not shipped), from its own story table.
export function activeStories(db: DatabaseSync, now = Date.now()): StoryReport[] {
  const gone = handedOff(db)
  const rows = db
    .prepare("SELECT ado_project_id AS pid, work_item_id AS id, status, state FROM stories WHERE status != 'shipped' AND updated_at > ?")
    .all(now - 30 * 24 * 3600_000) as { pid: string; id: number; status: string; state: string }[]
  const out: StoryReport[] = []
  for (const r of rows) {
    const story = storyKey(r.pid, Number(r.id))
    if (gone.has(story)) continue
    let st: { branch?: string; costUsd?: number; title?: string; steps?: StepLog[] } = {}
    try {
      st = JSON.parse(r.state)
    } catch {
      /* keep defaults */
    }
    out.push({ story, status: r.status, branch: st.branch, costUsd: st.costUsd ?? 0, title: st.title, step: st.steps?.at(-1)?.name })
  }
  return out
}

export async function syncProjects(client: TeamClient, registry: Registry, clone: (url: string, dir: string) => Promise<void>, log: Logger): Promise<{ added: string[]; cloned: string[] }> {
  const added: string[] = []
  const cloned: string[] = []
  for (const p of await client.projects()) {
    if (registry.adopt(p)) added.push(p.name)
    const row = registry.get(p.adoProjectId)!
    if (p.repoUrl && !existsSync(row.folder)) {
      try {
        await clone(p.repoUrl, row.folder)
        cloned.push(p.name)
      } catch (e) {
        log.warn({ project: p.name, err: (e as Error).message }, 'team worker could not clone the project repo')
      }
    }
  }
  if (added.length || cloned.length) log.info({ added, cloned }, 'team projects synced')
  return { added, cloned }
}

export interface TeamWorkerDeps {
  client: TeamClient
  db: DatabaseSync
  registry: Registry
  clone: (url: string, dir: string) => Promise<void>
  version: string
  heartbeatSec: number
  queue: { status: () => { slots: number; busy: number } }
  // After a wake from sleep (or a reconnect): poll the tracker now.
  onWake: () => void
  log: Logger
}

export function startTeamWorker(d: TeamWorkerDeps): { tick: () => Promise<void>; stop: () => void } {
  // The team server's interval wins (it decides when a worker counts as offline).
  let every = d.heartbeatSec * 1000
  let last = 0
  let failing = false
  let timer: NodeJS.Timeout | undefined
  let syncedAt = 0
  const tick = async () => {
    const now = Date.now()
    const woke = last > 0 && now - last > 3 * every
    last = now
    try {
      if (now - syncedAt > 10 * every || woke || failing) {
        await syncProjects(d.client, d.registry, d.clone, d.log)
        syncedAt = now
      }
      const q = d.queue.status()
      const r = await d.client.heartbeat({ version: d.version, busy: q.busy, slots: q.slots, stories: activeStories(d.db, now) })
      if (r.heartbeatSec && r.heartbeatSec * 1000 !== every) every = Math.min(Math.max(r.heartbeatSec, 10), 600) * 1000
      if (r.reassigned.length) {
        markHandedOff(d.db, r.reassigned)
        d.log.warn({ stories: r.reassigned }, 'stories were reassigned to another worker; this worker stops working them')
      }
      if (woke || failing) {
        d.log.info({ woke, reconnected: failing }, 'team worker is back: polling the tracker to resume stories')
        d.onWake()
      }
      failing = false
    } catch (e) {
      if (!failing) d.log[e instanceof TeamVersionError ? 'error' : 'warn']({ err: (e as Error).message }, 'team heartbeat failed')
      failing = true
    }
  }
  const loop = () => {
    timer = setTimeout(() => void tick().finally(loop), every)
  }
  void tick().finally(loop)
  return { tick, stop: () => timer && clearTimeout(timer) }
}
