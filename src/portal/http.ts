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
      projects: d.data.projects(scope).map((p) => ({
        ...p,
        canEditTriggers: u.role === 'owner' || u.role === 'admin' || d.store.projectRole(u.email, p.id) === 'owner',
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
