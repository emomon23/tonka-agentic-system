import { existsSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withLock, repoKey } from '../util/locks.js'
import { run, type ExecResult } from '../util/exec.js'

// Git operations run by orchestrator code (never by an agent). The code host's token is
// passed per command as an HTTP header and is never written to .git/config.

// Default commit identity; the engine passes GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL.
export const AGENT_AUTHOR = { name: 'Agentic System', email: 'agents@localhost' }

export interface Git {
  clone(repoUrl: string, dir: string): Promise<void>
  // A project with no GitHub repo: a new repo in dir whose origin is a local bare repo
  // (bareDir), so fetch/push/merge/worktrees work exactly as with GitHub.
  initLocal(dir: string, bareDir: string): Promise<void>
  originUrl(dir: string): Promise<string | null>
  setOrigin(dir: string, url: string): Promise<void>
  // Pushes a branch from dir to any URL (used to move local history to a new GitHub repo).
  pushTo(dir: string, url: string, branch: string, srcRef?: string): Promise<void>
  isEmptyRepo(dir: string): Promise<boolean>
  hasAppFiles(dir: string): Promise<boolean>
  ensureBranch(dir: string, branch: string): Promise<void>
  commitAll(dir: string, message: string): Promise<string | null>
  push(dir: string, branch: string): Promise<void>
  head(dir: string): Promise<string | null>
  changedFiles(dir: string): Promise<string[]>
  // Story pipeline:
  fetch(dir: string): Promise<void>
  // Fetches and fast-forwards the checked-out `branch` to origin/<branch>; returns HEAD.
  // Refuses (throws) if the folder has local changes or commits that aren't on origin.
  fastForward?(dir: string, branch: string): Promise<string>
  // Discards local changes and commits: the clone matches origin/<branch> again.
  resetToOrigin?(dir: string, branch: string): Promise<void>
  // Creates (or reuses) a worktree at `path` on `branch`, starting from origin/<base>.
  addWorktree(dir: string, path: string, branch: string, base: string): Promise<void>
  removeWorktree(dir: string, path: string): Promise<void>
  // Merges `branch` into origin/<base> with --no-ff in a scratch worktree and pushes it.
  mergeAndPush(dir: string, branch: string, base: string, message: string, scratchPath: string): Promise<string>
  // Moves the project folder (what host-runner builds) to `sha` on `branch`. Refuses,
  // without changing anything, if the folder has uncommitted changes to tracked files,
  // is on another branch, or has commits that were never pushed.
  syncTo(dir: string, branch: string, sha: string): Promise<void>
  // Brings origin/<base> into the story branch checked out in `wt`. Fetches first (on
  // the main clone `dir`). Returns upToDate when the branch already contains it; on a
  // conflict the merge is left in progress and the conflicted files are returned.
  mergeBaseInto(dir: string, wt: string, base: string): Promise<{ upToDate: boolean; conflicts: string[] }>
  abortMerge(wt: string): Promise<void>
  // The content of `path` at `ref` (e.g. origin/main), or null if it isn't there.
  readAtRef?(dir: string, ref: string, path: string): Promise<string | null>
  // Files the branch checked out in `wt` changes compared with origin/<base>.
  diffFiles?(wt: string, base: string): Promise<string[]>
  // `git diff --numstat` of the branch in `wt` against origin/<base> (for reporting).
  diffNumstat?(wt: string, base: string): Promise<string>
  // Commits one file onto <base> directly (fetch, detached scratch worktree, commit, push),
  // e.g. a dashboard change to .agents/project.yaml. Returns the new sha, or null if the
  // file already had that content.
  commitFileToBase?(dir: string, base: string, path: string, content: string, message: string, scratchPath: string): Promise<string | null>
  // Promotion (src/deploy): the release worktree at `path`, detached at `sha` (created if
  // missing). Production is built from it, so staging keeps using the main folder.
  checkoutRelease?(dir: string, path: string, sha: string): Promise<void>
  // CI-hosted promotion: tag `sha` and push the tag (the production workflow runs on it).
  tagAndPush?(dir: string, tag: string, sha: string): Promise<void>
}

const IGNORABLE = /^(readme(\..*)?|license(\..*)?|\.gitignore|\.gitattributes|\.git)$/i

// Config every engine git command carries, whatever the repo's own config says.
export const GIT_SAFETY = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

// The only environment engine git gets: no engine secrets (the code host token goes in
// per command through authArgs). Proxy and CA settings pass through so networks that
// need them still work.
const GIT_ENV_PASS = /^(PATH|HOME|LANG|LC_ALL|TZ|TMPDIR|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|GIT_SSL_CAINFO|NODE_EXTRA_CA_CERTS)$/
export function gitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
  for (const [k, v] of Object.entries(source)) if (v !== undefined && GIT_ENV_PASS.test(k)) env[k] = v
  return env
}

export interface GitIdentity {
  name: string
  email: string
}

// `auth` comes from the project's code host (GitHost.gitAuth); `author` signs the agents' commits.
export function createGit(auth: { args: string[]; secrets: string[] } = { args: [], secrets: [] }, author: GitIdentity = AGENT_AUTHOR): Git {
  const secrets = auth.secrets
  const authArgs = auth.args
  // Hooks and fsmonitor are off: an agent can write to a worktree's .git, and anything
  // git runs from there would run here, in the engine.
  const identity = [...GIT_SAFETY, '-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`]
  // One git command at a time per repository: stories running in parallel share the
  // main clone's .git (refs, packs, worktree list).
  const git = (dir: string | undefined, args: string[], auth = false): Promise<ExecResult> =>
    withLock(repoKey(dir), () =>
      run('git', [...(auth ? authArgs : []), ...identity, ...args], {
        cwd: dir,
        secrets,
        timeoutMs: 10 * 60_000,
        env: gitEnv(),
      }),
    )

  return {
    async clone(repoUrl, dir) {
      if (existsSync(join(dir, '.git'))) {
        // Already cloned (resumed run): fetch so pushes don't conflict.
        await git(dir, ['fetch', '--prune', 'origin'], true).catch(() => undefined)
        return
      }
      // Azure DevOps clone URLs are the web URL itself; GitHub and GitLab take .git.
      const url = /\/_git\//.test(repoUrl) ? repoUrl.replace(/\/+$/, '') : repoUrl.replace(/\/?$/, '.git').replace(/\.git\.git$/, '.git')
      await git(undefined, ['clone', url, dir], true)
    },
    async initLocal(dir, bareDir) {
      if (!existsSync(join(bareDir, 'HEAD'))) {
        await mkdir(bareDir, { recursive: true })
        await git(undefined, ['init', '--bare', '-b', 'main', bareDir])
      }
      if (!existsSync(join(dir, '.git'))) {
        await mkdir(dir, { recursive: true })
        await git(undefined, ['init', '-b', 'main', dir])
      }
      const origin = await git(dir, ['remote', 'get-url', 'origin']).then((r) => r.stdout.trim(), () => '')
      if (!origin) await git(dir, ['remote', 'add', 'origin', bareDir])
      else if (origin !== bareDir) throw new Error(`${dir} already has origin ${origin}`)
    },
    async originUrl(dir) {
      return git(dir, ['remote', 'get-url', 'origin']).then((r) => r.stdout.trim() || null, () => null)
    },
    async setOrigin(dir, url) {
      await git(dir, ['remote', 'set-url', 'origin', url])
    },
    async pushTo(dir, url, branch, srcRef = `refs/heads/${branch}`) {
      await git(dir, ['push', url, `${srcRef}:refs/heads/${branch}`], true)
    },
    async isEmptyRepo(dir) {
      try {
        await git(dir, ['rev-parse', '--verify', 'HEAD'])
        return false
      } catch {
        return true
      }
    },
    async hasAppFiles(dir) {
      const entries = await readdir(dir)
      return entries.some((e) => !IGNORABLE.test(e))
    },
    async ensureBranch(dir, branch) {
      await git(dir, ['checkout', '-B', branch])
    },
    async commitAll(dir, message) {
      await git(dir, ['add', '-A'])
      const status = await git(dir, ['status', '--porcelain'])
      if (!status.stdout.trim()) return null
      await git(dir, ['commit', '-m', message])
      return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
    },
    async push(dir, branch) {
      await git(dir, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], true)
    },
    async head(dir) {
      try {
        return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
      } catch {
        return null
      }
    },
    async fetch(dir) {
      await git(dir, ['fetch', '--prune', 'origin'], true)
    },
    async fastForward(dir, branch) {
      await git(dir, ['fetch', '--prune', 'origin', branch], true)
      await git(dir, ['checkout', '-q', branch])
      await git(dir, ['merge', '--ff-only', '-q', `origin/${branch}`])
      return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
    },
    async resetToOrigin(dir, branch) {
      await git(dir, ['fetch', '--prune', 'origin', branch], true).catch(() => undefined)
      await git(dir, ['checkout', '-q', '-B', branch, `origin/${branch}`])
      await git(dir, ['reset', '-q', '--hard', `origin/${branch}`])
      await git(dir, ['clean', '-q', '-fd'])
    },
    async addWorktree(dir, path, branch, base) {
      if (existsSync(join(path, '.git'))) return
      await git(dir, ['worktree', 'prune'])
      const remoteBranch = await git(dir, ['ls-remote', '--heads', 'origin', branch], true)
      if (remoteBranch.stdout.trim()) {
        // Resumed story whose branch was pushed before: continue from it.
        await git(dir, ['worktree', 'add', '-B', branch, path, `origin/${branch}`])
      } else {
        await git(dir, ['worktree', 'add', '-B', branch, path, `origin/${base}`])
      }
    },
    async removeWorktree(dir, path) {
      await git(dir, ['worktree', 'remove', '--force', path]).catch(() => undefined)
      await git(dir, ['worktree', 'prune']).catch(() => undefined)
    },
    async mergeAndPush(dir, branch, base, message, scratchPath) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await git(dir, ['fetch', 'origin', base], true)
        await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
        await git(dir, ['worktree', 'add', '--detach', scratchPath, `origin/${base}`])
        try {
          await git(scratchPath, ['merge', '--no-ff', '-m', message, branch])
        } catch (e) {
          await git(scratchPath, ['merge', '--abort']).catch(() => undefined)
          await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
          throw new Error(`merge conflict merging ${branch} into ${base}: ${(e as Error).message}`)
        }
        const sha = (await git(scratchPath, ['rev-parse', 'HEAD'])).stdout.trim()
        try {
          await git(scratchPath, ['push', 'origin', `HEAD:refs/heads/${base}`], true)
          await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
          return sha
        } catch (e) {
          await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
          if (attempt === 3) throw e // base moved three times in a row, or the push is refused
        }
      }
      throw new Error('unreachable')
    },
    async syncTo(dir, branch, sha) {
      const current = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
      if (current !== branch) throw new Error(`the project folder is on "${current}", not ${branch}; left it as it is`)
      const dirty = (await git(dir, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
      if (dirty) throw new Error(`the project folder has uncommitted changes; left it as it is:\n${dirty.slice(0, 500)}`)
      await git(dir, ['fetch', 'origin', branch], true)
      const unpushed = (await git(dir, ['rev-list', `origin/${branch}..HEAD`])).stdout.trim()
      if (unpushed) throw new Error(`the project folder has commits on ${branch} that are not on GitHub; left it as it is`)
      await git(dir, ['cat-file', '-e', `${sha}^{commit}`])
      await git(dir, ['checkout', '-B', branch, sha])
    },
    async checkoutRelease(dir, path, sha) {
      await git(dir, ['fetch', 'origin'], true)
      await git(dir, ['cat-file', '-e', `${sha}^{commit}`])
      if (!existsSync(join(path, '.git'))) {
        await git(dir, ['worktree', 'prune'])
        await git(dir, ['worktree', 'add', '--detach', path, sha])
      } else {
        await git(path, ['checkout', '--detach', '--force', sha])
      }
    },
    async tagAndPush(dir, tag, sha) {
      await git(dir, ['fetch', 'origin'], true)
      await git(dir, ['tag', '-a', tag, '-m', `Promoted to production (${tag})`, sha])
      await git(dir, ['push', 'origin', `refs/tags/${tag}`], true)
    },
    async mergeBaseInto(dir, wt, base) {
      await git(dir, ['fetch', 'origin', base], true)
      const contained = await git(wt, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD']).then(
        () => true,
        () => false,
      )
      if (contained) return { upToDate: true, conflicts: [] }
      try {
        await git(wt, ['merge', '--no-edit', '-m', `Merge ${base} into the story branch`, `origin/${base}`])
        return { upToDate: false, conflicts: [] }
      } catch (e) {
        const conflicts = (await git(wt, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        if (!conflicts.length) throw e
        return { upToDate: false, conflicts }
      }
    },
    async abortMerge(wt) {
      await git(wt, ['merge', '--abort']).catch(() => undefined)
    },
    async readAtRef(dir, ref, path) {
      try {
        return (await git(dir, ['show', `${ref}:${path}`])).stdout
      } catch {
        return null
      }
    },

    async diffFiles(wt, base) {
      const out = await git(wt, ['diff', '--name-only', '--no-renames', `origin/${base}...HEAD`])
      return out.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    },

    async diffNumstat(wt, base) {
      return (await git(wt, ['diff', '--numstat', '--no-renames', `origin/${base}...HEAD`])).stdout
    },

    async commitFileToBase(dir, base, path, content, message, scratchPath) {
      // (Each git command takes the repo lock itself; callers serialize with the ship lane.)
      for (let attempt = 1; ; attempt++) {
        await git(dir, ['fetch', 'origin', base], true)
        await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
        await git(dir, ['worktree', 'add', '--detach', scratchPath, `origin/${base}`])
        try {
          const file = join(scratchPath, path)
          await mkdir(join(file, '..'), { recursive: true })
          await writeFile(file, content)
          await git(scratchPath, ['add', '--', path])
          if (!(await git(scratchPath, ['status', '--porcelain'])).stdout.trim()) return null
          await git(scratchPath, ['commit', '-m', message])
          const sha = (await git(scratchPath, ['rev-parse', 'HEAD'])).stdout.trim()
          try {
            await git(scratchPath, ['push', 'origin', `HEAD:refs/heads/${base}`], true)
            return sha
          } catch (e) {
            if (attempt >= 3) throw e // someone pushed meanwhile: start again from the new tip
          }
        } finally {
          await git(dir, ['worktree', 'remove', '--force', scratchPath]).catch(() => undefined)
        }
      }
    },

    async changedFiles(dir) {
      const out = await git(dir, ['status', '--porcelain'])
      return out.stdout
        .split('\n')
        .map((l) => l.slice(3).trim())
        .filter(Boolean)
    },
  }
}
