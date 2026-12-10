import { TrackerError } from '../types.js'
import type { JiraApi, JiraProject } from './api.js'

// Jira spaces (projects) for create_project, when the engine's API token may not be a Jira
// admin. Only a Jira admin can create a space or register webhooks; anyone can create a
// team-managed space in the browser. So the engine checks, and when it can't do a step
// itself, create_project tells the calling Claude what to do in Jira (playbook jira-space)
// and is called again.
//
// Every space the agents use needs:
// - the token's account as a space Administrator (stories, labels, the marker below);
// - Labels on the create layout of each story/task/bug type (the autobuild tag and the
//   agents' status tags are labels);
// - the marker: space property `tonka.agentic`, saying which engine set it up and how far
//   create_project got. The engine database stays the source of truth; the marker shows in
//   Jira which spaces belong to the agents and lets create_project resume from any user.

export const MARKER_PROP = 'tonka.agentic'

export interface SpaceMarker {
  engine: string // the engine's public URL
  slug: string
  at: string // ISO, when it was marked
  repoUrl?: string | null // null = no repo wanted
  storyId?: number // the "Initialize" story
}

export interface SpaceRef {
  id: string // engine id: 'jira:<space id>'
  key: string
  name: string
}

export interface SpaceCheck {
  space: SpaceRef
  teamManaged: boolean
  // The token's account can browse, create and edit issues, and administer the space.
  tokenAdmin: boolean
  missingLabels: string[] // work types whose create layout lacks Labels
  marker: SpaceMarker | null
}

export interface JiraSpaces {
  // The account the API token belongs to (shown to the user, who adds it to spaces).
  account(): Promise<{ accountId: string; name: string; email: string }>
  // Global admin: can create spaces and register webhooks.
  isJiraAdmin(): Promise<boolean>
  // A space the token can see, by exact name, key or engine id.
  find(nameKeyOrId: string): Promise<SpaceRef | null>
  suggestKey(name: string): Promise<string>
  create(name: string, description: string): Promise<SpaceRef>
  check(key: string): Promise<SpaceCheck>
  // Tries to add the token's account as space Administrator. false: Jira refused.
  makeTokenAdmin(key: string): Promise<boolean>
  mark(key: string, m: SpaceMarker): Promise<void>
  unmark(key: string): Promise<void>
}

const PREFIX = 'jira:'
const ref = (p: JiraProject): SpaceRef => ({ id: `${PREFIX}${p.id}`, key: p.key, name: p.name })

// A space key for a name: initials (or the first letters), unique among `taken`.
export function suggestSpaceKey(name: string, taken: Set<string>): string {
  const stem = (name.toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('') || 'P').replace(/^[0-9]+/, '') || 'P'
  let key = (stem.length >= 2 ? stem : name.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'PRJ').slice(0, 10)
  for (let i = 2; taken.has(key); i++) key = `${key.replace(/\d+$/, '').slice(0, 8)}${i}`
  return key
}

export function createJiraSpaces(opts: {
  api: JiraApi
  email: string // JIRA_EMAIL: the token's account
  storyTypes?: string[]
  taskType?: string
}): JiraSpaces {
  const { api } = opts
  const checkedTypes = [...(opts.storyTypes?.length ? opts.storyTypes : ['Story']), opts.taskType ?? 'Task', 'Bug'].map((t) => t.toLowerCase())
  let admin: Promise<boolean> | null = null
  let me: Promise<{ accountId: string; name: string; email: string }> | null = null

  const account = () =>
    (me ??= api.myself().then((u) => ({ accountId: u.accountId, name: u.displayName ?? opts.email, email: u.emailAddress || opts.email })))

  async function find(q: string): Promise<SpaceRef | null> {
    const raw = q.startsWith(PREFIX) ? q.slice(PREFIX.length) : null
    const n = q.trim().toLowerCase()
    const list = await api.listProjects()
    const hit = list.find((p) => (raw !== null ? p.id === raw : p.name.toLowerCase() === n || p.key.toLowerCase() === n))
    if (hit) return ref(hit)
    // A key the project list doesn't show (paging, or just granted): ask for it directly.
    if (raw === null && /^[A-Z][A-Z0-9_]{1,9}$/i.test(q.trim())) {
      const s = await api.getSpace(q.trim().toUpperCase())
      if (s) return ref(s)
    }
    return null
  }

  return {
    account,
    isJiraAdmin: () =>
      (admin ??= api.myPermissions(['ADMINISTER']).then(
        (p) => p.ADMINISTER === true,
        () => false,
      )),
    find,
    async suggestKey(name) {
      return suggestSpaceKey(name, new Set((await api.listProjects()).map((p) => p.key)))
    },
    async create(name, description) {
      const key = await this.suggestKey(name)
      const p = await api.createProject({ key, name, description, leadAccountId: (await account()).accountId })
      return ref(p)
    },
    async check(key) {
      const s = await api.getSpace(key)
      if (!s) throw new TrackerError(`Jira space ${key} was not found, or the token's account cannot see it`, 404)
      const perms = await api.myPermissions(['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'ADMINISTER_PROJECTS'], s.key)
      const tokenAdmin = Object.values(perms).every(Boolean)
      const missingLabels: string[] = []
      for (const t of await api.issueTypes(s.key)) {
        if (t.subtask || !checkedTypes.includes(t.name.toLowerCase())) continue
        if (!(await api.createFields(s.key, t.id)).includes('labels')) missingLabels.push(t.name)
      }
      const marker = await api.getProperty<SpaceMarker>(s.key, MARKER_PROP).catch(() => null)
      return { space: ref(s), teamManaged: s.style !== 'classic', tokenAdmin, missingLabels, marker }
    },
    async makeTokenAdmin(key) {
      try {
        return await api.addToRole(key, /^administrators?$/i, (await account()).accountId)
      } catch (e) {
        if (e instanceof TrackerError && (e.status === 403 || e.status === 401 || e.status === 404)) return false
        throw e
      }
    },
    mark: (key, m) => api.setProperty(key, MARKER_PROP, m),
    unmark: (key) => api.deleteProperty(key, MARKER_PROP),
  }
}
