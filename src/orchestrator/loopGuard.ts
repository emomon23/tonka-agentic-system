import { identityOf, tagsOf } from '../ado/client.js'
import type { WorkItemEvent } from '../ado/events.js'

// Decides, from the (untrusted) webhook payload alone, that an update can be skipped
// because it is noise or our own doing. Skipping is always safe: the reconcile poll and
// the next real edit re-evaluate the story from ADO.

// Fields ADO bumps on every revision; they never carry meaning on their own.
const BOOKKEEPING = new Set([
  'System.Rev',
  'System.AuthorizedDate',
  'System.RevisedDate',
  'System.ChangedDate',
  'System.ChangedBy',
  'System.Watermark',
  'System.AuthorizedAs',
  'System.PersonId',
])

// Comment-only updates (someone added a discussion comment).
const COMMENT_FIELDS = new Set(['System.History', 'System.CommentCount'])

const isAgentTag = (t: string) => t.toLowerCase().startsWith('agent:') && t.toLowerCase() !== 'agent:stop'

export function skipReason(event: WorkItemEvent, agentIdentity?: string): string | null {
  if (event.eventType !== 'workitem.updated' || !event.changedFields) return null
  const changed = event.changedFields

  if (agentIdentity) {
    const by = identityOf(changed['System.ChangedBy']?.newValue)
    if (by.uniqueName && by.uniqueName.toLowerCase() === agentIdentity.toLowerCase()) return 'changed by the agent identity'
  }

  const meaningful = Object.keys(changed).filter((k) => !BOOKKEEPING.has(k))
  if (meaningful.length === 0) return 'no meaningful field changed'
  if (meaningful.every((k) => COMMENT_FIELDS.has(k))) return 'comment-only change'

  if (meaningful.every((k) => k === 'System.Tags' || COMMENT_FIELDS.has(k))) {
    const before = new Set(tagsOf(changed['System.Tags']?.oldValue).map((t) => t.toLowerCase()))
    const after = new Set(tagsOf(changed['System.Tags']?.newValue).map((t) => t.toLowerCase()))
    const removed = [...before].filter((t) => !after.has(t))
    const added = [...after].filter((t) => !before.has(t))
    // The agents always add a tag when they change tags. A change that only *removes*
    // agent:* tags is a human (e.g. removing agent:blocked to retry), so it is processed.
    if (added.length > 0 && [...added, ...removed].every(isAgentTag)) return 'only agent:* tags changed'
  }
  return null
}
