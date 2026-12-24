import { describeToolchain, type ToolchainCheck } from '../toolchain/index.js'
import { hasStaging, stagingHost } from '../deploy/index.js'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from 'pino'
import { changeTags, hasTag, type Story, type Tracker } from '../tracker/types.js'
import { describeStory } from '../story/untrusted.js'
import { readInside, writeInside } from '../util/safefs.js'
import { shareWithAgents, unshareWithAgents } from '../agents/isolation.js'
import { escapeHtml } from '../util/html.js'
import type { AgentRunner, AgentRunResult } from '../agents/run.js'
import { agentEnv } from '../agents/run.js'
import type { HostRunner } from '../hosting/client.js'
import type { Notifier } from '../notify.js'
import { assignText, type AssignResult } from '../agents/assign.js'
import { TAGS } from '../orchestrator/state.js'
import { parseProjectConfig, PROJECT_CONFIG_PATH, type ProjectConfig } from '../project/config.js'
import { dbIdent, readProjectSecrets, type ProjectDb } from '../provision/postgres.js'
import type { ProjectRow, Registry } from '../router/registry.js'
import { stepTracker, type StepLog } from '../steps.js'
import { run, sh, type ExecResult } from '../util/exec.js'
import { GIT_SAFETY, gitEnv, type Git } from './git.js'
import { copyTemplate } from './scaffold.js'
import { brand } from '../brand.js'

// The bootstrap runner: turns story #1 of a new project into a working, hosted app
// (scaffold), or plugs an existing repo into the engine (onboard). Steps are recorded in
// the registry row's `state`, so a crash or retry resumes after the last completed step.

export type Step = 'clone' | 'detect' | 'scaffold' | 'provision' | 'build' | 'assign' | 'publish' | 'host' | 'finish'

export interface BootstrapState {
  done: Step[]
  costUsd: number
  rounds: number
  startedAt: string
  commits: string[]
  prUrl?: string
  appUrl?: string
  agentSummary?: string
  // tier -> agent, after best-match assignment.
  agents?: Record<string, string>
  filesChanged?: string[]
  hostWarning?: string
  // For the portal.
  title?: string
  createdAt?: string
  steps?: StepLog[]
}

export class BlockedError extends Error {}

export interface BootstrapDeps {
  ado: Tracker
  registry: Registry
  git: Git
  runAgent: AgentRunner
  provisionDb: (slug: string) => Promise<ProjectDb>
  host: HostRunner
  waitForHealthy: (url: string) => Promise<boolean>
  openPullRequest: (dir: string, p: { base: string; head: string; title: string; body: string }) => Promise<string>
  // The URL a repo for this slug would have on the code host (used in examples).
  repoUrlFor?: (slug: string) => string
  runCommand?: (command: string, opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<ExecResult>
  notify?: Notifier
  // The project's client owner and teammates, for their plainer emails.
  recipients?: (adoProjectId: string) => string[]
  // The stack asked for at create_project (null/absent = the starter's own stack).
  requestedStack?: (adoProjectId: string) => string | null
  // Stack and toolchain check (src/toolchain): a ready agent pack and the build tools for
  // each stack the project uses. Absent = no check.
  toolchain?: ToolchainCheck
  // Records the first deploy (src/deploy), so a staged first version can be promoted.
  recordDeploy?: (d: { projectId: string; env: 'staging' | 'default'; sha: string; url: string; conclusion: string }) => void
  // Federated agents (src/agents/assign.ts): gives each tier of the new project.yaml its
  // best-match specialist, hiring one if needed. Absent = tiers keep the agents written.
  assignAgents?: (dir: string, slug: string, name: string) => Promise<AssignResult>
  log: Logger
  cfg: {
    templatesDir: string
    agentDirs: string[]
    secretsDir: string
    runsDir: string
    appsDomain: string
    agentModel: string
    anthropicApiKey?: string
    stack: string
    maxFixRounds: number
    budgetUsd: number
    // Installer answers for new projects (NEW_PROJECT_*): merge mode, staging, triggers.
    newProject?: { merge?: 'auto' | 'pr'; staging?: boolean; triggers?: string }
  }
}

const ONBOARD_PATHS = ['.agents/**', 'docs/history/**']

export function stripHtml(html: unknown): string {
  if (typeof html !== 'string') return ''
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n')
    .replace(/<li>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function loadState(p: ProjectRow): BootstrapState {
  if (p.state) {
    try {
      return JSON.parse(p.state) as BootstrapState
    } catch {
      /* fall through */
    }
  }
  return { done: [], costUsd: 0, rounds: 0, startedAt: new Date().toISOString(), commits: [] }
}

// Where a no-repo project's local "origin" lives: a bare repo beside the project folders.
export function localOriginDir(folder: string, slug: string): string {
  return join(folder, '..', '.local-remotes', `${slug}.git`)
}

export interface BootstrapRequest {
  project: ProjectRow
  // The story that triggered it, or null for an owner-requested registration (onboard
  // an existing repo without tying it to a feature story).
  workItemId: number | null
  repoUrl: string | null
}

// Returns a one-line outcome for the event log. Throws only on unexpected errors after
// recording them (the caller marks the event done either way; retries need a human edit).
// The bootstrap's agents work in the project folder itself (not a worktree): they get write
// access to it only for the bootstrap, and lose it afterwards whatever happened.
export async function runBootstrap(req: BootstrapRequest, deps: BootstrapDeps): Promise<string> {
  try {
    return await bootstrapProject(req, deps)
  } finally {
    await unshareWithAgents(req.project.folder).catch(() => undefined)
  }
}

async function bootstrapProject(req: BootstrapRequest, deps: BootstrapDeps): Promise<string> {
  const { ado, registry, log } = deps
  const wi = req.workItemId === null ? null : await ado.getStory(req.workItemId)
  if (req.workItemId !== null && !wi) return `story #${req.workItemId} no longer exists`
  const tags = wi ? wi.tags : []
  const projectName = wi?.project || req.project.name
  const ref = wi ? `story #${wi.id}` : 'registration'
  const clientNote = (pid: string, text: string) => {
    const to = deps.recipients?.(pid) ?? []
    return to.length ? { to, text } : undefined
  }

  if (hasTag(tags, TAGS.stop)) return 'agent:stop is set; not bootstrapping'
  if (hasTag(tags, TAGS.needsApproval)) return 'waiting for approval (agent:needs-approval); not bootstrapping'
  if (hasTag(tags, TAGS.blocked)) return 'agent:blocked is set; remove the tag to retry the bootstrap'
  if (req.project.status === 'active' && (!wi || hasTag(tags, TAGS.shipped))) return 'already set up'

  // No repo yet: ask once (unless the project was set up without a GitHub repo).
  const local = req.project.repo_mode === 'local'
  const repoUrl = req.repoUrl ?? req.project.repo_url
  if (!repoUrl && !local) {
    if (!wi) return 'cannot register: no repo URL given'
    if (!hasTag(tags, TAGS.needsInfo)) {
      await changeTags(ado, wi.id, [TAGS.needsInfo])
      await ado.comment(
        projectName,
        wi.id,
        '<p><b>' + brand.product + '</b>: I need the GitHub repository for this project before I can set it up. ' +
          `Add its URL (for example <code>${escapeHtml(deps.repoUrlFor?.(req.project.slug) ?? `https://github.com/<owner>/${req.project.slug}`)}</code>) to the description and save the story.</p>`,
      )
    }
    return 'needs-info: asked for the GitHub repo URL'
  }
  if (repoUrl && repoUrl !== req.project.repo_url) registry.update(req.project.ado_project_id, { repo_url: repoUrl })

  const nd = deps.cfg.newProject
  if (nd?.triggers && !req.project.triggers && !registry.get(req.project.ado_project_id)?.triggers) {
    registry.update(req.project.ado_project_id, { triggers: nd.triggers })
  }
  const state = loadState(req.project)
  const save = () => registry.update(req.project.ado_project_id, { state: JSON.stringify(state) })
  const mark = (s: Step) => {
    if (!state.done.includes(s)) state.done.push(s)
    save()
  }
  const isDone = (s: Step) => state.done.includes(s)
  const step = stepTracker(state, save)
  if (wi) {
    state.title = wi.title
    if (wi.createdAt) state.createdAt = wi.createdAt
  } else {
    state.title = `Register ${req.project.name}`
  }
  const dir = req.project.folder
  const slug = req.project.slug
  const hostname = `${slug}.${deps.cfg.appsDomain}`
  const runDir = join(deps.cfg.runsDir, slug, wi ? String(wi.id) : 'register')
  const started = Date.now()

  try {
    registry.setStatus(req.project.ado_project_id, 'bootstrapping')

    if (!isDone('clone')) {
      await step('clone', async () => {
        await mkdir(join(dir, '..'), { recursive: true })
        if (local || !repoUrl) await deps.git.initLocal(dir, localOriginDir(dir, slug))
        else await deps.git.clone(repoUrl, dir)
      })
      mark('clone')
    }

    let mode = registry.get(req.project.ado_project_id)?.mode ?? null
    if (!isDone('detect') || !mode) {
      const empty = await deps.git.isEmptyRepo(dir)
      mode = empty || !(await deps.git.hasAppFiles(dir)) ? 'scaffold' : 'onboard'
      registry.update(req.project.ado_project_id, { mode })
      mark('detect')
      log.info({ slug, mode }, 'bootstrap mode decided')
    }

    let db: ProjectDb | null = null
    if (mode === 'scaffold' && !wi) throw new BlockedError('the repo is empty; a new project is set up from a story, not a registration')
    if (mode === 'scaffold') {
      if (!isDone('scaffold')) {
        await step('scaffold', async () => {
        await deps.git.ensureBranch(dir, 'main')
        await copyTemplate(join(deps.cfg.templatesDir, 'stacks', deps.cfg.stack), dir, {
          __APP_NAME__: req.project.name,
          __APP_SLUG__: slug,
          __APP_HOST__: hostname,
          __ADO_PROJECT__: projectName,
          __REPO_URL__: repoUrl ?? '',
          __DB_IDENT__: dbIdent(slug),
        })
        if (nd?.merge || nd?.staging) await applyNewProjectDefaults(join(dir, '.agents', 'project.yaml'), nd)
        })
        mark('scaffold')
      }
      if (!isDone('provision')) {
        db = await step('database', () => deps.provisionDb(slug))
        mark('provision')
      }
    }
    if (!db && mode === 'scaffold') {
      // Resumed run: reuse the saved credentials, or provision again (it is idempotent).
      const s = await readProjectSecrets(deps.cfg.secretsDir, slug)
      db = s.DATABASE_URL
        ? { role: '', devDb: '', testDb: '', databaseUrl: s.DATABASE_URL, testDatabaseUrl: s.TEST_DATABASE_URL ?? '', envFile: '' }
        : await deps.provisionDb(slug)
    }

    // ---- toolchain: agent packs and build tools for the project's stacks -------------
    let toolEnv: Record<string, string> = {}
    if (deps.toolchain) {
      const requested = deps.requestedStack?.(req.project.ado_project_id) ?? null
      const declared = await readConfig(dir).then((c) => c?.stacks, () => undefined)
      const tc = await step('toolchain', async (rec) => {
        const r = await deps.toolchain!(dir, { declared, requested: isStarterStack(requested) ? null : requested, runDir })
        if (r.blocked) {
          rec.status = 'blocked'
          rec.error = r.blocked.slice(0, 2000)
        }
        return r
      })
      log.info({ slug, stacks: tc.stacks, tools: describeToolchain(tc) }, 'toolchain checked')
      if (tc.blocked) throw new BlockedError(tc.blocked)
      toolEnv = tc.env
    }

    // ---- agent + verification loop ------------------------------------------------
    if (!isDone('build')) {
      const story = wi ? describeStory(wi) : 'There is no story for this run: the owner asked to register this existing project.'
      const extraEnv: Record<string, string> = { ...toolEnv }
      if (db) {
        extraEnv.DATABASE_URL = db.databaseUrl
        extraEnv.TEST_DATABASE_URL = db.testDatabaseUrl
      }
      let feedback = ''
      let last: AgentRunResult | null = null
      for (let round = 1; round <= 1 + deps.cfg.maxFixRounds; round++) {
        if (!deps.cfg.anthropicApiKey) throw new BlockedError('ANTHROPIC_API_KEY is not set on the agents service')
        const remaining = Math.max(1, deps.cfg.budgetUsd - state.costUsd)
        const stack = deps.requestedStack?.(req.project.ado_project_id) ?? null
        const prompt =
          mode === 'scaffold'
            ? isStarterStack(stack)
              ? scaffoldPrompt(req.project.name, hostname, story, feedback)
              : customStackPrompt(req.project.name, hostname, stack!, story, feedback)
            : onboardPrompt(req.project.name, story, feedback)
        last = await step(`bootstrap agent (round ${round})`, async (rec) => {
          rec.agent = 'bootstrap'
          const out = await deps.runAgent({
          role: 'bootstrap',
          project: slug,
          cwd: dir,
          prompt,
          allowedPaths: mode === 'scaffold' ? ['**'] : ONBOARD_PATHS,
          agentDirs: deps.cfg.agentDirs,
          skillFiles: await skillFilesIn(dir),
          model: deps.cfg.agentModel,
          apiKey: deps.cfg.anthropicApiKey!,
          budgetUsd: remaining,
          extraEnv,
          transcriptFile: join(runDir, `bootstrap-round${round}-${Date.now()}.jsonl`),
          })
          rec.costUsd = out.costUsd
          if (out.agent?.version) rec.agentVersion = out.agent.version
          if (out.agent?.commit) rec.agentCommit = out.agent.commit
          if (out.agent?.overridden) rec.agentOverridden = true
          if (out.status === 'blocked') {
            rec.status = 'blocked'
            rec.error = out.summary.slice(0, 2000)
          }
          return out
        })
        state.costUsd += last.costUsd
        state.rounds = round
        state.agentSummary = last.summary
        state.filesChanged = last.filesChanged
        save()
        if (last.status === 'blocked') throw new BlockedError(`agent is blocked: ${last.summary}`)

        const failure = await step(`checks (round ${round})`, async (rec) => {
          const f = await verify(mode!, dir, extraEnv, deps)
          if (f) {
            rec.status = 'failed'
            rec.error = f.slice(-2000)
          }
          return f
        })
        if (!failure) break
        log.warn({ slug, round }, 'bootstrap verification failed')
        if (round === 1 + deps.cfg.maxFixRounds) throw new BlockedError(`verification still failing after ${round} rounds:\n${failure.slice(-3000)}`)
        feedback = failure
      }
      mark('build')
    }

    // ---- agents: best-match specialists for each tier (never blocks the setup) ---------
    if (deps.assignAgents && !isDone('assign')) {
      await step('assign agents', async (rec) => {
        try {
          const r = await deps.assignAgents!(dir, slug, req.project.name)
          rec.costUsd = r.costUsd
          state.costUsd += r.costUsd
          if (r.changes.length) state.agents = Object.fromEntries(r.changes.map((c) => [c.tier, c.to]))
          if (r.gaps.length) rec.error = assignText({ ...r, changes: [] }).slice(0, 2000)
          log.info({ slug, agents: assignText(r) }, 'agents assigned')
        } catch (e) {
          rec.error = `agents not assigned (the tiers keep their generic agents): ${(e as Error).message}`.slice(0, 2000)
          log.warn({ slug, err: (e as Error).message }, 'agent assignment failed')
        }
      })
      mark('assign')
    }

    // ---- publish ------------------------------------------------------------------
    const config = await readConfig(dir)
    const branch = mode === 'scaffold' ? config?.defaultBranch ?? 'main' : `agents/onboard-${wi?.id ?? 'register'}`
    if (!isDone('publish')) {
      if (mode === 'onboard') await deps.git.ensureBranch(dir, branch)
      const sha = await deps.git.commitAll(
        dir,
        mode === 'scaffold' ? `Bootstrap ${req.project.name} (${ref})` : `Onboard ${req.project.name} to ${brand.product} (${ref})`,
      )
      if (sha) state.commits.push(sha)
      await deps.git.push(dir, branch)
      if (mode === 'onboard' && !state.prUrl) {
        state.prUrl = await deps.openPullRequest(dir, {
          base: await defaultBranchOf(dir),
          head: branch,
          title: `Onboard ${req.project.name} to ${brand.product}`,
          body: `Adds \`.agents/\` (project.yaml and skills) so ${brand.product} can work on this repo. No app code changes.\n\nTriggered by ${ref}.\n\n${state.agentSummary ?? ''}`,
        })
      }
      mark('publish')
    }

    // ---- host ---------------------------------------------------------------------
    if (mode === 'scaffold' && (config?.hosting.kind ?? 'local') === 'local' && !isDone('host')) {
      const staging = !!config && hasStaging(config)
      await step(staging ? 'host (staging)' : 'host', async (rec) => {
        await deps.host.deploy(slug, staging ? 'staging' : undefined)
        state.appUrl = `https://${staging ? stagingHost(slug, deps.cfg.appsDomain) : hostname}`
        const healthy = await deps.waitForHealthy(`${state.appUrl}/api/health`)
        const sha = await deps.git.head(dir)
        if (sha) deps.recordDeploy?.({ projectId: req.project.ado_project_id, env: staging ? 'staging' : 'default', sha, url: state.appUrl, conclusion: healthy ? 'success' : 'failure' })
        if (!healthy) {
          state.hostWarning = `deployed, but ${state.appUrl}/api/health did not answer within 3 minutes`
          rec.error = state.hostWarning
        }
      })
      mark('host')
    }

    // ---- finish -------------------------------------------------------------------
    // Onboarding registers the project and opens a PR; it never marks a story shipped,
    // because the triggering story (if any) is real work for the story pipeline.
    if (mode === 'onboard' && !isDone('finish')) {
      if (wi) {
        await ado.comment(
          projectName,
          wi.id,
          `<p><b>${brand.product}</b>: ${escapeHtml(req.project.name)} is now registered. Review and merge the onboarding pull request: ` +
            `${state.prUrl ? `<a href="${escapeHtml(state.prUrl)}">${escapeHtml(state.prUrl)}</a>` : '(none)'}. This story itself will be built by the story pipeline.</p>`,
        )
        if (hasTag(tags, TAGS.needsInfo) || hasTag(tags, TAGS.blocked)) await changeTags(ado, wi.id, [], [TAGS.needsInfo, TAGS.blocked])
      }
      registry.setStatus(req.project.ado_project_id, 'active')
      mark('finish')
    }
    if (mode === 'scaffold' && wi && !isDone('finish')) {
      const summary = summaryText(req.project, wi, mode, state, Date.now() - started)
      await writeInside(dir, `docs/history/story-${wi.id}.md`, summary.markdown)
      const sha = await deps.git.commitAll(dir, `POST AGENT SUMMARY for story #${wi.id}`)
      if (sha) {
        state.commits.push(sha)
        await deps.git.push(dir, branch)
      }
      await ado.comment(projectName, wi.id, summary.html)
      const fresh = await ado.getStory(wi.id)
      const desc = fresh?.description ?? ''
      await ado.update(wi.id, { description: summary.html + '<hr/>' + desc })
      await changeTags(ado, wi.id, [TAGS.shipped], [TAGS.needsInfo, TAGS.blocked])
      await ado.update(wi.id, { state: 'resolved' }).catch((e) => log.warn({ err: (e as Error).message }, 'could not set the story to Resolved'))
      registry.setStatus(req.project.ado_project_id, 'active')
      mark('finish')
      const site = state.appUrl ?? `https://${slug}.${deps.cfg.appsDomain}`
      await deps.notify?.notify(
        `${req.project.name} is set up`,
        `${req.project.name} (story #${wi.id}) is built and hosted at ${site}.\nCost $${state.costUsd.toFixed(2)}.`,
        clientNote(
          req.project.ado_project_id,
          `${req.project.name} is set up and running at ${site}.\n\nAsk Claude for the next features, e.g. "Add a story to ${req.project.name}: ...".`,
        ),
      )
    }
    return mode === 'scaffold'
      ? `bootstrapped ${req.project.name}: ${state.appUrl ?? '(not hosted)'}${state.hostWarning ? ` (${state.hostWarning})` : ''}, $${state.costUsd.toFixed(2)}`
      : `onboarded ${req.project.name}: PR ${state.prUrl ?? '(none)'}, $${state.costUsd.toFixed(2)}`
  } catch (e) {
    const msg = (e as Error).message
    registry.setStatus(req.project.ado_project_id, 'failed', msg.slice(0, 2000))
    log.error({ slug, err: msg }, 'bootstrap failed')
    if (!wi) return `registration blocked: ${msg.slice(0, 300)}`
    try {
      await changeTags(ado, wi.id, [TAGS.blocked])
      await ado.comment(
        projectName,
        wi.id,
        `<p><b>${brand.product}</b>: the project setup stopped${e instanceof BlockedError ? '' : ' with an error'}.</p><pre>${escapeHtml(msg.slice(0, 3000))}</pre>` +
          '<p>Fix what is described above (or edit the story), then remove the <code>agent:blocked</code> tag to retry. Work already done is kept.</p>',
      )
      await deps.notify?.notify(
        `${req.project.name} setup stopped`,
        `${req.project.name} (story #${wi.id}): ${msg.slice(0, 2000)}`,
        clientNote(req.project.ado_project_id, `Setting up ${req.project.name} ran into a problem. ${brand.operator} has been notified and will follow up.`),
      )
    } catch (e2) {
      log.error({ err: (e2 as Error).message }, 'could not report the bootstrap failure to ADO')
    }
    return `bootstrap blocked: ${msg.slice(0, 300)}`
  }
}

// ---- helpers ----------------------------------------------------------------------


// Every skill file the project has (the starter's three, or the ones a custom stack wrote).
async function skillFilesIn(dir: string): Promise<string[]> {
  const skills = join(dir, '.agents', 'skills')
  if (!existsSync(skills)) return []
  return (await readdir(skills)).filter((f) => f.endsWith('.md')).sort().map((f) => join(skills, f))
}

const STARTER_SAYS_DEFAULT = new Set(['default', 'starter', 'standard', 'usual'])
const STARTER_WORDS = new Set(
  ('react reactjs react.js vite typescript ts javascript js node nodejs node.js fastify postgres postgresql sql ' +
    'web app application site middle tier api backend back end frontend front server client spa and with a an the plus')
    .split(' '),
)

// The starter is React + Vite / Node + Fastify / Postgres. "Default", empty, or a stack that
// only names those pieces counts as the starter's own stack.
export function isStarterStack(stack: string | null | undefined): boolean {
  if (!stack || !stack.trim()) return true
  const words = stack.toLowerCase().split(/[^a-z0-9.]+/).map((w) => w.replace(/\.$/, '')).filter(Boolean)
  if (words.some((w) => STARTER_SAYS_DEFAULT.has(w))) return true
  return words.every((w) => STARTER_WORDS.has(w))
}

function customStackPrompt(name: string, host: string, stack: string, story: string, feedback: string): string {
  if (feedback) {
    return `The checks failed after your last change. They run the install, build and test commands in .agents/project.yaml. Fix the cause (or the commands, if they are wrong for this stack), and make sure all three pass.\n\nFailure output:\n${feedback.slice(-6000)}`
  }
  return `You are setting up the new project "${name}". The owner asked for this stack: **${stack}**.
This folder contains a starter app in a different stack (React + Vite web/, Node + Fastify server/, db/migrations/ for Postgres, deploy/ for hosting). Replace whatever doesn't match the requested stack; keep what does (for example, keep the React web/ if only the backend differs). Remove the starter files you replace.

These contracts must still hold, because the hosting depends on them:
- deploy/compose.yml: a service named \`web\` that serves the site on port 80 and forwards /api/ to the backend; other services (e.g. \`server\`) are built from folders inside this project. No volumes, ports, privileged settings, labels or custom networks (the host adds networks and the database env file).
- GET /api/health through the web service answers 200 once the app is up.
- The database is Postgres, reached through the DATABASE_URL environment variable (TEST_DATABASE_URL for tests). Schema changes go in plain SQL migrations that run when the server starts.
- .agents/project.yaml: keep name, slug, tracker (or ado), repo, trigger, hosting and merge; rewrite \`commands\` (install, build, test: run from the project root, non-interactive) and the \`tiers\` (\`paths\` globs that match the new folders; agents db/backend/frontend/qa: the role names; the engine then assigns each tier its specialist agent). Rewrite .agents/skills/*.md for the new stack (5-10 concrete bullets each) and update CONVENTIONS.md and README.md.
It will be hosted at https://${host}. Installed here: Node 24, Python 3 (pip, venv), .NET 8 SDK, Java 17 with Maven, Go. Docker is not available to you, so you can't build the images; write the Dockerfiles carefully (official base images, multi-stage builds).

Build what this story asks for. If it describes no pages or features, a "Hello from ${name}" page that calls /api/health is enough.

${story}

Rules:
- Add tests for what you add. The install, build and test commands in .agents/project.yaml must all pass before you finish.
- Do not commit; the orchestrator commits and pushes.`
}

function scaffoldPrompt(name: string, host: string, story: string, feedback: string): string {
  if (feedback) {
    return `The checks failed after your last change. Fix the cause (not the tests' expectations unless they are wrong), then make sure \`npm run build\` and \`npm test\` pass in both web/ and server/.\n\nFailure output:\n${feedback.slice(-6000)}`
  }
  return `You are setting up the new project "${name}". This folder already contains a working starter app (read CONVENTIONS.md and .agents/project.yaml first):
- web/: React + Vite + TypeScript (Vitest tests)
- server/: Node + Fastify + TypeScript API at /api (Vitest tests); GET /api/health exists
- db/migrations/: SQL migrations applied when the server starts
It will be hosted at https://${host}. DATABASE_URL and TEST_DATABASE_URL point at this project's own Postgres databases.

Build what this story asks for on top of the starter. If the story does not describe any pages or features, keep the "Hello from ${name}" page as it is.

${story}

Rules:
- Keep the existing structure and conventions. Add tests for what you add.
- Run \`npm ci --prefix web --ignore-scripts && npm ci --prefix server --ignore-scripts\` if node_modules are missing, then make sure \`npm run build\` and \`npm test\` pass in both web/ and server/.
- Do not change deploy/ unless the story requires it (no volumes, ports or privileged settings there).
- Do not commit; the orchestrator commits and pushes.`
}

function onboardPrompt(name: string, story: string, feedback: string): string {
  if (feedback) return `The onboarding output is not valid yet. Fix it:\n${feedback.slice(-4000)}`
  return `You are plugging the existing project "${name}" into ${brand.product}. Read the code and its docs (README, CONVENTIONS.md, architecture notes, package files, CI workflows) and describe how the project already works. Change NO application code.

Write:
1. .agents/project.yaml with: name, slug, tracker.project, repo, defaultBranch, branchPattern (story/{id}-{slug}), trigger (tag autobuild, state Active), tiers (one per real layer of this repo: id, agent = db|backend|frontend|qa (the role; the engine assigns each tier its specialist agent afterwards), paths = the globs that layer owns, skills, dependsOn), commands (install/build/test/e2e/migrate as this repo actually runs them), database (if any), hosting (as it is deployed today; kind cloudrun/other/local/none), merge ({mode: pr, approval: phone}), fixLoopMax 4, budgetUsd 20.
2. .agents/skills/<name>.md: one short file per tier skill, capturing this repo's real conventions (5-10 bullets each, concrete paths and commands).

${story}

You may only write inside .agents/ and docs/history/.`
}

async function readConfig(dir: string): Promise<ProjectConfig | null> {
  const file = join(dir, PROJECT_CONFIG_PATH)
  if (!existsSync(file)) return null
  return parseProjectConfig(await readInside(dir, PROJECT_CONFIG_PATH), file)
}

async function defaultBranchOf(dir: string): Promise<string> {
  try {
    const r = await run('git', [...GIT_SAFETY, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: dir, env: gitEnv() })
    return r.stdout.trim().replace(/^origin\//, '') || 'main'
  } catch {
    return 'main'
  }
}

// Returns failure output, or null when everything passes.
async function verify(mode: 'scaffold' | 'onboard', dir: string, extraEnv: Record<string, string>, deps: BootstrapDeps): Promise<string | null> {
  let config: ProjectConfig | null
  try {
    config = await readConfig(dir)
  } catch (e) {
    return (e as Error).message
  }
  if (!config) return `${PROJECT_CONFIG_PATH} is missing`
  if (mode === 'onboard') {
    const changed = await deps.git.changedFiles(dir)
    const outside = changed.filter((f) => !f.startsWith('.agents/') && !f.startsWith('docs/history/'))
    return outside.length ? `onboarding may only change .agents/ and docs/history/; also changed: ${outside.join(', ')}` : null
  }
  const runCommand = deps.runCommand ?? ((command, o) => sh(command, { ...o, asAgent: true }))
  await shareWithAgents(dir)
  const env = agentEnv('', extraEnv)
  delete (env as Record<string, string | undefined>).ANTHROPIC_API_KEY
  for (const step of ['install', 'build', 'test'] as const) {
    const cmd = config.commands[step]
    if (!cmd) continue
    try {
      await runCommand(cmd, { cwd: dir, env, timeoutMs: 15 * 60_000 })
    } catch (e) {
      return `\`${cmd}\` failed:\n${(e as Error).message}`
    }
  }
  return null
}

function summaryText(p: ProjectRow, wi: Story, mode: 'scaffold' | 'onboard', s: BootstrapState, ms: number) {
  const date = new Date().toISOString().slice(0, 10)
  const mins = Math.round(ms / 60_000)
  const lines = [
    `# POST AGENT SUMMARY — ${date}`,
    '',
    `Story #${wi.id}: ${wi.title}`,
    '',
    `- **Agent:** bootstrap (${mode})`,
    mode === 'scaffold' ? `- **App:** ${s.appUrl ?? 'not hosted'}${s.hostWarning ? ` — ${s.hostWarning}` : ''}` : `- **Pull request:** ${s.prUrl ?? 'none'}`,
    `- **Repo:** ${p.repo_url ?? ''}`,
    `- **Commits:** ${s.commits.map((c) => c.slice(0, 8)).join(', ') || 'none'}`,
    `- **Agent rounds:** ${s.rounds}; **cost:** $${s.costUsd.toFixed(2)}; **duration this run:** ~${mins} min`,
    '',
    '## What the agent did',
    '',
    s.agentSummary ?? '',
    '',
    s.filesChanged?.length ? `## Files\n\n${s.filesChanged.map((f) => `- ${f}`).join('\n')}` : '',
  ]
  const markdown = lines.join('\n').trim() + '\n'
  const html =
    `<div><h3>POST AGENT SUMMARY — ${date}</h3><ul>` +
    `<li><b>Agent:</b> bootstrap (${mode})</li>` +
    (mode === 'scaffold'
      ? `<li><b>App:</b> ${s.appUrl ? `<a href="${escapeHtml(s.appUrl)}">${escapeHtml(s.appUrl)}</a>` : 'not hosted'}${s.hostWarning ? ` (${escapeHtml(s.hostWarning)})` : ''}</li>`
      : `<li><b>Pull request:</b> ${s.prUrl ? `<a href="${escapeHtml(s.prUrl)}">${escapeHtml(s.prUrl)}</a>` : 'none'}</li>`) +
    `<li><b>Commits:</b> ${escapeHtml(s.commits.map((c) => c.slice(0, 8)).join(', ') || 'none')}</li>` +
    `<li><b>Agent rounds:</b> ${s.rounds}; <b>cost:</b> $${s.costUsd.toFixed(2)}</li></ul>` +
    `<p>${escapeHtml(s.agentSummary ?? '').replace(/\n/g, '<br/>')}</p></div>`
  return { markdown, html }
}

// The installer's answers for new projects, applied to the starter project.yaml.
export async function applyNewProjectDefaults(file: string, nd: { merge?: 'auto' | 'pr'; staging?: boolean }): Promise<void> {
  let y = await readFile(file, 'utf8').catch(() => null)
  if (y === null) return
  if (nd.merge) y = y.replace(/^merge: \{ mode: \w+/m, `merge: { mode: ${nd.merge}`)
  if (nd.staging) y = y.replace(/^hosting: \{ kind: local, hostname: [^}]*\}/m, 'hosting: { kind: local, staging: true }')
  await writeFile(file, y)
}
