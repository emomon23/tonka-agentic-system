import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { createAdoReposHost, adoRepoOf } from '../src/githost/adoRepos.js'
import { combineHosts } from '../src/githost/combine.js'
import { createGitlabHost } from '../src/githost/gitlab.js'
import type { GitHost } from '../src/githost/types.js'
import { buildServer } from '../src/http/server.js'
import { loadProjectConfig } from '../src/project/config.js'
import { openDb } from '../src/queue/db.js'
import { claimNext } from '../src/queue/events.js'
import { normalizeRepoUrl, route } from '../src/router/index.js'
import { Registry } from '../src/router/registry.js'
import { combineTrackers } from '../src/tracker/combine.js'
import { createGithubIssuesApi } from '../src/tracker/github/api.js'
import { createGithubIssuesTracker } from '../src/tracker/github/index.js'
import { htmlToJiraWiki, splitAcceptance } from '../src/tracker/html.js'
import { createJiraApi } from '../src/tracker/jira/api.js'
import { createJiraTracker } from '../src/tracker/jira/index.js'
import { RefStore } from '../src/tracker/refs.js'
import { workItemTracker } from '../src/tracker/workitem.js'
import { fakeGithub, fakeJira } from './fakeTrackers.js'
import { fakeAdo, silentLog, story } from './helpers.js'

// A fetch that answers from a route table and records every request.
function stubFetch(routes: [method: string, path: RegExp, reply: (body: unknown, url: string) => { status?: number; json?: unknown }][]) {
  const calls: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = []
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, url, headers: (init?.headers ?? {}) as Record<string, string>, body })
    const r = routes.find(([m, p]) => m === method && p.test(url))
    if (!r) return new Response('no route', { status: 599 })
    const out = r[2](body, url)
    return new Response(out.json === undefined ? null : JSON.stringify(out.json), { status: out.status ?? 200 })
  }) as typeof fetch
  return { f, calls }
}

describe('Jira and GitHub HTTP clients', () => {
  it('Jira: basic auth, v3 JQL search with paging, v2 fallback on old servers', async () => {
    const page = (ids: string[], next?: string) => ({ json: { issues: ids.map((id) => ({ id })), nextPageToken: next } })
    const s = stubFetch([
      ['POST', /\/rest\/api\/3\/search\/jql$/, (b) => ((b as { nextPageToken?: string }).nextPageToken ? page(['3']) : page(['1', '2'], 'p2'))],
    ])
    const api = createJiraApi({ baseUrl: 'https://acme.atlassian.net/', email: 'a@b.c', token: 'tok', fetch: s.f })
    expect(await api.searchIds('project = 1', 10)).toEqual(['1', '2', '3'])
    expect(s.calls[0]!.headers.Authorization).toBe(`Basic ${Buffer.from('a@b.c:tok').toString('base64')}`)
    expect(s.calls[0]!.url).toBe('https://acme.atlassian.net/rest/api/3/search/jql')

    const old = stubFetch([
      ['POST', /\/rest\/api\/3\/search\/jql$/, () => ({ status: 404 })],
      ['POST', /\/rest\/api\/2\/search$/, () => ({ json: { issues: [{ id: '7' }], total: 1 } })],
    ])
    expect(await createJiraApi({ baseUrl: 'https://jira.corp', email: 'a', token: 't', fetch: old.f }).searchIds('x', 10)).toEqual(['7'])

    const missing = stubFetch([['GET', /\/issue\//, () => ({ status: 404 })]])
    expect(await createJiraApi({ baseUrl: 'https://j', email: 'a', token: 't', fetch: missing.f }).getIssue('ANC-1')).toBeNull()
  })

  it('GitHub: bearer token, pull requests are not issues, deleted issues are missing', async () => {
    const s = stubFetch([
      ['GET', /\/repos\/acme\/anchor\/issues\?/, () => ({ json: [{ number: 1, title: 'i' }, { number: 2, title: 'pr', pull_request: {} }] })],
      ['GET', /\/issues\/5$/, () => ({ status: 410 })],
    ])
    const api = createGithubIssuesApi({ token: 'ghp_x', fetch: s.f })
    expect((await api.listIssues('acme/anchor', { state: 'open', labels: 'autobuild', max: 50 })).map((i) => i.number)).toEqual([1])
    expect(s.calls[0]!.headers.Authorization).toBe('Bearer ghp_x')
    expect(s.calls[0]!.url).toContain('labels=autobuild')
    expect(await api.getIssue('acme/anchor', 5)).toBeNull()
  })
})

describe('Azure DevOps Repos and GitLab code hosts', () => {
  it('ADO Repos: creates repos, opens pull requests, waits for Azure Pipelines', async () => {
    const s = stubFetch([
      ['POST', /_apis\/git\/repositories\?/, (b) => ({ json: { webUrl: `https://dev.azure.com/acme/Code/_git/${(b as { name: string }).name}` } })],
      ['GET', /_apis\/git\/repositories\/shop\?/, () => ({ json: { id: 'r-1', name: 'shop', webUrl: 'x' } })],
      ['POST', /repositories\/shop\/pullrequests/, () => ({ json: { pullRequestId: 12 } })],
      [
        'GET',
        /_apis\/build\/builds/,
        () => ({ json: { value: [{ sourceVersion: 'abc', status: 'completed', result: 'succeeded', definition: { name: 'deploy' }, _links: { web: { href: 'https://b/1' } } }] } }),
      ],
    ])
    const host = createAdoReposHost({ org: 'acme', project: 'Code', pat: 'pat', fetch: s.f, origin: async () => 'https://acme@dev.azure.com/acme/Code/_git/shop', pollMs: 1 })
    expect(host.urlFor('shop')).toBe('https://dev.azure.com/acme/Code/_git/shop')
    expect(await host.createRepo('shop', 'd')).toBe('https://dev.azure.com/acme/Code/_git/shop')
    expect(await host.openPullRequest('/w', { base: 'main', head: 'story/1-x', title: 't', body: 'b' })).toBe('https://dev.azure.com/acme/Code/_git/shop/pullrequest/12')
    expect(s.calls.find((c) => c.url.includes('pullrequests'))!.body).toMatchObject({ sourceRefName: 'refs/heads/story/1-x', targetRefName: 'refs/heads/main' })
    expect(await host.waitForCi('https://dev.azure.com/acme/Code/_git/shop', 'abc', 1000)).toEqual({ conclusion: 'success', url: 'https://b/1', workflows: ['deploy'] })
    expect(s.calls[0]!.headers.Authorization).toBe(`Basic ${Buffer.from(':pat').toString('base64')}`)
    expect(host.gitAuth().args[1]).toMatch(/^http\.https:\/\/dev\.azure\.com\/\.extraheader=AUTHORIZATION: basic /)
    expect(adoRepoOf('https://acme.visualstudio.com/DefaultCollection/Code/_git/shop')).toEqual({ org: 'acme', project: 'Code', repo: 'shop' })
  })

  it('GitLab: creates projects in the namespace, opens merge requests, reads pipelines', async () => {
    let polls = 0
    const s = stubFetch([
      ['GET', /\/namespaces\/team$/, () => ({ json: { id: 77 } })],
      ['POST', /\/api\/v4\/projects$/, () => ({ json: { web_url: 'https://git.corp/team/shop' } })],
      ['POST', /\/projects\/team%2Fshop\/merge_requests$/, () => ({ json: { web_url: 'https://git.corp/team/shop/-/merge_requests/3' } })],
      ['GET', /\/pipelines\?sha=abc$/, () => ({ json: polls++ === 0 ? [{ id: 9, status: 'running', web_url: 'p' }] : [{ id: 9, status: 'failed', web_url: 'p9' }] })],
    ])
    const host = createGitlabHost({ baseUrl: 'https://git.corp', token: 'glpat', namespace: 'team', fetch: s.f, origin: async () => 'https://git.corp/team/shop.git', pollMs: 1 })
    expect(await host.createRepo('shop', 'd')).toBe('https://git.corp/team/shop')
    expect(s.calls[1]!.body).toMatchObject({ name: 'shop', namespace_id: 77, visibility: 'private' })
    expect(await host.openPullRequest('/w', { base: 'main', head: 'story/1', title: 't', body: 'b' })).toContain('/merge_requests/3')
    expect(await host.waitForCi('https://git.corp/team/shop', 'abc', 1000)).toEqual({ conclusion: 'failed', url: 'p9', workflows: ['pipeline 9'] })
    expect(s.calls[0]!.headers['PRIVATE-TOKEN']).toBe('glpat')
    expect(host.owns('https://git.corp/team/sub/shop/-/tree/main')).toBe(true)
    expect(host.owns('https://github.com/team/shop')).toBe(false)
  })

  it('several hosts: new repos on the primary, existing ones on their own host, git gets every credential', async () => {
    const fake = (kind: GitHost['kind'], prefix: string): GitHost & { prs: string[] } => {
      const prs: string[] = []
      return {
        kind,
        owner: kind,
        prs,
        urlFor: (n) => `${prefix}/${n}`,
        owns: (u) => u.startsWith(prefix),
        createRepo: async (n) => `${prefix}/${n}`,
        repoExists: async (u) => u.startsWith(prefix),
        canDeleteRepo: async () => null,
        deleteRepo: async () => undefined,
        openPullRequest: async (dir) => (prs.push(dir), `${prefix}/pr`),
        waitForCi: async () => ({ conclusion: kind, workflows: [] }),
        gitAuth: () => ({ args: ['-c', `${kind}-header`], secrets: [`${kind}-secret`] }),
      }
    }
    const gh = fake('github', 'https://github.com/me')
    const gl = fake('gitlab', 'https://gitlab.com/team')
    const both = combineHosts(gl, [gh], async (dir) => (dir === '/old' ? 'https://github.com/me/old.git' : 'https://gitlab.com/team/new.git'))
    expect(await both.createRepo('x', '')).toBe('https://gitlab.com/team/x')
    expect(await both.openPullRequest('/old', { base: 'main', head: 'h', title: 't', body: '' })).toBe('https://github.com/me/pr')
    expect((await both.waitForCi('https://github.com/me/old', 'sha')).conclusion).toBe('github')
    expect(both.gitAuth()).toEqual({ args: ['-c', 'gitlab-header', '-c', 'github-header'], secrets: ['gitlab-secret', 'github-secret'] })
  })
})

describe('combined trackers', () => {
  it('routes by id and project; new projects go to the configured tracker', async () => {
    const db = openDb(':memory:')
    const refs = new RefStore(db)
    const j = fakeJira()
    const jira = createJiraTracker({ api: j.api, refs })
    const adoFake = fakeAdo([story(42, { 'System.TeamProject': 'YachtYo', 'System.Title': 'ADO story' })], [{ id: 'p-y', name: 'YachtYo' }])
    const all = combineTrackers(workItemTracker(adoFake.raw), [jira], jira)
    const { id } = await all.createStory('Anchor', { kind: 'story', title: 'Jira story' })
    expect((await all.getStory(id))!.title).toBe('Jira story')
    expect((await all.getStory(42))!.title).toBe('ADO story')
    expect((await all.getStories([42, id])).map((s) => s.title).sort()).toEqual(['ADO story', 'Jira story'])
    expect((await all.listProjects()).map((p) => p.name).sort()).toEqual(['Anchor', 'YachtYo'])
    expect((await all.getProject('YachtYo'))!.id).toBe('p-y')
    expect((await all.createProject('Rubber Duck', '')).id).toMatch(/^jira:/)
    await all.setTags(id, ['autobuild'])
    expect(adoFake.writes).toEqual([])
  })
})

describe('GitHub and Jira webhooks', () => {
  const SECRET = 'test-only-webhook-secret-not-real'
  function setup() {
    const db = openDb(':memory:')
    const refs = new RefStore(db)
    const g = fakeGithub()
    const j = fakeJira()
    const githubIssues = createGithubIssuesTracker({ api: g.api, refs, owner: 'acme' })
    const jira = createJiraTracker({ api: j.api, refs })
    const registry = new Registry(db, join(mkdtempSync(join(tmpdir(), 'wh-')), 'projects'))
    const app = buildServer({ db, registry, log: silentLog, webhookSecret: SECRET, dryRun: true, githubIssues, jira, trackerAgentIdentity: 'agent-bot' })
    const sign = (raw: string) => `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`
    return { db, refs, g, j, app, githubIssues, jira, registry, sign }
  }

  it('GitHub: checks the signature, queues issue events, skips pings, PRs and the agent itself', async () => {
    const t = setup()
    const body = (action: string, extra: object = {}, sender = 'jordan') =>
      JSON.stringify({ action, issue: { number: 4, title: 'Add ping', updated_at: '2026-12-07T10:00:00Z', ...extra }, repository: { full_name: 'acme/anchor' }, sender: { login: sender } })
    const post = (raw: string, event = 'issues', sig?: string) =>
      t.app.inject({ method: 'POST', url: '/webhook/github', headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': sig ?? t.sign(raw) }, payload: raw })

    const raw = body('opened')
    expect((await post(raw, 'issues', 'sha256=' + '0'.repeat(64))).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'POST', url: '/webhook/github', headers: { 'content-type': 'application/json', 'x-github-event': 'issues' }, payload: raw })).statusCode).toBe(401)
    const ok = await post(raw)
    expect(ok.statusCode).toBe(202)
    const ev = claimNext(t.db)!
    expect(ev).toMatchObject({ work_item_id: t.githubIssues.idForIssue('acme/anchor', 4), event_type: 'workitem.created', rev: Date.parse('2026-12-07T10:00:00Z') })
    expect((await post(raw)).json()).toEqual({ duplicate: true })
    expect((await post('{"zen":"hi"}', 'ping')).json()).toEqual({ ignored: 'ping' })
    expect((await post(body('edited', { pull_request: {} }))).json()).toEqual({ ignored: 'pull request ignored' })
    expect((await post(body('labeled', {}, 'agent-bot'))).json()).toEqual({ ignored: 'changed by the agent identity' })
  })

  it('Jira: accepts only X-Hub-Signature (never ?secret=), and maps issue events', async () => {
    const t = setup()
    const raw = JSON.stringify({ webhookEvent: 'jira:issue_updated', user: { accountId: 'acc-jordan' }, issue: { id: '20001', key: 'ANC-1', fields: { summary: 'S', updated: '2026-12-07T10:00:00.000+0000', project: { id: '10000' } } } })
    const post = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: raw })
    expect((await post('/webhook/jira')).statusCode).toBe(401)
    expect((await post('/webhook/jira?secret=nope')).statusCode).toBe(401)
    expect((await post('/webhook/jira', { 'x-hub-signature': t.sign(raw) })).statusCode).toBe(202)
    const ev = claimNext(t.db)!
    expect(ev).toMatchObject({ work_item_id: t.jira.idForIssue('20001', 'jira:10000'), event_type: 'workitem.updated' })
    expect(t.refs.get(ev.work_item_id)).toMatchObject({ tracker: 'jira', native: '20001', projectId: 'jira:10000' })
    expect((await post(`/webhook/jira?secret=${SECRET}`)).statusCode).toBe(401)
    expect((await post('/webhook/jira', { 'x-hub-signature': t.sign(raw) })).json()).toEqual({ duplicate: true })
  })

  it('a new GitHub issue in an unregistered repo routes to the bootstrap, repo URL from its text', async () => {
    const t = setup()
    const { id } = await t.githubIssues.createStory('acme/anchor', {
      kind: 'story',
      title: 'Initialize Anchor',
      description: 'Code lives at https://gitlab.com/team/anchor/-/tree/main.',
      tags: ['autobuild'],
    })
    await t.githubIssues.update(id, { state: 'active' })
    const r = await route(id, { ado: t.githubIssues, registry: t.registry, loadProjectConfig, autobuildTag: 'autobuild' })
    expect(r).toMatchObject({ kind: 'bootstrap', repoUrl: 'https://gitlab.com/team/anchor' })
  })
})

describe('text and URL helpers', () => {
  it('turns engine HTML into Jira wiki markup', () => {
    expect(htmlToJiraWiki('<p><b>Agentic System</b>: done &amp; dusted</p><ol><li>one</li><li>two</li></ol><pre>a &lt; b</pre><a href="https://x.y">PR</a>')).toBe(
      '*Agentic System*: done & dusted\n\n# one\n# two\n\n{noformat}\na < b\n{noformat}\n[PR|https://x.y]',
    )
  })
  it('splits acceptance criteria from markdown and Jira bodies', () => {
    expect(splitAcceptance('Intro\n\n## Acceptance criteria\n- a\n- b\n\n## Notes\nn')).toEqual({ description: 'Intro\n\n## Notes\nn', acceptance: '- a\n- b' })
    expect(splitAcceptance('Intro\nh2. Acceptance criteria\n# one\n# two')).toEqual({ description: 'Intro', acceptance: '# one\n# two' })
  })
  it('recognises GitHub, Azure DevOps and GitLab repo URLs', () => {
    expect(normalizeRepoUrl('https://github.com/acme-dev/YachtYo.git')).toBe('https://github.com/acme-dev/YachtYo')
    expect(normalizeRepoUrl('https://dev@dev.azure.com/acme/Code/_git/shop?path=/x')).toBe('https://dev.azure.com/acme/Code/_git/shop')
    expect(normalizeRepoUrl('https://gitlab.com/team/sub/shop/-/merge_requests/1')).toBe('https://gitlab.com/team/sub/shop')
    expect(normalizeRepoUrl('https://git.corp/team/shop.git', (u) => u.startsWith('https://git.corp/'))).toBe('https://git.corp/team/shop')
    expect(normalizeRepoUrl('https://example.com/docs/page')).toBeNull()
  })
})

describe('config for the new trackers and hosts', () => {
  const base = { WEBHOOK_SECRET: 's'.repeat(20) }
  it('asks for what each choice needs', () => {
    expect(() => loadConfig({ ...base, TRACKER: 'jira' })).toThrow(/JIRA_URL: required when TRACKER=jira[\s\S]*JIRA_EMAIL[\s\S]*JIRA_API_TOKEN/)
    expect(() => loadConfig({ ...base, TRACKER: 'github-issues' })).toThrow(/GITHUB_TOKEN: required for GitHub Issues/)
    expect(() => loadConfig({ ...base, TRACKER: 'gdrive', CODE_HOST: 'gitlab' })).toThrow(/GITLAB_TOKEN[\s\S]*GITLAB_NAMESPACE/)
    expect(() => loadConfig({ ...base, TRACKER: 'gdrive', CODE_HOST: 'ado-repos' })).toThrow(/ADO_REPOS_PROJECT/)
    const c = loadConfig({ ...base, TRACKER: 'jira', JIRA_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 't', JIRA_STORY_TYPES: 'Story, Bug' })
    expect(c.JIRA_STORY_TYPES).toEqual(['Story', 'Bug'])
  })
})
