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
import { fakeAdo, silentLog, story } from './helpers.js'

const OWNER = 'jordan@example.com'
const JESSY = 'jessy@client.example'
const BASE = 'https://agents.example.com'

function setup(team?: PortalDeps['team'], password?: PortalDeps['password'], baseUrl = BASE) {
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
      registerPortal(a, { store, tools, data, registry, log: silentLog, baseUrl, adoOrg: 'contoso', providers, team, password })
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
