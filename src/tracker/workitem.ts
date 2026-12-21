import { identityOf, LINK, relatedIds, tagsOf, type AdoClient, type WorkItem } from '../ado/client.js'
import type { NewStory, StateKind, Story, StoryQuery, Tracker } from './types.js'

// A Tracker over an Azure DevOps-shaped client: Azure DevOps itself, and the Google Drive
// tracker (which imitates ADO's work items, see src/gdrive/tracker.ts). This is the only
// place that knows ADO field names, link types, state names and WIQL.

export const ADO_STORY_TYPE = 'User Story'
export const ADO_TASK_TYPE = 'Task'

// Agile process state names.
const STATE_NAME: Record<Exclude<StateKind, 'other'>, string> = {
  new: 'New',
  active: 'Active',
  resolved: 'Resolved',
  closed: 'Closed',
}

export function stateKindOf(state: string): StateKind {
  const s = state.toLowerCase()
  for (const [kind, name] of Object.entries(STATE_NAME)) if (name.toLowerCase() === s) return kind as StateKind
  return 'other'
}

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v))

export function storyFromWorkItem(wi: WorkItem): Story {
  const f = wi.fields
  const type = str(f['System.WorkItemType'])
  const state = str(f['System.State'])
  return {
    id: wi.id,
    rev: wi.rev,
    project: str(f['System.TeamProject']),
    kind: type === ADO_STORY_TYPE ? 'story' : type === ADO_TASK_TYPE ? 'task' : 'other',
    type,
    title: str(f['System.Title']),
    description: str(f['System.Description']),
    acceptance: str(f['Microsoft.VSTS.Common.AcceptanceCriteria']),
    state,
    stateKind: stateKindOf(state),
    tags: tagsOf(f['System.Tags']),
    assignee: identityOf(f['System.AssignedTo']),
    createdBy: identityOf(f['System.CreatedBy']),
    createdAt: typeof f['System.CreatedDate'] === 'string' ? f['System.CreatedDate'] : undefined,
    parentIds: relatedIds(wi, LINK.parent),
    childIds: relatedIds(wi, LINK.child),
    predecessorIds: relatedIds(wi, LINK.predecessor),
    successorIds: relatedIds(wi, LINK.successor),
    native: { fields: f },
  }
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`

export function wiqlFor(query: StoryQuery): string {
  const type = query.kind === 'task' ? ADO_TASK_TYPE : ADO_STORY_TYPE
  const parts = ['SELECT [System.Id] FROM WorkItems', 'WHERE [System.TeamProject] = @project', `AND [System.WorkItemType] = ${quote(type)}`]
  const states = [...(query.states ?? []), ...(query.stateKinds ?? []).filter((k) => k !== 'other').map((k) => STATE_NAME[k as Exclude<StateKind, 'other'>])]
  if (states.length === 1) parts.push(`AND [System.State] = ${quote(states[0]!)}`)
  else if (states.length > 1) parts.push(`AND [System.State] IN (${states.map(quote).join(', ')})`)
  if (query.titleContains) parts.push(`AND [System.Title] CONTAINS ${quote(query.titleContains)}`)
  if (query.withTag) parts.push(`AND [System.Tags] CONTAINS ${quote(query.withTag)}`)
  for (const t of query.withoutTags ?? []) parts.push(`AND NOT [System.Tags] CONTAINS ${quote(t)}`)
  if (query.newestFirst) parts.push('ORDER BY [System.ChangedDate] DESC')
  return parts.join(' ')
}

// Fields every story read needs (getWorkItems with an explicit field list; relations come
// only with getWorkItem).
const STORY_FIELDS = [
  'System.Id',
  'System.TeamProject',
  'System.WorkItemType',
  'System.Title',
  'System.State',
  'System.Tags',
  'System.AssignedTo',
  'System.CreatedDate',
]

export function workItemTracker(client: AdoClient): Tracker {
  return {
    getStory: async (id) => {
      const wi = await client.getWorkItem(id)
      return wi ? storyFromWorkItem(wi) : null
    },
    getStories: async (ids) => (ids.length ? (await client.getWorkItems(ids, STORY_FIELDS)).map(storyFromWorkItem) : []),
    findStoryIds: (project, query) => client.queryIds(project, wiqlFor(query)),
    getRevs: (ids) => client.getRevs(ids),
    missingIds: (ids) => client.missingIds(ids),
    setTags: (id, tags) => client.setTags(id, tags),

    async update(id, patch) {
      const fields: Record<string, unknown> = {}
      if (patch.description !== undefined) fields['System.Description'] = patch.description
      if (patch.state && patch.state !== 'other') fields['System.State'] = STATE_NAME[patch.state]
      if (Object.keys(fields).length) await client.updateFields(id, fields)
    },

    comment: (project, id, html) => client.addComment(project, id, html),

    async createStory(project, s: NewStory) {
      const fields: Record<string, unknown> = { 'System.Title': s.title }
      if (s.description !== undefined) fields['System.Description'] = s.description
      if (s.acceptance) fields['Microsoft.VSTS.Common.AcceptanceCriteria'] = s.acceptance
      if (s.tags?.length) fields['System.Tags'] = s.tags.join('; ')
      if (s.assignee) fields['System.AssignedTo'] = s.assignee
      const from = (s.inheritFrom?.native as { fields?: Record<string, unknown> } | undefined)?.fields
      if (from) for (const f of ['System.AssignedTo', 'System.AreaPath', 'System.IterationPath']) if (from[f] && fields[f] === undefined) fields[f] = from[f]
      return client.createWorkItem(project, s.kind === 'task' ? ADO_TASK_TYPE : ADO_STORY_TYPE, fields, s.parentId)
    },

    addPredecessor: (id, predecessorId) => client.addLink(id, LINK.predecessor, predecessorId),

    listProjects: () => client.listProjects(),
    getProject: (nameOrId) => client.getProject(nameOrId),
    createProject: (name, description) => client.createProject(name, description),
    deleteProject: (id) => client.deleteProject(id),
    registerWebhook: (projectId, event, url, headers) =>
      client.createWorkItemHook(projectId, event === 'created' ? 'workitem.created' : 'workitem.updated', url, headers),
  }
}
