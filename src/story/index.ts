import type { ToolchainCheck } from '../toolchain/index.js'
import { hasStaging, recordDeployment, stagingHost } from '../deploy/index.js'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import { changeTags, hasTag, type Story, type Tracker } from '../tracker/types.js'
import { describeStory } from './untrusted.js'
import { readInside, writeInside } from '../util/safefs.js'
import { shareWithAgents } from '../agents/isolation.js'
import { escapeHtml } from '../util/html.js'
import { agentEnv, pathAllowed, type AgentRunner, type AgentRunResult } from '../agents/run.js'
import { stripHtml } from '../bootstrap/index.js'
import type { Git } from '../bootstrap/git.js'
import type { HostRunner } from '../hosting/client.js'
import type { Notifier } from '../notify.js'
import { buildGateOpen, TAGS } from '../orchestrator/state.js'
import { addUsage, held, metricsOf, parseNumstat, resumed, type StoryMetrics } from './metrics.js'
import { effectiveTriggers } from '../project/triggers.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH, type ProjectConfig } from '../project/config.js'
import type { HireRequest, HireResult } from '../agents/hire.js'
import { parseNewTiers, withNewTiers } from '../agents/newTiers.js'
import { findPack, genericRoleOf } from '../agents/packs.js'
import type { ProjectDb } from '../provision/postgres.js'
import { slugify, type ProjectRow } from '../router/registry.js'
import { stepTracker, type StepLog } from '../steps.js'
import { sh, type ExecResult } from '../util/exec.js'
import { releaseWaiting, WaitingError } from '../queue/events.js'
import { withLock } from '../util/locks.js'
import { brand } from '../brand.js'


// The story pipeline (phases 3 and 4) for a registered project:
//   predecessors shipped? → prepare → architect (a complete contract: data models, API,
//   database, UI and per-tier tasks; + child Tasks) → every implementer tier and QA
//   (writing tests) at the same time, each limited to its own paths → QA runs the tests
//   → verify with the project's commands, routing failures back to the owning tier
//   (capped) → ship:
//   summary in docs/history, push the story branch, merge to the default branch when
//   merge.mode is auto (which triggers the project's own deploy) or open a PR, wait for
//   the deploy, then report on the story.
// Progress is stored per story, so a crash or a retry resumes after the last finished step.

export type StoryTier = ProjectConfig['tiers'][number]

// 'no-workflow' only comes from GitHub-deployed projects (cloudrun/other) with no workflow
// for the commit; local projects are deployed here and report success or failure.
const DEPLOY_OK = ['success', 'no-workflow', 'skipped']

export interface DeployResult {
  conclusion: string
  url?: string
  workflows: string[]
  sha?: string
  error?: string
}

export interface StoryState {
  done: string[]
  costUsd: number
  startedAt: string
  branch?: string
  tiers?: string[]
  taskIds?: Record<string, number>
  contract?: string
  summaries: Record<string, string>
  commits: string[]
  fixRounds: number
  // When the architect split the story: the ids of the new stories, in order.
  splitInto?: number[]
  assumptions?: string[]
  // Shared files outside a tier's paths that the architect let that tier change.
  extraPaths?: Record<string, string[]>
  // Files and folders the architect expects this story to change (for overlap checks
  // between stories running at the same time in one project).
  areas?: string[]
  mergeSha?: string
  prUrl?: string
  deploy?: DeployResult
  // For the portal.
  title?: string
  createdAt?: string
  steps?: StepLog[]
  // Network blips in a row (a short outage waits and retries instead of blocking), and
  // how many steps were done at the last one (progress since then resets the count).
  transientWaits?: number
  transientAtStep?: number
  // Why this story opens a pull request although the project merges automatically
  // (it changed files that control how stories are checked or built).
  reviewReason?: string
  // For the portal and reports: who created the story (for stories made through Claude,
  // the person who asked), who it's assigned to, and the reporting numbers.
  createdBy?: string
  assignedTo?: string
  metrics?: StoryMetrics
}

const who = (i: { displayName?: string; uniqueName?: string } | undefined) => i?.displayName || i?.uniqueName || undefined
// Stories created through Claude are created by the engine's account; their description
// says who asked ("Requested by jane@example.com").
const requestedBy = (html: string) => /Requested by\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(html)?.[1]

export class StoryBlocked extends Error {}
class NeedsInfo extends Error {
  constructor(readonly questions: string[]) {
    super('the architect needs more information')
  }
}

export interface StoryDeps {
  ado: Tracker
  db: DatabaseSync
  git: Git
  runAgent: AgentRunner
  ensureDb: (slug: string) => Promise<ProjectDb | null>
  openPullRequest: (dir: string, p: { base: string; head: string; title: string; body: string }) => Promise<string>
  waitForDeploy: (repoUrl: string, sha: string) => Promise<{ conclusion: string; url?: string; workflows: string[] }>
  runCommand?: (command: string, opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<ExecResult>
  // Local hosting (projects on this server): host-runner rebuilds the project folder.
  host?: HostRunner
  waitForHealthy?: (url: string) => Promise<boolean>
  notify: Notifier
  // The project's client owner and teammates, for their plainer emails.
  recipients?: (adoProjectId: string) => string[]
  // Stack and toolchain check (src/toolchain), before any agent runs. Absent = no check.
  toolchain?: ToolchainCheck
  // Team mode: the ship lane also holds this team-wide lock, so workers on different
  // machines merge into the same repo one at a time. Absent = local lock only.
  teamLock?: <T>(name: string, fn: () => Promise<T>) => Promise<T>
  // Hiring (src/agents/hire.ts), for a new tier the architect asks for whose agent doesn't
  // exist. Absent: that tier gets the closest generic agent.
  hire?: (req: HireRequest) => Promise<HireResult>
  log: Logger
  cfg: { agentDirs: string[]; runsDir: string; agentModel: string; anthropicApiKey?: string; appsDomain?: string }
}

export interface StoryRequest {
  project: ProjectRow
  config: ProjectConfig
  workItemId: number
}

// ---- persistence -----------------------------------------------------------------------

function loadStory(db: DatabaseSync, projectId: string, id: number): StoryState {
  const row = db.prepare('SELECT state FROM stories WHERE ado_project_id = ? AND work_item_id = ?').get(projectId, id) as
    | { state: string }
    | undefined
  if (row) {
    try {
      return JSON.parse(row.state) as StoryState
    } catch {
      /* fall through */
    }
  }
  return { done: [], costUsd: 0, startedAt: new Date().toISOString(), summaries: {}, commits: [], fixRounds: 0 }
}

function saveStory(db: DatabaseSync, projectId: string, id: number, status: string, s: StoryState, err: string | null = null) {
  db.prepare(
    `INSERT INTO stories (ado_project_id, work_item_id, status, state, last_error, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(ado_project_id, work_item_id) DO UPDATE SET status = excluded.status, state = excluded.state, last_error = excluded.last_error, updated_at = excluded.updated_at`,
  ).run(projectId, id, status, JSON.stringify(s), err, Date.now())
}

// ---- helpers ---------------------------------------------------------------------------

export function branchName(pattern: string, id: number, title: string): string {
  return pattern.replace('{id}', String(id)).replace('{slug}', slugify(title).slice(0, 40) || 'story')
}

// Topological order of the chosen tiers by dependsOn (ignoring tiers not chosen).
export function orderTiers(all: StoryTier[], chosen: string[]): StoryTier[] {
  const pick = all.filter((t) => chosen.includes(t.id))
  const out: StoryTier[] = []
  const seen = new Set<string>()
  const visit = (t: StoryTier, stack: Set<string>) => {
    if (seen.has(t.id) || stack.has(t.id)) return
    stack.add(t.id)
    for (const d of t.dependsOn) {
      const dep = pick.find((x) => x.id === d)
      if (dep) visit(dep, stack)
    }
    seen.add(t.id)
    out.push(t)
  }
  for (const t of pick) visit(t, new Set())
  return out
}

// Which implementer tiers own the files named in failing output (paths relative to repo).
export function ownersOf(output: string, tiers: StoryTier[], cwd: string): StoryTier[] {
  const files = new Set<string>()
  for (const m of output.matchAll(/(?:^|[\s(:'"`])((?:\.{0,2}\/)?[\w@.\-]+(?:\/[\w@.\-]+)+\.[a-zA-Z]{1,5})/gm)) {
    files.add(m[1]!.replace(/^\.\//, '').replace(new RegExp(`^${cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), ''))
  }
  return tiers.filter((t) => [...files].some((f) => pathAllowed(cwd, f, t.paths)))
}


const skillPaths = (dir: string, names: string[]) => names.map((n) => join(dir, '.agents', 'skills', `${n}.md`))

// ---- runner ------------------------------------------------------------------------------

export async function runStory(req: StoryRequest, deps: StoryDeps): Promise<string> {
  const { ado, log } = deps
  const found = await ado.getStory(req.workItemId)
  if (!found) return `story #${req.workItemId} no longer exists`
  let wi: Story = found
  const tags = wi.tags
  for (const t of [TAGS.stop, TAGS.needsApproval, TAGS.blocked, TAGS.needsInfo, TAGS.shipped, TAGS.split]) {
    if (hasTag(tags, t)) return `story has ${t}; nothing to do`
  }
  const projectName = wi.project || req.project.name
  const pid = req.project.ado_project_id
  const state = loadStory(deps.db, pid, wi.id)
  const metrics = metricsOf(state)
  metrics.runs++
  // We only get here for a blocked / needs-info story after a human removed that tag:
  // a retry. Re-run verification with fresh fix rounds; after needs-info, re-plan.
  const prev = (deps.db.prepare('SELECT status FROM stories WHERE ado_project_id = ? AND work_item_id = ?').get(pid, wi.id) as { status: string } | undefined)?.status
  if (prev === 'blocked' || prev === 'needs-info') {
    resumed(metrics)
    if (state.deploy && !DEPLOY_OK.includes(state.deploy.conclusion)) {
      // A failed deploy: check the deploy again (it may have been re-run) and report anew.
      state.done = state.done.filter((d) => d !== 'deploy' && d !== 'report')
    } else {
      state.fixRounds = 0
      state.done = state.done.filter((d) => d !== 'verify' && (prev !== 'needs-info' || d !== 'architect'))
    }
  }
  const save = (status = 'running', err: string | null = null) => saveStory(deps.db, pid, wi.id, status, state, err)
  const mark = (step: string) => {
    if (!state.done.includes(step)) state.done.push(step)
    save()
  }
  const isDone = (step: string) => state.done.includes(step)
  const step = stepTracker(state, () => save())
  const title = wi.title
  state.title = title
  if (wi.createdAt) state.createdAt = wi.createdAt
  state.createdBy = requestedBy(wi.description) ?? who(wi.createdBy) ?? state.createdBy
  state.assignedTo = who(wi.assignee)

  // ---- dependencies: wait until every predecessor story has shipped ----------------------
  // "Depends on #123" in the description becomes a Predecessor link first.
  const linked = await linkTextDependencies(ado, wi)
  if (linked.length) {
    log.info({ story: wi.id, linked }, 'linked predecessors named in the story text')
    wi = (await ado.getStory(wi.id)) ?? wi
  }
  const waitingOn = await unfinishedPredecessors(ado, wi)
  if (waitingOn.length) {
    const reason = `waiting on ${waitingOn.map((id) => `#${id}`).join(', ')}`
    save('waiting', reason)
    throw new WaitingError(reason)
  }
  const clientNote = (text: string) => {
    const to = deps.recipients?.(pid) ?? []
    return to.length ? { to, text } : undefined
  }
  const repoDir = req.project.folder
  const wt = `${repoDir}.worktrees/story-${wi.id}`
  const teamLock = deps.teamLock ?? (<T,>(_name: string, fn: () => Promise<T>) => fn())
  const runDir = join(deps.cfg.runsDir, req.project.slug, String(wi.id))
  let config = req.config
  state.branch ??= branchName(config.branchPattern, wi.id, title)
  const branch = state.branch
  const base = config.defaultBranch
  save()

  // budget: this agent's share when several run at once (default: all that is left).
  const agent = async (role: string, label: string, prompt: string, paths: string[], skills: string[], extraEnv: Record<string, string>, budget?: number): Promise<AgentRunResult> => {
    if (!deps.cfg.anthropicApiKey) throw new StoryBlocked('ANTHROPIC_API_KEY is not set on the agents service')
    const left = config.budgetUsd - state.costUsd
    if (left < 0.5) throw new StoryBlocked(`the story budget ($${config.budgetUsd}) is used up ($${state.costUsd.toFixed(2)} spent)`)
    const remaining = Math.min(left, Math.max(0.5, budget ?? left))
    const r = await step(label, async (rec) => {
      rec.agent = role
      const out = await deps.runAgent({
      role,
      project: req.project.slug,
      cwd: wt,
      prompt,
      allowedPaths: paths,
      agentDirs: deps.cfg.agentDirs,
      skillFiles: skillPaths(wt, skills),
      model: deps.cfg.agentModel,
      apiKey: deps.cfg.anthropicApiKey!,
      budgetUsd: remaining,
      extraEnv,
      transcriptFile: join(runDir, `${label}-${Date.now()}.jsonl`),
      })
      rec.costUsd = out.costUsd
      if (out.agent?.version) rec.agentVersion = out.agent.version
      if (out.agent?.commit) rec.agentCommit = out.agent.commit
      if (out.agent?.overridden) rec.agentOverridden = true
      rec.model = Object.keys(out.models ?? {}).join(', ') || deps.cfg.agentModel
      if (out.usage) rec.tokens = out.usage
      addUsage(metrics, out.usage, out.models)
      if (out.status === 'blocked') {
        rec.status = 'blocked'
        rec.error = out.summary.slice(0, 2000)
      }
      return out
    })
    state.costUsd += r.costUsd
    state.summaries[label] = r.summary
    save()
    return r
  }
  const commit = async (msg: string) => {
    const sha = await deps.git.commitAll(wt, `${msg} (story #${wi.id})`)
    if (sha) {
      state.commits.push(sha)
      save()
    }
  }

  try {
    // ---- prepare ----------------------------------------------------------------------
    if (!isDone('prepare')) {
      await step('prepare', async () => {
        await deps.git.fetch(repoDir)
        await mkdir(join(repoDir, '..'), { recursive: true })
        await deps.git.addWorktree(repoDir, wt, branch, base)
      })
      mark('prepare')
    }
    // The project's settings (budget, merge mode, test commands) come from the base branch,
    // never from the story's worktree: agents can write there.
    const configText = deps.git.readAtRef
      ? await deps.git.readAtRef(repoDir, `origin/${base}`, PROJECT_CONFIG_PATH)
      : existsSync(join(wt, PROJECT_CONFIG_PATH))
        ? await readFile(join(wt, PROJECT_CONFIG_PATH), 'utf8')
        : null
    if (configText === null) {
      throw new StoryBlocked(`${PROJECT_CONFIG_PATH} is not on ${base} yet. Merge the onboarding pull request first.`)
    }
    config = parseProjectConfig(configText)
    const pdb = await withLock(`db:${req.project.slug}`, () => deps.ensureDb(req.project.slug))
    const env: Record<string, string> = pdb ? { DATABASE_URL: pdb.databaseUrl, TEST_DATABASE_URL: pdb.testDatabaseUrl } : {}
    if (deps.toolchain) {
      const tc = await step('toolchain', async (rec) => {
        const r = await deps.toolchain!(wt, { declared: config.stacks, runDir })
        if (r.blocked) {
          rec.status = 'blocked'
          rec.error = r.blocked.slice(0, 2000)
        }
        return r
      })
      if (tc.blocked) throw new StoryBlocked(tc.blocked)
      Object.assign(env, tc.env)
    }
    const story = describeStory(wi)
    const contractPath = `docs/contracts/story-${wi.id}.md`
    let implementers = config.tiers.filter((t) => t.agent !== 'qa' && t.id !== 'qa')
    let qaTier = config.tiers.find((t) => t.agent === 'qa' || t.id === 'qa')

    // ---- architect ----------------------------------------------------------------------
    if (!isDone('architect')) {
      const r = await agent(
        'architect',
        'architect',
        `Plan this story for the project "${config.name}". Write the contract to ${contractPath}.\nImplementer tiers available: ${implementers.map((t) => `${t.id} (${t.paths.join(', ')})`).join('; ')}.${deps.git.commitFileToBase ? ' If the story needs work none of them owns, you may add a tier (newTiers in your report).' : ''}\n\n${story}`,
        [`docs/contracts/**`],
        [...new Set(config.tiers.flatMap((t) => t.skills))],
        env,
      )
      if (r.status === 'blocked') {
        const q = Array.isArray(r.report.questions) ? (r.report.questions as unknown[]).filter((x): x is string => typeof x === 'string') : []
        throw new NeedsInfo(q.length ? q : [r.summary])
      }
      state.assumptions = strings(r.report.assumptions)
      state.extraPaths = parseExtraPaths(r.report.extraPaths, implementers.map((t) => t.id))
      state.areas = strings(r.report.areas).slice(0, 50)
      const parts = parseSplit(r.report.split)
      if (parts.length >= 2) {
        await splitStory(wi, projectName, parts, r.summary, state, save, deps)
        await deps.git.removeWorktree(repoDir, wt)
        save('split')
        await deps.notify.notify(
          `${config.name} #${wi.id} split into ${parts.length} stories`,
          `${title}\n\n${state.splitInto!.map((id, i) => `#${id} ${parts[i]!.title}`).join('\n')}\n\n${r.summary}`,
        )
        return `story #${wi.id} split into ${state.splitInto!.map((id) => `#${id}`).join(', ')}`
      }
      if (!existsSync(join(wt, contractPath))) throw new StoryBlocked(`the architect did not write ${contractPath}`)

      // ---- new tiers: work no tier owns gets a tier of its own, and an agent for it --------
      const proposed = deps.git.readAtRef && deps.git.commitFileToBase ? parseNewTiers(r.report.newTiers, config.tiers) : { tiers: [], rejected: [] }
      if (proposed.rejected.length) state.assumptions = [...(state.assumptions ?? []), ...proposed.rejected.map((x) => `Not added: ${x}`)]
      if (proposed.tiers.length) {
        const cur = config
        config = await step(`new tier${proposed.tiers.length > 1 ? 's' : ''} ${proposed.tiers.map((t) => t.id).join(', ')}`, async (rec) => {
          rec.agent = 'recruiter'
          const notes: string[] = []
          // The closest generic agent, when the one asked for can't be had.
          const fallback = (role: string) => {
            const g = genericRoleOf(role) ?? role
            return findPack(deps.cfg.agentDirs, g)?.manifest.status === 'ready' ? g : 'backend'
          }
          const added = []
          for (const t of proposed.tiers) {
            let agent = t.agent
            const pack = findPack(deps.cfg.agentDirs, agent)
            if (pack?.manifest.status === 'ready') notes.push(`${t.id}: ${agent}`)
            else if (pack) {
              agent = fallback(t.role)
              notes.push(`${t.id}: ${t.agent} is inactive, so ${agent}`)
            } else if (deps.hire) {
              try {
                const h = await deps.hire({ role: t.role, framework: t.framework, name: t.agent, purpose: t.purpose, tags: t.framework ? [t.framework] : [], project: req.project.slug, projectName: cur.name })
                agent = h.name
                rec.costUsd = (rec.costUsd ?? 0) + h.costUsd
                state.costUsd += h.costUsd
                notes.push(`${t.id}: ${h.existing ? agent : `hired ${agent}`}`)
              } catch (e) {
                const err = e as Error & { costUsd?: number }
                if (err.costUsd) state.costUsd += err.costUsd
                agent = fallback(t.role)
                notes.push(`${t.id}: could not hire ${t.agent} (${err.message.slice(0, 300)}), so ${agent}`)
              }
            } else {
              agent = fallback(t.role)
              notes.push(`${t.id}: no ${t.agent} agent and hiring is off, so ${agent}`)
            }
            added.push({ ...t, agent })
          }
          await deps.git.fetch(repoDir)
          const text = await deps.git.readAtRef!(repoDir, `origin/${base}`, PROJECT_CONFIG_PATH)
          if (text === null) throw new StoryBlocked(`${PROJECT_CONFIG_PATH} is not on ${base}`)
          const next = withNewTiers(text, added)
          await deps.git.commitFileToBase!(
            repoDir,
            base,
            PROJECT_CONFIG_PATH,
            next,
            `Agents: add tier${added.length > 1 ? 's' : ''} ${added.map((t) => `${t.id} (${t.agent})`).join(', ')} for story #${wi.id}`,
            `${repoDir}.worktrees/settings`,
          )
          rec.error = notes.join('; ').slice(0, 2000)
          state.assumptions = [...(state.assumptions ?? []), `New tier${added.length > 1 ? 's' : ''}: ${notes.join('; ')}`]
          log.info({ story: wi.id, tiers: notes }, 'new tiers added')
          return parseProjectConfig(next)
        })
        implementers = config.tiers.filter((t) => t.agent !== 'qa' && t.id !== 'qa')
        qaTier = config.tiers.find((t) => t.agent === 'qa' || t.id === 'qa')
      }
      const chosen = Array.isArray(r.report.tiers) ? (r.report.tiers as unknown[]).filter((x): x is string => typeof x === 'string') : []
      const valid = chosen.filter((c) => implementers.some((t) => t.id === c))
      state.tiers = orderTiers(implementers, valid.length ? valid : implementers.map((t) => t.id)).map((t) => t.id)
      state.contract = contractPath
      // The agents code in parallel from this contract alone, so it must be complete.
      const needTasks = [...state.tiers, ...(qaTier ? [qaTier.id] : [])]
      let gaps = contractGaps(await readInside(wt, contractPath), needTasks)
      if (gaps.length) {
        const f = await agent(
          'architect',
          'architect-finish',
          `Your contract ${contractPath} for story #${wi.id} is incomplete. The frontend, backend and QA agents will work on it at the same time, each from this contract alone, so it must define every interface between the layers. Add the missing sections (use these exact headings): ${gaps.join('; ')}. Keep what is already there.\n\n${story}`,
          [`docs/contracts/**`],
          [...new Set(config.tiers.flatMap((t) => t.skills))],
          env,
        )
        if (f.status === 'blocked') throw new StoryBlocked(`the architect could not finish the contract: ${f.summary}`)
        gaps = contractGaps(await readInside(wt, contractPath), needTasks)
        if (gaps.length) throw new StoryBlocked(`the contract ${contractPath} is still missing: ${gaps.join(', ')}`)
      }
      await commit('Contract')
      // One child Task per tier (+ QA), best effort.
      state.taskIds = {}
      const contractText = await readInside(wt, contractPath)
      const tasksText = contractSection(contractText, 'Tasks')
      for (const t of [...state.tiers, ...(qaTier ? [qaTier.id] : [])]) {
        const detail = contractSection(tasksText, t, 3)
        try {
          const task = await ado.createStory(projectName, {
            kind: 'task',
            title: `[${t}] ${title}`.slice(0, 250),
            tags: [`tier:${t}`, 'agent:task'],
            description: `<p>From the contract <code>${escapeHtml(contractPath)}</code> on branch <code>${escapeHtml(branch)}</code>.</p><pre>${escapeHtml(detail.slice(0, 30000))}</pre>`,
            parentId: wi.id,
          })
          state.taskIds[t] = task.id
        } catch (e) {
          log.warn({ err: (e as Error).message, tier: t }, 'could not create the child task')
        }
      }
      await changeTags(ado, wi.id, [TAGS.architected])
      mark('architect')
      await deps.notify.notify(`${config.name} #${wi.id} architected`, `${title}\nTiers: ${state.tiers.join(', ')}\n\n${r.summary}`)
    }

    // ---- dev/QA trigger: a project may hold planned stories until they are set Active --------
    if (!isDone('building-tag')) {
      const gates = effectiveTriggers(req.project.triggers, config.trigger)
      const fresh = (await ado.getStory(wi.id)) ?? wi
      if (!buildGateOpen(fresh, config.trigger, gates)) {
        save('planned', 'Planned. Dev & QA start when the story is set Active.')
        log.info({ story: wi.id }, 'architected; waiting for the story to be set Active')
        return `story #${wi.id} planned; dev & QA start when it is set Active`
      }
    }

    // ---- implementers -------------------------------------------------------------------
    const plan = orderTiers(implementers, state.tiers ?? implementers.map((t) => t.id))
    const pathsOf = (t: StoryTier) => [...new Set([...t.paths, ...(state.extraPaths?.[t.id] ?? [])])]

    // ---- overlap: don't build on top of an earlier story still working on the same files ----
    if (plan.some((t) => !isDone(`build:${t.id}`))) {
      state.areas = state.areas?.length ? state.areas : plan.flatMap((t) => pathsOf(t))
      const blockers = overlappingStories(deps.db, pid, wi.id, state)
      if (blockers.length) {
        const reason = `waiting on ${blockers.map((b) => `#${b.id}`).join(', ')} (overlaps ${blockers[0]!.area})`
        save('waiting', reason)
        throw new WaitingError(reason)
      }
      save()
    }
    // ---- dependencies again, right before any code is written --------------------------
    if (plan.some((t) => !isDone(`build:${t.id}`))) {
      const still = await unfinishedPredecessors(ado, (await ado.getStory(wi.id)) ?? wi)
      if (still.length) {
        const reason = `waiting on ${still.map((id) => `#${id}`).join(', ')}`
        save('waiting', reason)
        throw new WaitingError(reason)
      }
    }
    if (plan.some((t) => !isDone(`build:${t.id}`)) && !isDone('building-tag')) {
      await changeTags(ado, wi.id, [TAGS.building], [TAGS.architected])
      mark('building-tag')
    }

    // ---- code: every implementer tier and QA (writing tests) at the same time ------------
    // They share nothing but the contract, and each writes only its own paths.
    const parallelNote = (others: string[]) =>
      `Other agents (${others.join(', ')}) are working on this story at the same time, each from the same contract, and their parts may not exist yet. Code only against the interfaces, data models and endpoints in the contract; never wait for or guess at their code. ` +
      `Check your own part (build or typecheck, and unit tests that need nothing from the other parts); the full test suite runs after everyone finishes.`
    const jobs: { step: string; tier: string; run: (budget: number) => Promise<AgentRunResult> }[] = []
    const everyone = [...plan.map((t) => t.id), ...(qaTier ? ['qa'] : [])]
    for (const t of plan) {
      if (isDone(`build:${t.id}`)) continue
      jobs.push({
        step: `build:${t.id}`,
        tier: t.id,
        run: (budget) => agent(
          t.agent,
          `build-${t.id}`,
          `Implement the ${t.id} part of story #${wi.id} for "${config.name}" exactly as specified in ${contractPath} (your tasks are under "Tasks > ${t.id}"). Your tier may write only: ${pathsOf(t).join(', ')}.\n${parallelNote(everyone.filter((x) => x !== t.id))}\n\n${story}`,
          pathsOf(t),
          t.skills,
          env,
          budget,
        ),
      })
    }
    if (qaTier && !isDone('qa')) {
      jobs.push({
        step: 'qa',
        tier: 'qa',
        run: (budget) => agent(
          'qa',
          'qa',
          `Write the tests for story #${wi.id} of "${config.name}" from ${contractPath} (your tasks are under "Tasks > ${qaTier.id}"). You may write only: ${qaTier.paths.join(', ')}.\n${parallelNote(plan.map((t) => t.id))} Your tests will fail until the implementation exists; that is expected now. Make sure they compile.\n\n${story}`,
          qaTier.paths,
          qaTier.skills,
          env,
          budget,
        ),
      })
    }
    if (jobs.length) {
      // Split what is left between the agents, keeping one share for QA's run and fixes.
      const share = (config.budgetUsd - state.costUsd) / (jobs.length + 1)
      const results = await Promise.allSettled(jobs.map((j) => j.run(share)))
      const finished = jobs.filter((j, i) => results[i]!.status === 'fulfilled' && (results[i] as PromiseFulfilledResult<AgentRunResult>).value.status !== 'blocked')
      if (finished.length) {
        await commit(`Implement ${finished.map((j) => j.tier).join(', ')}`)
        for (const j of finished) mark(j.step)
      }
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (rejected) throw rejected.reason
      const blocked = jobs.map((j, i) => ({ j, r: results[i] as PromiseFulfilledResult<AgentRunResult> })).filter(({ r }) => r.value.status === 'blocked')
      if (blocked.length) {
        throw new StoryBlocked(blocked.map(({ j, r }) => `${j.tier === 'qa' ? 'QA' : `${j.tier} implementer`} is blocked: ${r.value.summary}`).join('\n'))
      }
    }

    // ---- QA runs its tests against the finished code -------------------------------------
    if (qaTier && !isDone('qa-run')) {
      await changeTags(ado, wi.id, [TAGS.qa], [TAGS.building])
      // The suite uses the project's test database: one run per project at a time.
      const r = await withLock(`checks:${pid}`, () => agent(
        'qa',
        'qa-run',
        `All parts of story #${wi.id} of "${config.name}" are written. Run the project's test command: ${config.commands.test ?? '(none)'}. ` +
          `For each failing test of this story: if the test contradicts the contract ${contractPath}, fix the test; if the code is wrong, leave the test as it is and list the failure (test, file, what the code does wrong) in your summary. You may write only: ${qaTier.paths.join(', ')}.\n\n${story}`,
        qaTier.paths,
        qaTier.skills,
        env,
      ))
      if (r.status === 'blocked') throw new StoryBlocked(`QA is blocked: ${r.summary}`)
      await commit('QA test run')
      mark('qa-run')
    }

    // ---- verify + fix loop --------------------------------------------------------------
    // Checks share the project's test database, so one story's checks run at a time.
    const checkAndFix = async (label: string) => {
      for (;;) {
        const failure = await step(state.fixRounds ? `${label} (after fix ${state.fixRounds})` : label, async (rec) => {
          const f = await withLock(`checks:${pid}`, () => verify(config, wt, env, deps))
          if (f) {
            rec.status = 'failed'
            rec.error = f.slice(-2000)
          }
          return f
        })
        if (!failure) return
        metrics.qaFailures++
        if (state.fixRounds >= config.fixLoopMax) {
          throw new StoryBlocked(`tests still failing after ${state.fixRounds} fix rounds:\n${failure.slice(-3000)}`)
        }
        state.fixRounds++
        save()
        const owners = ownersOf(failure, plan, wt)
        const targets = owners.length ? owners : plan
        const paths = [...new Set(targets.flatMap((t) => pathsOf(t)))]
        const r = await agent(
          targets[0]?.agent ?? 'backend',
          `fix${state.fixRounds}-${targets.map((t) => t.id).join('+')}`,
          `The checks for story #${wi.id} fail. Fix the application code (not the tests) so they pass, staying within the contract ${contractPath}. You may write only: ${paths.join(', ')}.\n\nFailure output:\n${failure.slice(-8000)}`,
          paths,
          [...new Set(targets.flatMap((t) => t.skills))],
          env,
        )
        if (r.status === 'blocked') throw new StoryBlocked(`fix round ${state.fixRounds} is blocked: ${r.summary}`)
        await commit(`Fix round ${state.fixRounds}`)
      }
    }
    if (!isDone('verify')) {
      await checkAndFix('checks')
      mark('verify')
    }

    // ---- ship: history, push, merge or PR ----------------------------------------------------
    if (!metrics.code && deps.git.diffNumstat) {
      const out = await deps.git.diffNumstat(wt, base).catch(() => null)
      if (out !== null) metrics.code = parseNumstat(out)
    }
    if (!isDone('history')) {
      await writeInside(wt, `docs/history/story-${wi.id}.md`, historyMarkdown(wi, config, state))
      await commit('POST AGENT SUMMARY')
      mark('history')
    }
    // A story that changed the project's settings, CI or deploy files never merges by
    // itself: a person reviews it. (The checks above ran with the base branch's settings.)
    if (config.merge.mode === 'auto' || req.project.repo_mode === 'local') {
      if (!state.reviewReason && deps.git.diffFiles) {
        const touched = (await deps.git.diffFiles(wt, base)).filter(isProtectedPath)
        if (touched.length) {
          state.reviewReason = `it changes ${touched.slice(0, 8).join(', ')}${touched.length > 8 ? ', …' : ''} (project settings, CI or deploy files)`
          save()
        }
      }
      if (state.reviewReason) {
        if (req.project.repo_mode === 'local') {
          throw new StoryBlocked(`not merged automatically: ${state.reviewReason}. Review the story branch ${branch} and merge it by hand.`)
        }
        config = { ...config, merge: { ...config.merge, mode: 'pr' } }
      }
    }
    // A project with no GitHub repo has nowhere to open a pull request: it always merges.
    const autoMerge = config.merge.mode === 'auto' || req.project.repo_mode === 'local'
    if (!autoMerge && !isDone('push')) {
      await step('push', () => deps.git.push(wt, branch))
      mark('push')
    }
    if (autoMerge) {
      // The ship lane: one story per project at a time brings in what other stories merged
      // meanwhile, re-runs the checks if anything came in, then merges and deploys.
      await withLock(`ship:${pid}`, () => teamLock(`ship:${pid}`, async () => {
        if (!isDone('merge')) {
          const synced = await step('sync with ' + base, async (rec) => {
            const m = await deps.git.mergeBaseInto(repoDir, wt, base)
            if (m.upToDate) return false
            if (m.conflicts.length) {
              rec.error = `conflicts in ${m.conflicts.join(', ')}`
              const r = await agent(
                (ownersOf(m.conflicts.join('\n'), plan, wt)[0] ?? plan[0])?.agent ?? 'backend',
                'resolve-conflicts',
                `Story #${wi.id} is merging the latest ${base} into its branch, and these files have merge conflicts: ${m.conflicts.join(', ')}. Resolve every conflict (remove all <<<<<<< ======= >>>>>>> markers), keeping both this story's changes (see ${contractPath}) and the changes already on ${base}. Change only those files.`,
                m.conflicts,
                [],
                env,
              )
              const left = await unresolved(wt, m.conflicts)
              if (r.status === 'blocked' || left.length) {
                await deps.git.abortMerge(wt)
                throw new StoryBlocked(`could not merge the latest ${base} into the story branch: conflicts in ${(left.length ? left : m.conflicts).join(', ')}${r.status === 'blocked' ? ` (${r.summary})` : ''}`)
              }
              rec.error = undefined
            }
            await commit(`Merge ${base} into the story branch`)
            return true
          })
          if (synced) await checkAndFix(`checks (after sync with ${base})`)
          await step('push', () => deps.git.push(wt, branch))
          mark('push')
          state.mergeSha = await step('merge', () =>
            deps.git.mergeAndPush(repoDir, branch, base, `Merge story #${wi.id}: ${title}`, `${repoDir}.worktrees/merge-${wi.id}`),
          )
          mark('merge')
        }
        if (!isDone('deploy')) {
          const staging = hasStaging(config)
          const domain = deps.cfg.appsDomain ?? 'localhost'
          state.deploy = await step(staging ? 'deploy to staging' : 'deploy', async (rec) => {
            const d: DeployResult =
              config.hosting.kind === 'local'
                ? staging
                  ? await deployLocal(repoDir, base, state.mergeSha!, req.project.slug, stagingHost(req.project.slug, domain), deps, 'staging')
                  : await deployLocal(repoDir, base, state.mergeSha!, req.project.slug, config.hosting.hostname ?? `${req.project.slug}.${domain}`, deps)
                : config.hosting.kind === 'none'
                  ? { conclusion: 'skipped', workflows: [] }
                  : req.project.repo_url ?? config.repo
                    ? await deps.waitForDeploy((req.project.repo_url ?? config.repo)!, state.mergeSha!)
                    : { conclusion: 'skipped', workflows: [], error: 'no GitHub repo yet, so no GitHub deploy to wait for' }
            if (!DEPLOY_OK.includes(d.conclusion)) {
              rec.status = 'failed'
              rec.error = (d.error ?? `deploy ${d.conclusion}${d.url ? ` (${d.url})` : ''}`).slice(0, 2000)
            }
            if (d.conclusion !== 'skipped') {
              recordDeployment(deps.db, { projectId: pid, env: staging ? 'staging' : 'default', sha: d.sha ?? state.mergeSha!, url: d.url, conclusion: d.conclusion, storyId: wi.id, detail: d.error })
            }
            return d
          })
          mark('deploy')
        }
      }))
    } else if (!isDone('pr')) {
      state.prUrl = await step('pull request', () => deps.openPullRequest(wt, {
        base,
        head: branch,
        title: `Story #${wi.id}: ${title}`,
        body: `Built by ${brand.product}. Contract: \`${contractPath}\`. Summary: \`docs/history/story-${wi.id}.md\`.\n\nAll checks passed in the agents' run (${state.fixRounds} fix rounds, $${state.costUsd.toFixed(2)}).${state.reviewReason ? `\n\n**Needs review before merging:** ${state.reviewReason}.` : ''}`,
      }))
      mark('pr')
    }

    // ---- report -------------------------------------------------------------------------
    if (!isDone('report')) {
      const html = reportHtml(wi, config, state)
      await ado.comment(projectName, wi.id, html)
      const fresh = await ado.getStory(wi.id)
      const desc = fresh?.description ?? ''
      await ado.update(wi.id, { description: html + '<hr/>' + desc })
      const deployed = config.merge.mode === 'auto'
      const deployFailed = deployed && state.deploy && !DEPLOY_OK.includes(state.deploy.conclusion)
      if (deployFailed) {
        await changeTags(ado, wi.id, [TAGS.blocked], [TAGS.qa, TAGS.building, TAGS.architected])
      } else {
        await changeTags(ado, wi.id, [TAGS.shipped], [TAGS.qa, TAGS.building, TAGS.architected])
        if (deployed) {
          await ado.update(wi.id, { state: 'resolved' }).catch((e) => log.warn({ err: (e as Error).message }, 'could not resolve the story'))
        }
      }
      for (const id of Object.values(state.taskIds ?? {})) {
        await ado.update(id, { state: 'closed' }).catch(() => undefined)
      }
      mark('report')
      await deps.notify.notify(
        deployFailed ? `${config.name} #${wi.id} DEPLOY FAILED` : `${config.name} #${wi.id} ${deployed ? 'deployed' : 'PR ready'}`,
        `${title}\n${deployed ? `Merge ${state.mergeSha?.slice(0, 8)}; deploy: ${state.deploy?.conclusion}${state.deploy?.sha ? ` of ${state.deploy.sha.slice(0, 8)}` : ''} ${state.deploy?.url ?? ''}${state.deploy?.error ? `\n${state.deploy.error.slice(0, 1500)}` : ''}` : `PR: ${state.prUrl}`}\nCost $${state.costUsd.toFixed(2)}, fix rounds ${state.fixRounds}.`,
        clientNote(
          deployFailed
            ? `Story #${wi.id} "${title}" was built and tested, but publishing it failed. ${brand.operator} has been notified and is looking into it.`
            : deployed
              ? `Story #${wi.id} "${title}" is done and live.`
              : `Story #${wi.id} "${title}" is built and tested, and is waiting for ${brand.operator} to review and release it.`,
        ),
      )
    }
    await deps.git.removeWorktree(repoDir, wt)
    const deployFailed = config.merge.mode === 'auto' && !!state.deploy && !DEPLOY_OK.includes(state.deploy.conclusion)
    if (deployFailed) held(metrics, 'blocked', `deploy ${state.deploy?.conclusion}`)
    else metrics.shippedAt = new Date().toISOString()
    if (!deployFailed) await afterShipped(wi.id, projectName, deps).catch((e) => log.warn({ err: (e as Error).message }, 'could not release dependent stories'))
    save(deployFailed ? 'blocked' : 'shipped', deployFailed ? (state.deploy?.error ?? `deploy ${state.deploy?.conclusion}${state.deploy?.url ? ` (${state.deploy.url})` : ''}`).slice(0, 2000) : null)
    return config.merge.mode === 'auto'
      ? `story #${wi.id} merged (${state.mergeSha?.slice(0, 8)}), deploy ${state.deploy?.conclusion}, $${state.costUsd.toFixed(2)}`
      : `story #${wi.id} PR ${state.prUrl}, $${state.costUsd.toFixed(2)}`
  } catch (e) {
    if (e instanceof WaitingError) throw e
    // A network blip (DNS, a dropped connection, GitHub or ADO briefly failing) waits and
    // retries later; only a run of them in a row blocks the story.
    if (!(e instanceof StoryBlocked) && !(e instanceof NeedsInfo) && isTransient((e as Error).message)) {
      if (state.transientAtStep !== state.done.length) state.transientWaits = 0
      state.transientWaits = (state.transientWaits ?? 0) + 1
      state.transientAtStep = state.done.length
      if (state.transientWaits <= MAX_TRANSIENT_WAITS) {
        const reason = `network problem, retrying (${state.transientWaits}/${MAX_TRANSIENT_WAITS}): ${(e as Error).message.slice(-200)}`
        save('waiting', reason)
        log.warn({ story: wi.id, err: (e as Error).message }, 'story waiting after a network error')
        throw new WaitingError(reason)
      }
    }
    if (e instanceof NeedsInfo) {
      held(metrics, 'needs-info', e.questions[0] ?? '', e.questions.length)
      save('needs-info')
      await changeTags(ado, wi.id, [TAGS.needsInfo])
      await ado.comment(
        projectName,
        wi.id,
        `<p><b>${brand.product}</b>: before I can build this story I need answers to:</p><ol>${e.questions.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ol>` +
          '<p>Update the description (or acceptance criteria), then remove the <code>agent:needs-info</code> tag.</p>',
      )
      const qs = e.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      await deps.notify.notify(
        `${config.name} #${wi.id} needs info`,
        `${title}\n\n${qs}`,
        clientNote(
          `Before the agents can build story #${wi.id} "${title}", they need answers to:\n\n${qs}\n\n` +
            `Answer in Claude, e.g. "Answer story ${wi.id} in ${config.name}: ...", and the agents will pick it up again.`,
        ),
      )
      return `story #${wi.id} needs info`
    }
    const msg = (e as Error).message
    held(metrics, 'blocked', msg)
    save('blocked', msg.slice(0, 2000))
    log.error({ story: wi.id, err: msg }, 'story blocked')
    try {
      await changeTags(ado, wi.id, [TAGS.blocked])
      await ado.comment(
        projectName,
        wi.id,
        `<p><b>${brand.product}</b>: this story is blocked${e instanceof StoryBlocked ? '' : ' by an error'}.</p><pre>${escapeHtml(msg.slice(0, 3000))}</pre>` +
          `<p>Branch <code>${escapeHtml(branch)}</code> keeps the work so far. Fix the cause or edit the story, then remove the <code>agent:blocked</code> tag to resume.</p>`,
      )
      await deps.notify.notify(
        `${config.name} #${wi.id} blocked`,
        `${title}\n\n${msg.slice(0, 2000)}`,
        clientNote(`The agents ran into a problem on story #${wi.id} "${title}". ${brand.operator} has been notified and will follow up.`),
      )
    } catch (e2) {
      log.error({ err: (e2 as Error).message }, 'could not report the blocked story')
    }
    return `story #${wi.id} blocked: ${msg.slice(0, 300)}`
  }
}

// Deploys a project hosted on this server: move the project folder to the merge commit,
// have host-runner rebuild it, and check /api/health. On failure, put the folder back on
// the commit that was live before and rebuild that, so the site keeps the old version.
export async function deployLocal(repoDir: string, base: string, sha: string, slug: string, hostname: string, deps: StoryDeps, env?: 'staging'): Promise<DeployResult> {
  const url = `https://${hostname}`
  const fail = (error: string): DeployResult => ({ conclusion: 'failure', url, workflows: ['host-runner'], sha, error })
  if (!deps.host || !deps.waitForHealthy) return fail('deploy failed: host-runner is not configured on the agents service')
  const tail = (t: string | undefined) => (t ?? '').trim().slice(-1200)
  const rollbackSha = await deps.git.head(repoDir)
  try {
    await deps.git.syncTo(repoDir, base, sha)
  } catch (e) {
    return fail(`deploy failed before building: ${(e as Error).message}`)
  }
  let problem: string
  try {
    await deps.host.deploy(slug, env)
    if (await deps.waitForHealthy(`${url}/api/health`)) return { conclusion: 'success', url, workflows: ['host-runner'], sha }
    problem = `the new version built, but ${url}/api/health did not answer`
  } catch (e) {
    problem = `the build failed: ${tail((e as Error).message)}`
  }
  if (!rollbackSha || rollbackSha === sha) return fail(`deploy failed: ${problem}. There was no earlier version to roll back to.`)
  try {
    await deps.git.syncTo(repoDir, base, rollbackSha)
    await deps.host.deploy(slug, env)
    return fail(`deploy failed: ${problem}. Rolled back to ${rollbackSha.slice(0, 8)}, which is live again.`)
  } catch (e) {
    return fail(`deploy failed: ${problem}. Rolling back to ${rollbackSha.slice(0, 8)} also failed: ${tail((e as Error).message)}`)
  }
}

// ---- parallel stories ------------------------------------------------------------------------

// Conflict markers still left in these files after an agent tried to resolve them.
async function unresolved(wt: string, files: string[]): Promise<string[]> {
  const left: string[] = []
  for (const f of files) {
    const text = await readInside(wt, f).catch(() => '')
    if (/^(<{7}|>{7})( |$)/m.test(text)) left.push(f)
  }
  return left
}

// Folder prefix of a path or glob: "app/web/**" -> "app/web", "a/b/*.ts" -> "a/b".
const areaBase = (a: string): string => {
  const parts = a.trim().replace(/^\.\//, '').split('/')
  const i = parts.findIndex((p) => /[*?[\]{}]/.test(p))
  return (i < 0 ? parts : parts.slice(0, i)).join('/').replace(/\/$/, '')
}

// Two areas overlap when one's folder (or file) contains the other's. An empty base (a
// glob at the root, like "**") overlaps everything.
export function areasOverlap(a: string[], b: string[]): string | null {
  for (const x of a) {
    for (const y of b) {
      const bx = areaBase(x)
      const by = areaBase(y)
      if (!bx || !by || bx === by || bx.startsWith(`${by}/`) || by.startsWith(`${bx}/`)) return bx.length >= by.length ? bx || y : by || x
    }
  }
  return null
}

// Earlier stories in the same project, still active in the queue and not merged yet,
// whose areas overlap this story's. Only earlier ones count (by start time, then id),
// so two stories never wait for each other.
export function overlappingStories(db: DatabaseSync, projectId: string, id: number, me: StoryState): { id: number; area: string }[] {
  const rows = db
    .prepare(
      `SELECT work_item_id, state FROM stories WHERE ado_project_id = ? AND work_item_id != ? AND status IN ('running', 'waiting')
       AND work_item_id IN (SELECT work_item_id FROM events WHERE status IN ('pending', 'processing'))`,
    )
    .all(projectId, id) as { work_item_id: number; state: string }[]
  const out: { id: number; area: string }[] = []
  for (const r of rows) {
    let o: StoryState
    try {
      o = JSON.parse(r.state) as StoryState
    } catch {
      continue
    }
    const otherId = Number(r.work_item_id)
    if (!o.areas?.length || o.mergeSha || o.done?.includes('merge')) continue
    const earlier = o.startedAt < me.startedAt || (o.startedAt === me.startedAt && otherId < id)
    if (!earlier) continue
    const area = areasOverlap(me.areas ?? [], o.areas)
    if (area) out.push({ id: otherId, area })
  }
  return out
}

// ---- splitting and dependencies ------------------------------------------------------------

export interface SplitPart {
  title: string
  description: string
  acceptanceCriteria: string[]
  dependsOn: number[] // indexes of earlier parts
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [])

// The architect's "split" report: an ordered list of smaller stories. Dependencies may
// only point at earlier parts, so the order is always buildable.
export function parseSplit(v: unknown): SplitPart[] {
  if (!Array.isArray(v)) return []
  const parts: SplitPart[] = []
  for (const raw of v.slice(0, 12)) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const title = typeof o.title === 'string' ? o.title.trim() : ''
    if (!title) continue
    const i = parts.length
    const ac = Array.isArray(o.acceptanceCriteria) ? strings(o.acceptanceCriteria) : typeof o.acceptanceCriteria === 'string' ? [o.acceptanceCriteria] : []
    const deps = Array.isArray(o.dependsOn) ? o.dependsOn.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d < i) : []
    parts.push({ title: title.slice(0, 200), description: typeof o.description === 'string' ? o.description : '', acceptanceCriteria: ac, dependsOn: [...new Set(deps)] })
  }
  return parts
}

const isFinished = (w: Story) => hasTag(w.tags, TAGS.shipped) || w.stateKind === 'resolved' || w.stateKind === 'closed'

// Shared files a tier may be allowed to change beyond its own paths, when the contract
// needs it (a new package, a new env var). Never agent config, CI or deploy files.
const SHARED_OK = ['**/package.json', '**/package-lock.json', '**/.env.example', 'README.md', '**/README.md', 'docs/**']
const SHARED_NEVER = /^(\.agents|\.github|deploy)(\/|$)|\.\.|^\//

export function parseExtraPaths(v: unknown, tierIds: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [tier, list] of Object.entries(v as Record<string, unknown>)) {
    if (!tierIds.includes(tier)) continue
    const ok = strings(list)
      .map((p) => p.trim().replace(/^\.\//, ''))
      .filter((p) => !/[*?[\]{}]/.test(p) && !SHARED_NEVER.test(p) && pathAllowed('/r', p, SHARED_OK))
    if (ok.length) out[tier] = [...new Set(ok)].slice(0, 20)
  }
  return out
}

// Errors from a short network outage, worth retrying rather than blocking the story.
export const MAX_TRANSIENT_WAITS = 6
const TRANSIENT = [
  /could not resolve host/i,
  /\bEAI_AGAIN\b/,
  /\bENOTFOUND\b/,
  /\bECONNRESET\b/,
  /\bECONNREFUSED\b/,
  /\bETIMEDOUT\b/,
  /\bfetch failed\b/i,
  /failed to connect to/i,
  /connection (?:timed out|reset|refused)/i,
  /\bsocket hang up\b/i,
  /temporary failure in name resolution/i,
  /the requested URL returned error: 5\d\d/i,
  /\b(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
]
export function isTransient(message: string): boolean {
  return TRANSIENT.some((r) => r.test(message))
}

// Story ids named as dependencies in the story text: "Depends on #123", "depends on
// story 12 and #13", "Depends on: #4, #5".
export function textDependencies(text: string, selfId: number): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(/depends\s+on\s*:?\s*((?:(?:stor(?:y|ies)\s*)?#?\d+\s*(?:,|&|\band\b)?\s*)+)/gi)) {
    for (const n of m[1]!.matchAll(/\d+/g)) {
      const id = Number(n[0])
      if (id > 0 && id !== selfId) out.add(id)
    }
  }
  return [...out]
}

// Adds a Predecessor link for each story named in the text that isn't linked yet.
// Returns the ids it linked.
export async function linkTextDependencies(ado: Tracker, wi: Story): Promise<number[]> {
  const text = [stripHtml(wi.description), stripHtml(wi.acceptance)].join('\n')
  const have = new Set(wi.predecessorIds)
  const added: number[] = []
  for (const id of textDependencies(text, wi.id)) {
    if (have.has(id)) continue
    if (!(await ado.getStory(id))) continue
    await ado.addPredecessor(wi.id, id)
    added.push(id)
  }
  return added
}

// The sections every contract must have, so the agents coding in parallel all work from
// the same interfaces. Returns what is missing ("Tasks > backend" for a tier's tasks).
export const CONTRACT_SECTIONS = ['Acceptance criteria', 'Data models', 'API contract', 'Database', 'UI', 'Tasks', 'Assumptions']
export function contractGaps(text: string, tiers: string[]): string[] {
  const headings = [...text.matchAll(/^#{2,4}\s+(.+?)\s*$/gm)].map((m) => m[1]!.toLowerCase())
  const has = (name: string) => headings.some((h) => h.startsWith(name.toLowerCase()))
  const gaps = CONTRACT_SECTIONS.filter((s) => !has(s))
  const tasks = contractSection(text, 'Tasks')
  for (const t of tiers) if (!contractSection(tasks, t, 3)) gaps.push(`Tasks > ${t}`)
  return gaps
}

// The body of the first heading starting with `name` at `level` (## by default).
export function contractSection(text: string, name: string, level = 2): string {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => new RegExp(`^#{${level}}\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(l))
  if (start < 0) return ''
  const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}}\\s`).test(l))
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim()
}

// Predecessor stories that haven't shipped yet (deleted ones don't count).
export async function unfinishedPredecessors(ado: Tracker, wi: Story): Promise<number[]> {
  const out: number[] = []
  for (const id of wi.predecessorIds) {
    const p = await ado.getStory(id)
    if (p && !isFinished(p)) out.push(id)
  }
  return out
}

// Creates the parts as new Active stories under the original (its children), each with
// Predecessor links to the parts it depends on, and marks the original agent:split.
// Resumable: parts already created (state.splitInto) are not created again.
async function splitStory(wi: Story, projectName: string, parts: SplitPart[], summary: string, state: StoryState, save: () => void, deps: StoryDeps) {
  const { ado } = deps
  state.splitInto ??= []
  const keepTags = wi.tags.filter((t) => !t.toLowerCase().startsWith('agent:'))
  const tags = [...new Set([...keepTags, 'agent:split-part'])]
  for (let i = state.splitInto.length; i < parts.length; i++) {
    const p = parts[i]!
    const depIds = p.dependsOn.map((d) => state.splitInto![d]!)
    const desc =
      `<p>${escapeHtml(p.description).replace(/\n/g, '<br/>')}</p>` +
      `<p><i>Part ${i + 1} of ${parts.length}, split by the architect from story #${wi.id} "${escapeHtml(wi.title)}".` +
      (depIds.length ? ` Depends on ${depIds.map((d) => `#${d}`).join(', ')}; the agents start it after ${depIds.length > 1 ? 'those ship' : 'that ships'}.` : '') +
      '</i></p>'
    const { id } = await ado.createStory(projectName, {
      kind: 'story',
      title: p.title,
      description: desc,
      tags,
      acceptance: p.acceptanceCriteria.length ? `<ol>${p.acceptanceCriteria.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ol>` : undefined,
      parentId: wi.id,
      inheritFrom: wi,
    })
    for (const d of depIds) await ado.addPredecessor(id, d)
    await ado.update(id, { state: 'active' })
    state.splitInto.push(id)
    save()
  }
  const list = state.splitInto.map((id, i) => {
    const deps = parts[i]!.dependsOn.map((d) => `#${state.splitInto![d]}`)
    return `<li>#${id}: ${escapeHtml(parts[i]!.title)}${deps.length ? ` (depends on ${deps.join(', ')})` : ''}</li>`
  })
  const assumptions = state.assumptions?.length ? `<p><b>Assumptions the architect made:</b></p><ul>${state.assumptions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>` : ''
  await ado.comment(
    projectName,
    wi.id,
    `<p><b>${brand.product}</b>: this story is too big to build in one go, so the architect split it into ${parts.length} smaller stories (children of this one). Each starts automatically once the stories it depends on have shipped. This story is resolved when all of them have.</p><ol>${list.join('')}</ol><p>${escapeHtml(summary)}</p>${assumptions}`,
  )
  await changeTags(ado, wi.id, [TAGS.split], [TAGS.architected, TAGS.building, TAGS.qa])
}

// After a story ships: start the stories waiting on it, and resolve a split parent once
// all of its parts have shipped.
async function afterShipped(id: number, projectName: string, deps: StoryDeps) {
  const fresh = await deps.ado.getStory(id)
  if (!fresh) return
  const successors = fresh.successorIds
  if (successors.length) releaseWaiting(deps.db, successors)
  for (const parentId of fresh.parentIds) {
    const parent = await deps.ado.getStory(parentId)
    if (!parent || !hasTag(parent.tags, TAGS.split) || isFinished(parent)) continue
    const kids = await Promise.all(parent.childIds.map((k) => (k === id ? Promise.resolve(fresh) : deps.ado.getStory(k))))
    const parts = kids.filter((k): k is Story => !!k && hasTag(k.tags, 'agent:split-part'))
    if (parts.length && parts.every((k) => k.id === id || isFinished(k))) {
      await changeTags(deps.ado, parentId, [TAGS.shipped], [])
      await deps.ado.update(parentId, { state: 'resolved' })
      await deps.ado.comment(projectName, parentId, `<p><b>${brand.product}</b>: all ${parts.length} parts of this story have shipped (${parts.map((k) => `#${k.id}`).join(', ')}).</p>`)
    }
  }
}

async function verify(config: ProjectConfig, dir: string, extraEnv: Record<string, string>, deps: StoryDeps): Promise<string | null> {
  const runCommand = deps.runCommand ?? ((command, o) => sh(command, { ...o, asAgent: true }))
  await shareWithAgents(dir)
  const env = agentEnv('', extraEnv)
  delete (env as Record<string, string | undefined>).ANTHROPIC_API_KEY
  for (const step of ['install', 'build', 'test'] as const) {
    const cmd = config.commands[step]
    if (!cmd) continue
    try {
      await runCommand(cmd, { cwd: dir, env, timeoutMs: 20 * 60_000 })
    } catch (e) {
      return `\`${cmd}\` failed:\n${(e as Error).message}`
    }
  }
  return null
}

// Files that decide how a story is checked, built or deployed. An agent changing them
// could make failing work look green, so such a story always waits for a person.
const PROTECTED = [
  /^\.agents\//,
  /^\.github\//,
  /^\.gitlab-ci\.ya?ml$/,
  /^\.gitlab\//,
  /^azure-pipelines[^/]*\.ya?ml$/,
  /^\.azure-pipelines\//,
  /^\.azuredevops\//,
  /^deploy\//,
  /^\.gitmodules$/,
]
export const isProtectedPath = (f: string) => PROTECTED.some((r) => r.test(f.replace(/^\.\//, '')))

function historyMarkdown(wi: Story, config: ProjectConfig, s: StoryState): string {
  const date = new Date().toISOString().slice(0, 10)
  const parts = [
    `# POST AGENT SUMMARY — ${date}`,
    '',
    `Story #${wi.id}: ${wi.title}`,
    '',
    `- **Project:** ${config.name}`,
    `- **Branch:** ${s.branch}`,
    `- **Contract:** ${s.contract ?? 'none'}`,
    `- **Tiers:** ${(s.tiers ?? []).join(', ') || 'none'}`,
    `- **Fix rounds:** ${s.fixRounds}`,
    `- **Agent cost:** $${s.costUsd.toFixed(2)}`,
    `- **Commits:** ${s.commits.map((c) => c.slice(0, 8)).join(', ')}`,
    '',
    ...Object.entries(s.summaries).flatMap(([k, v]) => [`## ${k}`, '', v, '']),
  ]
  return parts.join('\n')
}

function reportHtml(wi: Story, config: ProjectConfig, s: StoryState): string {
  const date = new Date().toISOString().slice(0, 10)
  const deployLine =
    config.merge.mode === 'auto'
      ? `<li><b>Merged:</b> ${escapeHtml(s.mergeSha?.slice(0, 8) ?? '')} into ${escapeHtml(config.defaultBranch)}; <b>deploy:</b> ${escapeHtml(s.deploy?.conclusion ?? 'unknown')}${s.deploy?.sha ? ` of ${escapeHtml(s.deploy.sha.slice(0, 8))}` : ''}${s.deploy?.url ? ` (<a href="${escapeHtml(s.deploy.url)}">run</a>)` : ''}</li>`
      : `<li><b>Pull request:</b> ${s.prUrl ? `<a href="${escapeHtml(s.prUrl)}">${escapeHtml(s.prUrl)}</a>` : 'none'}</li>`
  const sections = Object.entries(s.summaries)
    .map(([k, v]) => `<p><b>${escapeHtml(k)}:</b> ${escapeHtml(v).replace(/\n/g, '<br/>')}</p>`)
    .join('')
  return (
    `<div><h3>POST AGENT SUMMARY — ${date}</h3><ul>` +
    `<li><b>Branch:</b> ${escapeHtml(s.branch ?? '')}; <b>contract:</b> ${escapeHtml(s.contract ?? '')}</li>` +
    `<li><b>Tiers:</b> ${escapeHtml((s.tiers ?? []).join(', '))}; <b>fix rounds:</b> ${s.fixRounds}; <b>cost:</b> $${s.costUsd.toFixed(2)}</li>` +
    deployLine +
    `</ul>${sections}</div>`
  )
}
