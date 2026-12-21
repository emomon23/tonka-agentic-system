import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseProjectConfig, PROJECT_CONFIG_PATH } from '../project/config.js'
import type { Tracker } from '../tracker/types.js'
import { isPaused, isProjectPaused, rememberTitle, titlesFor } from '../queue/db.js'
import { PAUSED_OUTCOME } from '../queue/events.js'
import type { Registry } from '../router/registry.js'
import type { StepLog } from '../steps.js'
import { describeArchitect, describeBuild, effectiveTriggers, type ProjectTriggers } from '../project/triggers.js'
import { brand } from '../brand.js'
import { parseLinks, type ProjectLink } from '../project/settings.js'
import type { Visibility } from '../hosting/client.js'
import { visibilityOfRow } from '../hosting/siteAccess.js'
import { stageTimes, type Stage, type StoryMetrics } from '../story/metrics.js'

// Read model for the portal: stories (and project setups) with their step timeline,
// costs, errors, deploy result and queue position, limited to the projects a person can see.

export type PortalStatus = 'queued' | 'held' | 'running' | 'interrupted' | 'waiting' | 'planned' | 'needs-info' | 'blocked' | 'deploy-failed' | 'shipped' | 'pr-open' | 'split'

export interface PortalStory {
  projectId: string
  project: string
  kind: 'story' | 'setup'
  workItemId: number
  title: string
  status: PortalStatus
  // The step running right now (only while the worker is on this story).
  current: string | null
  // The last step that finished.
  lastStep: string | null
  createdAt: string | null
  startedAt: string | null
  updatedAt: number
  costUsd: number | null
  error: string | null
  deploy: { conclusion: string; url?: string; sha?: string } | null
  prUrl: string | null
  mergeSha: string | null
  appUrl: string | null
  branch: string | null
  fixRounds: number
  commits: string[]
  steps: StepLog[]
  summaries: Record<string, string>
  waiting: number // queued events for this story
  // Google Drive projects: the story's Google Doc (ADO stories link to ADO instead).
  docUrl?: string
  createdBy: string | null
  assignedTo: string | null
  // Reporting numbers (not for clients).
  metrics: PortalMetrics | null
}

export interface PortalMetrics {
  stageMs: Record<Stage, number>
  queueWaitMs: number | null // first event -> agents started
  humanWaitMs: number // blocked or waiting for answers
  leadTimeMs: number | null // created -> shipped
  runs: number
  retries: number
  blocks: { at: string; reason: string }[]
  needsInfo: number
  questions: number
  qaFailures: number
  tokens: StoryMetrics['tokens']
  models: StoryMetrics['models']
  code: StoryMetrics['code'] | null
  shippedAt: string | null
}

export interface PortalEvent {
  id: number
  rev: number
  eventType: string
  status: string
  outcome: string | null
  error: string | null
  receivedAt: number
  processedAt: number | null
}

interface StoryJson {
  costUsd?: number
  startedAt?: string
  createdAt?: string
  title?: string
  branch?: string
  fixRounds?: number
  rounds?: number
  commits?: string[]
  steps?: StepLog[]
  summaries?: Record<string, string>
  agentSummary?: string
  deploy?: { conclusion: string; url?: string; sha?: string }
  prUrl?: string
  mergeSha?: string
  appUrl?: string
  done?: string[]
  createdBy?: string
  assignedTo?: string
  metrics?: StoryMetrics
}

const parse = (s: string | null): StoryJson => {
  if (!s) return {}
  try {
    return JSON.parse(s) as StoryJson
  } catch {
    return {}
  }
}

const DEPLOY_OK = ['success', 'no-workflow', 'skipped']

export interface Scope {
  all: boolean
  projectIds: Set<string>
  // Clients don't see costs or internal error text.
  client: boolean
}

export class PortalData {
  private titleFill: Promise<void> | null = null
  private readonly titleRetryAt = new Map<number, number>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly registry: Registry,
    // For titles of stories we only know from the queue.
    private readonly ado?: Pick<Tracker, 'getStories' | 'getStory'>,
    // For the "Open site" link: <slug>.<appsDomain> for apps hosted on this box.
    private readonly appsDomain?: string,
  ) {}

  // A story's own page in its tracker (Jira, GitHub Issues, ...): the dashboard links here
  // through /open/..., so it needs no tracker details of its own.
  async storyUrl(workItemId: number): Promise<string | null> {
    const s = await this.ado?.getStory(workItemId).catch(() => null)
    return s?.url && /^https:\/\//.test(s.url) ? s.url : null
  }

  // The project's public site, from its .agents/project.yaml: local hosting -> its hostname
  // (or <slug>.<appsDomain>); other hosting -> a `url` in the hosting block, if there is one.
  // Cached per file modification time (the page polls every few seconds).
  private siteCache = new Map<string, { mtimeMs: number; url: string | null; local: boolean }>()
  siteUrl(folder: string, slug: string): string | null {
    return this.site(folder, slug).url
  }
  // Whether the project's site runs on this machine (hosting.kind: local).
  hostedHere(folder: string, slug: string): boolean {
    return this.site(folder, slug).local
  }
  private site(folder: string, slug: string): { url: string | null; local: boolean } {
    const file = join(folder, PROJECT_CONFIG_PATH)
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      return { url: null, local: false }
    }
    const hit = this.siteCache.get(file)
    if (hit && hit.mtimeMs === mtimeMs) return hit
    let url: string | null = null
    let local = false
    try {
      const h = parseProjectConfig(readFileSync(file, 'utf8'), file).hosting as { kind: string; hostname?: string; url?: unknown }
      local = h.kind === 'local'
      if (h.kind === 'local') url = h.hostname ? `https://${h.hostname}` : this.appsDomain ? `https://${slug}.${this.appsDomain}` : null
      else if (typeof h.url === 'string' && /^https?:\/\//.test(h.url)) url = h.url
    } catch {
      url = null
    }
    const out = { mtimeMs, url, local }
    this.siteCache.set(file, out)
    return out
  }

  // Fills titles the portal is missing (queued stories, old records) from the cache, and
  // fetches the rest from ADO in the background for the next poll.
  private fillTitles(out: PortalStory[]): void {
    const missing = out.filter((s) => !s.title && s.workItemId).map((s) => s.workItemId)
    if (!missing.length) return
    const cached = titlesFor(this.db, missing)
    for (const s of out) if (!s.title && cached.has(s.workItemId)) s.title = cached.get(s.workItemId)!
    const now = Date.now()
    const fetch = missing.filter((id) => !cached.has(id) && (this.titleRetryAt.get(id) ?? 0) <= now)
    if (!fetch.length || !this.ado || this.titleFill) return
    const ado = this.ado
    this.titleFill = (async () => {
      try {
        const got = await ado.getStories(fetch.slice(0, 200))
        for (const w of got) rememberTitle(this.db, w.id, w.title)
        const found = new Set(got.map((w) => w.id))
        for (const id of fetch) if (!found.has(id)) this.titleRetryAt.set(id, now + 10 * 60_000)
      } catch {
        for (const id of fetch) this.titleRetryAt.set(id, now + 10 * 60_000)
      } finally {
        this.titleFill = null
      }
    })()
  }

  // For tests: wait for a background title fetch to finish.
  async titlesSettled(): Promise<void> {
    await this.titleFill
  }

  projects(scope: Scope): {
    id: string
    name: string
    slug: string
    status: string
    paused: boolean
    demo: boolean
    siteUrl: string | null
    repoUrl: string | null
    links: ProjectLink[]
    visibility: Visibility
    hostedHere: boolean
    triggers: ProjectTriggers
    triggersText: string
  }[] {
    let demos = new Set<string>()
    try {
      demos = new Set((this.db.prepare('SELECT ado_project_id FROM mcp_projects WHERE demo = 1').all() as { ado_project_id: string }[]).map((r) => r.ado_project_id))
    } catch {
      /* no connector tables (connector disabled) */
    }
    return this.registry
      .list()
      .filter((p) => scope.all || scope.projectIds.has(p.ado_project_id))
      .map((p) => {
        const triggers = effectiveTriggers(p.triggers)
        return {
          id: p.ado_project_id,
          name: p.name,
          slug: p.slug,
          status: p.status,
          paused: isProjectPaused(this.db, p.ado_project_id),
          demo: demos.has(p.ado_project_id),
          siteUrl: p.status === 'active' ? this.siteUrl(p.folder, p.slug) : null,
          repoUrl: p.repo_url && /^https:\/\//.test(p.repo_url) ? p.repo_url : null,
          links: parseLinks(p.links),
          visibility: visibilityOfRow(p),
          hostedHere: this.hostedHere(p.folder, p.slug),
          triggers,
          triggersText: `Architect ${describeArchitect(triggers)}; dev & QA ${describeBuild(triggers)}.`,
        }
      })
  }

  allPaused(): boolean {
    return isPaused(this.db)
  }

  stories(scope: Scope, limit = 500): PortalStory[] {
    const projects = new Map(this.registry.list().map((p) => [p.ado_project_id, p]))
    const visible = (id: string | null) => !!id && projects.has(id) && (scope.all || scope.projectIds.has(id))
    const processing = new Set(
      (this.db.prepare("SELECT work_item_id FROM events WHERE status = 'processing'").all() as { work_item_id: number }[]).map((r) => Number(r.work_item_id)),
    )
    const pending = this.db
      .prepare("SELECT work_item_id, project_hint, outcome, received_at FROM events WHERE status = 'pending' ORDER BY id")
      .all() as { work_item_id: number; project_hint: string | null; outcome: string | null; received_at: number }[]
    const waiting = new Map<number, { n: number; held: boolean; hint: string | null; at: number }>()
    for (const e of pending) {
      const id = Number(e.work_item_id)
      const w = waiting.get(id) ?? { n: 0, held: false, hint: e.project_hint, at: Number(e.received_at) }
      w.n++
      if (e.outcome === PAUSED_OUTCOME) w.held = true
      waiting.set(id, w)
    }

    // When each story first reached the queue (for the queue wait).
    this.firstSeen = new Map(
      (this.db.prepare('SELECT work_item_id, MIN(received_at) AS at FROM events GROUP BY work_item_id').all() as { work_item_id: number; at: number }[]).map((r) => [Number(r.work_item_id), Number(r.at)]),
    )
    const out: PortalStory[] = []
    const seen = new Set<number>()
    const rows = this.db
      .prepare('SELECT ado_project_id, work_item_id, status, state, last_error, updated_at FROM stories ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as { ado_project_id: string; work_item_id: number; status: string; state: string; last_error: string | null; updated_at: number }[]
    for (const r of rows) {
      if (!visible(r.ado_project_id)) continue
      const id = Number(r.work_item_id)
      const s = parse(r.state)
      let status: PortalStatus =
        r.status === 'shipped'
          ? s.prUrl && !s.mergeSha
            ? 'pr-open'
            : 'shipped'
          : r.status === 'blocked'
            ? s.deploy && !DEPLOY_OK.includes(s.deploy.conclusion)
              ? 'deploy-failed'
              : 'blocked'
            : r.status === 'needs-info'
              ? 'needs-info'
              : r.status === 'split'
                ? 'split'
                : processing.has(id)
                  ? 'running'
                  : r.status === 'waiting'
                    ? 'waiting'
                    : r.status === 'planned'
                      ? 'planned'
                      : processing.has(id)
                ? 'running'
                : 'interrupted'
      const w = waiting.get(id)
      if (status === 'interrupted' && w) status = w.held ? 'held' : 'queued'
      out.push(this.row(scope, projects.get(r.ado_project_id)!.name, r.ado_project_id, 'story', id, s, status, processing.has(id), r.last_error, Number(r.updated_at), w?.n ?? 0))
      seen.add(id)
    }

    // Project setups (bootstrap / registration).
    for (const p of projects.values()) {
      if (!visible(p.ado_project_id) || !p.state) continue
      const s = parse(p.state)
      const id = p.bootstrap_story_id ?? 0
      if (id && seen.has(id)) continue
      const active = id ? processing.has(id) : p.status === 'bootstrapping'
      const status: PortalStatus = p.status === 'active' ? 'shipped' : p.status === 'failed' ? 'blocked' : active ? 'running' : 'interrupted'
      const updated = s.steps?.at(-1)?.finishedAt ?? s.steps?.at(-1)?.startedAt ?? s.startedAt
      out.push(
        this.row(scope, p.name, p.ado_project_id, 'setup', id, { ...s, summaries: s.agentSummary ? { bootstrap: s.agentSummary } : {} }, status, active, p.last_error, updated ? Date.parse(updated) : 0, id ? waiting.get(id)?.n ?? 0 : 0),
      )
      if (id) seen.add(id)
    }

    // Stories waiting in the queue that haven't started yet.
    for (const [id, w] of waiting) {
      if (seen.has(id) || !visible(w.hint)) continue
      out.push({
        ...this.row(scope, projects.get(w.hint!)!.name, w.hint!, 'story', id, {}, w.held ? 'held' : 'queued', false, null, w.at, w.n),
      })
    }
    this.fillTitles(out)
    const driveIds = out.filter((s) => s.workItemId >= 1_000_000).map((s) => s.workItemId)
    if (driveIds.length) {
      const rows = this.db
        .prepare(`SELECT id, doc_id FROM gdrive_items WHERE id IN (${driveIds.map(() => '?').join(',')})`)
        .all(...driveIds) as { id: number; doc_id: string }[]
      const docs = new Map(rows.map((r) => [Number(r.id), r.doc_id]))
      for (const s of out) if (docs.has(s.workItemId)) s.docUrl = `https://docs.google.com/document/d/${encodeURIComponent(docs.get(s.workItemId)!)}/edit`
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  story(scope: Scope, projectId: string, workItemId: number): PortalStory | undefined {
    return this.stories(scope, 5000).find((s) => s.projectId === projectId && s.workItemId === workItemId)
  }

  events(workItemId: number, limit = 50): PortalEvent[] {
    return (
      this.db
        .prepare('SELECT id, rev, event_type, status, outcome, last_error, received_at, processed_at FROM events WHERE work_item_id = ? ORDER BY id DESC LIMIT ?')
        .all(workItemId, limit) as {
        id: number
        rev: number
        event_type: string
        status: string
        outcome: string | null
        last_error: string | null
        received_at: number
        processed_at: number | null
      }[]
    ).map((e) => ({
      id: Number(e.id),
      rev: Number(e.rev),
      eventType: e.event_type,
      status: e.status,
      outcome: e.outcome,
      error: e.last_error,
      receivedAt: Number(e.received_at),
      processedAt: e.processed_at === null ? null : Number(e.processed_at),
    }))
  }

  private firstSeen = new Map<number, number>()

  private metrics(workItemId: number, s: StoryJson, steps: StepLog[]): PortalMetrics | null {
    const m = s.metrics
    if (!m && !steps.length) return null
    const started = s.startedAt ?? steps[0]?.startedAt
    const first = this.firstSeen.get(workItemId)
    const ms = (iso?: string) => (iso ? Date.parse(iso) : NaN)
    const queue = first && started ? ms(started) - first : NaN
    const lead = s.createdAt && m?.shippedAt ? ms(m.shippedAt) - ms(s.createdAt) : NaN
    return {
      stageMs: stageTimes(steps),
      queueWaitMs: Number.isFinite(queue) && queue >= 0 ? queue : null,
      humanWaitMs: (m?.humanWaitMs ?? 0) + (m?.heldSince ? Math.max(0, Date.now() - ms(m.heldSince)) : 0),
      leadTimeMs: Number.isFinite(lead) && lead >= 0 ? lead : null,
      runs: m?.runs ?? 0,
      retries: m?.retries ?? 0,
      blocks: m?.blocks ?? [],
      needsInfo: m?.needsInfo ?? 0,
      questions: m?.questions ?? 0,
      qaFailures: m?.qaFailures ?? 0,
      tokens: m?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      models: m?.models ?? {},
      code: m?.code ?? null,
      shippedAt: m?.shippedAt ?? null,
    }
  }

  private row(
    scope: Scope,
    project: string,
    projectId: string,
    kind: 'story' | 'setup',
    workItemId: number,
    s: StoryJson,
    status: PortalStatus,
    active: boolean,
    lastError: string | null,
    updatedAt: number,
    waitingCount: number,
  ): PortalStory {
    const steps = (s.steps ?? []).map((x) => ({ ...x }))
    const running = active ? steps.findLast((x) => x.status === 'running') : undefined
    const finished = steps.findLast((x) => x.status !== 'running')
    const failed = ['blocked', 'deploy-failed', 'needs-info'].includes(status)
    let error = failed ? (lastError ?? steps.findLast((x) => x.error)?.error ?? null) : status === 'waiting' || status === 'planned' ? lastError : null
    if (scope.client) {
      for (const x of steps) {
        delete x.costUsd
        if (x.error) x.error = 'A problem occurred. ' + brand.operator + ' has been notified.'
      }
      if (error && status !== 'waiting' && status !== 'planned') error = status === 'needs-info' ? 'The agents need more information.' : 'A problem occurred. ' + brand.operator + ' has been notified.'
    }
    return {
      projectId,
      project,
      kind,
      workItemId,
      title: s.title ?? (kind === 'setup' ? `Set up ${project}` : ''),
      status,
      current: running?.name ?? null,
      lastStep: finished?.name ?? null,
      createdAt: s.createdAt ?? null,
      startedAt: s.startedAt ?? steps[0]?.startedAt ?? null,
      updatedAt,
      costUsd: scope.client ? null : Number(s.costUsd ?? 0),
      error,
      deploy: s.deploy ? { conclusion: s.deploy.conclusion, ...(s.deploy.url ? { url: s.deploy.url } : {}), ...(s.deploy.sha ? { sha: s.deploy.sha } : {}) } : null,
      prUrl: s.prUrl ?? null,
      mergeSha: s.mergeSha ?? null,
      appUrl: s.appUrl ?? null,
      branch: s.branch ?? null,
      fixRounds: Number(s.fixRounds ?? s.rounds ?? 0),
      commits: s.commits ?? [],
      steps,
      summaries: s.summaries ?? {},
      waiting: waitingCount,
      createdBy: s.createdBy ?? null,
      assignedTo: s.assignedTo ?? null,
      metrics: scope.client ? null : this.metrics(workItemId, s, steps),
    }
  }
}
