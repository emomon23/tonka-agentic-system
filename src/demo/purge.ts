import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { localOriginDir } from '../bootstrap/index.js'
import { dbIdent } from '../provision/postgres.js'
import { setProjectPaused } from '../queue/db.js'
import { slugify, type Registry } from '../router/registry.js'

// Deleting a DEMO project completely (delete_demo_project; playbooks/demo.md): its running
// app, route, images and volumes, its databases and secrets, its folders, the GitHub repo the
// engine created for it, its Azure DevOps project (or Drive folder) and the engine's records.
//
// Callers must already have checked that the project is flagged as a demo and that the caller
// may delete it. Every step is safe to repeat; a failing step is reported and the rest go on.

export interface DemoPurgeDeps {
  db: DatabaseSync
  registry: Registry
  projectsDir: string
  runsDir: string
  appsDomain: string
  githubOwner: string
  // "<owner>/<name>" of a repo the engine created on its code host, or null when the
  // URL is not one of ours (default: GitHub repos under githubOwner).
  ownRepoName?: (url: string) => string | null
  purgeApp: (slug: string) => Promise<unknown>
  dropDb: (slug: string) => Promise<string[]>
  // true / false when the token's scopes are known; null when they can't be read.
  canDeleteRepo: () => Promise<boolean | null>
  deleteRepo: (ownerAndName: string) => Promise<void>
  deleteTrackerProject: (adoProjectId: string) => Promise<void>
  forgetAccess: (adoProjectId: string) => void
}

export interface DemoTarget {
  adoProjectId: string
  name: string
  createdRepoUrl: string | null
}

interface Plan {
  slug: string
  dirs: string[]
  dbs: string[]
  appUrl: string
  repo: string | null // owner/name, only if it is the repo the engine created
  repoNote: string | null
}

function planFor(t: DemoTarget, deps: DemoPurgeDeps): Plan {
  const row = deps.registry.get(t.adoProjectId)
  const slug = row?.slug ?? slugify(t.name)
  const folder = row?.folder ?? join(deps.projectsDir, slug)
  const id = dbIdent(slug)
  let repo: string | null = null
  if (t.createdRepoUrl && deps.ownRepoName) repo = deps.ownRepoName(t.createdRepoUrl)
  else if (t.createdRepoUrl) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(t.createdRepoUrl)
    repo = m && m[1]!.toLowerCase() === deps.githubOwner.toLowerCase() ? `${m[1]}/${m[2]}` : null
  }
  return {
    slug,
    dirs: [folder, `${folder}.worktrees`, localOriginDir(folder, slug), join(deps.runsDir, slug)],
    dbs: [`${id}_dev`, `${id}_test`],
    appUrl: `https://${slug}.${deps.appsDomain}`,
    repo,
    repoNote: t.createdRepoUrl && !repo ? `the recorded repo ${t.createdRepoUrl} is not under ${deps.githubOwner}; it will be kept` : null,
  }
}

// A folder may only be removed if it sits strictly inside the projects or runs folder and is
// named after this project.
export function safeToRemove(dir: string, slug: string, roots: string[]): boolean {
  const p = resolve(dir)
  const name = basename(p)
  const nameOk = name === slug || name === `${slug}.worktrees` || name === `${slug}.git`
  return nameOk && roots.some((r) => {
    const root = resolve(r)
    return p !== root && (p.startsWith(root + sep) || p.startsWith(join(root, '.local-remotes') + sep))
  })
}

// Work items of this project that a worker is processing right now.
export function runningWork(db: DatabaseSync, registry: Registry, adoProjectId: string): number[] {
  const mine = new Set(
    (db.prepare('SELECT work_item_id FROM stories WHERE ado_project_id = ?').all(adoProjectId) as { work_item_id: number }[]).map((r) => Number(r.work_item_id)),
  )
  const boot = registry.get(adoProjectId)?.bootstrap_story_id
  if (boot) mine.add(Number(boot))
  return (db.prepare("SELECT work_item_id, project_hint FROM events WHERE status = 'processing'").all() as { work_item_id: number; project_hint: string | null }[])
    .filter((e) => mine.has(Number(e.work_item_id)) || e.project_hint === adoProjectId)
    .map((e) => Number(e.work_item_id))
}

// What will be removed, for the read-back before the confirmation.
export async function describeDemoPurge(t: DemoTarget, deps: DemoPurgeDeps): Promise<string[]> {
  const p = planFor(t, deps)
  let repoLine: string
  if (!t.createdRepoUrl) repoLine = 'GitHub repo: none was created'
  else if (p.repoNote) repoLine = `GitHub repo: ${p.repoNote}`
  else {
    const can = await deps.canDeleteRepo()
    repoLine =
      can === false
        ? `GitHub repo ${t.createdRepoUrl}: will be KEPT (the engine's GitHub token lacks the delete_repo permission)`
        : `GitHub repo ${t.createdRepoUrl}: deleted PERMANENTLY`
  }
  return [
    `The app at ${p.appUrl}: stopped, its containers, images, volumes and route removed`,
    `Databases ${p.dbs.join(' and ')}, the database role and the secrets file`,
    `Folders: ${p.dirs.filter((d) => existsSync(d)).join(', ') || '(none on disk)'}`,
    repoLine,
    `The project "${t.name}" in Azure DevOps (or Google Drive) with all its stories`,
    "The engine's records: registry, story history, queue, access grants",
  ]
}

export async function purgeDemo(t: DemoTarget, deps: DemoPurgeDeps): Promise<{ done: string[]; failed: string[] }> {
  const p = planFor(t, deps)
  const done: string[] = []
  const failed: string[] = []
  const step = async (label: string, fn: () => Promise<string | string[] | void>) => {
    try {
      const r = await fn()
      if (Array.isArray(r)) done.push(...r)
      else done.push(r || label)
    } catch (e) {
      failed.push(`${label}: ${(e as Error).message.slice(0, 300)}`)
    }
  }
  const row = deps.registry.get(t.adoProjectId)
  const workItems = [
    ...(deps.db.prepare('SELECT work_item_id FROM stories WHERE ado_project_id = ?').all(t.adoProjectId) as { work_item_id: number }[]).map((r) => Number(r.work_item_id)),
    ...(row?.bootstrap_story_id ? [Number(row.bootstrap_story_id)] : []),
  ]

  await step('paused the agents and dropped queued work', async () => {
    setProjectPaused(deps.db, t.adoProjectId, true)
    deps.db.prepare("DELETE FROM events WHERE status = 'pending' AND project_hint = ?").run(t.adoProjectId)
    for (const id of workItems) deps.db.prepare("DELETE FROM events WHERE status = 'pending' AND work_item_id = ?").run(id)
  })
  await step(`app ${p.appUrl} stopped, its containers, images, volumes and route removed`, async () => {
    await deps.purgeApp(p.slug)
  })
  await step('databases', async () => {
    const r = await deps.dropDb(p.slug)
    return r.length ? r.map((x) => `dropped ${x}`) : 'no databases to drop'
  })
  for (const dir of p.dirs) {
    if (!existsSync(dir)) continue
    await step(`removed ${dir}`, async () => {
      if (!safeToRemove(dir, p.slug, [deps.projectsDir, deps.runsDir])) throw new Error('refused: not inside the projects or runs folder')
      await rm(dir, { recursive: true, force: true })
    })
  }
  if (p.repo) {
    await step(`deleted GitHub repo ${p.repo}`, async () => {
      if ((await deps.canDeleteRepo()) === false) throw new Error("kept: the engine's GitHub token lacks the delete_repo permission")
      await deps.deleteRepo(p.repo!)
    })
  } else if (p.repoNote) failed.push(`GitHub repo: ${p.repoNote}`)
  await step(`deleted the project "${t.name}" from Azure DevOps / Google Drive`, async () => {
    await deps.deleteTrackerProject(t.adoProjectId)
  })
  await step("removed the engine's records", async () => {
    deps.registry.remove(t.adoProjectId)
    deps.db.prepare('DELETE FROM stories WHERE ado_project_id = ?').run(t.adoProjectId)
    deps.db.prepare('DELETE FROM runs WHERE ado_project_id = ?').run(t.adoProjectId)
    for (const id of workItems) deps.db.prepare('DELETE FROM events WHERE work_item_id = ?').run(id)
    deps.db.prepare('DELETE FROM kv WHERE key = ?').run(`paused:${t.adoProjectId}`)
    deps.forgetAccess(t.adoProjectId)
  })
  return { done, failed }
}
