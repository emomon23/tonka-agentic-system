import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import { TAGS } from './orchestrator/state.js'
import { effectiveTriggers, isDefaultTriggers, OPEN_STATE_KINDS, type ProjectTriggers } from './project/triggers.js'
import { enqueue, forgetWorkItem } from './queue/events.js'
import type { Registry } from './router/registry.js'
import type { StoryQuery, Tracker } from './tracker/types.js'

// Tracker webhooks drop events (and some setups poll instead). Every few minutes, look for stories that should be
// moving and enqueue them at their current rev. (workItemId, rev) dedupe means a story
// whose rev hasn't changed since we last saw it is not processed again.
//
// Registered projects only: polling the whole org would bypass the webhook opt-in.

const TERMINAL = [TAGS.shipped, TAGS.blocked, TAGS.needsInfo, TAGS.stop, TAGS.needsApproval, TAGS.split]

// A project whose triggers act on New stories too (architect on save / on assignment, or
// dev & QA waiting for Active) is polled for New and Active stories; decide() filters.
export function reconcileQuery(autobuildTag: string, triggers?: ProjectTriggers): StoryQuery {
  return {
    kind: 'story',
    stateKinds: triggers && !isDefaultTriggers(triggers) ? [...OPEN_STATE_KINDS] : ['active'],
    withTag: autobuildTag,
    withoutTags: TERMINAL,
  }
}

export async function reconcileOnce(deps: {
  db: DatabaseSync
  ado: Tracker
  registry: Registry
  autobuildTag: string
  log: Logger
}): Promise<{ checked: number; enqueued: number }> {
  let checked = 0
  let enqueued = 0
  for (const p of deps.registry.list()) {
    try {
      let ids: number[]
      if (p.status === 'active') {
        ids = await deps.ado.findStoryIds(p.name, reconcileQuery(deps.autobuildTag, effectiveTriggers(p.triggers)))
      } else {
        // bootstrapping / failed: only the bootstrap story matters until it finishes.
        ids = p.bootstrap_story_id ? [p.bootstrap_story_id] : []
      }
      if (ids.length === 0) continue
      const revs = await deps.ado.getRevs(ids)
      checked += revs.length
      for (const { id, rev } of revs) {
        if (enqueue(deps.db, { eventType: 'reconcile', workItemId: id, rev, projectIdHint: p.ado_project_id }) !== null) enqueued++
      }
    } catch (e) {
      deps.log.warn({ project: p.name, err: (e as Error).message }, 'reconcile failed for project')
    }
  }
  if (enqueued) deps.log.info({ checked, enqueued }, 'reconcile enqueued missed changes')
  return { checked, enqueued }
}

// Stories deleted in the tracker send no webhook we subscribe to. Every reconcile, check that
// the stories we track (and anything still queued) still exist, and forget the rest so
// they leave the portal.
export async function pruneDeleted(deps: { db: DatabaseSync; ado: Tracker; log: Logger }): Promise<number[]> {
  const rows = deps.db
    .prepare("SELECT work_item_id AS id FROM stories UNION SELECT work_item_id AS id FROM events WHERE status IN ('pending', 'processing')")
    .all() as { id: number }[]
  const ids = rows.map((r) => Number(r.id)).filter((n) => n > 0)
  if (!ids.length) return []
  const missing = await deps.ado.missingIds(ids)
  for (const id of missing) forgetWorkItem(deps.db, id)
  if (missing.length) deps.log.info({ missing }, 'removed stories deleted in the tracker')
  return missing
}
