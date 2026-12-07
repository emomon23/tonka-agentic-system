import { z } from 'zod'

// Shape of an Azure DevOps service hook payload, as far as we need it.
// Everything here is UNTRUSTED: it is used to dedupe, to skip obvious
// self-made changes, and as a hint of which work item to re-read from ADO.
const changedField = z.object({ oldValue: z.unknown().optional(), newValue: z.unknown().optional() })

const payloadSchema = z.object({
  eventType: z.string(),
  publisherId: z.string(),
  subscriptionId: z.string().optional(),
  resource: z
    .object({
      id: z.number().int().optional(),
      workItemId: z.number().int().optional(),
      rev: z.number().int().optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
      revision: z.object({ id: z.number().int().optional(), rev: z.number().int().optional() }).passthrough().optional(),
    })
    .passthrough(),
  resourceContainers: z.object({ project: z.object({ id: z.string() }).optional() }).passthrough().optional(),
}).passthrough()

export const HANDLED_EVENTS = ['workitem.created', 'workitem.updated'] as const
export type HandledEvent = (typeof HANDLED_EVENTS)[number]

export interface WorkItemEvent {
  eventType: HandledEvent
  workItemId: number
  rev: number
  projectIdHint?: string
  // Only for updates: the fields that changed in this revision.
  changedFields?: Record<string, { oldValue?: unknown; newValue?: unknown }>
  // The story title, for display only (untrusted; always escaped where shown).
  title?: string
}

export type ParseResult =
  | { ok: true; event: WorkItemEvent }
  | { ok: false; status: 400 | 202; reason: string }

export function parseServiceHook(body: unknown): ParseResult {
  const parsed = payloadSchema.safeParse(body)
  if (!parsed.success) return { ok: false, status: 400, reason: 'not an Azure DevOps service hook payload' }
  const p = parsed.data
  if (p.publisherId !== 'tfs') return { ok: false, status: 400, reason: `unexpected publisherId ${p.publisherId}` }
  if (!(HANDLED_EVENTS as readonly string[]).includes(p.eventType)) {
    return { ok: false, status: 202, reason: `event ${p.eventType} ignored` }
  }
  const eventType = p.eventType as HandledEvent
  const r = p.resource
  const workItemId = eventType === 'workitem.updated' ? (r.workItemId ?? r.revision?.id) : r.id
  const rev = eventType === 'workitem.updated' ? (r.rev ?? r.revision?.rev) : r.rev
  if (!workItemId || rev === undefined) return { ok: false, status: 400, reason: 'payload has no work item id or rev' }

  const event: WorkItemEvent = { eventType, workItemId, rev }
  const projectIdHint = p.resourceContainers?.project?.id
  if (projectIdHint) event.projectIdHint = projectIdHint
  const fields = (eventType === 'workitem.updated' ? (r.revision as { fields?: Record<string, unknown> } | undefined)?.fields : r.fields) ?? {}
  const title = fields['System.Title']
  if (typeof title === 'string' && title.trim()) event.title = title.trim().slice(0, 250)
  if (eventType === 'workitem.updated' && r.fields) {
    const changed: WorkItemEvent['changedFields'] = {}
    for (const [k, v] of Object.entries(r.fields)) {
      const c = changedField.safeParse(v)
      if (c.success) changed[k] = c.data
    }
    event.changedFields = changed
  }
  return { ok: true, event }
}
