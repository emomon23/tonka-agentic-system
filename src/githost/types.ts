// Where a project's code lives. Every code host (GitHub today; Azure DevOps Repos and
// GitLab next) is reached through a `GitHost`; nothing else runs `gh` or calls a host's
// REST API. Plain git (clone, fetch, push, worktrees) stays in src/bootstrap/git.ts and
// gets its credentials from `gitAuth`.

export interface PullRequest {
  base: string
  head: string
  title: string
  body: string // markdown
}

export interface CiResult {
  // success | failure | cancelled | ... | no-workflow | timed-out | unknown
  conclusion: string
  url?: string
  workflows: string[]
}

export interface GitHost {
  readonly kind: 'github' | 'ado-repos' | 'gitlab'
  // The user, org, group or ADO project new repos are created under.
  readonly owner: string
  // The web URL a new repo called `name` would have under the configured owner.
  urlFor(name: string): string
  // Whether a URL belongs to this host (so the engine can tell its repos from others).
  owns(repoUrl: string): boolean
  createRepo(name: string, description: string): Promise<string> // returns the repo URL
  repoExists(repoUrl: string): Promise<boolean>
  // A repo's description, or null when it doesn't exist (optional; GitHub only for now).
  repoDescription?(repoUrl: string): Promise<string | null>
  // Whether the token may push to this repo (null = can't tell). Optional; GitHub only for now.
  canPush?(repoUrl: string): Promise<boolean | null>
  // null when the token's rights can't be read.
  canDeleteRepo(): Promise<boolean | null>
  deleteRepo(ownerAndName: string): Promise<void>
  // `dir` is a clone or worktree whose `head` branch is already pushed to its origin (a
  // repo on this host). Returns the pull request (merge request) URL.
  openPullRequest(dir: string, pr: PullRequest): Promise<string>
  // Waits for the CI runs a commit triggered (deploy workflows) to finish.
  waitForCi(repoUrl: string, sha: string, timeoutMs?: number): Promise<CiResult>
  // Extra `git -c ...` arguments that authenticate HTTPS git commands against this host.
  gitAuth(): { args: string[]; secrets: string[] }
}
