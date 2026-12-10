import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isStarterStack } from '../src/bootstrap/index.js'
import { ConnectorStore } from '../src/connector/store.js'
import { ConnectorTools, ToolError } from '../src/connector/tools.js'
import { describeDemoPurge, purgeDemo, runningWork, safeToRemove, type DemoPurgeDeps } from '../src/demo/purge.js'
import { loadPlaybooks, parsePlaybook, playbooksFor } from '../src/playbooks.js'
import { loadProjectConfig } from '../src/project/config.js'
import { isProjectPaused, openDb, setProjectPaused } from '../src/queue/db.js'
import { enqueue } from '../src/queue/events.js'
import { route } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { fakeAdo, story } from './helpers.js'

const OWNER = 'jordan@example.com'
const JOE = 'joe@example.com'
const ADMIN = 'admin@example.com'

describe('playbooks', () => {
  it('ships the demo playbook, for the owner and admins only', () => {
    const all = loadPlaybooks(join(__dirname, '..', 'playbooks'))
    const demo = all.find((p) => p.name === 'demo')!
    expect(demo.title).toBe('Build a demo project')
    expect(demo.body).toContain("Certainly <first name>. What's the name of the demo project?")
    expect(demo.body).toContain('delete_demo_project')
    expect(demo.body).toContain('Ask every question, every time')
    expect(demo.body).toContain('spell it out')
    expect(demo.body).toMatch(/call \*\*`create_project`\*\* \*\*without\*\* `confirm`/)
    expect(playbooksFor(all, 'owner').map((p) => p.name)).toContain('demo')
    expect(playbooksFor(all, 'admin').map((p) => p.name)).toContain('demo')
    expect(playbooksFor(all, 'member').map((p) => p.name)).toEqual(['jira-space'])
    expect(playbooksFor(all, 'client')).toEqual([])
    const js = all.find((p) => p.name === 'jira-space')!
    for (const s of ['Claude in Chrome', '/chrome', 'Team-managed', 'Administrator', 'Labels', 'jiraSpaceKey', 'Never work around it']) expect(js.body).toContain(s)
  })
  it('rejects a playbook without valid front matter, and skips it when loading', () => {
    expect(() => parsePlaybook('# no front matter')).toThrow(/front matter/)
    expect(() => parsePlaybook('---\nname: Bad Name\ntitle: x\ndescription: y\n---\nbody')).toThrow(/name/)
    const dir = mkdtempSync(join(tmpdir(), 'pb-'))
    writeFileSync(join(dir, 'good.md'), '---\nname: good\ntitle: Good\ndescription: d\nroles: [member]\n---\nDo this.')
    writeFileSync(join(dir, 'bad.md'), 'nope')
    const errors: string[] = []
    expect(loadPlaybooks(dir, (m) => errors.push(m)).map((p) => p.name)).toEqual(['good'])
    expect(errors).toHaveLength(1)
  })
})

describe('any stack', () => {
  it('recognises the starter stack and everything else', () => {
    for (const s of [undefined, '', 'default', 'React web app, Node middle tier, Postgres', 'react + node + postgres', 'React/Vite with a Fastify API']) {
      expect(isStarterStack(s)).toBe(true)
    }
    for (const s of ['Python FastAPI', '.NET 8 with Blazor', 'Go', 'Java Spring Boot', 'Next.js', 'Vue and Express', 'React with a Python backend']) {
      expect(isStarterStack(s)).toBe(false)
    }
  })
})

function setup() {
  const db = openDb(':memory:')
  const store = new ConnectorStore(db)
  store.ensureOwner(OWNER)
  const ado = fakeAdo([], [{ id: 'p-yy', name: 'YachtYo' }])
  const purged: string[] = []
  let running: number[] = []
  const tools = new ConnectorTools({
    store,
    ado: ado.client,
    createRepo: async (name) => `https://github.com/acme-dev/${name}`,
    unregister: () => undefined,
    cfg: { org: 'contoso', publicBaseUrl: 'https://a.example.com', webhookSecret: 's'.repeat(20), assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER, githubOwner: 'acme-dev' },
    controls: { isPaused: () => false, setPaused: () => undefined, isAllPaused: () => false, setAllPaused: () => undefined, project: () => undefined, stories: () => [] },
    playbooks: () => loadPlaybooks(join(__dirname, '..', 'playbooks')),
    demo: {
      running: () => running,
      describe: async (t) => [`everything of ${t.name}`, `repo ${t.createdRepoUrl}`],
      purge: async (t) => (purged.push(t.adoProjectId), { done: ['all of it'], failed: [] }),
    },
  })
  return { db, store, ado, tools, purged, setRunning: (r: number[]) => (running = r) }
}

// Demo projects take two calls: summary + code, then the same details with the code.
async function createDemo(tools: ConnectorTools, email: string, a: Parameters<ConnectorTools['createProject']>[1]): Promise<string> {
  const first = await tools.createProject(email, a)
  const code = /confirm="([^"]+)"/.exec(first)?.[1]
  if (!code) throw new Error(`no confirm code in: ${first}`)
  return tools.createProject(email, { ...a, confirm: code })
}

describe('connector: demo projects', () => {
  it('serves playbooks by role', async () => {
    const t = setup()
    expect(t.tools.listPlaybooks(OWNER)).toContain('demo: Build a demo project')
    expect(t.tools.getPlaybook(OWNER, 'demo')).toContain('Certainly <first name>')
    expect(t.tools.availablePlaybooks(OWNER).map((p) => p.name)).toEqual(['demo', 'jira-space'])
    t.tools.registerUser(OWNER, JOE)
    // Members create projects too, so they get the Jira space playbook, not the demo one.
    expect(t.tools.availablePlaybooks(JOE).map((p) => p.name)).toEqual(['jira-space'])
    expect(t.tools.getPlaybook(JOE, 'demo')).toContain('no playbook called')
  })

  it('creates a demo with its stack, triggers, logo and colors; only the owner and admins may', async () => {
    const t = setup()
    t.tools.registerUser(OWNER, JOE)
    await expect(t.tools.createProject(JOE, { name: 'Nope', description: 'x', demo: true })).rejects.toThrow(ToolError)
    const out = await createDemo(t.tools, OWNER, {
      name: 'Rubber Duck',
      description: 'A rubber-duck debugging chat.',
      stack: 'Python FastAPI',
      demo: true,
      architectTrigger: 'on-assignment',
      architectAssignee: 'Jordan Rivera',
      buildTrigger: 'on-active',
      logo: true,
      colors: 'yellow and navy',
    })
    expect(out).toContain('Flagged as a DEMO')
    expect(out).toContain('assigned to Jordan Rivera')
    const p = (await t.ado.client.listProjects()).find((x) => x.name === 'Rubber Duck')!
    expect(t.store.projectMeta(p.id)).toEqual({
      demo: true,
      stack: 'Python FastAPI',
      pendingTriggers: JSON.stringify({ architect: { on: 'on-assignment', assignee: 'Jordan Rivera' }, build: { on: 'on-active' } }),
      createdRepoUrl: 'https://github.com/acme-dev/rubber-duck',
    })
    const s1 = (await t.ado.raw.getWorkItem(1000))!
    expect(s1.fields['System.Tags']).toBe('autobuild; via-mcp; demo')
    const desc = String(s1.fields['System.Description'])
    expect(desc).toContain('<b>Stack:</b> Python FastAPI')
    expect(desc).toContain('SVG logo for Rubber Duck')
    expect(desc).toContain('<b>Brand colors:</b> yellow and navy')
    // Story #1 still bootstraps the normal way (Active, assigned), whatever the triggers.
    expect(s1.fields['System.State']).toBe('Active')
    // Before registration, the chosen triggers already apply to new stories: unassigned, New, tagged demo.
    await t.tools.createStory(OWNER, 'Rubber Duck', { title: 'Add a quack button', description: 'x' })
    const s2 = (await t.ado.raw.getWorkItem(1001))!
    expect(s2.fields).toMatchObject({ 'System.Tags': 'autobuild; via-mcp; demo' })
    expect(s2.fields['System.AssignedTo']).toBeUndefined()
    expect(s2.fields['System.State']).toBeUndefined()
  })

  it('creates nothing on the first call: it returns a summary with the name spelled out and a code', async () => {
    const t = setup()
    const a = { name: 'York Trackers', description: 'Tractor dealer inventory', stack: 'Go', demo: true, logo: true, colors: 'green and gold' }
    const first = await t.tools.createProject(OWNER, a)
    expect(first).toContain('Nothing has been created yet')
    expect(first).toContain('York Trackers (spelled: Y O R K, T R A C K E R S)')
    expect(first).toContain('- Stack: Go')
    expect(first).toContain('github.com/acme-dev/york-trackers')
    expect(first).toContain('https://york-trackers.example.com')
    expect(t.ado.writes).toEqual([]) // no ADO project, hooks or story
    expect((await t.ado.client.listProjects()).map((p) => p.name)).not.toContain('York Trackers')
    const code = /confirm="([^"]+)"/.exec(first)![1]!
    // The code is bound to exactly these details: a corrected name needs a new summary.
    await expect(t.tools.createProject(OWNER, { ...a, name: 'York Tractors', confirm: code })).rejects.toThrow('does not match')
    await expect(t.tools.createProject(OWNER, { ...a, confirm: 'made-up' })).rejects.toThrow('does not match')
    // ...and the right code still works once, then never again.
    expect(await t.tools.createProject(OWNER, { ...a, confirm: code })).toContain('Created York Trackers')
    await expect(t.tools.createProject(OWNER, { ...a, name: 'York Trackers 2', confirm: code })).rejects.toThrow('does not match')
  })

  it('does not tag ordinary projects as demos', async () => {
    const t = setup()
    await t.tools.createProject(OWNER, { name: 'Real App', description: 'x' })
    expect((await t.ado.raw.getWorkItem(1000))!.fields['System.Tags']).toBe('autobuild; via-mcp')
  })

  it('deletes only demo projects, only for the owner and admins, never while running, and only after confirming', async () => {
    const t = setup()
    await createDemo(t.tools, OWNER, { name: 'Rubber Duck', description: 'x', demo: true })
    await t.tools.createProject(OWNER, { name: 'Real App', description: 'x' })
    await expect(t.tools.deleteDemoProject(OWNER, 'Real App')).rejects.toThrow('is not a demo project')
    await expect(t.tools.deleteDemoProject(OWNER, 'YachtYo')).rejects.toThrow('is not a demo project')
    t.tools.registerUser(OWNER, JOE)
    await expect(t.tools.deleteDemoProject(JOE, 'Rubber Duck')).rejects.toThrow(/owner or admin/)
    t.setRunning([1000])
    await expect(t.tools.deleteDemoProject(OWNER, 'Rubber Duck')).rejects.toThrow('working on Rubber Duck right now')
    t.setRunning([])
    const ask = await t.tools.deleteDemoProject(OWNER, 'Rubber Duck')
    expect(ask).toContain('repo https://github.com/acme-dev/rubber-duck')
    expect(t.purged).toEqual([])
    await expect(t.tools.deleteDemoProject(OWNER, 'Rubber Duck', 'wrong')).rejects.toThrow('invalid or expired')
    const token = /confirm="([^"]+)"/.exec(ask)![1]!
    t.tools.registerUser(OWNER, ADMIN, 'admin')
    await expect(t.tools.deleteDemoProject(ADMIN, 'Rubber Duck', token)).rejects.toThrow('invalid or expired') // someone else's code
    expect(await t.tools.deleteDemoProject(OWNER, 'Rubber Duck', token)).toContain('Deleted the demo project Rubber Duck')
    expect(t.purged).toHaveLength(1)
  })
})

describe('router: triggers chosen at create_project', () => {
  it('copies them into the registry when the project is claimed for bootstrap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'demo-router-'))
    const registry = new Registry(openDb(':memory:'), dir)
    const pending = JSON.stringify({ architect: { on: 'on-save' }, build: { on: 'on-active' } })
    const wi = story(42, { 'System.TeamProject': 'Rubber Duck', 'System.Tags': 'autobuild; demo', 'System.Description': 'Repo: https://github.com/acme-dev/rubber-duck' })
    const r = await route(42, {
      ado: fakeAdo([wi], [{ id: 'p-rd', name: 'Rubber Duck' }]).client,
      registry,
      loadProjectConfig,
      autobuildTag: 'autobuild',
      pendingTriggers: (id) => (id === 'p-rd' ? pending : null),
    })
    expect(r.kind).toBe('bootstrap')
    expect(registry.get('p-rd')!.triggers).toBe(pending)
  })
})

describe('purging a demo', () => {
  function purgeSetup(opts: { canDelete?: boolean | null } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'purge-'))
    const projectsDir = join(root, 'projects')
    const runsDir = join(root, 'runs')
    for (const d of ['rubber-duck/src', 'rubber-duck.worktrees/story-5', '.local-remotes/rubber-duck.git', 'cartgirl']) mkdirSync(join(projectsDir, d), { recursive: true })
    mkdirSync(join(runsDir, 'rubber-duck'), { recursive: true })
    const db = openDb(':memory:')
    const registry = new Registry(db, projectsDir)
    registry.claimForBootstrap({ adoProjectId: 'p-rd', name: 'Rubber Duck', storyId: 4, repoUrl: 'https://github.com/acme-dev/rubber-duck' })
    registry.setStatus('p-rd', 'active')
    db.prepare("INSERT INTO stories (ado_project_id, work_item_id, status, state, updated_at) VALUES ('p-rd', 5, 'shipped', '{}', 0)").run()
    enqueue(db, { eventType: 'workitem.updated', workItemId: 5, rev: 9 })
    const calls: string[] = []
    const deps: DemoPurgeDeps = {
      db,
      registry,
      projectsDir,
      runsDir,
      appsDomain: 'example.com',
      githubOwner: 'acme-dev',
      purgeApp: async (slug) => void calls.push(`purge ${slug}`),
      dropDb: async (slug) => (calls.push(`drop ${slug}`), ['database rubber_duck_dev', 'database rubber_duck_test', 'role rubber_duck']),
      canDeleteRepo: async () => (opts.canDelete === undefined ? true : opts.canDelete),
      deleteRepo: async (r) => void calls.push(`gh delete ${r}`),
      deleteTrackerProject: async (id) => void calls.push(`ado delete ${id}`),
      forgetAccess: (id) => void calls.push(`forget ${id}`),
    }
    return { deps, calls, projectsDir, runsDir, db, registry }
  }
  const target = { adoProjectId: 'p-rd', name: 'Rubber Duck', createdRepoUrl: 'https://github.com/acme-dev/rubber-duck' }

  it('removes the app, databases, folders, repo, ADO project and records', async () => {
    const t = purgeSetup()
    const lines = await describeDemoPurge(target, t.deps)
    expect(lines.join('\n')).toContain('deleted PERMANENTLY')
    const r = await purgeDemo(target, t.deps)
    expect(r.failed).toEqual([])
    expect(t.calls).toEqual(['purge rubber-duck', 'drop rubber-duck', 'gh delete acme-dev/rubber-duck', 'ado delete p-rd', 'forget p-rd'])
    for (const d of ['rubber-duck', 'rubber-duck.worktrees', '.local-remotes/rubber-duck.git']) expect(existsSync(join(t.projectsDir, d))).toBe(false)
    expect(existsSync(join(t.runsDir, 'rubber-duck'))).toBe(false)
    expect(existsSync(join(t.projectsDir, 'cartgirl'))).toBe(true) // neighbours untouched
    expect(t.registry.get('p-rd')).toBeUndefined()
    expect(t.db.prepare("SELECT count(*) n FROM stories WHERE ado_project_id = 'p-rd'").get()).toMatchObject({ n: 0 })
    expect(t.db.prepare('SELECT count(*) n FROM events WHERE work_item_id = 5').get()).toMatchObject({ n: 0 })
    expect(isProjectPaused(t.db, 'p-rd')).toBe(false) // flag removed with the rest
  })

  it('keeps the repo and says so when the token cannot delete repos', async () => {
    const t = purgeSetup({ canDelete: false })
    expect((await describeDemoPurge(target, t.deps)).join('\n')).toContain('will be KEPT')
    const r = await purgeDemo(target, t.deps)
    expect(r.failed.join('\n')).toContain('lacks the delete_repo permission')
    expect(t.calls).not.toContain('gh delete acme-dev/rubber-duck')
    expect(t.calls).toContain('ado delete p-rd') // the rest still happens
  })

  it('never deletes a repo outside the GitHub owner, and reports failing steps without stopping', async () => {
    const t = purgeSetup()
    t.deps.dropDb = async () => {
      throw new Error('connection refused')
    }
    const r = await purgeDemo({ ...target, createdRepoUrl: 'https://github.com/someone-else/rubber-duck' }, t.deps)
    expect(t.calls.some((c) => c.startsWith('gh delete'))).toBe(false)
    expect(r.failed.join('\n')).toMatch(/databases: connection refused/)
    expect(r.failed.join('\n')).toContain('not under acme-dev')
    expect(t.registry.get('p-rd')).toBeUndefined()
  })

  it('only removes folders named after the project inside the projects/runs folders', () => {
    const roots = ['/work/projects', '/app/runs']
    expect(safeToRemove('/work/projects/rubber-duck', 'rubber-duck', roots)).toBe(true)
    expect(safeToRemove('/work/projects/rubber-duck.worktrees', 'rubber-duck', roots)).toBe(true)
    expect(safeToRemove('/work/projects/.local-remotes/rubber-duck.git', 'rubber-duck', roots)).toBe(true)
    expect(safeToRemove('/app/runs/rubber-duck', 'rubber-duck', roots)).toBe(true)
    expect(safeToRemove('/work/projects', 'projects', roots)).toBe(false)
    expect(safeToRemove('/work/projects/cartgirl', 'rubber-duck', roots)).toBe(false)
    expect(safeToRemove('/work/projects/rubber-duck/../cartgirl', 'rubber-duck', roots)).toBe(false)
    expect(safeToRemove('/home/someone/rubber-duck', 'rubber-duck', roots)).toBe(false)
  })

  it('finds work being processed for the project', () => {
    const t = purgeSetup()
    expect(runningWork(t.db, t.registry, 'p-rd')).toEqual([])
    t.db.prepare("UPDATE events SET status = 'processing' WHERE work_item_id = 5").run()
    expect(runningWork(t.db, t.registry, 'p-rd')).toEqual([5])
    setProjectPaused(t.db, 'p-rd', true)
  })
})
