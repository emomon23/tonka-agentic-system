import type { DatabaseSync } from 'node:sqlite'
import type { WorkItemEvent } from '../ado/events.js'

export interface QueuedEvent {
  id: number
  work_item_id: number
  rev: number
  event_type: string
  project_hint: string | null
  payload: string
  attempts: number
}

// Returns the new event id, or null if (workItemId, rev) was already queued.
export function enqueue(db: DatabaseSync, event: WorkItemEvent | ReconcileEvent, now = Date.now()): number | null {
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO events (work_item_id, rev, event_type, project_hint, payload, received_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(event.workItemId, event.rev, event.eventType, event.projectIdHint ?? null, JSON.stringify(event), now)
  return res.changes === 1 ? Number(res.lastInsertRowid) : null
}

export interface ReconcileEvent {
  eventType: 'reconcile'
  workItemId: number
  rev: number
  projectIdHint?: string
}

// Atomically moves the oldest due pending event to 'processing', skipping work items that
// already have an event in progress (several workers run at once; one story, one worker).
export function claimNext(db: DatabaseSync, now = Date.now()): QueuedEvent | undefined {
  return db
    .prepare(
      `UPDATE events SET status = 'processing', attempts = attempts + 1
       WHERE id = (SELECT id FROM events WHERE status = 'pending' AND next_attempt_at <= ?
                   AND work_item_id NOT IN (SELECT work_item_id FROM events WHERE status = 'processing')
                   ORDER BY id LIMIT 1)
       RETURNING id, work_item_id, rev, event_type, project_hint, payload, attempts`,
    )
    .get(now) as QueuedEvent | undefined
}

export function finish(db: DatabaseSync, id: number, status: 'done' | 'skipped', outcome: string, now = Date.now()): void {
  db.prepare(`UPDATE events SET status = ?, outcome = ?, last_error = NULL, processed_at = ? WHERE id = ?`).run(
    status,
    outcome,
    now,
    id,
  )
}

// Retry with exponential backoff (30s, 60s, 120s, ...) until maxAttempts, then 'failed'.
export function fail(db: DatabaseSync, ev: QueuedEvent, error: string, maxAttempts: number, now = Date.now()): 'retry' | 'failed' {
  if (ev.attempts >= maxAttempts) {
    db.prepare(`UPDATE events SET status = 'failed', last_error = ?, processed_at = ? WHERE id = ?`).run(error, now, ev.id)
    return 'failed'
  }
  const delay = 30_000 * 2 ** (ev.attempts - 1)
  db.prepare(`UPDATE events SET status = 'pending', last_error = ?, next_attempt_at = ? WHERE id = ?`).run(
    error,
    now + delay,
    ev.id,
  )
  return 'retry'
}

// After a crash, anything left 'processing' goes back to the queue.
export function recoverInterrupted(db: DatabaseSync): number {
  return Number(db.prepare(`UPDATE events SET status = 'pending' WHERE status = 'processing'`).run().changes)
}

export function queueCounts(db: DatabaseSync): Record<string, number> {
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM events GROUP BY status`).all() as { status: string; n: number }[]
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]))
}

export const PAUSED_OUTCOME = 'held: project paused'
export const PAUSED_RECHECK_MS = 5 * 60_000

// Puts an event back without using up an attempt; resume releases it at once.
export function hold(db: DatabaseSync, ev: QueuedEvent, now = Date.now()): void {
  db.prepare(`UPDATE events SET status = 'pending', attempts = attempts - 1, outcome = ?, next_attempt_at = ? WHERE id = ?`).run(
    PAUSED_OUTCOME,
    now + PAUSED_RECHECK_MS,
    ev.id,
  )
}

export function releaseHeld(db: DatabaseSync, now = Date.now()): number {
  return Number(
    db.prepare(`UPDATE events SET next_attempt_at = ?, outcome = NULL WHERE status = 'pending' AND outcome = ?`).run(now, PAUSED_OUTCOME).changes,
  )
}

// ---- dependencies --------------------------------------------------------------------
// A story that depends on stories not shipped yet throws WaitingError. The worker keeps
// its event in the queue (without using up an attempt), re-checks it every few minutes,
// and releases it at once when one of the stories it waits for ships.

export class WaitingError extends Error {}

export const WAITING_PREFIX = 'waiting: '
export const WAITING_RECHECK_MS = 10 * 60_000

export function waitFor(db: DatabaseSync, ev: QueuedEvent, reason: string, now = Date.now()): void {
  db.prepare(`UPDATE events SET status = 'pending', attempts = attempts - 1, outcome = ?, next_attempt_at = ? WHERE id = ?`).run(
    WAITING_PREFIX + reason,
    now + WAITING_RECHECK_MS,
    ev.id,
  )
}

export function releaseWaiting(db: DatabaseSync, workItemIds: number[], now = Date.now()): number {
  let n = 0
  for (const id of workItemIds) {
    n += Number(
      db
        .prepare(`UPDATE events SET next_attempt_at = ? WHERE status = 'pending' AND work_item_id = ? AND outcome LIKE ?`)
        .run(now, id, WAITING_PREFIX + '%').changes,
    )
  }
  return n
}

// A work item deleted in ADO: forget it, so it leaves the portal.
export function forgetWorkItem(db: DatabaseSync, workItemId: number, now = Date.now()): void {
  db.prepare('DELETE FROM stories WHERE work_item_id = ?').run(workItemId)
  db.prepare(`UPDATE events SET status = 'skipped', outcome = 'deleted in Azure DevOps', processed_at = ? WHERE work_item_id = ? AND status IN ('pending', 'processing')`).run(
    now,
    workItemId,
  )
}

// Something finished: let every waiting story re-check now (it waits again if it must).
export function releaseAllWaiting(db: DatabaseSync, now = Date.now()): number {
  return Number(db.prepare(`UPDATE events SET next_attempt_at = ? WHERE status = 'pending' AND outcome LIKE ?`).run(now, WAITING_PREFIX + '%').changes)
}

export function processingCount(db: DatabaseSync): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM events WHERE status = 'processing'`).get() as { n: number }).n)
}
