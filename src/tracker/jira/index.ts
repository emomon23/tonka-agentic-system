import { htmlToJiraWiki, joinAcceptance, splitAcceptance } from '../html.js'
import { isExternalId, type RefStore } from '../refs.js'
import type { RoutedTracker } from '../combine.js'
import type { NewStory, StateKind, Story, StoryKind, StoryQuery, TrackerProject } from '../types.js'
import type { JiraApi, JiraIssue, JiraProject } from './api.js'
import { suggestSpaceKey } from './spaces.js'

// Jira as the story tracker.
// - A project is a Jira project; its engine id is 'jira:<project id>' and its name is the
//   Jira project name (the key works too wherever a project is looked up).
// - Stories are issues of the story types (default "Story"); tasks are sub-tasks of the
//   story (or plain Tasks without a parent).
// - States follow Jira's status categories, so any workflow works: To Do = new,
//   In Progress = active, Done = resolved. Setting a state runs the first transition that
//   leads to a status in that category.
// - Tags are labels (spaces become dashes). The description holds the acceptance criteria
//   under an "Acceptance criteria" heading.
// - Engine ids come from tracker_refs (src/tracker/refs.ts), keyed by the issue id, which
//   survives key changes when an issue moves.

export const JIRA = 'jira'
export const JIRA_PREFIX = 'jira:'

const CATEGORY_KIND: Record<string, StateKind> = { new: 'new', indeterminate: 'active', done: 'resolved' }
const KIND_CATEGORY: Record<Exclude<StateKind, 'other'>, string> = { new: 'new', active: 'indeterminate', resolved: 'done', closed: 'done' }
const CATEGORY_JQL: Record<string, string> = { new: '"To Do"', indeterminate: '"In Progress"', done: '"Done"' }

const jqlString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
export const jiraLabel = (t: string) => t.trim().replace(/\s+/g, '-')

export interface JiraTrackerOptions {
  api: JiraApi
  refs: RefStore
  storyTypes?: string[] // issue types that are stories (default ["Story"])
  taskType?: string // type for tasks without a parent story (default "Task")
}

export type JiraTracker = RoutedTracker & {
  // The engine id of a Jira issue (for webhooks).
  idForIssue(issueId: string, projectId: string): number
}

export function createJiraTracker(opts: JiraTrackerOptions): JiraTracker {
  const { api, refs } = opts
  const storyTypes = (opts.storyTypes?.length ? opts.storyTypes : ['Story']).map((t) => t.toLowerCase())
  const taskType = opts.taskType ?? 'Task'
  let projects: JiraProject[] | null = null
  let me: Promise<string> | null = null

  let loadedAt = 0
  const loadProjects = async (fresh = false) => {
    if (!projects || fresh) {
      projects = await api.listProjects()
      loadedAt = Date.now()
    }
    return projects
  }
  const matchProject = (list: JiraProject[], nameOrId: string) => {
    const raw = nameOrId.startsWith(JIRA_PREFIX) ? nameOrId.slice(JIRA_PREFIX.length) : null
    const n = nameOrId.toLowerCase()
    return list.find((p) => (raw !== null ? p.id === raw : p.name.toLowerCase() === n || p.key.toLowerCase() === n)) ?? null
  }
  async function findProject(nameOrId: string): Promise<JiraProject | null> {
    // A miss re-reads the project list at most once a minute (every ADO or Drive project
    // name is asked here first when several trackers are combined).
    return matchProject(await loadProjects(), nameOrId) ?? (Date.now() - loadedAt > 60_000 ? matchProject(await loadProjects(true), nameOrId) : null)
  }
  async function projectOrThrow(nameOrId: string) {
    const p = await findProject(nameOrId)
    if (!p) throw new Error(`Jira project "${nameOrId}" was not found`)
    return p
  }
  const pid = (p: { id: string }) => `${JIRA_PREFIX}${p.id}`

  const native = (id: number): string | null => {
    const r = refs.get(id)
    return r && r.tracker === JIRA ? r.native : null
  }
  const nativeOrThrow = (id: number) => {
    const n = native(id)
    if (!n) throw new Error(`#${id} is not a Jira issue`)
    return n
  }

  function toStory(issue: JiraIssue): Story {
    const f = issue.fields
    const projectId = f.project ? pid(f.project) : ''
    const id = refs.idFor(JIRA, issue.id, projectId)
    if (f.project && refs.get(id)?.projectId !== projectId) refs.rename(id, issue.id, projectId)
    const idOf = (x: { id: string }) => refs.idFor(JIRA, x.id, projectId)
    const type = f.issuetype?.name ?? ''
    const kind: StoryKind = f.issuetype?.subtask || type === taskType ? 'task' : storyTypes.includes(type.toLowerCase()) ? 'story' : 'other'
    const body = issue.renderedFields?.description ?? f.description ?? ''
    const { description, acceptance } = splitAcceptance(body)
    const uniq = (xs: number[]) => [...new Set(xs)]
    const links = f.issuelinks ?? []
    const blocks = links.filter((l) => l.type.name.toLowerCase() === 'blocks')
    return {
      id,
      rev: Date.parse(f.updated ?? '') || 1,
      project: f.project?.name ?? '',
      kind,
      type,
      title: f.summary ?? '',
      description,
      acceptance,
      state: f.status?.name ?? '',
      stateKind: CATEGORY_KIND[f.status?.statusCategory?.key ?? ''] ?? 'other',
      tags: f.labels ?? [],
      assignee: f.assignee ? { displayName: f.assignee.displayName, uniqueName: f.assignee.emailAddress ?? f.assignee.accountId } : {},
      createdBy: f.reporter ? { displayName: f.reporter.displayName, uniqueName: f.reporter.emailAddress ?? f.reporter.accountId } : {},
      createdAt: f.created,
      parentIds: uniq([...refs.related(id, 'parent'), ...(f.parent ? [idOf(f.parent)] : [])]),
      childIds: uniq([...refs.related(id, 'child'), ...(f.subtasks ?? []).map(idOf)]),
      // On an issue, a Blocks link with an inwardIssue reads "is blocked by <inwardIssue>".
      predecessorIds: uniq([...refs.related(id, 'predecessor'), ...blocks.filter((l) => l.inwardIssue).map((l) => idOf(l.inwardIssue!))]),
      successorIds: uniq([...refs.related(id, 'successor'), ...blocks.filter((l) => l.outwardIssue).map((l) => idOf(l.outwardIssue!))]),
      url: `${api.baseUrl}/browse/${issue.key}`,
      native: { key: issue.key, accountId: f.assignee?.accountId, projectKey: f.project?.key },
    }
  }

  async function getStory(id: number): Promise<Story | null> {
    const n = native(id)
    if (!n) return null
    const issue = await api.getIssue(n)
    return issue ? toStory(issue) : null
  }

  function jqlFor(project: JiraProject, q: StoryQuery): string {
    const parts = [`project = ${project.id}`]
    if ((q.kind ?? 'story') === 'story') parts.push(`issuetype in (${(opts.storyTypes?.length ? opts.storyTypes : ['Story']).map(jqlString).join(', ')})`)
    else if (q.kind === 'task') parts.push(`(issuetype in subTaskIssueTypes() OR issuetype = ${jqlString(taskType)})`)
    const stateParts: string[] = []
    if (q.states?.length) stateParts.push(`status in (${q.states.map(jqlString).join(', ')})`)
    const cats = [...new Set((q.stateKinds ?? []).filter((k) => k !== 'other').map((k) => KIND_CATEGORY[k as Exclude<StateKind, 'other'>]))]
    if (cats.length) stateParts.push(`statusCategory in (${cats.map((c) => CATEGORY_JQL[c]).join(', ')})`)
    if (stateParts.length) parts.push(stateParts.length > 1 ? `(${stateParts.join(' OR ')})` : stateParts[0]!)
    if (q.titleContains) parts.push(`summary ~ ${jqlString(q.titleContains)}`)
    if (q.withTag) parts.push(`labels = ${jqlString(jiraLabel(q.withTag))}`)
    if (q.withoutTags?.length) parts.push(`(labels is EMPTY OR labels not in (${q.withoutTags.map((t) => jqlString(jiraLabel(t))).join(', ')}))`)
    return parts.join(' AND ') + (q.newestFirst ? ' ORDER BY updated DESC' : ' ORDER BY created ASC')
  }

  async function setState(key: string, kind: StateKind) {
    if (kind === 'other') return
    const want = KIND_CATEGORY[kind]
    const issue = await api.getIssue(key)
    if (issue?.fields.status?.statusCategory?.key === want) return
    const ts = await api.transitions(key)
    const t = ts.find((x) => x.to.statusCategory?.key === want)
    if (!t) throw new Error(`Jira issue ${key} has no transition to a "${CATEGORY_JQL[want]}" status (available: ${ts.map((x) => x.name).join(', ') || 'none'})`)
    await api.transition(key, t.id)
  }

  async function assigneeId(s: NewStory): Promise<string | undefined> {
    const inherited = (s.inheritFrom?.native as { accountId?: string } | undefined)?.accountId
    if (inherited && !s.assignee) return inherited
    if (!s.assignee) return undefined
    return (await api.findUser(s.assignee).catch(() => null)) ?? undefined
  }

  const self = () => (me ??= api.myself().then((u) => u.accountId))

  return {
    kind: JIRA,
    ownsId: (id) => isExternalId(id) && refs.get(id)?.tracker === JIRA,
    ownsProject: async (nameOrId) => nameOrId.startsWith(JIRA_PREFIX) || !!(await findProject(nameOrId).catch(() => null)),
    selfId: self,
    idForIssue: (issueId, projectId) => refs.idFor(JIRA, issueId, projectId),

    getStory,
    getStories: async (ids) => (await Promise.all(ids.map(getStory))).filter((s): s is Story => !!s),
    async findStoryIds(project, query) {
      const p = await projectOrThrow(project)
      const ids = await api.searchIds(jqlFor(p, query), 500)
      return ids.map((i) => refs.idFor(JIRA, i, pid(p)))
    },
    getRevs: async (ids) => (await Promise.all(ids.map(getStory))).filter((s): s is Story => !!s).map((s) => ({ id: s.id, rev: s.rev })),
    async missingIds(ids) {
      const out: number[] = []
      for (const id of ids) {
        const n = native(id)
        if (n && !(await api.getIssue(n))) out.push(id)
      }
      return out
    },
    setTags: (id, tags) => api.updateIssue(nativeOrThrow(id), { labels: [...new Set(tags.map(jiraLabel).filter(Boolean))] }),

    async update(id, patch) {
      const key = nativeOrThrow(id)
      if (patch.description !== undefined) {
        // The acceptance criteria share the description field: keep them.
        const cur = await api.getIssue(key)
        const { acceptance } = splitAcceptance(cur?.renderedFields?.description ?? cur?.fields.description ?? '')
        await api.updateIssue(key, { description: htmlToJiraWiki(joinAcceptance(patch.description, acceptance)) })
      }
      if (patch.state) await setState(key, patch.state)
    },

    comment: (_project, id, html) => api.addComment(nativeOrThrow(id), htmlToJiraWiki(html)),

    async createStory(project, s) {
      const p = await projectOrThrow(project)
      const parentKey = s.parentId !== undefined ? native(s.parentId) : null
      let issuetype: Record<string, string> = { name: s.kind === 'story' ? (opts.storyTypes?.[0] ?? 'Story') : taskType }
      let parent: { id: string } | undefined
      if (s.kind === 'task' && parentKey) {
        const sub = (await api.issueTypes(p.key)).find((t) => t.subtask)
        if (sub) {
          issuetype = { id: sub.id }
          parent = { id: parentKey }
        }
      }
      const fields: Record<string, unknown> = {
        project: { id: p.id },
        issuetype,
        summary: s.title.slice(0, 250),
        description: htmlToJiraWiki(joinAcceptance(s.description ?? '', s.acceptance)),
      }
      if (s.tags?.length) fields.labels = [...new Set(s.tags.map(jiraLabel).filter(Boolean))]
      if (parent) fields.parent = parent
      const accountId = await assigneeId(s)
      if (accountId) fields.assignee = { accountId }
      const created = await api.createIssue(fields)
      const id = refs.idFor(JIRA, created.id, pid(p))
      if (s.parentId !== undefined) {
        refs.link(id, 'parent', s.parentId)
        if (!parent && parentKey) await api.linkIssues('Relates', parentKey, created.id).catch(() => undefined)
      }
      return { id }
    },

    async addPredecessor(id, predecessorId) {
      refs.link(id, 'predecessor', predecessorId)
      const a = native(predecessorId)
      const b = native(id)
      // Best effort: the link is also shown in Jira ("<predecessor> blocks <id>").
      if (a && b) await api.linkIssues('Blocks', a, b).catch(() => undefined)
    },

    async findStory(ref) {
      if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(ref.trim())) return null
      const issue = await api.getIssue(ref.trim().toUpperCase())
      return issue ? toStory(issue) : null
    },
    listProjects: async (): Promise<TrackerProject[]> => (await loadProjects(true)).map((p) => ({ id: pid(p), name: p.name })),
    async getProject(nameOrId) {
      const p = await findProject(nameOrId)
      return p ? { id: pid(p), name: p.name } : null
    },
    async createProject(name, description) {
      const key = suggestSpaceKey(name, new Set((await loadProjects(true)).map((p) => p.key)))
      const p = await api.createProject({ key, name, description, leadAccountId: await self() })
      projects = null
      return { id: pid(p), name: p.name }
    },
    deleteProject: async (id) => {
      await api.deleteProject(id.startsWith(JIRA_PREFIX) ? id.slice(JIRA_PREFIX.length) : id)
      projects = null
    },
    // One Jira webhook covers created and updated; it posts to <url>/jira.
    async registerWebhook(projectId, event, url, headers) {
      if (event !== 'created') return
      const secret = /X-Webhook-Secret:\s*(.+)$/i.exec(headers)?.[1]?.trim() ?? ''
      const raw = projectId.startsWith(JIRA_PREFIX) ? projectId.slice(JIRA_PREFIX.length) : projectId
      await api.registerWebhook({ name: `Agentic System (${raw})`, url: `${url.replace(/\/+$/, '')}/jira`, jql: `project = ${raw}`, secret })
    },
  }
}
