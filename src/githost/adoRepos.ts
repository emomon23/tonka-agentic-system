import type { GitHost, PullRequest } from './types.js'
import { httpJson, originUrl, pollCi } from './util.js'

// Azure DevOps Repos as the code host: repos live in one ADO project (ADO_REPOS_PROJECT),
// pull requests are ADO pull requests and CI is Azure Pipelines. The PAT needs Code
// (read, write & manage) and Build (read).

const API = 'api-version=7.1'
const URL_RE = /^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/i
const OLD_RE = /^https:\/\/([^.]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/i

export function adoRepoOf(url: string): { org: string; project: string; repo: string } | null {
  const m = URL_RE.exec(url) ?? OLD_RE.exec(url)
  return m ? { org: m[1]!, project: decodeURIComponent(m[2]!), repo: decodeURIComponent(m[3]!).replace(/\.git$/, '') } : null
}

export function createAdoReposHost(opts: {
  org: string
  project: string
  pat: string
  fetch?: typeof fetch
  origin?: (dir: string) => Promise<string>
  pollMs?: number
}): GitHost {
  const f = opts.fetch ?? fetch
  const basic = Buffer.from(`:${opts.pat}`).toString('base64')
  const headers = { Authorization: `Basic ${basic}` }
  const origin = opts.origin ?? originUrl
  const e = encodeURIComponent
  const api = (org: string, project: string, path: string) => `https://dev.azure.com/${e(org)}/${e(project)}/_apis/${path}${path.includes('?') ? '&' : '?'}${API}`
  const web = (org: string, project: string, repo: string) => `https://dev.azure.com/${e(org)}/${e(project)}/_git/${e(repo)}`
  const repoInfo = (org: string, project: string, repo: string) =>
    httpJson<{ id: string; name: string; webUrl: string }>(f, 'GET', api(org, project, `git/repositories/${e(repo)}`), headers, undefined, true)
  const parse = (url: string) => {
    const r = adoRepoOf(url)
    if (!r) throw new Error(`${url} is not an Azure DevOps repo URL`)
    return r
  }

  return {
    kind: 'ado-repos',
    owner: opts.project,
    urlFor: (name) => web(opts.org, opts.project, name),
    owns: (url) => !!adoRepoOf(url),
    async createRepo(name) {
      const r = await httpJson<{ webUrl: string }>(f, 'POST', api(opts.org, opts.project, 'git/repositories'), headers, { name })
      return r?.webUrl ?? web(opts.org, opts.project, name)
    },
    async repoExists(url) {
      const r = adoRepoOf(url)
      return r ? !!(await repoInfo(r.org, r.project, r.repo).catch(() => null)) : false
    },
    canDeleteRepo: async () => null,
    // `ownerAndName` is "<project or owner>/<repo>"; the repo is looked up in ADO_REPOS_PROJECT.
    async deleteRepo(ownerAndName) {
      const name = ownerAndName.split('/').pop()!
      const info = await repoInfo(opts.org, opts.project, name)
      if (!info) return
      await httpJson(f, 'DELETE', api(opts.org, opts.project, `git/repositories/${info.id}`), headers)
    },
    async openPullRequest(dir, p: PullRequest) {
      const r = parse(await origin(dir))
      const pr = await httpJson<{ pullRequestId: number }>(f, 'POST', api(r.org, r.project, `git/repositories/${e(r.repo)}/pullrequests`), headers, {
        sourceRefName: `refs/heads/${p.head}`,
        targetRefName: `refs/heads/${p.base}`,
        title: p.title.slice(0, 400),
        description: p.body.slice(0, 4000),
      })
      return `${web(r.org, r.project, r.repo)}/pullrequest/${pr!.pullRequestId}`
    },
    async waitForCi(repoUrl, sha, timeoutMs = 40 * 60_000) {
      const r = adoRepoOf(repoUrl)
      if (!r) return { conclusion: 'unknown', workflows: [] }
      const info = await repoInfo(r.org, r.project, r.repo).catch(() => null)
      if (!info) return { conclusion: 'unknown', workflows: [] }
      type Build = { sourceVersion: string; status: string; result?: string; definition?: { name: string }; _links?: { web?: { href: string } } }
      return pollCi(
        async () => {
          const got = await httpJson<{ value: Build[] }>(
            f,
            'GET',
            api(r.org, r.project, `build/builds?repositoryId=${info.id}&repositoryType=TfsGit&$top=50&queryOrder=queueTimeDescending`),
            headers,
          )
          return (got?.value ?? [])
            .filter((b) => b.sourceVersion === sha)
            .map((b) => ({
              done: b.status === 'completed',
              ok: b.result === 'succeeded',
              conclusion: b.result ?? b.status,
              url: b._links?.web?.href,
              name: b.definition?.name ?? 'pipeline',
            }))
        },
        { timeoutMs, intervalMs: opts.pollMs ?? 20_000, graceMs: Math.min(5 * 60_000, timeoutMs) },
      )
    },
    gitAuth: () => ({ args: ['-c', `http.https://dev.azure.com/.extraheader=AUTHORIZATION: basic ${basic}`], secrets: [opts.pat, basic] }),
  }
}
