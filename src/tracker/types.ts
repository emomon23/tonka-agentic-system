// The engine's neutral view of a story tracker. Every tracker (Azure DevOps, Google Drive,
// and later Jira, GitHub Issues, ...) is reached through a `Tracker`; nothing outside
// src/tracker/ and the adapters knows a tracker's field names or query language.
//
// Ids stay numbers across the engine (the queue, the stories table and the registry all
// key on them). Each adapter owns a range so ids never collide: Azure DevOps uses its own
// work item ids (< 1,000,000), Google Drive starts at 1,000,000 (src/gdrive/tracker.ts),
// and new adapters get their own base. Keeping numbers keeps the database schema
// unchanged, which is what makes rolling back to an older engine version safe.

export interface Identity {
  displayName?: string
  uniqueName?: string // email or account name
}

// What a tracker's state means to the engine. Adapters map their own state names to
// these (Azure DevOps Agile: New / Active / Resolved / Closed).
export type StateKind = 'new' | 'active' | 'resolved' | 'closed' | 'other'

export type StoryKind = 'story' | 'task' | 'other'

export interface Story {
  id: number
  rev: number
  project: string // the tracker project's name
  kind: StoryKind
  type: string // the tracker's own type name, e.g. "User Story"
  title: string
  description: string // HTML
  acceptance: string // HTML; trackers without a separate field leave it empty
  state: string // the tracker's own state name, e.g. "Active"
  stateKind: StateKind
  tags: string[]
  assignee: Identity
  // Who created it in the tracker (absent where the tracker doesn't say).
  createdBy?: Identity
  createdAt?: string // ISO
  parentIds: number[]
  childIds: number[]
  predecessorIds: number[] // stories that must ship before this one
  successorIds: number[]
  url?: string
  // Adapter-only data (e.g. ADO area/iteration paths). The engine passes it back to the
  // same adapter (`createStory(..., { inheritFrom })`) and never reads inside it.
  native?: unknown
}

export interface TrackerProject {
  id: string
  name: string
}

// The questions the engine asks a tracker. Adapters translate this into their own query
// language (WIQL, JQL, GitHub search, ...).
export interface StoryQuery {
  kind?: StoryKind // default 'story'
  states?: string[] // tracker state names; any of them
  stateKinds?: StateKind[] // or by meaning; adapters map these to their state names
  withTag?: string
  withoutTags?: string[]
  titleContains?: string
  newestFirst?: boolean // most recently changed first
}

export interface StoryPatch {
  description?: string // HTML
  state?: StateKind
}

export interface NewStory {
  kind: 'story' | 'task'
  title: string
  description?: string // HTML
  acceptance?: string // HTML
  tags?: string[]
  assignee?: string
  parentId?: number
  // Copy tracker-specific placement (e.g. ADO area and iteration, assignee) from this story.
  inheritFrom?: Story
}

export type WebhookEvent = 'created' | 'updated'

export interface Tracker {
  // Stories
  getStory(id: number): Promise<Story | null>
  getStories(ids: number[]): Promise<Story[]> // missing ones are left out
  findStoryIds(project: string, query: StoryQuery): Promise<number[]>
  getRevs(ids: number[]): Promise<{ id: number; rev: number }[]>
  missingIds(ids: number[]): Promise<number[]> // which ids no longer exist
  setTags(id: number, tags: string[]): Promise<void>
  update(id: number, patch: StoryPatch): Promise<void>
  comment(project: string, id: number, html: string): Promise<void>
  createStory(project: string, story: NewStory): Promise<{ id: number }>
  addPredecessor(id: number, predecessorId: number): Promise<void> // `id` waits for `predecessorId`

  // Projects
  listProjects(): Promise<TrackerProject[]>
  getProject(nameOrId: string): Promise<TrackerProject | null>
  // A story by the tracker's own reference (e.g. a Jira key "MEATA-1"); optional.
  findStory?(ref: string): Promise<Story | null>
  createProject(name: string, description: string): Promise<TrackerProject>
  deleteProject(id: string): Promise<void>
  registerWebhook(projectId: string, event: WebhookEvent, url: string, headers: string): Promise<void>
}

// ---- helpers shared by every tracker ---------------------------------------

export function hasTag(tags: string[], tag: string): boolean {
  const t = tag.toLowerCase()
  return tags.some((x) => x.toLowerCase() === t)
}

// Adds and removes tags relative to the story's current tags.
export async function changeTags(tracker: Tracker, id: number, add: string[], remove: string[] = []): Promise<string[]> {
  const story = await tracker.getStory(id)
  if (!story) throw new TrackerError(`story ${id} not found`, 404)
  const lower = (t: string) => t.toLowerCase()
  const drop = new Set(remove.map(lower))
  const tags = story.tags.filter((t) => !drop.has(lower(t)))
  for (const t of add) if (!hasTag(tags, t)) tags.push(t)
  await tracker.setTags(id, tags)
  return tags
}

export class TrackerError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}
