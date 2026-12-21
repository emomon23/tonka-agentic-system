import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createGit } from '../src/bootstrap/git.js'

// Git.syncTo against real repositories: the project folder host-runner builds from.
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

function repos() {
  const root = mkdtempSync(join(tmpdir(), 'sync-'))
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  const folder = join(root, 'folder')
  sh(root, 'init', '--bare', '-b', 'main', origin)
  sh(root, 'clone', origin, work)
  writeFileSync(join(work, 'a.txt'), 'one')
  sh(work, 'add', '.')
  sh(work, 'commit', '-m', 'one')
  sh(work, 'push', 'origin', 'HEAD:main')
  const first = sh(work, 'rev-parse', 'HEAD')
  sh(root, 'clone', origin, folder)
  writeFileSync(join(work, 'a.txt'), 'two')
  sh(work, 'commit', '-am', 'two')
  sh(work, 'push', 'origin', 'HEAD:main')
  const second = sh(work, 'rev-parse', 'HEAD')
  return { folder, first, second }
}

describe('git syncTo', () => {
  const git = createGit(undefined)

  it('moves the folder forward to a merge commit and back for a rollback, staying on the branch', async () => {
    const r = repos()
    await git.syncTo(r.folder, 'main', r.second)
    expect(sh(r.folder, 'rev-parse', 'HEAD')).toBe(r.second)
    await git.syncTo(r.folder, 'main', r.first)
    expect(sh(r.folder, 'rev-parse', 'HEAD')).toBe(r.first)
    expect(sh(r.folder, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    await git.syncTo(r.folder, 'main', r.second)
    expect(sh(r.folder, 'rev-parse', 'HEAD')).toBe(r.second)
  })

  it('refuses, changing nothing, when the folder has uncommitted changes, another branch or unpushed commits', async () => {
    const r = repos()
    writeFileSync(join(r.folder, 'a.txt'), 'local edit')
    await expect(git.syncTo(r.folder, 'main', r.second)).rejects.toThrow(/uncommitted changes/)
    expect(sh(r.folder, 'rev-parse', 'HEAD')).toBe(r.first)
    sh(r.folder, 'checkout', '--', 'a.txt')

    sh(r.folder, 'checkout', '-b', 'other')
    await expect(git.syncTo(r.folder, 'main', r.second)).rejects.toThrow(/on "other"/)
    sh(r.folder, 'checkout', 'main')

    writeFileSync(join(r.folder, 'b.txt'), 'x')
    sh(r.folder, 'add', '.')
    sh(r.folder, 'commit', '-m', 'local only')
    const local = sh(r.folder, 'rev-parse', 'HEAD')
    await expect(git.syncTo(r.folder, 'main', r.second)).rejects.toThrow(/not on GitHub/)
    expect(sh(r.folder, 'rev-parse', 'HEAD')).toBe(local)
  })
})

describe('git mergeBaseInto', () => {
  const git = createGit(undefined)
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'mb-'))
    const origin = join(root, 'origin.git')
    const main = join(root, 'main')
    const wt = join(root, 'main.worktrees', 'story-1')
    sh(root, 'init', '--bare', '-b', 'main', origin)
    sh(root, 'clone', origin, main)
    writeFileSync(join(main, 'a.txt'), 'base\n')
    writeFileSync(join(main, 'b.txt'), 'base\n')
    sh(main, 'add', '.')
    sh(main, 'commit', '-m', 'base')
    sh(main, 'push', 'origin', 'HEAD:main')
    sh(main, 'worktree', 'add', '-b', 'story', wt, 'origin/main')
    // Another story merges a change to a.txt meanwhile.
    const other = join(root, 'other')
    sh(root, 'clone', origin, other)
    writeFileSync(join(other, 'a.txt'), 'from the other story\n')
    sh(other, 'commit', '-am', 'other story')
    sh(other, 'push', 'origin', 'HEAD:main')
    return { main, wt }
  }

  it('reports up to date when nothing new is on main, and merges cleanly when it can', async () => {
    const r = setup()
    writeFileSync(join(r.wt, 'b.txt'), 'story change\n')
    sh(r.wt, 'commit', '-am', 'story')
    expect(await git.mergeBaseInto(r.main, r.wt, 'main')).toEqual({ upToDate: false, conflicts: [] })
    expect(await git.mergeBaseInto(r.main, r.wt, 'main')).toEqual({ upToDate: true, conflicts: [] })
  })

  it('returns the conflicted files and leaves the merge for resolving, or aborts it', async () => {
    const r = setup()
    writeFileSync(join(r.wt, 'a.txt'), 'story change\n')
    sh(r.wt, 'commit', '-am', 'story')
    expect(await git.mergeBaseInto(r.main, r.wt, 'main')).toEqual({ upToDate: false, conflicts: ['a.txt'] })
    await git.abortMerge(r.wt)
    expect(sh(r.wt, 'status', '--porcelain')).toBe('')
  })
})

describe('local origin (project without a GitHub repo)', () => {
  const git = createGit(undefined)

  it('runs the story flow against a local bare origin, then moves the history to a new remote', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-'))
    const folder = join(root, 'app')
    const bare = join(root, '.local-remotes', 'app.git')
    await git.initLocal(folder, bare)
    await git.initLocal(folder, bare) // idempotent on a resumed bootstrap
    writeFileSync(join(folder, 'a.txt'), 'one')
    await git.commitAll(folder, 'bootstrap')
    await git.push(folder, 'main')

    // Story: worktree from origin/main, commit, push, merge into main, sync the folder.
    await git.fetch(folder)
    const wt = join(root, 'wt')
    await git.addWorktree(folder, wt, 'story/1', 'main')
    writeFileSync(join(wt, 'b.txt'), 'story')
    await git.commitAll(wt, 'story 1')
    await git.push(wt, 'story/1')
    const merged = await git.mergeAndPush(folder, 'story/1', 'main', 'Merge story #1', join(root, 'merge'))
    await git.syncTo(folder, 'main', merged)
    expect(sh(bare, 'rev-parse', 'main')).toBe(merged)

    // create-repo: push the local origin's main to the "GitHub" remote and switch origin.
    const github = join(root, 'github.git')
    sh(root, 'init', '--bare', '-b', 'main', github)
    await git.fetch(folder)
    await git.pushTo(folder, github, 'main', 'refs/remotes/origin/main')
    await git.setOrigin(folder, github)
    expect(await git.originUrl(folder)).toBe(github)
    expect(sh(github, 'rev-parse', 'main')).toBe(merged)
  })
})

describe('the PR gate in the project repo (dashboard settings)', () => {
  it('commits merge.mode to the default branch, keeping the rest of project.yaml, and reads it back', async () => {
    const { Registry } = await import('../src/router/registry.js')
    const { openDb } = await import('../src/queue/db.js')
    const { createProjectRepoSettings } = await import('../src/project/settings.js')
    const root = mkdtempSync(join(tmpdir(), 'gate-'))
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    sh(root, 'init', '--bare', '-b', 'main', origin)
    sh(root, 'clone', origin, work)
    execFileSync('mkdir', ['-p', join(work, '.agents')])
    const yaml = 'name: Harbor\nslug: harbor\nado: { project: Harbor }\ntiers:\n  - { id: backend, agent: backend, paths: ["app/**"] }\n# reviewed by people\nmerge: { mode: pr }\n'
    writeFileSync(join(work, '.agents/project.yaml'), yaml)
    sh(work, 'add', '.')
    sh(work, 'commit', '-m', 'settings')
    sh(work, 'push', 'origin', 'HEAD:main')
    const folder = join(root, 'projects', 'harbor')
    sh(root, 'clone', origin, folder)
    const db = openDb(':memory:')
    const registry = new Registry(db, join(root, 'projects'))
    registry.claimForBootstrap({ adoProjectId: 'p-h', name: 'Harbor', storyId: null, repoUrl: origin })
    registry.update('p-h', {})
    db.prepare("UPDATE projects SET folder = ? WHERE ado_project_id = 'p-h'").run(folder)
    const s = createProjectRepoSettings(createGit(undefined), registry)
    expect(await s.mergeMode('p-h')).toBe('pr')
    expect(await s.setMergeMode('p-h', 'auto', 'jane@example.com')).toContain('PR gate off')
    expect(await s.mergeMode('p-h')).toBe('auto')
    sh(work, 'pull', 'origin', 'main')
    const text = execFileSync('cat', [join(work, '.agents/project.yaml')], { encoding: 'utf8' })
    expect(text).toContain('# reviewed by people')
    expect(text).toMatch(/mode: auto/)
    expect(sh(work, 'log', '-1', '--format=%s')).toBe('Dashboard: PR gate off (merge.mode: auto), set by jane@example.com')
    expect(await s.setMergeMode('p-h', 'auto', 'jane@example.com')).toContain('already off')
    expect(sh(folder, 'worktree', 'list')).not.toContain('settings') // scratch worktree removed
  })
})
