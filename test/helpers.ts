import pino from 'pino'
import type { DriveApi, DriveFile } from '../src/gdrive/api.js'
import { LINK, type AdoClient, type AdoProject, type WorkItem } from '../src/ado/client.js'
import { storyFromWorkItem, workItemTracker } from '../src/tracker/workitem.js'

// A work item as the engine sees it (neutral Story).
export const asStory = storyFromWorkItem

export const silentLog = pino({ level: 'silent' })

export function story(id: number, fields: Record<string, unknown>, rev = 1): WorkItem {
  return {
    id,
    rev,
    fields: { 'System.WorkItemType': 'User Story', 'System.State': 'Active', ...fields },
  }
}

// In-memory ADO: work items by id, projects by name. Records write calls.
export function fakeAdo(items: WorkItem[], projects: AdoProject[]) {
  const writes: string[] = []
  const queries: string[] = []
  const client: Omit<AdoClient, 'listProjects' | 'createProject' | 'deleteProject' | 'createWorkItemHook' | 'getWorkItems'> = {
    getWorkItem: async (id) => items.find((w) => w.id === id) ?? null,
    getProject: async (nameOrId) => projects.find((p) => p.name === nameOrId || p.id === nameOrId) ?? null,
    queryIds: async (projectName, wiql) => {
      queries.push(wiql)
      return items.filter((w) => w.fields['System.TeamProject'] === projectName).map((w) => w.id)
    },
    getRevs: async (ids) => items.filter((w) => ids.includes(w.id)).map((w) => ({ id: w.id, rev: w.rev })),
    setTags: async (id, tags) => {
      writes.push(`tags ${id} ${tags.join(';')}`)
      const wi = items.find((w) => w.id === id)
      if (wi) wi.fields['System.Tags'] = tags.join('; ')
    },
    updateFields: async (id, fields) => {
      writes.push(`fields ${id} ${Object.keys(fields).join(',')}`)
      const wi = items.find((w) => w.id === id)
      if (wi) Object.assign(wi.fields, fields)
    },
    addComment: async (_p, id) => void writes.push(`comment ${id}`),
    createWorkItem: async (projectName, type, fields, parentId) => {
      const id = 1000 + items.length
      items.push({ id, rev: 1, fields: { 'System.TeamProject': projectName, 'System.WorkItemType': type, ...fields } })
      writes.push(`create ${type} ${id} parent=${parentId ?? ''}`)
      if (parentId) link(id, LINK.parent, parentId)
      return { id }
    },
    addLink: async (id, rel, targetId) => {
      writes.push(`link ${id} ${rel} ${targetId}`)
      link(id, rel, targetId)
    },
    missingIds: async (ids) => ids.filter((id) => !items.some((w) => w.id === id)),
  }
  // Links in ADO are two-way: adding one adds its reverse on the other item.
  const REVERSE: Record<string, string> = {
    [LINK.parent]: LINK.child,
    [LINK.child]: LINK.parent,
    [LINK.predecessor]: LINK.successor,
    [LINK.successor]: LINK.predecessor,
  }
  function link(id: number, rel: string, targetId: number) {
    const url = (n: number) => `https://dev.azure.com/org/_apis/wit/workItems/${n}`
    const a = items.find((w) => w.id === id)
    const b = items.find((w) => w.id === targetId)
    if (a) (a.relations ??= []).push({ rel, url: url(targetId) })
    if (b && REVERSE[rel]) (b.relations ??= []).push({ rel: REVERSE[rel]!, url: url(id) })
  }
  const full: AdoClient = Object.assign(client, {
    listProjects: async () => projects.map((p) => ({ ...p })),
    createProject: async (name: string) => {
      const p = { id: `p-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name }
      projects.push(p)
      writes.push(`project ${name}`)
      return p
    },
    deleteProject: async (id: string) => {
      const i = projects.findIndex((p) => p.id === id)
      if (i >= 0) projects.splice(i, 1)
      writes.push(`delete-project ${id}`)
    },
    createWorkItemHook: async (projectId: string, eventType: string) => void writes.push(`hook ${projectId} ${eventType}`),
    getWorkItems: async (ids: number[]) => items.filter((w) => ids.includes(w.id)),
  })
  // `client` is what the engine gets (a Tracker over the fake); `raw` is the ADO-shaped fake.
  return { client: workItemTracker(full), raw: full, writes, queries }
}

// In-memory Drive: files with name, parents and HTML content; records comments.
export function fakeDrive() {
  const files = new Map<string, DriveFile & { html?: string }>()
  const comments: { fileId: string; text: string }[] = []
  let n = 0
  const id = () => `file${String(++n).padStart(8, '0')}`
  const api: DriveApi = {
    async createFolder(name, parentId) {
      const f = { id: id(), name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : ['root'] }
      files.set(f.id, f)
      return f
    },
    async createDoc(name, html, parentId) {
      const f = { id: id(), name, mimeType: 'application/vnd.google-apps.document', parents: [parentId], html }
      files.set(f.id, f)
      return f
    },
    async replaceDoc(fileId, html) {
      files.get(fileId)!.html = html
    },
    // Google wraps exports in a full document with styles.
    exportHtml: async (fileId) => `<html><head><style>.c1{color:red}</style></head><body class="doc">${/<body>([\s\S]*)<\/body>/.exec(files.get(fileId)!.html!)?.[1] ?? files.get(fileId)!.html}</body></html>`,
    getFile: async (fileId) => files.get(fileId) ?? null,
    async rename(fileId, name) {
      files.get(fileId)!.name = name
    },
    async trash(fileId) {
      files.get(fileId)!.trashed = true
    },
    async addComment(fileId, text) {
      comments.push({ fileId, text })
    },
  }
  return { api, files, comments }
}

