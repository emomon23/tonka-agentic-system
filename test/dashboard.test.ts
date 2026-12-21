import { describe, expect, it } from 'vitest'
import { parseNumstat, stageOf, stageTimes } from '../src/story/metrics.js'
import { linksSchema, mergeModeOf, parseLinks, withMergeMode } from '../src/project/settings.js'
import { reportCsv } from '../src/portal/report.js'
import type { PortalStory } from '../src/portal/data.js'

describe('story metrics', () => {
  it('sorts steps into stages and adds up their time', () => {
    expect(['architect', 'build-backend', 'qa', 'qa-run', 'checks (after fix 1)', 'fix1-backend', 'push', 'merge', 'pull request', 'deploy to staging', 'prepare'].map(stageOf))
      .toEqual(['architect', 'build', 'qa', 'qa', 'qa', 'qa', 'ship', 'ship', 'ship', 'deploy', 'other'])
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()
    const t = stageTimes([
      { name: 'architect', startedAt: at(0), finishedAt: at(30), status: 'ok' },
      { name: 'build-web', startedAt: at(30), finishedAt: at(90), status: 'ok' },
      { name: 'checks', startedAt: at(90), status: 'running' }, // not finished: not counted
    ])
    expect(t).toMatchObject({ architect: 30_000, build: 60_000, qa: 0 })
  })
  it('reads git numstat: files, lines, tests; binary files count as files only', () => {
    expect(parseNumstat('3\t1\tsrc/a.ts\n7\t0\tsrc/a.test.ts\n2\t2\te2e/flow.spec.js\n-\t-\timg.png\n\n')).toEqual({ files: 4, added: 12, removed: 3, testFiles: 2 })
  })
})

describe('project settings', () => {
  it('sets the PR gate in project.yaml and keeps comments and other settings', () => {
    const head = 'name: Harbor\nslug: harbor\nado: { project: Harbor }\ntiers:\n  - { id: backend, agent: backend, paths: ["app/**"] }\n'
    const yaml = head + '# how stories ship\nmerge:\n  mode: pr # people review\n  approval: none\nbudgetUsd: 12\n'
    expect(mergeModeOf(yaml)).toBe('pr')
    const out = withMergeMode(yaml, 'auto')
    expect(mergeModeOf(out)).toBe('auto')
    expect(out).toContain('# how stories ship')
    expect(out).toContain('approval: none')
    expect(out).toContain('budgetUsd: 12')
    // No merge block yet: added (the default is pr).
    expect(mergeModeOf(head)).toBe('pr')
    expect(mergeModeOf(withMergeMode(head, 'auto'))).toBe('auto')
    expect(() => withMergeMode('name: [broken', 'auto')).toThrow(/does not parse/)
  })
  it('accepts 0 to 20 named http(s) environment links', () => {
    expect(linksSchema.safeParse([]).success).toBe(true)
    expect(linksSchema.safeParse([{ name: 'Dev', url: 'https://dev.example.com' }, { name: 'Prod', url: 'http://10.0.0.5:8080/app' }]).success).toBe(true)
    expect(linksSchema.safeParse([{ name: 'X', url: 'javascript:alert(1)' }]).success).toBe(false)
    expect(linksSchema.safeParse([{ name: '', url: 'https://a.b' }]).success).toBe(false)
    expect(linksSchema.safeParse(Array.from({ length: 21 }, () => ({ name: 'a', url: 'https://a.b' }))).success).toBe(false)
    expect(parseLinks('not json')).toEqual([])
    expect(parseLinks(null)).toEqual([])
  })
})

describe('report', () => {
  it('one CSV row per story, quoting text and neutralising spreadsheet formulas', () => {
    const s = {
      projectId: 'p', project: 'Harbor', kind: 'story', workItemId: 5, title: '=HYPERLINK("x"), "quoted"', status: 'shipped', current: null, lastStep: null,
      createdAt: '2026-01-01T00:00:00Z', startedAt: null, updatedAt: 0, costUsd: 1.5, error: null, deploy: { conclusion: 'success' }, prUrl: null, mergeSha: 'abc',
      appUrl: null, branch: null, fixRounds: 1, commits: [], steps: [], summaries: {}, waiting: 0, createdBy: 'jane@example.com', assignedTo: 'Joe',
      metrics: {
        stageMs: { architect: 60_000, build: 120_000, qa: 0, ship: 0, deploy: 0, other: 0 }, queueWaitMs: 30_000, humanWaitMs: 0, leadTimeMs: 7_200_000,
        runs: 1, retries: 0, blocks: [], needsInfo: 0, questions: 0, qaFailures: 1, tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        models: { 'claude-opus-5-5': { costUsd: 1.5, input: 10, output: 2 } }, code: { files: 2, added: 9, removed: 1, testFiles: 1 }, shippedAt: '2026-01-01T02:00:00Z',
      },
    } as PortalStory
    const lines = reportCsv([s, { ...s, kind: 'setup' }]).trim().split('\n')
    expect(lines).toHaveLength(2) // setups are left out
    expect(lines[0]).toContain('project,story,title,status,created_by,assigned_to')
    expect(lines[1]).toContain(`Harbor,5,"'=HYPERLINK(""x""), ""quoted""",shipped,jane@example.com,Joe`)
    expect(lines[1]).toContain(',2.00,0.5,0.00,1.0,2.0,') // lead time h, queue min, human h, architect min, build min
    expect(lines[1]).toContain('claude-opus-5-5')
  })
})

describe('site access (private sites)', async () => {
  const { SiteAccess, projectForHost, safeNext } = await import('../src/hosting/siteAccess.js')
  const { createHostRunner } = await import('../src/hosting/client.js')
  const { openDb } = await import('../src/queue/db.js')
  const { Registry } = await import('../src/router/registry.js')

  it('tickets are one-time, bound to their host and short-lived; sessions are bound to their host', () => {
    const a = new SiteAccess(openDb(':memory:'))
    const now = Date.now()
    const t = a.issueTicket('a.example.com', 'jane@example.com', '/x', now)
    expect(a.redeemTicket(t, 'b.example.com', now)).toBeNull() // wrong host (and used up)
    const t2 = a.issueTicket('a.example.com', 'jane@example.com', '//evil.com', now)
    expect(a.redeemTicket(t2, 'a.example.com', now)).toEqual({ email: 'jane@example.com', next: '/' })
    expect(a.redeemTicket(t2, 'a.example.com', now)).toBeNull()
    const t3 = a.issueTicket('a.example.com', 'jane@example.com', '/', now)
    expect(a.redeemTicket(t3, 'a.example.com', now + 3 * 60_000)).toBeNull() // expired
    const s = a.createSession('a.example.com', 'jane@example.com', now)
    expect(a.sessionEmail(s, 'a.example.com', now)).toBe('jane@example.com')
    expect(a.sessionEmail(s, 'b.example.com', now)).toBeNull()
    expect(a.sessionEmail(s, 'a.example.com', now + 13 * 3600_000)).toBeNull()
    expect(['/a?b=1', '//x', '/\\x', 'https://x', 7].map(safeNext)).toEqual(['/a?b=1', '/', '/', '/', '/'])
  })

  it('finds the project from <slug>.<apps domain>, staging included', () => {
    const db = openDb(':memory:')
    const r = new Registry(db, '/tmp/p')
    r.claimForBootstrap({ adoProjectId: 'p1', name: 'Harbor Log', storyId: null, repoUrl: null })
    expect(projectForHost(r, 'harbor-log.apps.example.com', 'apps.example.com')?.ado_project_id).toBe('p1')
    expect(projectForHost(r, 'Harbor-Log-staging.apps.example.com:443', 'apps.example.com')?.ado_project_id).toBe('p1')
    expect(projectForHost(r, 'harbor-log.evil.com', 'apps.example.com')).toBeUndefined()
    expect(projectForHost(r, 'x.harbor-log.apps.example.com', 'apps.example.com')).toBeUndefined()
  })

  it('every deploy tells the host-runner who can see the site', async () => {
    const bodies: unknown[] = []
    const fake = (async (_u: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response(JSON.stringify({ ok: true }), { status: 200 }))) as unknown as typeof fetch
    const h = createHostRunner('http://hr', 'tok', fake, (slug) => (slug === 'harbor' ? 'private' : 'public'))
    await h.deploy('harbor', 'staging')
    await h.deploy('other')
    await h.setVisibility!('harbor', 'unpublished')
    expect(bodies).toEqual([{ slug: 'harbor', env: 'staging', visibility: 'private' }, { slug: 'other', visibility: 'public' }, { slug: 'harbor', visibility: 'unpublished' }])
  })
})
