import { describe, expect, it } from 'vitest'
import { adoTestNotificationId, ADO_SAMPLE_PROJECT_ID, checkAdoWebhooks, noteTestNotification, type HookClient } from '../src/ado/hookcheck.js'
import { buildServer } from '../src/http/server.js'
import { openDb } from '../src/queue/db.js'
import { claimNext } from '../src/queue/events.js'
import { Registry } from '../src/router/registry.js'
import { silentLog } from './helpers.js'

// The shape of Azure DevOps' Test payloads (captured from a real test notification).
const sampleCreated = (notificationId = 6) => ({
  subscriptionId: '00000000-0000-0000-0000-000000000000',
  notificationId,
  id: 'd2d46fb1-dba5-403c-9373-427583f19e8c',
  eventType: 'workitem.created',
  publisherId: 'tfs',
  resource: { id: 5, rev: 1, fields: { 'System.TeamProject': 'FabrikamCloud', 'System.Title': 'Some great new idea!' } },
  resourceContainers: { project: { id: ADO_SAMPLE_PROJECT_ID } },
})
const sampleUpdated = {
  notificationId: 7,
  eventType: 'workitem.updated',
  publisherId: 'tfs',
  resource: { workItemId: 0, rev: 2, revision: { id: 5, rev: 2, fields: { 'System.TeamProject': 'FabrikamCloud' } } },
  resourceContainers: {},
}

describe('Azure DevOps test notifications', () => {
  it('recognises the sample payloads and nothing real', () => {
    expect(adoTestNotificationId(sampleCreated())).toBe(6)
    expect(adoTestNotificationId(sampleUpdated)).toBe(7)
    const real = { ...sampleCreated(), resource: { id: 5, rev: 1, fields: { 'System.TeamProject': 'Anchor ERP' } }, resourceContainers: { project: { id: 'p-anchor' } } }
    expect(adoTestNotificationId(real)).toBeNull()
    expect(adoTestNotificationId(null)).toBeNull()
  })

  it('/webhook answers a test with 200 and queues nothing; a bad secret is still refused', async () => {
    const db = openDb(':memory:')
    const app = buildServer({ db, registry: new Registry(db, '/nonexistent'), log: silentLog, webhookSecret: 'test-only-webhook-secret-not-real', adminToken: 'admin-token-admin-token', dryRun: true })
    const post = (secret: string) => app.inject({ method: 'POST', url: '/webhook', headers: { 'x-webhook-secret': secret }, payload: sampleCreated(41) })
    expect((await post('wrong-secret-wrong-secret')).statusCode).toBe(401)
    const r = await post('test-only-webhook-secret-not-real')
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ test: true, received: true })
    expect(claimNext(db)).toBeUndefined()
  })
})

let nextId = 900
function fakeHooks(o: { hooks?: { eventType: string; url: string; status: string }[]; result?: string; response?: string; deliver?: boolean } = {}) {
  const sent: string[] = []
  const client: HookClient = {
    listWorkItemHooks: async () =>
      (o.hooks ?? [
        { eventType: 'workitem.created', url: 'https://agents.example.com/webhook', status: 'enabled' },
        { eventType: 'workitem.updated', url: 'https://agents.example.com/webhook', status: 'enabled' },
      ]).map((h, i) => ({ id: `s${i}`, ...h })),
    sendHookTest: async (eventType, url) => {
      sent.push(`${eventType} ${url}`)
      const id = ++nextId
      if (o.deliver !== false) noteTestNotification(id)
      return { id, subscriptionId: '00000000-0000-0000-0000-000000000000' }
    },
    hookNotification: async () => ({ status: 'completed', result: o.result ?? 'succeeded', response: o.response ?? 'Status Code: 200\nReason Phrase: OK' }),
  }
  return { client, sent }
}
const check = (client: HookClient) =>
  checkAdoWebhooks({ client, projectId: 'p1', url: 'https://agents.example.com/webhook', headers: 'X-Webhook-Secret:x', sleep: async () => {} })

describe('checkAdoWebhooks', () => {
  it('passes when both hooks exist and the engine received the test', async () => {
    const f = fakeHooks()
    const r = await check(f.client)
    expect(r.ok).toBe(true)
    expect(f.sent).toEqual(['workitem.created https://agents.example.com/webhook'])
    expect(r.lines.at(-1)).toContain('Webhooks are working')
  })

  it('reports a missing or disabled hook', async () => {
    const r = await check(fakeHooks({ hooks: [{ eventType: 'workitem.created', url: 'https://agents.example.com/webhook', status: 'disabledBySystem' }] }).client)
    expect(r.ok).toBe(false)
    expect(r.lines.join('\n')).toContain('disabledBySystem')
    expect(r.lines.join('\n')).toContain('Missing: no "workitem.updated" webhook')
  })

  it('tells a rejected secret from a delivery to some other server', async () => {
    const rejected = await check(fakeHooks({ result: 'failed', response: 'Status Code: 401', deliver: false }).client)
    expect(rejected.ok).toBe(false)
    expect(rejected.lines.at(-1)).toContain('secret was rejected')
    const elsewhere = await check(fakeHooks({ deliver: false }).client)
    expect(elsewhere.ok).toBe(false)
    expect(elsewhere.lines.at(-1)).toContain('did not receive it')
  })
})
