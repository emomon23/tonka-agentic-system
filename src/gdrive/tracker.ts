import type { DatabaseSync } from 'node:sqlite'
import type { AdoClient, AdoProject, WorkItem } from '../ado/client.js'
import { tagsOf } from '../ado/client.js'
import { stripHtml } from '../bootstrap/index.js'
import type { DriveApi } from './api.js'
import { brand } from '../brand.js'

// Google Drive as the story tracker, behind the same AdoClient interface the engine uses
// for Azure DevOps, so the router, story pipeline and connector work unchanged:
// - a project is a Drive folder ("Ice Ice Baby"); its project id is 'gdrive:<folderId>';
// - each story is a Google Doc in that folder; tasks go in its "Tasks" subfolder;
// - the doc holds the text (title = file name; an "Acceptance criteria" heading starts the
//   acceptance criteria); state, tags, assignee and links live in sqlite (gdrive_items);
// - comments are Drive comments on the doc.
// Work item ids start at GDRIVE_ID_BASE so they never collide with ADO ids.

export const GDRIVE_ID_BASE = 1_000_000
export const GDRIVE_PREFIX = 'gdrive:'
const AC_HEADING = 'Acceptance criteria'

export const isGdriveId = (id: number) => id >= GDRIVE_ID_BASE
export const isGdriveProjectId = (id: string) => id.startsWith(GDRIVE_PREFIX)

interface ProjectRow {
  project_id: string
  name: string
  folder_id: string
  tasks_folder_id: string | null
}
interface ItemRow {
  id: number
  project_id: string
  doc_id: string
  type: string
  title: string
  state: string
  tags: string
  assigned_to: string | null
  relations: string
  rev: number
  created_at: string
}

export interface DocRef {
  id: number
  projectId: string
  folderId: string
  docId: string
  fileName: string
}

export interface GdriveTracker extends AdoClient {
  hasProject(nameOrId: string): boolean
  ref(id: number): DocRef | null
  // A doc saved in a project folder (by the MCP, or by hand): returns its item, creating
  // the row for a doc we have not seen yet (only if it really is in that folder).
  adopt(folderId: string, docId: string): Promise<DocRef>
  // Each save of the doc is a new revision (webhook dedup is on id + rev).
  bumpRev(id: number): number
}

// Splits Google's exported HTML into description and acceptance criteria.
export function splitDocHtml(exported: string): { description: string; acceptanceCriteria: string } {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(exported)?.[1] ?? exported
  const clean = body.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
  const heading = /<(h[1-6])[^>]*>((?:(?!<\/h[1-6]>)[\s\S])*)<\/\1>/gi
  for (let m = heading.exec(clean); m; m = heading.exec(clean)) {
    if (!/acceptance\s+criteria/i.test(stripHtml(m[2]))) continue
    const after = clean.slice(m.index + m[0].length)
    const next = /<h[1-6][^>]*>/i.exec(after)
    return {
      description: (clean.slice(0, m.index) + (next ? after.slice(next.index) : '')).trim(),
      acceptanceCriteria: (next ? after.slice(0, next.index) : after).trim(),
    }
  }
  return { description: clean.trim(), acceptanceCriteria: '' }
}

export function docHtml(description: string, acceptanceCriteria?: string): string {
  const ac = acceptanceCriteria?.trim() ? `<h2>${AC_HEADING}</h2>${acceptanceCriteria}` : ''
  return `<html><body>${description}${ac}</body></html>`
}

export function createGdriveTracker(opts: {
  db: DatabaseSync
  drive: DriveApi
  rootFolderId?: string
  // A story created by the engine itself (e.g. a split part) has to be picked up like a
  // webhook would in ADO.
  onStoryCreated?: (id: number, rev: number, projectId: string) => void
  now?: () => Date
}): GdriveTracker {
  const { db, drive } = opts
  const now = opts.now ?? (() => new Date())

  const projectBy = (nameOrId: string) =>
    db.prepare('SELECT * FROM gdrive_projects WHERE project_id = ? OR name = ? COLLATE NOCASE').get(nameOrId, nameOrId) as ProjectRow | undefined
  const projectById = (projectId: string) => db.prepare('SELECT * FROM gdrive_projects WHERE project_id = ?').get(projectId) as ProjectRow | undefined
  const item = (id: number) => db.prepare('SELECT * FROM gdrive_items WHERE id = ?').get(id) as ItemRow | undefined
  const nextId = () => {
    const r = db.prepare('SELECT MAX(id) AS m FROM gdrive_items').get() as { m: number | null }
    return Math.max(GDRIVE_ID_BASE, (r.m ?? 0) + 1)
  }
  const touch = (id: number) => db.prepare('UPDATE gdrive_items SET rev = rev + 1 WHERE id = ?').run(id)
  const relationsOf = (row: ItemRow) => JSON.parse(row.relations) as { rel: string; id: number }[]

  const toWorkItem = (row: ItemRow, project: ProjectRow | undefined, text?: { description: string; acceptanceCriteria: string }): WorkItem => ({
    id: row.id,
    rev: row.rev,
    fields: {
      'System.Id': row.id,
      'System.Title': row.title,
      'System.WorkItemType': row.type,
      'System.State': row.state,
      'System.Tags': row.tags,
      'System.TeamProject': project?.name ?? '',
      'System.CreatedDate': row.created_at,
      ...(row.assigned_to ? { 'System.AssignedTo': row.assigned_to } : {}),
      ...(text ? { 'System.Description': text.description, 'Microsoft.VSTS.Common.AcceptanceCriteria': text.acceptanceCriteria } : {}),
    },
    relations: relationsOf(row).map((r) => ({ rel: r.rel, url: `gdrive/workItems/${r.id}` })),
  })

  async function readText(row: ItemRow) {
    return splitDocHtml(await drive.exportHtml(row.doc_id))
  }

  async function tasksFolder(p: ProjectRow): Promise<string> {
    if (p.tasks_folder_id) return p.tasks_folder_id
    const f = await drive.createFolder('Tasks', p.folder_id)
    db.prepare('UPDATE gdrive_projects SET tasks_folder_id = ? WHERE project_id = ?').run(f.id, p.project_id)
    return f.id
  }

  const tracker: GdriveTracker = {
    hasProject: (nameOrId) => !!projectBy(nameOrId),

    ref(id) {
      const row = item(id)
      const p = row && projectById(row.project_id)
      return row && p ? { id, projectId: p.project_id, folderId: p.folder_id, docId: row.doc_id, fileName: row.title } : null
    },

    async adopt(folderId, docId) {
      const p = db.prepare('SELECT * FROM gdrive_projects WHERE folder_id = ?').get(folderId) as ProjectRow | undefined
      if (!p) throw new Error(`folder ${folderId} is not a ${brand.operator} project`)
      const known = db.prepare('SELECT * FROM gdrive_items WHERE doc_id = ?').get(docId) as ItemRow | undefined
      if (known) {
        if (known.project_id !== p.project_id) throw new Error(`doc ${docId} belongs to another project`)
        return tracker.ref(known.id)!
      }
      const file = await drive.getFile(docId)
      if (!file || file.trashed) throw new Error(`doc ${docId} was not found (or the agents can't see it)`)
      if (!file.parents?.includes(folderId)) throw new Error(`doc ${docId} is not in the project folder`)
      const id = nextId()
      db.prepare(
        `INSERT INTO gdrive_items (id, project_id, doc_id, type, title, state, tags, created_at) VALUES (?, ?, ?, 'User Story', ?, 'Active', 'autobuild', ?)`,
      ).run(id, p.project_id, docId, file.name, now().toISOString())
      return tracker.ref(id)!
    },

    bumpRev(id) {
      touch(id)
      return item(id)?.rev ?? 0
    },

    async getWorkItem(id) {
      const row = item(id)
      if (!row) return null
      const file = await drive.getFile(row.doc_id)
      if (!file || file.trashed) return null
      if (file.name !== row.title) db.prepare('UPDATE gdrive_items SET title = ? WHERE id = ?').run(file.name, id)
      const fresh = item(id)!
      return toWorkItem(fresh, projectById(fresh.project_id), await readText(fresh))
    },

    async getWorkItems(ids) {
      // From sqlite only (titles, state, tags): used for lists, where exporting every doc is too slow.
      return ids
        .map((id) => item(id))
        .filter((r): r is ItemRow => !!r)
        .map((r) => toWorkItem(r, projectById(r.project_id)))
    },

    async getProject(nameOrId) {
      const p = projectBy(nameOrId)
      return p ? { id: p.project_id, name: p.name } : null
    },

    async queryIds(projectName, wiql) {
      const p = projectBy(projectName)
      if (!p) return []
      const rows = db.prepare("SELECT * FROM gdrive_items WHERE project_id = ? AND type = 'User Story' ORDER BY id DESC").all(p.project_id) as unknown as ItemRow[]
      // The WIQL the engine sends is simple; honour its state, title and tag conditions.
      const state = /\[System\.State\]\s*=\s*'([^']*)'/i.exec(wiql)?.[1]
      const title = /\[System\.Title\]\s*CONTAINS\s*'([^']*)'/i.exec(wiql)?.[1]?.toLowerCase()
      const tagCond = [...wiql.matchAll(/(NOT\s+)?\[System\.Tags\]\s*CONTAINS\s*'([^']*)'/gi)].map((m) => ({ not: !!m[1], tag: m[2]!.toLowerCase() }))
      return rows
        .filter((r) => !state || r.state.toLowerCase() === state.toLowerCase())
        .filter((r) => !title || r.title.toLowerCase().includes(title))
        .filter((r) => {
          const tags = tagsOf(r.tags).map((t) => t.toLowerCase())
          return tagCond.every((c) => tags.includes(c.tag) !== c.not)
        })
        .map((r) => r.id)
    },

    async getRevs(ids) {
      return ids
        .map((id) => item(id))
        .filter((r): r is ItemRow => !!r)
        .map((r) => ({ id: r.id, rev: r.rev }))
    },

    async setTags(id, tags) {
      db.prepare('UPDATE gdrive_items SET tags = ?, rev = rev + 1 WHERE id = ?').run(tags.join('; '), id)
    },

    async updateFields(id, fields) {
      const row = item(id)
      if (!row) throw new Error(`work item ${id} not found`)
      const set = (col: string, v: unknown) => db.prepare(`UPDATE gdrive_items SET ${col} = ? WHERE id = ?`).run(v === undefined || v === null ? null : String(v), id)
      if ('System.State' in fields) set('state', fields['System.State'])
      if ('System.Tags' in fields) set('tags', fields['System.Tags'])
      if ('System.AssignedTo' in fields) set('assigned_to', fields['System.AssignedTo'])
      if ('System.Title' in fields) {
        await drive.rename(row.doc_id, String(fields['System.Title']))
        set('title', fields['System.Title'])
      }
      const desc = fields['System.Description']
      const ac = fields['Microsoft.VSTS.Common.AcceptanceCriteria']
      if (desc !== undefined || ac !== undefined) {
        const current = await readText(row)
        await drive.replaceDoc(row.doc_id, docHtml(desc !== undefined ? String(desc) : current.description, ac !== undefined ? String(ac) : current.acceptanceCriteria))
      }
      touch(id)
    },

    async addComment(_projectName, id, html) {
      const row = item(id)
      if (!row) throw new Error(`work item ${id} not found`)
      await drive.addComment(row.doc_id, stripHtml(html).trim())
    },

    async createWorkItem(projectName, type, fields, parentId) {
      const p = projectBy(projectName)
      if (!p) throw new Error(`Google Drive project "${projectName}" not found`)
      const title = String(fields['System.Title'] ?? 'Untitled')
      const folder = type === 'Task' ? await tasksFolder(p) : p.folder_id
      const html = docHtml(String(fields['System.Description'] ?? ''), fields['Microsoft.VSTS.Common.AcceptanceCriteria'] as string | undefined)
      const file = await drive.createDoc(title, html, folder)
      const id = nextId()
      const relations = parentId ? [{ rel: 'System.LinkTypes.Hierarchy-Reverse', id: parentId }] : []
      db.prepare(
        `INSERT INTO gdrive_items (id, project_id, doc_id, type, title, state, tags, assigned_to, relations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        p.project_id,
        file.id,
        type,
        title,
        String(fields['System.State'] ?? 'New'),
        String(fields['System.Tags'] ?? ''),
        fields['System.AssignedTo'] ? String(fields['System.AssignedTo']) : null,
        JSON.stringify(relations),
        now().toISOString(),
      )
      if (parentId && item(parentId)) {
        const parent = item(parentId)!
        db.prepare('UPDATE gdrive_items SET relations = ? WHERE id = ?').run(
          JSON.stringify([...relationsOf(parent), { rel: 'System.LinkTypes.Hierarchy-Forward', id }]),
          parentId,
        )
      }
      if (type === 'User Story') opts.onStoryCreated?.(id, 1, p.project_id)
      return { id }
    },

    async addLink(id, rel, targetId) {
      const row = item(id)
      if (!row) throw new Error(`work item ${id} not found`)
      const rels = relationsOf(row)
      if (!rels.some((r) => r.rel === rel && r.id === targetId)) {
        db.prepare('UPDATE gdrive_items SET relations = ?, rev = rev + 1 WHERE id = ?').run(JSON.stringify([...rels, { rel, id: targetId }]), id)
      }
      // Keep the reverse link too, as ADO does.
      const reverse: Record<string, string> = {
        'System.LinkTypes.Dependency-Reverse': 'System.LinkTypes.Dependency-Forward',
        'System.LinkTypes.Dependency-Forward': 'System.LinkTypes.Dependency-Reverse',
      }
      const target = item(targetId)
      if (target && reverse[rel] && !relationsOf(target).some((r) => r.rel === reverse[rel] && r.id === id)) {
        db.prepare('UPDATE gdrive_items SET relations = ? WHERE id = ?').run(JSON.stringify([...relationsOf(target), { rel: reverse[rel], id }]), targetId)
      }
    },

    async missingIds(ids) {
      return ids.filter((id) => !item(id))
    },

    async listProjects() {
      return (db.prepare('SELECT project_id, name FROM gdrive_projects ORDER BY name').all() as { project_id: string; name: string }[]).map((p) => ({
        id: p.project_id,
        name: p.name,
      }))
    },

    async createProject(name): Promise<AdoProject> {
      if (projectBy(name)) throw new Error(`a Google Drive project named "${name}" already exists`)
      const folder = await drive.createFolder(name, opts.rootFolderId)
      const projectId = `${GDRIVE_PREFIX}${folder.id}`
      db.prepare('INSERT INTO gdrive_projects (project_id, name, folder_id, created_at) VALUES (?, ?, ?, ?)').run(projectId, name, folder.id, Date.now())
      return { id: projectId, name }
    },

    async deleteProject(id) {
      const p = projectById(id)
      if (!p) return
      await drive.trash(p.folder_id)
      db.prepare('DELETE FROM gdrive_items WHERE project_id = ?').run(id)
      db.prepare('DELETE FROM gdrive_projects WHERE project_id = ?').run(id)
    },

    // Drive has no service hooks; the MCP posts to /webhook after saving a doc.
    async createWorkItemHook() {},
  }
  return tracker
}
