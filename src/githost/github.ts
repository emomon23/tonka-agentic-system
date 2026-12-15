import { run } from '../util/exec.js'
import type { CiResult, GitHost, PullRequest } from './types.js'

// GitHub through the gh CLI. The token goes to gh as GH_TOKEN and to git as an HTTP
// header per command; it is never written to disk.

const REPO_RE = /github\.com[/:]([^/]+)\/([^/.\s]+)/

export function githubRepoOf(url: string): string | null {
  const m = REPO_RE.exec(url)
  return m ? `${m[1]}/${m[2]}` : null
}

export function createGithubHost(opts: { token?: string; owner: string }): GitHost {
  const { token, owner } = opts
  const env = (timeoutMs = 60_000, cwd?: string) => {
    if (!token) throw new Error('GITHUB_TOKEN is not set')
    return { cwd, secrets: [token], env: { ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: '1' }, timeoutMs }
  }
  const basic = token ? Buffer.from(`x-access-token:${token}`).toString('base64') : ''

  return {
    kind: 'github',
    owner,
    urlFor: (name) => `https://github.com/${owner}/${name}`,
    owns: (url) => REPO_RE.test(url),

    async createRepo(name, description) {
      const full = `${owner}/${name}`
      await run('gh', ['repo', 'create', full, '--private', '--description', description], env())
      return `https://github.com/${full}`
    },

    async repoExists(url) {
      const repo = githubRepoOf(url)
      if (!repo || !token) return false
      return run('gh', ['repo', 'view', repo, '--json', 'name'], env()).then(
        () => true,
        () => false,
      )
    },

    async repoDescription(url) {
      const repo = githubRepoOf(url)
      if (!repo || !token) return null
      return run('gh', ['repo', 'view', repo, '--json', 'description', '--jq', '.description'], env()).then(
        (r) => r.stdout.trim(),
        () => null,
      )
    },

    async canPush(url) {
      const repo = githubRepoOf(url)
      if (!repo || !token) return null
      return run('gh', ['api', `repos/${repo}`, '--jq', '.permissions.push'], env()).then(
        (r) => (r.stdout.trim() === 'true' ? true : r.stdout.trim() === 'false' ? false : null),
        () => null,
      )
    },

    // Classic tokens list their scopes; null when they can't be read (e.g. fine-grained tokens).
    async canDeleteRepo() {
      try {
        const r = await run('gh', ['api', '-i', 'user'], env())
        const m = /^x-oauth-scopes:\s*(.*)$/im.exec(r.stdout)
        return m ? m[1]!.split(',').map((x) => x.trim()).includes('delete_repo') : null
      } catch {
        return null
      }
    },

    async deleteRepo(ownerAndName) {
      await run('gh', ['repo', 'delete', ownerAndName, '--yes'], env())
    },

    async openPullRequest(dir, p: PullRequest) {
      const res = await run('gh', ['pr', 'create', '--base', p.base, '--head', p.head, '--title', p.title, '--body', p.body], env(120_000, dir))
      return res.stdout.trim().split('\n').pop() ?? ''
    },

    async waitForCi(repoUrl, sha, timeoutMs = 40 * 60_000): Promise<CiResult> {
      const repo = githubRepoOf(repoUrl)
      if (!repo || !token) return { conclusion: 'unknown', workflows: [] }
      const started = Date.now()
      const deadline = started + timeoutMs
      let seen = false
      while (Date.now() < deadline) {
        const res = await run('gh', ['run', 'list', '-R', repo, '--commit', sha, '--json', 'status,conclusion,url,workflowName'], env()).catch(() => null)
        const runs = res ? (JSON.parse(res.stdout || '[]') as { status: string; conclusion: string; url: string; workflowName: string }[]) : []
        if (runs.length) seen = true
        if (seen && runs.every((r) => r.status === 'completed')) {
          const failed = runs.find((r) => r.conclusion !== 'success' && r.conclusion !== 'skipped')
          return { conclusion: failed ? failed.conclusion : 'success', url: (failed ?? runs[0])?.url, workflows: runs.map((r) => r.workflowName) }
        }
        if (!seen && Date.now() > started + 5 * 60_000) return { conclusion: 'no-workflow', workflows: [] }
        await new Promise((r) => setTimeout(r, 20_000))
      }
      return { conclusion: 'timed-out', workflows: [] }
    },

    gitAuth: () =>
      token ? { args: ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`], secrets: [token, basic] } : { args: [], secrets: [] },
  }
}
