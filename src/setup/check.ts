import type { GitHost } from '../githost/types.js'
import { hasTag, type Tracker } from '../tracker/types.js'

// The engine's own check after setup (GET /api/setup/check, admin token): can it read the
// tracker, read a story, write a label and take it off again, and reach the code host?
// The label write is opt-in (?write=1) and only touches a story without the autobuild tag,
// so no agent reacts to it.

export interface Check {
  name: string
  ok: boolean
  detail: string
}

export const CHECK_LABEL = 'agentic-setup-check'

export async function setupCheck(d: { tracker: Tracker; codeHost?: GitHost; autobuildTag: string; write: boolean }): Promise<Check[]> {
  const out: Check[] = []
  const attempt = async (name: string, fn: () => Promise<string>) => {
    try {
      out.push({ name, ok: true, detail: await fn() })
      return true
    } catch (e) {
      out.push({ name, ok: false, detail: (e as Error).message.slice(0, 300) })
      return false
    }
  }
  let projects: { id: string; name: string }[] = []
  await attempt('Tracker access', async () => {
    projects = await d.tracker.listProjects()
    return `sees ${projects.length} project(s)${projects.length ? `: ${projects.slice(0, 5).map((p) => p.name).join(', ')}${projects.length > 5 ? ', ...' : ''}` : ''}`
  })
  let storyId: number | null = null
  for (const p of projects.slice(0, 10)) {
    const ids = await d.tracker.findStoryIds(p.name, { withoutTags: [d.autobuildTag], newestFirst: true }).catch(() => [])
    if (ids.length) {
      storyId = ids[0]!
      break
    }
  }
  if (projects.length) {
    if (storyId === null) out.push({ name: 'Read a story', ok: true, detail: 'no stories yet, so nothing to read (fine for a new tracker)' })
    else {
      const id = storyId
      const read = await attempt('Read a story', async () => {
        const s = await d.tracker.getStory(id)
        if (!s) throw new Error(`story ${id} could not be read`)
        return `#${s.id} "${s.title.slice(0, 60)}"`
      })
      if (read && d.write) {
        await attempt('Write a label (and remove it)', async () => {
          const s = (await d.tracker.getStory(id))!
          if (hasTag(s.tags, d.autobuildTag)) return 'skipped: that story is in use by the agents'
          const base = s.tags.filter((t) => t.toLowerCase() !== CHECK_LABEL)
          await d.tracker.setTags(id, [...base, CHECK_LABEL])
          await d.tracker.setTags(id, base)
          return `added and removed "${CHECK_LABEL}" on #${id}`
        })
      }
    }
  }
  if (d.codeHost) {
    const host = d.codeHost
    await attempt(`Code host (${host.kind})`, async () => {
      await host.repoExists(host.urlFor(`${CHECK_LABEL}-${Date.now()}`))
      const del = await host.canDeleteRepo().catch(() => null)
      return `reached ${host.owner}${del === false ? '; the token cannot delete repos (only needed for delete_project)' : ''}`
    })
  }
  return out
}
