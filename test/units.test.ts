import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseServiceHook, type WorkItemEvent } from '../src/ado/events.js'
import { bearerToken, secretMatches } from '../src/http/webhookAuth.js'
import { skipReason } from '../src/orchestrator/loopGuard.js'
import { decide } from '../src/orchestrator/state.js'
import { parseProjectConfig, ProjectConfigError } from '../src/project/config.js'
import { slugify } from '../src/router/registry.js'
import { reconcileQuery } from '../src/reconcile.js'
import { wiqlFor } from '../src/tracker/workitem.js'
const reconcileWiql = (...a: Parameters<typeof reconcileQuery>) => wiqlFor(reconcileQuery(...a))
import { asStory, story } from './helpers.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

describe('secretMatches', () => {
  it('accepts the exact secret only', () => {
    expect(secretMatches('test-only-webhook-secret-not-real', 'test-only-webhook-secret-not-real')).toBe(true)
    expect(secretMatches('0f8fad5b-d9cb-469f-a165-70867728950f', 'test-only-webhook-secret-not-real')).toBe(false)
    expect(secretMatches('short', 'test-only-webhook-secret-not-real')).toBe(false)
    expect(secretMatches(undefined, 'x'.repeat(20))).toBe(false)
    expect(secretMatches(['a'], 'x'.repeat(20))).toBe(false)
    expect(secretMatches('', 'x'.repeat(20))).toBe(false)
  })

  it('reads a bearer token', () => {
    expect(bearerToken('Bearer abc')).toBe('abc')
    expect(bearerToken('Basic abc')).toBeUndefined()
  })
})

describe('parseServiceHook', () => {
  it('reads id, rev, project hint and changed fields from an update', () => {
    const r = parseServiceHook(fixture('workitem-updated.json'))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.event).toMatchObject({ eventType: 'workitem.updated', workItemId: 42, rev: 3, projectIdHint: 'p-anchor' })
    expect(r.event.changedFields?.['System.State']).toEqual({ oldValue: 'New', newValue: 'Active' })
  })

  it('uses resource.id for a create', () => {
    const r = parseServiceHook(fixture('workitem-created.json'))
    expect(r.ok && r.event).toMatchObject({ eventType: 'workitem.created', workItemId: 42, rev: 1 })
  })

  it('rejects junk, accepts-but-ignores other event types', () => {
    expect(parseServiceHook({ hello: 1 })).toMatchObject({ ok: false, status: 400 })
    expect(parseServiceHook({ ...fixture('workitem-created.json'), publisherId: 'evil' })).toMatchObject({ ok: false, status: 400 })
    expect(parseServiceHook({ ...fixture('workitem-created.json'), eventType: 'workitem.deleted' })).toMatchObject({ ok: false, status: 202 })
  })
})

describe('loop guard', () => {
  const upd = (fields: WorkItemEvent['changedFields']): WorkItemEvent => ({ eventType: 'workitem.updated', workItemId: 1, rev: 2, changedFields: fields })
  const bk = { 'System.Rev': { oldValue: 1, newValue: 2 }, 'System.ChangedDate': {} }

  it('skips agent-only tag changes', () => {
    expect(skipReason(upd({ ...bk, 'System.Tags': { oldValue: 'autobuild', newValue: 'autobuild; agent:architected' } }))).toBe('only agent:* tags changed')
  })
  it('does not skip a human adding agent:stop or autobuild', () => {
    expect(skipReason(upd({ ...bk, 'System.Tags': { oldValue: 'autobuild', newValue: 'autobuild; agent:stop' } }))).toBeNull()
    expect(skipReason(upd({ ...bk, 'System.Tags': { oldValue: '', newValue: 'autobuild' } }))).toBeNull()
  })
  it('skips comment-only and bookkeeping-only changes', () => {
    expect(skipReason(upd({ ...bk, 'System.History': { newValue: 'hi' }, 'System.CommentCount': { oldValue: 0, newValue: 1 } }))).toBe('comment-only change')
    expect(skipReason(upd(bk))).toBe('no meaningful field changed')
  })
  it('skips changes made by the agent identity', () => {
    const by = { 'System.ChangedBy': { newValue: 'Agent Bot <agent@example.com>' }, 'System.Description': { newValue: 'x' } }
    expect(skipReason(upd(by), 'agent@example.com')).toBe('changed by the agent identity')
    expect(skipReason(upd(by), 'someone@example.com')).toBeNull()
  })
  it('never skips creates or real edits', () => {
    expect(skipReason({ eventType: 'workitem.created', workItemId: 1, rev: 1 })).toBeNull()
    expect(skipReason(upd({ ...bk, 'System.State': { oldValue: 'New', newValue: 'Active' } }))).toBeNull()
  })
})

describe('state machine', () => {
  const trigger = { tag: 'autobuild', state: 'Active' }
  const d = (tags: string, extra: Record<string, unknown> = {}) => decide(asStory(story(1, { 'System.Tags': tags, ...extra })), trigger)

  it('starts with the architect', () => expect(d('autobuild').action).toBe('architect'))
  it('moves through the stages', () => {
    expect(d('autobuild; agent:architected').action).toBe('build')
    expect(d('autobuild; agent:building').action).toBe('build')
    expect(d('autobuild; agent:qa').action).toBe('qa')
  })
  it('stops on terminal and waiting tags', () => {
    for (const t of ['agent:shipped', 'agent:blocked', 'agent:needs-info', 'agent:stop']) expect(d(`autobuild; agent:qa; ${t}`).action).toBe('none')
  })
  it('requires the trigger', () => {
    expect(d('').action).toBe('none')
    expect(d('autobuild', { 'System.State': 'New' }).action).toBe('none')
    expect(d('autobuild', { 'System.WorkItemType': 'Task' }).action).toBe('none')
  })
  it('honours an assignee filter', () => {
    const wi = asStory(story(1, { 'System.Tags': 'autobuild', 'System.AssignedTo': { displayName: 'Jordan Rivera', uniqueName: 'jordan@example.com' } }))
    expect(decide(wi, { ...trigger, assignee: 'jordan@example.com' }).action).toBe('architect')
    expect(decide(wi, { ...trigger, assignee: 'other@example.com' }).action).toBe('none')
  })
})

describe('project config', () => {
  const yaml = `
name: Anchor ERP
slug: anchor-erp
ado: { project: Anchor ERP }
repo: https://github.com/acme-dev/anchor-erp
tiers:
  - { id: db, agent: db, paths: [db/**] }
  - { id: backend, agent: backend, paths: [server/src/**], dependsOn: [db] }
`
  it('parses and applies defaults', () => {
    const c = parseProjectConfig(yaml)
    expect(c.trigger).toEqual({ tag: 'autobuild', state: 'Active' })
    expect(c.hosting).toEqual({ kind: 'local' })
    expect(c.merge).toEqual({ mode: 'pr', approval: 'phone' })
    expect(c.fixLoopMax).toBe(4)
    expect(c.tiers[1]!.dependsOn).toEqual(['db'])
  })
  it('reads tracker:, and the older ado: as an alias', () => {
    expect(parseProjectConfig(yaml).tracker).toEqual({ project: 'Anchor ERP' })
    const t = parseProjectConfig(yaml.replace('ado: { project: Anchor ERP }', 'tracker: { kind: jira, project: ANC }'))
    expect(t.tracker).toEqual({ kind: 'jira', project: 'ANC' })
    expect('ado' in t).toBe(false)
  })
  it('rejects unknown dependsOn, bad yaml and missing fields', () => {
    expect(() => parseProjectConfig(yaml.replace('dependsOn: [db]', 'dependsOn: [nope]'))).toThrow(/unknown dependsOn/)
    expect(() => parseProjectConfig('a: [')).toThrow(ProjectConfigError)
    expect(() => parseProjectConfig('name: x')).toThrow(ProjectConfigError)
  })
})

describe('misc', () => {
  it('slugifies project names', () => {
    expect(slugify('Anchor ERP')).toBe('anchor-erp')
    expect(slugify('  Café / Yacht Yo! ')).toBe('cafe-yacht-yo')
    expect(slugify('!!!')).toBe('project')
  })
  it('builds a reconcile WIQL that excludes terminal tags and escapes quotes', () => {
    const q = reconcileWiql("auto'build")
    expect(q).toContain("CONTAINS 'auto''build'")
    expect(q).toContain("NOT [System.Tags] CONTAINS 'agent:shipped'")
    expect(q).toContain('@project')
  })
})

describe('ADO client', () => {
  it('replaces the whole tag list (an "add" would merge, so removals were lost)', async () => {
    const { createAdoClient } = await import('../src/ado/client.js')
    const sent: { method?: string; body?: string }[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push({ method: init.method, body: String(init.body) })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    await createAdoClient({ org: 'o', pat: 'p', fetchImpl }).setTags(1, ['autobuild', 'agent:qa'])
    expect(JSON.parse(sent[0]!.body!)).toEqual([{ op: 'replace', path: '/fields/System.Tags', value: 'autobuild; agent:qa' }])
  })
})

describe('ADO missingIds', () => {
  it('matches by id, not position (ADO sorts and drops deleted items), and never reports all missing on an empty answer', async () => {
    const { createAdoClient } = await import('../src/ado/client.js')
    let body: unknown = { value: [{ id: 252 }, { id: 257 }] }
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
    const ado = createAdoClient({ org: 'o', pat: 'p', fetchImpl })
    expect(await ado.missingIds([257, 253, 252])).toEqual([253])
    body = { value: [] }
    expect(await ado.missingIds([257, 253])).toEqual([])
  })
})

describe('webhook titles', () => {
  it('takes the story title from created and updated payloads', () => {
    for (const f of ['workitem-created.json', 'workitem-updated.json']) {
      const r = parseServiceHook(fixture(f))
      expect(r.ok && r.event.title).toBe('Initialize Anchor ERP')
    }
  })
})
