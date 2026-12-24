import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

// Agent packs: agents/<name>/{agent.yaml, role.md, skills/*.md}. Packs are looked up in a
// search path (a team's own packs first, then the built-in agents/), so teams add or
// replace agents without changing the engine. See agents/README.md.

const manifestSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  // The pack's own version (e.g. 1.2.0), raised when its role or skills change.
  version: z.union([z.string(), z.number()]).transform(String).optional(),
  status: z.enum(['draft', 'ready']).default('draft'),
  // Federated agents (src/agents/federated.ts): the part of a project it works on, what it
  // specializes in, and where it came from.
  role: z.string().optional(),
  frameworks: z.array(z.string()).default([]),
  traits: z.array(z.string()).default([]),
  clonedFrom: z.string().optional(),
  hiredFor: z.string().optional(),
  stacks: z.array(z.string()).default(['any']),
  detect: z.array(z.string()).default([]),
  toolchain: z.object({ check: z.string().optional(), image: z.string().optional() }).optional(),
})

export type AgentManifest = z.infer<typeof manifestSchema>

export interface AgentPack {
  manifest: AgentManifest
  dir: string
  rolePath: string
  skillFiles: string[]
}

function readPack(dir: string, name: string): AgentPack | null {
  const yamlPath = join(dir, name, 'agent.yaml')
  const rolePath = join(dir, name, 'role.md')
  if (!existsSync(yamlPath) || !existsSync(rolePath)) return null
  const manifest = manifestSchema.parse({ name, ...(parse(readFileSync(yamlPath, 'utf8')) ?? {}) })
  if (manifest.name !== name) throw new Error(`agent pack ${join(dir, name)}: name "${manifest.name}" does not match its folder`)
  const skillsDir = join(dir, name, 'skills')
  const skillFiles = existsSync(skillsDir)
    ? readdirSync(skillsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((f) => join(skillsDir, f))
    : []
  return { manifest, dir: join(dir, name), rolePath, skillFiles }
}

// The first pack called `name` along the search path.
export function findPack(dirs: string[], name: string): AgentPack | null {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) return null
  for (const d of dirs) {
    const p = readPack(d, name)
    if (p) return p
  }
  return null
}

// Every pack along the search path; earlier directories win on name clashes.
export function listPacks(dirs: string[]): AgentPack[] {
  const seen = new Map<string, AgentPack>()
  for (const d of dirs) {
    if (!existsSync(d)) continue
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory() || seen.has(e.name)) continue
      const p = readPack(d, e.name)
      if (p) seen.set(e.name, p)
    }
  }
  return [...seen.values()]
}

// The system prompt and pack skills for a role: a pack's role.md, else a legacy
// <dir>/<role>.md (the old roles/ layout). Empty when the role is unknown.
export function rolePrompt(dirs: string[], role: string): { prompt: string; skillFiles: string[] } {
  const pack = findPack(dirs, role)
  if (pack) return { prompt: readFileSync(pack.rolePath, 'utf8'), skillFiles: pack.skillFiles }
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(role)) {
    for (const d of dirs) {
      const legacy = join(d, `${role}.md`)
      if (existsSync(legacy)) return { prompt: readFileSync(legacy, 'utf8'), skillFiles: [] }
    }
    const generic = genericRoleOf(role)
    if (generic && generic !== role) return rolePrompt(dirs, generic)
  }
  return { prompt: '', skillFiles: [] }
}

// The generic agents every engine ships with. A specialist is named after its framework
// and role (react-frontend, node-backend, postgres-db, react-frontend-with-redux), so
// when a specialist can't be found (the federated repo is gone, say) the generic agent
// for that role stands in rather than an agent with no instructions.
export const GENERIC_ROLES = ['architect', 'bootstrap', 'frontend', 'backend', 'db', 'qa', 'devops'] as const

export function genericRoleOf(name: string): string | null {
  const parts = name.toLowerCase().split('-')
  return GENERIC_ROLES.find((r) => parts.includes(r)) ?? null
}
