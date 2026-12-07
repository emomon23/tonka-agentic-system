import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AdoProject, WorkItem } from '../src/ado/client.js'
import { loadProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { extractRepoUrl, route, type RouterDeps } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { fakeAdo, asStory, story } from './helpers.js'

const ANCHOR: AdoProject = { id: 'p-anchor', name: 'Anchor ERP' }
const REPO = 'https://github.com/acme-dev/anchor-erp'

let projectsDir: string
let registry: Registry
const deps = (items: WorkItem[], projects = [ANCHOR]): RouterDeps => ({
  ado: fakeAdo(items, projects).client,
  registry,
  loadProjectConfig,
  autobuildTag: 'autobuild',
})

beforeEach(() => {
  projectsDir = mkdtempSync(join(tmpdir(), 'agents-router-'))
  registry = new Registry(openDb(':memory:'), projectsDir)
})

const bootstrapStory = (id = 42, extra: Record<string, unknown> = {}) =>
  story(id, {
    'System.TeamProject': 'Anchor ERP',
    'System.Tags': 'autobuild',
    'System.Description': `<div>Initialize the app. Repo: <a href="${REPO}.git">${REPO}</a></div>`,
    ...extra,
  })

describe('router: unregistered projects', () => {
  it('bootstraps on a tagged User Story and registers the project', async () => {
    const r = await route(42, deps([bootstrapStory()]))
    expect(r).toMatchObject({ kind: 'bootstrap', resume: false, repoUrl: REPO, needsInfo: null })
    expect(registry.get('p-anchor')).toMatchObject({ slug: 'anchor-erp', status: 'bootstrapping', bootstrap_story_id: 42, repo_url: REPO })
  })

  it('ignores a Task, an untagged story, and agent:stop, without registering', async () => {
    const items = [
      story(1, { 'System.TeamProject': 'Anchor ERP', 'System.WorkItemType': 'Task', 'System.Tags': 'autobuild' }),
      story(2, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': '' }),
      story(3, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild; agent:stop' }),
    ]
    for (const id of [1, 2, 3]) expect((await route(id, deps(items))).kind).toBe('ignore')
    expect(registry.get('p-anchor')).toBeUndefined()
  })

  it('ignores work items and projects ADO does not know (forged payloads)', async () => {
    expect(await route(999, deps([]))).toMatchObject({ kind: 'ignore' })
    const r = await route(42, deps([bootstrapStory()], []))
    expect(r).toMatchObject({ kind: 'ignore', reason: expect.stringContaining('not found') })
  })

  it('asks for a repo when the story has none', async () => {
    const r = await route(42, deps([bootstrapStory(42, { 'System.Description': 'Make an ERP' })]))
    expect(r).toMatchObject({ kind: 'bootstrap', repoUrl: null, needsInfo: expect.stringContaining('GitHub repo') })
  })

  it('bootstraps only once when the created and updated events race', async () => {
    const d = deps([bootstrapStory()])
    const [a, b] = await Promise.all([route(42, d), route(42, d)])
    const kinds = [a, b].map((r) => (r.kind === 'bootstrap' ? (r.resume ? 'resume' : 'start') : r.kind))
    expect(kinds.filter((k) => k === 'start')).toHaveLength(1)
    expect(registry.list()).toHaveLength(1)
  })
})

describe('router: registered projects', () => {
  it('resumes the bootstrap story and makes other stories wait', async () => {
    const items = [bootstrapStory(), story(43, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild' })]
    await route(42, deps(items))
    expect(await route(42, deps(items))).toMatchObject({ kind: 'bootstrap', resume: true })
    expect(await route(43, deps(items))).toMatchObject({ kind: 'wait' })
  })

  it('reports a missing or invalid project.yaml as misconfigured', async () => {
    await route(42, deps([bootstrapStory()]))
    registry.setStatus('p-anchor', 'active')
    expect(await route(42, deps([bootstrapStory()]))).toMatchObject({ kind: 'misconfigured', reason: expect.stringContaining('no .agents/project.yaml') })

    mkdirSync(join(projectsDir, 'anchor-erp', '.agents'), { recursive: true })
    writeFileSync(join(projectsDir, 'anchor-erp', '.agents', 'project.yaml'), 'name: only-a-name\n')
    expect(await route(42, deps([bootstrapStory()]))).toMatchObject({ kind: 'misconfigured' })
  })

  it('orchestrates an active project using its own config and trigger', async () => {
    await route(42, deps([bootstrapStory()]))
    registry.setStatus('p-anchor', 'active')
    mkdirSync(join(projectsDir, 'anchor-erp', '.agents'), { recursive: true })
    writeFileSync(
      join(projectsDir, 'anchor-erp', '.agents', 'project.yaml'),
      `name: Anchor ERP\nslug: anchor-erp\nado: { project: Anchor ERP }\nrepo: ${REPO}\ntrigger: { tag: build-me, state: Active }\ntiers:\n  - { id: web, agent: frontend, paths: [web/**] }\n`,
    )
    const items = [
      story(50, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'build-me' }),
      story(51, { 'System.TeamProject': 'Anchor ERP', 'System.Tags': 'autobuild' }),
    ]
    expect(await route(50, deps(items))).toMatchObject({ kind: 'orchestrate', decision: { action: 'architect' } })
    expect(await route(51, deps(items))).toMatchObject({ kind: 'orchestrate', decision: { action: 'none' } })
  })
})

describe('extractRepoUrl', () => {
  it('finds a GitHub URL in description HTML and normalises it', () => {
    expect(extractRepoUrl(asStory(story(1, { 'System.Description': `see ${REPO}.git.` })))).toBe(REPO)
    expect(extractRepoUrl(asStory(story(1, { 'System.Description': `<a href="${REPO}/tree/main">x</a>` })))).toBe(REPO)
    expect(extractRepoUrl(asStory(story(1, { 'System.Description': 'no repo here' })))).toBeNull()
  })
})
