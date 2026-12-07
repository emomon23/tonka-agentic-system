import type { GitHost, PullRequest } from './types.js'
import { httpJson, originUrl, pollCi } from './util.js'

// GitLab (gitlab.com or self-managed) as the code host: repos are GitLab projects under a
// group or user (GITLAB_NAMESPACE), pull requests are merge requests, CI is GitLab
// pipelines. The token needs the api scope.

export function createGitlabHost(opts: {
  baseUrl?: string
  token: string
  namespace: string
  fetch?: typeof fetch
  origin?: (dir: string) => Promise<string>
  pollMs?: number
}): GitHost {
  const base = (opts.baseUrl ?? 'https://gitlab.com').replace(/\/+$/, '')
  const host = new URL(base).host.toLowerCase()
  const f = opts.fetch ?? fetch
  const headers = { 'PRIVATE-TOKEN': opts.token }
  const origin = opts.origin ?? originUrl
  const basic = Buffer.from(`oauth2:${opts.token}`).toString('base64')
  const api = (path: string) => `${base}/api/v4${path}`
  const e = encodeURIComponent
  const pathOf = (url: string): string | null => {
    try {
      const u = new URL(url)
      if (u.host.toLowerCase() !== host) return null
      const basePath = new URL(base).pathname.replace(/\/+$/, '')
      const p = u.pathname.slice(basePath.length).replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').replace(/\/-\/.*$/, '')
      return p.includes('/') ? p : null
    } catch {
      return null
    }
  }
  const parse = (url: string) => {
    const p = pathOf(url)
    if (!p) throw new Error(`${url} is not a repo on ${base}`)
    return p
  }

  return {
    kind: 'gitlab',
    owner: opts.namespace,
    urlFor: (name) => `${base}/${opts.namespace}/${name}`,
    owns: (url) => !!pathOf(url),
    async createRepo(name, description) {
      const ns = await httpJson<{ id: number }>(f, 'GET', api(`/namespaces/${e(opts.namespace)}`), headers)
      const p = await httpJson<{ web_url: string }>(f, 'POST', api('/projects'), headers, { name, path: name, namespace_id: ns!.id, visibility: 'private', description })
      return p!.web_url
    },
    async repoExists(url) {
      const p = pathOf(url)
      return p ? !!(await httpJson(f, 'GET', api(`/projects/${e(p)}`), headers, undefined, true).catch(() => null)) : false
    },
    canDeleteRepo: async () => null,
    deleteRepo: async (ownerAndName) => void (await httpJson(f, 'DELETE', api(`/projects/${e(ownerAndName)}`), headers)),
    async openPullRequest(dir, p: PullRequest) {
      const path = parse(await origin(dir))
      const mr = await httpJson<{ web_url: string }>(f, 'POST', api(`/projects/${e(path)}/merge_requests`), headers, {
        source_branch: p.head,
        target_branch: p.base,
        title: p.title,
        description: p.body,
      })
      return mr!.web_url
    },
    async waitForCi(repoUrl, sha, timeoutMs = 40 * 60_000) {
      const path = pathOf(repoUrl)
      if (!path) return { conclusion: 'unknown', workflows: [] }
      const FINISHED = new Set(['success', 'failed', 'canceled', 'skipped'])
      return pollCi(
        async () => {
          const got = await httpJson<{ id: number; status: string; web_url: string; source?: string }[]>(f, 'GET', api(`/projects/${e(path)}/pipelines?sha=${e(sha)}`), headers)
          return (got ?? []).map((p) => ({
            done: FINISHED.has(p.status),
            ok: p.status === 'success' || p.status === 'skipped',
            conclusion: p.status,
            url: p.web_url,
            name: `pipeline ${p.id}`,
          }))
        },
        { timeoutMs, intervalMs: opts.pollMs ?? 20_000, graceMs: Math.min(5 * 60_000, timeoutMs) },
      )
    },
    gitAuth: () => ({ args: ['-c', `http.${base}/.extraheader=AUTHORIZATION: basic ${basic}`], secrets: [opts.token, basic] }),
  }
}
