import { hashPassword } from '../src/connector/password.js'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { registerConnector } from '../src/connector/http.js'
import { ConnectorStore, noAccess } from '../src/connector/store.js'
import { ConnectorTools } from '../src/connector/tools.js'
import { buildServer } from '../src/http/server.js'
import { PortalData } from '../src/portal/data.js'
import { registerPortal, type PortalDeps } from '../src/portal/http.js'
import { openDb, rememberTitle, setProjectPaused, isProjectPaused } from '../src/queue/db.js'
import { enqueue } from '../src/queue/events.js'
import { Registry } from '../src/router/registry.js'
import { SiteAccess } from '../src/hosting/siteAccess.js'
import { fakeAdo, silentLog, story } from './helpers.js'
import { textHash } from '../src/agents/edit.js'
import { createRunbooks } from '../src/runbooks.js'

const OWNER = 'jordan@example.com'
const JESSY = 'jessy@client.example'
const BASE = 'https://agents.example.com'

function setup(team?: PortalDeps['team'], password?: PortalDeps['password'], baseUrl = BASE, extra: Partial<PortalDeps> | ((db: ReturnType<typeof openDb>) => Partial<PortalDeps>) = {}) {
  const db = openDb(':memory:')
  const store = new ConnectorStore(db)
  store.ensureOwner(OWNER)
  const registry = new Registry(db, '/tmp/p')
  for (const [id, name] of [
    ['p-yy', 'YachtYo'],
    ['p-erp', 'ERP Anchor'],
  ] as const) {
    registry.claimForBootstrap({ adoProjectId: id, name, storyId: null, repoUrl: `https://github.com/x/${id}` })
    registry.setStatus(id, 'active')
  }
  const items = [
    story(11, { 'System.TeamProject': 'YachtYo', 'System.Tags': 'autobuild; agent:blocked', 'System.Title': 'Ping', 'System.Description': '<p>old</p>' }),
    story(21, { 'System.TeamProject': 'ERP Anchor', 'System.Tags': 'autobuild; agent:building', 'System.Title': 'Invoices' }),
  ]
  const ado = fakeAdo(items, [
    { id: 'p-yy', name: 'YachtYo' },
    { id: 'p-erp', name: 'ERP Anchor' },
  ])
  const tools = new ConnectorTools({
    store,
    ado: ado.client,
    createRepo: async () => 'x',
    unregister: () => undefined,
    cfg: { org: 'contoso', publicBaseUrl: BASE, webhookSecret: 's'.repeat(20), assignee: OWNER, appsDomain: 'example.com', ownerEmail: OWNER },
    controls: {
      isPaused: (id) => isProjectPaused(db, id),
      setPaused: (id, p) => setProjectPaused(db, id, p),
      isAllPaused: () => false,
      setAllPaused: () => undefined,
      project: () => undefined,
      stories: () => [],
      triggers: (id) => registry.get(id)?.triggers ?? null,
      setTriggers: (id, json) => (registry.get(id) ? (registry.update(id, { triggers: json }), true) : false),
    },
  })
  const now = Date.now()
  const steps = [
    { name: 'architect', startedAt: new Date(now - 60_000).toISOString(), finishedAt: new Date(now - 50_000).toISOString(), status: 'ok', costUsd: 0.4 },
    { name: 'checks', startedAt: new Date(now - 40_000).toISOString(), finishedAt: new Date(now - 30_000).toISOString(), status: 'failed', error: 'npm test failed: secret stack trace' },
  ]
  const ins = db.prepare('INSERT INTO stories (ado_project_id, work_item_id, status, state, last_error, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  ins.run('p-yy', 11, 'blocked', JSON.stringify({ title: 'Ping', costUsd: 1.25, startedAt: steps[0]!.startedAt, steps, summaries: {}, commits: ['abc'], fixRounds: 2 }), 'tests still failing: secret stack trace', now - 30_000)
  ins.run(
    'p-erp',
    21,
    'running',
    JSON.stringify({ title: 'Invoices', costUsd: 0.9, steps: [{ name: 'build-backend', startedAt: new Date(now - 5_000).toISOString(), status: 'running' }], summaries: {}, commits: [] }),
    null,
    now - 5_000,
  )
  // Story 21 is being processed right now; story 31 is waiting in the queue.
  enqueue(db, { eventType: 'workitem.updated', workItemId: 21, rev: 3, projectIdHint: 'p-erp' })
  db.prepare("UPDATE events SET status = 'processing' WHERE work_item_id = 21").run()
  enqueue(db, { eventType: 'workitem.created', workItemId: 31, rev: 1, projectIdHint: 'p-erp' })

  const data = new PortalData(db, registry, ado.client)
  let signedInAs = OWNER
  const app = buildServer({
    db,
    registry,
    log: silentLog,
    webhookSecret: 'x'.repeat(20),
    dryRun: true,
    portalHome: true,
    extend: (a) => {
      const providers = { google: { clientId: 'gid', clientSecret: 'gs' } }
      registerConnector(a, { store, tools, log: silentLog, baseUrl, providers, exchange: async () => signedInAs, password })
      registerPortal(a, { store, tools, data, registry, log: silentLog, baseUrl, adoOrg: 'contoso', providers, team, password, ...(typeof extra === 'function' ? extra(db) : extra) })
    },
  })
  const signIn = async (email: string) => {
    signedInAs = email
    const start = await app.inject({ url: '/login/google' })
    expect(start.statusCode).toBe(302)
    const u = new URL(String(start.headers.location))
    expect(u.host).toBe('accounts.google.com')
    expect(u.searchParams.get('redirect_uri')).toBe(`${BASE}/oauth/callback/google`)
    expect(String(start.headers['set-cookie'])).toContain(`tsa_login=${u.searchParams.get('state')}`)
    const cb = await app.inject({ url: `/oauth/callback/google?code=c&state=${u.searchParams.get('state')}`, headers: { cookie: `tsa_login=${u.searchParams.get('state')}` } })
    return cb
  }
  const cookieOf = (cb: { headers: Record<string, unknown> }) =>
    ([cb.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('tsa_session=')) ?? '').split(';')[0]!
  return { db, store, tools, ado, items, app, signIn, cookieOf, data }
}

describe('portal', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('shows a sign-in page, signs in with a session cookie, and redirects www', async () => {
    const home = await t.app.inject({ url: '/' })
    expect(home.body).toContain('Sign in with Google')
    expect((await t.app.inject({ url: '/api/state' })).statusCode).toBe(401)
    const cb = await t.signIn(OWNER)
    expect(cb.statusCode).toBe(302)
    expect(cb.headers.location).toBe('/')
    expect(String(cb.headers['set-cookie'])).toMatch(/tsa_session=.+HttpOnly; Secure; SameSite=Lax/)
    const page = await t.app.inject({ url: '/', headers: { cookie: t.cookieOf(cb) } })
    expect(page.body).toContain('id="rows"')
    const www = await t.app.inject({ url: '/privacy', headers: { host: 'www.agents.example.com' } })
    expect(www.statusCode).toBe(301)
    expect(www.headers.location).toBe(`${BASE}/privacy`)
  })

  it('refuses people who are not registered, and ends access when someone is removed', async () => {
    const refused = await t.signIn('stranger@example.com')
    expect(refused.statusCode).toBe(403)
    expect(String(refused.headers['set-cookie'] ?? '')).not.toContain('tsa_session=')

    t.tools.registerUser(OWNER, JESSY, 'client')
    const cookie = t.cookieOf(await t.signIn(JESSY))
    expect((await t.app.inject({ url: '/api/state', headers: { cookie } })).statusCode).toBe(200)
    t.tools.removeUser(OWNER, JESSY)
    expect((await t.app.inject({ url: '/api/state', headers: { cookie } })).statusCode).toBe(401)
    expect((await t.app.inject({ url: '/', headers: { cookie } })).body).toContain(noAccess())
  })

  it('gives the owner every story with steps, costs, errors and live status', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    expect(st.me).toEqual({ email: OWNER, role: 'owner' })
    expect(st.projects.map((p: { name: string }) => p.name).sort()).toEqual(['ERP Anchor', 'YachtYo'])
    const by = (id: number) => st.stories.find((s: { workItemId: number }) => s.workItemId === id)
    expect(by(21)).toMatchObject({ status: 'running', current: 'build-backend', project: 'ERP Anchor', costUsd: 0.9 })
    expect(by(11)).toMatchObject({ status: 'blocked', lastStep: 'checks', costUsd: 1.25, error: expect.stringContaining('secret stack trace') })
    expect(by(11).steps[0]).toMatchObject({ name: 'architect', costUsd: 0.4 })
    expect(by(31)).toMatchObject({ status: 'queued', project: 'ERP Anchor' })
    const detail = (await t.app.inject({ url: '/api/story/p-erp/21', headers: { cookie } })).json()
    expect(detail.events).toHaveLength(1)
  })

  it('shows a client only their projects, without costs or internal errors', async () => {
    t.tools.registerUser(OWNER, JESSY, 'client')
    await t.tools.grantProject(OWNER, JESSY, 'YachtYo')
    const cookie = t.cookieOf(await t.signIn(JESSY))
    const st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    expect(st.projects.map((p: { name: string }) => p.name)).toEqual(['YachtYo'])
    expect(st.stories.map((s: { workItemId: number }) => s.workItemId)).toEqual([11])
    const s = st.stories[0]
    expect(s.costUsd).toBeNull()
    expect(JSON.stringify(s)).not.toContain('secret stack trace')
    expect(s.steps[0].costUsd).toBeUndefined()
    expect((await t.app.inject({ url: '/api/story/p-erp/21', headers: { cookie } })).statusCode).toBe(404)
    expect((await t.app.inject({ url: '/api/story/p-yy/11', headers: { cookie } })).json().events).toEqual([])
    // Actions on someone else's project are refused.
    const stop = await t.app.inject({ method: 'POST', url: '/api/story/p-erp/21/stop', headers: { cookie }, payload: {} })
    expect(stop.statusCode).toBe(400)
    expect(String(t.items[1]!.fields['System.Tags'])).not.toContain('agent:stop')
  })

  it('updates and reruns a blocked story, stops one, and pauses a project', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const retry = await t.app.inject({ method: 'POST', url: '/api/story/p-yy/11/retry', headers: { cookie }, payload: { text: 'Use port 8080 <b>' } })
    expect(retry.statusCode).toBe(200)
    expect(retry.json().message).toContain('will run again with your update')
    const wi = t.items[0]!
    expect(String(wi.fields['System.Tags'])).not.toContain('agent:blocked')
    expect(String(wi.fields['System.Description'])).toContain('Use port 8080 &lt;b&gt;')
    expect(String(wi.fields['System.Description'])).toContain(`Added by ${OWNER} via the portal`)

    const stop = await t.app.inject({ method: 'POST', url: '/api/story/p-erp/21/stop', headers: { cookie }, payload: {} })
    expect(stop.json().message).toContain('Stopped story #21')
    expect(String(t.items[1]!.fields['System.Tags'])).toContain('agent:stop')

    await t.app.inject({ method: 'POST', url: '/api/project/p-erp/pause', headers: { cookie }, payload: { paused: true } })
    expect(isProjectPaused(t.db, 'p-erp')).toBe(true)
    const st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    expect(st.projects.find((p: { id: string }) => p.id === 'p-erp').paused).toBe(true)
  })

  it('shows and changes a project\'s triggers (owner yes, plain member no), and lists planned stories', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    let st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    const erp = st.projects.find((p: { id: string }) => p.id === 'p-erp')
    expect(erp.triggersText).toBe('Architect when a story is Active; dev & QA right after the architect.')
    expect(erp.canEditTriggers).toBe(true)
    const bad = await t.app.inject({ method: 'POST', url: '/api/project/p-erp/triggers', headers: { cookie }, payload: { architect: 'whenever' } })
    expect(bad.statusCode).toBe(400)
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/project/p-erp/triggers',
      headers: { cookie },
      payload: { architect: 'on-assignment', assignee: 'Jordan Rivera', build: 'on-active' },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().message).toContain('assigned to Jordan Rivera')
    st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    expect(st.projects.find((p: { id: string }) => p.id === 'p-erp').triggers).toEqual({ architect: { on: 'on-assignment', assignee: 'Jordan Rivera' }, build: { on: 'on-active' } })

    t.db.prepare("INSERT INTO stories (ado_project_id, work_item_id, status, state, last_error, updated_at) VALUES ('p-erp', 41, 'planned', '{}', 'Planned. Dev & QA start when the story is set Active.', ?)").run(Date.now())
    st = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json()
    expect(st.stories.find((s: { workItemId: number }) => s.workItemId === 41)).toMatchObject({ status: 'planned', error: expect.stringContaining('set Active') })

    t.tools.registerUser(OWNER, 'joe@example.com')
    await t.tools.grantProject(OWNER, 'joe@example.com', 'ERP Anchor')
    const joe = t.cookieOf(await t.signIn('joe@example.com'))
    expect((await t.app.inject({ url: '/api/state', headers: { cookie: joe } })).json().projects[0].canEditTriggers).toBe(false)
    const denied = await t.app.inject({ method: 'POST', url: '/api/project/p-erp/triggers', headers: { cookie: joe }, payload: { architect: 'on-save', build: 'after-architect' } })
    expect(denied.statusCode).toBe(400)
  })

  it('serves a page whose script parses', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const html = (await t.app.inject({ url: '/', headers: { cookie } })).body
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!
    expect(() => new Function(script)).not.toThrow()
    expect(html).toContain('Planned (waiting for Active)')
  })

  it('rejects cross-site and non-JSON posts', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const evil = await t.app.inject({ method: 'POST', url: '/api/story/p-erp/21/stop', headers: { cookie, origin: 'https://evil.example' }, payload: {} })
    expect(evil.statusCode).toBe(403)
    const form = await t.app.inject({
      method: 'POST',
      url: '/api/story/p-erp/21/stop',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'a=1',
    })
    expect(form.statusCode).toBe(403)
    expect(String(t.items[1]!.fields['System.Tags'])).not.toContain('agent:stop')
  })

  it('never shows a story without a title: webhook titles, the cache, then ADO', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    // Story 31 is only queued; ADO knows its title.
    t.items.push(story(31, { 'System.TeamProject': 'ERP Anchor', 'System.Title': 'Purchase orders' }))
    const title = async (id: number) =>
      ((await t.app.inject({ url: '/api/state', headers: { cookie } })).json().stories as { workItemId: number; title: string }[]).find((s) => s.workItemId === id)!.title
    expect(await title(31)).toBe('') // first poll: fetching in the background
    await t.data.titlesSettled()
    expect(await title(31)).toBe('Purchase orders')
    // A webhook title is used straight away.
    rememberTitle(t.db, 41, 'From the webhook')
    enqueue(t.db, { eventType: 'workitem.created', workItemId: 41, rev: 1, projectIdHint: 'p-yy' })
    expect(await title(41)).toBe('From the webhook')
  })

  it('signs out', async () => {
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const out = await t.app.inject({ method: 'POST', url: '/logout', headers: { cookie } })
    expect(out.statusCode).toBe(303)
    expect((await t.app.inject({ url: '/api/state', headers: { cookie } })).statusCode).toBe(401)
  })
})

describe('portal: Open site link', () => {
  const yaml = (hosting: string) => `name: X\nslug: x\nado: { project: X }\ntiers:\n  - { id: backend, agent: backend, paths: [server/**] }\nhosting: ${hosting}\n`
  function folderWith(hosting: string | null) {
    const dir = mkdtempSync(join(tmpdir(), 'site-'))
    if (hosting !== null) {
      mkdirSync(join(dir, '.agents'), { recursive: true })
      writeFileSync(join(dir, '.agents', 'project.yaml'), yaml(hosting))
    }
    return dir
  }
  const data = () => new PortalData(openDb(':memory:'), new Registry(openDb(':memory:'), '/tmp/p'), undefined, 'example.com')

  it('links apps hosted here, a cloud app with a url, and nothing otherwise', () => {
    const d = data()
    expect(d.siteUrl(folderWith('{ kind: local, hostname: ugitfit2.example.com }'), 'ugitfit2')).toBe('https://ugitfit2.example.com')
    expect(d.siteUrl(folderWith('{ kind: local }'), 'cartgirl')).toBe('https://cartgirl.example.com')
    expect(d.siteUrl(folderWith('{ kind: cloudrun, service: yy, url: "https://yachtyo.com" }'), 'yachtyo')).toBe('https://yachtyo.com')
    expect(d.siteUrl(folderWith('{ kind: cloudrun, service: yy }'), 'yachtyo')).toBeNull()
    expect(d.siteUrl(folderWith('{ kind: none }'), 'x')).toBeNull()
    expect(d.siteUrl(folderWith(null), 'x')).toBeNull()
    expect(d.siteUrl(folderWith('{ kind: other, url: "javascript:alert(1)" }'), 'x')).toBeNull()
  })

  it('shows the Team page and its actions to the owner on a team server, and to no one else', async () => {
    const calls: string[] = []
    const tt = setup({
      status: async () => ({ version: '0.4.0', minWorkerVersion: '0.4.0', workers: [], leases: [], locks: [], events: [] }),
      joinCode: async (note) => (calls.push(`code ${note}`), 'join-abc'),
      reassign: async (story, to) => (calls.push(`move ${story} ${to}`), to === 'w-1'),
      remove: async (id) => (calls.push(`remove ${id}`), true),
    })
    const owner = tt.cookieOf(await tt.signIn(OWNER))
    expect((await tt.app.inject({ url: '/api/state', headers: { cookie: owner } })).json().team).toBe(true)
    const pg = await tt.app.inject({ url: '/team', headers: { cookie: owner } })
    expect(pg.statusCode).toBe(200)
    expect(pg.body).toContain('Stories in flight')
    expect((await tt.app.inject({ url: '/api/team-view', headers: { cookie: owner } })).json()).toMatchObject({ version: '0.4.0' })
    const post = (url: string, payload: unknown, cookie = owner) => tt.app.inject({ method: 'POST', url, headers: { cookie, 'content-type': 'application/json', origin: BASE }, payload: JSON.stringify(payload) })
    expect((await post('/api/team-view/join-code', { note: 'Alex' })).json()).toMatchObject({ code: 'join-abc' })
    expect((await post('/api/team-view/reassign', { story: 'p:1', workerId: 'w-1' })).statusCode).toBe(200)
    expect((await post('/api/team-view/reassign', { story: 'p:1', workerId: 'w-9' })).statusCode).toBe(404)
    expect((await post('/api/team-view/remove', { workerId: 'server' })).statusCode).toBe(400)
    expect(calls).toEqual(['code Alex', 'move p:1 w-1', 'move p:1 w-9'])
    // Cross-site form posts are refused.
    expect((await tt.app.inject({ method: 'POST', url: '/api/team-view/join-code', headers: { cookie: owner, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'note=x' })).statusCode).toBe(403)

    await tt.tools.registerUser(OWNER, JESSY, 'client')
    const client = tt.cookieOf(await tt.signIn(JESSY))
    expect((await tt.app.inject({ url: '/team', headers: { cookie: client } })).statusCode).toBe(403)
    expect((await tt.app.inject({ url: '/api/team-view', headers: { cookie: client } })).statusCode).toBe(403)
    expect((await post('/api/team-view/join-code', {}, client)).statusCode).toBe(403)
    expect((await tt.app.inject({ url: '/team' })).statusCode).toBe(302)
    // A portal without team mode has no Team page.
    const plain = setup()
    expect((await plain.app.inject({ url: '/team', headers: { cookie: plain.cookieOf(await plain.signIn(OWNER)) } })).statusCode).toBe(404)
  })

})

describe('owner password sign-in', () => {
  it('signs the owner in on the portal, and refuses wrong passwords and other emails', async () => {
    const t = setup(undefined, { email: OWNER, hash: await hashPassword('correct horse battery') })
    expect((await t.app.inject({ url: '/' })).body).toContain('action="/login/password"')
    const form = (body: Record<string, string>) => ({ method: 'POST' as const, url: '/login/password', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(body).toString() })
    expect((await t.app.inject(form({ email: OWNER, password: 'wrong password!!' }))).statusCode).toBe(401)
    expect((await t.app.inject(form({ email: 'other@example.com', password: 'correct horse battery' }))).statusCode).toBe(401)
    const ok = await t.app.inject(form({ email: OWNER.toUpperCase(), password: 'correct horse battery' }))
    expect(ok.statusCode).toBe(303)
    expect((await t.app.inject({ url: '/api/state', headers: { cookie: t.cookieOf(ok) } })).statusCode).toBe(200)
  })

  it('is absent without a configured hash', async () => {
    const t = setup()
    expect((await t.app.inject({ url: '/' })).body).not.toContain('/login/password')
    const r = await t.app.inject({ method: 'POST', url: '/login/password', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'email=a&password=b' })
    expect(r.statusCode).toBe(401)
  })
})

describe('portal: story links and local sign-in', () => {
  it('opens a story in its own tracker (Jira, GitHub Issues), only for people who can see it', async () => {
    const t = setup()
    t.data.storyUrl = async (id) => (id === 11 ? 'https://acme.atlassian.net/browse/MEATA-1' : null)
    expect((await t.app.inject({ url: '/open/p-yy/11' })).headers.location).toBe('/') // not signed in
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const r = await t.app.inject({ url: '/open/p-yy/11', headers: { cookie } })
    expect(r.statusCode).toBe(302)
    expect(r.headers.location).toBe('https://acme.atlassian.net/browse/MEATA-1')
    expect((await t.app.inject({ url: '/open/p-erp/999', headers: { cookie } })).statusCode).toBe(404)
    // The page sends non-ADO stories through /open instead of building an Azure DevOps link.
    expect((await t.app.inject({ url: '/', headers: { cookie } })).body).toContain("'/open/'")
  })

  it('sends a browser on 127.0.0.1 to the configured localhost address, where its sign-in cookies live', async () => {
    const t = setup(undefined, undefined, 'http://localhost:3000')
    const page = await t.app.inject({ url: '/', headers: { host: '127.0.0.1:3000', accept: 'text/html' } })
    expect(page.statusCode).toBe(302)
    expect(page.headers.location).toBe('http://localhost:3000/')
    // Scripts and API calls (the installer's checks) are not redirected.
    expect((await t.app.inject({ url: '/health', headers: { host: '127.0.0.1:3000' } })).statusCode).toBe(200)
    expect((await t.app.inject({ url: '/', headers: { host: 'localhost:3000', accept: 'text/html' } })).statusCode).toBe(200)
  })
})

describe('dashboard: project bar, settings (gates, environments), people and report', () => {
  const repoGate = () => {
    const calls: string[] = []
    let mode: 'pr' | 'auto' = 'pr'
    return {
      calls,
      projectRepo: {
        mergeMode: async () => mode,
        setMergeMode: async (id: string, m: 'pr' | 'auto', by: string) => (calls.push(`${id} ${m} ${by}`), (mode = m), `PR gate ${m === 'pr' ? 'on' : 'off'}.`),
      },
    }
  }

  it('the page has the project select on its own row, no project chips, and the people columns', async () => {
    const t = setup()
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const html = (await t.app.inject({ url: '/', headers: { cookie } })).body
    expect(html).toMatch(/<div class="pbar">\s*<select id="fproject"/)
    expect(html).not.toContain('id="projects"')
    expect(html).toContain('<th class="hide-sm">Created by</th><th>Assigned to</th>')
  })

  it('reads and saves gates, the PR gate and environment links; the links show in the project bar data', async () => {
    const g = repoGate()
    const t = setup(undefined, undefined, BASE, { projectRepo: g.projectRepo })
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const got = (await t.app.inject({ url: '/api/project/p-erp/settings', headers: { cookie } })).json()
    expect(got).toMatchObject({ triggers: { architect: { on: 'on-active' }, build: { on: 'after-architect' } }, mergeMode: 'pr', mergeError: null, links: [] })

    const save = (payload: object) => t.app.inject({ method: 'POST', url: '/api/project/p-erp/settings', headers: { cookie }, payload })
    const links = [{ name: 'Dev', url: 'https://dev.erp.example.com' }, { name: 'Prod', url: 'https://erp.example.com' }]
    const ok = await save({ architect: 'on-save', build: 'on-active', mergeMode: 'auto', links })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().message).toContain('Environments: Dev, Prod.')
    expect(ok.json().message).toContain('PR gate off.')
    expect(g.calls).toEqual([`p-erp auto ${OWNER}`])
    const p = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json().projects.find((x: { id: string }) => x.id === 'p-erp')
    expect(p).toMatchObject({ links, repoUrl: 'https://github.com/x/p-erp', triggers: { architect: { on: 'on-save' }, build: { on: 'on-active' } } })
    // The gates pass through to the orchestrator: they are the project's stored triggers.
    expect(JSON.parse(t.db.prepare("SELECT triggers FROM projects WHERE ado_project_id = 'p-erp'").get()!.triggers as string)).toMatchObject({ architect: { on: 'on-save' }, build: { on: 'on-active' } })

    // Removing every environment; no PR gate change means no commit to the repo.
    expect((await save({ architect: 'on-active', build: 'after-architect', links: [] })).json().message).toContain('No environment links.')
    expect(g.calls).toHaveLength(1)
    expect((await save({ architect: 'on-active', build: 'after-architect', links: [{ name: 'X', url: 'javascript:alert(1)' }] })).statusCode).toBe(400)
    expect((await save({ architect: 'on-active', build: 'after-architect', mergeMode: 'sometimes' })).statusCode).toBe(400)
  })

  it('only the owner, admins and the project owner see or change settings; clients get no repo link or metrics', async () => {
    const g = repoGate()
    const t = setup(undefined, undefined, BASE, { projectRepo: g.projectRepo })
    t.tools.registerUser(OWNER, 'joe@example.com')
    await t.tools.grantProject(OWNER, 'joe@example.com', 'ERP Anchor')
    const joe = t.cookieOf(await t.signIn('joe@example.com'))
    expect((await t.app.inject({ url: '/api/project/p-erp/settings', headers: { cookie: joe } })).statusCode).toBe(403)
    expect((await t.app.inject({ method: 'POST', url: '/api/project/p-erp/settings', headers: { cookie: joe }, payload: { architect: 'on-save', build: 'after-architect', mergeMode: 'auto' } })).statusCode).toBe(403)
    expect((await t.app.inject({ url: '/api/report.csv', headers: { cookie: joe } })).statusCode).toBe(403)
    expect(g.calls).toEqual([])

    t.tools.registerUser(OWNER, 'cara@client.com', 'client')
    await t.tools.grantProject(OWNER, 'cara@client.com', 'YachtYo')
    const cara = t.cookieOf(await t.signIn('cara@client.com'))
    const st = (await t.app.inject({ url: '/api/state', headers: { cookie: cara } })).json()
    expect(st.projects[0].repoUrl).toBeNull()
    expect(st.stories.every((s: { metrics: unknown }) => s.metrics === null)).toBe(true)
  })

  it('shows who created a story and who it is assigned to, its metrics, and a CSV report for admins', async () => {
    const t = setup()
    const metrics = { runs: 1, retries: 0, blocks: [], needsInfo: 0, questions: 0, qaFailures: 2, humanWaitMs: 0, tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 }, models: {}, code: { files: 4, added: 30, removed: 3, testFiles: 1 }, shippedAt: new Date().toISOString() }
    t.db
      .prepare("INSERT INTO stories (ado_project_id, work_item_id, status, state, last_error, updated_at) VALUES ('p-yy', 51, 'shipped', ?, NULL, ?)")
      .run(JSON.stringify({ title: 'Report me', createdAt: new Date(Date.now() - 3_600_000).toISOString(), createdBy: 'jane@example.com', assignedTo: 'Joe Dev', costUsd: 2, metrics }), Date.now())
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const s = (await t.app.inject({ url: '/api/state', headers: { cookie } })).json().stories.find((x: { workItemId: number }) => x.workItemId === 51)
    expect(s).toMatchObject({ createdBy: 'jane@example.com', assignedTo: 'Joe Dev', metrics: { qaFailures: 2, tokens: { input: 900 }, code: { files: 4 } } })
    expect(s.metrics.leadTimeMs).toBeGreaterThanOrEqual(3_590_000)
    const csv = await t.app.inject({ url: '/api/report.csv', headers: { cookie } })
    expect(csv.statusCode).toBe(200)
    expect(String(csv.headers['content-type'])).toContain('text/csv')
    expect(csv.body).toContain('YachtYo,51,Report me,shipped,jane@example.com,Joe Dev')
  })
})

describe('site visibility: public, private (dashboard sign-in), unpublished', () => {
  const APPS = 'agents.example.com' // apps live at <slug>.<APPS_DOMAIN>, beside the dashboard
  const make = () => {
    const changes: string[] = []
    const t = setup(undefined, undefined, BASE, (db) => ({
      appsDomain: APPS,
      siteAccess: new SiteAccess(db),
      host: { setVisibility: async (slug: string, v: string) => (changes.push(`${slug} ${v}`), { ok: true, instances: [slug] }) },
    }))
    t.data.hostedHere = () => true
    return { ...t, changes }
  }
  // Traefik's forwardAuth call: Host is the engine, the visitor's host and path come as headers.
  const auth = (t: ReturnType<typeof make>, site: string, uri: string, cookie?: string) =>
    t.app.inject({ url: '/_site/auth', headers: { host: 'agents:3000', 'x-forwarded-host': site, 'x-forwarded-uri': uri, ...(cookie ? { cookie } : {}) } })
  const save = (t: ReturnType<typeof make>, cookie: string, visibility: string) =>
    t.app.inject({ method: 'POST', url: '/api/project/p-yy/settings', headers: { cookie }, payload: { architect: 'on-active', build: 'after-architect', visibility } })

  it('an admin switches a site between public, private and unpublished; it goes to the host-runner', async () => {
    const t = make()
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const got = (await t.app.inject({ url: '/api/project/p-yy/settings', headers: { cookie } })).json()
    expect(got).toMatchObject({ visibility: 'public', hostedHere: true, canSetVisibility: true })
    expect((await save(t, cookie, 'private')).json().message).toContain('Site: private')
    expect((await save(t, cookie, 'unpublished')).json().message).toContain('Site: unpublished')
    expect((await save(t, cookie, 'public')).json().message).toContain('Site: public')
    expect(t.changes).toEqual(['yachtyo private', 'yachtyo unpublished', 'yachtyo public'])
    expect((await save(t, cookie, 'hidden')).statusCode).toBe(400)
    // Not hosted on this machine: refused, nothing changes.
    t.data.hostedHere = () => false
    expect((await save(t, cookie, 'private')).json().error).toContain("isn't hosted on this machine")
    expect(t.changes).toHaveLength(3)
  })

  it('a project owner who is not an admin cannot change who sees the site', async () => {
    const t = make()
    t.tools.registerUser(OWNER, 'pat@example.com')
    await t.tools.grantProject(OWNER, 'pat@example.com', 'YachtYo')
    t.store.setProjectOwner('p-yy', 'pat@example.com', OWNER)
    const pat = t.cookieOf(await t.signIn('pat@example.com'))
    // The project owner can open settings (gates, environments) but not change the site's visibility.
    expect((await t.app.inject({ url: '/api/project/p-yy/settings', headers: { cookie: pat } })).json()).toMatchObject({ canSetVisibility: false })
    const r = await save(t, pat, 'private')
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toContain('Only the owner, an admin or someone with full access')
    expect(t.changes).toEqual([])
  })

  it('public sites pass, unpublished sites are 404 for everyone, and the check is not reachable through the dashboard address', async () => {
    const t = make()
    expect((await auth(t, `yachtyo.${APPS}`, '/')).statusCode).toBe(204)
    t.db.prepare("UPDATE projects SET visibility = 'unpublished' WHERE ado_project_id = 'p-yy'").run()
    expect((await auth(t, `yachtyo.${APPS}`, '/')).statusCode).toBe(404)
    const owner = t.cookieOf(await t.signIn(OWNER))
    expect((await auth(t, `yachtyo.${APPS}`, '/', owner)).statusCode).toBe(404) // signed in or not
    expect((await auth(t, `nope.${APPS}`, '/')).statusCode).toBe(404)
    expect((await t.app.inject({ url: '/_site/auth', headers: { host: 'agents.example.com', 'x-forwarded-host': `yachtyo.${APPS}` } })).statusCode).toBe(404)
  })

  it('private: sign in on the dashboard, come back to the page, with a cookie for that site only', async () => {
    const t = make()
    t.db.prepare("UPDATE projects SET visibility = 'private' WHERE ado_project_id = 'p-yy'").run()
    const site = `yachtyo.${APPS}`
    // 1. No site cookie: off to the dashboard's site sign-in, remembering the page.
    const first = await auth(t, site, '/boats?id=3')
    expect(first.statusCode).toBe(302)
    expect(first.headers.location).toBe(`${BASE}/_site/login?host=${encodeURIComponent(site)}&next=${encodeURIComponent('/boats?id=3')}`)
    // 2. Not signed in to the dashboard: remember the site, show sign-in.
    const login = await t.app.inject({ url: new URL(String(first.headers.location)).pathname + new URL(String(first.headers.location)).search })
    expect(login.headers.location).toBe('/')
    const ret = String(login.headers['set-cookie']).split(';')[0]!
    expect(ret).toMatch(/^tsa_return=/)
    // 3. Signed in: the dashboard root sends them back to the site sign-in, which issues a ticket.
    const session = t.cookieOf(await t.signIn(OWNER))
    const back = await t.app.inject({ url: '/', headers: { cookie: `${session}; ${ret}` } })
    expect(back.statusCode).toBe(302)
    const toSite = await t.app.inject({ url: String(back.headers.location), headers: { cookie: session } })
    expect(toSite.statusCode).toBe(302)
    const ticketUrl = new URL(String(toSite.headers.location))
    expect(ticketUrl.host).toBe(site)
    expect(ticketUrl.pathname).toBe('/_tonka/auth')
    // 4. The site's host swaps the ticket for its own cookie and goes back to the page.
    const swap = await auth(t, site, ticketUrl.pathname + ticketUrl.search)
    expect(swap.statusCode).toBe(302)
    expect(swap.headers.location).toBe(`https://${site}/boats?id=3`) // absolute: Traefik would resolve a relative one against agents:3000
    const siteCookie = String(swap.headers['set-cookie']).split(';')[0]!
    expect(String(swap.headers['set-cookie'])).toMatch(/^tsa_site=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/)
    expect(String(swap.headers['set-cookie'])).not.toContain('Domain=')
    // 5. With the cookie the site opens; the ticket can't be used twice; the cookie doesn't open other sites.
    expect((await auth(t, site, '/boats', siteCookie)).statusCode).toBe(200)
    expect((await auth(t, site, ticketUrl.pathname + ticketUrl.search)).statusCode).toBe(403)
    t.db.prepare("UPDATE projects SET visibility = 'private' WHERE ado_project_id = 'p-erp'").run()
    expect((await auth(t, `erp-anchor.${APPS}`, '/', siteCookie)).statusCode).toBe(302)
    // The dashboard's own session cookie is never accepted by a site.
    expect((await auth(t, site, '/', session)).statusCode).toBe(302)
  })

  it('private: someone signed in without access to the project is refused', async () => {
    const t = make()
    t.db.prepare("UPDATE projects SET visibility = 'private' WHERE ado_project_id = 'p-yy'").run()
    t.tools.registerUser(OWNER, 'joe@example.com')
    await t.tools.grantProject(OWNER, 'joe@example.com', 'ERP Anchor')
    const joe = t.cookieOf(await t.signIn('joe@example.com'))
    const r = await t.app.inject({ url: `/_site/login?host=${encodeURIComponent(`yachtyo.${APPS}`)}&next=/`, headers: { cookie: joe } })
    expect(r.statusCode).toBe(403)
    expect(r.body).toContain('has no access to YachtYo')
    // Only paths on the site itself, never another host.
    const owner = t.cookieOf(await t.signIn(OWNER))
    const evil = await t.app.inject({ url: `/_site/login?host=${encodeURIComponent(`yachtyo.${APPS}`)}&next=${encodeURIComponent('//evil.example.com/x')}`, headers: { cookie: owner } })
    const tk = new URL(String(evil.headers.location))
    expect((await auth(t, `yachtyo.${APPS}`, tk.pathname + tk.search)).headers.location).toBe(`https://yachtyo.${APPS}/`)
  })
})

describe('Agents page routes', () => {
  const agents = { dirs: ['./agents'], builtInDir: './agents', model: 'claude-opus-5-5' }
  it('signed-in team members see the agents; clients and signed-out visitors do not', async () => {
    const t = setup(undefined, undefined, BASE, { agents })
    expect((await t.app.inject({ url: '/agents' })).statusCode).toBe(302)
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const list = await t.app.inject({ url: '/agents', headers: { cookie } })
    expect(list.statusCode).toBe(200)
    expect(list.body).toContain('href="/agents/architect"')
    const state = JSON.parse((await t.app.inject({ url: '/api/state', headers: { cookie } })).body)
    expect(state.agents).toBe(true)
    const detail = await t.app.inject({ url: '/agents/architect', headers: { cookie } })
    expect(detail.statusCode).toBe(200)
    expect(detail.body).toContain('Role')
    // The seeded architect step (story 11) counts as one run.
    const api = JSON.parse((await t.app.inject({ url: '/api/agents', headers: { cookie } })).body)
    expect(api.agents.find((a: { name: string }) => a.name === 'architect').report.runs).toBe(1)
    expect((await t.app.inject({ url: '/agents/..%2Fsecret', headers: { cookie } })).statusCode).toBe(404)

    await t.tools.registerUser(OWNER, 'client@example.com', 'client')
    const cc = t.cookieOf(await t.signIn('client@example.com'))
    expect((await t.app.inject({ url: '/agents', headers: { cookie: cc } })).statusCode).toBe(404)
    expect((await t.app.inject({ url: '/api/agents', headers: { cookie: cc } })).statusCode).toBe(404)
  })

  it('Assign best agents: owner and admins see the plan and commit one project at a time', async () => {
    const applied: { slug: string; by: string }[] = []
    const plan = (projects: { ado_project_id: string; name: string; slug: string; folder: string }[]) =>
      projects.map((p) => ({
        projectId: p.ado_project_id,
        name: p.name,
        slug: p.slug,
        folder: p.folder,
        base: 'main',
        changes: p.slug === 'yachtyo' ? [{ tier: 'frontend', from: 'frontend', to: 'react-frontend', tags: ['react'], sameAsCurrent: true, todayPlusGuardrails: true }] : [],
        kept: p.slug === 'erp-anchor' ? [{ tier: 'frontend', agent: 'frontend', tags: ['angular'], reason: 'no specialist', hire: 'angular-frontend' }] : [],
      }))
    const t = setup(undefined, undefined, BASE, { agents: { ...agents, assign: { plan, apply: async (p: { slug: string }, by: string) => (applied.push({ slug: p.slug, by }), 'abcdef1234') } } })
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const list = (await t.app.inject({ url: '/agents', headers: { cookie } })).body
    expect(list).toContain('Assign best agents')
    expect(list).toContain('data-assign="p-yy"')
    expect(list).not.toContain('data-assign="p-erp"')
    expect(list).toContain('no angular-frontend yet')
    const ok = await t.app.inject({ method: 'POST', url: '/api/agents/assign', headers: { cookie }, payload: { projectId: 'p-yy' } })
    expect(ok.statusCode).toBe(200)
    expect(JSON.parse(ok.body).message).toBe('YachtYo: frontend: frontend → react-frontend. Committed abcdef12; stories use them from the next run.')
    expect(applied).toEqual([{ slug: 'yachtyo', by: 'the owner' }])
    expect(JSON.parse((await t.app.inject({ method: 'POST', url: '/api/agents/assign', headers: { cookie }, payload: { projectId: 'p-erp' } })).body).message).toMatch(/already has its best agent/)
    expect((await t.app.inject({ method: 'POST', url: '/api/agents/assign', headers: { cookie }, payload: { projectId: 'nope' } })).statusCode).toBe(404)

    await t.tools.registerUser(OWNER, 'dev@example.com', 'member')
    const mc = t.cookieOf(await t.signIn('dev@example.com'))
    expect((await t.app.inject({ url: '/agents', headers: { cookie: mc } })).body).not.toContain('Assign best agents')
    expect((await t.app.inject({ method: 'POST', url: '/api/agents/assign', headers: { cookie: mc }, payload: { projectId: 'p-yy' } })).statusCode).toBe(403)
    expect(applied).toHaveLength(1)
  })

  it('Hire an agent: owner and admins start a hire from the Agents page and see how it went', async () => {
    let finish: (v: { name: string; commit: string; costUsd: number; existing: boolean }) => void = () => undefined
    const asked: unknown[] = []
    const hire = (r: unknown) => (asked.push(r), new Promise<{ name: string; commit: string; costUsd: number; existing: boolean }>((res) => (finish = res)))
    const t = setup(undefined, undefined, BASE, { agents: { ...agents, hire } })
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const page = (await t.app.inject({ url: '/agents', headers: { cookie } })).body
    expect(page).toContain('Hire an agent')
    expect(page).toContain('"frontend":["angular","vue","svelte","react"]')
    const post = (payload: object, c = cookie) => t.app.inject({ method: 'POST', url: '/api/agents/hire', headers: { cookie: c }, payload })
    expect((await post({ role: 'frontend', framework: 'cobol' })).statusCode).toBe(400)
    expect((await post({ role: 'qa', framework: 'playwright' })).statusCode).toBe(400)
    expect((await post({ role: 'frontend', framework: 'angular' })).statusCode).toBe(200)
    expect(asked).toEqual([{ role: 'frontend', framework: 'angular', tags: ['angular'] }])
    expect((await post({ role: 'frontend', framework: 'angular' })).statusCode).toBe(409) // already running
    const running = JSON.parse((await t.app.inject({ url: '/api/agents/hires', headers: { cookie } })).body).hires
    expect(running[0]).toMatchObject({ name: 'angular-frontend', status: 'running' })
    finish({ name: 'angular-frontend', commit: 'abcdef1234', costUsd: 0.62, existing: false })
    await new Promise((r) => setTimeout(r, 10))
    const done = JSON.parse((await t.app.inject({ url: '/api/agents/hires', headers: { cookie } })).body).hires
    expect(done[0]).toMatchObject({ status: 'done', message: 'Hired, active now. Cost $0.62; commit abcdef1.' })

    await t.tools.registerUser(OWNER, 'dev2@example.com', 'member')
    const mc = t.cookieOf(await t.signIn('dev2@example.com'))
    expect((await t.app.inject({ url: '/agents', headers: { cookie: mc } })).body).not.toContain('Hire an agent')
    expect((await post({ role: 'frontend', framework: 'vue' }, mc)).statusCode).toBe(403)
    expect(asked).toHaveLength(1)
  })

  it('editing agents: pages, saves as commits, and only the owner and admins', async () => {
    const fedDir = mkdtempSync(join(tmpdir(), 'fedportal-'))
    mkdirSync(join(fedDir, 'agents', 'architect', 'skills'), { recursive: true })
    writeFileSync(join(fedDir, 'agents', 'architect', 'agent.yaml'), 'name: architect\nversion: 1.0.0\nstatus: ready\nrole: architect\n')
    writeFileSync(join(fedDir, 'agents', 'architect', 'role.md'), '# Role: architect\nPlan <well>.')
    writeFileSync(join(fedDir, 'agents', 'architect', 'skills', 'contracts.md'), '# Contracts')
    const commits: { message: string; files: string[]; remove: string[] }[] = []
    const fed = {
      dir: fedDir,
      sync: async () => 'abc',
      publish: async (files: Record<string, string>, message: string, o?: { remove?: string[]; check?: (d: string) => void }) => {
        await o?.check?.(fedDir)
        commits.push({ message, files: Object.keys(files), remove: o?.remove ?? [] })
        return 'f00dfeed12'
      },
    }
    const importSkill = async (url: string) => ({ name: 'imported', text: `# from ${url}`, source: 'https://github.com/o/r/blob/main/SKILL.md' })
    const t = setup(undefined, undefined, BASE, { agents: { dirs: [join(fedDir, 'agents'), './agents'], builtInDir: './agents', model: 'm', federatedDir: fedDir, fed, importSkill } })
    const cookie = t.cookieOf(await t.signIn(OWNER))
    const page = (await t.app.inject({ url: '/agents/architect', headers: { cookie } })).body
    expect(page).toContain('Edit role.md')
    expect(page).toContain('Plan &lt;well&gt;.')
    expect(page).toContain('data-post="/api/agents/architect/skills"')
    expect(page).toContain('<h2>Projects')
    expect((await t.app.inject({ url: '/agents/new', headers: { cookie } })).body).toContain('data-post="/api/agents/new"')
    const proj = await t.app.inject({ url: '/agents/projects/p-yy', headers: { cookie } })
    expect(proj.statusCode).toBe(200)
    expect(proj.body).toContain('YachtYo')
    expect((await t.app.inject({ url: '/agents/projects/nope', headers: { cookie } })).statusCode).toBe(404)

    const post = (url: string, payload: object, c = cookie) => t.app.inject({ method: 'POST', url, headers: { cookie: c }, payload })
    const role = await post('/api/agents/architect/role', { text: '# Role: architect\nPlan better.', baseHash: textHash('# Role: architect\nPlan <well>.') })
    expect(role.statusCode).toBe(200)
    expect(JSON.parse(role.body).message).toBe("Saved architect's role. Committed f00dfeed; agents use it from their next run.")
    expect(commits[0]).toMatchObject({ message: 'Edit architect role\n\nEdited by the owner from the dashboard.', files: ['agents/architect/role.md', 'agents/architect/agent.yaml'] })
    expect((await post('/api/agents/architect/role', { text: 'x', baseHash: 'stale' })).statusCode).toBe(409)
    expect((await post('/api/agents/architect/skills', { skill: 'yy-rules', text: '# YachtYo rules', baseHash: '', projectId: 'p-yy' })).statusCode).toBe(200)
    expect(commits[1]!.files).toEqual(['projects/yachtyo/agents/architect/skills/yy-rules.md'])
    expect((await post('/api/agents/architect/skills/delete', { skill: 'contracts', baseHash: textHash('# Contracts') })).statusCode).toBe(200)
    expect(commits[2]!.remove).toEqual(['agents/architect/skills/contracts.md'])
    const created = JSON.parse((await post('/api/agents/new', { name: 'angular-frontend', role: 'frontend', frameworks: 'angular', rolePrompt: '# Role: Angular', skills: [{ name: 'ng', text: '# ng' }] })).body)
    expect(created.redirect).toBe('/agents/angular-frontend')
    expect(commits[3]!.files).toEqual(['agents/angular-frontend/agent.yaml', 'agents/angular-frontend/role.md', 'agents/angular-frontend/skills/ng.md'])
    expect((await post('/api/agents/new', { name: 'new', role: 'frontend', rolePrompt: 'x' })).statusCode).toBe(400)
    expect(JSON.parse((await post('/api/skill-import', { url: 'https://skills.sh/o/r/x' })).body)).toMatchObject({ name: 'imported' })
    expect((await post('/api/agents/architect/skills', { skill: 'x', text: 'y', baseHash: '', projectId: 'nope' })).statusCode).toBe(404)

    await t.tools.registerUser(OWNER, 'dev3@example.com', 'member')
    const mc = t.cookieOf(await t.signIn('dev3@example.com'))
    expect((await t.app.inject({ url: '/agents/architect', headers: { cookie: mc } })).body).not.toContain('Edit role.md')
    for (const [url, body] of [['/api/agents/architect/role', { text: 'x', baseHash: '' }], ['/api/agents/new', { name: 'z' }], ['/api/skill-import', { url: 'o/r@x' }]] as const)
      expect((await post(url, body, mc)).statusCode).toBe(403)
    expect(commits).toHaveLength(4)
  })

  it('the dashboard has the Agents link', async () => {
    const t = setup()
    const cookie = t.cookieOf(await t.signIn(OWNER))
    expect((await t.app.inject({ url: '/', headers: { cookie } })).body).toContain('<a id="agentslink" href="/agents" hidden')
  })
})

describe('the Access page', () => {
  it('the owner gives whole-dashboard or per-project access at a level, and the levels hold', async () => {
    const t = setup()
    const owner = t.cookieOf(await t.signIn(OWNER))
    const page = await t.app.inject({ url: '/access', headers: { cookie: owner } })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('Give someone access')
    expect(page.body).toContain('value="p-yy"')
    const post = (url: string, payload: object, cookie = owner) => t.app.inject({ method: 'POST', url, headers: { cookie }, payload })

    // Read-only on one project.
    const ro = await post('/api/access/grant', { email: 'Reader@Example.com ', scope: 'projects', projects: ['p-yy', 'nope'], access: 'read' })
    expect(ro.json().message).toBe('reader@example.com now has read-only to YachtYo.')
    const rc = t.cookieOf(await t.signIn('reader@example.com'))
    const st = (await t.app.inject({ url: '/api/state', headers: { cookie: rc } })).json()
    expect(st.projects.map((p: { id: string; access: string; canEditTriggers: boolean }) => [p.id, p.access, p.canEditTriggers])).toEqual([['p-yy', 'read', false]])
    expect((await post('/api/project/p-yy/pause', { paused: true }, rc)).json().error).toMatch(/read-only access to YachtYo/)
    expect((await post('/api/story/p-yy/11/retry', {}, rc)).json().error).toMatch(/read-only/)
    expect((await post('/api/project/p-yy/settings', { architect: 'on-save', build: 'after-architect' }, rc)).statusCode).toBe(403)
    expect((await t.app.inject({ url: '/api/story/p-yy/11', headers: { cookie: rc } })).statusCode).toBe(200)
    expect((await t.app.inject({ url: '/access', headers: { cookie: rc } })).statusCode).toBe(403)
    expect((await post('/api/access/grant', { email: 'x@example.com', scope: 'all', access: 'full' }, rc)).statusCode).toBe(403)
    await expect(t.tools.createProject('reader@example.com', { name: 'New One' } as Parameters<typeof t.tools.createProject>[1])).rejects.toThrow(/whole dashboard/)

    // Read & write on the whole dashboard: every project, changes allowed, no deleting.
    expect((await post('/api/access/grant', { email: 'writer@example.com', scope: 'all', access: 'write' })).statusCode).toBe(200)
    const wc = t.cookieOf(await t.signIn('writer@example.com'))
    const ws = (await t.app.inject({ url: '/api/state', headers: { cookie: wc } })).json()
    expect(ws.me.accessLabel).toBe('Read & write (no delete)')
    expect(ws.projects.map((p: { access: string; canEditTriggers: boolean }) => [p.access, p.canEditTriggers])).toEqual([['write', true], ['write', true]])
    expect((await post('/api/project/p-erp/pause', { paused: true }, wc)).statusCode).toBe(200)
    expect((await post('/api/project/p-yy/settings', { architect: 'on-save', build: 'after-architect' }, wc)).statusCode).toBe(200)
    await expect(t.tools.deleteProject('writer@example.com', 'YachtYo')).rejects.toThrow(/deleting needs full access/)
    expect((await post('/api/project/p-yy/settings', { architect: 'on-save', build: 'after-architect', visibility: 'private' }, wc)).statusCode).toBe(403)
    // Granting others still needs the owner.
    await expect(t.tools.grantProject('writer@example.com', 'z@example.com', 'YachtYo')).rejects.toThrow(/Only the owner of YachtYo/)

    // Full access may delete (it gets the confirmation step).
    await post('/api/access/grant', { email: 'writer@example.com', scope: 'projects', projects: ['p-yy'], access: 'full' })
    expect(await t.tools.deleteProject('writer@example.com', 'YachtYo')).toMatch(/confirm/i)
    expect(t.store.projectAccess('writer@example.com', 'p-erp')).toBe('write')

    const list = (await t.app.inject({ url: '/access', headers: { cookie: owner } })).body
    expect(list).toContain('<b>Whole dashboard:</b> Read &amp; write (no delete)')
    expect(list).toContain('YachtYo: Full access')
    expect(list).toContain('YachtYo: Read-only')

    // Remove one project, the whole-dashboard grant, then the person.
    expect((await post('/api/access/revoke', { email: 'reader@example.com', projectId: 'p-yy' })).json().message).toBe('reader@example.com no longer has access to YachtYo.')
    expect((await t.app.inject({ url: '/api/state', headers: { cookie: rc } })).json().projects).toEqual([])
    await post('/api/access/grant', { email: 'writer@example.com', scope: 'all', access: null })
    expect((await t.app.inject({ url: '/api/state', headers: { cookie: wc } })).json().projects.map((p: { id: string }) => p.id)).toEqual(['p-yy'])
    expect((await post('/api/access/remove', { email: 'writer@example.com' })).statusCode).toBe(200)
    expect((await t.app.inject({ url: '/api/state', headers: { cookie: wc } })).statusCode).toBe(401)
    expect((await post('/api/access/remove', { email: OWNER })).statusCode).toBe(400)
    expect((await post('/api/access/grant', { email: 'not-an-email', scope: 'all', access: 'read' })).statusCode).toBe(400)
  })
})

describe('the Runbooks page', () => {
  it('owner and admins create, edit and delete runbooks Claude sees through the connector', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rbportal-'))
    mkdirSync(join(root, 'builtin'))
    writeFileSync(join(root, 'builtin', 'demo.md'), '---\nname: demo\ntitle: Build a demo\ndescription: A demo.\n---\nAsk <one> question.')
    const runbooks = createRunbooks({ builtInDir: join(root, 'builtin'), dir: join(root, 'mine') })
    const t = setup(undefined, undefined, BASE, { runbooks })
    const cookie = t.cookieOf(await t.signIn(OWNER))
    expect((await t.app.inject({ url: '/api/state', headers: { cookie } })).json().runbooks).toBe(true)
    const page = (await t.app.inject({ url: '/runbooks', headers: { cookie } })).body
    expect(page).toContain('Build a demo')
    expect(page).toContain('Ask &lt;one&gt; question.')
    expect(page).toContain('data-post="/api/runbooks"')
    const post = (url: string, payload: object, c = cookie) => t.app.inject({ method: 'POST', url, headers: { cookie: c }, payload })
    const made = await post('/api/runbooks', { baseHash: '', name: 'triage', title: 'Triage', description: 'Sort new stories.', roles: ['owner', 'member'], triggers: 'triage my stories\nsort stories', body: '# Triage' })
    expect(made.json()).toEqual({ message: 'Created triage. Claude can use it now.', redirect: '/runbooks#rb-triage' })
    expect(runbooks.get('triage')!.triggers).toEqual(['triage my stories', 'sort stories'])
    expect(runbooks.playbooks().map((p) => p.name)).toEqual(['demo', 'triage'])
    expect((await post('/api/runbooks', { baseHash: 'stale', name: 'triage', title: 'x', description: 'y', roles: ['owner'], triggers: '', body: 'z' })).statusCode).toBe(409)
    expect((await post('/api/runbooks', { baseHash: '', name: 'Bad Name', title: 'x', description: 'y', roles: ['owner'], body: 'z' })).statusCode).toBe(400)
    expect((await post('/api/runbooks/delete', { name: 'demo', baseHash: runbooks.get('demo')!.hash })).json().message).toMatch(/restore it below/)
    expect((await t.app.inject({ url: '/runbooks', headers: { cookie } })).body).toContain('Deleted built-in runbooks')
    expect((await post('/api/runbooks/restore', { name: 'demo' })).statusCode).toBe(200)

    await t.tools.registerUser(OWNER, 'dev4@example.com', 'member')
    const mc = t.cookieOf(await t.signIn('dev4@example.com'))
    expect((await t.app.inject({ url: '/runbooks', headers: { cookie: mc } })).statusCode).toBe(403)
    expect((await post('/api/runbooks/delete', { name: 'triage', baseHash: runbooks.get('triage')!.hash }, mc)).statusCode).toBe(403)
    expect(runbooks.get('triage')).toBeTruthy()
  })
})
