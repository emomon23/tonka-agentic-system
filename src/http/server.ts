import { adoTestNotificationId, noteTestNotification } from '../ado/hookcheck.js'
import { escapeHtml } from '../util/html.js'
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from 'pino'
import { parseServiceHook, type ParseResult } from '../ado/events.js'
import { isGdriveHook, parseGdriveHook } from '../gdrive/webhook.js'
import type { GdriveTracker } from '../gdrive/tracker.js'
import { isPaused, rememberTitle, setFlag } from '../queue/db.js'
import { enqueue, queueCounts } from '../queue/events.js'
import type { Registry } from '../router/registry.js'
import { bearerToken, hmacMatches, secretMatches } from './webhookAuth.js'
import { parseGithubIssuesHook, parseJiraHook } from '../tracker/webhooks.js'
import type { GithubIssuesTracker } from '../tracker/github/index.js'
import type { JiraTracker } from '../tracker/jira/index.js'
import { brand } from '../brand.js'

export interface ServerDeps {
  db: DatabaseSync
  registry: Registry
  log: Logger
  webhookSecret: string
  adminToken?: string
  dryRun: boolean
  onEnqueued?: () => void
  // Google Drive projects: the webhook also accepts { source: 'gdrive', folderId, docId }.
  gdrive?: GdriveTracker
  // Jira and GitHub Issues projects: POST /webhook/jira and /webhook/github (signed).
  jira?: JiraTracker
  githubIssues?: GithubIssuesTracker
  // The tracker account the agents write as; its own changes are skipped (optional).
  trackerAgentIdentity?: string
  // Registers an existing ADO project + repo (onboarding PR, no story). Returns at once;
  // the work runs in the background.
  onRegister?: (p: { adoProject: string; repoUrl: string }) => Promise<{ status: number; message: string }>
  // Adds more routes (the Claude connector, the portal).
  extend?: (app: ReturnType<typeof Fastify>) => void
  // The portal serves "/" itself.
  portalHome?: boolean
  // Where the connector lives: <publicBaseUrl>/claude.
  publicBaseUrl?: string
  // The setup runbook (site/SETUP.md), served as text for people and coding agents.
  setupGuide?: () => string | null
  // The installer's self-check (src/setup/check.ts).
  setupCheck?: (write: boolean) => Promise<unknown[]>
  // The queue workers: slot status and draining (before a restart).
  worker?: { setDraining: (on: boolean) => void; status: () => { slots: number; busy: number; draining: boolean } }
}

export function buildServer(deps: ServerDeps) {
  const app = Fastify({ loggerInstance: deps.log, bodyLimit: 1024 * 1024, logController: new LogController({ disableRequestLogging: true }) })

  app.get('/health', async () => ({ ok: true }))
  for (const path of ['/setup', '/setup.md']) {
    app.get(path, async (_req, reply) => {
      const text = deps.setupGuide?.()
      if (!text) return reply.code(404).send({ error: 'not found' })
      return reply.type(path.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=300').send(text)
    })
  }
  if (!deps.portalHome) app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(page(brand.product,
    '<p>' + brand.product + ' builds and ships software from Azure DevOps stories. Access is by invitation only.</p>' +
    `<p>To use it, add <code>${escapeHtml(deps.publicBaseUrl ?? '')}/claude</code> as a custom connector in Claude.</p>` +
    '<p><a href="/privacy">Privacy</a></p>')))
  app.get('/privacy', async (_req, reply) => reply.type('text/html; charset=utf-8').send(page('Privacy',
    '<p>When you sign in with Google or Microsoft, ' + brand.product + ' receives only your email address. ' +
    'It is used to check whether you were invited and which projects you can use, and it is recorded in an audit log of the actions you take.</p>' +
    '<p>We do not read your mail, files or contacts, and we do not share or sell your information. ' +
    'Stories and projects you create are stored in Azure DevOps and GitHub as part of the service.</p>' +
    '<p>To have your access and data removed, contact the ' + brand.operator + ' administrator who invited you.</p>')))
  deps.extend?.(app as never)

  app.post('/webhook', async (req, reply) => {
    if (!secretMatches(req.headers['x-webhook-secret'], deps.webhookSecret)) {
      req.log.warn({ ip: req.ip }, 'webhook rejected: bad or missing secret')
      return reply.code(401).send({ error: 'unauthorized' })
    }
    // Azure DevOps "Test" sends a fixed sample (work item #5 in "FabrikamCloud"): never queue
    // it; answer 200 so the Test button shows success, and note it for test_webhooks.
    const testId = adoTestNotificationId(req.body)
    if (testId !== null) {
      noteTestNotification(testId)
      req.log.info({ notificationId: testId }, 'Azure DevOps test event received (not queued)')
      return reply.code(200).send({ test: true, received: true })
    }
    // Where is the story? A Google Drive payload says so; everything else is an ADO service hook.
    const parsed = isGdriveHook(req.body) ? await parseGdriveHook(req.body, deps.gdrive) : parseServiceHook(req.body)
    if (!parsed.ok) {
      if (parsed.status === 400) req.log.warn({ reason: parsed.reason }, 'webhook rejected')
      return reply.code(parsed.status).send(parsed.status === 400 ? { error: parsed.reason } : { ignored: parsed.reason })
    }
    const id = enqueue(deps.db, parsed.event)
    if (parsed.event.title) rememberTitle(deps.db, parsed.event.workItemId, parsed.event.title)
    req.log.info({ workItemId: parsed.event.workItemId, rev: parsed.event.rev, eventType: parsed.event.eventType, queued: id !== null }, 'webhook received')
    if (id !== null) deps.onEnqueued?.()
    return reply.code(202).send(id !== null ? { queued: id } : { duplicate: true })
  })

  const accept = (req: FastifyRequest, reply: FastifyReply, parsed: ParseResult) => {
    if (!parsed.ok) {
      if (parsed.status === 400) req.log.warn({ reason: parsed.reason }, 'webhook rejected')
      return reply.code(parsed.status).send(parsed.status === 400 ? { error: parsed.reason } : { ignored: parsed.reason })
    }
    const id = enqueue(deps.db, parsed.event)
    if (parsed.event.title) rememberTitle(deps.db, parsed.event.workItemId, parsed.event.title)
    req.log.info({ workItemId: parsed.event.workItemId, rev: parsed.event.rev, eventType: parsed.event.eventType, queued: id !== null }, 'webhook received')
    if (id !== null) deps.onEnqueued?.()
    return reply.code(202).send(id !== null ? { queued: id } : { duplicate: true })
  }

  // GitHub and Jira sign the raw body, so these routes keep it (their own JSON parser).
  app.register(async (signed) => {
    signed.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      ;(req as FastifyRequest & { rawBody?: string }).rawBody = body as string
      try {
        done(null, JSON.parse(body as string))
      } catch (e) {
        done(e as Error, undefined)
      }
    })
    const raw = (req: FastifyRequest) => (req as FastifyRequest & { rawBody?: string }).rawBody ?? ''

    signed.post('/webhook/github', async (req, reply) => {
      if (!hmacMatches(req.headers['x-hub-signature-256'], raw(req), deps.webhookSecret)) {
        req.log.warn({ ip: req.ip }, 'GitHub webhook rejected: bad or missing signature')
        return reply.code(401).send({ error: 'unauthorized' })
      }
      return accept(req, reply, parseGithubIssuesHook(req.headers['x-github-event'], req.body, deps.githubIssues, deps.trackerAgentIdentity))
    })

    // Jira signs with X-Hub-Signature when the webhook has a secret; older setups pass
    // the secret in the URL (?secret=...).
    signed.post('/webhook/jira', async (req, reply) => {
      const q = (req.query ?? {}) as { secret?: unknown }
      if (!hmacMatches(req.headers['x-hub-signature'], raw(req), deps.webhookSecret) && !secretMatches(q.secret, deps.webhookSecret)) {
        req.log.warn({ ip: req.ip }, 'Jira webhook rejected: bad or missing signature')
        return reply.code(401).send({ error: 'unauthorized' })
      }
      return accept(req, reply, parseJiraHook(req.body, deps.jira, deps.trackerAgentIdentity))
    })
  })

  // Admin endpoints: disabled unless ADMIN_TOKEN is set; Bearer token required.
  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!deps.adminToken) return reply.code(404).send({ error: 'not found' })
    if (!secretMatches(bearerToken(req.headers.authorization), deps.adminToken)) return reply.code(401).send({ error: 'unauthorized' })
  }

  app.get('/status', { preHandler: admin }, async () => {
    const recent = deps.db
      .prepare('SELECT id, work_item_id, rev, event_type, status, attempts, outcome, last_error, received_at FROM events ORDER BY id DESC LIMIT 20')
      .all()
    return {
      paused: isPaused(deps.db),
      workers: deps.worker?.status(),
      dryRun: deps.dryRun,
      queue: queueCounts(deps.db),
      projects: deps.registry.list().map((p) => ({ name: p.name, slug: p.slug, status: p.status, repo: p.repo_url, lastError: p.last_error })),
      recent,
    }
  })

  app.post('/admin/register', { preHandler: admin }, async (req, reply) => {
    const body = (req.body ?? {}) as { adoProject?: unknown; repoUrl?: unknown }
    if (typeof body.adoProject !== 'string' || typeof body.repoUrl !== 'string' || !/^https:\/\/[\w.-]+(:\d+)?\/[^\s?#]+$/.test(body.repoUrl)) {
      return reply.code(400).send({ error: 'adoProject (the tracker project, string) and repoUrl (the repo web URL, https://...) are required' })
    }
    if (!deps.onRegister) return reply.code(501).send({ error: 'registration is not enabled' })
    const r = await deps.onRegister({ adoProject: body.adoProject, repoUrl: body.repoUrl.replace(/\/$/, '') })
    return reply.code(r.status).send({ message: r.message })
  })

  app.post('/pause', { preHandler: admin }, async () => {
    setFlag(deps.db, 'paused', 'true')
    deps.log.warn('worker paused')
    return { paused: true }
  })

  // Drain: running stories finish, nothing new starts. Used before restarting the
  // service; /status shows when busy reaches 0. A restart always comes back undrained.
  app.post('/drain', { preHandler: admin }, async (_req, reply) => {
    if (!deps.worker) return reply.code(501).send({ error: 'no worker' })
    deps.worker.setDraining(true)
    return deps.worker.status()
  })

  app.get('/api/setup/check', { preHandler: admin }, async (req, reply) => {
    if (!deps.setupCheck) return reply.code(501).send({ error: 'not available' })
    return { checks: await deps.setupCheck((req.query as { write?: string }).write === '1') }
  })

  app.post('/undrain', { preHandler: admin }, async (_req, reply) => {
    if (!deps.worker) return reply.code(501).send({ error: 'no worker' })
    deps.worker.setDraining(false)
    return deps.worker.status()
  })

  app.post('/resume', { preHandler: admin }, async () => {
    setFlag(deps.db, 'paused', 'false')
    deps.log.info('worker resumed')
    deps.onEnqueued?.()
    return { paused: false }
  })

  return app
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#222}</style>` +
    `</head><body><h1>${title}</h1>${body}</body></html>`
}
