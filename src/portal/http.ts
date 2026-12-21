import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import { escapeHtml } from '../util/html.js'
import { clientIp, loginCookie, page, SESSION_COOKIE, sessionCookie } from '../connector/http.js'
import { authorizeUrl, type Provider, type ProviderConfig } from '../connector/oidc.js'
import { noAccess, PORTAL_CLIENT_ID, type ConnectorStore, type User } from '../connector/store.js'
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
import { agentDetail, agentDetailHtml, agentsListHtml, buildAgents } from './agents.js'
import { VISIBILITIES, type HostRunner, type Visibility } from '../hosting/client.js'
import { projectForHost, safeNext, SITE_COOKIE, SITE_SESSION_TTL_MS, TICKET_PATH, visibilityOfRow, type SiteAccess } from '../hosting/siteAccess.js'

// The web portal at the site root: sign in with Google or Microsoft (same users and
// project access as the Claude connector), see every story's agents, timings, costs,
// errors and deploys, and stop, rerun or pause work.

export interface PortalDeps {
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
  agents?: { dirs: string[]; builtInDir: string; model: string }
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
  const scopeOf = (u: User): Scope => ({ all: u.role === 'owner', projectIds: new Set(d.store.grantedProjectIds(u.email)), client: u.role === 'client' })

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
  const act = async (reply: FastifyReply, fn: () => Promise<string> | string) => {
    try {
      return { message: await fn() }
    } catch (e) {
      if (e instanceof ToolError) return reply.code(400).send({ error: e.message })
      d.log.warn({ err: (e as Error).message }, 'portal action failed')
      return reply.code(500).send({ error: `That didn't work: ${(e as Error).message}` })
    }
  }
  const projectName = (id: string) => d.registry.get(id)?.name
  // A dashboard user who can see this project (the owner sees all).
  const mayView = (email: string, projectId: string) => {
    const u = d.store.activeUser(email)
    return !!u && (u.role === 'owner' || d.store.grantedProjectIds(u.email).includes(projectId))
  }
  // Owner, admins and the project's owner change a project's settings.
  const canEdit = (u: User, projectId: string) => u.role === 'owner' || u.role === 'admin' || (u.role !== 'client' && d.store.projectRole(u.email, projectId) === 'owner')

  app.get('/api/state', async (req, reply) => {
    const u = await api(req, reply)
    if (!u) return
    const scope = scopeOf(u)
    return {
      me: { email: u.email, role: u.role },
      org: d.adoOrg,
      allPaused: d.data.allPaused(),
      workers: u.role === 'client' ? undefined : d.worker?.status(),
      team: !!d.team,
      agents: !!d.agents && u.role !== 'client',
      projects: d.data.projects(scope).map((p) => ({
        ...p,
        repoUrl: u.role === 'client' ? null : p.repoUrl,
        canEditTriggers: canEdit(u, p.id),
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
      canSetVisibility: u.role === 'owner' || u.role === 'admin',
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
        if (u.role !== 'owner' && u.role !== 'admin') return reply.code(403).send({ error: 'Only the owner or an admin can change who sees the site.' })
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
      return buildAgents({ dirs: agentsCfg.dirs, builtInDir: agentsCfg.builtInDir, model: agentsCfg.model, projects, runs })
    }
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
      return html(reply, agentsListHtml(brand.product, agentsFor(u)))
    })
    app.get<{ Params: { name: string } }>('/agents/:name', async (req, reply) => {
      const u = agentsUser(req, reply)
      if (!u) return reply
      const a = agentDetail(agentsFor(u), agentsCfg.dirs, req.params.name)
      if (!a) return reply.code(404).type('text/html').send('<p>No such agent. <a href="/agents">Agents</a></p>')
      return html(reply, agentDetailHtml(brand.product, a))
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
