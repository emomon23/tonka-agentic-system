import type { GitHost } from './types.js'
import { originUrl } from './util.js'

// Several code hosts behind one GitHost: new repos go to `primary` (CODE_HOST); calls
// about an existing repo go to the host that owns its URL, so projects on GitHub,
// Azure DevOps Repos and GitLab can run side by side. git gets every host's credentials
// (each header is scoped to its host's URL).
export function combineHosts(primary: GitHost, others: GitHost[], origin: (dir: string) => Promise<string> = originUrl): GitHost {
  if (!others.length) return primary
  const all = [primary, ...others]
  const forUrl = (url: string) => all.find((h) => h.owns(url)) ?? primary
  return {
    kind: primary.kind,
    owner: primary.owner,
    urlFor: (name) => primary.urlFor(name),
    owns: (url) => all.some((h) => h.owns(url)),
    createRepo: (name, description) => primary.createRepo(name, description),
    repoExists: (url) => forUrl(url).repoExists(url),
    repoDescription: async (url) => (await forUrl(url).repoDescription?.(url)) ?? null,
    canPush: async (url) => (await forUrl(url).canPush?.(url)) ?? null,
    canDeleteRepo: () => primary.canDeleteRepo(),
    deleteRepo: (ownerAndName) => primary.deleteRepo(ownerAndName),
    openPullRequest: async (dir, pr) => forUrl(await origin(dir)).openPullRequest(dir, pr),
    waitForCi: (repoUrl, sha, timeoutMs) => forUrl(repoUrl).waitForCi(repoUrl, sha, timeoutMs),
    gitAuth: () => {
      const parts = all.map((h) => h.gitAuth())
      return { args: parts.flatMap((p) => p.args), secrets: parts.flatMap((p) => p.secrets) }
    },
  }
}
