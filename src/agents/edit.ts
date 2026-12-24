import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, parseDocument } from 'yaml'
import type { FederatedAgents } from './federated.js'
import { SECRET } from './hire.js'

// Editing agents from the dashboard. Every change is one commit to the federated repo,
// pushed at once, so agents use it from their next run:
//  - global: agents/<name>/{agent.yaml, role.md, skills/*.md}; each save raises the patch
//    version in agent.yaml.
//  - one project: projects/<slug>/agents/<name>/{role.md, skills/*.md} (see resolveAgent).
// Each save says which version of the file it was made from (a short hash); if the file
// changed since, nothing is written and the editor is asked to reload.

export class EditError extends Error {}

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_ROLE = 40_000
const MAX_SKILL = 60_000

export const textHash = (t: string | null) => (t === null ? '' : createHash('sha256').update(t).digest('hex').slice(0, 12))

export interface FileText {
  name: string
  text: string
  hash: string
}

const readOpt = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : null)
const readSkills = (dir: string): FileText[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md')
        .sort()
        .map((f) => {
          const text = readFileSync(join(dir, f), 'utf8')
          return { name: f.slice(0, -3), text, hash: textHash(text) }
        })
    : []

const globalDir = (name: string) => `agents/${name}`
const projectDir = (slug: string, name: string) => `projects/${slug}/agents/${name}`

// One project's changes to an agent.
export interface ProjectOverride {
  role: string | null
  roleHash: string
  append: string | null
  skills: FileText[]
  removeSkills: string[]
}

export function readOverride(fedDir: string, slug: string, name: string): ProjectOverride {
  const dir = join(fedDir, projectDir(slug, name))
  const role = readOpt(join(dir, 'role.md'))
  let removeSkills: string[] = []
  try {
    const meta = parse(readOpt(join(dir, 'agent.yaml')) ?? '') as { removeSkills?: unknown } | null
    if (Array.isArray(meta?.removeSkills)) removeSkills = meta.removeSkills.map(String)
  } catch {
    /* ignore a broken file here; resolveAgent ignores it too */
  }
  return { role, roleHash: textHash(role), append: readOpt(join(dir, 'role.append.md')), skills: readSkills(join(dir, 'skills')), removeSkills }
}

export interface EditDeps {
  fed: Pick<FederatedAgents, 'dir' | 'sync' | 'publish'>
}

export interface Who {
  // How the commit names the editor ("the owner", "an admin"): never an email address.
  by: string
}

function need(deps: EditDeps): string {
  if (!deps.fed.dir) throw new EditError('Editing agents needs the federated agents repo.')
  return deps.fed.dir
}

function checkText(what: string, text: string, max: number) {
  if (typeof text !== 'string' || !text.trim()) throw new EditError(`${what} is empty.`)
  if (text.length > max) throw new EditError(`${what} is over ${max.toLocaleString('en-US')} characters.`)
  if (SECRET.test(text)) throw new EditError(`${what} looks like it contains a secret (a token, key or password in a URL). Remove it and save again.`)
}

const stale = (what: string) => new EditError(`${what} was changed by someone else since you opened it. Reload the page to see the current version, then make your change again.`)

// agent.yaml with its patch version raised (1.2.3 -> 1.2.4), comments kept.
export function bumpVersion(manifest: string): string {
  const doc = parseDocument(manifest)
  const v = String(doc.get('version') ?? '1.0.0')
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  doc.set('version', m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : '1.0.1')
  return doc.toString()
}

function agentExists(dir: string, name: string) {
  return existsSync(join(dir, globalDir(name), 'agent.yaml'))
}

const message = (what: string, who: Who) => `${what}\n\nEdited by ${who.by} from the dashboard.`

// ---- new agents ------------------------------------------------------------------------------

export interface NewAgent {
  name: string
  role: string
  description?: string
  frameworks?: string[]
  traits?: string[]
  rolePrompt: string
  skills: { name: string; text: string; source?: string }[]
  clonedFrom?: string
}

const listOf = (v: string[] | undefined) =>
  (v ?? [])
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => {
      if (!/^[a-z0-9][a-z0-9.+-]{0,30}$/.test(s)) throw new EditError(`"${s}" is not a framework or trait name (lowercase letters, digits, dashes).`)
      return s
    })

export async function createAgent(deps: EditDeps, a: NewAgent, who: Who): Promise<string> {
  const dir = need(deps)
  if (!AGENT_NAME.test(a.name)) throw new EditError('The agent name is lowercase letters, digits and dashes, e.g. angular-frontend.')
  if (!AGENT_NAME.test(a.role)) throw new EditError('Choose the role the agent plays (frontend, backend, db, qa, devops ...).')
  checkText('role.md', a.rolePrompt, MAX_ROLE)
  const skillNames = new Set<string>()
  for (const s of a.skills) {
    if (!SKILL_NAME.test(s.name)) throw new EditError(`"${s.name}" is not a skill name (lowercase letters, digits and dashes).`)
    if (skillNames.has(s.name)) throw new EditError(`There are two skills called ${s.name}.`)
    skillNames.add(s.name)
    checkText(`Skill ${s.name}`, s.text, MAX_SKILL)
  }
  const frameworks = listOf(a.frameworks)
  const traits = listOf(a.traits)
  const description = (a.description ?? '').replace(/["\\\n\r]/g, ' ').trim().slice(0, 200) || `${a.role} agent`
  const manifest = [
    '# Agent pack: see README.md. Created from the dashboard.',
    `name: ${a.name}`,
    `description: "${description}"`,
    'version: 1.0.0',
    'status: ready',
    `role: ${a.role}`,
    `frameworks: [${frameworks.join(', ')}]`,
    `traits: [${traits.join(', ')}]`,
    ...(a.clonedFrom && AGENT_NAME.test(a.clonedFrom) ? [`clonedFrom: ${a.clonedFrom}`] : []),
    'stacks: [any]',
    '',
  ].join('\n')
  const files: Record<string, string> = { [`${globalDir(a.name)}/agent.yaml`]: manifest, [`${globalDir(a.name)}/role.md`]: a.rolePrompt }
  for (const s of a.skills) files[`${globalDir(a.name)}/skills/${s.name}.md`] = s.text
  await deps.fed.sync(true)
  if (agentExists(dir, a.name)) throw new EditError(`${a.name} already exists.`)
  const sources = a.skills.filter((s) => s.source).map((s) => `${s.name} from ${s.source}`)
  return deps.fed.publish(files, message(`Create ${a.name} (${a.role}${frameworks.length ? `, ${frameworks.join(', ')}` : ''})${sources.length ? `\n\nImported skills: ${sources.join('; ')}` : ''}`, who), {
    check: (d) => {
      if (agentExists(d, a.name)) throw new EditError(`${a.name} already exists.`)
    },
  })
}

// ---- role.md --------------------------------------------------------------------------------

export interface Target {
  agent: string
  // Absent: the global definition. Present: that project's own version of the agent.
  project?: { slug: string; name: string }
}

function checkTarget(dir: string, t: Target) {
  if (!AGENT_NAME.test(t.agent) || !agentExists(dir, t.agent)) throw new EditError(`There is no agent ${t.agent} in the federated repo.`)
  if (t.project && !AGENT_NAME.test(t.project.slug)) throw new EditError('Unknown project.')
}

const where = (t: Target) => (t.project ? ` for ${t.project.name}` : '')

export async function saveRole(deps: EditDeps, t: Target, text: string, baseHash: string, who: Who): Promise<string> {
  const dir = need(deps)
  checkText('role.md', text, MAX_ROLE)
  await deps.fed.sync(true)
  checkTarget(dir, t)
  const rel = t.project ? `${projectDir(t.project.slug, t.agent)}/role.md` : `${globalDir(t.agent)}/role.md`
  const files: Record<string, string> = { [rel]: text }
  return deps.fed.publish(files, message(`Edit ${t.agent} role${where(t)}`, who), {
    check: (d) => {
      if (textHash(readOpt(join(d, rel))) !== baseHash) throw stale('The role')
      if (!t.project) files[`${globalDir(t.agent)}/agent.yaml`] = bumpVersion(readFileSync(join(d, globalDir(t.agent), 'agent.yaml'), 'utf8'))
    },
  })
}

// A project goes back to the global role (its own role.md is deleted).
export async function resetProjectRole(deps: EditDeps, t: Required<Target>, baseHash: string, who: Who): Promise<string> {
  const dir = need(deps)
  await deps.fed.sync(true)
  checkTarget(dir, t)
  const rel = `${projectDir(t.project.slug, t.agent)}/role.md`
  return deps.fed.publish({}, message(`${t.project.name}: use the global ${t.agent} role again`, who), {
    remove: [rel],
    check: (d) => {
      if (textHash(readOpt(join(d, rel))) !== baseHash) throw stale('The role')
    },
  })
}

// ---- skills ---------------------------------------------------------------------------------

// baseHash '' = a new skill (fails if one with that name exists).
export async function saveSkill(deps: EditDeps, t: Target, skill: string, text: string, baseHash: string, who: Who, source?: string): Promise<string> {
  const dir = need(deps)
  if (!SKILL_NAME.test(skill)) throw new EditError('The skill name is lowercase letters, digits and dashes, e.g. angular-testing.')
  checkText(`Skill ${skill}`, text, MAX_SKILL)
  await deps.fed.sync(true)
  checkTarget(dir, t)
  const rel = t.project ? `${projectDir(t.project.slug, t.agent)}/skills/${skill}.md` : `${globalDir(t.agent)}/skills/${skill}.md`
  const files: Record<string, string> = { [rel]: text }
  const verb = baseHash ? 'Edit' : 'Add'
  return deps.fed.publish(files, message(`${verb} ${t.agent} skill ${skill}${where(t)}${source ? ` (imported from ${source})` : ''}`, who), {
    check: (d) => {
      const cur = readOpt(join(d, rel))
      if (!baseHash && cur !== null) throw new EditError(`${t.agent} already has a skill called ${skill}${where(t)}. Edit it instead, or pick another name.`)
      if (baseHash && textHash(cur) !== baseHash) throw stale(`The skill ${skill}`)
      if (!t.project) files[`${globalDir(t.agent)}/agent.yaml`] = bumpVersion(readFileSync(join(d, globalDir(t.agent), 'agent.yaml'), 'utf8'))
    },
  })
}

export async function deleteSkill(deps: EditDeps, t: Target, skill: string, baseHash: string, who: Who): Promise<string> {
  const dir = need(deps)
  if (!SKILL_NAME.test(skill)) throw new EditError('Unknown skill.')
  await deps.fed.sync(true)
  checkTarget(dir, t)
  const rel = t.project ? `${projectDir(t.project.slug, t.agent)}/skills/${skill}.md` : `${globalDir(t.agent)}/skills/${skill}.md`
  const files: Record<string, string> = {}
  return deps.fed.publish(files, message(`Remove ${t.agent} skill ${skill}${where(t)}`, who), {
    remove: [rel],
    check: (d) => {
      const cur = readOpt(join(d, rel))
      if (cur === null) throw new EditError(`There is no skill ${skill}${where(t)}.`)
      if (textHash(cur) !== baseHash) throw stale(`The skill ${skill}`)
      if (!t.project) files[`${globalDir(t.agent)}/agent.yaml`] = bumpVersion(readFileSync(join(d, globalDir(t.agent), 'agent.yaml'), 'utf8'))
    },
  })
}

// The agent's own files in the federated repo (null when it isn't there).
export function readGlobal(fedDir: string, name: string): { role: FileText | null; skills: FileText[] } | null {
  if (!AGENT_NAME.test(name) || !existsSync(join(fedDir, globalDir(name), 'agent.yaml'))) return null
  const role = readOpt(join(fedDir, globalDir(name), 'role.md'))
  return { role: role === null ? null : { name: 'role', text: role, hash: textHash(role) }, skills: readSkills(join(fedDir, globalDir(name), 'skills')) }
}
