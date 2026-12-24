import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'
import type { Logger } from 'pino'
import type { Git } from '../bootstrap/git.js'
import { findPack, rolePrompt } from './packs.js'
import type { AgentRunner } from './run.js'

// The federated agents repo: the global agent definitions (agents/<name>/), the
// guardrails every agent gets, and per-project overrides (projects/<slug>/...). See the
// repo's README. The engine pulls it right before it creates each agent, resolves the
// agent's definition for the project, and hands the agent the assembled prompt: agents
// never read the repo themselves.
//
// It can never block a story: if the pull fails the last good copy is used, and if there
// is no copy (or no such agent) the engine's built-in packs are.

export interface FederatedStatus {
  enabled: boolean
  dir: string | null
  repo: string | null
  commit: string | null
  syncedAt: string | null
  error: string | null
}

export interface FederatedAgents {
  // Pulls the repo (at most every minIntervalMs) and returns its commit, or null when
  // there is no copy. Never throws.
  // force: pull now, whatever the interval (the dashboard reads before it edits).
  sync(force?: boolean): Promise<string | null>
  status(): FederatedStatus
  dir: string | null
  // Writes files into the repo (paths under agents/, projects/ or guardrails/), commits and
  // pushes them, and returns the new commit. Retries once on a push race; on failure the
  // clone is put back to origin and the error is thrown.
  // remove: files to delete. check: runs on the freshly reset clone, before anything is
  // written; throwing there cancels the publish (the dashboard's concurrent-edit check).
  publish(files: Record<string, string>, message: string, opts?: PublishOptions): Promise<string>
}

export interface PublishOptions {
  remove?: string[]
  check?: (dir: string) => void | Promise<void>
}

const PUBLISH_PATH = /^(agents|projects|guardrails)\/[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*\.(md|yaml)$/i

const NAME = /^[a-z0-9][a-z0-9._-]*$/i

export function createFederatedAgents(opts: {
  repoUrl?: string
  dir: string | null
  branch?: string
  git: Pick<Git, 'clone'> & Partial<Pick<Git, 'fastForward' | 'head' | 'commitAll' | 'push' | 'resetToOrigin'>>
  log: Pick<Logger, 'warn' | 'info'>
  minIntervalMs?: number
  now?: () => number
}): FederatedAgents {
  const branch = opts.branch ?? 'main'
  const now = opts.now ?? Date.now
  const min = opts.minIntervalMs ?? 30_000
  const st: FederatedStatus = { enabled: !!(opts.repoUrl && opts.dir), dir: opts.dir, repo: opts.repoUrl ?? null, commit: null, syncedAt: null, error: null }
  let last: number | null = null
  let inFlight: Promise<string | null> | null = null
  let pulling: Promise<string | null> | null = null

  const pull = async (): Promise<string | null> => {
    const dir = opts.dir!
    try {
      if (!existsSync(join(dir, '.git'))) await opts.git.clone(opts.repoUrl!, dir)
      const sha = opts.git.fastForward ? await opts.git.fastForward(dir, branch) : ((await opts.git.head?.(dir)) ?? null)
      st.commit = sha
      st.syncedAt = new Date(now()).toISOString()
      if (st.error) opts.log.info({ commit: sha }, 'federated agents repo reachable again')
      st.error = null
    } catch (e) {
      st.error = (e instanceof Error ? e.message : String(e)).slice(0, 500)
      opts.log.warn({ err: st.error }, 'federated agents repo: pull failed, using the last good copy')
      if (!st.commit && existsSync(join(dir, '.git'))) st.commit = (await opts.git.head?.(dir).catch(() => null)) ?? null
    }
    last = now()
    return existsSync(join(dir, '.git')) ? st.commit : null
  }

  // Publishes run one at a time, and never alongside a pull.
  let queue: Promise<unknown> = Promise.resolve()
  const publishOnce = async (files: Record<string, string>, message: string, po: PublishOptions = {}): Promise<string> => {
    const dir = opts.dir!
    const g = opts.git
    if (!g.commitAll || !g.push || !g.resetToOrigin || !g.fastForward) throw new Error('this engine cannot write to the federated repo')
    if (pulling) await pulling.catch(() => undefined)
    if (!existsSync(join(dir, '.git'))) await g.clone(opts.repoUrl!, dir)
    for (let attempt = 1; ; attempt++) {
      await g.resetToOrigin(dir, branch)
      if (po.check) await po.check(dir)
      for (const rel of po.remove ?? []) await rm(join(dir, rel), { force: true })
      for (const [rel, text] of Object.entries(files)) {
        const full = join(dir, rel)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, text)
      }
      const sha = await g.commitAll(dir, message)
      if (!sha) return st.commit ?? ((await g.head?.(dir)) ?? '')
      try {
        await g.push(dir, branch)
        st.commit = sha
        st.syncedAt = new Date(now()).toISOString()
        st.error = null
        last = now()
        return sha
      } catch (e) {
        if (attempt >= 2) {
          await g.resetToOrigin(dir, branch).catch(() => undefined)
          throw new Error(`could not push to the federated repo: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`)
        }
      }
    }
  }

  return {
    dir: st.enabled ? opts.dir : null,
    status: () => ({ ...st }),
    publish(files, message, po) {
      if (!st.enabled) return Promise.reject(new Error('no federated agents repo is configured'))
      const bad = [...Object.keys(files), ...(po?.remove ?? [])].filter((p) => !PUBLISH_PATH.test(p) || p.split('/').includes('..'))
      if (bad.length) return Promise.reject(new Error(`not a federated repo path: ${bad.join(', ')}`))
      const run = queue.then(() => publishOnce(files, message, po))
      queue = run.catch(() => undefined)
      return run
    },
    async sync(force = false) {
      if (!st.enabled) return null
      if (inFlight) return inFlight
      if (!force && last !== null && now() - last < min) return existsSync(join(opts.dir!, '.git')) ? st.commit : null
      inFlight = queue.then(() => (pulling = pull().finally(() => (pulling = null)))).finally(() => (inFlight = null))
      return inFlight
    },
  }
}

// ---- resolving one agent's definition for a project --------------------------------------

export interface ResolvedSkill {
  name: string
  text: string
  from: 'global' | 'project'
}

export interface ResolvedAgent {
  name: string
  // Where the base definition came from: the federated repo, another pack folder, or none.
  source: 'federated' | 'built-in' | 'project-only' | 'none'
  version: string | null
  commit: string | null
  overridden: boolean
  prompt: string // role (+ project role.append) + guardrails
  skills: ResolvedSkill[]
}

const readMd = (dir: string): { name: string; text: string }[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md')
        .sort()
        .map((f) => ({ name: f.slice(0, -3), text: readFileSync(join(dir, f), 'utf8') }))
    : []

const readOpt = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf8') : null)

export function resolveAgent(opts: { name: string; agentDirs: string[]; federatedDir: string | null; project?: string | null; commit?: string | null }): ResolvedAgent {
  const { name, federatedDir } = opts
  const slug = opts.project && NAME.test(opts.project) ? opts.project : null
  const fedAgents = federatedDir ? join(federatedDir, 'agents') : null
  const pack = NAME.test(name) ? findPack(opts.agentDirs, name) : null
  const overrideDir = federatedDir && slug && NAME.test(name) ? join(federatedDir, 'projects', slug, 'agents', name) : null
  const ov = overrideDir && existsSync(overrideDir) ? overrideDir : null

  let role = ''
  let version: string | null = null
  let skills: ResolvedSkill[] = []
  let source: ResolvedAgent['source'] = 'none'
  if (pack) {
    role = readFileSync(pack.rolePath, 'utf8')
    version = pack.manifest.version ?? '1.0.0'
    skills = pack.skillFiles.map((f) => ({ name: f.replace(/^.*[\\/]/, '').slice(0, -3), text: readFileSync(f, 'utf8'), from: 'global' as const }))
    source = fedAgents && pack.dir.startsWith(fedAgents) ? 'federated' : 'built-in'
  } else {
    const legacy = rolePrompt(opts.agentDirs, name)
    if (legacy.prompt) {
      role = legacy.prompt
      source = 'built-in'
    }
  }

  let overridden = false
  if (ov) {
    let meta: { version?: unknown; removeSkills?: unknown } = {}
    try {
      meta = (parse(readOpt(join(ov, 'agent.yaml')) ?? '') ?? {}) as typeof meta
    } catch {
      meta = {}
    }
    const replace = readOpt(join(ov, 'role.md'))
    const append = readOpt(join(ov, 'role.append.md'))
    if (replace !== null) role = replace
    if (append !== null) role = `${role.trimEnd()}\n\n${append}`
    if (!pack && replace !== null) {
      source = 'project-only'
      version = meta.version !== undefined ? String(meta.version) : '1.0.0'
    }
    const remove = new Set(Array.isArray(meta.removeSkills) ? meta.removeSkills.map(String) : [])
    skills = skills.filter((s) => !remove.has(s.name))
    for (const s of readMd(join(ov, 'skills'))) {
      const i = skills.findIndex((x) => x.name === s.name)
      const entry = { ...s, from: 'project' as const }
      if (i >= 0) skills[i] = entry
      else skills.push(entry)
    }
    overridden = replace !== null || append !== null || remove.size > 0 || readMd(join(ov, 'skills')).length > 0
  }

  const guardrails = federatedDir
    ? [readOpt(join(federatedDir, 'GUARDRAILS.md')), ...readMd(join(federatedDir, 'guardrails')).map((g) => g.text), ...(slug ? readMd(join(federatedDir, 'projects', slug, 'guardrails')).map((g) => g.text) : [])].filter(
        (t): t is string => !!t && !!t.trim(),
      )
    : []
  const prompt = role ? [role, ...guardrails.map((g) => `\n---\n${g}`)].join('\n') : ''
  return { name, source, version, commit: source === 'federated' || overridden || guardrails.length ? (opts.commit ?? null) : null, overridden, prompt, skills }
}

// ---- the runner wrapper -------------------------------------------------------------------


// Wraps the agent runner: right before an agent is created, pull the federated repo and
// resolve the agent's definition for the run's project. Without a federated repo (or
// without a copy of it yet) the runner is called exactly as before.
export function withFederatedAgents(runner: AgentRunner, fed: FederatedAgents | null): AgentRunner {
  if (!fed?.dir) return runner
  return async (input) => {
    if (input.definition) return runner(input)
    const commit = await fed.sync()
    if (commit === null) return runner(input)
    const def = resolveAgent({ name: input.role, agentDirs: input.agentDirs, federatedDir: fed.dir, project: input.project ?? null, commit })
    if (def.source === 'none') return runner(input)
    const out = await runner({ ...input, definition: def })
    return { ...out, agent: { name: def.name, version: def.version, commit: def.commit, overridden: def.overridden, source: def.source } }
  }
}
