import { createHash } from 'node:crypto'
import { changeTags, TrackerError, type Story, type Tracker, type TrackerProject } from '../tracker/types.js'
import { escapeHtml } from '../util/html.js'
import { stripHtml } from '../bootstrap/index.js'
import { TAGS } from '../orchestrator/state.js'
import type { JiraSpaces, SpaceMarker, SpaceRef } from '../tracker/jira/spaces.js'
import {
  describeTriggers,
  effectiveTriggers,
  isDefaultTriggers,
  newStoryFields,
  nextStepHint,
  projectTriggersSchema,
  type ArchitectOn,
  type BuildOn,
  type ProjectTriggers,
} from '../project/triggers.js'
import { slugify } from '../router/registry.js'
import { CREATE_REPO_TAG, NO_REPO_TAG } from '../router/index.js'
import { isGdriveId, isGdriveProjectId, type DocRef, type GdriveTracker } from '../gdrive/tracker.js'
import type { DemoTarget } from '../demo/purge.js'
import { playbooksFor, type Playbook } from '../playbooks.js'
import { ACCESS_LABEL, atLeast, noAccess, NO_PROJECT_ACCESS, normEmail, type Access, type ConnectorStore, type Creation, type Role, type User } from './store.js'
import { brand } from '../brand.js'

// The Claude connector's tools as plain functions: every call re-checks the caller
// against the users table (so removals take effect on the next call), resolves the
// project only among the caller's granted projects, and is audited.

export class ToolError extends Error {}
import { nameFor, type HireRequest, type HireResult } from '../agents/hire.js'

// create_project on Jira: the space to use (null = the engine creates it, Jira admin token),
// its marker, and whether the token can register webhooks.
interface JiraPlan {
  space: SpaceRef | null
  marker: SpaceMarker | null
  jiraAdmin: boolean
}

export interface ConnectorDeps {
  store: ConnectorStore
  // Tells the owner something needs them (e.g. a client story waiting for approval).
  notify?: (subject: string, text: string) => Promise<void>
  ado: Tracker
  // Set when new projects go to Jira: create_project checks and adopts Jira spaces, and
  // hands space work it can't do (no Jira admin) to the calling Claude (playbook jira-space).
  jira?: JiraSpaces
  // A repo's description by name (null = no such repo): an existing repo the agents made
  // earlier (e.g. a create_project that stopped part way) is reused, not duplicated.
  repoDescription?: (name: string) => Promise<string | null>
  // Whether the token may push to a repo (null = can't tell): checked right after a repo is
  // created or reused, so story #1 doesn't fail on it later.
  canPush?: (repoUrl: string) => Promise<boolean | null>
  createRepo: (name: string, description: string) => Promise<string> // returns the https URL
  repoUrlFor?: (name: string) => string // the URL a new repo would get (for summaries)
  unregister: (adoProjectId: string) => void
  cfg: {
    org: string
    publicBaseUrl: string
    webhookSecret: string
    assignee?: string
    appsDomain: string
    ownerEmail: string
    githubOwner?: string
    // Intake "manual": no webhooks are registered; stories start with work_on_story.
    manualStart?: boolean
  }
  controls: AgentControls
  // Google Drive projects (optional): the tracker, and the "doc saved" call to our own
  // /webhook that the MCP makes after it writes a story doc.
  gdrive?: GdriveTracker
  postGdriveHook?: (ref: DocRef, eventType: 'created' | 'updated') => Promise<void>
  // Scripted conversations (playbooks/*.md).
  playbooks?: () => Playbook[]
  // Complete removal of demo projects (src/demo/purge.ts).
  // Promote what is on staging (or a given commit) to production (src/deploy).
  promote?: (adoProjectId: string, o: { sha?: string; by: string }) => Promise<{ ok: boolean; message: string }>
  // Queues a story now, as its webhook would (create_project's first story starts even if
  // Azure DevOps webhooks fail).
  kickoff?: (projectId: string, storyId: number) => Promise<void>
  // Azure DevOps webhook checks (src/ado/hookcheck.ts).
  webhooks?: {
    list(projectId: string): Promise<{ eventType: string; url: string }[]>
    test(projectId: string, url: string, headers: string): Promise<{ ok: boolean; lines: string[] }>
  }
  sleep?: (ms: number) => Promise<void> // retry waits (tests pass a no-op)
  // Azure DevOps projects in the recycle bin: their names cannot be reused yet.
  deletedProjects?: () => Promise<{ name: string }[]>
  // Federated agents: list them, and hire one (src/agents/hire.ts; runs in the background
  // and emails the owner). Absent without a federated repo.
  agents?: {
    list(): { name: string; role: string | null; frameworks: string[]; active: boolean; description: string; hiredFor: string | null }[]
    hire(req: HireRequest): Promise<HireResult>
  }
  demo?: {
    running(adoProjectId: string): number[]
    describe(t: DemoTarget): Promise<string[]>
    purge(t: DemoTarget): Promise<{ done: string[]; failed: string[] }>
  }
}

// The agent engine's switches and state, as the connector sees them.
export interface AgentControls {
  isPaused(adoProjectId: string): boolean
  setPaused(adoProjectId: string, paused: boolean): void
  isAllPaused(): boolean
  setAllPaused(paused: boolean): void
  project(adoProjectId: string): { slug: string; status: string; bootstrapStoryId?: number | null; lastError?: string | null } | undefined
  stories(adoProjectId: string): { workItemId: number; status: string; costUsd: number; updatedAt: number }[]
  // Per-project triggers (JSON, null = default). setTriggers returns false for a project
  // the agents haven't set up yet.
  triggers?(adoProjectId: string): string | null
  setTriggers?(adoProjectId: string, json: string | null): boolean
  // What is deployed where (src/deploy): the newest successful deploy per environment.
  environments?(adoProjectId: string): Environments
}

export interface Environments {
  staging?: { sha: string; url: string | null; at: number }
  production?: { sha: string; url: string | null; at: number; by: string | null }
  single?: { sha: string; url: string | null; at: number } // a project without staging
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type ProjectPick = { kind: 'ok'; project: TrackerProject } | { kind: 'question'; text: string }

const STORY_TAGS = 'autobuild; via-mcp'

// "York Tractors" -> "Y O R K, T R A C T O R S", so a misheard name is caught when read aloud.
export const spellOut = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .map((w) => [...w.toUpperCase()].join(' '))
    .join(', ')
export const DEMO_TAG = 'demo'

export class ConnectorTools {
  constructor(private readonly d: ConnectorDeps) {}
  private readonly hiring = new Set<string>()

  // ---- federated agents ---------------------------------------------------------------
  listAgents(email: string): string {
    const u = this.user(email)
    if (u.role === 'client') throw new ToolError('Agents are not shown to clients.')
    if (!this.d.agents) return 'This server has no federated agents repo; its agents are the built-in ones.'
    const rows = this.d.agents.list()
    return [
      `${rows.length} agents (${this.d.cfg.publicBaseUrl.replace(/\/$/, '')}/agents):`,
      ...rows.map((a) => `- ${a.name}${a.active ? '' : ' (inactive)'}: ${a.role ?? 'no role'}${a.frameworks.length ? `, ${a.frameworks.join(', ')}` : ''}${a.hiredFor ? `, hired for ${a.hiredFor}` : ''}. ${a.description}`),
    ].join('\n')
  }

  async hireAgent(email: string, a: { role: string; framework?: string; name?: string; purpose?: string; project?: string }): Promise<string> {
    this.requireRole(email, ['owner', 'admin'])
    if (!this.d.agents) throw new ToolError('Hiring needs the federated agents repo on this server (FEDERATED_AGENTS_REPO).')
    const role = (a.role ?? '').trim().toLowerCase()
    const framework = a.framework?.trim().toLowerCase() || undefined
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(role) || (framework && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(framework))) throw new ToolError('Role and framework are lowercase letters, digits and dashes, e.g. role "frontend", framework "angular".')
    let name: string
    try {
      name = nameFor({ role, framework, name: a.name?.trim().toLowerCase() || undefined })
    } catch {
      throw new ToolError('Give a framework (the agent is named <framework>-<role>) or a name, plus a purpose for a new kind of work.')
    }
    if (!framework && !(a.purpose ?? '').trim()) throw new ToolError(`Say what ${name} is for (purpose), so the recruiter can write its role and skills.`)
    const existing = this.d.agents.list().find((x) => x.name === name)
    if (existing) return `${name} already exists${existing.active ? '' : ' but is inactive'}. Assign it from the Agents page, or edit it there: ${this.d.cfg.publicBaseUrl.replace(/\/$/, '')}/agents/${name}`
    if (this.hiring.has(name)) return `${name} is being hired already; you'll get an email when it's done.`
    let project: { slug: string; name: string } | undefined
    if (a.project) {
      const pick = await this.resolve(email, a.project)
      if (pick.kind === 'question') return pick.text
      const row = this.d.controls.project(pick.project.id)
      if (row) project = { slug: row.slug, name: pick.project.name }
    }
    this.hiring.add(name)
    this.d.store.audit(email, 'hire_agent', project?.name ?? null, `${name} started`)
    void this.d.agents
      .hire({ role, framework, name: a.name ? name : undefined, purpose: a.purpose?.slice(0, 1000), tags: framework ? [framework] : [], project: project?.slug, projectName: project?.name })
      .then((h) => this.d.store.audit(email, 'hire_agent', project?.name ?? null, `${name} ${h.existing ? 'existed' : `hired ${h.commit?.slice(0, 8) ?? ''}`}`))
      .catch((e: Error) => this.d.store.audit(email, 'hire_agent', project?.name ?? null, `${name} failed: ${e.message}`.slice(0, 500)))
      .finally(() => this.hiring.delete(name))
    return [
      `Hiring ${name} (${role}${framework ? `, ${framework}` : ''}). The recruiter agent writes its role and 3 to 5 skills from the generic ${role} agent (or the generic implementer for a new kind of work), the engine checks them, and it is committed to the federated agents repo, active at once.`,
      `This takes a few minutes and costs up to the hiring budget. The owner gets an email when it's done or if it fails.`,
      `Then assign it to a project's tier from the Agents page (${this.d.cfg.publicBaseUrl.replace(/\/$/, '')}/agents), or let the architect use it when a story needs it.`,
    ].join('\n')
  }

  // ---- access ---------------------------------------------------------------------
  user(email: string): User {
    const u = this.d.store.activeUser(email)
    if (!u) throw new ToolError(noAccess())
    return u
  }

  private requireRole(email: string, roles: Role[]): User {
    const u = this.user(email)
    if (!roles.includes(u.role)) throw new ToolError(`This needs the ${roles.join(' or ')} role; you are ${u.role}.`)
    return u
  }

  private async visibleProjects(u: User): Promise<{ all: TrackerProject[]; mine: TrackerProject[] }> {
    const all = await this.d.ado.listProjects()
    if (this.d.store.seesAllProjects(u)) return { all, mine: all }
    const granted = new Set(this.d.store.grantedProjectIds(u.email))
    return { all, mine: all.filter((p) => granted.has(p.id)) }
  }

  // Fuzzy-matches `query` among `pool`. Unknown/ambiguous → a question for the user.
  static match(pool: TrackerProject[], query: string): TrackerProject[] {
    const q = query.trim().toLowerCase()
    const qs = slugify(query)
    if (!q) return []
    const exact = pool.filter((p) => p.name.toLowerCase() === q || slugify(p.name) === qs)
    if (exact.length) return exact
    const contains = pool.filter((p) => p.name.toLowerCase().includes(q) || (qs.length > 0 && slugify(p.name).includes(qs)))
    if (contains.length) return contains
    // e.g. "the yachtyo project" → YachtYo
    return pool.filter((p) => qs.length >= 3 && qs.includes(slugify(p.name)))
  }

  async resolve(email: string, query: string | undefined, scope: 'mine' | 'any' = 'mine', need?: Access): Promise<ProjectPick> {
    const pick = await this.resolveAny(email, query, scope)
    if (need && pick.kind === 'ok') this.needAccess(this.user(email), pick.project, need)
    return pick
  }

  // Refuses when the person's level on the project is below what the action needs.
  private needAccess(u: User, project: TrackerProject, need: Access): void {
    if (u.role === 'owner' || u.role === 'admin') return
    const have = this.d.store.projectAccess(u.email, project.id)
    if (!have || atLeast(have, need)) return // no grant: the scope rules already decided
    throw new ToolError(
      need === 'full'
        ? `You have ${ACCESS_LABEL[have].toLowerCase()} on ${project.name}; deleting needs full access. Ask the owner.`
        : `You have read-only access to ${project.name}, so you can look but not change anything. Ask the owner for read & write access.`,
    )
  }

  private async resolveAny(email: string, query: string | undefined, scope: 'mine' | 'any'): Promise<ProjectPick> {
    const u = this.user(email)
    const { all, mine } = await this.visibleProjects(u)
    const pool = scope === 'any' ? all : mine
    const list = pool.map((p) => p.name).join(', ') || '(none yet)'
    if (!query || !query.trim()) return { kind: 'question', text: `Which ADO project is this for? Your projects: ${list}.` }
    const hits = ConnectorTools.match(pool, query)
    if (hits.length === 1) return { kind: 'ok', project: hits[0]! }
    if (hits.length > 1) return { kind: 'question', text: `"${query}" matches more than one project: ${hits.map((p) => p.name).join(', ')}. Which one?` }
    if (scope === 'mine' && ConnectorTools.match(all, query).length) throw new ToolError(NO_PROJECT_ACCESS)
    return { kind: 'question', text: `I don't know a project called "${query}". Which ADO project is this for? Your projects: ${list}.` }
  }

  // ---- tools --------------------------------------------------------------------------
  async whoami(email: string): Promise<string> {
    const u = this.user(email)
    const { mine } = await this.visibleProjects(u)
    return `You are ${u.email} (${u.role}) on ${brand.product}. Projects: ${mine.map((p) => p.name).join(', ') || 'none yet'}.`
  }

  // New projects go to Jira (tool descriptions say "Jira space").
  get onJira(): boolean {
    return !!this.d.jira
  }

  async listProjects(email: string): Promise<string> {
    const u = this.user(email)
    const { mine } = await this.visibleProjects(u)
    if (!mine.length) return 'You have no projects yet. Ask an admin to grant you one, or create one with create_project.'
    return mine.map((p) => `- ${p.name}`).join('\n')
  }

  async createProject(
    email: string,
    a: {
      name: string
      description: string
      stack?: string
      hosting?: string
      owner?: string
      createRepo?: boolean
      tracker?: 'ado' | 'gdrive' | 'jira'
      // Jira: adopt this existing space (its key), e.g. one made in the browser.
      jiraSpaceKey?: string
      // Jira: yes, turn this existing space (made outside the agents) into an agents' project.
      convert?: boolean
      // Rerun the project's setup after it failed.
      retry?: boolean
      // Demo playbook (playbooks/demo.md): a throw-away project that delete_demo_project removes completely.
      demo?: boolean
      architectTrigger?: ArchitectOn
      architectAssignee?: string
      buildTrigger?: BuildOn
      logo?: boolean
      colors?: string
      // Demo projects are created in two steps: the first call returns a summary and this code.
      confirm?: string
    },
  ): Promise<string> {
    const u = this.user(email)
    if (u.role === 'client') throw new ToolError('Clients cannot create projects. Ask ' + brand.operator + ' to create one for you.')
    if (a.demo && u.role !== 'owner' && u.role !== 'admin') throw new ToolError('Only the ' + brand.operator + ' owner or an admin can create demo projects.')
    if (u.access && u.role !== 'owner' && u.role !== 'admin' && !(u.allProjects && atLeast(u.access, 'write')))
      throw new ToolError('Creating projects needs read & write access to the whole dashboard. Ask the owner.')
    // Triggers chosen up front are applied when the agents register the project.
    let triggers: ProjectTriggers | null = null
    if (a.architectTrigger || a.buildTrigger) {
      const assignee = a.architectAssignee?.trim()
      const parsed = projectTriggersSchema.safeParse({
        architect: { on: a.architectTrigger ?? 'on-active', ...(assignee && a.architectTrigger === 'on-assignment' ? { assignee } : {}) },
        build: { on: a.buildTrigger ?? 'after-architect' },
      })
      if (!parsed.success) throw new ToolError(`Those triggers are not valid: ${parsed.error.issues.map((i) => i.message).join('; ')}`)
      triggers = isDefaultTriggers(parsed.data) ? null : parsed.data
      if (triggers && a.tracker === 'gdrive') throw new ToolError('Google Drive projects only support the default triggers (Drive docs have no assignment or Active state).')
    }
    const owner = normEmail(a.owner?.trim() || this.d.cfg.ownerEmail)
    if (!EMAIL.test(owner)) throw new ToolError(`"${a.owner}" is not a valid email address for the project owner.`)
    const name = a.name.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,59}$/.test(name)) throw new ToolError('Project names are 2-60 letters, digits, spaces, dots, dashes or underscores.')
    const slug = slugify(name)
    // A create_project by this user that stopped part way is finished, not refused.
    const earlier = this.d.store.creation(name)
    const resuming = earlier && earlier.email === u.email ? earlier : undefined
    // Jira: work out where this project stands from Jira and the engine (any user can finish
    // it); stop with what the caller must do in Jira when the engine can't do it itself.
    const jira = a.tracker === 'gdrive' || a.tracker === 'ado' ? undefined : this.d.jira
    if (a.tracker === 'jira' && !jira) throw new ToolError('New projects on this install do not use Jira (TRACKER is not jira).')
    let plan: JiraPlan | null = null
    if (jira) {
      const r = await this.jiraPlan(jira, name, slug, a, earlier)
      if (typeof r === 'string') {
        this.d.store.audit(u.email, 'create_project', name, r.split('\n')[0]!.slice(0, 200))
        return r
      }
      plan = r
    }
    const existing = plan ? undefined : (await this.d.ado.listProjects()).find((p) => p.name.toLowerCase() === name.toLowerCase() || slugify(p.name) === slug)
    if (existing && !(resuming && (!resuming.projectId || resuming.projectId === existing.id))) {
      throw new ToolError(`A project named "${existing.name}" already exists. Use a different name.`)
    }
    if (!resuming && !plan && a.tracker !== 'gdrive' && this.d.deletedProjects) {
      const sameName = (p: { name: string }) => p.name.toLowerCase() === name.toLowerCase() || slugify(p.name) === slug
      const binned = (await this.d.deletedProjects().catch(() => [])).find(sameName)
      if (binned) {
        throw new ToolError(
          `A project named "${binned.name}" already exists in the Azure DevOps recycle bin (deleted projects stay there for 28 days). Use a different name.`,
        )
      }
    }

    // createRepo: false = no GitHub repo for now; the app lives in local git on the agents
    // box until a create_repo story connects it (src/story/createRepo.ts).
    const withRepo = a.createRepo !== false
    // tracker 'gdrive': stories are Google Docs in a Drive folder named after the project.
    const drive = a.tracker === 'gdrive'
    if (drive && !this.d.gdrive) throw new ToolError('Google Drive projects are not enabled on the agents service (Drive is not connected).')

    // A demo is only created after its summary was read back and confirmed: the first call
    // returns the summary and a code bound to exactly these details; the second creates it.
    if (a.demo) {
      const details = {
        name,
        description: a.description.trim(),
        stack: a.stack?.trim() || null,
        createRepo: withRepo,
        tracker: drive ? 'gdrive' : plan ? 'jira' : 'ado',
        triggers,
        logo: !!a.logo,
        colors: a.colors?.trim() || null,
        owner,
      }
      const key = `demo:${createHash('sha256').update(JSON.stringify(details)).digest('hex').slice(0, 40)}`
      if (!a.confirm) {
        const token = this.d.store.createConfirmation(u.email, 'create_demo_project', key)
        return [
          'Nothing has been created yet. Read this summary to the user, then ask: "Shall I create it?"',
          `- Name: ${name} (spelled: ${spellOut(name)})`,
          `- What it does: ${details.description}`,
          `- Stack: ${details.stack ?? 'React web app, Node middle tier, Postgres (the default)'}`,
          `- Code repo: ${withRepo ? `yes, ${this.d.repoUrlFor?.(slug) ?? `github.com/${this.d.cfg.githubOwner ?? '<owner>'}/${slug}`}` : 'no'}`,
          `- Stories in: ${drive ? 'Google Drive' : plan ? `Jira${plan.space ? ` (space ${plan.space.key})` : ''}` : 'Azure DevOps'}`,
          `- Triggers: ${describeTriggers(triggers ?? effectiveTriggers(null))}`,
          `- Logo: ${details.logo ? 'yes, the agents design one' : 'no'}; colors: ${details.colors ?? 'not specified'}`,
          `- Address: https://${slug}.${this.d.cfg.appsDomain}`,
          `- Flagged as a DEMO: "delete the demo project ${name}" removes it completely later.`,
          `Only after a clear yes, call create_project again with exactly the same values plus confirm="${token}" (valid for 10 minutes). If anything changes, call it again without confirm and read the new summary back.`,
        ].join('\n')
      }
      if (!this.d.store.useConfirmation(a.confirm, u.email, 'create_demo_project', key)) {
        throw new ToolError(
          'That confirmation does not match these details, or it expired. Nothing was created. Call create_project again without confirm, read the new summary back, and confirm.',
        )
      }
    }
    // Each step is recorded as it completes, so a failure part way can be finished later.
    const c: Creation = resuming ?? (plan && earlier?.projectId && earlier.projectId === plan.space?.id ? earlier : { email: u.email, at: Date.now() })
    const save = () => this.d.store.saveCreation(name, c)
    save()
    const stopped = (e: unknown, project?: TrackerProject): ToolError => {
      const made = [
        c.repoUrl ? `GitHub repo ${c.repoUrl}` : '',
        project ? `${drive ? 'Google Drive folder' : plan ? 'Jira space' : 'project'} "${project.name}"` : '',
        c.storyId ? `story #${c.storyId}` : '',
      ].filter(Boolean)
      return new ToolError(
        `Creating ${name} stopped part way: ${(e as Error).message.slice(0, 300)}. ` +
          (made.length ? `Made so far: ${made.join('; ')}. ` : 'Nothing was made. ') +
          'Call create_project again with the same name to finish it: it picks up where it stopped.',
      )
    }

    const projDesc = `${a.demo ? '[DEMO] ' : ''}${a.description}`.slice(0, 500)
    let jiraSpace: SpaceRef | null = null
    let marker: SpaceMarker | null = null
    const remark = async (m: Partial<SpaceMarker>) => {
      marker = { ...(marker ?? { engine: this.d.cfg.publicBaseUrl, slug, at: new Date().toISOString() }), ...m }
      await jira!.mark(jiraSpace!.key, marker)
    }
    if (plan) {
      try {
        jiraSpace = plan.space ?? (await jira!.create(name, projDesc))
        marker = plan.marker
        if (!marker) await remark({})
        if (!plan.space) {
          // Made by the engine (Jira admin token): still check Labels before going on.
          const chk = await jira!.check(jiraSpace.key)
          if (chk.missingLabels.length) return this.needsLabels(chk.space, chk.teamManaged, chk.missingLabels)
        }
      } catch (e) {
        throw stopped(e)
      }
      c.projectId = jiraSpace.id
      save()
    }
    let repoUrl: string | null
    if (c.repoUrl !== undefined) repoUrl = c.repoUrl
    else if (marker && (marker as SpaceMarker).repoUrl !== undefined) repoUrl = (marker as SpaceMarker).repoUrl ?? null
    else {
      try {
        repoUrl = withRepo ? await this.repoFor(slug, name, !!plan) : null
      } catch (e) {
        throw e instanceof ToolError ? e : stopped(e, jiraSpace ?? undefined)
      }
      c.repoUrl = repoUrl
      save()
    }
    if (plan && (marker as SpaceMarker | null)?.repoUrl !== repoUrl) await remark({ repoUrl }).catch(() => undefined)
    if (repoUrl && this.d.canPush && (await this.d.canPush(repoUrl).catch(() => null)) === false) {
      this.d.store.audit(u.email, 'create_project', name, `stopped: token cannot push to ${repoUrl}`)
      throw new ToolError(
        `Creating ${name} stopped: the GitHub token can't push to ${repoUrl} (the repo exists, but the token doesn't cover it). ` +
          `No story was created yet. Fix the token on GitHub (Settings > Developer settings > Fine-grained tokens): set Repository access to All repositories ` +
          `("Only select repositories" never covers repos created later), with Contents, Pull requests, Workflows and Administration read and write. ` +
          `The token's value doesn't change. Then call create_project again with the same values: it reuses that repo and finishes.`,
      )
    }
    let project: TrackerProject
    try {
      project = jiraSpace ?? existing ?? (drive ? await this.d.gdrive!.createProject(name, projDesc) : await this.d.ado.createProject(name, projDesc))
    } catch (e) {
      throw stopped(e)
    }
    c.projectId = project.id
    save()
    // Webhooks make the agents react at once. Without them the first story is still queued
    // directly (kickoff) and later stories are found by the reconcile poll, so a webhook
    // failure is reported, not fatal (unless nothing can queue the first story).
    const native = project.id.startsWith('jira:') ? 'Jira' : project.id.startsWith('gh:') ? 'GitHub Issues' : null
    let hookNote = ''
    let hookError: string | null = null
    if (this.d.cfg.manualStart && !drive) {
      hookNote = ' (no webhooks: stories start when you say "work on story <number>")'
    } else if (plan && !plan.jiraAdmin) {
      hookNote = ' (polling every 60s: webhooks need a Jira admin)'
    } else if (!drive) {
      try {
        await this.ensureWebhooks(project.id, !native)
      } catch (e) {
        if (!native && !this.d.kickoff) throw stopped(e, project)
        hookError = (e as Error).message.slice(0, 200)
        hookNote = ` (no webhook: ${hookError}; the agents poll for stories instead)`
      }
    }
    this.d.store.grant(u.email, project.id, u.email)
    this.d.store.recordCreator(project.id, project.name, u.email)
    this.d.store.setProjectMeta(project.id, {
      demo: !!a.demo,
      stack: a.stack?.trim() || null,
      pendingTriggers: triggers ? JSON.stringify(triggers) : null,
      createdRepoUrl: repoUrl,
    })
    const newClient = this.ensureClient(owner, u.email)
    this.d.store.setProjectOwner(project.id, owner, u.email)

    const desc = [
      `<p>${escapeHtml(a.description).replace(/\n/g, '<br/>')}</p>`,
      a.stack ? `<p><b>Stack:</b> ${escapeHtml(a.stack)}</p>` : '<p><b>Stack:</b> React web app, Node middle tier, Postgres.</p>',
      a.hosting ? `<p><b>Hosting:</b> ${escapeHtml(a.hosting)}</p>` : '',
      a.logo ? `<p><b>Logo:</b> design a simple, original SVG logo for ${escapeHtml(name)} and use it in the site header and as the favicon.</p>` : '',
      a.colors?.trim() ? `<p><b>Brand colors:</b> ${escapeHtml(a.colors.trim())}. Use them for the site theme.</p>` : '',
      a.demo ? '<p><i>This is a demo project: it is deleted completely when the demo is over.</i></p>' : '',
      repoUrl ? `<p><b>Repo:</b> ${escapeHtml(repoUrl)}</p>` : '<p><b>Repo:</b> none for now (local git only; use create_repo later).</p>',
      `<p><b>Project owner:</b> ${escapeHtml(owner)}</p>`,
      `<p><i>Requested by ${escapeHtml(u.email)} via Claude.</i></p>`,
    ].join('')
    let story = c.storyId ?? (marker as SpaceMarker | null)?.storyId
    if (story && plan && !c.storyId && !(await this.d.ado.getStory(story).catch(() => null))) story = undefined
    if (!story) {
      try {
        story = await this.createStoryIn(project.name, `Initialize ${name}`, desc, undefined, [...(withRepo ? [] : [NO_REPO_TAG]), ...(a.demo ? [DEMO_TAG] : [])])
      } catch (e) {
        throw stopped(e, project)
      }
      c.storyId = story
      save()
    }
    if (plan && (marker as SpaceMarker | null)?.storyId !== story) await remark({ storyId: story }).catch(() => undefined)
    // Queue the first story now rather than wait for its webhook.
    let kickNote = ''
    if (this.d.kickoff) {
      await this.d.kickoff(project.id, story).catch((e: Error) => {
        kickNote = `- Could not queue story #${story} directly (${e.message.slice(0, 160)}); it starts when its webhook or the poll picks it up.`
      })
    }
    // Prove the webhooks work: Azure DevOps' own Test, sent to the engine and received by it.
    const hookLines: string[] = []
    if (!drive && !native && !this.d.cfg.manualStart) {
      const url = `${this.d.cfg.publicBaseUrl}/webhook`
      const check = hookError
        ? { ok: false, lines: [`Registering the webhooks failed: ${hookError}`] }
        : this.d.webhooks
          ? await this.d.webhooks
              .test(project.id, url, this.webhookHeader())
              .catch((e: Error) => ({ ok: false, lines: [`The webhook test could not run: ${e.message.slice(0, 200)}`] }))
          : null
      if (check?.ok) hookLines.push('- Webhooks checked: Azure DevOps sent a test event and the agents received it')
      else if (check) {
        hookLines.push('- Webhook check FAILED:', ...check.lines.map((l) => `  ${l}`))
        hookLines.push('  The agents still start on this first story, and find later stories by polling (within a minute). Call test_webhooks to check again or repair them.')
      }
    }
    this.d.store.endCreation(name)
    this.d.store.audit(u.email, 'create_project', project.name, `${resuming ? 'finished' : 'created'}; owner ${owner}; story #${story}`)
    return [
      resuming ? `Finished creating ${name} (it had stopped part way):` : `Created ${name}:`,
      drive
        ? `- Google Drive folder "${project.name}"; each story is a Google Doc in it`
        : native
          ? `- ${native === 'Jira' ? 'Jira space' : `${native} project`} "${project.name}"${jiraSpace ? ` (${jiraSpace.key})` : ''}${hookNote || ` with webhooks to ${brand.product}`}`
          : `- Azure DevOps project "${project.name}"${hookNote || (hookLines.length ? '' : ` with webhooks to ${brand.product}`)}`,
      ...hookLines,
      repoUrl ? `- Private GitHub repo ${repoUrl}` : '- No GitHub repo (local git only on the agents box; ask for create_repo when you want one)',
      `- Story #${story} "Initialize ${name}" (Active, tagged autobuild${a.demo ? ' and demo' : ''})${this.d.kickoff && !kickNote ? ', queued for the agents' : ''}`,
      kickNote,
      a.demo ? '- Flagged as a DEMO: "delete the demo project" removes it completely' : '',
      triggers ? `- Triggers once it is set up: ${describeTriggers(triggers)}` : '',
      `- Project owner: ${owner}${newClient ? ' (registered now as a client)' : ''}`,
      `The agents will set it up and host it at https://${slug}.${this.d.cfg.appsDomain} when it is done.`,
      owner !== u.email
        ? `${owner} can use it from Claude: add the custom connector ${this.d.cfg.publicBaseUrl}/claude and sign in with Google or Microsoft as ${owner}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  }

  async deleteProject(email: string, query: string, confirm?: string): Promise<string> {
    const u = this.user(email)
    const pick = await this.resolve(email, query, 'mine', 'full')
    if (pick.kind === 'question') return pick.text
    const p = pick.project
    const creator = this.d.store.creatorOf(p.id)
    // Full access granted from the Access page also lets a person delete (granted levels only;
    // older grants keep the creator rule).
    const granted = this.d.store.projectAccess(u.email, p.id) === 'full' && (!!u.access || this.d.store.projectAccessRow(u.email, p.id) !== null)
    if (u.role !== 'owner' && creator !== u.email && !granted) throw new ToolError('Only the project creator, the owner or someone with full access can delete a project.')
    const isJira = p.id.startsWith('jira:') && !!this.d.jira
    if (!confirm) {
      const token = this.d.store.createConfirmation(u.email, 'delete_project', p.id)
      if (isJira) {
        return (
          `This will delete the Jira space "${p.name}" (its stories; Jira keeps it in the trash for 60 days) and remove it from ${brand.product}. ` +
          `If the agents' Jira account cannot delete spaces, the space is only removed from ${brand.product} and a space admin moves it to the trash. ` +
          `The GitHub repo and databases are NOT deleted. To confirm, call delete_project again with confirm="${token}" (valid for 10 minutes).`
        )
      }
      return (
        `This will delete the Azure DevOps project "${p.name}" (its boards and stories; Azure DevOps keeps it restorable for 28 days) ` +
        `and remove it from ${brand.product}. The GitHub repo and databases are NOT deleted. ` +
        `To confirm, call delete_project again with confirm="${token}" (valid for 10 minutes).`
      )
    }
    if (!this.d.store.useConfirmation(confirm, u.email, 'delete_project', p.id)) throw new ToolError('That confirmation is invalid or expired. Call delete_project again without confirm.')
    if (isJira) {
      const space = await this.d.jira!.find(p.id)
      let deleted = true
      try {
        await this.d.ado.deleteProject(p.id)
      } catch (e) {
        if (!(e instanceof TrackerError) || (e.status !== 403 && e.status !== 401)) throw e
        deleted = false
        if (space) await this.d.jira!.unmark(space.key).catch(() => undefined)
      }
      this.d.unregister(p.id)
      this.d.store.forgetProject(p.id)
      this.d.store.audit(u.email, 'delete_project', p.name, deleted ? 'deleted' : 'removed from the agents; Jira space kept (no permission)')
      return deleted
        ? `Deleted the Jira space "${p.name}" (it stays in Jira's trash for 60 days). The GitHub repo and databases were kept.`
        : `Removed "${p.name}" from ${brand.product}. The agents' Jira account may not delete Jira spaces, so the space itself is still there: a space admin can move it to the trash (Space settings > Move to trash); only a Jira admin can empty the trash, and Jira deletes trashed spaces after 60 days. The GitHub repo and databases were kept.`
    }
    await this.d.ado.deleteProject(p.id)
    this.d.unregister(p.id)
    this.d.store.forgetProject(p.id)
    this.d.store.audit(u.email, 'delete_project', p.name, 'deleted')
    return `Deleted the Azure DevOps project "${p.name}". The GitHub repo and databases were kept.`
  }

  // ---- demo projects ----------------------------------------------------------------------
  // Removes a project created as a demo completely: app, databases, folders, the GitHub repo
  // the engine created, the ADO project and the engine's records. Two steps, like delete_project.
  async deleteDemoProject(email: string, query: string, confirm?: string): Promise<string> {
    const u = this.requireRole(email, ['owner', 'admin'])
    const pick = await this.resolve(email, query, 'any', 'full')
    if (pick.kind === 'question') return pick.text
    const p = pick.project
    const meta = this.d.store.projectMeta(p.id)
    if (!meta?.demo) {
      throw new ToolError(`${p.name} is not a demo project, so nothing was deleted. Only projects created as demos can be deleted this way.`)
    }
    if (!this.d.demo) throw new ToolError('Deleting demo projects is not available on this server.')
    const busy = this.d.demo.running(p.id)
    if (busy.length) {
      throw new ToolError(`The agents are working on ${p.name} right now (${busy.map((id) => `#${id}`).join(', ')}). Stop that first (stop_story), then delete the demo.`)
    }
    const target: DemoTarget = { adoProjectId: p.id, name: p.name, createdRepoUrl: meta.createdRepoUrl }
    if (!confirm) {
      const lines = await this.d.demo.describe(target)
      const token = this.d.store.createConfirmation(u.email, 'delete_demo_project', p.id)
      return [
        `Deleting the demo project "${p.name}" removes:`,
        ...lines.map((l) => `- ${l}`),
        `To confirm, call delete_demo_project again with confirm="${token}" (valid for 10 minutes).`,
      ].join('\n')
    }
    if (!this.d.store.useConfirmation(confirm, u.email, 'delete_demo_project', p.id)) {
      throw new ToolError('That confirmation is invalid or expired. Call delete_demo_project again without confirm.')
    }
    const r = await this.d.demo.purge(target)
    this.d.store.audit(u.email, 'delete_demo_project', p.name, r.failed.length ? `partly: ${r.failed.length} step(s) failed` : 'deleted')
    return [
      r.failed.length ? `Deleted most of the demo project ${p.name}.` : `Deleted the demo project ${p.name}.`,
      ...r.done.map((l) => `- ${l}`),
      ...(r.failed.length ? ['Could not remove:', ...r.failed.map((l) => `- ${l}`)] : []),
    ].join('\n')
  }

  // ---- playbooks ----------------------------------------------------------------------------
  availablePlaybooks(email: string): Playbook[] {
    const u = this.d.store.activeUser(email)
    return u ? playbooksFor(this.d.playbooks?.() ?? [], u.role) : []
  }

  listPlaybooks(email: string): string {
    const u = this.user(email)
    const list = playbooksFor(this.d.playbooks?.() ?? [], u.role)
    if (!list.length) return 'There are no playbooks for you yet.'
    return list.map((p) => `- ${p.name}: ${p.title}. ${p.description}${p.triggers.length ? ` (say e.g. "${p.triggers[0]}")` : ''}`).join('\n')
  }

  getPlaybook(email: string, name: string): string {
    const u = this.user(email)
    const list = playbooksFor(this.d.playbooks?.() ?? [], u.role)
    const q = name.trim().toLowerCase()
    const hit = list.find((p) => p.name === q) ?? list.find((p) => p.name.includes(q) || p.title.toLowerCase().includes(q))
    if (!hit) return `There is no playbook called "${name}". Playbooks: ${list.map((p) => p.name).join(', ') || 'none'}.`
    this.d.store.audit(u.email, 'get_playbook', null, hit.name)
    return hit.body
  }

  async listStories(email: string, query: string, opts: { state?: string; text?: string } = {}): Promise<string> {
    const pick = await this.resolve(email, query)
    if (pick.kind === 'question') return pick.text
    const ids = (
      await this.d.ado.findStoryIds(pick.project.name, {
        kind: 'story',
        states: opts.state ? [opts.state] : undefined,
        titleContains: opts.text || undefined,
        newestFirst: true,
      })
    ).slice(0, 50)
    if (!ids.length) return `No matching stories in ${pick.project.name}.`
    const items = await this.d.ado.getStories(ids)
    return items
      .map((w) => {
        const agent = w.tags.filter((t) => t.toLowerCase().startsWith('agent:'))
        return `#${w.id} [${w.state}] ${w.title}${agent.length ? ` (${agent.join(', ')})` : ''}`
      })
      .join('\n')
  }

  async getStory(email: string, query: string, id: number): Promise<string> {
    const pick = await this.resolve(email, query)
    if (pick.kind === 'question') return pick.text
    const w = await this.d.ado.getStory(id)
    if (!w || w.project !== pick.project.name) return `Story #${id} was not found in ${pick.project.name}.`
    const tags = w.tags
    const desc = stripHtml(w.description)
    return [
      `#${w.id} ${w.title}`,
      `Type: ${w.type}; State: ${w.state}; Tags: ${tags.join(', ') || 'none'}`,
      `Agent status: ${agentStatus(tags)}`,
      '',
      desc.slice(0, 4000),
    ].join('\n')
  }

  async createStory(email: string, query: string, a: { title: string; description: string; acceptanceCriteria?: string }): Promise<string> {
    const u = this.user(email)
    const pick = await this.resolve(email, query, 'mine', 'write')
    if (pick.kind === 'question') return pick.text
    if (!a.title.trim()) throw new ToolError('A story needs a title.')
    const desc = `<p>${escapeHtml(a.description).replace(/\n/g, '<br/>')}</p><p><i>Requested by ${escapeHtml(u.email)} via Claude.</i></p>`
    const ac = a.acceptanceCriteria ? `<p>${escapeHtml(a.acceptanceCriteria).replace(/\n/g, '<br/>')}</p>` : undefined
    const t = this.triggersOf(pick.project.id)
    const how = newStoryFields(t)
    const demo = this.d.store.projectMeta(pick.project.id)?.demo ? [DEMO_TAG] : []
    const client = u.role === 'client'
    const id = await this.createStoryIn(pick.project.name, a.title.trim().slice(0, 250), desc, ac, [...demo, ...(client ? [TAGS.needsApproval] : [])], how)
    this.d.store.audit(u.email, 'create_story', pick.project.name, `#${id}${client ? ' (needs approval)' : ''}`)
    if (client) {
      await this.askApproval(u.email, pick.project.name, id, 'created')
      return `Created story #${id} in ${pick.project.name}: "${a.title.trim()}". ${brand.operator} reviews stories from clients before the agents start; you'll see it move once it's approved.`
    }
    const hint = nextStepHint(t)
    return `Created story #${id} in ${pick.project.name}: "${a.title.trim()}" (${how.state}${how.assign ? '' : ', unassigned'}, tagged autobuild). ${hint ?? 'The agents will pick it up.'}`
  }

  // Creates a story asking the agents to create the project's GitHub repo and move its
  // history there. If the project already has a repo, the agents just close the story.
  async createRepoStory(email: string, query: string): Promise<string> {
    const u = this.user(email)
    if (u.role === 'client') throw new ToolError('Clients cannot create repos. Ask ' + brand.operator + ' to do it for you.')
    const pick = await this.resolve(email, query, 'mine', 'write')
    if (pick.kind === 'question') return pick.text
    const desc =
      '<p>Create the private GitHub repo for this project and push its history to it. ' +
      'If the project already has a GitHub repo, there is nothing to do and this story is closed.</p>' +
      `<p><i>Requested by ${escapeHtml(u.email)} via Claude.</i></p>`
    const id = await this.createStoryIn(pick.project.name, 'Create GitHub repo', desc, undefined, [CREATE_REPO_TAG])
    this.d.store.audit(u.email, 'create_repo', pick.project.name, `#${id}`)
    return `Created story #${id} in ${pick.project.name}: "Create GitHub repo" (Active). The agents will create the repo and push the code, or close the story if the repo already exists.`
  }

  // `how` follows the project's triggers: unassigned when the architect waits for an
  // assignment, New when dev & QA wait for the story to be set Active.
  private async createStoryIn(
    projectName: string,
    title: string,
    descHtml: string,
    acHtml: string | undefined,
    extraTags: string[] = [],
    how: { assign: boolean; state: 'New' | 'Active' } = { assign: true, state: 'Active' },
  ): Promise<number> {
    const tags = [...STORY_TAGS.split(';').map((t) => t.trim()).filter(Boolean), ...extraTags]
    const { id } = await this.d.ado.createStory(projectName, {
      kind: 'story',
      title,
      description: descHtml,
      acceptance: acHtml,
      tags,
      assignee: how.assign && this.d.cfg.assignee ? this.d.cfg.assignee : undefined,
    })
    if (how.state === 'Active') await this.d.ado.update(id, { state: 'active' })
    await this.docSaved(id, 'created')
    return id
  }

  // A Google Drive story doc was written: tell the engine through its webhook, as ADO
  // does with a service hook. ADO stories need nothing here.
  private async docSaved(id: number, eventType: 'created' | 'updated'): Promise<void> {
    if (!isGdriveId(id) || !this.d.gdrive || !this.d.postGdriveHook) return
    const ref = this.d.gdrive.ref(id)
    if (ref) await this.d.postGdriveHook(ref, eventType)
  }

  // For a story doc written by hand in a Google Drive project folder: start the agents on it.
  async startStory(email: string, query: string, docId: string): Promise<string> {
    const u = this.user(email)
    const pick = await this.resolve(email, query, 'mine', 'write')
    if (pick.kind === 'question') return pick.text
    if (!this.d.gdrive || !pick.project.id.startsWith('gdrive:')) throw new ToolError(`${pick.project.name} is not a Google Drive project; its stories start from Azure DevOps.`)
    const id = docId.trim().replace(/^.*\/d\/([A-Za-z0-9_-]+).*$/, '$1') // accept a doc URL too
    const ref = await this.d.gdrive.adopt(pick.project.id.slice('gdrive:'.length), id).catch((e: Error) => {
      throw new ToolError(e.message)
    })
    await this.d.postGdriveHook?.(ref, 'updated')
    this.d.store.audit(u.email, 'start_story', pick.project.name, `#${ref.id} (${ref.fileName})`)
    return `Story #${ref.id} "${ref.fileName}" in ${pick.project.name} is queued for the agents.`
  }

  // ---- user administration -------------------------------------------------------------
  registerUser(email: string, target: string, role: 'member' | 'admin' | 'client' = 'member'): string {
    const caller = this.requireRole(email, ['owner', 'admin'])
    const t = normEmail(target)
    if (!EMAIL.test(t)) throw new ToolError('That is not a valid email address.')
    const existing = this.d.store.getUser(t)
    if (existing?.role === 'owner') throw new ToolError('The owner cannot be changed.')
    if ((role === 'admin' || existing?.role === 'admin') && caller.role !== 'owner') throw new ToolError('Only the owner can add or change admins.')
    this.d.store.upsertUser(t, role, caller.email)
    this.d.store.audit(caller.email, 'register_user', null, `${t} as ${role}`)
    return `${t} is registered as ${role}. They have no projects until you grant some (grant_project). They connect Claude to ${this.d.cfg.publicBaseUrl}/claude and sign in with Google or Microsoft as ${t}.`
  }

  removeUser(email: string, target: string): string {
    const caller = this.requireRole(email, ['owner', 'admin'])
    const t = this.d.store.getUser(target)
    if (!t || t.status !== 'active') return `${normEmail(target)} is not a registered user.`
    if (t.role === 'owner') throw new ToolError('The owner cannot be removed.')
    if (t.role === 'admin' && caller.role !== 'owner') throw new ToolError('Only the owner can remove an admin.')
    this.d.store.removeUser(t.email)
    this.d.store.audit(caller.email, 'remove_user', null, t.email)
    return `${t.email} was removed. Their next call will be refused.`
  }

  // Admins and the global owner manage any project; a project's owner manages its teammates.
  private async managedProject(email: string, query: string, what = 'change who has access to it'): Promise<{ caller: User; pick: ProjectPick }> {
    const caller = this.user(email)
    const isAdmin = caller.role === 'owner' || caller.role === 'admin'
    const pick = await this.resolve(email, query, isAdmin ? 'any' : 'mine', 'write')
    // Read & write or full access from the Access page covers project work, but never
    // granting others (only the owner does that).
    const grantedWrite =
      what !== 'change who has access to it' &&
      pick.kind === 'ok' &&
      caller.role !== 'client' &&
      (!!caller.access || this.d.store.projectAccessRow(caller.email, pick.project.id) !== null) &&
      atLeast(this.d.store.projectAccess(caller.email, pick.project.id), 'write')
    if (pick.kind === 'ok' && !isAdmin && !grantedWrite && this.d.store.projectRole(caller.email, pick.project.id) !== 'owner') {
      throw new ToolError(`Only the owner of ${pick.project.name} or a ${brand.operator} admin can ${what}.`)
    }
    return { caller, pick }
  }

  // Registers an unknown address as a client; returns true if it was new.
  private ensureClient(target: string, by: string): boolean {
    if (this.d.store.activeUser(target)) return false
    this.d.store.upsertUser(target, 'client', by)
    this.d.store.audit(by, 'register_user', null, `${normEmail(target)} as client`)
    return true
  }

  async grantProject(email: string, target: string, query: string): Promise<string> {
    const t = normEmail(target)
    if (!EMAIL.test(t)) throw new ToolError('That is not a valid email address.')
    const { caller, pick } = await this.managedProject(email, query)
    if (pick.kind === 'question') return pick.text
    const isAdmin = caller.role === 'owner' || caller.role === 'admin'
    if (!isAdmin && !this.d.store.activeUser(t) && this.d.store.getUser(t)) {
      throw new ToolError(`${t} was removed from ${brand.product}; only an admin can bring them back.`)
    }
    if (!this.d.store.activeUser(t) && isAdmin && caller.role !== 'owner' && this.d.store.getUser(t)?.role === 'admin') {
      throw new ToolError('Only the owner can restore an admin.')
    }
    const added = this.ensureClient(t, caller.email)
    this.d.store.grant(t, pick.project.id, caller.email)
    this.d.store.audit(caller.email, 'grant_project', pick.project.name, t)
    return `${t} now has access to ${pick.project.name}${added ? ' (registered as a client)' : ''}. They add the custom connector ${this.d.cfg.publicBaseUrl}/claude in Claude and sign in with Google or Microsoft as ${t}.`
  }

  async revokeProject(email: string, target: string, query: string): Promise<string> {
    const { caller, pick } = await this.managedProject(email, query)
    if (pick.kind === 'question') return pick.text
    const t = this.d.store.getUser(target)
    if (t?.role === 'owner') throw new ToolError('The ' + brand.operator + ' owner always has access to every project.')
    const isAdmin = caller.role === 'owner' || caller.role === 'admin'
    if (!isAdmin && this.d.store.projectRole(target, pick.project.id) === 'owner') throw new ToolError("You can't remove the project owner.")
    if (!isAdmin && t?.role === 'admin') throw new ToolError("You can't remove " + brand.operator + " admins from a project.")
    const removed = this.d.store.revoke(target, pick.project.id)
    this.d.store.audit(caller.email, 'revoke_project', pick.project.name, normEmail(target))
    return removed ? `${normEmail(target)} no longer has access to ${pick.project.name}.` : `${normEmail(target)} did not have access to ${pick.project.name}.`
  }

  async setProjectOwner(email: string, target: string, query: string): Promise<string> {
    const caller = this.requireRole(email, ['owner', 'admin'])
    const t = normEmail(target)
    if (!EMAIL.test(t)) throw new ToolError('That is not a valid email address.')
    const pick = await this.resolve(email, query, 'any')
    if (pick.kind === 'question') return pick.text
    const added = this.ensureClient(t, caller.email)
    this.d.store.setProjectOwner(pick.project.id, t, caller.email)
    this.d.store.audit(caller.email, 'set_project_owner', pick.project.name, t)
    return `${t} is now the owner of ${pick.project.name}${added ? ' (registered as a client)' : ''}.`
  }

  async listProjectMembers(email: string, query: string): Promise<string> {
    const pick = await this.resolve(email, query)
    if (pick.kind === 'question') return pick.text
    const rows = this.d.store.projectMembers(pick.project.id)
    const owner = rows.find((r) => r.role === 'owner')?.email ?? this.d.cfg.ownerEmail
    const others = rows.filter((r) => r.role !== 'owner')
    return [
      `${pick.project.name}`,
      `Owner: ${owner}`,
      `Team: ${others.map((r) => `${r.email}${r.userRole === 'client' ? '' : ` (${brand.operator} ${r.userRole})`}`).join(', ') || 'nobody else'}`,
      `${brand.operator} owner ${this.d.cfg.ownerEmail} has access to every project.`,
    ].join('\n')
  }

  // ---- triggers ---------------------------------------------------------------------------
  triggersOf(adoProjectId: string): ProjectTriggers {
    // Before the agents register a project, the triggers chosen at create_project apply.
    return effectiveTriggers(this.d.controls.triggers?.(adoProjectId) ?? this.d.store.projectMeta(adoProjectId)?.pendingTriggers ?? null)
  }

  async getProjectTriggers(email: string, query: string): Promise<string> {
    this.user(email)
    const pick = await this.resolve(email, query)
    if (pick.kind === 'question') return pick.text
    return `${pick.project.name}: ${describeTriggers(this.triggersOf(pick.project.id))}`
  }

  // Changes what starts the architect and the dev/QA agents on one project. Only the
  // The owner, admins and the project's owner may do this.
  async setProjectTriggers(
    email: string,
    query: string,
    a: { architect?: ArchitectOn; assignee?: string | null; build?: BuildOn },
  ): Promise<string> {
    const { caller, pick } = await this.managedProject(email, query, 'change its agent triggers')
    if (pick.kind === 'question') return pick.text
    if (!this.d.controls.setTriggers) throw new ToolError('Triggers cannot be changed on this server.')
    const cur = this.triggersOf(pick.project.id)
    const architectOn = a.architect ?? cur.architect.on
    // A new architect choice without an assignee clears the old one; "assignee" alone keeps the choice.
    const assignee = (a.assignee !== undefined ? (a.assignee ?? '') : a.architect && a.architect !== cur.architect.on ? undefined : cur.architect.assignee)?.trim()
    const parsed = projectTriggersSchema.safeParse({
      architect: { on: architectOn, ...(assignee ? { assignee } : {}) },
      build: { on: a.build ?? cur.build.on },
    })
    if (!parsed.success) throw new ToolError(`Those triggers are not valid: ${parsed.error.issues.map((i) => i.message).join('; ')}`)
    const next = parsed.data
    if (next.architect.on === 'on-save' && next.architect.assignee) delete next.architect.assignee
    if (pick.project.id.startsWith('gdrive:') && !isDefaultTriggers(next)) {
      throw new ToolError(`${pick.project.name} keeps its stories in Google Drive, which has no assignment or Active state; only the default triggers work there.`)
    }
    if (!this.d.controls.setTriggers(pick.project.id, JSON.stringify(next))) {
      throw new ToolError(`${pick.project.name} hasn't been set up by the agents yet, so it has no triggers to change.`)
    }
    const text = describeTriggers(next)
    this.d.store.audit(caller.email, 'set_project_triggers', pick.project.name, text)
    const planned = this.d.controls.stories(pick.project.id).filter((s) => s.status === 'planned').length
    const note =
      planned && next.build.on === 'after-architect'
        ? ` ${planned} planned ${planned === 1 ? 'story is' : 'stories are'} still waiting: set ${planned === 1 ? 'it' : 'them'} Active (or retry) to start dev & QA.`
        : ''
    return `Updated ${pick.project.name}. ${text}${note}`
  }

  // ---- agent controls ----------------------------------------------------------------------
  async pauseProject(email: string, query: string, paused: boolean): Promise<string> {
    const u = this.user(email)
    const pick = await this.resolve(email, query, 'mine', 'write')
    if (pick.kind === 'question') return pick.text
    this.d.controls.setPaused(pick.project.id, paused)
    this.d.store.audit(u.email, paused ? 'pause_project' : 'resume_project', pick.project.name, 'ok')
    return paused
      ? `Paused the agents on ${pick.project.name}. New work waits until you resume; a step already running finishes first. To stop one story now, use stop_story.`
      : `Resumed the agents on ${pick.project.name}. Waiting work starts now.`
  }

  pauseAll(email: string, paused: boolean): string {
    const u = this.requireRole(email, ['owner', 'admin'])
    this.d.controls.setAllPaused(paused)
    this.d.store.audit(u.email, paused ? 'pause_all' : 'resume_all', null, 'ok')
    return paused ? 'Paused the agents on every project. A step already running finishes first.' : 'Resumed the agents on every project.'
  }

  // "Work on / execute / start / continue developing story N": runs the story through the
  // orchestrator now, whatever the triggers (and on a manual-start install, the only way a
  // story begins). The orchestrator sends it to the architect or the developers, from where
  // the story stands. `story` is a number, or the tracker's key (Jira "MEATA-1").
  async workOnStory(email: string, story: string, project?: string): Promise<string> {
    const u = this.user(email)
    const ref = story.trim().replace(/^#/, '')
    const wi = /^\d+$/.test(ref) ? await this.d.ado.getStory(Number(ref)) : ((await this.d.ado.findStory?.(ref)) ?? null)
    if (!wi) return `Story ${story} was not found${project ? ` in ${project}` : ''}. Give its number (or its key, e.g. MEATA-1) and the project.`
    const r = await this.storyIn(email, project ?? wi.project, wi.id, 'write')
    if ('text' in r) return r.text
    const tags = r.wi.tags
    const has = (t: string) => tags.some((x) => x.toLowerCase() === t)
    if (has(TAGS.shipped)) return `Story #${wi.id} "${wi.title}" already shipped. Create a new story for more changes.`
    if (r.wi.kind !== 'story') return `#${wi.id} is a ${r.wi.type}, not a story; the agents work on stories.`
    const clear = [TAGS.stop, TAGS.blocked, TAGS.needsInfo].filter(has)
    const hold = u.role === 'client' ? [TAGS.needsApproval] : []
    await changeTags(this.d.ado, wi.id, [...(has('autobuild') ? [] : ['autobuild']), TAGS.start, ...hold], clear)
    await this.docSaved(wi.id, 'updated')
    this.d.store.audit(u.email, 'work_on_story', r.project.name, `#${wi.id}${clear.length ? ` cleared ${clear.join(', ')}` : ''}${hold.length ? ' (needs approval)' : ''}`)
    if (hold.length) {
      await this.askApproval(u.email, r.project.name, wi.id, 'asked to start')
      return `Story #${wi.id} will start once ${brand.operator} approves it.`
    }
    let queued = true
    if (this.d.kickoff) await this.d.kickoff(r.project.id, wi.id).catch(() => (queued = false))
    const stage = has(TAGS.qa) ? 'QA' : has(TAGS.building) || has(TAGS.architected) ? 'the developers' : 'the architect'
    const paused = this.d.controls.isPaused(r.project.id) || this.d.controls.isAllPaused()
    return [
      `Story #${wi.id} "${wi.title}" in ${r.project.name} ${queued ? 'is queued for the orchestrator' : 'is tagged to start; it runs when the engine next picks it up'}: it goes to ${stage} next.`,
      clear.length ? `Cleared ${clear.join(', ')}. If it was waiting for answers, add them with answer_story.` : '',
      paused ? 'The agents are paused, so it waits until you resume them.' : '',
      'Follow it with get_story or project_status, or on the dashboard.',
    ]
      .filter(Boolean)
      .join(' ')
  }

  private async storyIn(email: string, query: string, id: number, need?: Access): Promise<{ text: string } | { project: TrackerProject; wi: Story }> {
    const pick = await this.resolve(email, query, 'mine', need)
    if (pick.kind === 'question') return { text: pick.text }
    const w = await this.d.ado.getStory(id)
    if (!w || w.project !== pick.project.name) return { text: `Story #${id} was not found in ${pick.project.name}.` }
    return { project: pick.project, wi: w }
  }

  async stopStory(email: string, query: string, id: number): Promise<string> {
    const u = this.user(email)
    const r = await this.storyIn(email, query, id, 'write')
    if ('text' in r) return r.text
    await changeTags(this.d.ado, id, [TAGS.stop])
    this.d.store.audit(u.email, 'stop_story', r.project.name, `#${id}`)
    return `Stopped story #${id} in ${r.project.name} (tagged agent:stop). The agents stop at their next step and won't touch it again until you retry it.`
  }

  async retryStory(email: string, query: string, id: number): Promise<string> {
    const u = this.user(email)
    const r = await this.storyIn(email, query, id, 'write')
    if ('text' in r) return r.text
    const tags = r.wi.tags
    const clear = [TAGS.stop, TAGS.blocked, TAGS.needsInfo].filter((t) => tags.some((x) => x.toLowerCase() === t))
    if (tags.some((x) => x.toLowerCase() === TAGS.shipped)) return `Story #${id} already shipped. Create a new story for more changes.`
    if (!clear.length) return `Story #${id} is not stopped or blocked; its status is: ${agentStatus(tags)}.`
    const hold = u.role === 'client' ? [TAGS.needsApproval] : []
    await changeTags(this.d.ado, id, [...(tags.some((x) => x.toLowerCase() === 'autobuild') ? [] : ['autobuild']), ...hold], clear)
    await this.docSaved(id, 'updated')
    this.d.store.audit(u.email, 'retry_story', r.project.name, `#${id} cleared ${clear.join(', ')}${hold.length ? ' (needs approval)' : ''}`)
    if (hold.length) {
      await this.askApproval(u.email, r.project.name, id, 'asked to rerun')
      return `Story #${id} will run again once ${brand.operator} approves it.`
    }
    const paused = this.d.controls.isPaused(r.project.id) || this.d.controls.isAllPaused()
    return `Story #${id} will be picked up again (removed ${clear.join(', ')}).${paused ? ' The agents are paused, so it waits until you resume them.' : ''} If it was waiting for answers, add them first with answer_story.`
  }

  // The portal's "Update and rerun": optionally appends text to the story, then clears
  // agent:stop / agent:blocked / agent:needs-info so the agents pick it up again.
  async updateAndRetry(email: string, query: string, id: number, text?: string): Promise<string> {
    const u = this.user(email)
    const r = await this.storyIn(email, query, id, 'write')
    if ('text' in r) throw new ToolError(r.text)
    const tags = r.wi.tags
    if (tags.some((x) => x.toLowerCase() === TAGS.shipped)) throw new ToolError(`Story #${id} already shipped. Create a new story for more changes.`)
    if (text?.trim()) {
      const desc = r.wi.description
      const added = `<p><b>Added by ${escapeHtml(u.email)} via the portal (${new Date().toISOString().slice(0, 10)}):</b><br/>${escapeHtml(text.trim().slice(0, 20_000)).replace(/\n/g, '<br/>')}</p>`
      await this.d.ado.update(id, { description: desc + added })
    }
    const clear = [TAGS.stop, TAGS.blocked, TAGS.needsInfo].filter((t) => tags.some((x) => x.toLowerCase() === t))
    const hold = u.role === 'client' && (clear.length || text?.trim()) ? [TAGS.needsApproval] : []
    const add = [...(tags.some((x) => x.toLowerCase() === 'autobuild') ? [] : ['autobuild']), ...hold]
    if (clear.length || add.length) await changeTags(this.d.ado, id, add, clear)
    if (hold.length) await this.askApproval(u.email, r.project.name, id, text?.trim() ? 'updated' : 'asked to rerun')
    if (clear.length || text?.trim()) await this.docSaved(id, 'updated')
    this.d.store.audit(u.email, 'portal_retry', r.project.name, `#${id}${text?.trim() ? ' with update' : ''}${clear.length ? ` cleared ${clear.join(', ')}` : ''}`)
    const paused = this.d.controls.isPaused(r.project.id) || this.d.controls.isAllPaused()
    if (hold.length) return `${text?.trim() ? `Added that to story #${id}. ` : ''}${brand.operator} reviews client changes before the agents ${clear.length ? 'run it again' : 'continue'}.`
    if (!clear.length) return text?.trim() ? `Added that to story #${id}.` : `Story #${id} is not stopped or blocked; nothing to rerun.`
    return `Story #${id} will run again${text?.trim() ? ' with your update' : ''}.${paused ? ' The agents are paused, so it waits until you resume them.' : ''}`
  }

  // For people without Azure DevOps access (clients): add details or answers to a story,
  // then let the agents pick it up again if it was waiting or blocked.
  async answerStory(email: string, query: string, id: number, text: string): Promise<string> {
    const u = this.user(email)
    if (!text.trim()) throw new ToolError('Say what to add to the story.')
    const r = await this.storyIn(email, query, id, 'write')
    if ('text' in r) return r.text
    const tags = r.wi.tags
    if (tags.some((x) => x.toLowerCase() === TAGS.shipped)) return `Story #${id} already shipped. Create a new story for more changes.`
    const desc = r.wi.description
    const added = `<p><b>Added by ${escapeHtml(u.email)} via Claude (${new Date().toISOString().slice(0, 10)}):</b><br/>${escapeHtml(text.trim()).replace(/\n/g, '<br/>')}</p>`
    await this.d.ado.update(id, { description: desc + added })
    const clear = [TAGS.needsInfo, TAGS.blocked].filter((t) => tags.some((x) => x.toLowerCase() === t))
    // Text from a client reaches the agents only after the owner or an admin approves it.
    const hold = u.role === 'client' ? [TAGS.needsApproval] : []
    if (clear.length || hold.length) await changeTags(this.d.ado, id, hold, clear)
    await this.docSaved(id, 'updated')
    this.d.store.audit(u.email, 'answer_story', r.project.name, `#${id}${clear.length ? ` cleared ${clear.join(', ')}` : ''}${hold.length ? ' (needs approval)' : ''}`)
    if (hold.length) {
      await this.askApproval(u.email, r.project.name, id, 'added details to')
      return `Added that to story #${id}. ${brand.operator} reviews client changes before the agents continue.`
    }
    return clear.length
      ? `Added that to story #${id}; the agents will pick it up again.`
      : `Added that to story #${id}.${tags.some((x) => x.toLowerCase() === TAGS.stop) ? ' It is stopped; use retry_story to restart it.' : ''}`
  }

  // Lets the agents work on a story a client created or changed (removes agent:needs-approval).
  // The owner, admins and the project's owner may; never a client.
  async approveStory(email: string, query: string, id: number): Promise<string> {
    const { caller, pick } = await this.managedProject(email, query, 'approve its stories')
    if (pick.kind === 'question') return pick.text
    if (caller.role === 'client') throw new ToolError(`Only ${brand.operator} staff can approve stories.`)
    const wi = await this.d.ado.getStory(id)
    if (!wi || (wi.project && wi.project !== pick.project.name && !pick.project.id.startsWith('gdrive:'))) return `Story #${id} is not in ${pick.project.name}.`
    if (!wi.tags.some((x) => x.toLowerCase() === TAGS.needsApproval)) return `Story #${id} is not waiting for approval; its status is: ${agentStatus(wi.tags)}.`
    await changeTags(this.d.ado, id, [], [TAGS.needsApproval])
    await this.docSaved(id, 'updated')
    this.d.store.audit(caller.email, 'approve_story', pick.project.name, `#${id}`)
    const paused = this.d.controls.isPaused(pick.project.id) || this.d.controls.isAllPaused()
    return `Approved story #${id} in ${pick.project.name}; the agents will pick it up.${paused ? ' The agents are paused, so it waits until you resume them.' : ''}`
  }

  private async askApproval(by: string, projectName: string, id: number, what: string): Promise<void> {
    await this.d.notify?.(
      `${projectName} #${id} needs your approval`,
      `${by} (client) ${what} story #${id} in ${projectName}. The agents won't work on it until you approve it: read the story, then ask Claude to approve_story ${id} in ${projectName}.`,
    ).catch(() => undefined)
  }

  async projectStatus(email: string, query: string): Promise<string> {
    const u = this.user(email)
    const pick = await this.resolve(email, query)
    if (pick.kind === 'question') return pick.text
    const p = pick.project
    const reg = this.d.controls.project(p.id)
    const paused = this.d.controls.isPaused(p.id)
    const all = this.d.controls.isAllPaused()
    const isStaff = u.role !== 'client'
    const lines = [
      `${p.name}: ${reg ? (reg.status === 'active' ? 'set up' : reg.status) : 'not set up by the agents yet'}${reg ? `, https://${reg.slug}.${this.d.cfg.appsDomain}` : ''}`,
      `Agents: ${paused ? 'paused for this project' : all ? 'paused everywhere' : 'running'}`,
      `Triggers: ${describeTriggers(this.triggersOf(p.id))}`,
    ]
    const env = this.d.controls.environments?.(p.id)
    const when = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    if (env?.staging) lines.push(`Staging: ${env.staging.sha.slice(0, 8)} (${when(env.staging.at)})${env.staging.url ? `, ${env.staging.url}` : ''}`)
    if (env?.staging || env?.production) {
      lines.push(
        env.production
          ? `Production: ${env.production.sha.slice(0, 8)} (promoted ${when(env.production.at)}${env.production.by ? ` by ${env.production.by}` : ''})${env.production.url ? `, ${env.production.url}` : ''}`
          : 'Production: nothing promoted yet (promote_to_production)',
      )
      if (env.staging && env.production && !env.production.sha.startsWith(env.staging.sha.slice(0, 7))) lines.push('Staging has changes that are not in production yet.')
    }
    const stories = this.d.controls.stories(p.id).slice(0, 10)
    if (stories.length) {
      lines.push('Recent stories:')
      for (const s of stories) {
        lines.push(`- #${s.workItemId} ${s.status}, updated ${new Date(s.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC${isStaff ? `, cost $${s.costUsd.toFixed(2)}` : ''}`)
      }
    } else lines.push('No stories worked on yet.')
    return lines.join('\n')
  }

  // Checks a project's Azure DevOps webhooks end to end, re-adding any that are missing.
  async testWebhooks(email: string, query: string): Promise<string> {
    const { caller, pick } = await this.managedProject(email, query, 'check its webhooks')
    if (pick.kind === 'question') return pick.text
    const id = pick.project.id
    if (isGdriveProjectId(id) || id.startsWith('jira:') || id.startsWith('gh:')) {
      return `${pick.project.name} is not an Azure DevOps project; only Azure DevOps webhooks can be tested here.`
    }
    if (!this.d.webhooks) throw new ToolError('Webhook checks are not available on this server.')
    const out: string[] = [`Webhooks for ${pick.project.name}:`]
    try {
      const added = await this.ensureWebhooks(id, true)
      if (added.length) out.push(`Re-added missing webhooks: ${added.join(', ')}.`)
    } catch (e) {
      out.push(`Could not add the missing webhooks: ${(e as Error).message.slice(0, 200)}`)
    }
    const r = await this.d.webhooks.test(id, `${this.d.cfg.publicBaseUrl}/webhook`, this.webhookHeader())
    out.push(...r.lines)
    this.d.store.audit(caller.email, 'test_webhooks', pick.project.name, r.ok ? 'ok' : 'failed')
    return out.join('\n')
  }

  private webhookHeader(): string {
    return `X-Webhook-Secret:${this.d.cfg.webhookSecret}`
  }

  // Registers the work item webhooks a project lacks (both when they cannot be listed),
  // retrying Azure DevOps' passing errors. Returns the events it added.
  // ---- Jira spaces (create_project on Jira) ----------------------------------------
  // Where a Jira project stands, from Jira and the engine. A string = stop and return it to
  // the caller (what to do in Jira, or the project's state); a plan = go on and create.
  private async jiraPlan(
    jira: JiraSpaces,
    name: string,
    slug: string,
    a: { jiraSpaceKey?: string; convert?: boolean; retry?: boolean },
    earlier?: Creation,
  ): Promise<string | JiraPlan> {
    const acct = await jira.account()
    const who = `${acct.name} (${acct.email})`
    const key = a.jiraSpaceKey?.trim()
    const space = key ? await jira.find(key) : await jira.find(name)
    if (!space) {
      if (key) return this.needsTokenAdmin(key, who, `The agents' Jira account ${who} cannot see a space with key ${key}.`)
      if (await jira.isJiraAdmin()) return { space: null, marker: null, jiraAdmin: true }
      const suggested = await jira.suggestKey(name)
      if (!earlier?.projectId) this.d.store.saveCreation(name, { ...(earlier ?? { email: '', at: Date.now() }), awaitingSpace: true })
      return [
        'NEEDS_JIRA_SPACE: nothing was created yet.',
        `The Jira space "${name}" does not exist, and the agents' Jira account cannot create spaces (that needs a Jira admin).`,
        'Follow get_playbook("jira-space") to create it in the browser with Claude in Chrome:',
        `- Name: exactly "${name}"`,
        `- Key: ${suggested} (suggested; use the key Jira shows if it differs)`,
        '- Template: Kanban, team-managed',
        `- Add the agents' Jira account ${who} to the space as an Administrator`,
        `If Jira says the name is already taken, the space exists but ${who} cannot see it: add ${who} to that space as an Administrator instead.`,
        `Then call create_project again with exactly the same arguments plus jiraSpaceKey="<the space key>".`,
      ].join('\n')
    }
    if (space.name.toLowerCase() !== name.toLowerCase()) {
      return `Jira space ${space.key} is named "${space.name}", not "${name}". Nothing was changed. Call create_project with name "${space.name}" to use that space, or pick the right key.`
    }
    let chk = await jira.check(space.key)
    const reg = this.d.controls.project(space.id)
    const engine = this.d.cfg.publicBaseUrl
    if (chk.marker && chk.marker.engine !== engine && !reg) {
      return `Jira space "${space.name}" (${space.key}) is marked as set up by another agentic system (${chk.marker.engine}). Nothing was changed. Use a different name, or remove it from that system first.`
    }
    const ours = !!chk.marker || !!reg || (!!earlier?.projectId && earlier.projectId === space.id) || (!!earlier?.awaitingSpace && !earlier.projectId)
    if (!ours && !a.convert) {
      return [
        'NEEDS_CONVERSION: nothing was changed.',
        `The Jira space "${space.name}" (${space.key}) already exists and appears to have been set up outside of ${brand.product}.`,
        'Ask the user: "Should this space be converted to an agentic project? The agents will then work its stories tagged autobuild."',
        `If they say yes, call create_project again with exactly the same arguments plus jiraSpaceKey="${space.key}" and convert=true. If not, use a different project name.`,
      ].join('\n')
    }
    if (!chk.tokenAdmin) {
      if (await jira.makeTokenAdmin(space.key)) chk = await jira.check(space.key)
      if (!chk.tokenAdmin) return this.needsTokenAdmin(space.key, who, `The agents' Jira account ${who} is not an Administrator of the space "${space.name}" (${space.key}).`)
    }
    if (chk.missingLabels.length) return this.needsLabels(chk.space, chk.teamManaged, chk.missingLabels)
    // Projects set up before spaces were marked: mark them now.
    if (reg && !chk.marker) await jira.mark(space.key, { engine, slug: reg.slug, at: new Date().toISOString() }).catch(() => undefined)
    if (reg) {
      const sid = reg.bootstrapStoryId ?? null
      if (reg.status === 'active') return `EXISTS_READY: ${space.name} already exists and is ready for development (Jira space ${space.key}). Add stories with create_story.`
      if (reg.status === 'failed') {
        if (!a.retry || !sid) {
          return [
            `BOOTSTRAP_FAILED: setting up ${space.name} failed${sid ? ` (story #${sid})` : ''}.`,
            `Error: ${(reg.lastError ?? 'unknown').slice(0, 400)}`,
            'Tell the user, then ask them to type "retry" when they are ready (after fixing the cause if it needs them).',
            'On "retry", call create_project again with exactly the same arguments plus retry=true.',
          ].join('\n')
        }
        await changeTags(this.d.ado, sid, ['autobuild'], [TAGS.stop, TAGS.blocked, TAGS.needsInfo])
        await this.d.kickoff?.(space.id, sid).catch(() => undefined)
        return `Retrying the setup of ${space.name}: story #${sid} is queued for the agents again. Check progress with project_status.`
      }
      const st = sid ? await this.d.ado.getStory(sid).catch(() => null) : null
      return `IN_PROGRESS: ${space.name} is being set up by the agents${sid ? ` (story #${sid}${st ? `: ${agentStatus(st.tags)}` : ''})` : ''}. Check progress with project_status.`
    }
    // Created, waiting for the agents to pick up its first story.
    const first = chk.marker?.storyId
    if (first && (await this.d.ado.getStory(first).catch(() => null))) {
      await this.d.kickoff?.(space.id, first).catch(() => undefined)
      return `IN_PROGRESS: ${space.name} is created (Jira space ${space.key}); story #${first} is queued for the agents to set it up. Check progress with project_status.`
    }
    return { space, marker: chk.marker, jiraAdmin: await jira.isJiraAdmin() }
  }

  private needsTokenAdmin(key: string, who: string, why: string): string {
    return [
      'NEEDS_TOKEN_ADMIN: nothing was changed.',
      why,
      'The agents need it as a space Administrator to create stories and set their labels.',
      `Follow get_playbook("jira-space") (step "Add the agents' account"): in space ${key}, Space settings > Access > Add people: ${who}, role Administrator.`,
      'Then call create_project again with exactly the same arguments.',
    ].join('\n')
  }

  private needsLabels(space: SpaceRef, teamManaged: boolean, types: string[]): string {
    return [
      `NEEDS_LABELS: the space "${space.name}" (${space.key}) has no Labels field on: ${types.join(', ')}.`,
      'The agents start on stories tagged autobuild, and tags are Jira labels, so these work types must have Labels.',
      'Ask the user whether to fix it now. If yes:',
      teamManaged
        ? `- Follow get_playbook("jira-space") (step "Labels"): in space ${space.key}, Space settings > Work types > each of ${types.join(', ')} > drag Labels into the fields > Save.`
        : `- This is a company-managed space: a Jira admin must add the Labels field to the Create and Edit screens of ${types.join(', ')} for space ${space.key}.`,
      'Then call create_project again with exactly the same arguments.',
    ].join('\n')
  }

  // The repo for a new project: an existing one with this name is reused when the agents
  // made it (an earlier create_project that stopped part way), otherwise refused.
  private async repoFor(slug: string, name: string, reuse: boolean): Promise<string> {
    const desc = `${name}, built by ${brand.product}`
    if (reuse && this.d.repoDescription) {
      const found = await this.d.repoDescription(slug)
      if (found !== null) {
        const url = this.d.repoUrlFor?.(slug) ?? slug
        if (found.includes(`built by ${brand.product}`)) return url
        throw new ToolError(`A repo ${url} already exists and was not made by ${brand.product}. Nothing more was created; use a different project name or remove that repo.`)
      }
    }
    return this.d.createRepo(slug, desc)
  }

  private async ensureWebhooks(projectId: string, canList: boolean): Promise<string[]> {
    const url = `${this.d.cfg.publicBaseUrl}/webhook`
    const have = canList && this.d.webhooks ? await this.retry(() => this.d.webhooks!.list(projectId)).catch(() => []) : []
    const added: string[] = []
    for (const ev of ['created', 'updated'] as const) {
      if (have.some((h) => h.eventType === `workitem.${ev}` && h.url === url)) continue
      await this.retry(() => this.d.ado.registerWebhook(projectId, ev, url, this.webhookHeader()))
      added.push(`workitem.${ev}`)
    }
    return added
  }

  // Retries what fails with a server error (5xx, 429) or no answer: 3 more tries over ~17s.
  private async retry<T>(fn: () => Promise<T>): Promise<T> {
    const waits = [2000, 5000, 10000]
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    for (let i = 0; ; i++) {
      try {
        return await fn()
      } catch (e) {
        const status = (e as { status?: unknown }).status
        const passing = typeof status !== 'number' || status >= 500 || status === 429
        if (!passing || i >= waits.length) throw e
        await sleep(waits[i]!)
      }
    }
  }

  // Staging -> production: the owner, admins and the project's owner.
  async promoteToProduction(email: string, query: string, sha?: string): Promise<string> {
    const { caller, pick } = await this.managedProject(email, query, 'promote it to production')
    if (pick.kind === 'question') return pick.text
    if (!this.d.promote) throw new ToolError('Promoting to production is not available on this server.')
    if (!this.d.controls.project(pick.project.id)) return `${pick.project.name} is not set up by the agents yet.`
    const r = await this.d.promote(pick.project.id, { sha, by: caller.email })
    this.d.store.audit(caller.email, 'promote_to_production', pick.project.name, `${sha ?? 'staged'}: ${r.ok ? 'ok' : 'failed'}`)
    return r.message
  }

  async listUsers(email: string): Promise<string> {
    this.requireRole(email, ['owner', 'admin'])
    const names = new Map((await this.d.ado.listProjects()).map((p) => [p.id, p.name]))
    return this.d.store
      .listUsers()
      .map((u) => `- ${u.email} (${u.role})${u.role === 'owner' ? ': all projects' : `: ${u.projects.map((id) => names.get(id) ?? id).join(', ') || 'no projects'}`}`)
      .join('\n')
  }
}

export function agentStatus(tags: string[]): string {
  const has = (t: string) => tags.some((x) => x.toLowerCase() === t)
  if (has(TAGS.stop)) return 'stopped (agent:stop)'
  if (has(TAGS.needsApproval)) return 'waiting for approval by ' + brand.operator
  if (has(TAGS.shipped)) return 'shipped'
  if (has(TAGS.blocked)) return 'blocked: see the latest comment on the story'
  if (has(TAGS.needsInfo)) return 'waiting for answers: see the latest comment'
  if (has(TAGS.qa)) return 'testing'
  if (has(TAGS.building)) return 'building'
  if (has(TAGS.architected)) return 'planned (architected)'
  if (has('autobuild')) return 'queued for the agents'
  return 'not tagged autobuild (agents ignore it)'
}
