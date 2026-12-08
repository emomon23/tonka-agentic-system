// Azure DevOps REST (API 7.1). The call()/error handling is ported from
// ~/ado-story-monitor/src/ado.js, proven against a live org.

import { TrackerError } from '../tracker/types.js'

const API = 'api-version=7.1'

export class AdoError extends TrackerError {}

export interface WorkItemRelation {
  rel: string
  url: string
  attributes?: Record<string, unknown>
}

export interface WorkItem {
  id: number
  rev: number
  fields: Record<string, unknown>
  relations?: WorkItemRelation[]
}

// Link types used between stories. A "Predecessor" link on B pointing at A means
// B depends on A (A must ship first).
export const LINK = {
  parent: 'System.LinkTypes.Hierarchy-Reverse',
  child: 'System.LinkTypes.Hierarchy-Forward',
  predecessor: 'System.LinkTypes.Dependency-Reverse',
  successor: 'System.LinkTypes.Dependency-Forward',
} as const

// Ids of the work items `wi` links to with relation `rel`.
export function relatedIds(wi: WorkItem, rel: string): number[] {
  return (wi.relations ?? [])
    .filter((r) => r.rel === rel)
    .map((r) => Number(/\/workItems\/(\d+)$/i.exec(r.url)?.[1]))
    .filter((n) => Number.isInteger(n) && n > 0)
}

export interface AdoProject {
  id: string
  name: string
}

export interface AdoClient {
  getWorkItem(id: number): Promise<WorkItem | null>
  getProject(nameOrId: string): Promise<AdoProject | null>
  queryIds(projectName: string, wiql: string): Promise<number[]>
  getRevs(ids: number[]): Promise<{ id: number; rev: number }[]>
  setTags(id: number, tags: string[]): Promise<void>
  updateFields(id: number, fields: Record<string, unknown>): Promise<void>
  addComment(projectName: string, id: number, html: string): Promise<void>
  createWorkItem(projectName: string, type: string, fields: Record<string, unknown>, parentId?: number): Promise<{ id: number }>
  // Phase 5 (connector):
  listProjects(): Promise<AdoProject[]>
  // Deleted projects still in the recycle bin (kept 28 days; their names stay taken).
  listDeletedProjects?(): Promise<AdoProject[]>
  createProject(name: string, description: string, processName?: string): Promise<AdoProject>
  deleteProject(id: string): Promise<void>
  createWorkItemHook(projectId: string, eventType: 'workitem.created' | 'workitem.updated', url: string, headers: string): Promise<void>
  // Webhook checks (src/ado/hookcheck.ts): the project's service hooks, and ADO's own "Test"
  // (it posts a sample event to the URL and records what the URL answered).
  listWorkItemHooks?(projectId: string): Promise<{ id: string; eventType: string; url: string; status: string }[]>
  sendHookTest?(eventType: 'workitem.created' | 'workitem.updated', url: string, headers: string): Promise<{ id: number; subscriptionId: string }>
  hookNotification?(subscriptionId: string, id: number): Promise<{ status: string; result: string; response: string }>
  getWorkItems(ids: number[], fields: string[]): Promise<WorkItem[]>
  // Adds a link from `id` to `targetId` (e.g. LINK.predecessor).
  addLink(id: number, rel: string, targetId: number): Promise<void>
  // Which of these ids no longer exist (deleted in ADO, or no access).
  missingIds(ids: number[]): Promise<number[]>
}

type Fetch = typeof fetch

export function createAdoClient(opts: { org: string; pat: string; fetchImpl?: Fetch }): AdoClient {
  const org = encodeURIComponent(opts.org)
  const root = `https://dev.azure.com/${org}`
  const doFetch = opts.fetchImpl ?? fetch
  const auth = 'Basic ' + Buffer.from(':' + opts.pat).toString('base64')

  async function call<T>(url: string, init: { method?: string; body?: unknown; contentType?: string } = {}): Promise<T> {
    const method = init.method ?? 'GET'
    const res = await doFetch(url, {
      method,
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': init.contentType ?? 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: 'manual', // an expired/invalid PAT redirects to a sign-in page
    })
    const text = await res.text()
    if (res.status >= 300 || res.status === 203) {
      let msg = text.slice(0, 500)
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? msg
      } catch {
        /* not JSON */
      }
      // A bad PAT gets a sign-in page (HTML) back; its body is noise.
      if ([302, 203, 401].includes(res.status)) msg = 'authentication failed (PAT expired, wrong, or missing scope)'
      throw new AdoError(`ADO ${method} ${res.status}: ${msg}`, res.status)
    }
    if (text === '') return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new AdoError(`ADO returned non-JSON (status ${res.status}); check the PAT`, res.status)
    }
  }

  async function orNull<T>(p: Promise<T>): Promise<T | null> {
    try {
      return await p
    } catch (e) {
      if (e instanceof AdoError && e.status === 404) return null
      throw e
    }
  }

  return {
    // $expand=relations returns the fields too, plus parent/child and dependency links.
    getWorkItem: (id) => orNull(call<WorkItem>(`${root}/_apis/wit/workitems/${id}?$expand=relations&${API}`)),

    getProject: (nameOrId) =>
      orNull(call<AdoProject>(`${root}/_apis/projects/${encodeURIComponent(nameOrId)}?${API}`)).then((p) =>
        p ? { id: p.id, name: p.name } : null,
      ),

    async queryIds(projectName, wiql) {
      const data = await call<{ workItems?: { id: number }[] }>(
        `${root}/${encodeURIComponent(projectName)}/_apis/wit/wiql?${API}`,
        { method: 'POST', body: { query: wiql } },
      )
      return (data.workItems ?? []).map((w) => w.id)
    },

    async getRevs(ids) {
      const out: { id: number; rev: number }[] = []
      for (let i = 0; i < ids.length; i += 200) {
        const batch = ids.slice(i, i + 200)
        const data = await call<{ value: { id: number; rev: number }[] }>(
          `${root}/_apis/wit/workitems?ids=${batch.join(',')}&fields=System.Rev&${API}`,
        )
        out.push(...data.value.map((w) => ({ id: w.id, rev: w.rev })))
      }
      return out
    },

    // "replace", not "add": ADO merges an "add" on System.Tags into the existing tags, so
    // removals were silently ignored.
    async setTags(id, tags) {
      await call(`${root}/_apis/wit/workitems/${id}?${API}`, {
        method: 'PATCH',
        contentType: 'application/json-patch+json',
        body: [{ op: 'replace', path: '/fields/System.Tags', value: tags.join('; ') }],
      })
    },

    async updateFields(id, fields) {
      await call(`${root}/_apis/wit/workitems/${id}?${API}`, {
        method: 'PATCH',
        contentType: 'application/json-patch+json',
        body: Object.entries(fields).map(([k, value]) => ({ op: 'add', path: `/fields/${k}`, value })),
      })
    },

    async createWorkItem(projectName, type, fields, parentId) {
      const ops: unknown[] = Object.entries(fields).map(([k, value]) => ({ op: 'add', path: `/fields/${k}`, value }))
      if (parentId) {
        ops.push({
          op: 'add',
          path: '/relations/-',
          value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: `${root}/_apis/wit/workItems/${parentId}` },
        })
      }
      const wi = await call<{ id: number }>(`${root}/${encodeURIComponent(projectName)}/_apis/wit/workitems/$${encodeURIComponent(type)}?${API}`, {
        method: 'POST',
        contentType: 'application/json-patch+json',
        body: ops,
      })
      return { id: wi.id }
    },

    async listDeletedProjects() {
      const data = await call<{ value: AdoProject[] }>(`${root}/_apis/projects?stateFilter=deleted&$top=500&${API}`)
      return data.value.map((p) => ({ id: p.id, name: p.name }))
    },

    async listProjects() {
      const out: AdoProject[] = []
      let token: string | undefined
      do {
        const data = await call<{ value: AdoProject[]; continuationToken?: string }>(
          `${root}/_apis/projects?$top=500${token ? `&continuationToken=${encodeURIComponent(token)}` : ''}&${API}`,
        )
        out.push(...data.value.map((p) => ({ id: p.id, name: p.name })))
        token = data.continuationToken
      } while (token)
      return out
    },

    async createProject(name, description, processName = 'Agile') {
      const procs = await call<{ value: { id: string; name: string }[] }>(`${root}/_apis/process/processes?${API}`)
      const proc = procs.value.find((p) => p.name.toLowerCase() === processName.toLowerCase())
      if (!proc) throw new AdoError(`process "${processName}" not found`, 404)
      const op = await call<{ id: string; url: string }>(`${root}/_apis/projects?${API}`, {
        method: 'POST',
        body: { name, description, visibility: 'private', capabilities: { versioncontrol: { sourceControlType: 'Git' }, processTemplate: { templateTypeId: proc.id } } },
      })
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        const st = await call<{ status: string; detailedMessage?: string }>(op.url)
        if (st.status === 'succeeded') break
        if (st.status === 'failed' || st.status === 'cancelled') throw new AdoError(`project creation ${st.status}: ${st.detailedMessage ?? ''}`, 500)
      }
      const p = await call<AdoProject>(`${root}/_apis/projects/${encodeURIComponent(name)}?${API}`)
      return { id: p.id, name: p.name }
    },

    async deleteProject(id) {
      await call(`${root}/_apis/projects/${encodeURIComponent(id)}?${API}`, { method: 'DELETE' })
    },

    async createWorkItemHook(projectId, eventType, url, headers) {
      await call(`${root}/_apis/hooks/subscriptions?${API}`, {
        method: 'POST',
        body: {
          publisherId: 'tfs',
          eventType,
          resourceVersion: '1.0',
          consumerId: 'webHooks',
          consumerActionId: 'httpRequest',
          publisherInputs: { projectId },
          consumerInputs: { url, httpHeaders: headers, resourceDetailsToSend: 'all', messagesToSend: 'none', detailedMessagesToSend: 'none' },
        },
      })
    },

    async listWorkItemHooks(projectId) {
      const data = await call<{ value: { id: string; eventType: string; status: string; publisherInputs?: { projectId?: string }; consumerInputs?: { url?: string } }[] }>(
        `${root}/_apis/hooks/subscriptions?publisherId=tfs&consumerId=webHooks&${API}`,
      )
      return data.value
        .filter((s) => s.publisherInputs?.projectId === projectId)
        .map((s) => ({ id: s.id, eventType: s.eventType, url: s.consumerInputs?.url ?? '', status: s.status }))
    },

    async sendHookTest(eventType, url, headers) {
      const n = await call<{ id: number; subscriptionId: string }>(`${root}/_apis/hooks/testnotifications?${API}`, {
        method: 'POST',
        body: {
          details: {
            publisherId: 'tfs',
            eventType,
            consumerId: 'webHooks',
            consumerActionId: 'httpRequest',
            consumerInputs: { url, httpHeaders: headers, resourceDetailsToSend: 'all', messagesToSend: 'none', detailedMessagesToSend: 'none' },
          },
        },
      })
      return { id: n.id, subscriptionId: n.subscriptionId }
    },

    async hookNotification(subscriptionId, id) {
      const n = await call<{ status?: string; result?: string; details?: { response?: string } }>(
        `${root}/_apis/hooks/subscriptions/${subscriptionId}/notifications/${id}?${API}`,
      )
      return { status: n.status ?? '', result: n.result ?? '', response: n.details?.response ?? '' }
    },

    async getWorkItems(ids, fields) {
      const out: WorkItem[] = []
      for (let i = 0; i < ids.length; i += 200) {
        const batch = ids.slice(i, i + 200)
        const data = await call<{ value: (WorkItem | null)[] }>(
          `${root}/_apis/wit/workitems?ids=${batch.join(',')}&fields=${fields.map(encodeURIComponent).join(',')}&errorPolicy=omit&${API}`,
        )
        // Deleted items come back as nulls (or not at all) instead of failing the batch.
        out.push(...data.value.filter((w): w is WorkItem => !!w))
      }
      return out
    },

    async addLink(id, rel, targetId) {
      await call(`${root}/_apis/wit/workitems/${id}?${API}`, {
        method: 'PATCH',
        contentType: 'application/json-patch+json',
        body: [{ op: 'add', path: '/relations/-', value: { rel, url: `${root}/_apis/wit/workItems/${targetId}` } }],
      })
    },

    async missingIds(ids) {
      const out: number[] = []
      for (let i = 0; i < ids.length; i += 200) {
        const batch = ids.slice(i, i + 200)
        // errorPolicy=omit returns nulls for items that don't exist. Match by id, never by
        // position: the response order is not guaranteed to follow the request.
        const data = await call<{ value: (WorkItem | null)[] }>(
          `${root}/_apis/wit/workitems?ids=${batch.join(',')}&fields=System.Id&errorPolicy=omit&${API}`,
        )
        const found = new Set(data.value.filter((w): w is WorkItem => !!w && typeof w.id === 'number').map((w) => w.id))
        // An empty answer for a non-empty batch is suspicious (permissions, API change):
        // report nothing missing rather than wiping everything.
        if (found.size === 0) continue
        for (const id of batch) if (!found.has(id)) out.push(id)
      }
      return out
    },

    async addComment(projectName, id, html) {
      await call(`${root}/${encodeURIComponent(projectName)}/_apis/wit/workItems/${id}/comments?api-version=7.1-preview.4`, {
        method: 'POST',
        body: { text: html },
      })
    },
  }
}

// ---- field helpers -------------------------------------------------------

export function tagsOf(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(';')
    .map((t) => t.trim())
    .filter(Boolean)
}

export function hasTag(tags: string[], tag: string): boolean {
  const t = tag.toLowerCase()
  return tags.some((x) => x.toLowerCase() === t)
}

// System.AssignedTo comes back as an identity object; webhooks sometimes send a "Name <email>" string.
export function identityOf(value: unknown): { displayName?: string; uniqueName?: string } {
  if (value && typeof value === 'object') {
    const v = value as { displayName?: string; uniqueName?: string }
    return { displayName: v.displayName, uniqueName: v.uniqueName }
  }
  if (typeof value === 'string') {
    const m = /^(.*?)\s*<([^>]+)>$/.exec(value)
    return m ? { displayName: m[1], uniqueName: m[2] } : { displayName: value }
  }
  return {}
}

// Adds and removes tags relative to the work item's current tags.
export async function changeTags(ado: AdoClient, id: number, add: string[], remove: string[] = []): Promise<string[]> {
  const wi = await ado.getWorkItem(id)
  if (!wi) throw new AdoError(`work item ${id} not found`, 404)
  const lower = (t: string) => t.toLowerCase()
  const drop = new Set(remove.map(lower))
  const tags = tagsOf(wi.fields['System.Tags']).filter((t) => !drop.has(lower(t)))
  for (const t of add) if (!hasTag(tags, t)) tags.push(t)
  await ado.setTags(id, tags)
  return tags
}

export { escapeHtml } from '../util/html.js'
