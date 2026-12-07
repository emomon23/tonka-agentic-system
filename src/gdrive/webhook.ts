import { z } from 'zod'
import type { ParseResult } from '../ado/events.js'
import type { GdriveTracker } from './tracker.js'

// The Google Drive flavour of POST /webhook. After saving a story doc, the MCP connector (or
// anything holding the webhook secret) posts:
//   { "source": "gdrive", "folderId": "...", "docId": "...", "fileName": "...", "eventType": "created" | "updated" }
// The doc must be in a project folder; a doc we have not seen yet becomes a new story.
// The event that comes out is the same one an ADO service hook produces, so the queue,
// worker and router handle it unchanged.

const driveId = z.string().regex(/^[A-Za-z0-9_-]{10,200}$/)
export const gdriveHookSchema = z.object({
  source: z.literal('gdrive'),
  folderId: driveId,
  docId: driveId,
  fileName: z.string().max(500).optional(),
  eventType: z.enum(['created', 'updated']).default('updated'),
})

export const isGdriveHook = (body: unknown): boolean => typeof body === 'object' && body !== null && (body as { source?: unknown }).source === 'gdrive'

export async function parseGdriveHook(body: unknown, tracker: GdriveTracker | undefined): Promise<ParseResult> {
  if (!tracker) return { ok: false, status: 400, reason: 'Google Drive projects are not enabled' }
  const parsed = gdriveHookSchema.safeParse(body)
  if (!parsed.success) return { ok: false, status: 400, reason: 'not a Google Drive story payload (need folderId and docId)' }
  const p = parsed.data
  let ref
  try {
    ref = await tracker.adopt(p.folderId, p.docId)
  } catch (e) {
    return { ok: false, status: 400, reason: (e as Error).message }
  }
  // A save is a new revision; "created" uses the revision the MCP just wrote.
  const rev = p.eventType === 'updated' ? tracker.bumpRev(ref.id) : ((await tracker.getRevs([ref.id]))[0]?.rev ?? 1)
  return {
    ok: true,
    event: {
      eventType: p.eventType === 'created' ? 'workitem.created' : 'workitem.updated',
      workItemId: ref.id,
      rev,
      projectIdHint: ref.projectId,
      title: ref.fileName,
    },
  }
}
