import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Git } from '../src/bootstrap/git.js'
import { loadProjectConfig, parseProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { isCreateRepoStory, route, type RouterDeps } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { runCreateRepo } from '../src/story/createRepo.js'
import { fakeAdo, silentLog, asStory, story } from './helpers.js'

const ANCHOR = { id: 'p-anchor', name: 'Anchor ERP' }
const REPO = 'https://github.com/acme-dev/anchor-erp'
const YAML = (repo: string) => `name: Anchor ERP
slug: anchor-erp
ado:
  project: Anchor ERP
repo: ${repo}
tiers:
  - { id: frontend, agent: frontend, paths: ["web/**"] }
commands: { install: "npm ci", test: "npm test" }
hosting: { kind: local }
`

let projectsDir: string
let registry: Registry
beforeEach(() => {
  projectsDir = mkdtempSync(join(tmpdir(), 'agents-repo-'))
  registry = new Registry(openDb(':memory:'), projectsDir)
})
const deps = (items: ReturnType<typeof story>[]): RouterDeps => ({ ado: fakeAdo(items, [ANCHOR]).client, registry, loadProjectConfig, autobuildTag: 'autobuild' })

function activeProject(repoMode: 'github' | 'local', repoUrl: string | null) {
  registry.claimForBootstrap({ adoProjectId: 'p-anchor', name: 'Anchor ERP', storyId: 1, repoUrl, repoMode })
  registry.setStatus('p-anchor', 'active')
  const p = registry.get('p-anchor')!
  mkdirSync(join(p.folder, '.agents'), { recursive: true })
  writeFileSync(join(p.folder, '.agents/project.yaml'), YAML(repoUrl ?? ''))
  return p
}

describe('bootstrap without a GitHub repo', () => {
  it('a no-repo bootstrap story needs no repo URL and registers the project as local', async () => {
    const items = [story(42, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; via-mcp; no-repo', 'System.Description': 'Repo: none' })]
    const r = await route(42, deps(items))
    expect(r).toMatchObject({ kind: 'bootstrap', repoUrl: null, needsInfo: null })
    expect(registry.get('p-anchor')).toMatchObject({ repo_mode: 'local', repo_url: null })
  })

  it('a normal bootstrap story without a repo URL still asks for one (ADO behaviour unchanged)', async () => {
    const items = [story(42, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild', 'System.Description': 'no link' })]
    expect(await route(42, deps(items))).toMatchObject({ kind: 'bootstrap', needsInfo: expect.stringContaining('GitHub repo') })
    expect(registry.get('p-anchor')).toMatchObject({ repo_mode: 'github' })
  })

  it('project.yaml accepts an empty repo', () => {
    expect(parseProjectConfig(YAML('')).repo).toBeUndefined()
    expect(parseProjectConfig(YAML(REPO)).repo).toBe(REPO)
  })
})

describe('create-repo stories', () => {
  it('are recognised by tag or title', () => {
    expect(isCreateRepoStory(asStory(story(1, { 'System.Tags': 'autobuild; create-repo', 'System.Title': 'x' })))).toBe(true)
    expect(isCreateRepoStory(asStory(story(1, { 'System.Tags': 'autobuild', 'System.Title': 'Create a GitHub repo for this app' })))).toBe(true)
    expect(isCreateRepoStory(asStory(story(1, { 'System.Tags': 'autobuild', 'System.Title': 'Add a ping endpoint' })))).toBe(false)
  })

  it('route to create-repo instead of the story pipeline; other stories still orchestrate', async () => {
    activeProject('local', null)
    const items = [
      story(50, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; create-repo', 'System.Title': 'Create GitHub repo', 'System.State': 'Active' }),
      story(51, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild', 'System.Title': 'Add a page', 'System.State': 'Active' }),
      story(52, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; create-repo; agent:shipped', 'System.Title': 'Create GitHub repo', 'System.State': 'Resolved' }),
    ]
    expect((await route(50, deps(items))).kind).toBe('create-repo')
    expect((await route(51, deps(items))).kind).toBe('orchestrate')
    expect(await route(52, deps(items))).toMatchObject({ kind: 'orchestrate', decision: { action: 'none' } })
  })

  function gitFake() {
    const calls: string[] = []
    let origin: string | null = '/projects/.local-remotes/anchor-erp.git'
    const git = {
      fetch: async () => void calls.push('fetch'),
      originUrl: async () => origin,
      setOrigin: async (_d: string, url: string) => void ((origin = url), calls.push(`origin ${url}`)),
      pushTo: async (_d: string, url: string, b: string, src?: string) => void calls.push(`pushTo ${url} ${b} ${src ?? ''}`.trim()),
      commitAll: async () => 'sha1',
      push: async (_d: string, b: string) => void calls.push(`push ${b}`),
    } as unknown as Git
    return { git, calls }
  }

  async function run(project: ReturnType<typeof activeProject>, exists: (u: string) => boolean) {
    const items = [story(50, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; create-repo', 'System.Title': 'Create GitHub repo', 'System.State': 'Active' })]
    const ado = fakeAdo(items, [ANCHOR])
    const config = (await loadProjectConfig(project.folder))!
    const g = gitFake()
    const created: string[] = []
    const out = await runCreateRepo(
      { kind: 'create-repo', workItemId: 50, project, config },
      {
        ado: ado.client,
        registry,
        git: g.git,
        log: silentLog,
        repoExists: async (u) => exists(u),
        createRepo: async (name) => (created.push(name), `https://github.com/acme-dev/${name}`),
        repoUrlFor: (name) => `https://github.com/acme-dev/${name}`,
      },
    )
    return { out, item: items[0]!, calls: g.calls, created, ado }
  }

  it('closes the story as done when the project already has a repo', async () => {
    const p = activeProject('github', REPO)
    const r = await run(p, () => true)
    expect(r.out).toContain('already exists')
    expect(r.created).toEqual([])
    expect(r.calls).toEqual([])
    expect(String(r.item.fields['System.Tags'])).toContain('agent:shipped')
    expect(r.item.fields['System.State']).toBe('Resolved')
  })

  it('creates the repo, pushes the local history, switches origin and records the repo', async () => {
    const p = activeProject('local', null)
    const r = await run(p, () => false)
    expect(r.created).toEqual(['anchor-erp'])
    expect(r.calls).toEqual(['fetch', `pushTo ${REPO} main refs/remotes/origin/main`, `origin ${REPO}`, 'fetch', 'push main'])
    expect(registry.get('p-anchor')).toMatchObject({ repo_url: REPO, repo_mode: 'github' })
    expect(readFileSync(join(p.folder, '.agents/project.yaml'), 'utf8')).toContain(`repo: ${REPO}`)
    expect(String(r.item.fields['System.Tags'])).toContain('agent:shipped')
  })

  it('adopts an existing GitHub repo with the project name instead of failing', async () => {
    const p = activeProject('local', null)
    const r = await run(p, (u) => u === REPO)
    expect(r.created).toEqual([])
    expect(registry.get('p-anchor')).toMatchObject({ repo_url: REPO, repo_mode: 'github' })
  })
})
