import { TrackerError } from '../types.js'

// The GitHub REST calls the GitHub Issues tracker needs.

export interface GhIssue {
  id: number
  number: number
  title: string
  body?: string | null
  state: 'open' | 'closed'
  state_reason?: string | null
  labels: ({ name: string } | string)[]
  assignees?: { login: string }[]
  user?: { login: string } | null
  created_at: string
  updated_at: string
  html_url: string
  pull_request?: unknown
}

export interface GhRepo {
  id: number
  name: string
  full_name: string
  has_issues?: boolean
  archived?: boolean
}

export interface GithubIssuesApi {
  me(): Promise<string> // login
  listIssues(repo: string, q: { state: 'open' | 'closed' | 'all'; labels?: string; max: number }): Promise<GhIssue[]>
  getIssue(repo: string, n: number): Promise<GhIssue | null>
  createIssue(repo: string, i: { title: string; body: string; labels: string[]; assignees?: string[] }): Promise<GhIssue>
  updateIssue(repo: string, n: number, patch: { body?: string; state?: 'open' | 'closed'; state_reason?: string; labels?: string[] }): Promise<void>
  addComment(repo: string, n: number, body: string): Promise<void>
  addSubIssue(repo: string, parent: number, childIssueId: number): Promise<void>
  listRepos(owner: string): Promise<GhRepo[]>
  getRepo(fullName: string): Promise<GhRepo | null>
  createRepo(owner: string, name: string, description: string): Promise<GhRepo>
  deleteRepo(fullName: string): Promise<void>
  createHook(repo: string, url: string, secret: string): Promise<void>
}

export function createGithubIssuesApi(opts: { token: string; apiUrl?: string; fetch?: typeof fetch }): GithubIssuesApi {
  const base = (opts.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const f = opts.fetch ?? fetch

  async function call<T>(method: string, path: string, body?: unknown, okMissing = false): Promise<T | null> {
    const res = await f(path.startsWith('http') ? path : `${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (okMissing && (res.status === 404 || res.status === 410)) return null
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new TrackerError(`GitHub ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`, res.status)
    }
    if (res.status === 204) return null
    const text = await res.text()
    return (text ? JSON.parse(text) : null) as T
  }
  const repoPath = (repo: string) => repo.split('/').map(encodeURIComponent).join('/')
  const owner = async (o: string) => (await call<{ type: string }>('GET', `/users/${encodeURIComponent(o)}`))!

  return {
    me: async () => (await call<{ login: string }>('GET', '/user'))!.login,
    async listIssues(repo, q) {
      const out: GhIssue[] = []
      for (let page = 1; out.length < q.max && page <= 20; page++) {
        const params = new URLSearchParams({ state: q.state, per_page: '100', page: String(page), sort: 'updated', direction: 'desc' })
        if (q.labels) params.set('labels', q.labels)
        const got = (await call<GhIssue[]>('GET', `/repos/${repoPath(repo)}/issues?${params}`))!
        out.push(...got.filter((i) => !i.pull_request))
        if (got.length < 100) break
      }
      return out.slice(0, q.max)
    },
    getIssue: async (repo, n) => {
      const i = await call<GhIssue>('GET', `/repos/${repoPath(repo)}/issues/${n}`, undefined, true)
      return i && !i.pull_request ? i : null
    },
    createIssue: async (repo, i) => (await call<GhIssue>('POST', `/repos/${repoPath(repo)}/issues`, i))!,
    updateIssue: async (repo, n, patch) => void (await call('PATCH', `/repos/${repoPath(repo)}/issues/${n}`, patch)),
    addComment: async (repo, n, body) => void (await call('POST', `/repos/${repoPath(repo)}/issues/${n}/comments`, { body })),
    addSubIssue: async (repo, parent, childIssueId) => void (await call('POST', `/repos/${repoPath(repo)}/issues/${parent}/sub_issues`, { sub_issue_id: childIssueId })),
    async listRepos(o) {
      const isOrg = (await owner(o)).type === 'Organization'
      const out: GhRepo[] = []
      for (let page = 1; page <= 10; page++) {
        // For a user, /user/repos also returns private repos (filtered to that owner).
        const path = isOrg ? `/orgs/${encodeURIComponent(o)}/repos?per_page=100&page=${page}` : `/user/repos?per_page=100&page=${page}&affiliation=owner`
        const got = (await call<(GhRepo & { owner?: { login: string } })[]>('GET', path))!
        out.push(...got.filter((r) => isOrg || r.owner?.login.toLowerCase() === o.toLowerCase()))
        if (got.length < 100) break
      }
      return out
    },
    getRepo: (full) => call<GhRepo>('GET', `/repos/${repoPath(full)}`, undefined, true),
    async createRepo(o, name, description) {
      const isOrg = (await owner(o)).type === 'Organization'
      return (await call<GhRepo>('POST', isOrg ? `/orgs/${encodeURIComponent(o)}/repos` : '/user/repos', { name, description, private: true, has_issues: true }))!
    },
    deleteRepo: async (full) => void (await call('DELETE', `/repos/${repoPath(full)}`)),
    createHook: async (repo, url, secret) =>
      void (await call('POST', `/repos/${repoPath(repo)}/hooks`, { name: 'web', active: true, events: ['issues'], config: { url, content_type: 'json', secret } })),
  }
}
