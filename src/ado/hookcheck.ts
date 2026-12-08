// Azure DevOps webhook checks.
//
// ADO's "Test" (the button on a service hook, and POST _apis/hooks/testnotifications) posts a
// fixed SAMPLE event: work item #5 in a made-up project "FabrikamCloud". The engine must never
// queue it (in another org a real #5 could exist), so /webhook answers it with 200 and notes
// its notificationId. checkAdoWebhooks then proves end to end that a project's hooks work:
// both subscriptions exist, ADO can reach the engine's public URL with the secret, and the
// engine received that very test.
import type { AdoClient } from './client.js'

// The project id ADO puts in every sample payload (resourceContainers.project.id).
export const ADO_SAMPLE_PROJECT_ID = 'be9b3917-87e6-42a4-a549-2bc06a7a878f'
const SAMPLE_PROJECT_NAME = 'FabrikamCloud'

// The notificationId of an ADO test notification (0 if it has none), or null for a real event.
export function adoTestNotificationId(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  const b = body as {
    notificationId?: unknown
    resourceContainers?: { project?: { id?: unknown } }
    resource?: { fields?: Record<string, unknown>; revision?: { fields?: Record<string, unknown> } }
  }
  const project = b.resourceContainers?.project?.id
  const teamProject = b.resource?.fields?.['System.TeamProject'] ?? b.resource?.revision?.fields?.['System.TeamProject']
  if (project !== ADO_SAMPLE_PROJECT_ID && teamProject !== SAMPLE_PROJECT_NAME) return null
  return typeof b.notificationId === 'number' ? b.notificationId : 0
}

// Test notifications the engine received (in memory: a check waits seconds, not restarts).
const received = new Map<number, number>()
export function noteTestNotification(id: number, now = Date.now()): void {
  received.set(id, now)
  for (const [k, at] of received) if (now - at > 3_600_000) received.delete(k)
}
export function sawTestNotification(id: number): boolean {
  return received.has(id)
}

export type HookClient = Required<Pick<AdoClient, 'listWorkItemHooks' | 'sendHookTest' | 'hookNotification'>>

export interface HookCheck {
  ok: boolean
  lines: string[]
}

const EVENTS = ['workitem.created', 'workitem.updated'] as const

export async function checkAdoWebhooks(o: {
  client: HookClient
  projectId: string
  url: string // the engine's webhook URL, e.g. https://agents.example.com/webhook
  headers: string // the X-Webhook-Secret header line the subscriptions carry
  saw?: (notificationId: number) => boolean
  sleep?: (ms: number) => Promise<void>
  polls?: number
}): Promise<HookCheck> {
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
  const saw = o.saw ?? sawTestNotification
  const lines: string[] = []
  let ok = true

  const hooks = await o.client.listWorkItemHooks(o.projectId)
  for (const ev of EVENTS) {
    const mine = hooks.filter((h) => h.eventType === ev && h.url === o.url)
    if (!mine.length) {
      ok = false
      lines.push(`Missing: no "${ev}" webhook to ${o.url} on this project.`)
    } else if (!mine.some((h) => h.status === 'enabled')) {
      ok = false
      lines.push(`The "${ev}" webhook is ${mine[0]!.status}, not enabled (Project settings > Service hooks).`)
    } else lines.push(`Webhook "${ev}" → ${o.url}: present and enabled.`)
  }

  // ADO's Test, as from the Service hooks page: a sample event to the same URL with the same secret.
  let sent: { id: number; subscriptionId: string }
  try {
    sent = await o.client.sendHookTest('workitem.created', o.url, o.headers)
  } catch (e) {
    return { ok: false, lines: [...lines, `Could not ask Azure DevOps to send a test event: ${(e as Error).message}`] }
  }
  let n = { status: 'queued', result: 'pending', response: '' }
  for (let i = 0; i < (o.polls ?? 15); i++) {
    await sleep(2000)
    n = await o.client.hookNotification(sent.subscriptionId, sent.id)
    if (n.status === 'completed' || n.status === 'failed' || (n.result && n.result !== 'pending')) break
  }
  const code = /Status Code:\s*(\d+)/.exec(n.response)?.[1]
  if (n.result === 'succeeded' && saw(sent.id)) {
    lines.push(`Test event: Azure DevOps sent it and the engine received it${code ? ` (HTTP ${code})` : ''}. Webhooks are working.`)
  } else if (n.result === 'succeeded') {
    ok = false
    lines.push(`Test event: Azure DevOps says it was delivered${code ? ` (HTTP ${code})` : ''}, but this engine did not receive it: ${o.url} may point at a different server.`)
  } else if (n.status === 'completed' || n.status === 'failed' || (n.result && n.result !== 'pending')) {
    ok = false
    const why = code === '401' ? ' (the webhook secret was rejected)' : code ? ` (HTTP ${code})` : ''
    lines.push(`Test event: delivery failed${why}. Azure DevOps could not reach the engine at ${o.url}.`)
  } else {
    ok = false
    lines.push('Test event: Azure DevOps had not delivered it after 30 seconds. Try test_webhooks again in a minute.')
  }
  return { ok, lines }
}
