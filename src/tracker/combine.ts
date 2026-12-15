import type { Tracker, TrackerProject } from './types.js'

// A tracker that knows which ids and projects are its own, so several can serve one
// engine: Azure DevOps and Google Drive (through the work item adapter), Jira, GitHub
// Issues. The engine still sees one Tracker.
export interface RoutedTracker extends Tracker {
  readonly kind: string
  ownsId(id: number): boolean
  ownsProject(nameOrId: string): Promise<boolean>
  // The tracker account the engine writes as (its own changes are skipped in webhooks).
  selfId?(): Promise<string>
}

// `routed` are asked first, in order; anything none of them owns goes to `fallback`.
// New projects go to `forNewProjects` (the configured TRACKER).
export function combineTrackers(fallback: Tracker, routed: RoutedTracker[], forNewProjects: Tracker = fallback): Tracker {
  if (!routed.length && forNewProjects === fallback) return fallback
  const byId = (id: number): Tracker => routed.find((t) => t.ownsId(id)) ?? fallback
  const byProject = async (nameOrId: string): Promise<Tracker> => {
    for (const t of routed) if (await t.ownsProject(nameOrId)) return t
    return fallback
  }
  const split = async <T>(ids: number[], f: (t: Tracker, part: number[]) => Promise<T[]>): Promise<T[]> => {
    const groups = new Map<Tracker, number[]>()
    for (const id of ids) {
      const t = byId(id)
      groups.set(t, [...(groups.get(t) ?? []), id])
    }
    return (await Promise.all([...groups].map(([t, part]) => f(t, part)))).flat()
  }
  // A tracker that isn't configured (e.g. Azure DevOps without a PAT) lists nothing
  // rather than failing every project list.
  const safeList = (t: Tracker) => t.listProjects().catch((): TrackerProject[] => [])
  const all = [...new Set<Tracker>([fallback, ...routed, forNewProjects])]

  return {
    getStory: (id) => byId(id).getStory(id),
    getStories: (ids) => split(ids, (t, part) => t.getStories(part)),
    findStoryIds: async (project, query) => (await byProject(project)).findStoryIds(project, query),
    getRevs: (ids) => split(ids, (t, part) => t.getRevs(part)),
    missingIds: (ids) => split(ids, (t, part) => t.missingIds(part)),
    setTags: (id, tags) => byId(id).setTags(id, tags),
    update: (id, patch) => byId(id).update(id, patch),
    comment: (project, id, html) => byId(id).comment(project, id, html),
    createStory: async (project, story) => (await byProject(project)).createStory(project, story),
    addPredecessor: (id, predecessorId) => byId(id).addPredecessor(id, predecessorId),
    listProjects: async () => (await Promise.all(all.map(safeList))).flat(),
    getProject: async (nameOrId) => (await byProject(nameOrId)).getProject(nameOrId),
    async findStory(ref) {
      for (const t of all) {
        const s = await t.findStory?.(ref).catch(() => null)
        if (s) return s
      }
      return null
    },
    createProject: (name, description) => forNewProjects.createProject(name, description),
    deleteProject: async (id) => (await byProject(id)).deleteProject(id),
    registerWebhook: async (projectId, event, url, headers) => (await byProject(projectId)).registerWebhook(projectId, event, url, headers),
  }
}
