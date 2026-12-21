import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'

// Validates a project's deploy/compose.yml and produces the compose file host-runner
// actually runs. Anything that could reach the host (volumes, ports, privileged, host
// networking, devices, capabilities, labels, custom networks) is rejected; networks,
// env_file and restart policy are set here, not by the project.

export const SLUG = /^[a-z0-9][a-z0-9-]{0,49}$/
export const RESERVED = new Set(['www', 'agents', 'api', 'mail', 'admin', 'claude', 'traefik', 'host-runner', 'tonkasource-agents', 'tonka-agentic', 'tonkasource-apps', 'tonkasource-db'])
export const APPS_NETWORK = 'tonkasource-apps'
export const DB_NETWORK = 'tonkasource-db'

const scalar = z.union([z.string(), z.number(), z.boolean()])

const service = z
  .object({
    build: z
      .union([
        z.string(),
        z
          .object({
            context: z.string(),
            dockerfile: z.string().optional(),
            args: z.record(z.string(), scalar).optional(),
            target: z.string().optional(),
          })
          .strict(),
      ])
      .optional(),
    image: z.string().regex(/^[a-z0-9][a-z0-9._\/:@-]*$/i).optional(),
    command: z.union([z.string(), z.array(z.string())]).optional(),
    entrypoint: z.union([z.string(), z.array(z.string())]).optional(),
    environment: z.union([z.record(z.string(), scalar.nullable()), z.array(z.string())]).optional(),
    expose: z.array(z.union([z.string(), z.number()])).optional(),
    depends_on: z.union([z.array(z.string()), z.record(z.string(), z.object({ condition: z.string() }).strict())]).optional(),
    healthcheck: z
      .object({
        test: z.union([z.string(), z.array(z.string())]),
        interval: z.string().optional(),
        timeout: z.string().optional(),
        retries: z.number().optional(),
        start_period: z.string().optional(),
      })
      .strict()
      .optional(),
    working_dir: z.string().optional(),
    user: z.string().optional(),
  })
  .strict()
  .refine((s) => s.build || s.image, 'each service needs build or image')

const composeSchema = z
  .object({
    services: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'service names: lowercase letters, digits, dashes'), service),
  })
  .strict()
  .refine((c) => 'web' in c.services, 'a service named "web" (the one the public URL points at) is required')
  .refine((c) => Object.keys(c.services).length <= 6, 'at most 6 services')

export class ComposeError extends Error {}

function inside(root: string, p: string): boolean {
  const rel = relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function validateSlug(slug: unknown): string {
  if (typeof slug !== 'string' || !SLUG.test(slug)) throw new ComposeError('invalid slug')
  if (RESERVED.has(slug)) throw new ComposeError(`"${slug}" is a reserved name`)
  return slug
}

// composeFile: absolute path to <projectDir>/deploy/compose.yml as host-runner sees it.
export function normalizeCompose(raw: unknown, opts: { projectDir: string; composeFile: string; secretsFile: string | null }) {
  const parsed = composeSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ComposeError(parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '))
  }
  const baseDir = dirname(opts.composeFile)
  const services: Record<string, Record<string, unknown>> = {}
  for (const [name, svc] of Object.entries(parsed.data.services)) {
    const out: Record<string, unknown> = { ...svc }
    if (svc.build) {
      const b = typeof svc.build === 'string' ? { context: svc.build } : svc.build
      const context = resolve(baseDir, b.context)
      if (!inside(opts.projectDir, context)) throw new ComposeError(`services.${name}.build.context must stay inside the project`)
      if (b.dockerfile) {
        if (isAbsolute(b.dockerfile) || !inside(opts.projectDir, resolve(context, b.dockerfile))) {
          throw new ComposeError(`services.${name}.build.dockerfile must stay inside the project`)
        }
      }
      out.build = { ...b, context }
    }
    out.restart = 'unless-stopped'
    if (name === 'web') {
      out.networks = ['default', APPS_NETWORK]
    } else {
      out.networks = ['default', DB_NETWORK]
      if (opts.secretsFile) out.env_file = [opts.secretsFile]
    }
    services[name] = out
  }
  return {
    services,
    networks: {
      default: {},
      [APPS_NETWORK]: { external: true },
      [DB_NETWORK]: { external: true },
    },
  }
}

// Who can see a site (set on the dashboard): public = anyone; private = people signed in
// to the dashboard with access to the project (Traefik asks the engine, forwardAuth);
// unpublished = nobody (no route, so 404; the app keeps running).
export type Visibility = 'public' | 'private' | 'unpublished'
export const visibilityOf = (v: unknown): Visibility => {
  if (v === undefined || v === null || v === '' || v === 'public') return 'public'
  if (v === 'private' || v === 'unpublished') return v
  throw new ComposeError('visibility must be public, private or unpublished')
}

// The Traefik route for a public or private site (unpublished sites get none).
export function traefikRoute(slug: string, domain: string, visibility: Visibility = 'public', authUrl = 'http://agents:3000/_site/auth'): string {
  const host = `${slug}.${domain}`
  const gate = visibility === 'private'
  return [
    'http:',
    '  routers:',
    `    ${slug}:`,
    `      rule: "Host(\`${host}\`)"`,
    `      service: ${slug}`,
    '      entryPoints: [web]',
    ...(gate ? [`      middlewares: [${slug}-gate]`, '  middlewares:', `    ${slug}-gate:`, '      forwardAuth:', `        address: "${authUrl}"`, '        trustForwardHeader: true'] : []),
    '  services:',
    `    ${slug}:`,
    '      loadBalancer:',
    '        servers:',
    `          - url: "http://${slug}-web-1:80"`,
    '',
  ].join('\n')
}

// Where an app instance comes from. No env (the default, and every project without
// staging): one instance, compose project <slug>, from the project folder.
// With staging: 'staging' runs the project folder (main) as <slug>-staging; 'production'
// runs the <slug>.worktrees/release worktree (the promoted commit) as <slug>, with its own secrets.
export type Env = 'staging' | 'production' | undefined
export function instanceOf(slug: string, env: Env) {
  if (env === 'staging') return { name: `${slug}-staging`, folder: slug, secrets: `${slug}.env` }
  if (env === 'production') return { name: slug, folder: `${slug}.worktrees/release`, secrets: `${slug}.prod.env` }
  return { name: slug, folder: slug, secrets: `${slug}.env` }
}
export const envOf = (v: unknown): Env => {
  if (v === undefined || v === null || v === '') return undefined
  if (v === 'staging' || v === 'production') return v
  throw new ComposeError('env must be staging or production')
}
