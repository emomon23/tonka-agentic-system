import { describe, expect, it } from 'vitest'
import { brand } from '../src/brand.js'
import { ConnectorStore } from '../src/connector/store.js'
import { ConnectorTools } from '../src/connector/tools.js'
import { openDb } from '../src/queue/db.js'
import { setupCheck } from '../src/setup/check.js'
import { createJiraTracker } from '../src/tracker/jira/index.js'
import { createJiraSpaces, MARKER_PROP, type SpaceMarker } from '../src/tracker/jira/spaces.js'
import { RefStore } from '../src/tracker/refs.js'
import type { Tracker } from '../src/tracker/types.js'
import { fakeJira } from './fakeTrackers.js'

// create_project on a Jira install, where the engine's Jira token may not be a Jira admin:
// it settles the space first, hands what it can't do to the calling Claude (playbook
// jira-space), and resumes from Jira and the engine's own state.

const OWNER = 'jordan@example.com'
const ADMIN = 'alex@example.com'
const BASE = 'https://agents.example.com'
const ARGS = { name: 'Harbor Log', description: 'A log of boats in the harbor' }

function setup(o: { admin?: boolean; repos?: Record<string, string>; push?: { can: boolean | null } } = {}) {
  const db = openDb(':memory:')
  const store = new ConnectorStore(db)
  store.ensureOwner(OWNER)
  const j = fakeJira()
  j.access.admin = o.admin ?? false
  const jira = createJiraTracker({ api: j.api, refs: new RefStore(db) })
  const spaces = createJiraSpaces({ api: j.api, email: 'agents@example.com' })
  const repos: string[] = []
  const existingRepos = { ...(o.repos ?? {}) }
  const registered = new Map<string, { slug: string; status: string; bootstrapStoryId?: number | null; lastError?: string | null }>()
  const kicked: number[] = []
  const tools = new ConnectorTools({
    store,
    ado: jira as unknown as Tracker,
    jira: spaces,
    createRepo: async (name) => (repos.push(name), `https://github.com/acme/${name}`),
    repoUrlFor: (name) => `https://github.com/acme/${name}`,
    repoDescription: async (name) => existingRepos[name] ?? null,
    canPush: async () => o.push?.can ?? null,
    unregister: (id) => void registered.delete(id),
    kickoff: async (_p, id) => void kicked.push(id),
    cfg: { org: '', publicBaseUrl: BASE, webhookSecret: 'secret-secret-secret', assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER },
    controls: {
      isPaused: () => false,
      setPaused: () => undefined,
      isAllPaused: () => false,
      setAllPaused: () => undefined,
      project: (id) => registered.get(id),
      stories: () => [],
    },
  })
  const space = (name = ARGS.name) => j.projects.find((p) => p.name === name)
  const marker = (key: string) => j.props.get(`${key}/${MARKER_PROP}`) as SpaceMarker | undefined
  // What a person does in the browser (playbook jira-space): a team-managed space, with
  // the agents' account not yet a member unless `withToken`.
  const handMade = (name: string, key: string, withToken = true) => {
    j.projects.push({ id: String(10100 + j.projects.length), key, name })
    if (!withToken) j.access.notAdmin.add(key)
  }
  return { tools, j, repos, registered, kicked, space, marker, handMade, store, existingRepos }
}

describe('create_project on Jira without a Jira admin token', () => {
  it('creates nothing and asks for the space; then finishes in one call once it exists', async () => {
    const t = setup()
    const first = await t.tools.createProject(OWNER, ARGS)
    expect(first).toMatch(/^NEEDS_JIRA_SPACE: nothing was created/)
    expect(first).toContain('exactly "Harbor Log"')
    expect(first).toContain('Key: HL')
    expect(first).toContain('get_playbook("jira-space")')
    expect(first).toContain('Agent (agents@example.com)')
    expect(t.repos).toEqual([]) // no orphan repo
    expect(t.space()).toBeUndefined()

    t.handMade('Harbor Log', 'HL') // the space create_project asked for: adopted without asking to convert
    const done = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL' })
    expect(done).toContain('Created Harbor Log:')
    expect(done).toContain('Jira space "Harbor Log" (HL) (polling every 60s: webhooks need a Jira admin)')
    expect(done).toMatch(/Story #\d+ "Initialize Harbor Log" \(Active, tagged autobuild\)/)
    expect(t.repos).toEqual(['harbor-log'])
    expect(t.j.hooks).toEqual([])
    const story = [...t.j.issues.values()].find((i) => i.fields.summary === 'Initialize Harbor Log')!
    expect(story.fields.labels).toContain('autobuild')
    expect(story.fields.status!.name).toBe('In Progress')
    expect(t.marker('HL')).toMatchObject({ engine: BASE, slug: 'harbor-log', repoUrl: 'https://github.com/acme/harbor-log' })
    expect(t.marker('HL')!.storyId).toBeGreaterThan(0)
    expect(t.kicked).toHaveLength(1)

    // Called again before the agents registered it: in progress, story re-queued, nothing duplicated.
    const again = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL' })
    expect(again).toMatch(/^IN_PROGRESS: Harbor Log is created/)
    expect(t.repos).toHaveLength(1)
    expect([...t.j.issues.values()].filter((i) => i.fields.summary === 'Initialize Harbor Log')).toHaveLength(1)
  })

  it('asks before converting a space made outside the agents, then adopts and marks it', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HAR')
    const ask = await t.tools.createProject(OWNER, ARGS)
    expect(ask).toMatch(/^NEEDS_CONVERSION: nothing was changed/)
    expect(ask).toContain('appears to have been set up outside of')
    expect(ask).toContain('jiraSpaceKey="HAR" and convert=true')
    expect(t.repos).toEqual([])
    expect(t.marker('HAR')).toBeUndefined()

    const done = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HAR', convert: true })
    expect(done).toContain('Created Harbor Log:')
    expect(t.marker('HAR')).toMatchObject({ engine: BASE, slug: 'harbor-log' })
  })

  it('makes the agents\' account a space admin when it can, otherwise asks for it', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL', false)
    t.j.access.roleApi = false
    const ask = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })
    expect(ask).toMatch(/^NEEDS_TOKEN_ADMIN: nothing was changed/)
    expect(ask).toContain('Agent (agents@example.com) is not an Administrator of the space "Harbor Log" (HL)')
    expect(t.repos).toEqual([])

    t.j.access.roleApi = true // e.g. the space admin role lets the token add itself
    const done = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })
    expect(t.j.roleAdds).toEqual([{ key: 'HL', accountId: 'acc-agent' }])
    expect(done).toContain('Created Harbor Log:')
  })

  it('says when the token cannot see the space key it was given', async () => {
    const t = setup()
    const r = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'NOPE' })
    expect(r).toMatch(/^NEEDS_TOKEN_ADMIN/)
    expect(r).toContain('cannot see a space with key NOPE')
  })

  it('stops for missing Labels with the per-type fix, and queues nothing until it is fixed', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL')
    t.j.access.noLabels.set('HL', ['Story', 'Bug'])
    const ask = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })
    expect(ask).toMatch(/^NEEDS_LABELS: the space "Harbor Log" \(HL\) has no Labels field on: Story, Bug/)
    expect(ask).toContain('Space settings > Work types')
    expect(t.repos).toEqual([])
    expect(t.j.issues.size).toBe(0)

    t.j.access.style.set('HL', 'classic')
    expect(await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })).toContain('company-managed space: a Jira admin must add the Labels field')

    t.j.access.noLabels.delete('HL')
    expect(await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })).toContain('Created Harbor Log:')
  })

  it('refuses a space the name points to under another key, and one another install claimed', async () => {
    const t = setup()
    t.handMade('Other Thing', 'OT')
    expect(await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'OT' })).toContain('is named "Other Thing", not "Harbor Log"')
    t.handMade('Harbor Log', 'HL')
    t.j.props.set(`HL/${MARKER_PROP}`, { engine: 'https://elsewhere.example.com', slug: 'harbor-log', at: '2026-12-01' })
    expect(await t.tools.createProject(OWNER, ARGS)).toContain('marked as set up by another agentic system (https://elsewhere.example.com)')
    expect(t.repos).toEqual([])
  })

  it('reuses a repo the agents made earlier, refuses someone else\'s', async () => {
    const t = setup({ repos: { 'harbor-log': `Harbor Log, built by ${brand.product}` } })
    t.handMade('Harbor Log', 'HL')
    const done = await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })
    expect(done).toContain('Private GitHub repo https://github.com/acme/harbor-log')
    expect(t.repos).toEqual([]) // not created again

    const u = setup({ repos: { 'harbor-log': 'my personal notes' } })
    u.handMade('Harbor Log', 'HL')
    await expect(u.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL', convert: true })).rejects.toThrow(/already exists and was not made by/)
  })

  it('resumes for a different staff user from the space marker', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL')
    // A first attempt got as far as the repo (recorded in the marker), then stopped.
    t.j.props.set(`HL/${MARKER_PROP}`, { engine: BASE, slug: 'harbor-log', at: '2026-12-01', repoUrl: 'https://github.com/acme/harbor-log' })
    t.tools.registerUser(OWNER, ADMIN, 'admin')
    const done = await t.tools.createProject(ADMIN, { ...ARGS, jiraSpaceKey: 'HL' })
    expect(done).toContain('Created Harbor Log:')
    expect(t.repos).toEqual([]) // the repo from the marker is used
    expect(t.marker('HL')!.storyId).toBeGreaterThan(0)
  })

  it('reports a set-up project: ready, in progress, or failed with a retry the user asks for', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL')
    const id = `jira:${t.space()!.id}`
    t.registered.set(id, { slug: 'harbor-log', status: 'active' })
    expect(await t.tools.createProject(OWNER, ARGS)).toMatch(/^EXISTS_READY: Harbor Log already exists and is ready for development/)
    expect(t.marker('HL')).toMatchObject({ engine: BASE, slug: 'harbor-log' }) // marked on the way

    const { id: sid } = await (t.tools as unknown as { d: { ado: Tracker } }).d.ado.createStory('Harbor Log', { kind: 'story', title: 'Initialize Harbor Log', tags: ['autobuild', 'agent:blocked'] })
    t.registered.set(id, { slug: 'harbor-log', status: 'bootstrapping', bootstrapStoryId: sid })
    expect(await t.tools.createProject(OWNER, ARGS)).toMatch(new RegExp(`^IN_PROGRESS: Harbor Log is being set up by the agents \\(story #${sid}`))

    t.registered.set(id, { slug: 'harbor-log', status: 'failed', bootstrapStoryId: sid, lastError: 'npm install failed' })
    const failed = await t.tools.createProject(OWNER, ARGS)
    expect(failed).toMatch(/^BOOTSTRAP_FAILED: setting up Harbor Log failed/)
    expect(failed).toContain('Error: npm install failed')
    expect(failed).toContain('type "retry"')
    expect(t.kicked).toEqual([])

    expect(await t.tools.createProject(OWNER, { ...ARGS, retry: true })).toContain(`story #${sid} is queued for the agents again`)
    expect(t.kicked).toEqual([sid])
    const story = [...t.j.issues.values()].find((i) => i.fields.summary === 'Initialize Harbor Log')!
    expect(story.fields.labels).not.toContain('agent:blocked')
  })
})

describe('create_project when the GitHub token cannot push to the new repo', () => {
  it('stops before story #1 with the token fix, then finishes with the same repo once access is fixed', async () => {
    const push = { can: false as boolean | null }
    const t = setup({ admin: true, push })
    const err = await t.tools.createProject(OWNER, ARGS).catch((e: Error) => e.message)
    expect(err).toContain("the GitHub token can't push to https://github.com/acme/harbor-log")
    expect(err).toContain('All repositories')
    expect(err).toContain('call create_project again with the same values')
    expect(t.j.issues.size).toBe(0) // no story to get stuck
    expect(t.kicked).toEqual([])

    push.can = true // the user set Repository access to All repositories
    const done = await t.tools.createProject(OWNER, ARGS)
    expect(done).toContain('Finished creating Harbor Log (it had stopped part way)')
    expect(t.repos).toEqual(['harbor-log']) // created once, reused
  })
})

describe('create_project on Jira with a Jira admin token', () => {
  it('creates the space, marks it, registers the webhook, in one call', async () => {
    const t = setup({ admin: true })
    const done = await t.tools.createProject(OWNER, ARGS)
    expect(done).toContain('Created Harbor Log:')
    expect(done).toContain('with webhooks to')
    const s = t.space()!
    expect(t.marker(s.key)).toMatchObject({ engine: BASE, slug: 'harbor-log' })
    expect(t.j.hooks).toHaveLength(1)
    expect(t.repos).toEqual(['harbor-log'])
  })
})

describe('delete_project on Jira', () => {
  it('removes the project from the agents when the token cannot delete the space, and says who can', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL')
    await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL' })
    const ask = await t.tools.deleteProject(OWNER, 'Harbor Log')
    expect(ask).toContain('delete the Jira space "Harbor Log"')
    const code = /confirm="([^"]+)"/.exec(ask)![1]!
    const r = await t.tools.deleteProject(OWNER, 'Harbor Log', code)
    expect(r).toContain('Removed "Harbor Log" from')
    expect(r).toContain('only a Jira admin can empty the trash')
    expect(t.marker('HL')).toBeUndefined()
    expect(t.space()).toBeDefined()
  })
})

describe('setup check on Jira', () => {
  it('tests labels only in the agents\' projects, and a failure there is a warning', async () => {
    const t = setup()
    const jira = (t.tools as unknown as { d: { ado: Tracker } }).d.ado
    // An unrelated space whose stories can't take labels (the failure seen on a real install).
    t.handMade('Inventory', 'IN')
    await jira.createStory('Inventory', { kind: 'story', title: 'Old story' })
    const origUpdate = t.j.api.updateIssue
    t.j.api.updateIssue = async (k, f) => {
      if ('labels' in f) throw new Error("Field 'labels' cannot be set. It is not on the appropriate screen, or unknown.")
      return origUpdate(k, f)
    }
    const none = await setupCheck({ tracker: jira, autobuildTag: 'autobuild', write: true, ours: () => false })
    expect(none.every((c) => c.ok)).toBe(true)
    expect(none.at(-1)!.detail).toContain('skipped: no projects the agents work on yet')

    const mine = await setupCheck({ tracker: jira, autobuildTag: 'autobuild', write: true, ours: (p) => p.name === 'Inventory' })
    const label = mine.at(-1)!
    expect(label).toMatchObject({ ok: true, warn: true })
    expect(label.detail).toContain('in "Inventory"')
  })
})

describe('tool text on Jira', () => {
  it('describes Jira spaces, not Azure DevOps projects', async () => {
    const { buildMcpServer } = await import('../src/connector/http.js')
    const { silentLog } = await import('./helpers.js')
    const t = setup()
    const server = buildMcpServer(OWNER, t.tools, t.store, silentLog)
    const tools = (server as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools
    const all = Object.values(tools).map((x) => x.description ?? '').join('\n')
    expect(all).not.toContain('Azure DevOps project')
    expect(tools.create_project!.description).toContain('NEEDS_JIRA_SPACE')
    expect(tools.list_projects!.description).toContain('Jira spaces')
  })
})

describe('work_on_story on Jira', () => {
  it('finds the story by its Jira key', async () => {
    const t = setup()
    t.handMade('Harbor Log', 'HL')
    await t.tools.createProject(OWNER, { ...ARGS, jiraSpaceKey: 'HL' })
    const jira = (t.tools as unknown as { d: { ado: Tracker } }).d.ado
    const { id } = await jira.createStory('Harbor Log', { kind: 'story', title: 'Boat list', tags: ['autobuild'] })
    const key = [...t.j.issues.values()].find((i) => i.fields.summary === 'Boat list')!.key
    const r = await t.tools.workOnStory(OWNER, key)
    expect(r).toContain(`Story #${id} "Boat list" in Harbor Log is queued`)
    expect([...t.j.issues.values()].find((i) => i.key === key)!.fields.labels).toContain('agent:start')
  })
})
