import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import { escapeHtml } from '../util/html.js'
import { clientIp, loginCookie, page, SESSION_COOKIE, sessionCookie } from '../connector/http.js'
import { authorizeUrl, type Provider, type ProviderConfig } from '../connector/oidc.js'
import { ACCESS_LABEL, ACCESS_LEVELS, atLeast, noAccess, normEmail, PORTAL_CLIENT_ID, type Access, type ConnectorStore, type User } from '../connector/store.js'
import { accessPageHtml } from './access.js'
import { RunbookError, type Runbooks } from '../runbooks.js'
import { runbooksPageHtml } from './runbooks.js'
import { ToolError, type ConnectorTools, type Environments } from '../connector/tools.js'
import { ARCHITECT_ON, BUILD_ON, type ArchitectOn, type BuildOn } from '../project/triggers.js'
import type { Registry } from '../router/registry.js'
import type { PortalData, Scope } from './data.js'
import { portalHtml } from './page.js'
import { checkPasswordLogin, passwordForm, type PasswordLogin } from '../connector/password.js'
import { brand } from '../brand.js'
import type { TeamStatus } from '../team/server.js'
import { teamPageHtml } from './team.js'
import { linksSchema, type ProjectRepoSettings } from '../project/settings.js'
import { reportCsv } from './report.js'
import { agentDetail, agentsListHtml, assignSectionHtml, buildAgents, hireSectionHtml, type AgentSummary, type HireJob } from './agents.js'
import { agentDetailHtml, newAgentHtml, projectAgentsHtml, type EditView, type ProjectView } from './agentEditor.js'
import { createAgent, deleteSkill, EditError, readGlobal, readOverride, resetProjectRole, saveRole, saveSkill, type EditDeps } from '../agents/edit.js'
import { importSkill } from '../agents/skillImport.js'
import { baseConfig } from '../project/baseConfig.js'
import { GENERIC_ROLES } from '../agents/packs.js'
import { VISIBILITIES, type HostRunner, type Visibility } from '../hosting/client.js'
import type { MigrationProject, ProjectPlan } from '../agents/migrate.js'
import type { HireRequest, HireResult } from '../agents/hire.js'
import { hireName, PRIMARY } from '../agents/match.js'
import { projectForHost, safeNext, SITE_COOKIE, SITE_SESSION_TTL_MS, TICKET_PATH, visibilityOfRow, type SiteAccess } from '../hosting/siteAccess.js'

// The web portal at the site root: sign in with Google or Microsoft (same users and
// project access as the Claude connector), see every story's agents, timings, costs,
// errors and deploys, and stop, rerun or pause work.

export interface PortalDeps {
  // Runbooks (connector playbooks) the owner and admins manage on /runbooks.
  runbooks?: Runbooks
  store: ConnectorStore
  tools: ConnectorTools
  data: PortalData
  registry: Registry
  log: Logger
  baseUrl: string
  adoOrg: string
  providers: Partial<Record<Provider, ProviderConfig>>
  worker?: { setDraining: (on: boolean) => void; status: () => { slots: number; busy: number; draining: boolean } }
  // The owner's built-in password sign-in.
  password?: PasswordLogin
  // What is deployed where (staging, production) per project.
  environments?: (projectId: string) => Environments
  // The PR gate, kept in each project's repo (.agents/project.yaml merge.mode).
  projectRepo?: ProjectRepoSettings
  // Sites hosted on this machine (<slug>.<appsDomain>): who can see them.
  host?: Pick<HostRunner, 'setVisibility'>
  appsDomain?: string
  siteAccess?: SiteAccess
  // The Agents page: where packs are looked up, the built-in folder, and the model agents use.
  agents?: {
    dirs: string[]
    builtInDir: string
    model: string
    federatedDir?: string | null
    federated?: () => { repo: string | null; commit: string | null; syncedAt: string | null; error: string | null; enabled: boolean }
    // "Assign best agents" (src/agents/migrate.ts): plan the projects' specialists, and
    // commit one project's plan. Absent without a federated repo.
    assign?: { plan: (projects: MigrationProject[]) => ProjectPlan[]; apply: (plan: ProjectPlan, by: string) => Promise<string | null> }
    // "Hire an agent" (src/agents/hire.ts). Absent without a federated repo.
    hire?: (req: HireRequest) => Promise<HireResult>
    // Editing agents from the dashboard (src/agents/edit.ts). Absent without a federated repo.
    fed?: EditDeps['fed']
    // Fetching a skill from skills.sh / GitHub (tests pass a fake).
    importSkill?: typeof importSkill
  }
  // Team server only: the Team page (workers, leases, join codes, reassign).
  team?: {
    status: () => Promise<TeamStatus>
    joinCode: (note: string) => Promise<string>
    reassign: (story: string, toWorkerId: string) => Promise<boolean>
    remove: (workerId: string) => Promise<boolean>
  }
}

const cookieValue = (req: FastifyRequest, name: string): string | undefined => {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return undefined
}

// Remembers the private site a visitor was going to while they sign in.
const RETURN_COOKIE = 'tsa_return'

export function registerPortal(app: FastifyInstance, d: PortalDeps): void {
  const base = d.baseUrl.replace(/\/$/, '')
  const host = new URL(base).host
  const origins = new Set([base, `https://www.${host}`])
  const hits = new Map<string, { n: number; reset: number }>()
  const limited = (req: FastifyRequest): boolean => {
    const now = Date.now()
    const key = clientIp(req)
    const h = hits.get(key)
    if (!h || h.reset < now) {
      if (hits.size > 10_000) hits.clear()
      hits.set(key, { n: 1, reset: now + 60_000 })
      return false
    }
    return ++h.n > 600
  }

  // www → the bare domain, where the session cookie lives. On this machine, 127.0.0.1 and
  // localhost are the same place but different cookie sites: send people to the configured one
  // (sign-in cookies and the password form's origin check use it).
  const loopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/
  app.addHook('onRequest', async (req, reply) => {
    const h = String(req.headers.host ?? '').toLowerCase()
    if (h === `www.${host}`) return reply.redirect(`${base}${req.url}`, 301)
    const isPage = req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
    if (isPage && loopback.test(host) && loopback.test(h) && h !== host) {
      return reply.redirect(`${base}${req.url}`, 302)
    }
  })

  const signedIn = (req: FastifyRequest): User | undefined => {
    const token = cookieValue(req, SESSION_COOKIE)
    const email = token ? d.store.sessionEmail(token) : undefined
    return email ? d.store.activeUser(email) : undefined
  }
  const scopeOf = (u: User): Scope => ({ all: d.store.seesAllProjects(u), projectIds: new Set(d.store.grantedProjectIds(u.email)), client: u.role === 'client' })

  const html = (reply: FastifyReply, body: string, code = 200) =>
    reply
      .code(code)
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .header('X-Frame-Options', 'DENY')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'")
      .send(body)

  const signInPage = (message?: string) => {
    const buttons = (['google', 'microsoft'] as const)
      .filter((p) => d.providers[p])
      .map((p) => `<a class="btn" href="/login/${p}">Sign in with ${p === 'google' ? 'Google' : 'Microsoft'}</a>`)
      .join('') + (d.password ? passwordForm('/login/password') : '')
    return page(
      '' + brand.product + '',
      `<h1>${brand.product}</h1>${message ? `<p><b>${escapeHtml(message)}</b></p>` : ''}` +
        '<p>Builds and ships software from your stories. Sign in to see your projects and what the agents are doing. Access is by invitation only.</p>' +
        (buttons || '<p>No sign-in method is configured yet.</p>') +
        '<p style="margin:20px 0 0;font-size:14px">To use it from Claude, add <code>' +
        `${escapeHtml(base)}/claude</code> as a custom connector. <a href="/privacy">Privacy</a></p>`,
    )
  }

  app.get('/', async (req, reply) => {
    const u = signedIn(req)
    // Signed in on the way to a private site: back to it.
    const back = cookieValue(req, RETURN_COOKIE)
    if (u && back) {
      const [h, ...rest] = decodeURIComponent(back).split(' ')
      reply.header('Set-Cookie', `${RETURN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`)
      if (h) return reply.redirect(`/_site/login?host=${encodeURIComponent(h)}&next=${encodeURIComponent(rest.join(' '))}`, 302)
    }
    if (!u) {
      // Signed in, but removed since: say so instead of a bare sign-in page.
      const token = cookieValue(req, SESSION_COOKIE)
      const removed = !!token && !!d.store.sessionEmail(token)
      return html(reply, signInPage(removed ? noAccess() : undefined))
    }
    return html(reply, portalHtml())
  })

  app.get<{ Params: { provider: string } }>('/login/:provider', async (req, reply) => {
    if (limited(req)) return reply.code(429).send({ error: 'slow_down' })
    const provider = req.params.provider as Provider
    const cfg = d.providers[provider]
    if (!cfg) return reply.code(404).send({ error: 'not found' })
    const pending = d.store.createPending({ clientId: PORTAL_CLIENT_ID, redirectUri: '/', state: null, codeChallenge: '-' })
    return reply.header('Set-Cookie', loginCookie(pending.id)).redirect(authorizeUrl(provider, cfg, `${base}/oauth/callback/${provider}`, pending.id, pending.nonce))
  })

  app.post('/login/password', async (req, reply) => {
    if (limited(req)) return reply.code(429).send({ error: 'slow_down' })
    const origin = req.headers.origin
    if (origin && !origins.has(origin)) return reply.code(403).send({ error: 'forbidden' })
    const b = (req.body ?? {}) as Record<string, unknown>
    const email = await checkPasswordLogin(d.password, b.email, b.password)
    if (!email || !d.store.activeUser(email)) {
      d.store.audit(typeof b.email === 'string' ? b.email.slice(0, 200) : '?', 'login', null, 'refused: wrong password (portal)')
      return html(reply, signInPage('Wrong email or password.'), 401)
    }
    d.store.audit(email, 'login', null, 'ok via password (portal)')
    return reply.header('Set-Cookie', sessionCookie(d.store.createSession(email))).redirect('/', 303)
  })

  app.post('/logout', async (req, reply) => {
    const token = cookieValue(req, SESSION_COOKIE)
    if (token) d.store.endSession(token)
    return reply.header('Set-Cookie', sessionCookie('', 0)).redirect('/', 303)
  })

  // ---- JSON API ---------------------------------------------------------------------------
  const api = async (req: FastifyRequest, reply: FastifyReply): Promise<User | undefined> => {
    if (limited(req)) {
      reply.code(429).send({ error: 'Too many requests; wait a minute.' })
      return
    }
    const u = signedIn(req)
    if (!u) {
      reply.code(401).send({ error: 'Signed out. Reload the page to sign in again.' })
      return
    }
    reply.header('Cache-Control', 'no-store')
    if (req.method === 'POST') {
      // Cross-site forms can't send JSON without CORS, and Origin must be ours.
      const origin = req.headers.origin
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json') || (origin && !origins.has(origin))) {
        reply.code(403).send({ error: 'forbidden' })
        return
      }
    }
    return u
  }
  const act = async (reply: FastifyReply, fn: () => Promise<string | { message: string; redirect?: string }> | string) => {
    try {
      const out = await fn()
      return typeof out === 'string' ? { message: out } : out
    } catch (e) {
      if (e instanceof ToolError || e instanceof EditError) return reply.code(e instanceof EditError && /changed by someone else/.test(e.message) ? 409 : 400).send({ error: e.message })
      d.log.warn({ err: (e as Error).message }, 'portal action failed')
      return reply.code(500).send({ error: `That didn't work: ${(e as Error).message}` })
    }
  }
  const projectName = (id: string) => d.registry.get(id)?.name
  // A dashboard user who can see this project (the owner sees all).
  const mayView = (email: string, projectId: string) => {
    const u = d.store.activeUser(email)
    return !!u && d.store.hasProject(u.email, projectId)
  }
  // Owner, admins, the project's owner, and people granted read & write or full access
  // from the Access page change a project's settings. Read-only never does.
  const granted = (u: User, projectId: string) => (u.access || d.store.projectAccessRow(u.email, projectId) ? d.store.projectAccess(u.email, projectId) : null)
  const canEdit = (u: User, projectId: string) => {
    if (u.role === 'owner' || u.role === 'admin') return true
    if (u.role === 'client') return false
    const g = granted(u, projectId)
    if (g === 'read') return false
    return d.store.projectRole(u.email, projectId) === 'owner' || atLeast(g, 'write')
  }
  const canSetVisibility = (u: User, projectId: string) => u.role === 'owner' || u.role === 'admin' || (u.role !== 'client' && granted(u, projectId) === 'full')

  app.get('/api/state', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const scope = scopeOf(u)
    return {
      me: { email: u.email, role: u.role, accessLabel: u.role !== 'owner' && u.allProjects && u.access ? ACCESS_LABEL[u.access] : undefined },
      org: d.adoOrg,
      allPaused: d.data.allPaused(),
      workers: u.role === 'client' ? undefined : d.worker?.status(),
      team: !!d.team,
      agents: !!d.agents && u.role !== 'client',
      runbooks: !!d.runbooks,
      projects: d.data.projects(scope).map((p) => ({
        ...p,
        repoUrl: u.role === 'client' ? null : p.repoUrl,
        canEditTriggers: canEdit(u, p.id),
        access: d.store.projectAccess(u.email, p.id) ?? 'read',
        envs: u.role === 'client' ? undefined : d.environments?.(p.id),
      })),
      stories: d.data.stories(scope),
      now: Date.now(),
    }
  })

  // A story's page in its tracker (the dashboard's story links on Jira, GitHub Issues, ...).
  app.get<{ Params: { projectId: string; id: string } }>('/open/:projectId/:id', async (req, reply) => {
    const u = signedIn(req)
    if (!u) return reply.redirect('/', 303)
    const s = d.data.story(scopeOf(u), req.params.projectId, Number(req.params.id))
    const url = s ? await d.data.storyUrl(s.workItemId) : null
    if (!url) return html(reply, page('Not found', '<h1>Story not found</h1><p>It may have been deleted in the tracker. <a href="/">Back</a></p>'), 404)
    return reply.redirect(url, 302)
  })

  app.get<{ Params: { projectId: string; id: string } }>('/api/story/:projectId/:id', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const scope = scopeOf(u)
    const s = d.data.story(scope, req.params.projectId, Number(req.params.id))
    if (!s) return reply.code(404).send({ error: 'Story not found.' })
    return { story: s, events: scope.client || !s.workItemId ? [] : d.data.events(s.workItemId) }
  })

  app.post<{ Params: { projectId: string; id: string }; Body: { text?: unknown } }>('/api/story/:projectId/:id/retry', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const name = projectName(req.params.projectId)
    if (!name) return reply.code(404).send({ error: 'Unknown project.' })
    const text = typeof req.body?.text === 'string' ? req.body.text : undefined
    return act(reply, () => d.tools.updateAndRetry(u.email, name, Number(req.params.id), text))
  })

  app.post<{ Params: { projectId: string; id: string } }>('/api/story/:projectId/:id/stop', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const name = projectName(req.params.projectId)
    if (!name) return reply.code(404).send({ error: 'Unknown project.' })
    return act(reply, () => d.tools.stopStory(u.email, name, Number(req.params.id)))
  })

  app.post<{ Params: { projectId: string }; Body: { paused?: unknown } }>('/api/project/:projectId/pause', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const name = projectName(req.params.projectId)
    if (!name) return reply.code(404).send({ error: 'Unknown project.' })
    return act(reply, () => d.tools.pauseProject(u.email, name, req.body?.paused === true))
  })

  // Staging -> production (owner, admins, the project's owner; the tool checks).
  app.post<{ Params: { projectId: string }; Body: { sha?: unknown } }>('/api/project/:projectId/promote', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const name = projectName(req.params.projectId)
    if (!name) return reply.code(404).send({ error: 'Unknown project.' })
    const sha = typeof req.body?.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(req.body.sha) ? req.body.sha : undefined
    return act(reply, () => d.tools.promoteToProduction(u.email, name, sha))
  })

  // What starts the architect and the dev/QA agents (owner, admins, the project's owner).
  app.post<{ Params: { projectId: string }; Body: { architect?: unknown; assignee?: unknown; build?: unknown } }>(
    '/api/project/:projectId/triggers',
    async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      const name = projectName(req.params.projectId)
      if (!name) return reply.code(404).send({ error: 'Unknown project.' })
      const b = req.body ?? {}
      const architect = (ARCHITECT_ON as readonly string[]).includes(String(b.architect)) ? (b.architect as ArchitectOn) : undefined
      const build = (BUILD_ON as readonly string[]).includes(String(b.build)) ? (b.build as BuildOn) : undefined
      if (!architect || !build) return reply.code(400).send({ error: 'Choose both an architect trigger and a dev & QA trigger.' })
      const assignee = typeof b.assignee === 'string' ? b.assignee.slice(0, 200) : ''
      return act(reply, () => d.tools.setProjectTriggers(u.email, name, { architect, assignee, build }))
    },
  )

  // Project settings (⚙): the gates (architect, dev & QA, PR) and environment links.
  app.get<{ Params: { projectId: string } }>('/api/project/:projectId/settings', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const p = d.data.projects(scopeOf(u)).find((x) => x.id === req.params.projectId)
    if (!p) return reply.code(404).send({ error: 'Unknown project.' })
    if (!canEdit(u, p.id)) return reply.code(403).send({ error: "Only the owner, an admin or the project's owner can change its settings." })
    let mergeMode: 'pr' | 'auto' | null = null
    let mergeError: string | null = d.projectRepo ? null : 'Not available on this server.'
    if (d.projectRepo) {
      try {
        mergeMode = await d.projectRepo.mergeMode(p.id)
      } catch (e) {
        mergeError = (e as Error).message
      }
    }
    return {
      triggers: p.triggers,
      triggersText: p.triggersText,
      links: p.links,
      mergeMode,
      mergeError,
      visibility: p.visibility,
      hostedHere: p.hostedHere && !!d.host?.setVisibility,
      canSetVisibility: canSetVisibility(u, p.id),
    }
  })

  app.post<{ Params: { projectId: string }; Body: { architect?: unknown; assignee?: unknown; build?: unknown; mergeMode?: unknown; links?: unknown; visibility?: unknown } }>(
    '/api/project/:projectId/settings',
    async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      const name = projectName(req.params.projectId)
      if (!name) return reply.code(404).send({ error: 'Unknown project.' })
      if (!canEdit(u, req.params.projectId)) return reply.code(403).send({ error: "Only the owner, an admin or the project's owner can change its settings." })
      const b = req.body ?? {}
      const architect = (ARCHITECT_ON as readonly string[]).includes(String(b.architect)) ? (b.architect as ArchitectOn) : undefined
      const build = (BUILD_ON as readonly string[]).includes(String(b.build)) ? (b.build as BuildOn) : undefined
      if (!architect || !build) return reply.code(400).send({ error: 'Choose both an architect gate and a dev & QA gate.' })
      const mergeMode = b.mergeMode === 'pr' || b.mergeMode === 'auto' ? b.mergeMode : b.mergeMode === undefined || b.mergeMode === null ? undefined : 'bad'
      if (mergeMode === 'bad') return reply.code(400).send({ error: 'The PR gate is on (pr) or off (auto).' })
      let links: { name: string; url: string }[] | undefined
      if (b.links !== undefined) {
        const r = linksSchema.safeParse(b.links)
        if (!r.success) return reply.code(400).send({ error: r.error.issues[0]?.message ?? 'Check the environment links.' })
        links = r.data
      }
      if (mergeMode && !d.projectRepo) return reply.code(501).send({ error: 'The PR gate cannot be changed on this server.' })
      const row = d.registry.get(req.params.projectId)!
      let visibility: Visibility | undefined
      if (b.visibility !== undefined && b.visibility !== null && b.visibility !== visibilityOfRow(row)) {
        if (!(VISIBILITIES as readonly unknown[]).includes(b.visibility)) return reply.code(400).send({ error: 'The site is public, private or unpublished.' })
        if (!canSetVisibility(u, req.params.projectId)) return reply.code(403).send({ error: 'Only the owner, an admin or someone with full access can change who sees the site.' })
        if (!d.host?.setVisibility || !d.data.hostedHere(row.folder, row.slug)) {
          return reply.code(400).send({ error: `${name}'s site isn't hosted on this machine, so who can see it is set where it is hosted.` })
        }
        visibility = b.visibility as Visibility
      }
      const assignee = typeof b.assignee === 'string' ? b.assignee.slice(0, 200) : ''
      return act(reply, async () => {
        const out = [await d.tools.setProjectTriggers(u.email, name, { architect, assignee, build })]
        if (links) {
          d.registry.update(req.params.projectId, { links: links.length ? JSON.stringify(links) : null })
          d.store.audit(u.email, 'set_project_links', name, links.map((l) => `${l.name}=${l.url}`).join(' ').slice(0, 500) || 'none')
          out.push(links.length ? `Environments: ${links.map((l) => l.name).join(', ')}.` : 'No environment links.')
        }
        if (visibility) {
          const r = await d.host!.setVisibility!(row.slug, visibility)
          d.registry.update(req.params.projectId, { visibility: visibility === 'public' ? null : visibility })
          d.store.audit(u.email, 'set_site_visibility', name, visibility)
          out.push(
            visibility === 'public'
              ? 'Site: public, anyone can open it.'
              : visibility === 'private'
                ? 'Site: private, only people signed in to the dashboard with access to this project can open it.'
                : 'Site: unpublished, nobody can open it (404); the app keeps running.',
          )
          if (!r.instances.length) out.push('(The app is not running right now; the setting applies when it is next deployed.)')
        }
        if (mergeMode) {
          try {
            out.push(await d.projectRepo!.setMergeMode(req.params.projectId, mergeMode, u.email))
            d.store.audit(u.email, 'set_pr_gate', name, mergeMode)
          } catch (e) {
            throw new ToolError(`${out.join(' ')} The PR gate was not changed: ${(e as Error).message}`)
          }
        }
        return out.join(' ')
      })
    },
  )

  // ---- Access page (owner only): who can use the dashboard, where, at what level -------
  const allProjects = () => d.data.projects({ all: true, projectIds: new Set(), client: false }).map((p) => ({ id: p.id, name: p.name }))
  app.get('/access', async (req, reply) => {
    const u = signedIn(req)
    if (!u) return reply.redirect('/', 302)
    if (u.role !== 'owner') return html(reply, page('Access', '<p>Only the owner can manage access. <a href="/">Back to the dashboard</a></p>'), 403)
    return html(reply, accessPageHtml(brand.product, d.store.accessList(), allProjects()))
  })
  const ownerApi = async (req: FastifyRequest, reply: FastifyReply) => {
    const u = await api(req, reply)
    if (!u) return
    if (u.role !== 'owner') {
      reply.code(403).send({ error: 'Only the owner can give or remove access.' })
      return
    }
    return u
  }
  const targetOf = (v: unknown): string | null => {
    const t = typeof v === 'string' ? normEmail(v) : ''
    return /^[^\s@<>"']{1,100}@[^\s@<>"']{1,150}\.[a-z]{2,}$/i.test(t) ? t : null
  }
  app.post<{ Body: { email?: unknown; scope?: unknown; projects?: unknown; access?: unknown } }>('/api/access/grant', async (req, reply) => {
    const u = await ownerApi(req, reply)
    if (!u) return
    const b = req.body ?? {}
    const t = targetOf(b.email)
    if (!t) return reply.code(400).send({ error: 'Enter an email address, like name@example.com.' })
    if (d.store.getUser(t)?.role === 'owner') return reply.code(400).send({ error: 'That is the owner, who already has everything.' })
    const access = b.access === null ? null : (ACCESS_LEVELS as readonly unknown[]).includes(b.access) ? (b.access as Access) : undefined
    if (access === undefined) return reply.code(400).send({ error: 'Choose full access, read & write, or read-only.' })
    if (b.scope === 'all') {
      d.store.setDashboardAccess(t, access, u.email)
      d.store.audit(u.email, 'grant_access', null, `${t}: whole dashboard ${access ?? 'removed'}`)
      return { message: access ? `${t} now has ${ACCESS_LABEL[access].toLowerCase()} to the whole dashboard.` : `${t} no longer has whole-dashboard access.` }
    }
    if (b.scope !== 'projects' || !access) return reply.code(400).send({ error: 'Choose the whole dashboard or some projects.' })
    const known = new Map(allProjects().map((p) => [p.id, p.name]))
    const ids = Array.isArray(b.projects) ? [...new Set(b.projects.filter((x): x is string => typeof x === 'string' && known.has(x)))] : []
    if (!ids.length) return reply.code(400).send({ error: 'Tick at least one project, or choose the whole dashboard.' })
    for (const id of ids) {
      d.store.grantAccess(t, id, access, u.email)
      d.store.audit(u.email, 'grant_access', known.get(id)!, `${t}: ${access}`)
    }
    return { message: `${t} now has ${ACCESS_LABEL[access].toLowerCase()} to ${ids.map((id) => known.get(id)).join(', ')}.` }
  })
  app.post<{ Body: { email?: unknown; projectId?: unknown } }>('/api/access/revoke', async (req, reply) => {
    const u = await ownerApi(req, reply)
    if (!u) return
    const t = targetOf(req.body?.email)
    const id = typeof req.body?.projectId === 'string' ? req.body.projectId : ''
    if (!t || !id) return reply.code(400).send({ error: 'Choose a person and a project.' })
    const name = projectName(id) ?? id
    if (!d.store.revoke(t, id)) return { message: `${t} had no access to ${name}.` }
    d.store.audit(u.email, 'revoke_access', name, t)
    return { message: `${t} no longer has access to ${name}.` }
  })
  app.post<{ Body: { email?: unknown } }>('/api/access/remove', async (req, reply) => {
    const u = await ownerApi(req, reply)
    if (!u) return
    const t = targetOf(req.body?.email)
    if (!t || !d.store.activeUser(t)) return reply.code(400).send({ error: 'No such person.' })
    if (d.store.getUser(t)!.role === 'owner') return reply.code(400).send({ error: 'The owner cannot be removed.' })
    d.store.removeUser(t)
    d.store.audit(u.email, 'remove_access', null, t)
    return { message: `${t} can no longer sign in to the dashboard or use the connector.` }
  })

  // ---- Runbooks (connector playbooks): owner and admins ------------------------------------
  const runbooks = d.runbooks
  if (runbooks) {
    const staff = (u: User) => u.role === 'owner' || u.role === 'admin'
    app.get('/runbooks', async (req, reply) => {
      const u = signedIn(req)
      if (!u) return reply.redirect('/', 302)
      if (!staff(u)) return html(reply, page('Runbooks', '<p>Only the owner and admins manage runbooks. <a href="/">Back to the dashboard</a></p>'), 403)
      return html(reply, runbooksPageHtml(brand.product, { ...runbooks.list(), canEdit: true }))
    })
    const staffApi = async (req: FastifyRequest, reply: FastifyReply) => {
      const u = await api(req, reply)
      if (!u) return
      if (!staff(u)) {
        reply.code(403).send({ error: 'Only the owner and admins manage runbooks.' })
        return
      }
      return u
    }
    const rbAct = (reply: FastifyReply, fn: () => { message: string; redirect?: string }) => {
      try {
        return fn()
      } catch (err) {
        if (err instanceof RunbookError) return reply.code(/changed by someone else/.test(err.message) ? 409 : 400).send({ error: err.message })
        throw err
      }
    }
    const str = (v: unknown, max = 200_000) => (typeof v === 'string' ? v.slice(0, max) : '')
    app.post<{ Body: Record<string, unknown> }>('/api/runbooks', async (req, reply) => {
      const u = await staffApi(req, reply)
      if (!u) return
      const b = req.body ?? {}
      return rbAct(reply, () => {
        const { runbook, created } = runbooks.save(
          {
            name: str(b.name, 100),
            title: str(b.title, 500),
            description: str(b.description, 2000),
            roles: Array.isArray(b.roles) ? b.roles.filter((x): x is string => typeof x === 'string') : [],
            triggers: str(b.triggers, 20_000).split('\n'),
            body: str(b.body),
          },
          str(b.baseHash, 40),
        )
        d.store.audit(u.email, created ? 'create_runbook' : 'edit_runbook', null, runbook.name)
        return { message: `${created ? 'Created' : 'Saved'} ${runbook.name}. Claude can use it now.`, redirect: `/runbooks#rb-${runbook.name}` }
      })
    })
    app.post<{ Body: Record<string, unknown> }>('/api/runbooks/delete', async (req, reply) => {
      const u = await staffApi(req, reply)
      if (!u) return
      const name = str(req.body?.name, 100)
      return rbAct(reply, () => {
        const r = runbooks.remove(name, str(req.body?.baseHash, 40))
        d.store.audit(u.email, r === 'reset' ? 'reset_runbook' : 'delete_runbook', null, name)
        return {
          message: r === 'reset' ? `${name} is back to the built-in version.` : r === 'hidden' ? `Deleted the built-in ${name}; you can restore it below.` : `Deleted ${name}.`,
          redirect: '/runbooks',
        }
      })
    })
    app.post<{ Body: Record<string, unknown> }>('/api/runbooks/restore', async (req, reply) => {
      const u = await staffApi(req, reply)
      if (!u) return
      const name = str(req.body?.name, 100)
      return rbAct(reply, () => {
        runbooks.restore(name)
        d.store.audit(u.email, 'restore_runbook', null, name)
        return { message: `Restored ${name}.`, redirect: '/runbooks' }
      })
    })
  }

  // ---- private sites (forwardAuth from Traefik; see src/hosting/siteAccess.ts) -----------
  const siteAccess = d.siteAccess
  if (siteAccess) {
    // Sites are served like the dashboard: https behind the tunnel (http only for a local http base).
    const siteScheme = new URL(base).protocol
    const notFound = (reply: FastifyReply) => reply.code(404).type('text/plain').send('404 page not found')
    // Traefik asks on every request to a private site: 2xx lets it through; anything else
    // is sent back to the visitor as is (sign-in redirect, 404, or the cookie hand-over).
    app.get('/_site/auth', async (req, reply) => {
      // Only Traefik's internal call (Host: agents:3000; it copies the visitor's other
      // headers), never through the dashboard's public address.
      const via = String(req.headers.host ?? '').toLowerCase()
      if (via === host || via === `www.${host}`) return notFound(reply)
      const site = String(req.headers['x-forwarded-host'] ?? '').toLowerCase().split(',')[0]!.trim()
      const uri = String(req.headers['x-forwarded-uri'] ?? '/')
      const p = projectForHost(d.registry, site, d.appsDomain)
      if (!p) return notFound(reply)
      const v = visibilityOfRow(p)
      if (v === 'public') return reply.code(204).send()
      if (v === 'unpublished') return notFound(reply)
      const url = new URL(uri, 'http://site')
      if (url.pathname === TICKET_PATH) {
        const t = siteAccess.redeemTicket(url.searchParams.get('ticket') ?? '', site)
        if (!t || !mayView(t.email, p.ado_project_id)) return reply.code(403).type('text/plain').send('This link has expired. Open the site again to sign in.')
        const cookie = `${SITE_COOKIE}=${siteAccess.createSession(site, t.email)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SITE_SESSION_TTL_MS / 1000}`
        // Absolute: Traefik resolves a relative Location against the auth address (agents:3000).
        return reply.header('Set-Cookie', cookie).header('Cache-Control', 'no-store').redirect(`${siteScheme}//${site}${t.next}`, 302)
      }
      const st = cookieValue(req, SITE_COOKIE)
      const email = st ? siteAccess.sessionEmail(st, site) : null
      if (email && mayView(email, p.ado_project_id)) return reply.code(200).send()
      return reply.header('Cache-Control', 'no-store').redirect(`${base}/_site/login?host=${encodeURIComponent(site)}&next=${encodeURIComponent(safeNext(uri))}`, 302)
    })

    // On the dashboard: sign in if needed, check access, then hand the site a ticket.
    app.get<{ Querystring: { host?: string; next?: string } }>('/_site/login', async (req, reply) => {
      const host = String(req.query.host ?? '').toLowerCase()
      const next = safeNext(req.query.next)
      const p = projectForHost(d.registry, host, d.appsDomain)
      if (!p || visibilityOfRow(p) !== 'private') return html(reply, signInPage('That site is not available.'), 404)
      const u = signedIn(req)
      if (!u) {
        const back = encodeURIComponent(`${host} ${next}`)
        return reply.header('Set-Cookie', `${RETURN_COOKIE}=${back}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`).redirect('/', 302)
      }
      if (!mayView(u.email, p.ado_project_id)) {
        return html(reply, signInPage(`${u.email} has no access to ${p.name}. Ask the owner to grant it.`), 403)
      }
      d.store.audit(u.email, 'site_login', p.name, host)
      return reply.redirect(`${siteScheme}//${host}${TICKET_PATH}?ticket=${siteAccess.issueTicket(host, u.email, next)}`, 302)
    })
  }

  // Reporting: one row per story with its numbers (owner and admins).
  // Agents: every agent pack, its status, version, skills and a report of its runs.
  // Not for clients: role prompts and skills are the team's own.
  if (d.agents) {
    const agentsCfg = d.agents
    const agentsFor = (u: User) => {
      const scope = scopeOf(u)
      const projects = d.registry
        .list()
        .filter((p) => scope.all || scope.projectIds.has(p.ado_project_id))
        .map((p) => ({ id: p.ado_project_id, name: p.name, slug: p.slug, folder: p.folder }))
      const runs = d.data.stories(scope, 5000).map((s) => ({ projectId: s.projectId, project: s.project, workItemId: s.workItemId, title: s.title, kind: s.kind, steps: s.steps }))
      return buildAgents({ dirs: agentsCfg.dirs, builtInDir: agentsCfg.builtInDir, federatedDir: agentsCfg.federatedDir, model: agentsCfg.model, projects, runs })
    }
    const hireJobs: HireJob[] = []
    const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
    // What the agent page can show and edit for this user.
    const editView = (u: User, a: AgentSummary): EditView => {
      const fedDir = agentsCfg.federatedDir ?? null
      const global = fedDir ? readGlobal(fedDir, a.name) : null
      const empty = { role: null, roleHash: '', append: null, skills: [], removeSkills: [] }
      const projects: ProjectView[] = a.uses.map((x) => {
        const row = d.registry.get(x.projectId)
        return { projectId: x.projectId, name: x.project, slug: row?.slug ?? '', tiers: x.tiers, override: fedDir && row ? readOverride(fedDir, row.slug, a.name) : empty, repoSkills: x.skills }
      })
      return { canEdit: isAdmin(u) && !!agentsCfg.fed, global, projects, readOnlyReason: fedDir ? 'This agent is not in the federated repo (it is built into the engine), so it can only be read here.' : 'Editing agents needs the federated agents repo.' }
    }
    const activeProjects = (): MigrationProject[] =>
      d.registry
        .list()
        .filter((p) => p.status === 'active')
        .map((p) => ({ ado_project_id: p.ado_project_id, name: p.name, slug: p.slug, folder: p.folder }))
    const agentsUser = (req: FastifyRequest, reply: FastifyReply): User | undefined => {
      const u = signedIn(req)
      if (!u) {
        reply.redirect('/', 302)
        return
      }
      if (u.role === 'client') {
        reply.code(404).send({ error: 'Not found' })
        return
      }
      return u
    }
    app.get('/agents', async (req, reply) => {
      const u = agentsUser(req, reply)
      if (!u) return reply
      const fs = agentsCfg.federated?.()
      let extra = ''
      const list = agentsFor(u)
      if (agentsCfg.hire && (u.role === 'owner' || u.role === 'admin')) extra += hireSectionHtml(PRIMARY, list, hireJobs)
      if (agentsCfg.assign && (u.role === 'owner' || u.role === 'admin')) {
        try {
          extra += assignSectionHtml(agentsCfg.assign.plan(activeProjects()))
        } catch (e) {
          extra += `<section><h2>Assign best agents</h2><p class="mute">Could not plan: ${escapeHtml((e as Error).message)}</p></section>`
        }
      }
      return html(reply, agentsListHtml(brand.product, list, fs?.enabled ? fs : null, extra))
    })
    app.post<{ Body: { role?: unknown; framework?: unknown } }>('/api/agents/hire', async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can hire agents.' })
      if (!agentsCfg.hire) return reply.code(501).send({ error: 'Hiring needs the federated agents repo.' })
      const role = String(req.body?.role ?? '')
      const framework = String(req.body?.framework ?? '')
      if (!PRIMARY[role]?.includes(framework)) return reply.code(400).send({ error: 'Choose a role and one of its frameworks.' })
      const name = hireName(role, framework)
      if (agentsFor(u).some((a) => a.name === name)) return reply.code(409).send({ error: `${name} already exists.` })
      if (hireJobs.some((j) => j.name === name && j.status === 'running')) return reply.code(409).send({ error: `${name} is being hired already.` })
      const job: HireJob = { name, role, framework, startedAt: new Date().toISOString(), status: 'running', message: 'The recruiter is writing it.' }
      hireJobs.unshift(job)
      hireJobs.splice(10)
      d.store.audit(u.email, 'hire_agent', null, `${name} started`)
      void agentsCfg
        .hire({ role, framework, tags: [framework] })
        .then((h) => {
          job.status = 'done'
          job.message = h.existing ? `${name} already existed; nothing was hired.` : `Hired, active now. Cost $${h.costUsd.toFixed(2)}; commit ${h.commit?.slice(0, 7) ?? '?'}.`
          d.store.audit(u.email, 'hire_agent', null, `${name} ${h.existing ? 'existed' : `hired ${h.commit?.slice(0, 8) ?? ''}`}`)
        })
        .catch((e: Error) => {
          job.status = 'failed'
          job.message = e.message.slice(0, 500)
          d.store.audit(u.email, 'hire_agent', null, `${name} failed: ${e.message}`.slice(0, 500))
        })
        .finally(() => (job.finishedAt = new Date().toISOString()))
      return { message: `Hiring ${name}. This takes a few minutes; the page updates when it's done.` }
    })
    app.get('/api/agents/hires', async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can see hires.' })
      return { hires: hireJobs }
    })
    app.post<{ Body: { projectId?: unknown } }>('/api/agents/assign', async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can assign agents.' })
      if (!agentsCfg.assign) return reply.code(501).send({ error: 'Assigning agents needs the federated agents repo.' })
      const p = activeProjects().find((x) => x.ado_project_id === req.body?.projectId)
      if (!p) return reply.code(404).send({ error: 'Unknown project.' })
      return act(reply, async () => {
        const [plan] = agentsCfg.assign!.plan([p])
        if (!plan || plan.error) throw new ToolError(`${p.name}: ${plan?.error ?? 'nothing to plan'}`)
        if (!plan.changes.length) return `${p.name}: every tier already has its best agent.`
        const sha = await agentsCfg.assign!.apply(plan, u.role === 'owner' ? 'the owner' : 'an admin')
        const what = plan.changes.map((c) => `${c.tier}: ${c.from} → ${c.to}`).join(', ')
        d.store.audit(u.email, 'assign_agents', p.name, `${what}${sha ? ` (${sha.slice(0, 8)})` : ''}`.slice(0, 500))
        return `${p.name}: ${what}. Committed ${sha ? sha.slice(0, 8) : '(no change)'}; stories use them from the next run.`
      })
    })
    app.get<{ Params: { name: string } }>('/agents/:name', async (req, reply) => {
      const u = agentsUser(req, reply)
      if (!u) return reply
      const a = agentDetail(agentsFor(u), agentsCfg.dirs, req.params.name)
      if (!a) return reply.code(404).type('text/html').send('<p>No such agent. <a href="/agents">Agents</a></p>')
      return html(reply, agentDetailHtml(brand.product, a, editView(u, a)))
    })
    app.get('/agents/new', async (req, reply) => {
      const u = agentsUser(req, reply)
      if (!u) return reply
      const fedDir = agentsCfg.federatedDir
      const templates = fedDir
        ? agentsFor(u)
            .filter((a) => a.name !== 'recruiter')
            .map((a) => {
              const g = readGlobal(fedDir, a.name)
              return g?.role ? { name: a.name, role: a.role, frameworks: a.frameworks, rolePrompt: g.role.text, skills: g.skills.map((s) => ({ name: s.name, text: s.text })) } : null
            })
            .filter((t): t is NonNullable<typeof t> => !!t)
        : []
      return html(
        reply,
        newAgentHtml(brand.product, {
          roles: [...GENERIC_ROLES],
          templates,
          canEdit: isAdmin(u) && !!agentsCfg.fed,
          readOnlyReason: !agentsCfg.fed ? 'Hiring needs the federated agents repo (FEDERATED_AGENTS_REPO).' : undefined,
        }),
      )
    })
    app.get<{ Params: { projectId: string } }>('/agents/projects/:projectId', async (req, reply) => {
      const u = agentsUser(req, reply)
      if (!u) return reply
      const scope = scopeOf(u)
      const row = d.registry.get(req.params.projectId)
      if (!row || !(scope.all || scope.projectIds.has(row.ado_project_id))) return reply.code(404).type('text/html').send('<p>No such project. <a href="/agents">Agents</a></p>')
      const config = baseConfig(row.folder)
      const list = agentsFor(u)
      const order = [...new Set((config?.tiers ?? []).map((t) => t.agent))]
      const assigned = list
        .filter((a) => a.uses.some((x) => x.projectId === row.ado_project_id))
        .sort((x, y) => (order.indexOf(x.name) + 1 || 99) - (order.indexOf(y.name) + 1 || 99) || x.name.localeCompare(y.name))
      const agents = assigned.map((a) => {
        const v = editView(u, a)
        return { agent: a, global: v.global, view: v.projects.find((p) => p.projectId === row.ado_project_id)! }
      })
      return html(reply, projectAgentsHtml(brand.product, { name: row.name }, agents, isAdmin(u) && !!agentsCfg.fed))
    })

    // ---- editing (owner and admins; each change is one commit to the federated repo) ----
    const who = (u: User) => ({ by: u.role === 'owner' ? 'the owner' : 'an admin' })
    const editor = async (req: FastifyRequest, reply: FastifyReply): Promise<User | undefined> => {
      const u = await api(req, reply)
      if (!u) return
      if (!isAdmin(u)) {
        reply.code(403).send({ error: 'Only the owner or an admin can change agents.' })
        return
      }
      if (!agentsCfg.fed) {
        reply.code(501).send({ error: 'Editing agents needs the federated agents repo.' })
        return
      }
      return u
    }
    // The project a change is for (absent = the global definition).
    const projectOf = (id: unknown): { slug: string; name: string } | undefined | null => {
      if (id === undefined || id === null || id === '') return undefined
      const row = d.registry.get(String(id))
      return row ? { slug: row.slug, name: row.name } : null
    }
    const str = (v: unknown, max = 100_000) => (typeof v === 'string' ? v.slice(0, max) : '')
    const list = (v: unknown) => (typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v.map(String) : []).map((s) => s.trim()).filter(Boolean)
    const done = (what: string, sha: string) => `${what}. Committed ${sha.slice(0, 8)}; agents use it from their next run.`

    app.post<{ Body: Record<string, unknown> }>('/api/agents/new', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      const b = req.body ?? {}
      const name = str(b.name, 80).trim()
      if (name === 'new' || name === 'projects') return reply.code(400).send({ error: `${name} can't be an agent's name.` })
      const skills = Array.isArray(b.skills) ? (b.skills as Record<string, unknown>[]).slice(0, 30).map((s) => ({ name: str(s?.name, 80).trim(), text: str(s?.text), source: str(s?.source, 500) || undefined })) : []
      return act(reply, async () => {
        const sha = await createAgent(
          { fed: agentsCfg.fed! },
          { name, role: str(b.role, 80).trim(), description: str(b.description, 300), frameworks: list(b.frameworks), traits: list(b.traits), rolePrompt: str(b.rolePrompt), skills, clonedFrom: str(b.clonedFrom, 80) || undefined },
          who(u),
        )
        d.store.audit(u.email, 'create_agent', null, `${name} ${sha.slice(0, 8)}`)
        return { message: done(`Hired ${name}`, sha), redirect: `/agents/${encodeURIComponent(name)}` }
      })
    })
    app.post<{ Params: { name: string }; Body: Record<string, unknown> }>('/api/agents/:name/role', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      const project = projectOf(req.body?.projectId)
      if (project === null) return reply.code(404).send({ error: 'Unknown project.' })
      return act(reply, async () => {
        const sha = await saveRole({ fed: agentsCfg.fed! }, { agent: req.params.name, project }, str(req.body?.text), str(req.body?.baseHash, 40), who(u))
        d.store.audit(u.email, 'edit_agent_role', project?.name ?? null, `${req.params.name} ${sha.slice(0, 8)}`)
        return done(`Saved ${req.params.name}'s role${project ? ` for ${project.name}` : ''}`, sha)
      })
    })
    app.post<{ Params: { name: string }; Body: Record<string, unknown> }>('/api/agents/:name/role/reset', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      const project = projectOf(req.body?.projectId)
      if (!project) return reply.code(404).send({ error: 'Unknown project.' })
      return act(reply, async () => {
        const sha = await resetProjectRole({ fed: agentsCfg.fed! }, { agent: req.params.name, project }, str(req.body?.baseHash, 40), who(u))
        d.store.audit(u.email, 'reset_agent_role', project.name, `${req.params.name} ${sha.slice(0, 8)}`)
        return done(`${project.name} uses the global ${req.params.name} role again`, sha)
      })
    })
    app.post<{ Params: { name: string }; Body: Record<string, unknown> }>('/api/agents/:name/skills', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      const project = projectOf(req.body?.projectId)
      if (project === null) return reply.code(404).send({ error: 'Unknown project.' })
      const skill = str(req.body?.skill, 80).trim()
      const baseHash = str(req.body?.baseHash, 40)
      return act(reply, async () => {
        const sha = await saveSkill({ fed: agentsCfg.fed! }, { agent: req.params.name, project }, skill, str(req.body?.text), baseHash, who(u), str(req.body?.source, 500) || undefined)
        d.store.audit(u.email, baseHash ? 'edit_agent_skill' : 'add_agent_skill', project?.name ?? null, `${req.params.name}/${skill} ${sha.slice(0, 8)}`)
        return done(`${baseHash ? 'Saved' : 'Added'} ${skill}${project ? ` for ${project.name}` : ''}`, sha)
      })
    })
    app.post<{ Params: { name: string }; Body: Record<string, unknown> }>('/api/agents/:name/skills/delete', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      const project = projectOf(req.body?.projectId)
      if (project === null) return reply.code(404).send({ error: 'Unknown project.' })
      const skill = str(req.body?.skill, 80).trim()
      return act(reply, async () => {
        const sha = await deleteSkill({ fed: agentsCfg.fed! }, { agent: req.params.name, project }, skill, str(req.body?.baseHash, 40), who(u))
        d.store.audit(u.email, 'remove_agent_skill', project?.name ?? null, `${req.params.name}/${skill} ${sha.slice(0, 8)}`)
        return done(`Removed ${skill}${project ? ` from ${project.name}` : ''}`, sha)
      })
    })
    app.post<{ Body: { url?: unknown } }>('/api/skill-import', async (req, reply) => {
      const u = await editor(req, reply)
      if (!u) return
      try {
        return await (agentsCfg.importSkill ?? importSkill)(str(req.body?.url, 500))
      } catch (e) {
        if (e instanceof EditError) return reply.code(400).send({ error: e.message })
        return reply.code(502).send({ error: `Could not fetch that skill: ${(e as Error).message}` })
      }
    })
    app.get('/api/agents', async (req, reply) => {
      const u = await api(req, reply)
      if (!u) return
      if (u.role === 'client') return reply.code(404).send({ error: 'Not found' })
      return { agents: agentsFor(u).map(({ packSkills, uses, ...a }) => ({ ...a, skills: packSkills.map((s) => s.name), uses: uses.map((x) => ({ ...x, skills: x.skills.map((s) => s.name) })) })) }
    })
  }

  app.get('/api/report.csv', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can download the report.' })
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="stories-report.csv"')
    return reportCsv(d.data.stories(scopeOf(u), 5000))
  })

  app.post<{ Body: { draining?: unknown } }>('/api/drain', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can do that.' })
    if (!d.worker) return reply.code(501).send({ error: 'No worker.' })
    d.worker.setDraining(req.body?.draining === true)
    d.store.audit(u.email, req.body?.draining === true ? 'drain' : 'undrain', null, 'portal')
    return { message: req.body?.draining === true ? 'Draining: running stories finish, nothing new starts.' : 'Drain off: stories start again.' }
  })

  app.post<{ Body: { paused?: unknown } }>('/api/pause-all', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    return act(reply, () => d.tools.pauseAll(u.email, req.body?.paused === true))
  })

  // ---- team (TEAM_ROLE=server) --------------------------------------------------------
  const team = d.team
  if (team) {
    const teamAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
      const u = await api(req, reply)
      if (!u) return
      if (u.role !== 'owner' && u.role !== 'admin') {
        reply.code(403).send({ error: 'Only the owner or an admin can manage the team.' })
        return
      }
      return u
    }
    app.get('/team', async (req, reply) => {
      const u = signedIn(req)
      if (!u) return reply.redirect('/', 302)
      if (u.role !== 'owner' && u.role !== 'admin') return html(reply, teamPageHtml(brand.product, false), 403)
      return html(reply, teamPageHtml(brand.product, true))
    })
    app.get('/api/team-view', async (req, reply) => {
      if (!(await teamAdmin(req, reply))) return
      return team.status()
    })
    app.post<{ Body: { note?: unknown } }>('/api/team-view/join-code', async (req, reply) => {
      const u = await teamAdmin(req, reply)
      if (!u) return
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : ''
      const code = await team.joinCode(note)
      d.store.audit(u.email, 'team join code', null, note || 'portal')
      return { code, message: 'Give this code to the new worker (TEAM_JOIN_CODE). It works once, for 24 hours.' }
    })
    app.post<{ Body: { story?: unknown; workerId?: unknown } }>('/api/team-view/reassign', async (req, reply) => {
      const u = await teamAdmin(req, reply)
      if (!u) return
      const story = typeof req.body?.story === 'string' ? req.body.story : ''
      const to = typeof req.body?.workerId === 'string' ? req.body.workerId : ''
      if (!story || !to) return reply.code(400).send({ error: 'Choose a story and a worker.' })
      if (!(await team.reassign(story, to))) return reply.code(404).send({ error: 'No such worker.' })
      d.store.audit(u.email, 'team reassign', null, `${story} -> ${to}`)
      return { message: 'Reassigned. The old worker stops on its next heartbeat; the new one picks it up on its next poll.' }
    })
    app.post<{ Body: { workerId?: unknown } }>('/api/team-view/remove', async (req, reply) => {
      const u = await teamAdmin(req, reply)
      if (!u) return
      const id = typeof req.body?.workerId === 'string' ? req.body.workerId : ''
      if (!id || id === 'server') return reply.code(400).send({ error: 'Choose a worker.' })
      const removed = await team.remove(id)
      d.store.audit(u.email, 'team remove worker', null, id)
      return { message: removed ? 'Removed. Its token no longer works and its stories are free.' : 'Already removed.' }
    })
  }
}
