import { TrackerError } from '../types.js'

// The Jira REST calls the Jira tracker needs (Jira Cloud; Data Center works where the
// endpoints match). Issues are read and written through API v2, whose description and
// comment bodies are wiki-markup strings; search uses the v3 JQL endpoint and falls back
// to v2 /search on servers without it.

export interface JiraUser {
  accountId: string
  displayName?: string
  emailAddress?: string
}

export interface JiraIssueLink {
  type: { name: string }
  inwardIssue?: { id: string; key: string }
  outwardIssue?: { id: string; key: string }
}

export interface JiraIssue {
  id: string
  key: string
  fields: {
    summary?: string
    description?: string | null
    issuetype?: { name: string; subtask?: boolean }
    status?: { name: string; statusCategory?: { key: string } }
    labels?: string[]
    assignee?: JiraUser | null
    created?: string
    updated?: string
    project?: { id: string; key: string; name: string }
    parent?: { id: string; key: string }
    subtasks?: { id: string; key: string }[]
    issuelinks?: JiraIssueLink[]
  }
  renderedFields?: { description?: string | null }
}

export interface JiraProject {
  id: string
  key: string
  name: string
}

export interface JiraTransition {
  id: string
  name: string
  to: { name: string; statusCategory?: { key: string } }
}

export interface JiraApi {
  readonly baseUrl: string
  myself(): Promise<JiraUser>
  // Issue ids matching a JQL query, in its order.
  searchIds(jql: string, max: number): Promise<string[]>
  getIssue(idOrKey: string): Promise<JiraIssue | null> // with renderedFields
  createIssue(fields: Record<string, unknown>): Promise<{ id: string; key: string }>
  updateIssue(idOrKey: string, fields: Record<string, unknown>): Promise<void>
  transitions(idOrKey: string): Promise<JiraTransition[]>
  transition(idOrKey: string, transitionId: string): Promise<void>
  addComment(idOrKey: string, body: string): Promise<void>
  // "<inward> blocks <outward>" for type Blocks.
  linkIssues(type: string, inwardKey: string, outwardKey: string): Promise<void>
  issueTypes(projectKey: string): Promise<{ id: string; name: string; subtask: boolean }[]>
  findUser(query: string): Promise<string | null> // accountId
  listProjects(): Promise<JiraProject[]>
  createProject(p: { key: string; name: string; description: string; leadAccountId: string }): Promise<JiraProject>
  deleteProject(idOrKey: string): Promise<void>
  registerWebhook(p: { name: string; url: string; jql: string; secret: string }): Promise<void>
}

export function createJiraApi(opts: { baseUrl: string; email: string; token: string; fetch?: typeof fetch; projectTemplate?: string }): JiraApi {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const f = opts.fetch ?? fetch
  const auth = `Basic ${Buffer.from(`${opts.email}:${opts.token}`).toString('base64')}`

  async function call<T>(method: string, path: string, body?: unknown, okMissing = false): Promise<T | null> {
    const res = await f(`${base}${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (okMissing && res.status === 404) return null
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new TrackerError(`Jira ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`, res.status)
    }
    if (res.status === 204) return null
    const text = await res.text()
    return (text ? JSON.parse(text) : null) as T
  }
  const enc = encodeURIComponent

  return {
    baseUrl: base,
    myself: async () => (await call<JiraUser>('GET', '/rest/api/2/myself'))!,

    async searchIds(jql, max) {
      const ids: string[] = []
      try {
        let nextPageToken: string | undefined
        do {
          const r = await call<{ issues: { id: string }[]; nextPageToken?: string }>('POST', '/rest/api/3/search/jql', {
            jql,
            fields: ['id'],
            maxResults: Math.min(100, max - ids.length),
            ...(nextPageToken ? { nextPageToken } : {}),
          })
          ids.push(...r!.issues.map((i) => i.id))
          nextPageToken = r!.nextPageToken
        } while (nextPageToken && ids.length < max)
        return ids
      } catch (e) {
        if (!(e instanceof TrackerError) || (e.status !== 404 && e.status !== 405)) throw e
      }
      // Older servers: offset paging on /rest/api/2/search.
      for (let startAt = 0; ids.length < max; ) {
        const r = await call<{ issues: { id: string }[]; total: number }>('POST', '/rest/api/2/search', { jql, fields: ['id'], startAt, maxResults: Math.min(100, max - ids.length) })
        ids.push(...r!.issues.map((i) => i.id))
        startAt += r!.issues.length
        if (!r!.issues.length || startAt >= r!.total) break
      }
      return ids
    },

    getIssue: (k) =>
      call<JiraIssue>(
        'GET',
        `/rest/api/2/issue/${enc(k)}?expand=renderedFields&fields=summary,description,issuetype,status,labels,assignee,created,updated,project,parent,subtasks,issuelinks`,
        undefined,
        true,
      ),
    createIssue: async (fields) => (await call<{ id: string; key: string }>('POST', '/rest/api/2/issue', { fields }))!,
    updateIssue: async (k, fields) => void (await call('PUT', `/rest/api/2/issue/${enc(k)}`, { fields })),
    transitions: async (k) => (await call<{ transitions: JiraTransition[] }>('GET', `/rest/api/2/issue/${enc(k)}/transitions`))!.transitions,
    transition: async (k, id) => void (await call('POST', `/rest/api/2/issue/${enc(k)}/transitions`, { transition: { id } })),
    addComment: async (k, body) => void (await call('POST', `/rest/api/2/issue/${enc(k)}/comment`, { body })),
    linkIssues: async (type, inwardKey, outwardKey) =>
      void (await call('POST', '/rest/api/2/issueLink', { type: { name: type }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } })),
    async issueTypes(projectKey) {
      const r = await call<{ issueTypes?: { id: string; name: string; subtask: boolean }[]; values?: { id: string; name: string; subtask: boolean }[] }>(
        'GET',
        `/rest/api/2/issue/createmeta/${enc(projectKey)}/issuetypes`,
      )
      return (r!.issueTypes ?? r!.values ?? []).map((t) => ({ id: t.id, name: t.name, subtask: !!t.subtask }))
    },
    async findUser(query) {
      const r = await call<JiraUser[]>('GET', `/rest/api/2/user/search?query=${enc(query)}`)
      return r?.[0]?.accountId ?? null
    },
    async listProjects() {
      const out: JiraProject[] = []
      for (let startAt = 0; ; ) {
        const r = await call<{ values: JiraProject[]; isLast?: boolean }>('GET', `/rest/api/2/project/search?startAt=${startAt}&maxResults=50`)
        out.push(...r!.values.map((p) => ({ id: p.id, key: p.key, name: p.name })))
        startAt += r!.values.length
        if (r!.isLast !== false || !r!.values.length) break
      }
      return out
    },
    async createProject(p) {
      const r = await call<{ id: number | string; key: string }>('POST', '/rest/api/2/project', {
        key: p.key,
        name: p.name,
        description: p.description,
        leadAccountId: p.leadAccountId,
        projectTypeKey: 'software',
        projectTemplateKey: opts.projectTemplate ?? 'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic',
      })
      return { id: String(r!.id), key: r!.key, name: p.name }
    },
    deleteProject: async (k) => void (await call('DELETE', `/rest/api/2/project/${enc(k)}`)),
    registerWebhook: async (p) =>
      void (await call('POST', '/rest/webhooks/1.0/webhook', {
        name: p.name,
        url: p.url,
        events: ['jira:issue_created', 'jira:issue_updated', 'jira:issue_deleted'],
        filters: { 'issue-related-events-section': p.jql },
        excludeBody: false,
        secret: p.secret,
      })),
  }
}
