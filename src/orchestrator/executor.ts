import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import type { Route } from '../router/index.js'

// Executes a routing decision. Projects in LIVE_PROJECTS (with DRY_RUN=false) get the
// real bootstrap; everything else is a dry run: the decision is logged, recorded in the
// runs table and written to runs/<project>/<workItemId>/, and nothing else is touched.

export function describe(r: Route): string {
  switch (r.kind) {
    case 'ignore':
      return `ignore #${r.workItemId}: ${r.reason}`
    case 'wait':
      return `wait #${r.workItemId} (${r.project.name}): ${r.reason}`
    case 'misconfigured':
      return `misconfigured ${r.project.name}: ${r.reason} (would comment on #${r.workItemId} and tag agent:blocked)`
    case 'bootstrap':
      if (r.needsInfo) return `would tag #${r.workItemId} agent:needs-info and ask: ${r.needsInfo}`
      return `would ${r.resume ? 'resume' : 'start'} bootstrap of "${r.project.name}" from story #${r.workItemId} using ${r.repoUrl ?? 'local git only (no GitHub repo)'} (scaffold if empty, onboard if it has code)`
    case 'create-repo':
      return `would create the GitHub repo for ${r.project.name} from story #${r.workItemId} (or close it if the repo already exists)`
    case 'orchestrate':
      return r.decision.action === 'none'
        ? `no action for #${r.workItemId} (${r.project.name}): ${r.decision.reason}`
        : `would run ${r.decision.action} for #${r.workItemId} (${r.project.name}): ${r.decision.reason}`
  }
}

export interface ExecutorDeps {
  db: DatabaseSync
  log: Logger
  runsDir: string
  dryRun: boolean
  // Phase 2: live execution for projects in LIVE_PROJECTS (and DRY_RUN=false).
  live?: {
    isLive: (slug: string) => boolean
    bootstrap: (route: Extract<Route, { kind: 'bootstrap' }>) => Promise<string>
    reportMisconfigured: (route: Extract<Route, { kind: 'misconfigured' }>) => Promise<string>
    runStory: (route: Extract<Route, { kind: 'orchestrate' }>) => Promise<string>
    createRepo?: (route: Extract<Route, { kind: 'create-repo' }>) => Promise<string>
  }
}

export async function execute(
  route: Route,
  ctx: { eventId: number; rev: number },
  deps: ExecutorDeps,
): Promise<string> {
  const projectId = 'project' in route ? route.project.ado_project_id : (route.adoProjectId ?? null)
  const slug = 'project' in route ? route.project.slug : '_unregistered'
  const live = 'project' in route && deps.live?.isLive(slug) ? deps.live : undefined

  let summary = describe(route)
  let dryRun = true
  if (live && route.kind === 'bootstrap') {
    deps.log.info({ workItemId: route.workItemId, slug }, `LIVE bootstrap of ${route.project.name}`)
    summary = await live.bootstrap(route)
    dryRun = false
  } else if (live && route.kind === 'orchestrate' && route.decision.action !== 'none') {
    deps.log.info({ workItemId: route.workItemId, slug }, `LIVE story pipeline for #${route.workItemId} (${route.decision.reason})`)
    summary = await live.runStory(route)
    dryRun = false
  } else if (live?.createRepo && route.kind === 'create-repo') {
    deps.log.info({ workItemId: route.workItemId, slug }, `LIVE create-repo for ${route.project.name}`)
    summary = await live.createRepo(route)
    dryRun = false
  } else if (live && route.kind === 'misconfigured') {
    summary = await live.reportMisconfigured(route)
    dryRun = false
  } else {
    // wait, ignore, no-action decisions and every non-live project stay dry runs.
    deps.log.info({ workItemId: route.workItemId, kind: route.kind, projectId }, `DRY-RUN ${summary}`)
  }
  if (!dryRun) deps.log.info({ workItemId: route.workItemId, slug }, summary)

  if (route.kind === 'ignore') return summary // keep the runs table for actionable decisions

  const record = {
    at: new Date().toISOString(),
    eventId: ctx.eventId,
    workItemId: route.workItemId,
    rev: ctx.rev,
    dryRun,
    kind: route.kind,
    summary,
    route: { ...route, config: undefined },
  }
  deps.db
    .prepare('INSERT INTO runs (event_id, ado_project_id, work_item_id, rev, decision, dry_run, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.eventId, projectId, route.workItemId, ctx.rev, JSON.stringify(record), dryRun ? 1 : 0, Date.now())

  const dir = join(deps.runsDir, slug, String(route.workItemId))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${record.at.replace(/[:.]/g, '-')}-rev${ctx.rev}.json`), JSON.stringify(record, null, 2))
  return summary
}
