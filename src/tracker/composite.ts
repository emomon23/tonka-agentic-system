import type { AdoClient } from '../ado/client.js'
import { isGdriveId, isGdriveProjectId, type GdriveTracker } from '../gdrive/tracker.js'

// One AdoClient for the whole engine. Calls about Google Drive projects or items (ids from
// GDRIVE_ID_BASE, project ids 'gdrive:…', or the name of a Drive project) go to the Drive
// tracker; everything else goes to Azure DevOps exactly as before. Without a Drive tracker
// this is the ADO client itself.
export function createTracker(ado: AdoClient, gdrive?: GdriveTracker): AdoClient {
  if (!gdrive) return ado
  const byId = (id: number) => (isGdriveId(id) ? gdrive : ado)
  const byProject = (nameOrId: string) => (isGdriveProjectId(nameOrId) || gdrive.hasProject(nameOrId) ? gdrive : ado)
  const split = <T>(ids: number[], f: (c: AdoClient, part: number[]) => Promise<T[]>) => {
    const g = ids.filter(isGdriveId)
    const a = ids.filter((id) => !isGdriveId(id))
    return Promise.all([a.length ? f(ado, a) : [], g.length ? f(gdrive, g) : []]).then(([x, y]) => [...x, ...y])
  }
  return {
    getWorkItem: (id) => byId(id).getWorkItem(id),
    getProject: async (nameOrId) => (byProject(nameOrId) === gdrive ? gdrive.getProject(nameOrId) : ado.getProject(nameOrId)),
    queryIds: (projectName, wiql) => byProject(projectName).queryIds(projectName, wiql),
    getRevs: (ids) => split(ids, (c, part) => c.getRevs(part)),
    setTags: (id, tags) => byId(id).setTags(id, tags),
    updateFields: (id, fields) => byId(id).updateFields(id, fields),
    addComment: (projectName, id, html) => byId(id).addComment(projectName, id, html),
    createWorkItem: (projectName, type, fields, parentId) => byProject(projectName).createWorkItem(projectName, type, fields, parentId),
    listProjects: async () => [...(await ado.listProjects()), ...(await gdrive.listProjects())],
    // New projects are ADO unless the caller uses the Drive tracker directly.
    createProject: (name, description, processName) => ado.createProject(name, description, processName),
    deleteProject: (id) => (isGdriveProjectId(id) ? gdrive : ado).deleteProject(id),
    createWorkItemHook: (projectId, eventType, url, headers) => (isGdriveProjectId(projectId) ? gdrive : ado).createWorkItemHook(projectId, eventType, url, headers),
    getWorkItems: (ids, fields) => split(ids, (c, part) => c.getWorkItems(part, fields)),
    addLink: (id, rel, targetId) => byId(id).addLink(id, rel, targetId),
    missingIds: (ids) => split(ids, (c, part) => c.missingIds(part)),
  }
}
