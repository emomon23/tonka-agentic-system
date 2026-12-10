import type { GitHost } from '../githost/types.js'
import { hasTag, type Tracker } from '../tracker/types.js'

// The engine's own check after setup (GET /api/setup/check, admin token): can it read the
// tracker, read a story, write a label and take it off again, and reach the code host?
// The label write is opt-in (?write=1), only in a project the agents work on (`ours`), and
// only on a story without the autobuild tag, so no agent reacts to it. A label that can't
// be written is a warning naming the project (Jira: that space lacks the Labels field), not
// a failed install: it's that project's configuration.

export interface Check {
  name: string
  ok: boolean
  detail: string
  warn?: boolean // ok, but needs attention (older installers only look at ok)
}

export const CHECK_LABEL = 'agentic-setup-check'

export async function setupCheck(d: {
  tracker: Tracker
  codeHost?: GitHost
  autobuildTag: string
  write: boolean
  // Projects the agents may work on (live or set up by them). Default: every project.
  ours?: (p: { id: string; name: string }) => boolean
}): Promise<Check[]> {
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
  const mine = d.ours ? projects.filter(d.ours) : projects
  const firstStory = async (list: { id: string; name: string }[]) => {
    for (const p of list.slice(0, 10)) {
      const ids = await d.tracker.findStoryIds(p.name, { withoutTags: [d.autobuildTag], newestFirst: true }).catch(() => [])
      if (ids.length) return { id: ids[0]!, project: p.name }
    }
    return null
  }
  // Read from the agents' projects when there are any; any project proves read access.
  const pick = (await firstStory(mine)) ?? (mine.length < projects.length ? await firstStory(projects) : null)
  const storyId: number | null = pick?.id ?? null
  const writable = !!pick && mine.some((p) => p.name === pick.project)
  if (projects.length) {
    if (storyId === null) out.push({ name: 'Read a story', ok: true, detail: 'no stories yet, so nothing to read (fine for a new tracker)' })
    else {
      const id = storyId
      const read = await attempt('Read a story', async () => {
        const s = await d.tracker.getStory(id)
        if (!s) throw new Error(`story ${id} could not be read`)
        return `#${s.id} "${s.title.slice(0, 60)}"`
      })
      if (read && d.write && !writable) {
        out.push({ name: 'Write a label (and remove it)', ok: true, detail: 'skipped: no projects the agents work on yet (checked when one is created or made live)' })
      } else if (read && d.write) {
        const name = 'Write a label (and remove it)'
        try {
          const s = (await d.tracker.getStory(id))!
          if (hasTag(s.tags, d.autobuildTag)) out.push({ name, ok: true, detail: 'skipped: that story is in use by the agents' })
          else {
            const base = s.tags.filter((t) => t.toLowerCase() !== CHECK_LABEL)
            await d.tracker.setTags(id, [...base, CHECK_LABEL])
            await d.tracker.setTags(id, base)
            out.push({ name, ok: true, detail: `added and removed "${CHECK_LABEL}" on #${id}` })
          }
        } catch (e) {
          out.push({
            name,
            ok: true,
            warn: true,
            detail: `warning: could not set a label on #${id} in "${pick!.project}" (${(e as Error).message.slice(0, 200)}). The agents only start on stories tagged ${d.autobuildTag} there once labels work in that project (Jira: add the Labels field to its work types).`,
          })
        }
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
