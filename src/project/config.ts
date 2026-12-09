import { readInside } from '../util/safefs.js'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

// Schema for <project repo>/.agents/project.yaml. The file lives in the app's
// own repo so it is versioned with the code it describes.

const tier = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  agent: z.string().min(1), // agent pack name (agents/<name>/)
  paths: z.array(z.string().min(1)).min(1), // allowed paths for this tier (anti-cheat)
  skills: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
})

const hosting = z.discriminatedUnion('kind', [
  // staging: merges deploy to <slug>-staging.<domain>; production changes only when someone
  // promotes (promote_to_production, the portal). Without it, merges deploy straight to
  // <slug>.<domain> (one instance).
  z.object({ kind: z.literal('local'), hostname: z.string().optional(), staging: z.boolean().optional() }),
  z.object({ kind: z.literal('cloudrun'), service: z.string().optional(), region: z.string().optional() }).passthrough(),
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('other'), notes: z.string().optional() }).passthrough(),
])

// `tracker:` was called `ado:` before Milestone 1; project repos with `ado:` keep working.
const withTrackerAlias = (v: unknown) => {
  if (v && typeof v === 'object' && !('tracker' in v) && 'ado' in v) {
    const { ado, ...rest } = v as Record<string, unknown>
    return { ...rest, tracker: ado }
  }
  return v
}

const objectSchema = z
  .object({
    name: z.string().min(1),
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    // The tracker project the stories live in (kind: optional, informational for now).
    tracker: z.object({ kind: z.enum(['ado', 'gdrive', 'jira', 'github-issues']).optional(), project: z.string().min(1) }),
    // Empty for a project with no GitHub repo yet (bootstrapped with createRepo: false).
    repo: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().url().optional()),
    defaultBranch: z.string().default('main'),
    branchPattern: z.string().default('story/{id}-{slug}'),
    trigger: z
      .object({
        tag: z.string().default('autobuild'),
        state: z.string().default('Active'),
        assignee: z.string().optional(), // uniqueName or display name
      })
      .default({ tag: 'autobuild', state: 'Active' }),
    // Tech stacks (ids in stacks/*.yaml); detected from the repo's files when absent.
    stacks: z.array(z.string()).optional(),
    tiers: z.array(tier).min(1),
    commands: z
      .object({
        install: z.string().optional(),
        build: z.string().optional(),
        test: z.string().optional(),
        e2e: z.string().optional(),
        migrate: z.string().optional(),
      })
      .default({}),
    database: z
      .object({ engine: z.literal('postgres'), name: z.string(), testName: z.string() })
      .optional(),
    hosting: hosting.default({ kind: 'local' }),
    merge: z
      .object({ mode: z.enum(['pr', 'auto']).default('pr'), approval: z.enum(['phone', 'none']).default('phone') })
      .default({ mode: 'pr', approval: 'phone' }),
    fixLoopMax: z.number().int().min(0).max(10).default(4),
    budgetUsd: z.number().positive().default(20),
  })
  .superRefine((cfg, ctx) => {
    const ids = new Set(cfg.tiers.map((t) => t.id))
    if (ids.size !== cfg.tiers.length) ctx.addIssue({ code: 'custom', message: 'tier ids must be unique', path: ['tiers'] })
    cfg.tiers.forEach((t, i) => {
      for (const d of t.dependsOn) {
        if (!ids.has(d)) ctx.addIssue({ code: 'custom', message: `unknown dependsOn "${d}"`, path: ['tiers', i, 'dependsOn'] })
      }
    })
  })

export const projectConfigSchema = z.preprocess(withTrackerAlias, objectSchema)

export type ProjectConfig = z.infer<typeof projectConfigSchema>

export const PROJECT_CONFIG_PATH = join('.agents', 'project.yaml')

export class ProjectConfigError extends Error {}

export function parseProjectConfig(text: string, source = PROJECT_CONFIG_PATH): ProjectConfig {
  let raw: unknown
  try {
    raw = parse(text)
  } catch (e) {
    throw new ProjectConfigError(`${source}: invalid YAML: ${(e as Error).message}`)
  }
  const res = projectConfigSchema.safeParse(raw)
  if (!res.success) {
    const issues = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new ProjectConfigError(`${source}: ${issues}`)
  }
  return res.data
}

// Returns null when the project has no config yet (e.g. onboarding not done).
export async function loadProjectConfig(folder: string): Promise<ProjectConfig | null> {
  const file = join(folder, PROJECT_CONFIG_PATH)
  let text: string
  try {
    // The project folder is agent-writable during a bootstrap: never follow a symlink.
    text = await readInside(folder, PROJECT_CONFIG_PATH)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  return parseProjectConfig(text, file)
}
