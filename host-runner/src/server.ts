import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, posix } from 'node:path'
import { parse } from 'yaml'
import { ComposeError, envOf, instanceOf, normalizeCompose, traefikRoute, validateSlug, visibilityOf, type Env, type Visibility } from './validate.ts'

// host-runner: the only container with the Docker socket. It exposes three calls on the
// compose network (no published port), each needing HOST_RUNNER_TOKEN:
//   POST /deploy {slug, env?}  validate deploy/compose.yml, `docker compose up -d --build`, add the route
//                              (env staging|production: see instanceOf)
//   POST /stop   {slug}   `docker compose down`, remove the route
//   POST /purge  {slug}   like stop, and also remove the app's images and volumes (demo delete)
//   GET  /status/:slug    `docker compose ps`
//   POST /exec-ticket {root, images, ttlSec}  a ticket for /exec, limited to one folder and images
//   POST /exec {image, cwd, argv, env}  (Authorization: Ticket <t>) runs one command in a
//        throwaway container of an allowed image, with only the ticket's folder mounted

const PORT = Number(process.env.PORT ?? 4000)
const TOKEN = process.env.HOST_RUNNER_TOKEN ?? ''
const PROJECTS_DIR = process.env.PROJECTS_DIR ?? '/work/projects'
const SECRETS_DIR = process.env.SECRETS_DIR ?? '/secrets'
const ROUTES_DIR = process.env.ROUTES_DIR ?? '/routes'
const DOMAIN = process.env.APPS_DOMAIN ?? 'localhost'
// Where Traefik asks whether a visitor may see a private site (the engine's /_site/auth).
const SITE_AUTH_URL = process.env.SITE_AUTH_URL ?? 'http://agents:3000/_site/auth'

// Writes (public, private) or removes (unpublished) an instance's route.
async function writeRoute(name: string, visibility: Visibility) {
  const file = join(ROUTES_DIR, `${name}.yml`)
  if (visibility === 'unpublished') await rm(file, { force: true })
  else await writeFile(file, traefikRoute(name, DOMAIN, visibility, SITE_AUTH_URL))
}
// Toolchain containers: the projects folder as the host sees it (for bind mounts), the
// network they join (database access for tests), and the uid the agents run as.
const PROJECTS_HOST_DIR = process.env.PROJECTS_HOST_DIR ?? ''
// The Docker volume PROJECTS_DIR is (preferred over PROJECTS_HOST_DIR, a host folder):
// toolchain containers mount only their folder of it (volume-subpath).
const PROJECTS_VOLUME = process.env.PROJECTS_VOLUME ?? ''
const EXEC_NETWORK = process.env.EXEC_NETWORK ?? 'bridge'
const EXEC_USER = process.env.EXEC_USER ?? '1000:1000'

if (TOKEN.length < 16) {
  console.error('HOST_RUNNER_TOKEN must be set (16+ characters)')
  process.exit(1)
}

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra }))

function authorized(req: IncomingMessage): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')
  if (!m) return false
  const a = createHash('sha256').update(m[1]!).digest()
  const b = createHash('sha256').update(TOKEN).digest()
  return timingSafeEqual(a, b)
}

function docker(args: string[], timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolveP) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const add = (d: Buffer) => (output = (output + d.toString()).slice(-20_000))
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveP({ code: code ?? -1, output })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolveP({ code: -1, output: e.message })
    })
  })
}

async function readBody(req: IncomingMessage, maxBytes = 10_000): Promise<Record<string, unknown>> {
  let data = ''
  for await (const chunk of req) {
    data += chunk
    if (data.length > maxBytes) throw new ComposeError('body too large')
  }
  try {
    return data ? (JSON.parse(data) as Record<string, unknown>) : {}
  } catch {
    throw new ComposeError('body must be JSON')
  }
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

let busy: Promise<unknown> = Promise.resolve()
const serially = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = busy.then(fn, fn)
  busy = next.catch(() => undefined)
  return next
}

async function deploy(slug: string, env?: Env, visibility: Visibility = 'public') {
  const inst = instanceOf(slug, env)
  const projectDir = join(PROJECTS_DIR, inst.folder)
  const composeFile = join(projectDir, 'deploy', 'compose.yml')
  if (!existsSync(composeFile)) throw new ComposeError(`${inst.folder}: deploy/compose.yml not found`)
  if (!(await realInside(PROJECTS_DIR, projectDir)) || !(await realInside(projectDir, composeFile))) {
    throw new ComposeError(`${inst.folder}: the project folder or deploy/compose.yml is a symlink`)
  }
  const secretsFile = join(SECRETS_DIR, inst.secrets)
  const normalized = normalizeCompose(parse(await readFile(composeFile, 'utf8')), {
    projectDir,
    composeFile,
    secretsFile: existsSync(secretsFile) ? secretsFile : null,
  })
  for (const [name, svc] of Object.entries(normalized.services)) {
    const b = svc.build as { context: string; dockerfile?: string } | undefined
    if (!b) continue
    const dockerfile = posix.join(b.context, b.dockerfile ?? 'Dockerfile')
    if (!(await realInside(projectDir, b.context)) || (existsSync(dockerfile) && !(await realInside(projectDir, dockerfile)))) {
      throw new ComposeError(`services.${name}.build: the build folder or Dockerfile is a symlink`)
    }
  }
  const runFile = `/tmp/compose-${inst.name}.json`
  await writeFile(runFile, JSON.stringify(normalized, null, 2))
  log('deploying', { slug, env: env ?? 'default' })
  const r = await docker(['compose', '-p', inst.name, '-f', runFile, 'up', '-d', '--build', '--remove-orphans'], 20 * 60_000)
  if (r.code !== 0) return { ok: false, error: `docker compose up failed (exit ${r.code})`, output: r.output.slice(-6000) }
  await writeRoute(inst.name, visibility)
  log('deployed', { slug, env: env ?? 'default', visibility })
  return { ok: true, url: `https://${inst.name}.${DOMAIN}`, output: r.output.slice(-2000) }
}

async function stop(slug: string, env?: Env) {
  const name = instanceOf(slug, env).name
  await rm(join(ROUTES_DIR, `${name}.yml`), { force: true })
  const r = await docker(['compose', '-p', name, 'down', '--remove-orphans'], 5 * 60_000)
  return { ok: r.code === 0, output: r.output.slice(-4000) }
}

// Demo delete: everything /stop does, plus the images it built and its volumes, for the
// project's staging instance too (if it has one).
async function purge(slug: string) {
  let output = ''
  let ok = true
  for (const name of [slug, `${slug}-staging`]) {
    await rm(join(ROUTES_DIR, `${name}.yml`), { force: true })
    const r = await docker(['compose', '-p', name, 'down', '--rmi', 'local', '--volumes', '--remove-orphans'], 10 * 60_000)
    await rm(`/tmp/compose-${name}.json`, { force: true })
    ok &&= r.code === 0
    output += r.output
  }
  log('purged', { slug, ok })
  return { ok, output: output.slice(-4000) }
}

// ---- toolchain exec ---------------------------------------------------------------

const IMAGE_RE = /^[a-z0-9][a-z0-9._\/:@-]{0,199}$/
const tickets = new Map<string, { root: string; images: Set<string>; expires: number }>()

function inside(root: string, p: string) {
  const r = posix.normalize(root).replace(/\/+$/, '')
  const n = posix.normalize(p)
  return n === r || n.startsWith(`${r}/`)
}

// A folder that will be bind-mounted must be a real directory with no symlink anywhere in
// its path below PROJECTS_DIR: Docker resolves symlinks in a mount source on the HOST, so a
// worktree an agent swapped for a link to / would mount the host's root filesystem.
async function realInside(root: string, p: string): Promise<boolean> {
  try {
    const real = await realpath(p)
    const realRoot = await realpath(root)
    return real === posix.normalize(p).replace(/\/+$/, '') && inside(realRoot, real)
  } catch {
    return false
  }
}

function issueTicket(body: Record<string, unknown>) {
  const root = typeof body.root === 'string' ? posix.normalize(body.root).replace(/\/+$/, '') : ''
  const images = Array.isArray(body.images) ? body.images.filter((i): i is string => typeof i === 'string' && IMAGE_RE.test(i)) : []
  if (!root.startsWith('/') || root.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(root) || !inside(PROJECTS_DIR, root) || root === posix.normalize(PROJECTS_DIR)) throw new ComposeError(`root must be a folder inside ${PROJECTS_DIR}`)
  if (!images.length) throw new ComposeError('images: at least one valid image name')
  if (!PROJECTS_VOLUME && !PROJECTS_HOST_DIR) throw new ComposeError('PROJECTS_VOLUME (or PROJECTS_HOST_DIR) is not set on host-runner')
  const ttl = Math.min(Math.max(Number(body.ttlSec) || 6 * 3600, 60), 24 * 3600)
  for (const [k, t] of tickets) if (t.expires < Date.now()) tickets.delete(k)
  const ticket = randomBytes(24).toString('hex')
  tickets.set(ticket, { root, images: new Set(images), expires: Date.now() + ttl * 1000 })
  log('exec ticket issued', { root, images })
  return { ok: true, ticket }
}

async function execTool(req: IncomingMessage) {
  const m = /^Ticket\s+([0-9a-f]{48})$/i.exec(req.headers.authorization ?? '')
  const t = m ? tickets.get(m[1]!) : undefined
  if (!t || t.expires < Date.now()) return { status: 401, body: { ok: false, error: 'invalid or expired toolchain ticket' } }
  const b = await readBody(req, 1_000_000)
  const image = String(b.image ?? '')
  const cwd = typeof b.cwd === 'string' ? posix.normalize(b.cwd) : ''
  const argv = Array.isArray(b.argv) ? b.argv.filter((a): a is string => typeof a === 'string') : []
  if (!t.images.has(image)) return { status: 403, body: { ok: false, error: `image ${image} is not allowed by this ticket` } }
  if (!cwd.startsWith('/') || !inside(t.root, cwd)) return { status: 403, body: { ok: false, error: `cwd must be inside ${t.root}` } }
  if (!(await realInside(PROJECTS_DIR, t.root)) || !(await realInside(t.root, cwd))) {
    log('exec refused: symlink in path', { root: t.root, cwd })
    return { status: 403, body: { ok: false, error: 'the folder (or a folder above it) is a symlink; refusing to mount it' } }
  }
  const homeDir = posix.join(PROJECTS_DIR, '.toolchain-home')
  if (existsSync(homeDir) && !(await realInside(PROJECTS_DIR, homeDir))) {
    return { status: 403, body: { ok: false, error: '.toolchain-home is a symlink; refusing to mount it' } }
  }
  if (!argv.length || !/^[A-Za-z0-9._+-]+$/.test(argv[0]!)) return { status: 400, body: { ok: false, error: 'argv[0] must be a command name' } }
  const env: string[] = []
  for (const [k, v] of Object.entries((b.env ?? {}) as Record<string, unknown>).slice(0, 200)) {
    if (/^[A-Z_][A-Z0-9_]*$/.test(k) && typeof v === 'string' && v.length < 10_000 && k !== 'PATH' && k !== 'HOME') env.push('-e', `${k}=${v}`)
  }
  const rel = posix.relative(posix.normalize(PROJECTS_DIR), t.root)
  const mounts = PROJECTS_VOLUME
    ? [
        '--mount', `type=volume,src=${PROJECTS_VOLUME},dst=${t.root},volume-subpath=${rel}`,
        '--mount', `type=volume,src=${PROJECTS_VOLUME},dst=/toolchain-home,volume-subpath=.toolchain-home`,
      ]
    : ['-v', `${posix.join(PROJECTS_HOST_DIR, rel)}:${t.root}`, '-v', `${posix.join(PROJECTS_HOST_DIR, '.toolchain-home')}:/toolchain-home`]
  const args = [
    'run', '--rm', '--user', EXEC_USER, '--network', EXEC_NETWORK,
    ...mounts,
    '-e', 'HOME=/toolchain-home', '-e', 'CI=1', ...env,
    '-w', cwd, '--entrypoint', argv[0]!, image, ...argv.slice(1),
  ]
  const r = await dockerSplit(args, 60 * 60_000)
  log('exec', { image, cmd: argv[0], code: r.code })
  return { status: 200, body: { ok: true, code: r.code, stdout: r.stdout, stderr: r.stderr } }
}

function dockerSplit(args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveP) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const MAX = 4_000_000
    child.stdout.on('data', (d: Buffer) => (stdout = (stdout + d.toString()).slice(-MAX)))
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-MAX)))
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveP({ code: code ?? 124, stdout, stderr })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolveP({ code: 127, stdout, stderr: e.message })
    })
  })
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true })
    // Ticket-authorized (the agents hold a ticket, never the host-runner token).
    if (req.method === 'POST' && url.pathname === '/exec') {
      const r = await execTool(req)
      return send(res, r.status, r.body)
    }
    if (!authorized(req)) return send(res, 401, { ok: false, error: 'unauthorized' })

    if (req.method === 'POST' && (url.pathname === '/deploy' || url.pathname === '/stop' || url.pathname === '/purge')) {
      const body = await readBody(req)
      const slug = validateSlug(body.slug)
      const env = envOf(body.env)
      const visibility = visibilityOf(body.visibility)
      const result = await serially(() => (url.pathname === '/deploy' ? deploy(slug, env, visibility) : url.pathname === '/stop' ? stop(slug, env) : purge(slug)))
      return send(res, result.ok ? 200 : 500, result)
    }
    // Who can see a project's site: rewrite the routes of its running instances.
    if (req.method === 'POST' && url.pathname === '/visibility') {
      const body = await readBody(req)
      const slug = validateSlug(body.slug)
      const visibility = visibilityOf(body.visibility)
      const result = await serially(async () => {
        const changed: string[] = []
        for (const name of [slug, `${slug}-staging`]) {
          const r = await docker(['compose', '-p', name, 'ps', '-q'], 30_000)
          if (r.code !== 0 || !r.output.trim()) continue // not running here
          await writeRoute(name, visibility)
          changed.push(name)
        }
        log('visibility', { slug, visibility, changed })
        return { ok: true, visibility, instances: changed }
      })
      return send(res, 200, result)
    }
    if (req.method === 'POST' && url.pathname === '/exec-ticket') return send(res, 200, issueTicket(await readBody(req)))
    const m = /^\/status\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'GET' && m) {
      const slug = validateSlug(m[1])
      const r = await docker(['compose', '-p', slug, 'ps', '--format', 'json'], 30_000)
      return send(res, 200, { ok: r.code === 0, output: r.output })
    }
    return send(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    const status = e instanceof ComposeError ? 400 : 500
    log('request failed', { err: (e as Error).message })
    return send(res, status, { ok: false, error: (e as Error).message })
  }
}).listen(PORT, '0.0.0.0', () => log('host-runner listening', { port: PORT }))
