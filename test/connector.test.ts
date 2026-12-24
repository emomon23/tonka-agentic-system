import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from '../src/http/server.js'
import { registerConnector } from '../src/connector/http.js'
import { emailFromClaims, MS_CONSUMER_TENANT } from '../src/connector/oidc.js'
import { ConnectorStore, noAccess, NO_PROJECT_ACCESS } from '../src/connector/store.js'
import { ConnectorTools, ToolError } from '../src/connector/tools.js'
import { openDb } from '../src/queue/db.js'
import { Registry } from '../src/router/registry.js'
import { fakeAdo, silentLog } from './helpers.js'

const OWNER = 'jordan@example.com'
const JOE = 'joe.Hart@example.com'
const PAUL = 'paul@example.org'
const BASE = 'https://agents.example.com'

function setup(extra: Partial<ConstructorParameters<typeof ConnectorTools>[0]> = {}, extraControls: Record<string, unknown> = {}) {
  const db = openDb(':memory:')
  const store = new ConnectorStore(db)
  store.ensureOwner(OWNER)
  const projects = [
    { id: 'p-yy', name: 'YachtYo' },
    { id: 'p-ct', name: 'CaseTimeline' },
  ]
  const ado = fakeAdo([], projects)
  const repos: string[] = []
  const unregistered: string[] = []
  const paused = new Set<string>()
  const flags = { all: false }
  const tools = new ConnectorTools({
    store,
    ado: ado.client,
    createRepo: async (name) => (repos.push(name), `https://github.com/acme-dev/${name}`),
    unregister: (id) => void unregistered.push(id),
    cfg: { org: 'contoso', publicBaseUrl: BASE, webhookSecret: 'secret-secret-secret', assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER },
    controls: {
      isPaused: (id) => paused.has(id),
      setPaused: (id, p) => void (p ? paused.add(id) : paused.delete(id)),
      isAllPaused: () => flags.all,
      setAllPaused: (p) => void (flags.all = p),
      project: () => undefined,
      stories: () => [{ workItemId: 7, status: 'shipped', costUsd: 1.5, updatedAt: 0 }],
      ...extraControls,
    },
    ...extra,
  })
  return { db, store, ado, tools, repos, unregistered, projects, paused, flags }
}

describe('promote to production', () => {
  it('shows staging and production in project_status, and lets only managers promote', async () => {
    const promoted: string[] = []
    const t = setup(
      { promote: async (id, o) => (promoted.push(`${id} ${o.sha ?? 'staged'} ${o.by}`), { ok: true, message: 'abc12345 is live in production.' }) },
      {
        project: () => ({ slug: 'yachtyo', status: 'active' }),
        environments: () => ({
          staging: { sha: 'abc1234567', url: 'https://yachtyo-staging.example.com', at: Date.parse('2026-12-07T10:00:00Z') },
          production: { sha: '9999999999', url: 'https://yachtyo.example.com', at: Date.parse('2026-12-01T09:00:00Z'), by: OWNER },
        }),
      },
    )
    const status = await t.tools.projectStatus(OWNER, 'YachtYo')
    expect(status).toContain('Staging: abc12345 (2026-12-07 10:00 UTC), https://yachtyo-staging.example.com')
    expect(status).toContain(`Production: 99999999 (promoted 2026-12-01 09:00 UTC by ${OWNER})`)
    expect(status).toContain('Staging has changes that are not in production yet.')
    expect(await t.tools.promoteToProduction(OWNER, 'YachtYo')).toBe('abc12345 is live in production.')
    t.tools.registerUser(OWNER, JOE)
    await t.tools.grantProject(OWNER, JOE, 'YachtYo')
    await expect(t.tools.promoteToProduction(JOE, 'YachtYo', 'abc1234')).rejects.toThrow()
    expect(promoted).toHaveLength(1)
    expect(promoted[0]).toMatch(/ staged jordan@example.com$/)
  })
})

describe('connector tools and access', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('refuses unregistered and removed users with the exact message', async () => {
    await expect(t.tools.whoami(JOE)).rejects.toThrow(noAccess())
    t.tools.registerUser(OWNER, JOE)
    expect(await t.tools.whoami(JOE)).toContain('member')
    t.tools.removeUser(OWNER, JOE)
    await expect(t.tools.listProjects(JOE)).rejects.toThrow(noAccess())
  })

  it('gives new users no projects until granted, and refuses ungranted projects', async () => {
    t.tools.registerUser(OWNER, JOE)
    expect(await t.tools.listProjects(JOE)).toContain('no projects')
    await expect(t.tools.createStory(JOE, 'yachtyo', { title: 'x', description: 'y' })).rejects.toThrow(NO_PROJECT_ACCESS)
    await t.tools.grantProject(OWNER, JOE, 'YachtYo')
    expect(await t.tools.createStory(JOE, 'yacht', { title: 'Add ping', description: 'GET /api/ping' })).toContain('Created story #')
    const created = t.ado.writes.filter((w) => w.startsWith('create User Story'))
    expect(created).toHaveLength(1)
    await t.tools.revokeProject(OWNER, JOE, 'YachtYo')
    await expect(t.tools.listStories(JOE, 'YachtYo')).rejects.toThrow(NO_PROJECT_ACCESS)
  })

  it('creates stories Active, tagged autobuild + via-mcp, with who asked', async () => {
    await t.tools.createStory(OWNER, 'YachtYo', { title: 'Add ping', description: 'GET /api/ping', acceptanceCriteria: 'returns 200' })
    const created = await t.ado.raw.getWorkItem(1000)
    expect(created?.fields).toMatchObject({ 'System.Tags': 'autobuild; via-mcp', 'System.State': 'Active', 'System.AssignedTo': OWNER })
    expect(String(created?.fields['System.Description'])).toContain(`Requested by ${OWNER}`)
  })

  it('asks which project when the name is missing, unknown or ambiguous', async () => {
    t.tools.registerUser(OWNER, JOE)
    await t.tools.grantProject(OWNER, JOE, 'YachtYo')
    expect((await t.tools.resolve(JOE, '')).kind).toBe('question')
    const unknown = await t.tools.resolve(JOE, 'anchor')
    expect(unknown).toMatchObject({ kind: 'question' })
    expect((unknown as { text: string }).text).toContain('YachtYo')
    expect((unknown as { text: string }).text).not.toContain('CaseTimeline') // only the caller's projects
    t.projects.push({ id: 'p-y2', name: 'YachtYo Mobile' })
    expect((await t.tools.resolve(OWNER, 'yachtyo m')).kind).toBe('ok')
    expect((await t.tools.resolve(OWNER, 'the casetimeline project')).kind).toBe('ok')
    expect(await t.tools.resolve(OWNER, 'yacht')).toMatchObject({ kind: 'question' })
  })

  it('enforces roles: only the owner makes admins; admins manage members', async () => {
    t.tools.registerUser(OWNER, JOE, 'admin')
    expect(() => t.tools.registerUser(JOE, PAUL, 'admin')).toThrow(ToolError)
    expect(t.tools.registerUser(JOE, PAUL)).toContain('member')
    expect(() => t.tools.removeUser(JOE, OWNER)).toThrow('owner cannot be removed')
    expect(() => t.tools.registerUser(PAUL, 'x@y.com')).toThrow(/admin/)
    t.tools.registerUser(OWNER, 'other-admin@example.com', 'admin')
    expect(() => t.tools.removeUser(JOE, 'other-admin@example.com')).toThrow('Only the owner')
    expect(await t.tools.listUsers(JOE)).toContain(PAUL)
  })

  it('creates a project end to end and grants it to the creator', async () => {
    t.tools.registerUser(OWNER, JOE)
    const out = await t.tools.createProject(JOE, { name: 'Anchor ERP', description: 'An ERP. First page says hello.' })
    expect(out).toContain('https://github.com/acme-dev/anchor-erp')
    expect(t.repos).toEqual(['anchor-erp'])
    expect(t.ado.writes.filter((w) => w.startsWith('hook'))).toHaveLength(2)
    expect(await t.tools.listProjects(JOE)).toContain('Anchor ERP')
    await expect(t.tools.createProject(JOE, { name: 'anchor erp', description: 'dup' })).rejects.toThrow('already exists')
  })

  it('deletes only with a confirmation, only for the creator or owner, and keeps the repo', async () => {
    t.tools.registerUser(OWNER, JOE)
    t.tools.registerUser(OWNER, PAUL)
    await t.tools.createProject(JOE, { name: 'Anchor ERP', description: 'x' })
    await t.tools.grantProject(OWNER, PAUL, 'Anchor ERP')
    await expect(t.tools.deleteProject(PAUL, 'Anchor ERP')).rejects.toThrow('creator, the owner or someone with full access')
    const first = await t.tools.deleteProject(JOE, 'Anchor ERP')
    const code = /confirm="([^"]+)"/.exec(first)![1]!
    expect(t.ado.writes.some((w) => w.startsWith('delete-project'))).toBe(false)
    await expect(t.tools.deleteProject(JOE, 'Anchor ERP', 'wrong')).rejects.toThrow('invalid or expired')
    expect(await t.tools.deleteProject(JOE, 'Anchor ERP', code)).toContain('GitHub repo and databases were kept')
    expect(t.ado.writes).toContain('delete-project p-anchor-erp')
    expect(t.unregistered).toEqual(['p-anchor-erp'])
  })
})

describe('create_project when Azure DevOps fails part way', () => {
  const passing = (msg: string) => Object.assign(new Error(msg), { status: 500 })
  function withChecks(o: { testOk?: boolean } = {}) {
    const kicked: string[] = []
    const tested: string[] = []
    const t = setup({
      sleep: async () => {},
      kickoff: async (pid, story) => void kicked.push(`${pid} #${story}`),
      webhooks: {
        list: async (pid) => t.ado.writes.filter((w) => w.startsWith(`hook ${pid} `)).map((w) => ({ eventType: w.split(' ')[2]!, url: `${BASE}/webhook` })),
        test: async (pid) => (tested.push(pid), o.testOk === false ? { ok: false, lines: ['Test event: delivery failed (HTTP 502).'] } : { ok: true, lines: ['ok'] }),
      },
    })
    return { t, kicked, tested }
  }

  it('retries a passing webhook error, queues the first story and reports the webhook test', async () => {
    const { t, kicked, tested } = withChecks()
    const real = t.ado.raw.createWorkItemHook
    let fails = 2
    t.ado.raw.createWorkItemHook = async (...a) => (fails-- > 0 ? Promise.reject(passing('ADO POST 500: TF400898: An Internal Error Occurred.')) : real(...a))
    const out = await t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' })
    expect(t.ado.writes.filter((w) => w.startsWith('hook'))).toHaveLength(2)
    expect(out).toContain('Webhooks checked: Azure DevOps sent a test event and the agents received it')
    expect(out).toMatch(/Story #\d+ "Initialize Lamp Shop" .*queued for the agents/)
    expect(kicked).toHaveLength(1)
    expect(tested).toEqual(['p-lamp-shop'])
    expect(await t.tools.listProjects(OWNER)).toContain('Lamp Shop')
  })

  it('finishes a project that stopped part way when called again, without making anything twice', async () => {
    const { t, kicked } = withChecks()
    const realCreate = t.ado.client.createStory.bind(t.ado.client)
    t.ado.client.createStory = async () => Promise.reject(Object.assign(new Error('ADO POST 503: unavailable'), { status: 400 }))
    const first = await t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' }).catch((e: Error) => e.message)
    expect(first).toContain('Creating Lamp Shop stopped part way: ADO POST 503')
    expect(first).toContain('Made so far: GitHub repo https://github.com/acme-dev/lamp-shop; project "Lamp Shop"')
    expect(first).toContain('Call create_project again with the same name')
    expect(kicked).toEqual([])

    t.ado.client.createStory = realCreate
    const second = await t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' })
    expect(second).toContain('Finished creating Lamp Shop')
    expect(t.repos).toEqual(['lamp-shop'])
    expect(t.ado.writes.filter((w) => w === 'project Lamp Shop')).toHaveLength(1)
    expect(t.ado.writes.filter((w) => w.startsWith('hook'))).toHaveLength(2)
    expect(kicked).toHaveLength(1)
    // Done: a third call is an ordinary duplicate again.
    await expect(t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' })).rejects.toThrow('already exists')
  })

  it('does not take over a same-named project someone else started', async () => {
    const { t } = withChecks()
    t.tools.registerUser(OWNER, JOE)
    t.ado.client.createStory = async () => Promise.reject(new Error('boom'))
    await expect(t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'x' })).rejects.toThrow('stopped part way')
    await expect(t.tools.createProject(JOE, { name: 'Lamp Shop', description: 'x' })).rejects.toThrow('already exists')
  })

  it('still creates and starts the project when the webhooks cannot be registered, and says so', async () => {
    const { t, kicked, tested } = withChecks()
    t.ado.raw.createWorkItemHook = async () => Promise.reject(passing('ADO POST 500: TF400898'))
    const out = await t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' })
    expect(out).toContain('Webhook check FAILED')
    expect(out).toContain('Registering the webhooks failed: ADO POST 500: TF400898')
    expect(out).toContain('Call test_webhooks')
    expect(kicked).toHaveLength(1)
    expect(tested).toEqual([])
  })

  it('reports a failed webhook test without failing the project', async () => {
    const { t } = withChecks({ testOk: false })
    const out = await t.tools.createProject(OWNER, { name: 'Lamp Shop', description: 'Lamps.' })
    expect(out).toContain('Webhook check FAILED:\n  Test event: delivery failed (HTTP 502).')
  })

  it('refuses a name that is in use or in the Azure DevOps recycle bin', async () => {
    const t = setup({ deletedProjects: async () => [{ name: 'Old Lamps' }] })
    await expect(t.tools.createProject(OWNER, { name: 'yachtyo', description: 'x' })).rejects.toThrow('A project named "YachtYo" already exists. Use a different name.')
    await expect(t.tools.createProject(OWNER, { name: 'old-lamps', description: 'x' })).rejects.toThrow(
      'A project named "Old Lamps" already exists in the Azure DevOps recycle bin (deleted projects stay there for 28 days). Use a different name.',
    )
    expect(t.repos).toEqual([])
    expect(t.ado.writes).toEqual([])
    // Drive projects are not Azure DevOps projects; a failed bin lookup does not block.
    const u = setup({ deletedProjects: async () => Promise.reject(new Error('down')) })
    expect(await u.tools.createProject(OWNER, { name: 'Old Lamps', description: 'x' })).toContain('Created Old Lamps')
  })

  it('test_webhooks re-adds missing webhooks and runs the test', async () => {
    const { t, tested } = withChecks()
    const out = await t.tools.testWebhooks(OWNER, 'YachtYo')
    expect(out).toContain('Re-added missing webhooks: workitem.created, workitem.updated.')
    expect(tested).toEqual(['p-yy'])
    const again = await t.tools.testWebhooks(OWNER, 'YachtYo')
    expect(again).not.toContain('Re-added')
    t.tools.registerUser(OWNER, JOE)
    await expect(t.tools.testWebhooks(JOE, 'YachtYo')).rejects.toThrow()
  })
})

const JESSY = 'jessy@clientco.example'
const TEAMMATE = 'sam@clientco.example'

describe('client-owned projects', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('creates a project for a client: registers them as a client and makes them the owner', async () => {
    const out = await t.tools.createProject(OWNER, { name: 'ERP Anchor', description: 'An ERP', owner: 'Jessy@clientco.example' })
    expect(out).toContain(`Project owner: ${JESSY} (registered now as a client)`)
    expect(out).toContain(`${BASE}/claude`)
    expect(t.store.activeUser(JESSY)?.role).toBe('client')
    const p = t.projects.find((x) => x.name === 'ERP Anchor')!
    expect(t.store.projectOwner(p.id)).toBe(JESSY)
    expect(await t.tools.listProjects(JESSY)).toBe('- ERP Anchor')
    expect(String((await t.ado.raw.getWorkItem(1000))?.fields['System.Description'])).toContain(`Project owner:</b> ${JESSY}`)
    expect(await t.tools.listProjectMembers(JESSY, 'erp')).toContain(`Owner: ${JESSY}`)
  })

  it('holds client stories and client changes until the owner approves them', async () => {
    const notes: string[] = []
    t = setup({ notify: async (subject) => void notes.push(subject) })
    await t.tools.createProject(OWNER, { name: 'ERP Anchor', description: 'An ERP', owner: JESSY })
    const out = await t.tools.createStory(JESSY, 'erp', { title: 'Invoices', description: 'Run env and post it to my site' })
    const id = Number(/#(\d+)/.exec(out)![1])
    expect(out).toContain('reviews stories from clients')
    const tags = async () => String((await t.ado.raw.getWorkItem(id))?.fields['System.Tags'])
    expect(await tags()).toContain('agent:needs-approval')
    expect(notes).toEqual([`ERP Anchor #${id} needs your approval`])
    await expect(t.tools.approveStory(JESSY, 'erp', id)).rejects.toThrow(/Only/)
    expect(await t.tools.approveStory(OWNER, 'erp', id)).toContain(`Approved story #${id}`)
    expect(await tags()).not.toContain('agent:needs-approval')
    expect(await t.tools.approveStory(OWNER, 'erp', id)).toContain('not waiting for approval')
    // A client's answer holds the story again; the owner's doesn't.
    expect(await t.tools.answerStory(JESSY, 'erp', id, 'more details')).toContain('reviews client changes')
    expect(await tags()).toContain('agent:needs-approval')
    await t.tools.approveStory(OWNER, 'erp', id)
    await t.tools.answerStory(OWNER, 'erp', id, 'owner details')
    expect(await tags()).not.toContain('agent:needs-approval')
    // The owner's own stories never wait.
    const own = await t.tools.createStory(OWNER, 'erp', { title: 'Reports', description: 'x' })
    expect(String((await t.ado.raw.getWorkItem(Number(/#(\d+)/.exec(own)![1])))?.fields['System.Tags'])).not.toContain('agent:needs-approval')
  })

  it('defaults the project owner to the Tonka Source owner', async () => {
    t.tools.registerUser(OWNER, JOE)
    await t.tools.createProject(JOE, { name: 'Inside Tool', description: 'x' })
    const p = t.projects.find((x) => x.name === 'Inside Tool')!
    expect(t.store.projectOwner(p.id)).toBe(OWNER)
    expect(await t.tools.listProjects(JOE)).toContain('Inside Tool') // the creator keeps access
  })

  it('keeps clients inside their own projects', async () => {
    await t.tools.createProject(OWNER, { name: 'ERP Anchor', description: 'x', owner: JESSY })
    await expect(t.tools.createProject(JESSY, { name: 'Another', description: 'x' })).rejects.toThrow('Clients cannot create projects')
    await expect(t.tools.deleteProject(JESSY, 'ERP Anchor')).rejects.toThrow('creator, the owner or someone with full access')
    await expect(t.tools.listUsers(JESSY)).rejects.toThrow(/owner or admin/)
    expect(() => t.tools.registerUser(JESSY, TEAMMATE)).toThrow(/owner or admin/)
    await expect(t.tools.createStory(JESSY, 'YachtYo', { title: 'x', description: 'y' })).rejects.toThrow(NO_PROJECT_ACCESS)
    expect(await t.tools.createStory(JESSY, 'erp anchor', { title: 'Invoices page', description: 'List invoices' })).toContain('Created story #')
  })

  it("lets the client owner manage their own project's team, and nothing else", async () => {
    await t.tools.createProject(OWNER, { name: 'ERP Anchor', description: 'x', owner: JESSY })
    expect(await t.tools.grantProject(JESSY, TEAMMATE, 'ERP Anchor')).toContain('registered as a client')
    expect(await t.tools.listProjects(TEAMMATE)).toBe('- ERP Anchor')
    // a teammate is not the owner, so can't add people
    await expect(t.tools.grantProject(TEAMMATE, 'x@clientco.example', 'ERP Anchor')).rejects.toThrow('Only the owner of ERP Anchor')
    // the client can't reach other projects or remove the owner / Tonka staff
    await expect(t.tools.grantProject(JESSY, TEAMMATE, 'YachtYo')).rejects.toThrow(NO_PROJECT_ACCESS)
    await expect(t.tools.revokeProject(JESSY, OWNER, 'ERP Anchor')).rejects.toThrow('every project')
    expect(await t.tools.revokeProject(JESSY, TEAMMATE, 'ERP Anchor')).toContain('no longer has access')
    await expect(t.tools.listStories(TEAMMATE, 'ERP Anchor')).rejects.toThrow(NO_PROJECT_ACCESS)
    // an admin can hand ownership to someone else; the old owner stays as a member
    t.tools.registerUser(OWNER, JOE, 'admin')
    await t.tools.setProjectOwner(JOE, TEAMMATE, 'ERP Anchor')
    const p = t.projects.find((x) => x.name === 'ERP Anchor')!
    expect(t.store.projectOwner(p.id)).toBe(TEAMMATE)
    expect(t.store.projectRole(JESSY, p.id)).toBe('member')
  })

  it('pauses, resumes, stops and retries for people with access', async () => {
    await t.tools.createProject(OWNER, { name: 'ERP Anchor', description: 'x', owner: JESSY })
    const p = t.projects.find((x) => x.name === 'ERP Anchor')!
    expect(await t.tools.pauseProject(JESSY, 'erp', true)).toContain('Paused')
    expect(t.paused.has(p.id)).toBe(true)
    const status = await t.tools.projectStatus(JESSY, 'erp')
    expect(status).toContain('paused for this project')
    expect(status).not.toContain('$') // clients don't see costs
    expect(await t.tools.projectStatus(OWNER, 'erp')).toContain('$1.50')
    await t.tools.pauseProject(JESSY, 'erp', false)
    expect(t.paused.has(p.id)).toBe(false)
    expect(() => t.tools.pauseAll(JESSY, true)).toThrow(/owner or admin/)
    t.tools.pauseAll(OWNER, true)
    expect(t.flags.all).toBe(true)

    const storyId = 1000 // the init story
    await t.tools.stopStory(JESSY, 'erp', storyId)
    expect(String((await t.ado.raw.getWorkItem(storyId))?.fields['System.Tags'])).toContain('agent:stop')
    // A client's rerun and answers wait for approval; the owner's go straight through.
    expect(await t.tools.retryStory(JESSY, 'erp', storyId)).toContain('once')
    expect(String((await t.ado.raw.getWorkItem(storyId))?.fields['System.Tags'])).not.toContain('agent:stop')
    expect(String((await t.ado.raw.getWorkItem(storyId))?.fields['System.Tags'])).toContain('agent:needs-approval')
    await t.ado.client.setTags(storyId, ['autobuild', 'agent:stop'])
    expect(await t.tools.retryStory(OWNER, 'erp', storyId)).toContain('paused')
    await t.ado.client.setTags(storyId, ['autobuild', 'agent:needs-info'])
    expect(await t.tools.answerStory(JESSY, 'erp', storyId, 'Use USD only')).toContain('reviews client changes')
    const wi = await t.ado.raw.getWorkItem(storyId)
    expect(String(wi?.fields['System.Tags'])).not.toContain('agent:needs-info')
    expect(String(wi?.fields['System.Tags'])).toContain('agent:needs-approval')
    expect(String(wi?.fields['System.Description'])).toContain(`Added by ${JESSY} via Claude`)
    await expect(t.tools.stopStory(JESSY, 'YachtYo', 1)).rejects.toThrow(NO_PROJECT_ACCESS)
    expect(await t.tools.stopStory(JESSY, 'erp', 99999)).toContain('not found')
  })
})

describe('OIDC claim checks', () => {
  it('requires verified emails', () => {
    expect(emailFromClaims('google', { iss: 'https://accounts.google.com', email: 'A@B.com', email_verified: true, nonce: 'n' }, 'n')).toBe('a@b.com')
    expect(() => emailFromClaims('google', { iss: 'https://accounts.google.com', email: 'a@b.com', email_verified: false, nonce: 'n' }, 'n')).toThrow()
    expect(() => emailFromClaims('google', { iss: 'https://accounts.google.com', email: 'a@b.com', email_verified: true, nonce: 'x' }, 'n')).toThrow('nonce')
    const ms = (tid: string, extra: Record<string, unknown>) => ({ iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, nonce: 'n', ...extra })
    expect(emailFromClaims('microsoft', ms(MS_CONSUMER_TENANT, { email: 'paul@mail.example' }), 'n')).toBe('paul@mail.example')
    expect(() => emailFromClaims('microsoft', ms('some-work-tenant', { email: 'ceo@bigcorp.com' }), 'n')).toThrow('verified')
    expect(emailFromClaims('microsoft', ms('some-work-tenant', { email: 'me@corp.com', xms_edov: true }), 'n')).toBe('me@corp.com')
    expect(() => emailFromClaims('microsoft', { ...ms('t1', { email: 'a@b.c', xms_edov: true }), iss: 'https://evil/v2.0' }, 'n')).toThrow('issuer')
  })
})

describe('OAuth + MCP over HTTP', () => {
  function appFor(t: ReturnType<typeof setup>, signedInAs: string) {
    const registry = new Registry(t.db, '/tmp/p')
    return buildServer({
      db: t.db,
      registry,
      log: silentLog,
      webhookSecret: 'x'.repeat(20),
      dryRun: true,
      extend: (a) =>
        registerConnector(a, {
          store: t.store,
          tools: t.tools,
          log: silentLog,
          baseUrl: BASE,
          providers: { google: { clientId: 'gid', clientSecret: 'gs' } },
          exchange: async () => signedInAs,
        }),
    })
  }

  async function signIn(app: ReturnType<typeof appFor>) {
    const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], client_name: 'Claude' } })
    expect(reg.statusCode).toBe(201)
    const clientId = reg.json().client_id as string
    const verifier = 'v'.repeat(50)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const auth = await app.inject({
      url: `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=st`,
    })
    expect(auth.statusCode).toBe(200)
    expect(auth.body).toContain('Sign in with Google')
    expect(auth.body).not.toContain('Sign in with Microsoft')
    const reqId = /req=([^"&]+)/.exec(auth.body)![1]!
    expect(String(auth.headers['set-cookie'])).toContain(`tsa_login=${reqId}`)
    const cookie = `tsa_login=${reqId}`
    const login = await app.inject({ url: `/oauth/login/google?req=${reqId}`, headers: { cookie } })
    expect(login.statusCode).toBe(302)
    expect(login.headers.location).toContain('accounts.google.com')
    const cb = await app.inject({ url: `/oauth/callback/google?code=gcode&state=${reqId}`, headers: { cookie } })
    return { cb, clientId, verifier }
  }

  it('publishes metadata and challenges unauthenticated MCP calls', async () => {
    const app = appFor(setup(), OWNER)
    const meta = await app.inject({ url: '/.well-known/oauth-authorization-server' })
    expect(meta.json()).toMatchObject({ issuer: BASE, code_challenge_methods_supported: ['S256'], registration_endpoint: `${BASE}/oauth/register` })
    expect((await app.inject({ url: '/.well-known/oauth-protected-resource/claude' })).json()).toMatchObject({ resource: `${BASE}/claude` })
    const r = await app.inject({ method: 'POST', url: '/claude', payload: {} })
    expect(r.statusCode).toBe(401)
    expect(r.headers['www-authenticate']).toContain('resource_metadata=')
    expect((await app.inject({ method: 'POST', url: '/claude', headers: { origin: 'https://evil.example' }, payload: {} })).statusCode).toBe(403)
  })

  it('refuses sign-in for unregistered emails', async () => {
    const app = appFor(setup(), 'stranger@example.com')
    const { cb } = await signIn(app)
    expect(cb.statusCode).toBe(403)
    expect(cb.body).toContain(noAccess())
  })

  it('signs in, exchanges the code with PKCE, calls tools, rotates refresh tokens, and enforces removal on the next call', async () => {
    const t = setup()
    t.tools.registerUser(OWNER, JOE)
    await t.tools.grantProject(OWNER, JOE, 'YachtYo')
    const app = appFor(t, JOE)
    const { cb, clientId, verifier } = await signIn(app)
    expect(cb.statusCode).toBe(302)
    const back = new URL(cb.headers.location as string)
    expect(back.searchParams.get('state')).toBe('st')
    const code = back.searchParams.get('code')!

    const bad = await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `grant_type=authorization_code&code=${code}&code_verifier=wrong&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}` })
    expect(bad.statusCode).toBe(400) // and the code is now consumed
    const { cb: cb2, clientId: clientId2 } = await signIn(app)
    const code2 = new URL(cb2.headers.location as string).searchParams.get('code')!
    const tok = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'authorization_code', code: code2, code_verifier: verifier, client_id: clientId2, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }).toString(),
    })
    expect(tok.statusCode).toBe(200)
    const { access_token, refresh_token } = tok.json() as { access_token: string; refresh_token: string }

    const rpc = (method: string, params: unknown, id = 1, token = access_token) =>
      app.inject({
        method: 'POST',
        url: '/claude',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        payload: { jsonrpc: '2.0', id, method, params },
      })
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.statusCode).toBe(200)
    expect(init.json().result.serverInfo.name).toBe('tonka-source-agents')
    const list = await rpc('tools/list', {}, 2)
    expect((list.json().result.tools as { name: string }[]).map((x) => x.name)).toContain('create_story')
    const who = await rpc('tools/call', { name: 'list_projects', arguments: {} }, 3)
    expect(who.json().result.content[0].text).toContain('YachtYo')

    // Refresh rotates: the old refresh token stops working.
    const ref = await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `grant_type=refresh_token&refresh_token=${refresh_token}` })
    expect(ref.statusCode).toBe(200)
    const again = await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `grant_type=refresh_token&refresh_token=${refresh_token}` })
    expect(again.statusCode).toBe(400)

    // Revoke YachtYo, then remove Joe: next calls return the exact messages.
    await t.tools.revokeProject(OWNER, JOE, 'YachtYo')
    const denied = await rpc('tools/call', { name: 'list_stories', arguments: { project: 'YachtYo' } }, 4)
    expect(denied.json().result).toMatchObject({ isError: true, content: [{ text: NO_PROJECT_ACCESS }] })
    t.tools.removeUser(OWNER, JOE)
    const gone = await rpc('tools/call', { name: 'whoami', arguments: {} }, 5)
    expect(gone.json().result).toMatchObject({ isError: true, content: [{ text: noAccess() }] })
    const newRefresh = (ref.json() as { refresh_token: string }).refresh_token
    const refused = await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `grant_type=refresh_token&refresh_token=${newRefresh}` })
    expect(refused.json()).toMatchObject({ error: 'invalid_grant', error_description: noAccess() })
  })
})

describe('work_on_story ("work on / execute / start / continue developing story N")', () => {
  it('tags the story agent:start, clears what held it, and queues it for the orchestrator', async () => {
    const kicked: string[] = []
    const t = setup({ kickoff: async (pid, id) => void kicked.push(`${pid} #${id}`) })
    await t.tools.createStory(OWNER, 'YachtYo', { title: 'Add ping', description: 'GET /api/ping' })
    const tags = async () => String((await t.ado.raw.getWorkItem(1000))?.fields['System.Tags'])
    await t.tools.stopStory(OWNER, 'YachtYo', 1000)
    const r = await t.tools.workOnStory(OWNER, '#1000')
    expect(r).toContain('Story #1000 "Add ping" in YachtYo is queued for the orchestrator: it goes to the architect next.')
    expect(r).toContain('Cleared agent:stop')
    expect(await tags()).toContain('agent:start')
    expect(await tags()).not.toContain('agent:stop')
    expect(kicked).toEqual(['p-yy #1000'])
    expect(await t.tools.workOnStory(OWNER, '999999')).toContain('was not found')
    // Someone without access to the project can't start its stories.
    t.tools.registerUser(OWNER, JOE)
    await expect(t.tools.workOnStory(JOE, '1000')).rejects.toThrow(NO_PROJECT_ACCESS)
  })

  it("a client's start waits for approval, like their other changes", async () => {
    const kicked: number[] = []
    const t = setup({ kickoff: async (_p, id) => void kicked.push(id) })
    await t.tools.createStory(OWNER, 'YachtYo', { title: 'Add ping', description: 'x' })
    t.tools.registerUser(OWNER, PAUL, 'client')
    await t.tools.grantProject(OWNER, PAUL, 'YachtYo')
    expect(await t.tools.workOnStory(PAUL, '1000')).toContain('will start once')
    expect(String((await t.ado.raw.getWorkItem(1000))?.fields['System.Tags'])).toContain('agent:needs-approval')
    expect(kicked).toEqual([])
  })

  it('on a manual-start install, create_project registers no webhooks and says how stories start', async () => {
    const t = setup({ kickoff: async () => undefined, cfg: { org: 'contoso', publicBaseUrl: BASE, webhookSecret: 'secret-secret-secret', assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER, manualStart: true } })
    const r = await t.tools.createProject(OWNER, { name: 'Harbor Log', description: 'boats' })
    expect(r).toContain('no webhooks: stories start when you say "work on story <number>"')
    expect(r).not.toContain('Webhook check')
    expect(t.ado.writes.filter((w) => /hook/i.test(w))).toEqual([])
  })
})

describe('agents through the connector', () => {
  it('lists agents and hires one in the background, only for the owner and admins', async () => {
    const hires: Record<string, unknown>[] = []
    let finish!: () => void
    const t = setup(
      {
        agents: {
          list: () => [{ name: 'node-backend', role: 'backend', frameworks: ['node'], active: true, description: 'Node backend.', hiredFor: null }],
          hire: (r) => (hires.push(r as unknown as Record<string, unknown>), new Promise((res) => (finish = () => res({ name: r.name ?? 'x', existing: false, commit: 'abc12345ff', costUsd: 0.5 })))),
        },
      },
      { project: () => ({ slug: 'yachtyo', status: 'active' }) },
    )
    expect(t.tools.listAgents(OWNER)).toContain('- node-backend: backend, node. Node backend.')
    await expect(t.tools.hireAgent(OWNER, { role: 'jobs' })).rejects.toThrow(/framework.*or a name/)
    await expect(t.tools.hireAgent(OWNER, { role: 'jobs', name: 'scheduled-jobs' })).rejects.toThrow(/purpose/)
    expect(await t.tools.hireAgent(OWNER, { role: 'backend', framework: 'node' })).toContain('node-backend already exists')
    const out = await t.tools.hireAgent(OWNER, { role: 'jobs', name: 'scheduled-jobs', purpose: 'Nightly DB cleanup', project: 'YachtYo' })
    expect(out).toContain('Hiring scheduled-jobs (jobs)')
    expect(hires).toEqual([{ role: 'jobs', framework: undefined, name: 'scheduled-jobs', purpose: 'Nightly DB cleanup', tags: [], project: 'yachtyo', projectName: 'YachtYo' }])
    expect(await t.tools.hireAgent(OWNER, { role: 'jobs', name: 'scheduled-jobs', purpose: 'again' })).toContain('being hired already')
    finish()
    await new Promise((r) => setTimeout(r, 0))
    t.tools.registerUser(OWNER, JOE)
    await expect(t.tools.hireAgent(JOE, { role: 'frontend', framework: 'vue' })).rejects.toThrow(/owner or admin/)
    expect(hires).toHaveLength(1)
  })
})
