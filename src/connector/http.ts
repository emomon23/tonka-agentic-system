import { checkPasswordLogin, passwordForm, type PasswordLogin } from './password.js'
import { createHash } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import { z } from 'zod'
import { escapeHtml } from '../util/html.js'
import { bearerToken } from '../http/webhookAuth.js'
import { authorizeUrl, exchangeCode, type Provider, type ProviderConfig } from './oidc.js'
import { noAccess, PORTAL_CLIENT_ID, SESSION_TTL_MS, type ConnectorStore } from './store.js'
import { ARCHITECT_ON, BUILD_ON, type ArchitectOn, type BuildOn } from '../project/triggers.js'
import { ToolError, type ConnectorTools } from './tools.js'
import { brand } from '../brand.js'

// The Claude connector at <base>/claude: an OAuth 2.1 authorization server (dynamic
// client registration, PKCE, rotating refresh tokens) whose login page signs people in
// with Google or Microsoft, plus the MCP endpoint (Streamable HTTP, stateless).

export interface ConnectorHttpDeps {
  store: ConnectorStore
  tools: ConnectorTools
  log: Logger
  baseUrl: string // https://tonkasourceagents.com
  providers: Partial<Record<Provider, ProviderConfig>>
  fetchImpl?: typeof fetch
  exchange?: typeof exchangeCode // injectable for tests
  // The owner's built-in password sign-in (OWNER_EMAIL + OWNER_PASSWORD_HASH).
  password?: PasswordLogin
  // Hosts an OAuth client may send the sign-in code to (besides localhost, for CLIs).
  // Default: Claude's own (CONNECTOR_REDIRECT_HOSTS adds more).
  redirectHosts?: string[]
}

export const DEFAULT_REDIRECT_HOSTS = ['claude.ai', 'claude.com']
const isLoopback = (u: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u)
export function redirectAllowed(uri: string, hosts: string[] = DEFAULT_REDIRECT_HOSTS): boolean {
  if (isLoopback(uri)) return true
  try {
    const u = new URL(uri)
    return u.protocol === 'https:' && hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))
  } catch {
    return false
  }
}

// A sign-in started in a browser must finish in the same browser: the login page sets this
// cookie to the pending sign-in's id, and the login, password and callback steps require
// it. Without it, someone could start a sign-in for their own app and send the link to a
// registered user, whose code would then go to them.
export const LOGIN_COOKIE = 'tsa_login'
export const loginCookie = (id: string) => `${LOGIN_COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`
const clearLoginCookie = `${LOGIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
export function cookieValue(req: FastifyRequest, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return undefined
}
const sameBrowser = (req: FastifyRequest, id: string) => !!id && cookieValue(req, LOGIN_COOKIE) === id

const ALLOWED_ORIGINS = new Set(['https://claude.ai', 'https://claude.com', 'https://www.claude.ai'])

// Tiny fixed-window rate limiter keyed by client IP (Cloudflare passes the real one).
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>()
  return (key: string): boolean => {
    const now = Date.now()
    const h = hits.get(key)
    if (!h || h.reset < now) {
      hits.set(key, { n: 1, reset: now + windowMs })
      if (hits.size > 10_000) hits.clear()
      return true
    }
    h.n++
    return h.n <= max
  }
}

export const SESSION_COOKIE = 'tsa_session'
export const sessionCookie = (token: string, maxAgeMs = SESSION_TTL_MS) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`

// Cloudflare's client-IP header is only trusted behind the Cloudflare tunnel
// (TRUST_CF_HEADER=1); anywhere else a client could set it to dodge the rate limits.
export const clientIp = (req: FastifyRequest) =>
  String((process.env.TRUST_CF_HEADER === '1' ? req.headers['cf-connecting-ip'] : undefined) ?? req.ip)

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>
:root{--bg:#f7f7f5;--card:#fff;--text:#1b1b1b;--muted:#5f5f5f;--line:#e2e2de;--accent:#1f4f8f}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--card:#1e1e1e;--text:#f0f0f0;--muted:#a8a8a8;--line:#333;--accent:#8db4ee}}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}
main{max-width:420px;margin:12vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:1.3rem;margin:0 0 6px}p{color:var(--muted);margin:0 0 20px}
a.btn{display:block;text-align:center;padding:12px;border:1px solid var(--line);border-radius:8px;color:var(--text);text-decoration:none;margin-top:10px;font-weight:600}
a.btn:hover,a.btn:focus{border-color:var(--accent);outline:none}
</style></head><body><main><div class="card">${body}</div></main></body></html>`
}

export function registerConnector(app: FastifyInstance, d: ConnectorHttpDeps): void {
  const base = d.baseUrl.replace(/\/$/, '')
  const resourceMetadataUrl = `${base}/.well-known/oauth-protected-resource/claude`
  const oauthLimit = limiter(60, 60_000)
  const mcpLimit = limiter(600, 60_000)
  const exchange = d.exchange ?? exchangeCode
  const redirectHosts = d.redirectHosts?.length ? d.redirectHosts : DEFAULT_REDIRECT_HOSTS
  const expired = (reply: FastifyReply, why = 'Start again from Claude.') =>
    reply.code(400).type('text/html').header('Set-Cookie', clearLoginCookie).send(page('Sign-in error', `<h1>Sign-in expired</h1><p>${why}</p>`))

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))))
  })

  // ---- metadata ---------------------------------------------------------------------
  const resourceMeta = async () => ({
    resource: `${base}/claude`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    resource_name: '' + brand.product + '',
  })
  app.get('/.well-known/oauth-protected-resource', resourceMeta)
  app.get('/.well-known/oauth-protected-resource/claude', resourceMeta)
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp'],
  }))

  const limited = (req: FastifyRequest, reply: FastifyReply) => {
    if (!oauthLimit(clientIp(req))) {
      reply.code(429).send({ error: 'slow_down' })
      return true
    }
    return false
  }

  // ---- dynamic client registration ------------------------------------------------------
  app.post('/oauth/register', async (req, reply) => {
    if (limited(req, reply)) return
    const body = (req.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string') : []
    const ok = uris.length > 0 && uris.length <= 10 && uris.every((u) => !/\s/.test(u) && redirectAllowed(u, redirectHosts))
    if (!ok) {
      d.log.warn({ uris: uris.slice(0, 3) }, 'connector client registration refused: redirect host not allowed')
      return reply.code(400).send({ error: 'invalid_redirect_uri', error_description: `redirect_uris must be on ${redirectHosts.join(', ')} (or http://localhost)` })
    }
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined
    const clientId = d.store.registerClient(uris, name)
    return reply.code(201).send({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...(name ? { client_name: name } : {}),
    })
  })

  // ---- authorize: validate, then show the login page --------------------------------------
  app.get('/oauth/authorize', async (req, reply) => {
    if (limited(req, reply)) return
    const q = req.query as Record<string, string | undefined>
    const client = q.client_id ? d.store.client(q.client_id) : undefined
    if (!client || !q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri) || !redirectAllowed(q.redirect_uri, redirectHosts)) {
      return reply.code(400).type('text/html').send(page('Sign-in error', '<h1>Sign-in error</h1><p>Unknown app or redirect address.</p>'))
    }
    const back = (params: Record<string, string>) => {
      const u = new URL(q.redirect_uri!)
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
      if (q.state) u.searchParams.set('state', q.state)
      return reply.redirect(u.toString())
    }
    if (q.response_type !== 'code') return back({ error: 'unsupported_response_type' })
    if (!q.code_challenge || q.code_challenge_method !== 'S256') return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' })
    const pending = d.store.createPending({ clientId: client.client_id, redirectUri: q.redirect_uri, state: q.state ?? null, codeChallenge: q.code_challenge })
    const buttons = (['google', 'microsoft'] as const)
      .filter((p) => d.providers[p])
      .map((p) => `<a class="btn" href="${base}/oauth/login/${p}?req=${encodeURIComponent(pending.id)}">Sign in with ${p === 'google' ? 'Google' : 'Microsoft'}</a>`)
      .join('') + (d.password ? passwordForm(`${base}/oauth/password`, { req: pending.id }) : '')
    const to = new URL(q.redirect_uri).host
    return reply
      .type('text/html')
      .header('Cache-Control', 'no-store')
      .header('Set-Cookie', loginCookie(pending.id))
      .send(
        page(
          '' + brand.product + '',
          `<h1>${brand.product}</h1><p>Sign in to connect ${escapeHtml(client.client_name ?? 'Claude')} (it will get access through <b>${escapeHtml(to)}</b>). Only registered users can continue.</p>${buttons || '<p>No sign-in method is configured yet.</p>'}`,
        ),
      )
  })

  app.get<{ Params: { provider: string } }>('/oauth/login/:provider', async (req, reply) => {
    if (limited(req, reply)) return
    const provider = req.params.provider as Provider
    const cfg = d.providers[provider]
    const id = String((req.query as { req?: string }).req ?? '')
    const pending = d.store.peekPending(id)
    if (!cfg || !pending) return expired(reply)
    if (!sameBrowser(req, id)) return expired(reply, 'This sign-in link was started in another browser. Start again from Claude.')
    return reply.redirect(authorizeUrl(provider, cfg, `${base}/oauth/callback/${provider}`, id, pending.provider_nonce))
  })

  app.get<{ Params: { provider: string } }>('/oauth/callback/:provider', async (req, reply) => {
    if (limited(req, reply)) return
    const provider = req.params.provider as Provider
    const cfg = d.providers[provider]
    const q = req.query as Record<string, string | undefined>
    if (!q.state || !sameBrowser(req, q.state)) return expired(reply, 'This sign-in was started in another browser. Start again.')
    const pending = d.store.takePending(q.state)
    if (!cfg || !pending || !q.code) return expired(reply)
    reply.header('Set-Cookie', clearLoginCookie)
    let email: string
    try {
      email = await exchange(provider, cfg, q.code, `${base}/oauth/callback/${provider}`, pending.provider_nonce, d.fetchImpl)
    } catch (e) {
      d.log.warn({ provider, err: (e as Error).message }, 'connector sign-in failed')
      return reply.code(400).type('text/html').send(page('Sign-in error', `<h1>Sign-in failed</h1><p>${escapeHtml((e as Error).message)}</p>`))
    }
    if (!d.store.activeUser(email)) {
      d.store.audit(email, 'login', null, 'refused: not registered')
      return reply.code(403).type('text/html').send(page('No access', `<h1>${escapeHtml(noAccess())}</h1><p>Signed in as ${escapeHtml(email)}. Ask the owner to register this address.</p>`))
    }
    d.store.audit(email, 'login', null, `ok via ${provider}${pending.client_id === PORTAL_CLIENT_ID ? ' (portal)' : ''}`)
    if (pending.client_id === PORTAL_CLIENT_ID) {
      // A portal sign-in: a session cookie instead of an OAuth code.
      return reply.header('Set-Cookie', sessionCookie(d.store.createSession(email))).redirect('/')
    }
    const code = d.store.createCode({ clientId: pending.client_id, redirectUri: pending.redirect_uri, codeChallenge: pending.code_challenge, email })
    const u = new URL(pending.redirect_uri)
    u.searchParams.set('code', code)
    if (pending.state) u.searchParams.set('state', pending.state)
    return reply.redirect(u.toString())
  })

  // The owner's password sign-in from the authorize page: same ending as a provider callback.
  app.post('/oauth/password', async (req, reply) => {
    if (limited(req, reply)) return
    const b = (req.body ?? {}) as Record<string, unknown>
    if (typeof b.req !== 'string' || !sameBrowser(req, b.req)) return expired(reply, 'This sign-in was started in another browser. Start again from Claude.')
    const pending = d.store.takePending(b.req)
    if (!pending) return expired(reply)
    const email = await checkPasswordLogin(d.password, b.email, b.password)
    if (!email || !d.store.activeUser(email)) {
      d.store.audit(typeof b.email === 'string' ? b.email.slice(0, 200) : '?', 'login', null, 'refused: wrong password')
      return reply.code(401).type('text/html').send(page('Sign-in failed', '<h1>Wrong email or password</h1><p>Start again from Claude.</p>'))
    }
    d.store.audit(email, 'login', null, 'ok via password')
    const code = d.store.createCode({ clientId: pending.client_id, redirectUri: pending.redirect_uri, codeChallenge: pending.code_challenge, email })
    const u = new URL(pending.redirect_uri)
    u.searchParams.set('code', code)
    if (pending.state) u.searchParams.set('state', pending.state)
    return reply.redirect(u.toString(), 303)
  })

  // ---- token ---------------------------------------------------------------------------------
  app.post('/oauth/token', async (req, reply) => {
    if (limited(req, reply)) return
    reply.header('Cache-Control', 'no-store')
    const b = (req.body ?? {}) as Record<string, string | undefined>
    const fail = (error: string, description?: string) => reply.code(400).send({ error, ...(description ? { error_description: description } : {}) })
    if (b.grant_type === 'authorization_code') {
      if (!b.code || !b.code_verifier || !b.client_id || !b.redirect_uri) return fail('invalid_request')
      const c = d.store.takeCode(b.code)
      if (!c || c.client_id !== b.client_id || c.redirect_uri !== b.redirect_uri) return fail('invalid_grant')
      const challenge = createHash('sha256').update(b.code_verifier).digest('base64url')
      if (challenge !== c.code_challenge) return fail('invalid_grant', 'PKCE verification failed')
      if (!d.store.activeUser(c.email)) return fail('invalid_grant', noAccess())
      return d.store.issueTokens(c.client_id, c.email)
    }
    if (b.grant_type === 'refresh_token') {
      if (!b.refresh_token) return fail('invalid_request')
      const r = d.store.takeRefresh(b.refresh_token)
      if (!r || (b.client_id && b.client_id !== r.client_id)) return fail('invalid_grant')
      if (!d.store.activeUser(r.email)) return fail('invalid_grant', noAccess())
      return d.store.issueTokens(r.client_id, r.email)
    }
    return fail('unsupported_grant_type')
  })

  app.post('/oauth/revoke', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>
    if (b.token) d.store.revokeToken(b.token)
    return reply.code(200).send({})
  })

  // ---- MCP ------------------------------------------------------------------------------------
  const unauthorized = (reply: FastifyReply) =>
    reply
      .code(401)
      .header('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl}"`)
      .send({ error: 'unauthorized' })

  const mcpHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const origin = req.headers.origin
    if (origin && !ALLOWED_ORIGINS.has(origin)) return reply.code(403).send({ error: 'origin not allowed' })
    if (!mcpLimit(clientIp(req))) return reply.code(429).send({ error: 'slow_down' })
    const token = bearerToken(req.headers.authorization)
    const email = token ? d.store.emailForAccessToken(token) : undefined
    if (!email) return unauthorized(reply)
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send({ error: 'method not allowed' })

    const server = buildMcpServer(email, d.tools, d.store, d.log)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    reply.hijack()
    reply.raw.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req.raw, reply.raw, req.body)
  }
  app.post('/claude', mcpHandler)
  app.get('/claude', mcpHandler)
  app.delete('/claude', mcpHandler)
}

// ---- tools as MCP -----------------------------------------------------------------------------

export function buildMcpServer(email: string, tools: ConnectorTools, store: ConnectorStore, log: Logger): McpServer {
  const server = new McpServer(
    { name: 'tonka-source-agents', version: '1.0.0' },
    {
      instructions:
        '' + brand.product + ' builds and ships software from stories. Playbooks are scripted conversations (list_playbooks / get_playbook). ' +
        'When the user asks to build, create or set up a DEMO project, call get_playbook("demo") FIRST and follow it exactly: ask every question in it, one at a time, ' +
        'even if their first message already answered some (then confirm those answers instead of skipping them), and confirm the spelling of the project name. ' +
        'Never create a demo project before reading back the summary that create_project returns and hearing a clear yes. ' +
        'When the user says "work on story N", "workon story N", "execute story N", "start story N" or "continue developing story N" (N a story number or a key like MEATA-1), ' +
        'call work_on_story: the agents build it. Do not write that story\'s code yourself.',
    },
  )
  // On Jira installs every tool talks about Jira spaces, not Azure DevOps projects.
  if (tools.onJira) {
    const reg = server.registerTool.bind(server) as (...args: unknown[]) => unknown
    const jiraText = (t: string) =>
      t
        .replace(/an Azure DevOps project's/g, "a Jira space's")
        .replace(/Azure DevOps projects/g, 'Jira spaces')
        .replace(/an Azure DevOps project/g, 'a Jira space')
        .replace(/Azure DevOps project/g, 'Jira space')
        .replace(/ADO display name/g, 'Jira display name')
        .replace(/as in Azure DevOps/g, 'as in Jira')
    ;(server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, def: unknown, ...rest: unknown[]) => {
      const d = def as { description?: string }
      return reg(name, d.description ? { ...d, description: jiraText(d.description) } : d, ...rest)
    }
  }
  const wrap =
    <A>(name: string, fn: (a: A) => Promise<string> | string) =>
    async (a: A) => {
      try {
        const text = await fn(a)
        store.audit(email, name, (a as { project?: string }).project ?? null, 'ok')
        return { content: [{ type: 'text' as const, text }] }
      } catch (e) {
        const msg = e instanceof ToolError ? e.message : `Something went wrong: ${(e as Error).message}`
        if (!(e instanceof ToolError)) log.error({ email, tool: name, err: (e as Error).message }, 'connector tool failed')
        store.audit(email, name, (a as { project?: string }).project ?? null, `error: ${msg}`)
        return { content: [{ type: 'text' as const, text: msg }], isError: true }
      }
    }
  const project = z.string().describe(`The ${tools.onJira ? 'Jira space' : 'Azure DevOps project'} name (fuzzy matched among your projects, e.g. "anchor" for Anchor ERP).`)

  server.registerTool('whoami', { title: 'Who am I', description: 'Your email, role and projects on ' + brand.product + '.', inputSchema: {} }, wrap('whoami', () => tools.whoami(email)))
  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'The Azure DevOps projects you have access to.', inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap('list_projects', () => tools.listProjects(email)),
  )
  server.registerTool(
    'create_project',
    {
      title: 'Create a project',
      description:
        'For a DEMO project, first load and follow the demo playbook (get_playbook "demo"): ask all its questions, one at a time, before calling this. Demo projects take two calls: the first returns a summary and a confirm code; create only after the user confirms. Create (bootstrap) a new project: an Azure DevOps project with webhooks to the agents (or, with tracker gdrive, a Google Drive folder whose stories are Google Docs), a private GitHub repo (unless createRepo is false), and story #1 to initialize it. The agents then scaffold, build and host it. Only call this when the user clearly asks for a NEW project. If it is for a client, pass their email as owner: they are registered as a client and can then use this project from Claude. If it reports that it stopped part way, call it again with the same values: it finishes what was started (do not work around it with create_story). The result says whether the webhooks were tested and work.' +
        (tools.onJira
          ? ' JIRA: stories live in a Jira space named after the project. Call it again whenever it returns a NEEDS_* result: NEEDS_JIRA_SPACE (create the space in the browser), NEEDS_TOKEN_ADMIN (add the agents\' Jira account to the space), NEEDS_LABELS (add Labels to the space\'s work types) all mean follow get_playbook("jira-space") and then call create_project again as the result says. NEEDS_CONVERSION: ask the user whether to convert the existing space. BOOTSTRAP_FAILED: tell the user and wait for them to type "retry". EXISTS_READY / IN_PROGRESS: just tell the user.'
          : ''),
      inputSchema: {
        name: z.string().describe('Project name, e.g. "Anchor ERP"'),
        description: z.string().describe('What the app is and what the first page should show'),
        stack: z
          .string()
          .optional()
          .describe('Default: React web app, Node middle tier, Postgres. Any stack works (e.g. "Python FastAPI", ".NET", "Go", "Java Spring Boot", "Next.js"); the database is always Postgres.'),
        hosting: z.string().optional().describe('Default: hosted by ' + brand.product + ''),
        owner: z.string().optional().describe("The project owner's email (e.g. the client it is built for). Default: the " + brand.operator + " owner."),
        createRepo: z
          .boolean()
          .optional()
          .describe('Default true. false = do not create a GitHub repo: the app is built and hosted from local git on the agents box until create_repo is used.'),
        tracker: z
          .enum(['ado', 'gdrive', 'jira'])
          .optional()
          .describe(
            tools.onJira
              ? "Where the stories live. Default 'jira' (a Jira space, the configured tracker). 'gdrive' = a Google Drive folder named after the project, one Google Doc per story (only when the user asks for Google Drive)."
              : "Where the stories live. Default 'ado' (Azure DevOps). 'gdrive' = a Google Drive folder named after the project, one Google Doc per story (use when the user says to use Google Drive instead of ADO).",
          ),
        jiraSpaceKey: z.string().optional().describe('Jira only: the key of an existing space to use (as a NEEDS_* result asks, e.g. after creating the space in the browser).'),
        convert: z.boolean().optional().describe('Jira only: true = the user agreed to convert an existing space (NEEDS_CONVERSION) into an agentic project.'),
        retry: z.boolean().optional().describe('true = rerun the project setup after BOOTSTRAP_FAILED, once the user typed "retry".'),
        demo: z
          .boolean()
          .optional()
          .describe('true = a demo project (owner/admin only; used by the demo playbook): flagged as a demo so delete_demo_project can remove it completely later.'),
        architectTrigger: z.enum(ARCHITECT_ON).optional().describe('What starts the architect: on-active (default), on-save, on-assignment'),
        architectAssignee: z.string().optional().describe('With on-assignment: the person (ADO display name or email); omit for anyone'),
        buildTrigger: z.enum(BUILD_ON).optional().describe('What starts the dev & QA agents: after-architect (default) or on-active'),
        logo: z.boolean().optional().describe('true = ask the agents to design a simple SVG logo'),
        colors: z.string().optional().describe('Brand colors for the site, in the user\'s words'),
        confirm: z
          .string()
          .optional()
          .describe('Demo projects only: the code from the first call. Pass it only after reading the summary back and hearing a clear yes.'),
      },
    },
    wrap('create_project', (a: Parameters<ConnectorTools['createProject']>[1]) => tools.createProject(email, a)),
  )
  server.registerTool(
    'delete_demo_project',
    {
      title: 'Delete a demo project completely',
      description:
        'Owner/admin only, and only for projects created as demos. Removes EVERYTHING: the running app and its route, its databases, its folders, the GitHub repo the engine created (permanent), the Azure DevOps project and the engine records. Two steps: call without confirm to get the exact list and a confirmation code, read the list to the user, and only call again with confirm after they clearly say yes.',
      inputSchema: { project, confirm: z.string().optional().describe('The confirmation code from the first call') },
      annotations: { destructiveHint: true },
    },
    wrap('delete_demo_project', (a: { project: string; confirm?: string }) => tools.deleteDemoProject(email, a.project, a.confirm)),
  )
  server.registerTool(
    'list_playbooks',
    {
      title: 'List playbooks',
      description: 'Scripted conversations you can run, e.g. building a demo project. Use get_playbook to load one when the user asks for it or says one of its trigger phrases.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap('list_playbooks', () => tools.listPlaybooks(email)),
  )
  server.registerTool(
    'get_playbook',
    {
      title: 'Load a playbook',
      description:
        'Load a playbook (e.g. "demo" when the user says "I\'d like to build a demo project") and then FOLLOW it: ask its questions one at a time, in order, waiting for each answer, and make the tool calls it describes.',
      inputSchema: { name: z.string().describe('Playbook name, e.g. "demo"') },
      annotations: { readOnlyHint: true },
    },
    wrap('get_playbook', (a: { name: string }) => tools.getPlaybook(email, a.name)),
  )
  // The same playbooks as MCP prompts (for the attach menu in Claude desktop and web).
  for (const pb of tools.availablePlaybooks(email)) {
    server.registerPrompt(pb.name, { title: pb.title, description: pb.description }, () => ({
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: tools.getPlaybook(email, pb.name) } }],
    }))
  }
  server.registerTool(
    'list_agents',
    { title: 'List agents', description: 'The agents this server runs on stories: each one\'s role, what it specializes in, and whether it is active.', inputSchema: {} },
    wrap('list_agents', () => tools.listAgents(email)),
  )
  server.registerTool(
    'hire_agent',
    {
      title: 'Hire an agent',
      description:
        'Owner or admin: create a new agent. The recruiter agent writes its default role and 3-5 skills, and it is committed to the federated agents repo, active at once (a few minutes, up to the hiring budget; the owner gets an email). ' +
        'Either a framework specialist (role "frontend", framework "angular" -> angular-frontend) or a new kind of work (role "jobs", name "scheduled-jobs", purpose "scheduled background jobs, e.g. nightly database cleanup"). ' +
        'Stories can also add a tier with a new agent by themselves when the architect decides one is needed, so call this only when the user asks for an agent.',
      inputSchema: {
        role: z.string().describe('The part of a project it works on: frontend, backend, db, qa, devops, or a new one such as jobs'),
        framework: z.string().optional().describe('What it specializes in, e.g. angular, vue, dotnet, mysql'),
        name: z.string().optional().describe('Its name, for a new kind of work (lowercase, dashes)'),
        purpose: z.string().optional().describe('What it is for (required without a framework)'),
        project: z.string().optional().describe('The project that needs it, if any'),
      },
    },
    wrap('hire_agent', (a: { role: string; framework?: string; name?: string; purpose?: string; project?: string }) => tools.hireAgent(email, a)),
  )
  server.registerTool(
    'start_story',
    {
      title: 'Start a story written in Google Drive',
      description:
        "For a Google Drive project: queue a story doc that someone wrote by hand in the project's Drive folder (docs created with create_story start by themselves). Pass the doc's id or its URL.",
      inputSchema: { project: z.string().describe('Project name'), doc: z.string().describe('Google Doc id or URL') },
    },
    wrap('start_story', (a: { project: string; doc: string }) => tools.startStory(email, a.project, a.doc)),
  )
  server.registerTool(
    'create_repo',
    {
      title: 'Create the GitHub repo for a project',
      description:
        "Add a story that creates a project's private GitHub repo and pushes its code there (for a project created without a repo). If the project already has a repo, the story is simply closed as done.",
      inputSchema: { project: z.string().describe('Project name') },
    },
    wrap('create_repo', (a: { project: string }) => tools.createRepoStory(email, a.project)),
  )
  server.registerTool(
    'delete_project',
    {
      title: 'Delete a project',
      description:
        'Delete an Azure DevOps project (restorable in Azure DevOps for 28 days). Never deletes the GitHub repo or databases. Two steps: call without confirm to get a confirmation code, tell the user exactly what will be deleted, and only call again with confirm after they say yes.',
      inputSchema: { project, confirm: z.string().optional().describe('The confirmation code from the first call') },
      annotations: { destructiveHint: true },
    },
    wrap('delete_project', (a: { project: string; confirm?: string }) => tools.deleteProject(email, a.project, a.confirm)),
  )
  server.registerTool(
    'list_stories',
    {
      title: 'List stories',
      description: 'User stories in a project, newest first (max 50), with their agent status.',
      inputSchema: { project, state: z.string().optional().describe('e.g. Active, Resolved'), text: z.string().optional().describe('Words in the title') },
      annotations: { readOnlyHint: true },
    },
    wrap('list_stories', (a: { project: string; state?: string; text?: string }) => tools.listStories(email, a.project, a)),
  )
  server.registerTool(
    'get_story',
    { title: 'Get a story', description: 'One story with its state, tags, agent status and description (including the POST AGENT SUMMARY).', inputSchema: { project, id: z.number().int().describe('Story number') }, annotations: { readOnlyHint: true } },
    wrap('get_story', (a: { project: string; id: number }) => tools.getStory(email, a.project, a.id)),
  )
  server.registerTool(
    'create_story',
    {
      title: 'Create a story',
      description:
        'Create a User Story the agents will build (Active, tagged autobuild). Write a clear title, a description of the behavior, and testable acceptance criteria. If the tool asks which project, ask the user.',
      inputSchema: {
        project,
        title: z.string(),
        description: z.string(),
        acceptanceCriteria: z.string().optional().describe('Testable statements, one per line'),
      },
    },
    wrap('create_story', (a: { project: string; title: string; description: string; acceptanceCriteria?: string }) => tools.createStory(email, a.project, a)),
  )
  server.registerTool(
    'register_user',
    {
      title: 'Register a user',
      description:
        'Owner/admin only. Register an email so it can sign in to this connector. member = ' + brand.operator + ' staff, client = a customer (only their granted projects, cannot create projects), admin (owner-only).',
      inputSchema: { email: z.string(), role: z.enum(['member', 'admin', 'client']).optional() },
    },
    wrap('register_user', (a: { email: string; role?: 'member' | 'admin' | 'client' }) => tools.registerUser(email, a.email, a.role)),
  )
  server.registerTool(
    'remove_user',
    { title: 'Remove a user', description: 'Owner/admin only. Their next call is refused.', inputSchema: { email: z.string() }, annotations: { destructiveHint: true } },
    wrap('remove_user', (a: { email: string }) => tools.removeUser(email, a.email)),
  )
  server.registerTool(
    'grant_project',
    {
      title: 'Grant project access',
      description: "Give someone access to a project. Admins can do this for any project; a project's owner can add their own teammates. Unknown emails are registered as clients.",
      inputSchema: { email: z.string(), project },
    },
    wrap('grant_project', (a: { email: string; project: string }) => tools.grantProject(email, a.email, a.project)),
  )
  server.registerTool(
    'revoke_project',
    {
      title: 'Revoke project access',
      description: "Remove someone's access to a project. Admins can do this for any project; a project's owner can remove their own teammates.",
      inputSchema: { email: z.string(), project },
    },
    wrap('revoke_project', (a: { email: string; project: string }) => tools.revokeProject(email, a.email, a.project)),
  )
  server.registerTool(
    'list_users',
    { title: 'List users', description: 'Owner/admin only. Registered users, roles and projects.', inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap('list_users', () => tools.listUsers(email)),
  )
  server.registerTool(
    'set_project_owner',
    { title: 'Set project owner', description: "Owner/admin only. Make someone the project's owner (e.g. the client). Unknown emails are registered as clients.", inputSchema: { email: z.string(), project } },
    wrap('set_project_owner', (a: { email: string; project: string }) => tools.setProjectOwner(email, a.email, a.project)),
  )
  server.registerTool(
    'list_project_members',
    { title: 'Project members', description: 'Who owns a project and who else has access to it.', inputSchema: { project }, annotations: { readOnlyHint: true } },
    wrap('list_project_members', (a: { project: string }) => tools.listProjectMembers(email, a.project)),
  )
  server.registerTool(
    'project_status',
    {
      title: 'Agent status',
      description: 'What the agents are doing on a project: set up or not, paused or running, its site, and recent stories.',
      inputSchema: { project },
      annotations: { readOnlyHint: true },
    },
    wrap('project_status', (a: { project: string }) => tools.projectStatus(email, a.project)),
  )
  server.registerTool(
    'get_project_triggers',
    {
      title: 'Show agent triggers',
      description: "What starts the architect and the dev/QA agents on a project (only stories tagged autobuild are ever picked up).",
      inputSchema: { project },
      annotations: { readOnlyHint: true },
    },
    wrap('get_project_triggers', (a: { project: string }) => tools.getProjectTriggers(email, a.project)),
  )
  server.registerTool(
    'set_project_triggers',
    {
      title: 'Change agent triggers',
      description:
        'Change what starts the agents on one project. Only the ' + brand.operator + ' owner, admins and the project owner may. Pass only what the user wants changed. ' +
        'Architect: "when a new story is saved" = on-save; "on user assignment" / "when assigned to anyone" = on-assignment with assignee "" (empty); ' +
        '"on assignment to <person>" = on-assignment with assignee = that person\'s name or email as in Azure DevOps; "as it is now" / "when the story is Active" / "default" = on-active. ' +
        'Dev & QA: "right after the architect" / "as it is now" / "default" = after-architect; "when the story moves from New to Active" / "when set Active" = on-active. ' +
        'The autobuild tag stays required either way.',
      inputSchema: {
        project,
        architect: z.enum(ARCHITECT_ON).optional().describe('What starts the architect'),
        assignee: z.string().optional().describe('With architect on-assignment: the person (ADO display name or email); empty string = anyone'),
        build: z.enum(BUILD_ON).optional().describe('What starts the dev and QA agents'),
      },
    },
    wrap('set_project_triggers', (a: { project: string; architect?: ArchitectOn; assignee?: string; build?: BuildOn }) =>
      tools.setProjectTriggers(email, a.project, { architect: a.architect, assignee: a.assignee, build: a.build }),
    ),
  )
  server.registerTool(
    'promote_to_production',
    {
      title: 'Promote staging to production',
      description:
        'Put what is on a project\'s staging site (or a given commit) into production. Only for projects with staging; ' +
        'project_status shows what is on staging and in production. Only the ' + brand.operator + ' owner, admins and the project owner may. Confirm with the user first.',
      inputSchema: { project, sha: z.string().optional().describe('A commit id; default: what is on staging now') },
    },
    wrap('promote_to_production', (a: { project: string; sha?: string }) => tools.promoteToProduction(email, a.project, a.sha)),
  )
  server.registerTool(
    'test_webhooks',
    {
      title: 'Test a project\'s webhooks',
      description:
        'Check that an Azure DevOps project\'s webhooks to the agents exist and work: re-adds missing ones, then has Azure DevOps send ' +
        'a test event (as the Test button on its Service hooks page does) and confirms the agents received it. ' +
        'Use it when stories in a project are not being picked up. Only the ' + brand.operator + ' owner, admins and the project owner may.',
      inputSchema: { project },
    },
    wrap('test_webhooks', (a: { project: string }) => tools.testWebhooks(email, a.project)),
  )
  server.registerTool(
    'pause_project',
    { title: 'Pause agents on a project', description: 'Pause the agents on one project. New work waits until resume_project.', inputSchema: { project } },
    wrap('pause_project', (a: { project: string }) => tools.pauseProject(email, a.project, true)),
  )
  server.registerTool(
    'resume_project',
    { title: 'Resume agents on a project', description: 'Resume the agents on one project; waiting work starts.', inputSchema: { project } },
    wrap('resume_project', (a: { project: string }) => tools.pauseProject(email, a.project, false)),
  )
  server.registerTool(
    'pause_all',
    { title: 'Pause all agents', description: 'Owner/admin only. Pause the agents on every project.', inputSchema: {} },
    wrap('pause_all', () => tools.pauseAll(email, true)),
  )
  server.registerTool(
    'resume_all',
    { title: 'Resume all agents', description: 'Owner/admin only. Resume the agents on every project.', inputSchema: {} },
    wrap('resume_all', () => tools.pauseAll(email, false)),
  )
  server.registerTool(
    'stop_story',
    { title: 'Stop a story', description: 'Stop the agents working on one story (tags it agent:stop). Undo with retry_story.', inputSchema: { project, id: z.number().int().describe('Story number') } },
    wrap('stop_story', (a: { project: string; id: number }) => tools.stopStory(email, a.project, a.id)),
  )
  server.registerTool(
    'approve_story',
    {
      title: 'Approve a client story',
      description:
        'Let the agents work on a story that a client account created, changed, answered or asked to rerun (it is tagged agent:needs-approval until then). ' +
        'Read the story first: its text steers agents that run code. Only the ' + brand.operator + ' owner, admins and the project owner may.',
      inputSchema: { project, id: z.number().int().describe('Story number') },
    },
    wrap('approve_story', (a: { project: string; id: number }) => tools.approveStory(email, a.project, a.id)),
  )
  server.registerTool(
    'answer_story',
    {
      title: 'Answer or add to a story',
      description:
        'Add answers or extra details to a story (appended to its description, with who added them). If the agents were waiting for answers or blocked, they pick it up again.',
      inputSchema: { project, id: z.number().int().describe('Story number'), text: z.string().describe('The answers or details to add') },
    },
    wrap('answer_story', (a: { project: string; id: number; text: string }) => tools.answerStory(email, a.project, a.id, a.text)),
  )
  server.registerTool(
    'retry_story',
    {
      title: 'Retry a story',
      description: 'Have the agents pick up a stopped, blocked or waiting-for-answers story again.',
      inputSchema: { project, id: z.number().int().describe('Story number') },
    },
    wrap('retry_story', (a: { project: string; id: number }) => tools.retryStory(email, a.project, a.id)),
  )
  server.registerTool(
    'work_on_story',
    {
      title: 'Work on a story',
      description:
        'Use when the user says "work on story N", "workon story N", "execute story N", "start story N" or "continue developing story N". ' +
        'Sends the story to ' + brand.product + '\'s orchestrator now, whatever the project\'s triggers: it goes to the architect, or to the developers if it is already planned. ' +
        'Also clears agent:stop, agent:blocked and agent:needs-info so a stuck story continues. The agents write the code: do not implement the story yourself. ' +
        'On installs set to manual start (no webhooks, no polling) this is how every story begins.',
      inputSchema: {
        story: z.string().describe('The story number (e.g. "1234" or "#1234") or the tracker key (e.g. "MEATA-1")'),
        project: z.string().optional().describe('The project name, if the user said it (otherwise it is found from the story)'),
      },
    },
    wrap('work_on_story', (a: { story: string; project?: string }) => tools.workOnStory(email, a.story, a.project)),
  )
  return server
}
