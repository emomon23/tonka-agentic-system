import { joinAcceptance, splitAcceptance } from '../html.js'
import { isExternalId, type RefStore } from '../refs.js'
import type { RoutedTracker } from '../combine.js'
import { TrackerError, type StateKind, type Story, type TrackerProject } from '../types.js'
import type { GhIssue, GhRepo, GithubIssuesApi } from './api.js'

// GitHub Issues as the story tracker.
// - A project is a repository; its engine id is 'gh:<owner>/<repo>' and its name is
//   '<owner>/<repo>' (always the full name, so it never clashes with an ADO project).
// - Every issue is a story, except issues labelled "type:task" (tasks the architect
//   creates, linked to their story as sub-issues).
// - GitHub has only open and closed, so: open = New, open + label "status:active" =
//   Active, closed as completed = Resolved, closed as not planned = Closed.
// - Tags are labels (the two labels above are the tracker's own and are not shown as
//   tags). The body holds the description and the acceptance criteria under an
//   "Acceptance criteria" heading; GitHub renders the HTML the engine writes.
// - Engine ids come from tracker_refs, keyed by '<owner>/<repo>#<number>'.

export const GITHUB_ISSUES = 'github-issues'
export const GH_PREFIX = 'gh:'
export const ACTIVE_LABEL = 'status:active'
export const TASK_LABEL = 'type:task'
const OWN_LABELS = new Set([ACTIVE_LABEL, TASK_LABEL])

const labelsOf = (i: GhIssue) => i.labels.map((l) => (typeof l === 'string' ? l : l.name))
const has = (labels: string[], l: string) => labels.some((x) => x.toLowerCase() === l)

export function ghStateName(i: GhIssue): string {
  if (i.state === 'closed') return i.state_reason === 'not_planned' ? 'Closed' : 'Resolved'
  return has(labelsOf(i), ACTIVE_LABEL) ? 'Active' : 'New'
}
const KIND_OF_NAME: Record<string, StateKind> = { new: 'new', active: 'active', resolved: 'resolved', closed: 'closed' }

export type GithubIssuesTracker = RoutedTracker & {
  idForIssue(repo: string, number: number): number
}

export function createGithubIssuesTracker(opts: { api: GithubIssuesApi; refs: RefStore; owner: string }): GithubIssuesTracker {
  const { api, refs, owner } = opts
  let repos: GhRepo[] | null = null
  let me: Promise<string> | null = null

  const pid = (full: string) => `${GH_PREFIX}${full}`
  const fullOf = (nameOrId: string) => (nameOrId.startsWith(GH_PREFIX) ? nameOrId.slice(GH_PREFIX.length) : nameOrId)
  const loadRepos = async (fresh = false) => {
    if (!repos || fresh) repos = (await api.listRepos(owner)).filter((r) => r.has_issues !== false && !r.archived)
    return repos
  }
  async function findRepo(nameOrId: string): Promise<GhRepo | null> {
    const full = fullOf(nameOrId).toLowerCase()
    if (!full.includes('/')) return null
    const hit = (await loadRepos()).find((r) => r.full_name.toLowerCase() === full)
    if (hit) return hit
    return api.getRepo(fullOf(nameOrId)).catch(() => null)
  }
  async function repoOrThrow(nameOrId: string) {
    const r = await findRepo(nameOrId)
    if (!r) throw new Error(`GitHub repository "${fullOf(nameOrId)}" was not found`)
    return r.full_name
  }

  const idForIssue = (repo: string, n: number) => refs.idFor(GITHUB_ISSUES, `${repo}#${n}`, pid(repo))
  const native = (id: number): { repo: string; n: number } | null => {
    const r = refs.get(id)
    if (!r || r.tracker !== GITHUB_ISSUES) return null
    const m = /^(.+)#(\d+)$/.exec(r.native)
    return m ? { repo: m[1]!, n: Number(m[2]) } : null
  }
  const nativeOrThrow = (id: number) => {
    const n = native(id)
    if (!n) throw new Error(`#${id} is not a GitHub issue`)
    return n
  }

  function toStory(repo: string, i: GhIssue): Story {
    const id = idForIssue(repo, i.number)
    const labels = labelsOf(i)
    const state = ghStateName(i)
    const { description, acceptance } = splitAcceptance(i.body ?? '')
    const login = i.assignees?.[0]?.login
    return {
      id,
      rev: Date.parse(i.updated_at) || 1,
      project: repo,
      kind: has(labels, TASK_LABEL) ? 'task' : 'story',
      type: has(labels, TASK_LABEL) ? 'Task' : 'Issue',
      title: i.title,
      description,
      acceptance,
      state,
      stateKind: KIND_OF_NAME[state.toLowerCase()] ?? 'other',
      tags: labels.filter((l) => !OWN_LABELS.has(l.toLowerCase())),
      assignee: login ? { displayName: login, uniqueName: login } : {},
      createdBy: i.user?.login ? { displayName: i.user.login, uniqueName: i.user.login } : {},
      createdAt: i.created_at,
      parentIds: refs.related(id, 'parent'),
      childIds: refs.related(id, 'child'),
      predecessorIds: refs.related(id, 'predecessor'),
      successorIds: refs.related(id, 'successor'),
      url: i.html_url,
      native: { repo, number: i.number, issueId: i.id, labels, login },
    }
  }

  async function getStory(id: number): Promise<Story | null> {
    const n = native(id)
    if (!n) return null
    const i = await api.getIssue(n.repo, n.n)
    return i ? toStory(n.repo, i) : null
  }

  async function setState(repo: string, n: number, kind: StateKind) {
    if (kind === 'other') return
    const i = await api.getIssue(repo, n)
    if (!i) throw new TrackerError(`GitHub issue ${repo}#${n} not found`, 404)
    const labels = labelsOf(i)
    const withoutActive = labels.filter((l) => l.toLowerCase() !== ACTIVE_LABEL)
    if (kind === 'resolved' || kind === 'closed') {
      await api.updateIssue(repo, n, { state: 'closed', state_reason: kind === 'resolved' ? 'completed' : 'not_planned', labels: withoutActive })
    } else {
      await api.updateIssue(repo, n, { state: 'open', labels: kind === 'active' ? [...withoutActive, ACTIVE_LABEL] : withoutActive })
    }
  }

  const self = () => (me ??= api.me())

  return {
    kind: GITHUB_ISSUES,
    ownsId: (id) => isExternalId(id) && refs.get(id)?.tracker === GITHUB_ISSUES,
    ownsProject: async (nameOrId) => nameOrId.startsWith(GH_PREFIX) || (nameOrId.includes('/') && !!(await findRepo(nameOrId))),
    selfId: self,
    idForIssue,

    getStory,
    getStories: async (ids) => (await Promise.all(ids.map(getStory))).filter((s): s is Story => !!s),
    async findStoryIds(project, q) {
      const repo = await repoOrThrow(project)
      const kinds = new Set<StateKind>([...(q.stateKinds ?? []), ...(q.states ?? []).map((s) => KIND_OF_NAME[s.toLowerCase()] ?? 'other')])
      const openOnly = kinds.size > 0 && [...kinds].every((k) => k === 'new' || k === 'active')
      const closedOnly = kinds.size > 0 && [...kinds].every((k) => k === 'resolved' || k === 'closed')
      const kind = q.kind ?? 'story'
      const labelFilter = [q.withTag, kind === 'task' ? TASK_LABEL : undefined].filter(Boolean).join(',')
      const issues = await api.listIssues(repo, { state: openOnly ? 'open' : closedOnly ? 'closed' : 'all', labels: labelFilter || undefined, max: 500 })
      const without = (q.withoutTags ?? []).map((t) => t.toLowerCase())
      const text = q.titleContains?.toLowerCase()
      const hits = issues.filter((i) => {
        const labels = labelsOf(i).map((l) => l.toLowerCase())
        if ((kind === 'story') === labels.includes(TASK_LABEL) && kind !== 'other') return false
        if (kinds.size && !kinds.has(KIND_OF_NAME[ghStateName(i).toLowerCase()]!)) return false
        if (without.some((t) => labels.includes(t))) return false
        if (text && !i.title.toLowerCase().includes(text)) return false
        return true
      })
      if (!q.newestFirst) hits.sort((a, b) => a.created_at.localeCompare(b.created_at))
      return hits.map((i) => idForIssue(repo, i.number))
    },
    getRevs: async (ids) => (await Promise.all(ids.map(getStory))).filter((s): s is Story => !!s).map((s) => ({ id: s.id, rev: s.rev })),
    async missingIds(ids) {
      const out: number[] = []
      for (const id of ids) {
        const n = native(id)
        if (n && !(await api.getIssue(n.repo, n.n))) out.push(id)
      }
      return out
    },
    async setTags(id, tags) {
      const { repo, n } = nativeOrThrow(id)
      const cur = await api.getIssue(repo, n)
      const own = cur ? labelsOf(cur).filter((l) => OWN_LABELS.has(l.toLowerCase())) : []
      await api.updateIssue(repo, n, { labels: [...new Set([...own, ...tags.filter((t) => !OWN_LABELS.has(t.toLowerCase()))])] })
    },

    async update(id, patch) {
      const { repo, n } = nativeOrThrow(id)
      if (patch.description !== undefined) {
        const cur = await api.getIssue(repo, n)
        const { acceptance } = splitAcceptance(cur?.body ?? '')
        await api.updateIssue(repo, n, { body: joinAcceptance(patch.description, acceptance) })
      }
      if (patch.state) await setState(repo, n, patch.state)
    },

    comment: async (_project, id, html) => {
      const { repo, n } = nativeOrThrow(id)
      await api.addComment(repo, n, html)
    },

    async createStory(project, s) {
      const repo = await repoOrThrow(project)
      const inherited = (s.inheritFrom?.native as { login?: string } | undefined)?.login
      const login = s.assignee && !s.assignee.includes('@') ? s.assignee : !s.assignee ? inherited : undefined
      const labels = [...new Set([...(s.tags ?? []), ...(s.kind === 'task' ? [TASK_LABEL] : [])])]
      const created = await api.createIssue(repo, {
        title: s.title.slice(0, 250),
        body: joinAcceptance(s.description ?? '', s.acceptance),
        labels,
        ...(login ? { assignees: [login] } : {}),
      })
      const id = idForIssue(repo, created.number)
      if (s.parentId !== undefined) {
        refs.link(id, 'parent', s.parentId)
        const parent = native(s.parentId)
        // Best effort: also a sub-issue in GitHub (same repo only).
        if (parent && parent.repo === repo) await api.addSubIssue(repo, parent.n, created.id).catch(() => undefined)
      }
      return { id }
    },

    addPredecessor: async (id, predecessorId) => refs.link(id, 'predecessor', predecessorId),

    listProjects: async (): Promise<TrackerProject[]> => (await loadRepos(true)).map((r) => ({ id: pid(r.full_name), name: r.full_name })),
    async getProject(nameOrId) {
      const r = await findRepo(nameOrId)
      return r ? { id: pid(r.full_name), name: r.full_name } : null
    },
    // A project is a repository: use the one with this name if it exists (the code host
    // may have just created it), else create it.
    async createProject(name, description) {
      const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project'
      const existing = await api.getRepo(`${owner}/${slug}`)
      const r = existing ?? (await api.createRepo(owner, slug, description))
      repos = null
      return { id: pid(r.full_name), name: r.full_name }
    },
    // Deleting the project would delete the repository and its code: refuse.
    deleteProject: async (id) => {
      throw new Error(`${fullOf(id)} is a GitHub repository; the engine does not delete repositories as tracker projects. Delete it on GitHub if you mean to.`)
    },
    // One repository webhook covers created and updated; it posts to <url>/github.
    async registerWebhook(projectId, event, url, headers) {
      if (event !== 'created') return
      const secret = /X-Webhook-Secret:\s*(.+)$/i.exec(headers)?.[1]?.trim() ?? ''
      await api.createHook(fullOf(projectId), `${url.replace(/\/+$/, '')}/github`, secret)
    },
  }
}
