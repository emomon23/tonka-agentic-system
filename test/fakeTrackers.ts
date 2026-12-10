import type { GhIssue, GhRepo, GithubIssuesApi } from '../src/tracker/github/api.js'
import { TrackerError } from '../src/tracker/types.js'
import type { JiraApi, JiraIssue, JiraProject } from '../src/tracker/jira/api.js'

// In-memory Jira: a To Do / In Progress / Done workflow, sub-tasks, Blocks links, and
// enough JQL to run the queries the Jira tracker writes.
export function fakeJira() {
  const projects: JiraProject[] = [{ id: '10000', key: 'ANC', name: 'Anchor' }]
  const issues = new Map<string, JiraIssue>()
  const comments: { key: string; body: string }[] = []
  const queries: string[] = []
  const hooks: unknown[] = []
  // Space administration: whether the token is a Jira admin, which spaces it can see and
  // administer, which work types lack Labels, space properties and role members.
  const access = {
    admin: true,
    hidden: new Set<string>(), // space keys the token can't see
    notAdmin: new Set<string>(), // space keys where the token isn't a space admin
    noLabels: new Map<string, string[]>(), // space key -> work type names without Labels
    style: new Map<string, string>(), // space key -> 'next-gen' | 'classic' (default next-gen)
    roleApi: true, // false: adding to a role is refused (token not admin there)
  }
  const props = new Map<string, unknown>() // `${key}/${prop}`
  const roleAdds: { key: string; accountId: string }[] = []
  const denied = (what: string) => new TrackerError(`Jira ${what} failed: 403 {"errorMessages":["You must have global administrator rights in order to modify projects."]}`, 403)
  const visible = (k: string) => {
    const p = projects.find((x) => x.key === k || x.id === k)
    return p && !access.hidden.has(p.key) ? p : undefined
  }
  let n = 20000
  let tick = Date.parse('2026-12-07T00:00:00Z')
  const STATUS = {
    new: { name: 'To Do', statusCategory: { key: 'new' } },
    indeterminate: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    done: { name: 'Done', statusCategory: { key: 'done' } },
  }
  const now = () => new Date((tick += 1000)).toISOString()
  const find = (k: string) => [...issues.values()].find((i) => i.id === k || i.key === k)
  const touch = (i: JiraIssue) => void (i.fields.updated = now())

  // JQL: top-level " AND " clauses, each one of the forms the tracker produces.
  const splitTop = (s: string, sep: string) => {
    const out: string[] = []
    let depth = 0
    let q = false
    let cur = ''
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!
      if (c === '"' && s[i - 1] !== '\\') q = !q
      if (!q && c === '(') depth++
      if (!q && c === ')') depth--
      if (!q && depth === 0 && s.startsWith(sep, i)) {
        out.push(cur)
        cur = ''
        i += sep.length - 1
        continue
      }
      cur += c
    }
    return [...out, cur].map((x) => x.trim())
  }
  const strs = (list: string) => [...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'))
  const CAT: Record<string, string> = { 'To Do': 'new', 'In Progress': 'indeterminate', Done: 'done' }
  function matches(i: JiraIssue, clause: string): boolean {
    const f = i.fields
    let m: RegExpExecArray | null
    if (clause.startsWith('(') && clause.endsWith(')')) {
      const inner = clause.slice(1, -1)
      const ors = splitTop(inner, ' OR ')
      if (ors.length > 1) return ors.some((c) => matches(i, c))
      return matches(i, inner)
    }
    if ((m = /^project = (\S+)$/.exec(clause))) return f.project?.id === m[1]
    if ((m = /^issuetype in \((.*)\)$/.exec(clause))) return strs(m[1]!).includes(f.issuetype!.name)
    if (clause === 'issuetype in subTaskIssueTypes()') return !!f.issuetype?.subtask
    if ((m = /^issuetype = (".*")$/.exec(clause))) return strs(m[1]!)[0] === f.issuetype!.name
    if ((m = /^status in \((.*)\)$/.exec(clause))) return strs(m[1]!).includes(f.status!.name)
    if ((m = /^statusCategory in \((.*)\)$/.exec(clause))) return strs(m[1]!).map((c) => CAT[c]).includes(f.status!.statusCategory!.key)
    if ((m = /^summary ~ (".*")$/.exec(clause))) return f.summary!.toLowerCase().includes(strs(m[1]!)[0]!.toLowerCase())
    if ((m = /^labels = (".*")$/.exec(clause))) return (f.labels ?? []).includes(strs(m[1]!)[0]!)
    if (clause === 'labels is EMPTY') return !(f.labels ?? []).length
    if ((m = /^labels not in \((.*)\)$/.exec(clause))) return !strs(m[1]!).some((l) => (f.labels ?? []).includes(l))
    throw new Error(`fake JQL cannot evaluate: ${clause}`)
  }

  const api: JiraApi = {
    baseUrl: 'https://acme.atlassian.net',
    myself: async () => ({ accountId: 'acc-agent', displayName: 'Agent' }),
    async searchIds(jql, max) {
      queries.push(jql)
      const [where, order] = jql.split(' ORDER BY ')
      const hits = [...issues.values()].filter((i) => splitTop(where!, ' AND ').every((c) => matches(i, c)))
      if (order === 'updated DESC') hits.sort((a, b) => b.fields.updated!.localeCompare(a.fields.updated!))
      return hits.slice(0, max).map((i) => i.id)
    },
    async getIssue(k) {
      const i = find(k)
      if (!i) return null
      const copy = structuredClone(i)
      const kids = [...issues.values()].filter((x) => x.fields.parent?.id === i.id)
      copy.fields.subtasks = kids.map((x) => ({ id: x.id, key: x.key }))
      // Like Jira's renderer, enough for headings: "h2. x" becomes <h2>x</h2>.
      const d = i.fields.description ?? ''
      copy.renderedFields = { description: d ? `<p>${d.replace(/^h([1-6])\. (.*)$/gm, '</p><h$1>$2</h$1><p>')}</p>` : '' }
      return copy
    },
    async createIssue(fields) {
      const project = projects.find((p) => p.id === (fields.project as { id: string }).id)!
      const id = String(++n)
      const key = `${project.key}-${n - 20000}`
      const type = fields.issuetype as { name?: string; id?: string }
      const parent = fields.parent as { id: string } | undefined
      const parentIssue = parent ? find(parent.id)! : undefined
      issues.set(id, {
        id,
        key,
        fields: {
          summary: fields.summary as string,
          description: (fields.description as string) || null,
          issuetype: type.id === '10003' ? { name: 'Subtask', subtask: true } : { name: type.name!, subtask: false },
          status: STATUS.new,
          labels: (fields.labels as string[]) ?? [],
          assignee: fields.assignee ? { accountId: (fields.assignee as { accountId: string }).accountId, displayName: 'Someone' } : null,
          created: now(),
          updated: now(),
          project,
          ...(parentIssue ? { parent: { id: parentIssue.id, key: parentIssue.key } } : {}),
          issuelinks: [],
        },
      })
      return { id, key }
    },
    async updateIssue(k, fields) {
      const i = find(k)!
      if ('labels' in fields) i.fields.labels = fields.labels as string[]
      if ('description' in fields) i.fields.description = fields.description as string
      touch(i)
    },
    transitions: async () => [
      { id: '11', name: 'To Do', to: STATUS.new },
      { id: '21', name: 'Start', to: STATUS.indeterminate },
      { id: '31', name: 'Finish', to: STATUS.done },
    ],
    async transition(k, id) {
      const i = find(k)!
      i.fields.status = id === '11' ? STATUS.new : id === '21' ? STATUS.indeterminate : STATUS.done
      touch(i)
    },
    addComment: async (k, body) => void comments.push({ key: find(k)!.key, body }),
    async linkIssues(type, inwardKey, outwardKey) {
      const a = find(inwardKey)!
      const b = find(outwardKey)!
      // "a blocks b": b shows inwardIssue a (is blocked by a); a shows outwardIssue b.
      b.fields.issuelinks!.push({ type: { name: type }, inwardIssue: { id: a.id, key: a.key } })
      a.fields.issuelinks!.push({ type: { name: type }, outwardIssue: { id: b.id, key: b.key } })
    },
    issueTypes: async () => [
      { id: '10001', name: 'Story', subtask: false },
      { id: '10002', name: 'Task', subtask: false },
      { id: '10003', name: 'Subtask', subtask: true },
      { id: '10004', name: 'Bug', subtask: false },
    ],
    findUser: async (q) => (q === 'jordan@example.com' ? 'acc-jordan' : null),
    listProjects: async () => projects.filter((p) => !access.hidden.has(p.key)).map((p) => ({ ...p })),
    async createProject(p) {
      if (!access.admin) throw denied('POST /rest/api/2/project')
      const proj = { id: String(10000 + projects.length), key: p.key, name: p.name }
      projects.push(proj)
      return proj
    },
    async deleteProject(k) {
      if (!access.admin) throw denied(`DELETE /rest/api/2/project/${k}`)
      const i = projects.findIndex((p) => p.id === k || p.key === k)
      if (i >= 0) projects.splice(i, 1)
    },
    async registerWebhook(p) {
      if (!access.admin) throw new TrackerError('Jira POST /rest/webhooks/1.0/webhook failed: 403 You do not have permission to create WebHook', 403)
      hooks.push(p)
    },
    async myPermissions(perms, key) {
      const sp = key ? visible(key) : undefined
      return Object.fromEntries(
        perms.map((k) => [
          k,
          k === 'ADMINISTER' ? access.admin : !!sp && (access.admin || k === 'BROWSE_PROJECTS' || !access.notAdmin.has(sp.key)),
        ]),
      )
    },
    async getSpace(key) {
      const p = visible(key)
      return p ? { ...p, style: access.style.get(p.key) ?? 'next-gen' } : null
    },
    async createFields(key, typeId) {
      const p = visible(key)!
      const type = typeId === '10001' ? 'Story' : typeId === '10002' ? 'Task' : typeId === '10004' ? 'Bug' : 'Subtask'
      return ['summary', 'description', ...((access.noLabels.get(p.key) ?? []).includes(type) ? [] : ['labels'])]
    },
    getProperty: async <T,>(key: string, prop: string) => (props.get(`${visible(key)?.key}/${prop}`) as T | undefined) ?? null,
    async setProperty(key, prop, value) {
      const p = visible(key)
      if (!p || (!access.admin && access.notAdmin.has(p.key))) throw new TrackerError('Jira PUT property failed: 403', 403)
      props.set(`${p.key}/${prop}`, value)
    },
    deleteProperty: async (key, prop) => void props.delete(`${visible(key)?.key}/${prop}`),
    async addToRole(key, role, accountId) {
      if (!access.roleApi) throw new TrackerError('Jira POST role failed: 403', 403)
      const p = projects.find((x) => x.key === key)!
      roleAdds.push({ key: p.key, accountId })
      access.notAdmin.delete(p.key)
      access.hidden.delete(p.key)
      return role.test('Administrator')
    },
  }
  const remove = (key: string) => issues.delete(find(key)!.id)
  return { api, issues, comments, queries, hooks, projects, remove, find, access, props, roleAdds }
}

// In-memory GitHub: repos with issues (open/closed, labels), sub-issues and hooks.
export function fakeGithub(owner = 'acme') {
  const repos: GhRepo[] = [{ id: 1, name: 'anchor', full_name: `${owner}/anchor`, has_issues: true }]
  const issues = new Map<string, GhIssue[]>()
  const comments: { repo: string; n: number; body: string }[] = []
  const subIssues: { repo: string; parent: number; child: number }[] = []
  const hooks: { repo: string; url: string; secret: string }[] = []
  let id = 900
  let tick = Date.parse('2026-12-07T00:00:00Z')
  const now = () => new Date((tick += 1000)).toISOString()
  const list = (repo: string) => issues.get(repo.toLowerCase()) ?? (issues.set(repo.toLowerCase(), []), issues.get(repo.toLowerCase())!)
  const get = (repo: string, n: number) => list(repo).find((i) => i.number === n)
  const names = (i: GhIssue) => i.labels.map((l) => (typeof l === 'string' ? l : l.name))

  const api: GithubIssuesApi = {
    me: async () => 'agent-bot',
    async listIssues(repo, q) {
      const want = q.labels ? q.labels.split(',') : []
      return list(repo)
        .filter((i) => q.state === 'all' || i.state === q.state)
        .filter((i) => want.every((l) => names(i).includes(l)))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, q.max)
        .map((i) => structuredClone(i))
    },
    getIssue: async (repo, n) => {
      const i = get(repo, n)
      return i ? structuredClone(i) : null
    },
    async createIssue(repo, i) {
      const issue: GhIssue = {
        id: ++id,
        number: list(repo).length + 1,
        title: i.title,
        body: i.body,
        state: 'open',
        labels: i.labels.map((name) => ({ name })),
        assignees: (i.assignees ?? []).map((login) => ({ login })),
        created_at: now(),
        updated_at: now(),
        html_url: `https://github.com/${repo}/issues/${list(repo).length + 1}`,
      }
      list(repo).push(issue)
      return structuredClone(issue)
    },
    async updateIssue(repo, n, patch) {
      const i = get(repo, n)!
      if (patch.body !== undefined) i.body = patch.body
      if (patch.state) i.state = patch.state
      if (patch.state_reason !== undefined) i.state_reason = patch.state_reason
      if (patch.state === 'open') i.state_reason = null
      if (patch.labels) i.labels = patch.labels.map((name) => ({ name }))
      i.updated_at = now()
    },
    addComment: async (repo, n, body) => void comments.push({ repo, n, body }),
    async addSubIssue(repo, parent, childIssueId) {
      subIssues.push({ repo, parent, child: list(repo).find((i) => i.id === childIssueId)!.number })
    },
    listRepos: async () => repos.map((r) => ({ ...r })),
    getRepo: async (full) => repos.find((r) => r.full_name.toLowerCase() === full.toLowerCase()) ?? null,
    async createRepo(o, name) {
      const r = { id: repos.length + 1, name, full_name: `${o}/${name}`, has_issues: true }
      repos.push(r)
      return r
    },
    async deleteRepo(full) {
      const i = repos.findIndex((r) => r.full_name === full)
      if (i >= 0) repos.splice(i, 1)
    },
    createHook: async (repo, url, secret) => void hooks.push({ repo, url, secret }),
  }
  const remove = (repo: string, n: number) => {
    const l = list(repo)
    l.splice(l.findIndex((i) => i.number === n), 1)
  }
  return { api, issues, comments, subIssues, hooks, repos, remove, get }
}
